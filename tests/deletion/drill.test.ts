import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import jpeg from "jpeg-js";
import ts from "typescript";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DeletionDrillError,
  describeDrillError,
  DRILL_LIMITS,
  runDeletionDrill,
  type DeletionDrillOptions,
  type DrillStore,
  type OpenDrillStore,
  type PreparedArtwork,
  type WitnessedDeleteOrder,
} from "../../src/deletion/drill.js";
import {
  DEFAULT_DELETION_HORIZON_LIMITS,
  InMemoryDeletionStore,
  type DurableDeletionStore,
} from "../../src/deletion/fence.js";
import { describeWithDatabase } from "../db/support.js";
import { S3MediaBucket } from "../../src/deletion/s3-bucket.js";
import { credentials, error, FakeS3, NOW_MS, xml } from "./fake-s3.js";

const HOST = "account1.r2.cloudflarestorage.com";
const BUCKET = "media-bucket";
const PREFIX = "drills/123-1/providers/drill-8/";
const ARTWORK = `${PREFIX}orders/ord-1/artwork.jpg`;
const ENV = {
  RAPT_ENVIRONMENT: "staging",
  RAPT_STORE_PREFIX: PREFIX,
  CLOUDFLARE_ACCOUNT_ID: "account1",
  R2_ACCESS_KEY_ID: credentials.accessKeyId,
  R2_SECRET_ACCESS_KEY: credentials.secretAccessKey,
  R2_BUCKET_MEDIA: BUCKET,
};
const LEDGER = { seq: 41, headHash: sha("entry 41") };
const DELETE = { op: "delete", vendor: "prodigi", vendorOrderId: "ord_840797", ledger: LEDGER };

/** What a store on a database has and the one in memory does not: a statement per call, and the ledger entry. */
class Database {
  readonly memory: InMemoryDeletionStore;
  readonly ledger = new Map<string, string>();
  bindings = new Map<string, { location: string; digest: string }>();
  statements = 0;
  opened = 0;
  closed = 0;
  /** Replaces methods of the store, to break one. */
  faults: Partial<DurableDeletionStore> = {};

  constructor(now: () => number) {
    this.memory = new InMemoryDeletionStore(() => new Date(now()));
  }

  open: OpenDrillStore = async (_env, { deleteOrder }) => {
    this.opened++;
    const before = this.statements;
    const recordDurableDeleteOrder = async (orderId: string, generation: number) => {
      const { ledgerSeq, headHash } = await deleteOrder(orderId, generation);
      const entry = `${ledgerSeq} ${headHash}`;
      const known = this.ledger.get(orderId) ?? entry;
      if (known !== entry) throw new Error(`Order ${orderId} has another ledger entry`);
      this.ledger.set(orderId, entry);
      await this.memory.recordDurableDeleteOrder(orderId, generation);
    };
    const store = new Proxy({} as DurableDeletionStore, {
      get: (_target, name: keyof DurableDeletionStore) => (...args: unknown[]) => {
        this.statements++;
        const own = { recordDurableDeleteOrder, ...this.faults }[name] as ((...a: unknown[]) => unknown) | undefined;
        return own ? own(...args) : (this.memory[name] as (...a: unknown[]) => unknown)(...args);
      },
    });
    return {
      store, statements: () => this.statements - before, close: async () => void this.closed++,
      bind: async (orderId, location, digest) => {
        if (digest && !this.bindings.has(orderId)) this.bindings.set(orderId, { location, digest });
        const binding = this.bindings.get(orderId);
        if (!binding) throw new DeletionDrillError("The order does not exist");
        if (binding.location !== location || (digest && digest !== binding.digest)) throw new Error();
        return binding.digest;
      },
      recordListing: async () => {},
    };
  };
}

