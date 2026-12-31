import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  buildEdgeContent,
  buildEdgeShards,
  EDGE_SHARD_TARGET_BYTES,
  edgeShardsAt,
  type EdgeContent,
  type EdgeWarnings,
} from "../../src/edge/content.js";
import { EDGE_MAX_SHARD_BYTES, edgeShardIndex, verifyEdgeShard } from "../../src/edge/verifier.js";
import { edition, newSigner, refs, snapshot, T0, type TestSnapshot } from "./ledger.js";

function build(over: Partial<TestSnapshot>, minBits = 0) {
  const warnings: EdgeWarnings = {};
  const { shardBits, shards } = buildEdgeShards(buildEdgeContent({ readAtMs: T0, ...snapshot(over) }, [refs], warnings), minBits, warnings);
  const head = newSigner().signHead({
    v: 2,
    generation: 1_000_000,
    ledger_epoch: 1,
    ledger_seq: 1_000_000,
    issued_at: new Date(T0).toISOString(),
    expires_at: new Date(T0 + 600_000).toISOString(),
    max_stale_s: 60,
    shard_bits: shardBits,
    shards: shards.map((s) => s.sha256),
  });
  const largest = Math.max(...shards.map((s) => s.body.length));
  return { warnings, shardBits, shards, headBytes: head.length, largest };
}

const many = (n: number) => Array.from({ length: n }, (_, i) => edition(`edition-${String(i).padStart(5, "0")}`));
const copies = (n: number, editionOf: (i: number) => string) =>
  Array.from({ length: n }, (_, i) => ({ copyId: `copy-${i}`, editionId: editionOf(i) }));

