import { beforeEach, describe, expect, it } from "vitest";
import type { LedgerReinstatement, LedgerSnapshot } from "../../src/edge/content.js";
import { EDGE_PUBLICATION_BUDGET_MS, publishEdgeJwks, type EdgePublisherOptions } from "../../src/edge/publisher.js";
import { createEdgeRefDeriver } from "../../src/edge/refs.js";
import { pinnedKeysFromJwks } from "../../src/edge/signer.js";
import { memoryRollbackStore, openEdgeHead, type EdgeHeadPayload } from "../../src/edge/verifier.js";
import {
  copy,
  edition,
  EDGE_BUCKET,
  HEAD_PATH,
  newSigner,
  personalized,
  pin,
  refs,
  scan,
  setup,
  shardPaths,
  snapshot,
  T0,
  type TestSnapshot,
  type World,
} from "./support.js";

async function head(w: World, keys = w.keys): Promise<EdgeHeadPayload> {
  const opened = await openEdgeHead(w.r2.objects.get(HEAD_PATH)!.body, keys);
  if (!opened.ok) throw new Error(opened.reason);
  return opened.value.head;
}

const WITHDRAWN = { status: "withdrawn", scope: "edition" };
const WITHDRAWN_COPY = { status: "withdrawn", scope: "copy" };
const EDITION_OFF = { status: "unavailable", reason: "edition_unavailable" };