describe("deletion drill", () => {
  let nowMs: number;
  let s3: FakeS3;
  let db: Database;
  let options: DeletionDrillOptions;
  beforeEach(() => {
    nowMs = NOW_MS;
    const now = () => nowMs;
    s3 = new FakeS3({ host: HOST, region: "auto", bucket: BUCKET, keepsVersions: false, now });
    db = new Database(now);
    options = {
      env: ENV,
      openStore: db.open,
      now,
      sleep: async (ms) => void (nowMs += ms),
      fetch: ((url: string, init?: RequestInit) => {
        expect(init?.redirect).toBe("error");
        return s3.fetch(url, init);
      }) as typeof fetch,
    };
  });
  const run = (over: object) => runDeletionDrill(JSON.stringify({ orderId: "ord-1", generation: 1, ...over }), options);
  const failure = (attempt: Promise<unknown>) => attempt.then(() => "no error", describeDrillError);
  const prepare = async () => (await run({ op: "prepare" })).result as PreparedArtwork;
  /** Without `prepare`, which takes its time to draw the picture. */
  const begun = async () => {
    await db.memory.createActiveOrder("ord-1");
    db.bindings.set("ord-1", { location: sha(JSON.stringify(["account1", BUCKET, PREFIX])), digest: sha("x") });
    s3.put(ARTWORK);
    await run({ op: "begin" });
  };
  const keys = () => s3.entries.map(({ key }) => key);

  it("goes from the artwork to a receipt that the vendor holds back, and counts what it sent", async () => {
    const outside = [`${PREFIX}orders/ord-10/a.jpg`, `${PREFIX}orders/ord-2/a.jpg`, "orders/ord-1/a.jpg"];
    for (const key of outside) s3.put(key);
    const answers = [];
    for (const over of [{ op: "prepare" }, { op: "begin" }, DELETE, { op: "cleanup" }]) {
      const before = [s3.requests.length, db.statements];
      const answer = await run(over);
      expect(answer.requests).toEqual({
        logA: s3.requests.length - before[0]!,
        postgres: db.statements - before[1]!,
      });
      answers.push(answer);
    }
    const [prepared, began, deleted, cleaned] = answers;
    expect(prepared!.requests.logA).toBeGreaterThan(0);
    expect(began).toMatchObject({ requests: { logA: 0 }, result: { generation: 2 } });
    expect(began!.requests.postgres).toBeGreaterThan(0);
    expect(deleted!.requests.logA).toBeGreaterThan(0);
    expect(deleted!.requests.postgres).toBeGreaterThan(0);
    expect(deleted!.result).toEqual({
      ticketId: expect.stringMatching(/^prodigi-deletion-[0-9a-f]{32}$/),
      expectedCompletionDays: 30,
      objects_and_versions_absent: true,
      receipt_provisional_while_vendor_outstanding: true,
    });
    expect(cleaned!.requests.postgres).toBe(0);
    expect(cleaned!.result).toEqual({});
    expect(keys()).toEqual(outside);
    expect([db.opened, db.closed]).toEqual([3, 3]);

    const receipts = await db.memory.listReceiptRevisions("ord-1");
    expect(new Set(receipts.map(({ status }) => status))).toEqual(new Set(["PROVISIONAL"]));
    expect(receipts.at(-1)).toMatchObject({
      horizonSatisfied: true,
      externalCopies: {
        ai_vendor: "not_applicable",
        print_vendor: "outstanding",
        downloaded_print_composite: "not_applicable",
      },
    });
    expect(db.ledger.get("ord-1")).toBe(`41 ${LEDGER.headHash}`);
  });

  it("gives a link that works for 48 hours and leads to a JPEG for a 5 x 7 inch print", async () => {
    nowMs += 789;
    const { artworkUrl, artworkSha256, artworkExpiresAt } = await prepare();
    expect(artworkUrl.startsWith(`https://${HOST}/${BUCKET}/${ARTWORK}?`)).toBe(true);
    expect(artworkExpiresAt).toBe("2027-01-12T12:00:00.000Z");
    const load = () => s3.fetch(artworkUrl);
    const reply = await load();
    expect([reply.status, reply.headers.get("content-type")]).toEqual([200, "image/jpeg"]);
    const bytes = new Uint8Array(await reply.arrayBuffer());
    expect(sha(bytes)).toBe(artworkSha256);
    expect(jpeg.decode(bytes)).toMatchObject({ width: 1_500, height: 2_100 });
    nowMs = Date.parse(artworkExpiresAt) - 1;
    expect((await load()).status).toBe(200);
    nowMs++;
    expect((await load()).status).toBe(403);
  });

  it("draws another picture for another order", async () => {
    const first = await prepare();
    const { result } = await run({ op: "prepare", orderId: "ord-2" });
    expect((result as PreparedArtwork).artworkSha256).not.toBe(first.artworkSha256);
  });

  it("can repeat every operation", async () => {
    const first = await prepare();
    nowMs += 60_000;
    const second = await prepare();
    expect(second.artworkSha256).toBe(first.artworkSha256);
    expect(second.artworkExpiresAt).toBe("2027-01-12T12:01:00.000Z");
    expect(keys()).toEqual([ARTWORK]);
    for (const over of [{ op: "begin" }, DELETE, { op: "cleanup" }]) {
      const answer = await run(over);
      expect((await run(over)).result).toEqual(answer.result);
    }
    // The answer of `begin` was lost, and the order has been deleted meanwhile.
    expect((await run({ op: "begin" })).result).toEqual({ generation: 2 });
    expect((await db.memory.listReceiptRevisions("ord-1")).every(({ status }) => status === "PROVISIONAL")).toBe(true);
  });

  it("goes on after a delete that broke off at any request", async () => {
    await begun();
    const start = s3.requests.length;
    await run(DELETE);
    const total = s3.requests.length - start;
    for (let skip = 0; skip < total; skip++) {
      s3.entries = [];
      db = new Database(() => nowMs);
      options.openStore = db.open;
      await begun();
      s3.answerNext(() => error(500, "InternalError"), skip);
      expect(await failure(run(DELETE))).toMatch(
        /^(Storage request failed|The deletion cannot go on: media_remains)$/,
      );
      expect((await run(DELETE)).result).toMatchObject({ objects_and_versions_absent: true });
      expect(db.closed).toBe(db.opened);
    }
    expect(total).toBeGreaterThan(5);
  });

  it("uses short limits that are not the ones of production, and waits for them", async () => {
    expect(DRILL_LIMITS).not.toEqual(DEFAULT_DELETION_HORIZON_LIMITS);
    expect(Object.values(DRILL_LIMITS).reduce((sum, seconds) => sum + seconds)).toBe(3);
    await begun();
    const startMs = nowMs;
    await run(DELETE);
    expect(nowMs - startMs).toBeGreaterThanOrEqual(3_000);
    expect(nowMs - startMs).toBeLessThan(10_000);
  });

  it("stops waiting for a store whose clock stands still", async () => {
    db = new Database(() => NOW_MS);
    options.openStore = db.open;
    await begun();
    const startMs = nowMs;
    expect(await failure(run(DELETE))).toBe("The deletion cannot go on: horizon_not_passed");
    expect(nowMs - startMs).toBeGreaterThanOrEqual(20_000);
    expect(nowMs - startMs).toBeLessThan(22_000);
  });

  it.each([false, true])("rechecks ACTIVE after signing, retry = %s", async (retry) => {
    if (retry) await prepare();
    const send = options.fetch!;
    let signed = false;
    options.fetch = async (url, init) => {
      const response = await send(url, init);
      if (String(url).includes("X-Amz-Signature")) {
        signed = true;
        await db.memory.beginDeletion({ orderId: "ord-1", horizonMs: 3000 });
      }
      return response;
    };
    expect(await failure(prepare())).toBe("The order is already being deleted");
    expect(signed).toBe(true);
  });

  it("refuses a changed storage location after the first sweep and after deletion", async () => {
    await begun();
    s3.locked.add(ARTWORK);
    await expect(run(DELETE)).rejects.toThrow();
    expect(await db.memory.listSweeps("ord-1")).toHaveLength(1);
    s3.locked.clear();
    for (const phase of ["interrupted", "deleted"]) {
      if (phase === "deleted") await run(DELETE);
      const before = s3.requests.length;
      for (const change of [{ RAPT_STORE_PREFIX: "drills/other/" }, { R2_BUCKET_MEDIA: "other" },
        { CLOUDFLARE_ACCOUNT_ID: "other" }]) {
        options.env = { ...ENV, ...change };
        await expect(run(DELETE)).rejects.toThrow();
        await expect(run({ op: "begin" })).rejects.toThrow();
      }
      expect(s3.requests).toHaveLength(before);
      options.env = ENV;
    }
  });

  it("requires the exact artwork object and bytes before sweeping", async () => {
    await begun();
    s3.entries = [];
    s3.startUpload(ARTWORK);
    s3.put(ARTWORK + ".other");
    expect(await failure(run(DELETE))).toBe("There is no artwork to delete");
    s3.put(ARTWORK, "changed");
    expect(await failure(run(DELETE))).toBe("The artwork has changed");
    expect(await db.memory.listSweeps("ord-1")).toEqual([]);
    expect(db.ledger.size).toBe(0);
  });

  it("distinguishes an object removed after listing from different artwork", async () => {
    await begun();
    const send = options.fetch!;
    options.fetch = async (url, init) => {
      if (new URL(String(url)).pathname.endsWith("/artwork.jpg")) s3.entries = [];
      return send(url, init);
    };
    expect(await failure(run(DELETE))).toBe("The listed artwork is missing");
    expect(db.ledger.size).toBe(0);
  });

  it("checks the artwork again after a sweep has started", async () => {
    await begun();
    s3.locked.add(ARTWORK);
    expect(await failure(run(DELETE))).toBe("The deletion cannot go on: media_remains");
    expect(await db.memory.listSweeps("ord-1")).toHaveLength(1);
    s3.locked.clear();
    s3.put(ARTWORK, "different");
    expect(await failure(run(DELETE))).toBe("The artwork has changed");
    expect(keys()).toEqual([ARTWORK]);
    await run({ op: "cleanup" });
    expect(keys()).toEqual([]);
  });

  it.each(["first", "second"])("requires an accepted clean %s sweep", async kind => {
    await begun();
    await run(DELETE);
    for (const fault of ["unfinished", "dirty", "refused"]) {
      db.faults.listSweeps = async id => (await db.memory.listSweeps(id)).map(sweep => {
        if (sweep.kind !== kind) return sweep;
        if (fault === "unfinished") delete sweep.result;
        else if (fault === "dirty") sweep.result!.leftovers = 1;
        else sweep.result!.refusal = "older_than_a_finding";
        return sweep;
      });
      expect(await failure(run(DELETE))).toBe("A clean sweep is missing");
    }
  });

  it("requires DELETED on readback after both sweeps", async () => {
    await begun();
    db.faults.getOrder = async id => {
      const order = await db.memory.getOrder(id);
      if (order?.deletionState === "DELETED") order.deletionState = "DELETING";
      return order;
    };
    expect(await failure(run(DELETE))).toBe("The order is not DELETED");
  });

  it.each(["ai_vendor", "downloaded_print_composite", "verification", "horizon"] as const)(
    "checks the final provisional revision for %s", async field => {
      await begun();
      db.faults.listReceiptRevisions = async id => {
        const revisions = await db.memory.listReceiptRevisions(id);
        const last = revisions.at(-1)!;
        if (field === "verification") last.internalPrefixEmptyVerifiedAt = null;
        else if (field === "horizon") last.horizonSatisfied = false;
        else last.externalCopies[field] = "confirmed";
        return revisions;
      };
      expect(await failure(run(DELETE))).toBe(field === "verification" || field === "horizon"
        ? "The second sweep is not in the receipt" : "Another copy holds the receipt back");
    });

  it("waits for the store clock to catch up to the receipt after the horizon", async () => {
    await begun();
    nowMs += 5_000;
    db.faults.closeExternalCopies = async request => {
      const result = await db.memory.closeExternalCopies(request);
      nowMs -= 100;
      return result;
    };
    expect((await run(DELETE)).result).toMatchObject({ objects_and_versions_absent: true });
    const sweeps = await db.memory.listSweeps("ord-1");
    expect(sweeps.filter(s => s.kind === "second").map(s => s.result?.refusal))
      .toEqual(["clock_behind_receipt", undefined]);
  });

  it("rejects a different outstanding ticket of the same kind after the second sweep", async () => {
    await begun();
    db.faults.listExternalCopies = async id => {
      const list = await db.memory.listExternalCopies(id);
      if ((await db.memory.getOrder(id))?.deletionState === "DELETED") list.copies[0]!.copyId = "other";
      return list;
    };
    expect(await failure(run(DELETE))).toBe("The outstanding vendor ticket does not match");
  });

  it("requires receipt history even when the fence returns a provisional receipt", async () => {
    await begun();
    db.faults.listReceiptRevisions = async () => [];
    expect(await failure(run(DELETE))).toBe("The receipt history is missing");
  });

  it("checks every prefix before cleanup removes even the first object", async () => {
    s3.put(ARTWORK);
    const list = vi.spyOn(S3MediaBucket.prototype, "listMedia").mockImplementation(async function* (prefix) {
      if (prefix === "orders/ord-1/") yield { kind: "object" as const, key: "orders/ord-1/artwork.jpg" };
      if (prefix === "tmp/ord-1/") yield { kind: "multipart_upload" as const, key: "tmp/ord-10/a", id: "u" };
    });
    try {
      expect(await failure(run({ op: "cleanup" }))).toBe("The listing is outside the order prefix");
      expect(s3.requests).toEqual([]);
      expect(keys()).toEqual([ARTWORK]);
    } finally {
      list.mockRestore();
    }
  });

  it("gives no proof when the artwork was never where it looks", async () => {
    await begun();
    s3.entries = [];
    expect(await failure(run(DELETE))).toBe("There is no artwork to delete");
    s3.put(`${PREFIX}orders/ord-10/artwork.jpg`);
    expect(await failure(run(DELETE))).toBe("There is no artwork to delete");
    expect(await db.memory.listSweeps("ord-1")).toEqual([]);
  });

  it("gives no proof while a file cannot be deleted", async () => {
    await begun();
    s3.locked.add(ARTWORK);
    expect(await failure(run(DELETE))).toBe("The deletion cannot go on: media_remains");
    expect(keys()).toEqual([ARTWORK]);
    s3.locked.clear();
    expect((await run(DELETE)).result).toMatchObject({ objects_and_versions_absent: true });
  });

  it("gives no proof when a file turns up after the last sweep", async () => {
    await begun();
    const real = db.memory.listReceiptRevisions.bind(db.memory);
    db.faults.listReceiptRevisions = async (orderId) => {
      const revisions = await real(orderId);
      if ((await db.memory.getOrder(orderId))?.deletionState === "DELETED") s3.put(ARTWORK);
      return revisions;
    };
    expect(await failure(run(DELETE))).toBe("Media of the order is still there");
  });

  it("also deletes unfinished uploads", async () => {
    await begun();
    s3.startUpload(`${PREFIX}tmp/ord-1/photo.jpg`);
    await run(DELETE);
    expect(s3.uploads).toEqual([]);
  });

  it("gives no proof when the store loses the copy of the vendor, or another copy holds the receipt back", async () => {
    await begun();
    db.faults.closeExternalCopies = ({ orderId }) => db.memory.closeExternalCopies({ orderId, copies: [] });
    expect(await failure(run(DELETE))).toBe("The outstanding vendor ticket does not match");

    db = new Database(() => nowMs);
    options.openStore = db.open;
    s3.entries = [];
    await begun();
    db.faults.closeExternalCopies = ({ orderId, copies }) =>
      db.memory.closeExternalCopies({ orderId, copies: [...copies, { copyId: "other", kind: "ai_vendor" }] });
    expect(await failure(run(DELETE))).toBe("The outstanding vendor ticket does not match");
  });

  it("gives no proof when an earlier receipt was FINAL", async () => {
    await begun();
    const real = db.memory.listReceiptRevisions.bind(db.memory);
    db.faults.listReceiptRevisions = async (orderId) => {
      const [first, ...others] = await real(orderId);
      return [{ ...first!, status: "FINAL" }, ...others];
    };
    expect(await failure(run(DELETE))).toBe("Invalid provisional history");
    expect(await failure(run({ op: "begin" }))).toBe("There is no first receipt that is PROVISIONAL");
  });

  it("refuses an order with another copy, another ledger entry or no deletion", async () => {
    expect(await failure(run({ op: "begin" }))).toBe("The order does not exist");
    expect(await failure(run(DELETE))).toBe("The order does not exist");
    await prepare();
    expect(await failure(run(DELETE))).toBe("The deletion of the order has not begun");
    expect(keys()).toEqual([ARTWORK]);
    await run({ op: "begin" });
    expect(await failure(run({ op: "prepare" }))).toBe("The order is already being deleted");
    await run(DELETE);
    expect(await failure(run({ ...DELETE, ledger: { ...LEDGER, seq: 42 } }))).toBe("Unexpected error");
    expect(await failure(run({ ...DELETE, vendorOrderId: "ord_2" }))).toBe("The order has another external copy");
  });

  it("does not take a file for its own that is at the key already", async () => {
    s3.put(ARTWORK, "another picture", "image/jpeg");
    expect(await failure(run({ op: "prepare" }))).toBe("The artwork behind the link is not the one of this order");
    expect(s3.entries.map(({ bytes }) => bytes)).toEqual(["another picture"]);
  });

  it("prepares nothing when the listing shows more than the artwork, or does not show it", async () => {
    s3.put(`${PREFIX}tmp/ord-1/x`);
    const refused = "The listing does not have exactly the artwork";
    expect(await failure(run({ op: "prepare" }))).toBe(refused);
    const { fetch: send } = options;
    options.fetch = (async (url: string, init?: RequestInit) => {
      const reply = await send!(url, init);
      s3.entries = [];
      return reply;
    }) as typeof fetch;
    expect(await failure(run({ op: "prepare" }))).toBe(refused);
  });

  it("does not believe a delete that says it worked", async () => {
    s3.put(ARTWORK);
    const { fetch: send } = options;
    options.fetch = (async (url: string, init?: RequestInit) =>
      init?.method === "POST" ? xml("DeleteResult", "") : send!(url, init)) as typeof fetch;
    expect(await failure(run({ op: "cleanup" }))).toBe("Media of the order is still there");
  });

  it("gives no link that does not work", async () => {
    await prepare();
    const requests = s3.requests.length;
    await prepare();
    const last = s3.requests.length - requests - 1;
    for (const reply of [
      () => error(403, "AccessDenied"),
      () => new Response("x", { headers: { "content-type": "text/html" } }),
      () => Promise.reject(new TypeError(`fetch failed: https://${HOST}/secret`)),
    ]) {
      s3.answerNext(reply, last);
      expect(await failure(run({ op: "prepare" }))).toBe("The link to the artwork does not work");
    }
  });

  it("cleans up after a run that broke off, without a store", async () => {
    options.openStore = async () => {
      throw new Error("no database");
    };
    s3.put(ARTWORK);
    s3.put(`${PREFIX}tmp/ord-1/x`);
    s3.startUpload(`${PREFIX}orders/ord-1/y`);
    s3.put("orders/ord-1/real.jpg");
    expect((await run({ op: "cleanup" })).result).toEqual({});
    expect([keys(), s3.uploads]).toEqual([["orders/ord-1/real.jpg"], []]);
    s3.put(ARTWORK);
    s3.locked.add(ARTWORK);
    expect(await failure(run({ op: "cleanup" }))).toBe("Storage request failed");
  });

  it("proves nothing with a store in memory, or with one that asked no database", async () => {
    const open = (store: DurableDeletionStore): DrillStore => ({
      store, statements: () => 5, close: async () => {}, bind: async () => "", recordListing: async () => {},
    });
    options.openStore = async () => open(new InMemoryDeletionStore());
    for (const over of [{ op: "prepare" }, { op: "begin" }, DELETE]) {
      expect(await failure(run(over))).toBe("The store is not a durable one");
    }
    expect(s3.requests).toEqual([]);
    options.openStore = async (...args) => ({ ...(await db.open(...args)), statements: () => 0 });
    expect(await failure(run({ op: "prepare" }))).toBe("The store sent no statement to a database");
    expect(db.closed).toBe(db.opened);
  });

  it("gives the store no ledger entry that the caller has not witnessed", async () => {
    let deleteOrder: WitnessedDeleteOrder;
    const operations: string[] = [];
    options.openStore = (env, given) => {
      deleteOrder = given.deleteOrder;
      operations.push(given.op);
      return db.open(env, given);
    };
    await prepare();
    await run({ op: "begin" });
    const refused = "The request has no ledger entry for this deletion";
    expect(await failure(deleteOrder!("ord-1", 2))).toBe(refused);
    await run(DELETE);
    expect(await deleteOrder!("ord-1", 2)).toEqual({ ledgerSeq: 41, headHash: LEDGER.headHash });
    expect(await failure(deleteOrder!("ord-1", 1))).toBe(refused);
    expect(await failure(deleteOrder!("ord-2", 2))).toBe(refused);
    expect(operations).toEqual(["prepare", "begin", "delete"]);
  });

  const secret = "https://bucket.example.com/key?X-Amz-Signature=0123abcd";
  it.each([
    ["an unknown operation", { op: secret }, "op"],
    ["another generation", { op: "begin", generation: 2 }, "generation"],
    ["an order id with a slash", { op: "begin", orderId: "a/b" }, "orderId"],
    ["an order id as a number", { op: "begin", orderId: 7 }, "orderId"],
    ["an order id that is too long", { op: "begin", orderId: "x".repeat(65) }, "orderId"],
    ["a field too many", { op: "begin", [secret]: 1 }, "request"],
    ["another vendor", { ...DELETE, vendor: "other" }, "vendor"],
    ["a vendor order id with a blank", { ...DELETE, vendorOrderId: "a b" }, "vendorOrderId"],
    ["no ledger entry", { ...DELETE, ledger: undefined }, "ledger"],
    ["ledger entry 0", { ...DELETE, ledger: { ...LEDGER, seq: 0 } }, "ledger.seq"],
    ["a hash in capitals", { ...DELETE, ledger: { ...LEDGER, headHash: "A".repeat(64) } }, "ledger.headHash"],
  ])("refuses %s before any request", async (_name, over, field) => {
    expect(await failure(run(over))).toBe(`The request is not valid at: ${field}`);
    expect([s3.requests.length, db.opened]).toEqual([0, 0]);
  });

  it("stays in staging, below the folder of the run, and names a wrong setting without its value", async () => {
    for (const op of ["prepare", "cleanup"]) {
      for (const RAPT_ENVIRONMENT of ["production", "Staging", "staging2"]) {
        options.env = { ...ENV, RAPT_ENVIRONMENT };
        expect(await failure(run({ op }))).toBe("RAPT_ENVIRONMENT is not staging");
      }
      const folders = ["", "orders/", "drills/", "drills/1", "/drills/1/", "drills/../", "drills//", "x/drills/1/"];
      for (const folder of folders) {
        options.env = { ...ENV, RAPT_STORE_PREFIX: folder };
        expect(await failure(run({ op }))).toBe("RAPT_STORE_PREFIX is not a folder below drills/");
      }
      options.env = { ...ENV, R2_BUCKET_MEDIA: " ", R2_ACCESS_KEY_ID: undefined };
      expect(await failure(run({ op }))).toBe("Missing environment: R2_ACCESS_KEY_ID, R2_BUCKET_MEDIA");
      options.env = { ...ENV, CLOUDFLARE_ACCOUNT_ID: "evil.example.com/" };
      expect(await failure(run({ op }))).toBe("CLOUDFLARE_ACCOUNT_ID is not a bare lower-case account id");
      options.env = { ...ENV, R2_BUCKET_MEDIA: "a/b" };
      expect(await failure(run({ op }))).toBe("R2 bucket name is not valid");
    }
    expect([s3.requests.length, db.opened]).toEqual([0, 0]);
  });

  it("shows no text of an error that is not its own", () => {
    expect(describeDrillError(new TypeError(secret))).toBe("Unexpected error");
    expect(describeDrillError("text")).toBe("Unexpected error");
  });
});