describe("edge manifest content", () => {
  it("sizes quoted in docs/edge/manifest-v2.md", () => {
    const now = build({ activeEditions: many(5) });
    const large = build({
      activeEditions: many(5000),
      withdrawnCopies: copies(5000, (i) => `edition-${String(i % 5000).padStart(5, "0")}`),
    });
    const lopsided = build({ activeEditions: many(5), withdrawnCopies: copies(2500, () => "edition-00000") });
    const row = ({ shardBits, headBytes, largest, warnings }: ReturnType<typeof build>) => ({
      shards: 2 ** shardBits,
      headBytes,
      largest,
      warnings,
    });
    expect({ now: row(now), large: row(large), lopsided: row(lopsided) }).toMatchInlineSnapshot(`
      {
        "large": {
          "headBytes": 11899,
          "largest": 19974,
          "shards": 128,
          "warnings": {},
        },
        "lopsided": {
          "headBytes": 821,
          "largest": 47951,
          "shards": 4,
          "warnings": {
            "shard_over_target": 1,
          },
        },
        "now": {
          "headBytes": 553,
          "largest": 1758,
          "shards": 1,
          "warnings": {},
        },
      }
    `);
    expect(large.largest).toBeLessThanOrEqual(EDGE_SHARD_TARGET_BYTES);
  });

  it("puts each edition in the shard the verifier looks in, with stable bytes", async () => {
    const { shardBits, shards } = build({ activeEditions: many(300) });
    expect(shardBits).toBeGreaterThan(0);
    for (const e of many(300)) {
      const object = shards[await edgeShardIndex(e.editionId, shardBits)]!;
      const shard = await verifyEdgeShard(object.body, object.sha256);
      expect(shard.ok && Object.hasOwn(shard.value.editions, e.editionId)).toBe(true);
    }
    const reversed = build({ activeEditions: many(300).reverse() });
    expect(reversed.shards.map((s) => s.sha256)).toEqual(shards.map((s) => s.sha256));
  });

  it("never merges shards back", () => {
    expect(build({}, 3).shardBits).toBe(3);
  });

  /** Only withdrawn copies, given as finished hashes: making 220,000 of them from ids takes seconds. */
  const restricting = (byEdition: Record<string, readonly string[]>): EdgeContent => {
    const content = buildEdgeContent({ readAtMs: T0, ...snapshot({ activeEditions: [] }) }, [refs]);
    for (const [id, hashes] of Object.entries(byEdition)) content.withdrawnRefs.get(refs.refKid)!.set(id, new Set(hashes));
    return content;
  };
  const hashes = (n: number) => Array.from({ length: n }, (_, i) => String(i).padStart(16, "0"));

  it("the same hashes in another order give the same bytes", () => {
    const [body, reversed] = [hashes(3), hashes(3).reverse()].map((list) => {
      const content = restricting({ alpha: list });
      content.unresolvedRefs.set(refs.refKid, new Map([["alpha", new Set(list)]]));
      return Buffer.from(edgeShardsAt(content, 0)[0]!.body).toString();
    });
    expect(reversed).toBe(body);
    const sorted = { [refs.refKid]: { alpha: hashes(3) } };
    expect(JSON.parse(body!)).toMatchObject({ withdrawn_refs: sorted, unresolved_refs: sorted });
  });

  it.each([-1, 1.5, 9, NaN, Infinity, "2", null])("takes no shard bits of %s", (bits) => {
    const content = restricting({});
    expect(() => buildEdgeShards(content, bits as number)).toThrow("whole number from 0 to 8");
    expect(() => edgeShardsAt(content, bits as number)).toThrow("whole number from 0 to 8");
  });

  it("takes 8 shard bits", () => {
    expect(build({}, 8).shards).toHaveLength(256);
  });

  describe("the size limit of players", () => {
    /** One edition whose only shard has exactly this many bytes. */
    const ofSize = (bytes: number): EdgeContent => {
      const smallest = edgeShardsAt(restricting({ e: hashes(1) }), 0)[0]!.body.length;
      const more = Math.floor((bytes - smallest) / 19); // A hash with its quotes and comma.
      return restricting({ ["e".repeat(1 + ((bytes - smallest) % 19))]: hashes(1 + more) });
    };

    it("a shard at the limit is published, and players take it", async () => {
      // Players that are out keep this limit, so the builder may not raise it on its own.
      expect(EDGE_MAX_SHARD_BYTES).toBe(4_194_304);
      const warnings: EdgeWarnings = {};
      const { shards } = buildEdgeShards(ofSize(EDGE_MAX_SHARD_BYTES), 0, warnings);
      expect(shards.map((s) => s.body.length)).toEqual([EDGE_MAX_SHARD_BYTES]);
      expect(warnings).toEqual({ shard_over_target: 1 });
      expect((await verifyEdgeShard(shards[0]!.body, shards[0]!.sha256)).ok).toBe(true);
    });

    it("one byte more is refused by players, so nothing is built", async () => {
      const content = ofSize(EDGE_MAX_SHARD_BYTES + 1);
      const [shard] = edgeShardsAt(content, 0);
      expect(shard!.body).toHaveLength(EDGE_MAX_SHARD_BYTES + 1);
      expect(await verifyEdgeShard(shard!.body, shard!.sha256)).toEqual({ ok: false, reason: "malformed" });
      expect(() => buildEdgeShards(content)).toThrow(expect.objectContaining({ code: "shard_too_large" }));
    });

    it("editions that are too large together are split, and refused only if they cannot be", async () => {
      const half = hashes(Math.ceil(EDGE_MAX_SHARD_BYTES / 19 / 2));
      const ids = Array.from({ length: 1000 }, (_, i) => `e-${i}`);
      const index = await Promise.all(ids.map((id) => edgeShardIndex(id, 8)));
      const apart = ids[index.findIndex((i) => i >> 7 !== index[0]! >> 7)]!;
      const together = ids[index.indexOf(index[0]!, 1)]!;
      expect(edgeShardsAt(restricting({ "e-0": half, [apart]: half }), 0)[0]!.body.length).toBeGreaterThan(EDGE_MAX_SHARD_BYTES);
      expect(buildEdgeShards(restricting({ "e-0": half, [apart]: half })).shardBits).toBe(1);
      const stuck = restricting({ "e-0": half, [together]: half });
      expect(() => buildEdgeShards(stuck)).toThrow(expect.objectContaining({ code: "shard_too_large" }));
    });
  });

  it("publishes no copy id, no order id and no guessable hash of one", () => {
    const { shards } = build({
      withdrawnCopies: [{ copyId: "RAPT-CODE-1", editionId: "beta" }],
      deletedOrders: [{ orderId: "1001", editionId: "beta", copyIds: ["RAPT-CODE-2"] }],
    });
    const text = shards.map((s) => Buffer.from(s.body).toString()).join("");
    for (const id of ["RAPT-CODE-1", "RAPT-CODE-2", "1001"]) {
      expect(text).not.toContain(id);
      const digest = createHash("sha256").update(id).digest();
      expect(text).not.toContain(digest.toString("hex").slice(0, 16));
      expect(text).not.toContain(digest.toString("base64url").slice(0, 16));
    }
    expect(text).toContain(refs.orderRef("1001").split(".")[1]);
    expect(refs.orderRef("x")).not.toBe(refs.copyRef("x"));
  });

  const only = (b: ReturnType<typeof build>) => JSON.parse(Buffer.from(b.shards[0]!.body).toString());

  it("a bad grant removes only itself", () => {
    const result = build({
      activeEditions: [
        edition("good"),
        edition("person@example.com"),
        edition("token", { bundleUrl: "https://cdn.example.com/r/?token=abc" }),
        edition("plain", { bundleUrl: "http://cdn.example.com/r/" }),
        edition("twice"),
        edition("twice", { publicationRev: 2 }),
      ],
    });
    expect(Object.keys(only(result).editions)).toEqual(["good"]);
    expect(result.warnings).toEqual({ active_edition_rejected: 4 });
  });

  it("copies every field of an edition", () => {
    const row = edition("alpha", { minShellVersion: "2.3.4", publicationRev: 7, releaseEpoch: 9, genericPublic: false });
    expect(only(build({ activeEditions: [row] })).editions).toEqual({
      alpha: {
        design_id: row.designId,
        bundle_sha256: row.bundleSha256,
        bundle_url: row.bundleUrl,
        min_shell_version: "2.3.4",
        generic_public: false,
        publication_rev: 7,
        release_epoch: 9,
      },
    });
  });

  describe("a restriction that cannot be read", () => {
    const NONE = undefined as unknown as string;
    it.each<[string, Partial<TestSnapshot>]>([
      ["a blank copy id", { withdrawnCopies: [{ copyId: "", editionId: "alpha" }] }],
      ["a copy id of spaces", { withdrawnCopies: [{ copyId: "  ", editionId: "alpha" }] }],
      ["a missing copy id", { withdrawnCopies: [{ copyId: NONE, editionId: "alpha" }] }],
      ["a blank order id", { deletedOrders: [{ orderId: "", editionId: "alpha", copyIds: ["c"] }] }],
      ["a blank copy id in an order", { deletedOrders: [{ orderId: "o", editionId: "alpha", copyIds: ["c", " "] }] }],
      ["no list of copies", { deletedOrders: [{ orderId: "o", editionId: "alpha", copyIds: undefined as unknown as string[] }] }],
      ["a good row and a bad duplicate", { deletedOrders: [{ orderId: "o", editionId: "alpha", copyIds: ["c"] }, { orderId: "", editionId: "alpha", copyIds: [] }] }],
      ["spaces around the edition id", { withdrawnCopies: [{ copyId: "", editionId: " alpha " }] }],
    ])("turns its edition off: %s", (_, over) => {
      const result = build({ ...over, withdrawnEditionIds: ["beta"] });
      const shard = only(result);
      expect(shard.unavailable_editions).toEqual(["alpha"]);
      expect(Object.keys(shard.editions)).toEqual(["gift"]);
      expect(shard.withdrawn_editions).toEqual(["beta"]);
      expect(result.warnings).toEqual({ restriction_malformed: 1 });
    });

    it.each<[string, Partial<TestSnapshot>]>([
      ["a blank edition id", { withdrawnEditionIds: [" "] }],
      ["an impossible edition id", { withdrawnCopies: [{ copyId: "c", editionId: "bad id" }] }],
      ["no edition id", { deletedOrders: [{ orderId: "o", editionId: NONE, copyIds: [] }] }],
      ["no row", { withdrawnCopies: [null as never] }],
      ["a copy without its edition", { withdrawnCopies: ["copy-7" as never] }],
      ["an order without its edition", { deletedOrders: ["ord-7" as never] }],
      ["no list", { withdrawnEditionIds: undefined as never }],
    ])("stops everything when the edition is unknown: %s", (_, over) => {
      expect(() => build({ activeEditions: [edition("alpha")], ...over })).toThrow(/restriction_unreadable/);
    });

    it("the most restrictive duplicate wins, whatever the order", () => {
      const rows = [{ copyId: "", editionId: "alpha" }, { copyId: "c", editionId: "alpha" }];
      for (const withdrawnCopies of [rows, [...rows].reverse()]) {
        const shard = only(build({ withdrawnEditionIds: ["alpha", "alpha"], withdrawnCopies }));
        expect(shard.withdrawn_editions).toEqual(["alpha"]);
        expect(Object.keys(shard.editions)).toEqual(["beta", "gift"]);
      }
    });
  });
});
