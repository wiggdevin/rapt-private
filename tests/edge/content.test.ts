import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  buildEdgeContent,
  buildEdgeShards,
  EDGE_SHARD_TARGET_BYTES,
  type EdgeWarnings,
  type LedgerSnapshot,
} from "../../src/edge/content.js";
import { edgeShardIndex, verifyEdgeShard } from "../../src/edge/verifier.js";
import { edition, newSigner, refs, snapshot, T0 } from "./support.js";

function build(over: Partial<LedgerSnapshot>, minBits = 0) {
  const warnings: EdgeWarnings = {};
  const { shardBits, shards } = buildEdgeShards(buildEdgeContent(snapshot(over), refs, warnings), minBits, warnings);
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
          "headBytes": 11902,
          "largest": 19956,
          "shards": 128,
          "warnings": {},
        },
        "lopsided": {
          "headBytes": 824,
          "largest": 47933,
          "shards": 4,
          "warnings": {
            "shard_over_target": 1,
          },
        },
        "now": {
          "headBytes": 556,
          "largest": 1740,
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

  it("publishes no copy id, no order id and no guessable hash of one", () => {
    const { shards } = build({
      withdrawnCopies: [{ copyId: "RAPT-CODE-1", editionId: "beta" }],
      deletedOrders: [{ orderId: "1001", editionId: "beta" }],
    });
    const text = shards.map((s) => Buffer.from(s.body).toString()).join("");
    for (const id of ["RAPT-CODE-1", "1001"]) {
      expect(text).not.toContain(id);
      const digest = createHash("sha256").update(id).digest();
      expect(text).not.toContain(digest.toString("hex").slice(0, 16));
      expect(text).not.toContain(digest.toString("base64url").slice(0, 16));
    }
    expect(text).toContain(refs.orderRef("1001").split(".")[1]);
    expect(refs.orderRef("x")).not.toBe(refs.copyRef("x"));
  });

  it("a bad row removes only itself", () => {
    const { warnings, shards } = build({
      activeEditions: [
        edition("good"),
        edition("person@example.com"),
        edition("token", { bundleUrl: "https://cdn.example.com/r/?token=abc" }),
        edition("plain", { bundleUrl: "http://cdn.example.com/r/" }),
        edition("twice"),
        edition("twice", { publicationRev: 2 }),
      ],
      withdrawnEditionIds: ["bad id", "gone"],
      withdrawnCopies: [{ copyId: "c", editionId: "bad id" }],
    });
    const shard = JSON.parse(Buffer.from(shards[0]!.body).toString());
    expect(Object.keys(shard.editions)).toEqual(["good"]);
    expect(shard.withdrawn_editions).toEqual(["gone"]);
    expect(warnings).toEqual({
      active_edition_rejected: 4,
      withdrawn_edition_id_rejected: 1,
      withdrawn_ref_rejected: 1,
    });
  });
});