describe("deletion drill as a child process", () => {
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "deletion-drill-"));
    const root = fileURLToPath(new URL("../../", import.meta.url));
    symlinkSync(join(root, "node_modules"), join(dir, "node_modules"));
    symlinkSync(join(root, "drizzle"), join(dir, "drizzle"));
    writeFileSync(join(dir, "fake-s3.js"), ts.transpileModule(readFileSync(join(root, "tests/deletion/fake-s3.ts"), "utf8"),
      { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText);
    writeFileSync(join(dir, "package.json"), '{"type":"module"}');
    writeFileSync(join(dir, "network.js"), `
      import { closeSync, existsSync, readFileSync, writeFileSync } from "node:fs";
      import { deserialize, serialize } from "node:v8";
      import pg from "pg";
      import { FakeS3 } from "./fake-s3.js";
      const fixture = existsSync("fixture") ? JSON.parse(readFileSync("fixture", "utf8")) : {};
      if (process.env.DRILL_FAULT === "deadline") {
        const timer = globalThis.setTimeout;
        globalThis.setTimeout = (fn, ms, ...args) => timer(fn, ms === 59_000 ? 10 : ms, ...args);
      }
      // Route the job's connection into this test's own empty database.
      const connect = pg.Client.prototype.connect;
      pg.Client.prototype.connect = function (...args) {
        if (this.database !== "drills" || !fixture.database) throw new Error();
        this.database = this.connectionParameters.database = fixture.database;
        return connect.apply(this, args);
      };
      let queries = 0;
      let savingListing = false;
      const query = pg.Client.prototype.query;
      pg.Client.prototype.query = function (...args) {
        queries++;
        const statement = args[0].text ?? args[0];
        if (fixture.stopAfterListing && statement.includes("update drill_deletion_runs")) savingListing = true;
        if (savingListing && statement === "commit") {
          return query.apply(this, args).then(() => process.kill(process.pid, "SIGKILL"));
        }
        if (statement.includes("create table if not exists drill_deletion_runs")) {
          // Observe the DDL session itself, without counting the test probe as a drill query.
          return query.call(this, \`select 1 from pg_locks
            where pid = pg_backend_pid() and locktype = 'advisory' and granted and mode = 'ExclusiveLock'
              and objsubid = 1 and ((classid::bigint << 32) | objid::bigint) = hashtextextended('drill_deletion_runs', 0)\`)
            .then(({ rowCount }) => {
              writeFileSync("ddl-lock", String(rowCount));
              return query.apply(this, args);
            });
        }
        return query.apply(this, args);
      };
      const s3 = new FakeS3({ host: "${HOST}", region: "auto", bucket: "${BUCKET}", keepsVersions: false,
        now: Date.now, pageSize: 1 });
      if (existsSync("objects")) Object.assign(s3, deserialize(readFileSync("objects")));
      if (fixture.extra) {
        s3.put("${ARTWORK}.extra");
        for (const suffix of ["a", "b", "c"]) s3.startUpload("${ARTWORK}." + suffix);
      }
      globalThis.fetch = async (url, init) => {
        if (process.env.DRILL_FAULT) {
          if (process.env.DRILL_FAULT === "closed") queueMicrotask(() => {
            closeSync(2);
            throw new Error("fixture detail");
          });
          if (process.env.DRILL_FAULT === "exception") queueMicrotask(() => { throw new Error("fixture detail"); });
          if (process.env.DRILL_FAULT === "rejection") void Promise.reject(new Error("fixture detail"));
          await new Promise(resolve => setTimeout(resolve, 100));
          throw new Error("fixture detail");
        }
        if (fixture.fail && url.includes("X-Amz-Signature")) throw new Error(url);
        const response = await s3.fetch(url, init);
        writeFileSync("objects", serialize({ entries: s3.entries, uploads: s3.uploads }));
        if (fixture.crash && init.method === "POST") process.kill(process.pid, "SIGKILL");
        return response;
      };
      process.on("exit", () => writeFileSync("counts", JSON.stringify({ postgres: queries, logA: s3.requests.length })));
    `);
    const { options: compiler } = ts.getParsedCommandLineOfConfigFile(join(root, "tsconfig.json"), {}, {
      ...ts.sys,
      onUnRecoverableConfigFileDiagnostic: () => {},
    })!;
    const entry = join(root, "src/drills/deletion.ts");
    ts.createProgram([entry], { ...compiler, outDir: join(dir, "dist"), noCheck: true }).emit();
  }, 60_000);
  afterAll(() => rmSync(dir, { recursive: true }));
  const args = ["--import", "./network.js", "dist/drills/deletion.js"];
  const start = (over: object | string, env: NodeJS.ProcessEnv = ENV) =>
    spawnSync(process.execPath, args, {
      cwd: dir,
      env, timeout: 60_000,
      input: typeof over === "string" ? over : JSON.stringify({ orderId: "ord-1", generation: 1, ...over }),
      encoding: "utf8",
    });

  it("answers with one compact JSON object and nothing else", () => {
    const { status, stdout, stderr } = start({ op: "cleanup" });
    expect({ status, stderr }).toEqual({ status: 0, stderr: "" });
    // Three prefixes, objects and uploads of each, before and after.
    expect(stdout).toBe('{"requests":{"logA":12,"postgres":0},"result":{}}');
  }, 30_000);

  it.each(["exception", "rejection", "deadline"])("reports only fixed text for %s", fault => {
    const message = fault === "deadline" ? "Out of time" : "Unexpected error";
    expect(start({ op: "cleanup" }, { ...ENV, DRILL_FAULT: fault })).toMatchObject({
      status: 1, stdout: "", stderr: `Deletion drill failed: ${message}\n`,
    });
  });

  it("exits with status 1 even when stderr is closed", () => {
    expect(start({ op: "cleanup" }, { ...ENV, DRILL_FAULT: "closed" }))
      .toMatchObject({ status: 1, stdout: "", stderr: "" });
  });

  it("enforces the deadline while stdin is still open", async () => {
    const child = spawn(process.execPath, args, {
      cwd: dir, env: { ...ENV, DRILL_FAULT: "deadline" }, timeout: 5_000,
    });
    let stdout = "", stderr = "";
    child.stdout.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
    const [status, signal] = await once(child, "close");
    expect({ status, signal, stdout, stderr }).toEqual({
      status: 1, signal: null, stdout: "", stderr: "Deletion drill failed: Out of time\n",
    });
  }, 10_000);

  it("writes nothing to stdout after an error and requires job-local PostgreSQL", () => {
    const failed = (message: string) => ({ status: 1, stdout: "", stderr: `Deletion drill failed: ${message}\n` });
    expect(start("{")).toMatchObject(failed("The request is not JSON"));
    for (const over of [{ op: "prepare" }, { op: "begin" }, DELETE]) {
      const refused = failed("Expected the job-local PostgreSQL database");
      expect(start(over)).toMatchObject(refused);
      const local = { ...ENV, PGHOST: "127.0.0.1", PGUSER: "postgres", PGPORT: "5432", PGDATABASE: "drills" };
      for (const change of [{ PGHOST: "remote.invalid" }, { PGUSER: "other" }, { PGDATABASE: "other" }]) {
        expect(start(over, { ...local, ...change })).toMatchObject(refused);
      }
    }
  }, 30_000);
  describeWithDatabase("on job-local PostgreSQL", (test) => {
    it("survives lost replies, a crash during removal and a failed prepare across processes", async () => {
      const pg = { PGHOST: "127.0.0.1", PGUSER: "postgres", PGDATABASE: "drills", PGPORT: String(test.connection().port) };
      function child(request: object, fixture = {}, overrides = {}) {
        writeFileSync(join(dir, "fixture"), JSON.stringify({ database: test.name, ...fixture }));
        return start(request, { ...ENV, ...pg, ...overrides });
      }
      function success(request: object) {
        const { status, stdout, stderr } = child(request);
        expect({ status, stderr }).toEqual({ status: 0, stderr: "" });
        const answer = JSON.parse(stdout);
        expect(answer.requests).toEqual(JSON.parse(readFileSync(join(dir, "counts"), "utf8")));
        return answer;
      }
      const prepare = { op: "prepare" }, begin = { op: "begin" }, cleanup = { op: "cleanup" };
      const first = success(prepare);
      expect(readFileSync(join(dir, "ddl-lock"), "utf8")).toBe("1");
      const retry = success(prepare);
      expect(first.requests.postgres).toBeGreaterThan(retry.requests.postgres);
      expect(first.result.artworkSha256).toBe(retry.result.artworkSha256);
      expect(success(begin).result).toEqual({ generation: 2 });
      expect(success(begin).result).toEqual({ generation: 2 });
      const refused = { status: 1, stdout: "" };
      // The listing has committed, but the vendor copy has not yet been recorded.
      expect(child(DELETE, { stopAfterListing: true, extra: true }).signal).toBe("SIGKILL");
      expect(child({ ...DELETE, vendorOrderId: "changed" })).toMatchObject({
        ...refused, stderr: "Deletion drill failed: The vendor ticket does not match this run\n",
      });
      expect(child(DELETE, { crash: true }).signal).toBe("SIGKILL");
      expect(child(DELETE, {}, { RAPT_STORE_PREFIX: "drills/other/" })).toMatchObject(refused);
      expect(child({ ...DELETE, vendorOrderId: "changed" })).toMatchObject(refused);
      expect(child({ ...DELETE, ledger: { ...LEDGER, headHash: sha("another") } })).toMatchObject(refused);
      const proof = success(DELETE).result;
      expect(proof.objects_and_versions_absent).toBe(true);
      expect(success(DELETE).result).toEqual(proof);
      expect((await test.sql.query("select listing from drill_deletion_runs")).rows).toEqual([
        { listing: { objects: 2, uploads: 3, objectPages: 4, uploadPages: 5 } },
      ]);
      for (let i = 0; i < 2; i++) expect(success(cleanup).result).toEqual({});
      // The prefix occurs once in the URL. Keep the order IDs the same length as ord-1.
      const padding = 65_536 - Buffer.byteLength(JSON.stringify(retry)) - 1;
      const sized = (orderId: string, extra: number) => child({ ...prepare, orderId }, {}, {
        RAPT_STORE_PREFIX: PREFIX + "x".repeat(padding + extra) + "/",
      });
      const limit = sized("limit", 0);
      expect({ status: limit.status, bytes: Buffer.byteLength(limit.stdout) }).toEqual({ status: 0, bytes: 65_536 });
      const large = sized("large", 1);
      expect({ status: large.status, bytes: large.stdout.length, stderr: large.stderr })
        .toEqual({ status: 1, bytes: 0, stderr: "Deletion drill failed: Answer too large\n" });
      const failed = child({ ...prepare, orderId: "unfinished" }, { fail: true });
      expect(failed).toMatchObject({ ...refused, stderr: "Deletion drill failed: The link to the artwork does not work\n" });
      const cleaned = start({ ...cleanup, orderId: "unfinished" });
      expect(cleaned.status).toBe(0);
      expect(JSON.parse(cleaned.stdout).requests).toEqual({ logA: 13, postgres: 0 });
    }, 60_000);
  }, { migrate: false });

});

function sha(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}
