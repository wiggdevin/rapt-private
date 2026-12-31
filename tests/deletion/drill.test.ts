import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import jpeg from "jpeg-js";
import ts from "typescript";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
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
    return { store, statements: () => this.statements - before, close: async () => void this.closed++ };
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
        /^(Bucket list failed: 500 InternalError|The deletion cannot go on: media_remains)$/,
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
    expect(await failure(run(DELETE))).toBe("The receipt is FINAL although the vendor has a copy");

    db = new Database(() => nowMs);
    options.openStore = db.open;
    s3.entries = [];
    await begun();
    db.faults.closeExternalCopies = ({ orderId, copies }) =>
      db.memory.closeExternalCopies({ orderId, copies: [...copies, { copyId: "other", kind: "ai_vendor" }] });
    expect(await failure(run(DELETE))).toBe("Another copy holds the receipt back");
  });

  it("gives no proof when an earlier receipt was FINAL", async () => {
    await begun();
    const real = db.memory.listReceiptRevisions.bind(db.memory);
    db.faults.listReceiptRevisions = async (orderId) => {
      const [first, ...others] = await real(orderId);
      return [{ ...first!, status: "FINAL" }, ...others];
    };
    expect(await failure(run(DELETE))).toBe("A receipt was FINAL");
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
    expect(await failure(run({ op: "cleanup" }))).toBe("Bucket remove failed: 200 AccessDenied");
  });

  it("proves nothing with a store in memory, or with one that asked no database", async () => {
    const open = (store: DurableDeletionStore): DrillStore => ({ store, statements: () => 5, close: async () => {} });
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
    await begun();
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
    writeFileSync(join(dir, "package.json"), '{"type":"module"}');
    writeFileSync(join(dir, "network.js"), `
      globalThis.fetch = async (url) => {
        const root = url.includes("uploads=") ? "ListMultipartUploadsResult" : "ListBucketResult";
        return new Response("<" + root + "><IsTruncated>false</IsTruncated></" + root + ">");
      };`);
    const { options: compiler } = ts.getParsedCommandLineOfConfigFile(join(root, "tsconfig.json"), {}, {
      ...ts.sys,
      onUnRecoverableConfigFileDiagnostic: () => {},
    })!;
    const entry = join(root, "src/drills/deletion.ts");
    ts.createProgram([entry], { ...compiler, outDir: join(dir, "dist"), noCheck: true }).emit();
  }, 60_000);
  afterAll(() => rmSync(dir, { recursive: true }));
  const start = (over: object | string) =>
    spawnSync(process.execPath, ["--import", "./network.js", "dist/drills/deletion.js"], {
      cwd: dir,
      env: ENV,
      input: typeof over === "string" ? over : JSON.stringify({ orderId: "ord-1", generation: 1, ...over }),
      encoding: "utf8",
    });

  it("answers with one compact JSON object and nothing else", () => {
    const { status, stdout, stderr } = start({ op: "cleanup" });
    expect({ status, stderr }).toEqual({ status: 0, stderr: "" });
    // Three prefixes, objects and uploads of each, before and after.
    expect(stdout).toBe('{"requests":{"logA":12,"postgres":0},"result":{}}');
  }, 30_000);

  it("writes nothing to stdout after an error, and stops without a durable store", () => {
    const failed = (message: string) => ({ status: 1, stdout: "", stderr: `Deletion drill failed: ${message}\n` });
    expect(start("{")).toMatchObject(failed("The request is not JSON"));
    for (const over of [{ op: "prepare" }, { op: "begin" }, DELETE]) {
      expect(start(over)).toMatchObject(failed("There is no durable store yet"));
    }
  }, 30_000);
});

function sha(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}
