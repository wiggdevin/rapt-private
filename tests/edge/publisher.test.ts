import { beforeEach, describe, expect, it } from "vitest";
import { publishEdgeJwks } from "../../src/edge/publisher.js";
import { createEdgeRefDeriver } from "../../src/edge/refs.js";
import { pinnedKeysFromJwks } from "../../src/edge/signer.js";
import { checkCard, openEdgeHead, type EdgeHeadPayload } from "../../src/edge/verifier.js";
import { edition, EDGE_BUCKET, HEAD_PATH, newSigner, refs, setup, snapshot } from "./support.js";

type World = ReturnType<typeof setup>;

async function head(w: World, keys = w.keys): Promise<EdgeHeadPayload> {
  const opened = await openEdgeHead(w.r2.objects.get(HEAD_PATH)!.body, keys);
  if (!opened.ok) throw new Error(opened.reason);
  return opened.value.head;
}

const scan = async (w: World, editionId: string, copyRefs?: string[]) =>
  (
    await checkCard({
      baseUrl: "https://edge.example.com",
      editionId,
      keys: w.keys,
      now: w.clock.now,
      fetch: w.cdn,
      ...(copyRefs ? { copyRefs } : {}),
    })
  ).verdict;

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
    expect(await scan(w, "gift")).toMatchObject({ status: "copy_check_required" });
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
      deletedOrders: [{ orderId: "ord-7", editionId: "gift" }],
    });
    expect(await w.publisher().publish()).toMatchObject({ status: "published", generation: 2, ledgerSeq: 13 });
    expect(await scan(w, "alpha")).toEqual({ status: "withdrawn", scope: "edition" });
    expect(await scan(w, "beta", [refs.copyRef("copy-7")])).toEqual({ status: "withdrawn", scope: "copy" });
    expect(await scan(w, "beta", [refs.copyRef("copy-8")])).toMatchObject({ status: "active" });
    expect(await scan(w, "gift", [refs.copyRef("copy-1"), refs.orderRef("ord-7")])).toEqual({
      status: "withdrawn",
      scope: "copy",
    });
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
        return snapshot({ seq: 11 });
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
    const ledger = { readSnapshot: async () => snapshot({ seq: ++seq }) };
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
    w.ledger.current = snapshot({ withdrawnEditionIds: ["beta"], withdrawnCopies: [{ copyId: "c", editionId: "gift" }] });
    await w.publisher().bootstrap({ generation: 1 });
    w.ledger.current = snapshot({
      activeEditions: [edition("alpha", { publicationRev: 9 }), edition("beta"), edition("gift"), edition("new")],
      withdrawnEditionIds: ["gift"],
    });
    const result = await w.publisher().publish();
    expect(result.warnings).toEqual({ tombstone_kept: 2, grant_held_back: 2 });
    expect(await scan(w, "alpha")).toMatchObject({ status: "active", edition: { publication_rev: 1 } });
    expect(await scan(w, "beta")).toEqual({ status: "withdrawn", scope: "edition" });
    expect(await scan(w, "gift")).toEqual({ status: "withdrawn", scope: "edition" });
    expect(await scan(w, "new")).toEqual({ status: "unavailable", reason: "unknown_edition" });

    w.ledger.current = { ...w.ledger.current, seq: 11, withdrawnEditionIds: [] };
    await w.publisher().publish();
    expect(await scan(w, "new")).toMatchObject({ status: "active" });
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

  it("at the same ledger position lets an edition start to need the copy check", async () => {
    await w.publisher().bootstrap({ generation: 1 });
    w.ledger.current = snapshot({ activeEditions: [edition("alpha", { genericPublic: false })] });
    expect((await w.publisher().publish()).warnings).toEqual({});
    expect(await scan(w, "alpha")).toMatchObject({ status: "copy_check_required" });
    w.ledger.current = snapshot();
    expect((await w.publisher().publish()).warnings).toMatchObject({ grant_held_back: 3 });
    expect(await scan(w, "alpha")).toMatchObject({ status: "copy_check_required" });
  });

  it("a shard too large for players is counted and does not stop a withdrawal elsewhere", async () => {
    const withdrawnCopies = Array.from({ length: 230_000 }, (_, i) => ({ copyId: `c${i}`, editionId: "alpha" }));
    w.ledger.current = snapshot({ withdrawnCopies, withdrawnEditionIds: ["beta"] });
    expect((await w.publisher().bootstrap({ generation: 1 })).warnings).toEqual({
      shard_over_target: 1,
      shard_refused_by_players: 1,
    });
    expect(await scan(w, "alpha")).toMatchObject({ status: "unavailable" });
    expect(await scan(w, "beta")).toEqual({ status: "withdrawn", scope: "edition" });
  }, 30_000); // Hashes 230,000 ids, which takes seconds on a CI runner.

  it("does not fail a publish because a kept shard could not be checked", async () => {
    await w.publisher().bootstrap({ generation: 1 });
    w.clock.ms += 60_000;
    let limited = 0;
    w.r2.before = (method, path) => {
      if (method !== "PUT" || !path.includes("/shards/")) return;
      limited++;
      return new Response("", { status: 429 });
    };
    expect(await w.publisher().publish()).toMatchObject({ status: "published", generation: 2, warnings: {} });
    expect(limited).toBe(1);
  });

  it("puts back a current shard that vanished from the bucket, and says so", async () => {
    await w.publisher().bootstrap({ generation: 1 });
    for (const path of w.r2.objects.keys()) if (path.includes("/shards/")) w.r2.objects.delete(path);
    w.clock.ms += 60_000;
    expect((await w.publisher().publish()).warnings).toEqual({ published_shard_restored: 1 });
    expect(await scan(w, "alpha")).toMatchObject({ status: "active" });
    w.clock.ms += 60_000;
    expect((await w.publisher().publish()).warnings).toEqual({});
  });

  it("still publishes a restriction when a published shard is gone, and revives nothing", async () => {
    await w.publisher().bootstrap({ generation: 1 });
    for (const path of w.r2.objects.keys()) if (path.includes("/shards/")) w.r2.objects.delete(path);
    w.ledger.current = snapshot({ withdrawnEditionIds: ["alpha"] });
    const result = await w.publisher().publish();
    expect(result.warnings).toMatchObject({ published_shard_unreadable: 1 });
    expect(await scan(w, "alpha")).toEqual({ status: "withdrawn", scope: "edition" });
    expect(await scan(w, "beta")).toEqual({ status: "unavailable", reason: "unknown_edition" });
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
    const statuses = [429, 503];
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

  it("treats a missing bucket as a fault, not as a missing head", async () => {
    w.r2.before = () => new Response("<Error><Code>NoSuchBucket</Code></Error>", { status: 404 });
    await expect(w.publisher().bootstrap({ generation: 1 })).rejects.toMatchObject({ code: "NoSuchBucket" });
  });

  it("refuses a head it cannot trust, and a signer the players do not know", async () => {
    await w.publisher().bootstrap({ generation: 1 });
    const other = newSigner("other");
    const trusted = { [other.kid]: other.publicJwk.x };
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
    const both = { ...w.keys, [next.kid]: next.publicJwk.x };
    // Same content, seconds later: it must still re-sign, so that the old key can go.
    expect((await w.publisher({ signer: next, trustedKeys: both }).publish()).status).toBe("published");
    expect((await head(w, { [next.kid]: next.publicJwk.x })).generation).toBe(2);

    expect(await publishEdgeJwks(w.store, [w.signer.publicJwk, next.publicJwk])).toBe(true);
    expect(pinnedKeysFromJwks(JSON.parse(w.r2.text(`/${EDGE_BUCKET}/v2/jwks.json`)))).toEqual(both);
  });

  it("a changed ref key replaces the refs and forces a live check", async () => {
    w.ledger.current = snapshot({ withdrawnCopies: [{ copyId: "c", editionId: "beta" }] });
    await w.publisher().bootstrap({ generation: 1 });
    const newRefs = createEdgeRefDeriver("n".repeat(40));
    await w.publisher({ refs: newRefs }).publish();
    expect(await scan(w, "beta", [refs.copyRef("c")])).toMatchObject({ status: "copy_check_required" });
    expect(await scan(w, "beta", [newRefs.copyRef("c")])).toEqual({ status: "withdrawn", scope: "copy" });
  });
});