describe("edge manifest publisher", () => {
  let w: World;
  beforeEach(() => {
    w = setup();
  });

  it("bootstraps once, uploads shards before the head, and serves a scan", async () => {
    await expect(w.publisher().publish()).rejects.toMatchObject({ code: "pointer_missing" });
    const result = await w.publisher().bootstrap({ generation: 1 });
    expect(result).toMatchObject({ status: "published", generation: 1, ledgerSeq: 10, shardsUploaded: 1, warnings: {} });
    expect(w.r2.requests.filter((r) => r.method === "PUT").map((r) => r.path.split("/")[3])).toEqual([
      "shards",
      "head.json",
    ]);
    await expect(w.publisher().bootstrap({ generation: 5 })).rejects.toMatchObject({ code: "pointer_exists" });

    expect(await scan(w, "alpha")).toMatchObject({ status: "active", edition: { design_id: "design-alpha" } });
    expect(await scan(w, "gift")).toEqual({ status: "unavailable", reason: "identity_required" });
    expect(await scan(w, "gift", personalized())).toMatchObject({ status: "active" });
    expect(await scan(w, "nope")).toEqual({ status: "unavailable", reason: "unknown_edition" });
  });

  it("stores the documented headers", async () => {
    await w.publisher().bootstrap({ generation: 1 });
    const shardPath = [...w.r2.objects.keys()].find((k) => k.includes("/shards/"))!;
    expect(w.r2.objects.get(HEAD_PATH)?.headers).toMatchObject({
      "cache-control": "public, max-age=0, s-maxage=30, must-revalidate",
      "content-type": "application/json",
    });
    expect(w.r2.objects.get(shardPath)?.headers["cache-control"]).toBe("public, max-age=31536000, immutable");
  });

  it("publishes a withdrawal of an edition, a copy and an order", async () => {
    await w.publisher().bootstrap({ generation: 1 });
    w.ledger.current = snapshot({
      seq: 13,
      withdrawnEditionIds: ["alpha"], // Still listed as active: withdrawal wins.
      withdrawnCopies: [{ copyId: "copy-7", editionId: "beta" }],
      deletedOrders: [{ orderId: "ord-7", editionId: "gift", copyIds: ["copy-9"] }],
    });
    expect(await w.publisher().publish()).toMatchObject({ status: "published", generation: 2, ledgerSeq: 13 });
    expect(await scan(w, "alpha")).toEqual({ status: "withdrawn", scope: "edition" });
    expect(await scan(w, "beta", copy("copy-7"))).toEqual(WITHDRAWN_COPY);
    expect(await scan(w, "beta", copy("copy-8"))).toMatchObject({ status: "active" });
    // The live check still says "entitled": the manifest wins.
    expect(await scan(w, "gift", personalized({ orderRef: refs.orderRef("ord-7") }))).toEqual(WITHDRAWN_COPY);
    expect(await scan(w, "gift", personalized({ copyRef: refs.copyRef("copy-9") }))).toEqual(WITHDRAWN_COPY);
    expect(await scan(w, "gift", personalized())).toMatchObject({ status: "active" });
  });

  it("skips an identical young head and re-signs an older one without touching shards", async () => {
    await w.publisher().bootstrap({ generation: 1 });
    w.clock.ms += 29_999;
    expect((await w.publisher().publish()).status).toBe("unchanged");
    w.clock.ms += 1;
    expect(await w.publisher().publish()).toMatchObject({ status: "published", generation: 2, shardsUploaded: 0 });
    expect(Date.parse((await head(w)).expires_at)).toBe(w.clock.ms + 600_000);
  });

  it("dates a head from before the ledger read", async () => {
    await w.publisher().bootstrap({ generation: 1 });
    w.clock.ms += 60_000;
    const start = w.clock.ms;
    const ledger = {
      readSnapshot: async () => {
        w.clock.ms += 20_000;
        return { ...snapshot({ seq: 11 }), readAtMs: w.clock.ms };
      },
    };
    expect((await w.publisher({ ledger }).publish()).expiresAt).toBe(new Date(start + 600_000).toISOString());
  });

  it("two publishers racing: the loser gets 412, re-reads, and the withdrawal survives", async () => {
    await w.publisher().bootstrap({ generation: 1 });
    // The slow one read the ledger before the withdrawal and pauses just before its head PUT.
    let resume = () => {};
    const paused = new Promise<void>((reached) => {
      w.r2.before = async (method, path) => {
        if (method !== "PUT" || path !== HEAD_PATH) return;
        w.r2.before = () => {};
        reached();
        await new Promise<void>((r) => (resume = r));
      };
    });
    w.ledger.current = snapshot({ seq: 11, activeEditions: [edition("alpha"), edition("beta", { publicationRev: 2 })] });
    const slow = w.publisher().publish();
    await paused;
    w.ledger.current = snapshot({ seq: 12, withdrawnEditionIds: ["alpha"] });
    expect(await w.publisher().publish()).toMatchObject({ generation: 2, ledgerSeq: 12 });
    resume();
    await slow;

    expect(w.r2.requests.filter((r) => r.path === HEAD_PATH && r.status === 412)).toHaveLength(1);
    expect(await head(w)).toMatchObject({ ledger_seq: 12 });
    expect(await scan(w, "alpha")).toEqual({ status: "withdrawn", scope: "edition" });
  });

  it("many publishers at once under R2's write limit: generations only go up by one", async () => {
    await w.publisher().bootstrap({ generation: 1 });
    w.r2.rateLimit = true;
    const seen: number[] = [1];
    w.r2.after = () => {
      const { payload } = JSON.parse(w.r2.text(HEAD_PATH)) as { payload: string };
      const { generation } = JSON.parse(Buffer.from(payload, "base64url").toString()) as EdgeHeadPayload;
      if (generation !== seen.at(-1)) seen.push(generation);
    };
    let seq = 10;
    const ledger = { readSnapshot: async () => ({ ...snapshot({ seq: ++seq }), readAtMs: w.clock.ms }) };
    let n = 0;
    const random = () => (n++ % 7) / 7;
    await Promise.allSettled(
      Array.from({ length: 6 }, () => w.publisher({ ledger, random, maxAttempts: 20 }).publish()),
    );
    expect(w.r2.requests.some((r) => r.status === 412 || r.status === 429)).toBe(true);
    expect(seen.length).toBeGreaterThan(1);
    expect(seen).toEqual(seen.map((_, i) => i + 1));
  });

  it("refuses a ledger read that is behind the public head", async () => {
    await w.publisher().bootstrap({ generation: 1 });
    const before = w.r2.text(HEAD_PATH);
    for (const stale of [{ seq: 9 }, { epoch: 0, seq: 50 }]) {
      w.ledger.current = snapshot(stale);
      await expect(w.publisher().publish()).rejects.toMatchObject({ code: "ledger_behind_pointer" });
    }
    expect(w.r2.text(HEAD_PATH)).toBe(before);
  });

  it("at the same ledger position accepts a restriction and holds back a grant", async () => {
    await w.publisher().bootstrap({ generation: 1 });
    w.ledger.current = snapshot({
      activeEditions: [edition("alpha", { publicationRev: 9 }), edition("beta"), edition("gift"), edition("new")],
      withdrawnEditionIds: ["gift"],
      withdrawnCopies: [{ copyId: "c", editionId: "beta" }],
    });
    expect((await w.publisher().publish()).warnings).toEqual({ grant_held_back: 2 });
    expect(await scan(w, "alpha")).toMatchObject({ status: "active", edition: { publication_rev: 1 } });
    expect(await scan(w, "beta", copy("c"))).toEqual(WITHDRAWN_COPY);
    expect(await scan(w, "gift")).toEqual(WITHDRAWN);
    expect(await scan(w, "new")).toEqual({ status: "unavailable", reason: "unknown_edition" });

    w.ledger.current = { ...w.ledger.current, seq: 11 };
    await w.publisher().publish();
    expect(await scan(w, "new")).toMatchObject({ status: "active" });
    expect(await scan(w, "alpha")).toMatchObject({ edition: { publication_rev: 9 } });
  });

  it.each([
    { bundleUrl: "HTTPS://cdn.example.com/r/" },
    { bundleUrl: " https://cdn.example.com/r/" },
    { bundleUrl: "https:cdn.example.com/r/" },
    { publicationRev: 2 ** 53 },
    { releaseEpoch: 2 ** 53 },
  ])("an odd row %o never makes the shard unreadable for the others", async (over) => {
    w.ledger.current = snapshot({ activeEditions: [edition("alpha"), edition("odd", over)], withdrawnEditionIds: ["beta"] });
    await w.publisher().bootstrap({ generation: 1 });
    expect(await scan(w, "alpha")).toMatchObject({ status: "active" });
    expect(await scan(w, "beta")).toEqual({ status: "withdrawn", scope: "edition" });
  });

  it("at the same ledger position lets an edition start to need an entitlement", async () => {
    await w.publisher().bootstrap({ generation: 1 });
    w.ledger.current = snapshot({ activeEditions: [edition("alpha", { genericPublic: false })] });
    expect((await w.publisher().publish()).warnings).toEqual({});
    expect(await scan(w, "alpha")).toEqual({ status: "unavailable", reason: "identity_required" });
    w.ledger.current = snapshot();
    expect((await w.publisher().publish()).warnings).toMatchObject({ grant_held_back: 3 });
    expect(await scan(w, "alpha")).toEqual({ status: "unavailable", reason: "identity_required" });
  });

  it("a shard too large for players stops the publication, and nothing in the bucket changes", async () => {
    const PLAYS = { status: "active" };
    await w.publisher().bootstrap({ generation: 1 });
    const bucket = () => [...w.r2.objects].map(([path, o]) => [path, o.etag, Buffer.from(o.body).toString()]);
    const before = bucket();
    const sent = w.r2.requests.length;
    const withdrawnCopies = Array.from({ length: 230_000 }, (_, i) => ({ copyId: `c${i}`, editionId: "alpha" }));
    w.ledger.current = snapshot({ seq: 11, withdrawnCopies, withdrawnEditionIds: ["beta"] });
    await expect(w.publisher().publishNow({ epoch: 1, seq: 11 })).rejects.toMatchObject({ code: "shard_too_large" });
    // Withdrawing the edition as well is not enough while its copies are listed.
    w.ledger.current = snapshot({ seq: 11, withdrawnCopies, withdrawnEditionIds: ["alpha", "beta"] });
    await expect(w.publisher().publish()).rejects.toMatchObject({ code: "shard_too_large" });
    expect(w.alerts).toEqual([1, 2].map(() => ({ code: "shard_too_large", count: 1 })));
    expect(new Set(w.r2.requests.slice(sent).map((r) => r.method))).toEqual(new Set(["GET"])); // Nothing was written.
    expect(bucket()).toEqual(before);

    // The old generation is live, so the withdrawal of `beta` is not public either. Then every card stops.
    expect((await head(w)).generation).toBe(1);
    expect(await scan(w, "beta")).toMatchObject(PLAYS);
    w.clock.ms += 600_000;
    for (const id of ["alpha", "beta"]) expect(await scan(w, id)).toEqual({ status: "unavailable", reason: "expired" });

    // The way out in docs/edge/manifest-v2.md: the edition is withdrawn and its copies are not listed.
    w.ledger.current = snapshot({ seq: 12, withdrawnEditionIds: ["alpha", "beta"] });
    const { generation, warnings } = await w.publisher().publish();
    expect({ generation, warnings }).toEqual({ generation: 2, warnings: {} });
    for (const id of ["alpha", "beta"]) expect(await scan(w, id)).toEqual(WITHDRAWN);
    expect(await scan(w, "alpha", copy("c7"))).toMatchObject({ status: "withdrawn" });
  }, 30_000); // Hashes 230,000 ids twice, which takes seconds on a CI runner.

  /** 32 shards, so that the check needs several batches. */
  const spread = () => Array.from({ length: 1400 }, (_, i) => edition(`e-${i}`));

  it.each(["published", "unchanged"])("finds every lost or damaged shard after a publish that is %s", async (status) => {
    w.ledger.current = snapshot({ activeEditions: spread() });
    const { shardBits } = await w.publisher().bootstrap({ generation: 1 });
    expect(2 ** shardBits).toBeGreaterThan(16);
    const damage = () =>
      shardPaths(w).forEach((path, i) => {
        const object = w.r2.objects.get(path)!;
        if (i % 3 === 0) w.r2.objects.delete(path);
        else if (i % 3 === 1) w.r2.objects.set(path, { ...object, etag: '"cut"', body: object.body.slice(0, 20) });
      });
    const good = new Map([...w.r2.objects].map(([path, o]) => [path, Buffer.from(o.body).toString()]));
    const paths = shardPaths(w);
    damage();
    w.clock.ms += status === "published" ? 60_000 : 1000;
    const damaged = paths.filter((_, i) => i % 3 !== 2).length;
    expect(await w.publisher().publish()).toMatchObject({ status, warnings: { published_shard_restored: damaged } });
    expect(w.alerts).toEqual([{ code: "published_shard_restored", count: damaged }]);
    for (const path of paths) expect(w.r2.text(path)).toBe(good.get(path));
    w.clock.ms += 60_000;
    expect((await w.publisher().publish()).warnings).toEqual({});
  });

  it("does not fail or hold up a publish when the shards cannot be checked, and says so", async () => {
    w.ledger.current = snapshot({ activeEditions: spread() });
    await w.publisher().bootstrap({ generation: 1 });
    const total = shardPaths(w).length;
    w.clock.ms += 60_000;
    let reads = 0;
    w.r2.before = (method, path) => {
      if (method !== "GET" || !path.includes("/shards/")) return;
      reads++;
      return new Response("", { status: 503 });
    };
    const result = await w.publisher().publish();
    expect(result).toMatchObject({ status: "published", generation: 2 });
    expect(result.warnings).toEqual({ published_shard_unverified: total });
    expect(reads).toBe(8); // One failed batch is enough.
  });

  it("one shard that cannot be read does not keep the others from being repaired", async () => {
    w.ledger.current = snapshot({ activeEditions: spread() });
    await w.publisher().bootstrap({ generation: 1 });
    const paths = shardPaths(w);
    w.r2.objects.delete(paths.at(-1)!);
    w.r2.before = (method, path) =>
      method === "GET" && path === paths[0] ? new Response("", { status: 503 }) : undefined;
    w.clock.ms += 60_000;
    expect((await w.publisher().publish()).warnings).toEqual({
      published_shard_unverified: 1,
      published_shard_restored: 1,
    });
    expect(shardPaths(w)).toHaveLength(paths.length);
  });

  it("reads back the shards it has just written, and repairs one that the store cut short", async () => {
    w.ledger.current = snapshot({ activeEditions: spread() });
    const cut = new Set<string>();
    w.r2.after = (method, path) => {
      if (method !== "PUT" || path === HEAD_PATH || cut.has(path)) return;
      cut.add(path);
      const object = w.r2.objects.get(path)!;
      w.r2.objects.set(path, { ...object, etag: '"cut"', body: object.body.slice(0, 20) });
    };
    const { warnings } = await w.publisher().bootstrap({ generation: 1 });
    expect(cut.size).toBe(32);
    expect(warnings).toEqual({ published_shard_restored: 32 });
    expect(await scan(w, "e-7")).toMatchObject({ status: "active" });
  });

  describe("before the head moves", () => {
    const isShard = (path: string) => path.includes("/shards/");
    const failing = (status: number) => new Response("", { status });
    beforeEach(async () => {
      w.ledger.current = snapshot({ activeEditions: spread() });
      await w.publisher().bootstrap({ generation: 1 });
      w.clock.ms += 60_000;
    });

    it("uploads the reused shards that are gone or cut, also when no shard can be read back", async () => {
      const [gone, cut, ...others] = shardPaths(w) as [string, string, ...string[]];
      const good = new Map(shardPaths(w).map((path) => [path, w.r2.text(path)]));
      w.r2.objects.delete(gone);
      w.r2.objects.set(cut, { ...w.r2.objects.get(cut)!, etag: '"cut"', body: new Uint8Array(20) });
      let atHeadWrite = new Map<string, string>();
      w.r2.before = (method, path) => {
        if (method === "GET" && isShard(path)) return failing(503);
        if (method === "PUT" && path === HEAD_PATH) atHeadWrite = new Map([...good.keys()].map((p) => [p, w.r2.text(p)]));
      };
      expect(await w.publisher().publish()).toMatchObject({
        generation: 2,
        shardsUploaded: 0,
        warnings: { published_shard_restored: 2, published_shard_unverified: others.length + 2 },
      });
      expect(atHeadWrite).toEqual(good);
    });

    it.each([
      [503, { name: "EdgePublishFailedError", attempts: 6 }],
      [403, { name: "EdgeStoreError", operation: "head", status: 403 }],
    ])("leaves the head alone when it cannot check the shards: %s", async (status, error) => {
      const [gone] = shardPaths(w) as [string];
      w.r2.objects.delete(gone);
      w.r2.before = (method, path) => (method === "HEAD" && path === gone ? failing(status) : undefined);
      const sent = w.r2.requests.length;
      await expect(w.publisher().publish()).rejects.toMatchObject(error);
      expect(w.r2.requests.slice(sent).filter((r) => r.method === "PUT")).toEqual([]);
      expect((await head(w)).generation).toBe(1);
      expect(w.alerts).toEqual([{ code: "publish_failed", count: 1 }]);
    });

    it("reads a shard when the store does not say its size", async () => {
      const [gone] = shardPaths(w) as [string];
      w.r2.objects.delete(gone);
      let there = false;
      w.r2.before = (method, path) => {
        if (method === "HEAD") return new Response(null, { headers: { etag: '"e"' } });
        if (method === "PUT" && path === HEAD_PATH) there = w.r2.objects.has(gone);
      };
      expect(await w.publisher().publish()).toMatchObject({ generation: 2, warnings: { published_shard_restored: 1 } });
      expect(there).toBe(true);
    });

    it("starts again when somebody else restores the shard first", async () => {
      const [gone] = shardPaths(w) as [string];
      const object = w.r2.objects.get(gone)!;
      w.r2.objects.delete(gone);
      w.r2.before = (method, path) => {
        if (method === "PUT" && path === gone) w.r2.objects.set(gone, object);
      };
      const { generation, warnings } = await w.publisher().publish();
      expect({ generation, warnings }).toEqual({ generation: 2, warnings: {} }); // It was not this run that restored it.
      expect(w.r2.requests.filter((r) => r.path === gone && r.status === 412)).toHaveLength(1);
    });
  });

  it.each([503, 403])("waits for a whole batch when one of its requests fails with %s", async (status) => {
    w.ledger.current = snapshot({ activeEditions: spread() });
    let [writes, open] = [0, 0];
    w.r2.before = async (method, path) => {
      if (method !== "PUT" || path === HEAD_PATH) return;
      if (writes++ === 0) return new Response("", { status });
      open++;
      await new Promise((resolve) => setImmediate(resolve));
      open--;
    };
    const openAtRetry: number[] = [];
    const sleep = async () => void openAtRetry.push(open);
    const run = w.publisher({ sleep }).bootstrap({ generation: 1 });
    if (status === 503) expect(await run).toMatchObject({ status: "published" });
    else await expect(run).rejects.toMatchObject({ status: 403 });
    expect(open).toBe(0);
    expect(openAtRetry).toEqual(status === 503 ? [0] : []);
  });

  describe("the publication budget", () => {
    beforeEach(async () => {
      await w.publisher().bootstrap({ generation: 1 });
      w.clock.ms += 60_000;
      w.ledger.current = snapshot({ seq: 11, withdrawnEditionIds: ["alpha"] });
    });
    /** Head and shard read, shard and head written: four requests, one after another. */
    const slow = (ms: number) => {
      w.r2.before = () => void (w.clock.ms += ms);
    };

    it("reports a withdrawal that took longer than the documented time counts on", async () => {
      slow(4_500);
      const result = await w.publisher().publish();
      expect(result).toMatchObject({ status: "published", publicationMs: 18_000, warnings: { publish_over_budget: 1 } });
      expect(w.alerts).toEqual([{ code: "publish_over_budget", count: 1 }]);
      expect(await scan(w, "alpha")).toEqual(WITHDRAWN);
    });

    it("allows exactly the budget, and does not count the check of the shards afterwards", async () => {
      slow(3_750);
      expect(await w.publisher().publish()).toMatchObject({ publicationMs: EDGE_PUBLICATION_BUDGET_MS, warnings: {} });
      expect(w.alerts).toEqual([]);
    });

    it("also measures a heartbeat that had nothing to publish, on a timer that the clock does not move", async () => {
      w.ledger.current = snapshot();
      await w.publisher().publish();
      let timer = 0;
      w.r2.before = () => void (timer += 15_001);
      const result = await w.publisher({ elapsedMs: () => timer }).publish();
      expect(result).toMatchObject({ status: "unchanged", publicationMs: 15_001, warnings: { publish_over_budget: 1 } });
    });
  });

  it("replaces wrong bytes under a new shard's name before the head points to it", async () => {
    const other = setup();
    other.ledger.current = snapshot({ seq: 11, activeEditions: [edition("next")] });
    await other.publisher().bootstrap({ generation: 1 });
    const [path] = shardPaths(other) as [string];
    await w.publisher().bootstrap({ generation: 1 });
    w.r2.objects.set(path, { body: new Uint8Array(5), etag: '"bad"', headers: {} });
    w.ledger.current = other.ledger.current;
    let atHeadWrite = "";
    w.r2.before = (method, p) => {
      if (method === "PUT" && p === HEAD_PATH) atHeadWrite = w.r2.text(path);
    };
    const result = await w.publisher().publish();
    expect(result).toMatchObject({ shardsUploaded: 0, warnings: { published_shard_restored: 1 } });
    expect(atHeadWrite).toBe(other.r2.text(path));
  });

  it("publishes nothing over a shard whose restrictions it cannot read", async () => {
    await w.publisher().bootstrap({ generation: 1 });
    for (const path of shardPaths(w)) w.r2.objects.delete(path);
    w.ledger.current = snapshot({ seq: 11, withdrawnEditionIds: ["alpha"] });
    await expect(w.publisher().publish()).rejects.toMatchObject({ code: "published_shard_unreadable" });
    expect(w.alerts).toEqual([{ code: "published_shard_unreadable", count: 1 }]);
    expect((await head(w)).generation).toBe(1);
  });

  it("recognises its own write when the reply was lost", async () => {
    await w.publisher().bootstrap({ generation: 1 });
    w.ledger.current = snapshot({ seq: 11 });
    w.r2.after = (method, path) => {
      if (method !== "PUT" || path !== HEAD_PATH) return;
      w.r2.after = () => {};
      throw new TypeError("socket closed");
    };
    expect(await w.publisher().publish()).toMatchObject({ status: "published", generation: 2 });
    expect((await head(w)).generation).toBe(2);
  });

  it("retries 429 and 5xx, gives up in the end, and does not retry a permission error", async () => {
    await w.publisher().bootstrap({ generation: 1 });
    w.clock.ms += 60_000;
    const statuses = [429, 503, 409];
    const reply = (status: number) => new Response("<Error><Code>Nope</Code></Error>", { status });
    w.r2.before = (method) => (method === "PUT" && statuses.length ? reply(statuses.shift()!) : undefined);
    expect(await w.publisher().publish()).toMatchObject({ status: "published", generation: 2 });

    w.clock.ms += 60_000;
    w.r2.before = (method) => (method === "PUT" ? reply(503) : undefined);
    await expect(w.publisher({ maxAttempts: 3 }).publish()).rejects.toMatchObject({
      name: "EdgePublishFailedError",
      attempts: 3,
    });
    w.r2.before = () => reply(403);
    const sent = w.r2.requests.length;
    await expect(w.publisher().publish()).rejects.toMatchObject({ name: "EdgeStoreError", status: 403 });
    expect(w.r2.requests.length).toBe(sent + 1);
  });

  it("survives five failures in a row, and never waits longer than five seconds", async () => {
    await w.publisher().bootstrap({ generation: 1 });
    w.clock.ms += 60_000;
    let failures = 5;
    w.r2.before = (method) => (method === "PUT" && failures-- > 0 ? new Response("", { status: 503 }) : undefined);
    const waits: number[] = [];
    const sleep = async (ms: number) => void waits.push(ms);
    expect(await w.publisher({ sleep, random: () => 1 }).publish()).toMatchObject({ status: "published", generation: 2 });
    expect(waits).toEqual([500, 1000, 2000, 4000, 5000]);
  });

  it("measures the age of an unchanged head on the database's clock, which dated it", async () => {
    await w.publisher().bootstrap({ generation: 1 });
    w.clock.ms = T0 + 30_000;
    w.ledger.current = snapshot({ readAtMs: T0 + 29_999 });
    expect((await w.publisher().publish()).status).toBe("unchanged");
    w.ledger.current = snapshot({ readAtMs: T0 + 30_000 });
    expect((await w.publisher().publish()).status).toBe("published");
  });

  it("treats a missing bucket as a fault, not as a missing head", async () => {
    w.r2.before = () => new Response("<Error><Code>NoSuchBucket</Code></Error>", { status: 404 });
    await expect(w.publisher().bootstrap({ generation: 1 })).rejects.toMatchObject({ code: "NoSuchBucket" });
  });

  it("refuses a head it cannot trust, and a signer the players do not know", async () => {
    await w.publisher().bootstrap({ generation: 1 });
    const other = newSigner("other");
    const trusted = pin(other);
    await expect(w.publisher({ signer: other, trustedKeys: trusted }).publish()).rejects.toMatchObject({
      code: "pointer_untrusted",
    });
    w.ledger.current = snapshot({ seq: 11 });
    await expect(w.publisher({ signer: other }).publish()).rejects.toMatchObject({ code: "signer_untrusted" });
    expect((await head(w)).generation).toBe(1);
  });

  it("rotates the signing key without a gap", async () => {
    await w.publisher().bootstrap({ generation: 1 });
    const next = newSigner("edge-test-2");
    const both = pin(w.signer, next);
    // Same content, seconds later: it must still re-sign, so that the old key can go.
    expect((await w.publisher({ signer: next, trustedKeys: both }).publish()).status).toBe("published");
    expect((await head(w, pin(next))).generation).toBe(2);

    expect(await publishEdgeJwks(w.store, [w.signer.publicJwk, next.publicJwk])).toBe(true);
    expect(pinnedKeysFromJwks(JSON.parse(w.r2.text(`/${EDGE_BUCKET}/v2/jwks.json`)))).toEqual(both);
    expect(w.r2.objects.get(`/${EDGE_BUCKET}/v2/jwks.json`)?.headers["cache-control"]).toBe(
      "public, max-age=300, must-revalidate",
    );
  });

  describe("restrictions are sticky", () => {
    const deleted = { orderId: "ord-7", editionId: "alpha", copyIds: ["copy-7"] };
    const lift = (over: Partial<LedgerReinstatement>) =>
      ({ kind: "edition", editionId: "beta", opId: "op-1", commitSeq: 12, witnessed: true, ...over }) as LedgerReinstatement;

    beforeEach(async () => {
      w.ledger.current = snapshot({
        withdrawnEditionIds: ["beta"],
        withdrawnCopies: [{ copyId: "copy-1", editionId: "alpha" }],
        deletedOrders: [deleted],
      });
      await w.publisher().bootstrap({ generation: 1 });
      // The rows are gone. Nothing says why.
      w.ledger.current = snapshot({ seq: 11 });
      await w.publisher().publish();
      w.alerts.length = 0;
    });

    it("a row that disappeared lifts nothing", async () => {
      expect(await scan(w, "beta")).toEqual(WITHDRAWN);
      expect(await scan(w, "alpha", copy("copy-1"))).toEqual(WITHDRAWN_COPY);
      expect(await scan(w, "alpha", copy("copy-7"))).toEqual(WITHDRAWN_COPY);
      expect(await scan(w, "alpha", copy("copy-2"))).toMatchObject({ status: "active" });
      w.clock.ms += 60_000;
      // Edition beta, copy-1, and the order with its copy and that copy's mark.
      expect((await w.publisher().publish()).warnings).toEqual({ restriction_kept: 5 });
      expect(w.alerts).toEqual([{ code: "restriction_kept", count: 5 }]);
    });

    it("a witnessed reinstatement lifts exactly its own edition or copy", async () => {
      w.ledger.current = snapshot({ seq: 12, reinstatements: [lift({})] });
      await w.publisher().publish();
      expect(await scan(w, "beta")).toMatchObject({ status: "active" });
      expect(await scan(w, "alpha", copy("copy-1"))).toEqual(WITHDRAWN_COPY);

      w.ledger.current = snapshot({
        seq: 13,
        reinstatements: [lift({}), lift({ kind: "copy", editionId: "alpha", copyId: "copy-1", commitSeq: 13 })],
      });
      await w.publisher().publish();
      expect(await scan(w, "alpha", copy("copy-1"))).toMatchObject({ status: "active" });
      expect(await scan(w, "beta")).toMatchObject({ status: "active" });
    });

    it("a reinstatement of something else lifts nothing", async () => {
      const others = [lift({ editionId: "alpha" }), lift({ kind: "copy", copyId: "copy-1" })];
      w.ledger.current = snapshot({ seq: 12, reinstatements: others });
      expect((await w.publisher().publish()).warnings).toEqual({ restriction_kept: 5 });
      expect(await scan(w, "beta")).toEqual(WITHDRAWN);
      expect(await scan(w, "alpha", copy("copy-1"))).toEqual(WITHDRAWN_COPY);
    });

    it("nothing lifts a deleted order or its copies", async () => {
      const reinstatements = ["copy-7", "ord-7"].map((copyId) => lift({ kind: "copy", editionId: "alpha", copyId }));
      w.ledger.current = snapshot({ seq: 12, reinstatements: [...reinstatements, lift({ editionId: "alpha" })] });
      await w.publisher().publish();
      expect(await scan(w, "alpha", copy("copy-7"))).toEqual(WITHDRAWN_COPY);
      const order = personalized({ copyRef: refs.copyRef("copy-2"), orderRef: refs.orderRef("ord-7") });
      expect(await scan(w, "alpha", order)).toEqual(WITHDRAWN_COPY);
    });

    it.each([
      ["without a witness", { witnessed: false }, { reinstatement_rejected: 1 }],
      ["from the future", { commitSeq: 13 }, { reinstatement_rejected: 1 }],
      ["with a blank operation", { opId: " " }, { reinstatement_rejected: 1 }],
      ["of an order", { kind: "order" }, { reinstatement_rejected: 1 }],
      ["from before the published position", { commitSeq: 11 }, { reinstatement_rejected: 1 }],
    ])("a reinstatement %s lifts nothing", async (_, over, warnings) => {
      w.ledger.current = snapshot({ seq: 12, reinstatements: [lift(over as Partial<LedgerReinstatement>)] });
      expect((await w.publisher().publish()).warnings).toEqual({ restriction_kept: 5, ...warnings });
      expect(await scan(w, "beta")).toEqual(WITHDRAWN);
    });

    it("an old reinstatement is only reported while it is needed", async () => {
      const old = [lift({ commitSeq: 11 }), lift({ kind: "copy", editionId: "alpha", copyId: "copy-1", commitSeq: 11 })];
      const publish = async (over: Partial<TestSnapshot>) => {
        w.ledger.current = snapshot({ reinstatements: old, ...over } as Partial<LedgerSnapshot>);
        return (await w.publisher().publish()).warnings;
      };
      expect(await publish({ seq: 12 })).toEqual({ restriction_kept: 5, reinstatement_rejected: 2 });
      // Restricted again, and the ledger says so.
      const again = { withdrawnEditionIds: ["beta"], withdrawnCopies: [{ copyId: "copy-1", editionId: "alpha" }] };
      expect(await publish({ seq: 13, ...again })).toEqual({ restriction_kept: 3 });
      const lifted = old.map((r) => ({ ...r, commitSeq: 14 }));
      expect(await publish({ seq: 14, reinstatements: lifted })).toEqual({ restriction_kept: 3 });
      expect(await publish({ seq: 15, reinstatements: lifted })).toEqual({ restriction_kept: 3 });
      expect(await scan(w, "beta")).toMatchObject({ status: "active" });
    });

    it("an old reinstatement of a deleted order's copy is no news: nothing can lift it", async () => {
      const row = lift({ kind: "copy", editionId: "alpha", copyId: "copy-7", commitSeq: 11 });
      w.ledger.current = snapshot({ seq: 12, reinstatements: [row] });
      expect((await w.publisher().publish()).warnings).toEqual({ restriction_kept: 5 });
    });

    it("a restriction in the same snapshot beats a reinstatement", async () => {
      w.ledger.current = snapshot({ seq: 12, withdrawnEditionIds: ["beta"], reinstatements: [lift({})] });
      await w.publisher().publish();
      expect(await scan(w, "beta")).toEqual(WITHDRAWN);
    });
  });

  describe("malformed restrictions", () => {
    it("an identifiable one turns its edition off, also in later generations, and the rest still works", async () => {
      await w.publisher().bootstrap({ generation: 1 });
      w.ledger.current = snapshot({ seq: 11, deletedOrders: [{ orderId: " ", editionId: "alpha", copyIds: [] }] });
      expect((await w.publisher().publish()).warnings).toEqual({ restriction_malformed: 1 });
      expect(w.alerts).toEqual([{ code: "restriction_malformed", count: 1 }]);
      expect(await scan(w, "alpha")).toEqual(EDITION_OFF);
      // The bad row is gone, and an unrelated withdrawal arrives.
      w.ledger.current = snapshot({ seq: 12, withdrawnEditionIds: ["beta"] });
      expect((await w.publisher().publish()).warnings).toEqual({ restriction_kept: 1 });
      expect(await scan(w, "alpha", copy("any"))).toEqual(EDITION_OFF);
      expect(await scan(w, "beta")).toEqual(WITHDRAWN);
      expect(await scan(w, "gift", personalized())).toMatchObject({ status: "active" });
      // Repaired and reinstated.
      const edition = { kind: "edition", editionId: "alpha", opId: "op-2", commitSeq: 13, witnessed: true } as const;
      w.ledger.current = snapshot({
        seq: 13,
        withdrawnEditionIds: ["beta"],
        reinstatements: [edition, { ...edition, kind: "rows_repaired" }],
      });
      await w.publisher().publish();
      expect(await scan(w, "alpha")).toMatchObject({ status: "active" });
    });

    it.each<[string, Partial<TestSnapshot>]>([
      ["copy", { withdrawnCopies: [{ copyId: "copy 9", editionId: "alpha" }] }],
      ["order", { deletedOrders: [{ orderId: " ", editionId: "alpha", copyIds: ["copy-9"] }] }],
    ])("a lost %s row that nobody could read is not lifted by reinstating the edition", async (_, bad) => {
      const lift = (kind: "edition" | "rows_repaired", commitSeq: number, editionId = "alpha") =>
        ({ kind, editionId, opId: "op", commitSeq, witnessed: true }) as const;
      const publish = async (seq: number, over: Partial<TestSnapshot>) => {
        w.ledger.current = snapshot({ seq, ...over });
        return (await w.publisher().publish()).warnings;
      };
      await w.publisher().bootstrap({ generation: 1 });
      await publish(11, bad);
      for (let seq = 12; seq < 15; seq++) {
        expect(await publish(seq, { reinstatements: [lift("edition", seq)] })).toEqual({ reinstatement_rejected: 1 });
        expect(await scan(w, "alpha", copy("copy-9"))).toEqual(EDITION_OFF);
      }
      // About another edition, too old, or while a bad row is still there.
      await publish(15, { reinstatements: [lift("edition", 15), lift("rows_repaired", 15, "beta")] });
      expect(await scan(w, "alpha", copy("copy-9"))).toEqual(EDITION_OFF);
      const old = [lift("rows_repaired", 15)];
      expect(await publish(16, { reinstatements: old })).toEqual({ restriction_kept: 1, reinstatement_rejected: 1 });
      await publish(17, { ...bad, reinstatements: [lift("edition", 17), lift("rows_repaired", 17)] });
      expect(await publish(18, { reinstatements: [lift("edition", 18)] })).toEqual({ reinstatement_rejected: 1 });
      expect(await scan(w, "alpha", copy("copy-9"))).toEqual(EDITION_OFF);

      const good = { withdrawnCopies: [{ copyId: "copy-9", editionId: "alpha" }] };
      await publish(19, { ...good, reinstatements: [lift("rows_repaired", 19)] });
      expect(await scan(w, "alpha")).toEqual(EDITION_OFF);
      expect(await publish(20, { ...good, reinstatements: [lift("edition", 20)] })).toEqual({});
      expect(await scan(w, "alpha")).toMatchObject({ status: "active" });
      expect(await scan(w, "alpha", copy("copy-9"))).toEqual(WITHDRAWN_COPY);
    });

    it("an unidentifiable one stops the whole publication until every card is unavailable", async () => {
      w.ledger.current = snapshot({ deletedOrders: [{ orderId: "ord-7", editionId: "alpha", copyIds: ["copy-7"] }] });
      await w.publisher().bootstrap({ generation: 1 });
      w.ledger.current = snapshot({ seq: 11, deletedOrders: [{ orderId: "ord-7", editionId: "bad id", copyIds: [] }] });
      await expect(w.publisher().publish()).rejects.toMatchObject({ code: "restriction_unreadable" });
      expect(w.alerts).toEqual([{ code: "restriction_unreadable", count: 1 }]);
      expect(await scan(w, "alpha", copy("copy-7"))).toEqual(WITHDRAWN_COPY);
      w.clock.ms += 600_000;
      for (const id of ["alpha", "beta"]) {
        expect(await scan(w, id)).toEqual({ status: "unavailable", reason: "expired" });
      }
    });
  });

  describe("only a fresh ledger read is signed", () => {
    it.each<[string, () => Promise<unknown>, string]>([
      ["an error", () => Promise.reject(new Error("row for pat@example.com")), "ledger_unavailable"],
      ["a replica", async () => ({ ...snapshot({ seq: 11 }), primary: false, readAtMs: w.clock.ms }), "ledger_not_fresh"],
      ["a cached answer", async () => ({ ...snapshot({ seq: 11 }), readAtMs: w.clock.ms - 10_001 }), "ledger_not_fresh"],
      ["a clock far ahead", async () => ({ ...snapshot({ seq: 11 }), readAtMs: w.clock.ms + 10_001 }), "ledger_not_fresh"],
      ["no read time", async () => snapshot({ seq: 11 }), "ledger_not_fresh"],
      ["no sequence", async () => ({ ...snapshot({ seq: Number.NaN }), readAtMs: w.clock.ms }), "ledger_unavailable"],
    ])("%s publishes nothing", async (_, read, code) => {
      await w.publisher().bootstrap({ generation: 1 });
      const before = w.r2.text(HEAD_PATH);
      w.clock.ms += 60_000;
      const error = await w
        .publisher({ ledger: { readSnapshot: read as () => Promise<never> } })
        .publish()
        .catch((e: Error) => e);
      expect(error).toMatchObject({ code, message: `Edge publish refused: ${code}` });
      expect((error as Error).cause).toBeUndefined();
      expect(w.alerts).toEqual([{ code, count: 1 }]);
      expect(w.r2.text(HEAD_PATH)).toBe(before);
    });

    it("dates the head by the database when its clock is behind", async () => {
      const readAtMs = w.clock.ms - 9_000;
      w.ledger.current = snapshot({ readAtMs });
      const { expiresAt } = await w.publisher().bootstrap({ generation: 1 });
      expect(Date.parse(expiresAt)).toBe(readAtMs + 600_000);
    });

    it("accepts a database that is exactly ten seconds behind", async () => {
      w.ledger.current = snapshot({ readAtMs: w.clock.ms - 10_000 });
      expect((await w.publisher().bootstrap({ generation: 1 })).status).toBe("published");
    });

    it("a new epoch does not let the sequence go back", async () => {
      await w.publisher().bootstrap({ generation: 1 });
      w.ledger.current = snapshot({ epoch: 2, seq: 9 });
      await expect(w.publisher().publish()).rejects.toMatchObject({ code: "ledger_behind_pointer" });
    });

    it("tells the ledger which position is published", async () => {
      const asked: unknown[] = [];
      const ledger = {
        readSnapshot: (published: unknown) => (asked.push(published), w.ledger.readSnapshot()),
      };
      await w.publisher({ ledger }).bootstrap({ generation: 1 });
      await w.publisher({ ledger }).publish();
      expect(asked).toEqual([null, { epoch: 1, seq: 10 }]);
    });
  });

  describe("publishNow", () => {
    beforeEach(async () => {
      await w.publisher().bootstrap({ generation: 1 });
      w.clock.ms += 5_000;
      w.ledger.current = snapshot({ seq: 11, withdrawnEditionIds: ["alpha"] });
    });

    it("makes a commit public at once, for a phone that saw the card play too", async () => {
      const rollback = memoryRollbackStore();
      expect(await scan(w, "beta", undefined, { rollback })).toMatchObject({ status: "active" });
      expect(await w.publisher().publishNow({ epoch: 1, seq: 11 })).toMatchObject({ status: "published", ledgerSeq: 11 });
      expect(await scan(w, "alpha", undefined, { rollback })).toEqual(WITHDRAWN);
    });

    it("publishes a restriction that is blocking but not durable yet, at an unchanged position", async () => {
      w.ledger.current = snapshot({ withdrawnEditionIds: ["alpha"] });
      expect((await w.publisher().publishNow({ epoch: 1, seq: 10 })).status).toBe("published");
      expect(await scan(w, "alpha")).toEqual(WITHDRAWN);
    });

    it("never says done for a commit the ledger read does not contain", async () => {
      for (const commit of [{ epoch: 1, seq: 12 }, { epoch: 2, seq: 11 }]) {
        await expect(w.publisher().publishNow(commit)).rejects.toMatchObject({ code: "ledger_behind_commit" });
      }
      expect(() => w.publisher().publishNow({ epoch: 1, seq: Number.NaN })).toThrow(/position/);
      expect((await head(w)).generation).toBe(1);
    });

    it("rejects when the store is down after the commit, and the next heartbeat catches up", async () => {
      w.r2.before = (method) => (method === "PUT" ? new Response("", { status: 503 }) : undefined);
      await expect(w.publisher().publishNow({ epoch: 1, seq: 11 })).rejects.toMatchObject({
        name: "EdgePublishFailedError",
      });
      expect(w.alerts).toEqual([{ code: "publish_failed", count: 1 }]);
      // Bounded, not impossible: until a publish succeeds or the head expires, new phones still play it.
      expect(await scan(w, "alpha")).toMatchObject({ status: "active" });
      w.r2.before = () => {};
      await w.publisher().publish();
      expect(await scan(w, "alpha")).toEqual(WITHDRAWN);
    });
  });

  it("a broken alert channel does not stop a withdrawal", async () => {
    const alert = () => {
      throw new Error("pager down");
    };
    w.ledger.current = snapshot({ withdrawnEditionIds: ["alpha"], withdrawnCopies: [{ copyId: "", editionId: "beta" }] });
    expect(await w.publisher({ alert }).bootstrap({ generation: 1 })).toMatchObject({ status: "published" });
    expect(await scan(w, "alpha")).toEqual(WITHDRAWN);
  });

  it("refuses a lifetime or a reuse time above what players accept", () => {
    expect(() => w.publisher({ ttlSeconds: 601 })).toThrow(/ttlSeconds/);
    expect(() => w.publisher({ maxStaleSeconds: 61 })).toThrow(/maxStaleSeconds/);
  });

  describe("a changed ref key", () => {
    const newRefs = createEdgeRefDeriver("n".repeat(40));
    beforeEach(async () => {
      w.ledger.current = snapshot({ withdrawnCopies: [{ copyId: "c", editionId: "beta" }] });
      await w.publisher().bootstrap({ generation: 1 });
    });

    it("serves refs of both keys during the change, then only the new one", async () => {
      await w.publisher({ refs: newRefs, previousRefs: [refs] }).publish();
      expect(await scan(w, "beta", copy("c"))).toEqual(WITHDRAWN_COPY);
      expect(await scan(w, "beta", copy("c", newRefs))).toEqual(WITHDRAWN_COPY);
      expect(await scan(w, "beta", copy("d", newRefs))).toMatchObject({ status: "active" });
      w.clock.ms += 60_000;
      await w.publisher({ refs: newRefs }).publish();
      expect(await scan(w, "beta", copy("d"))).toEqual({ status: "unavailable", reason: "identity_outdated" });
      expect(await scan(w, "beta", copy("c", newRefs))).toEqual(WITHDRAWN_COPY);
    });

    it("refuses a change without the old key", async () => {
      await expect(w.publisher({ refs: newRefs }).publish()).rejects.toMatchObject({ code: "ref_key_unknown" });
    });

    it("turns an edition off when one of its refs cannot be translated", async () => {
      w.ledger.current = snapshot({ seq: 11 });
      const { warnings } = await w.publisher({ refs: newRefs, previousRefs: [refs] }).publish();
      expect(warnings).toEqual({ restriction_kept: 1, restriction_unmatched: 1 });
      expect(await scan(w, "beta", copy("c", newRefs))).toEqual(EDITION_OFF);
      expect(await scan(w, "alpha", copy("x", newRefs))).toMatchObject({ status: "active" });
    });

    describe("a restriction that has no name under the new key", () => {
      let seq = 10;
      const both = { refs: newRefs, previousRefs: [refs] };
      const lift = (over: Partial<LedgerReinstatement>) =>
        ({ kind: "edition", editionId: "beta", opId: "op-1", commitSeq: seq + 1, witnessed: true, ...over }) as LedgerReinstatement;
      const liftCopy = (copyId = "c") => lift({ kind: "copy", copyId } as Partial<LedgerReinstatement>);
      /** One publication, two hours after the last one. */
      const publish = async (over: Partial<LedgerSnapshot> = {}, keys: Partial<EdgePublisherOptions> = both) => {
        w.clock.ms += 7_200_000;
        w.ledger.current = snapshot({ ...over, seq: ++seq });
        return (await w.publisher(keys).publish()).warnings;
      };
      const anyCopyIsOff = async () => {
        expect(await scan(w, "beta")).toEqual(EDITION_OFF);
        expect(await scan(w, "beta", copy("c", newRefs))).toEqual(EDITION_OFF);
        // The live check says yes and brings refs made with the new key, which no published hash matches.
        const entitled = personalized({ copyRef: newRefs.copyRef("c"), orderRef: newRefs.orderRef("ord-7") });
        expect(await scan(w, "beta", entitled)).toEqual(EDITION_OFF);
      };
      const row = { withdrawnCopies: [{ copyId: "c", editionId: "beta" }] };
      beforeEach(() => {
        seq = 10;
      });

      it("keeps its edition off for twelve generations and a day, however often the edition is reinstated", async () => {
        await publish();
        await anyCopyIsOff();
        for (let generation = 0; generation < 12; generation++) {
          expect(await publish({ reinstatements: [lift({})] })).toMatchObject({
            restriction_unmatched: 1,
            reinstatement_rejected: 1,
          });
          await anyCopyIsOff();
        }
        expect(await scan(w, "alpha", copy("x", newRefs))).toMatchObject({ status: "active" });
      });

      it("a deleted order keeps it off when an ordinary copy next to it is reinstated", async () => {
        w.ledger.current = snapshot({
          seq: ++seq,
          ...row,
          deletedOrders: [{ orderId: "ord-7", editionId: "beta", copyIds: ["copy-7"] }],
        });
        await w.publisher().publish();
        // The copy, the order, its copy and that copy's mark.
        expect(await publish()).toEqual({ restriction_kept: 4, restriction_unmatched: 4 });
        const warnings = await publish({ reinstatements: [lift({}), liftCopy(), liftCopy("copy-7")] });
        expect(warnings).toMatchObject({ restriction_unmatched: 3, reinstatement_rejected: 1 });
        await publish({ reinstatements: [lift({}), liftCopy("copy-7")] });
        await anyCopyIsOff();
      });

      it("the row coming back resolves it, and then the edition needs its own reinstatement", async () => {
        await publish();
        expect(await publish(row)).toEqual({ restriction_kept: 1 }); // The edition.
        await anyCopyIsOff();
        expect(await publish({ ...row, reinstatements: [lift({})] })).toEqual({});
        expect(await scan(w, "beta", copy("c", newRefs))).toEqual(WITHDRAWN_COPY);
        expect(await scan(w, "beta", copy("d", newRefs))).toMatchObject({ status: "active" });
      });

      it("reinstating the copy resolves it, also together with the edition", async () => {
        await publish();
        expect(await publish({ reinstatements: [lift({}), liftCopy()] })).toEqual({});
        expect(await scan(w, "beta", copy("c", newRefs))).toMatchObject({ status: "active" });
        expect(await scan(w, "beta", copy("c"))).toMatchObject({ status: "active" });
      });

      it("outlives the old key, and is resolved only after that key is back", async () => {
        const third = createEdgeRefDeriver("m".repeat(40));
        await publish();
        const lifts = () => ({ ...row, reinstatements: [lift({}), liftCopy()] });
        expect(await publish(lifts(), { refs: newRefs })).toMatchObject({ restriction_unmatched: 1 });
        await anyCopyIsOff();
        expect(await publish(lifts(), { refs: third, previousRefs: [newRefs] })).toMatchObject({ restriction_unmatched: 1 });
        expect(await scan(w, "beta", copy("d", third))).toEqual(EDITION_OFF);

        expect(await publish(lifts(), { refs: third, previousRefs: [newRefs, refs] })).toEqual({});
        expect(await scan(w, "beta", copy("c", third))).toEqual(WITHDRAWN_COPY);
        expect(await scan(w, "beta", copy("d", third))).toMatchObject({ status: "active" });
      });

      it("a deleted order's copy stays protected when the old key was away in between", async () => {
        w.ledger.current = snapshot({ seq: ++seq, deletedOrders: [{ orderId: "o", editionId: "beta", copyIds: ["copy-7"] }] });
        await w.publisher().publish();
        await publish();
        await publish({}, { refs: newRefs });
        const lifts = () => ({ reinstatements: [lift({}), liftCopy(), liftCopy("copy-7")] });
        // Copy c, whose row was gone too, is the only one that can be lifted.
        expect(await publish(lifts())).toMatchObject({ restriction_unmatched: 3 });
        await anyCopyIsOff();
      });
    });
  });
});
