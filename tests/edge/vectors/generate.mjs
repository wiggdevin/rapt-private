// Rewrites edge-manifest-v2.json. The signing keys live only in this process, so every run gives new vectors.
// Run: npm run build && node tests/edge/vectors/generate.mjs
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { writeFileSync } from "node:fs";
import { createEdgeRefDeriver, createEdgeSigner } from "../../../dist/edge/index.js";
import { buildEdgeContent, buildEdgeShards } from "../../../dist/edge/content.js";

const NOW = Date.UTC(2027, 0, 10, 12, 0, 0);
const iso = (offsetS) => new Date(NOW + offsetS * 1000).toISOString();
const hex = (data) => createHash("sha256").update(data).digest("hex");
const b64 = (value) => Buffer.from(typeof value === "string" ? value : JSON.stringify(value)).toString("base64url");

const { privateKey } = generateKeyPairSync("ed25519");
const signer = createEdgeSigner({ privateKey, kid: "vector-1" });
const stranger = generateKeyPairSync("ed25519").privateKey;
const refs = createEdgeRefDeriver(hex(String(Math.random())));

const edition = (editionId, genericPublic = true) => ({
  editionId,
  designId: `design-${editionId}`,
  bundleSha256: hex(editionId),
  bundleUrl: `https://cdn.example.com/r/${hex(editionId)}/`,
  minShellVersion: "1.0.0",
  genericPublic,
  publicationRev: 1,
  releaseEpoch: 1,
});
const content = buildEdgeContent(
  {
    epoch: 1,
    seq: 42,
    activeEditions: [edition("active-edition"), edition("private-edition", false), edition("other-edition")],
    withdrawnEditionIds: ["withdrawn-edition"],
    withdrawnCopies: [{ copyId: "copy-withdrawn", editionId: "private-edition" }],
    deletedOrders: [],
  },
  refs,
);
const one = buildEdgeShards(content, 0).shards;
const four = buildEdgeShards(content, 2).shards;

const payload = (over = {}) => ({
  v: 2,
  generation: 100,
  ledger_epoch: 1,
  ledger_seq: 42,
  issued_at: iso(-60),
  expires_at: iso(540),
  max_stale_s: 60,
  shard_bits: 0,
  shards: one.map((s) => s.sha256),
  ...over,
});
const signed = (over) => Buffer.from(signer.signHead(payload(over))).toString();
/** A flattened JWS with any header and any key, for the vectors that must fail. */
const custom = (header, body = payload(), key = privateKey) => {
  const input = `${b64(header)}.${b64(body)}`;
  const [protectedHeader, body64] = input.split(".");
  return JSON.stringify({
    payload: body64,
    protected: protectedHeader,
    signature: sign(null, Buffer.from(input), key).toString("base64url"),
  });
};
const header = { alg: "Ed25519", kid: "vector-1", typ: "rapt-edge-head+jws" };
const good = signed();
const parsed = JSON.parse(good);

const digest = (head) => hex(Buffer.from(JSON.parse(head).payload, "base64url"));
const seen = (generation, head = good) => ({ kid: "vector-1", generation, digest: digest(head) });
const active = { status: "active" };
const no = (reason) => ({ status: "unavailable", reason });

const cases = [
  ["active edition", { head: good, expect: active }],
  ["active edition, four shards", { head: signed({ shard_bits: 2, shards: four.map((s) => s.sha256) }), expect: active }],
  ["withdrawn edition", { head: good, edition_id: "withdrawn-edition", expect: { status: "withdrawn", scope: "edition" } }],
  ["withdrawn copy", {
    head: good, edition_id: "private-edition", copy_refs: [refs.copyRef("copy-withdrawn")],
    expect: { status: "withdrawn", scope: "copy" },
  }],
  ["copy known to be good", {
    head: good, edition_id: "private-edition", copy_refs: [refs.copyRef("copy-good")], expect: active,
  }],
  ["private edition without refs", { head: good, edition_id: "private-edition", expect: { status: "copy_check_required" } }],
  ["refs made with another key", {
    head: good, edition_id: "private-edition", copy_refs: ["00000000.AAAAAAAAAAAAAAAA"],
    expect: { status: "copy_check_required" },
  }],
  ["edition nobody published", { head: good, edition_id: "constructor", expect: no("unknown_edition") }],
  ["one millisecond before expiry", { head: good, now: new Date(NOW + 539_999).toISOString(), expect: active }],
  ["exactly at expiry", { head: good, now: iso(540), expect: no("expired") }],
  ["phone clock 120 s slow", { head: good, now: iso(-180), expect: active }],
  ["phone clock more than 120 s slow", { head: good, now: iso(-181), expect: no("not_yet_valid") }],
  ["lifetime above the cap", { head: signed({ expires_at: iso(841) }), expect: no("lifetime_too_long") }],
  ["no signature", { head: JSON.stringify({ payload: parsed.payload, protected: parsed.protected }), expect: no("unsigned") }],
  ["alg none", { head: custom({ ...header, alg: "none" }), expect: no("unsigned") }],
  ["alg HS256", { head: custom({ ...header, alg: "HS256" }), expect: no("unsupported_version") }],
  ["another typ", { head: custom({ ...header, typ: "JWT" }), expect: no("unsupported_version") }],
  ["unknown crit header", { head: custom({ ...header, crit: ["x"], x: 1 }), expect: no("unsupported_version") }],
  ["kid that is not pinned", { head: custom({ ...header, kid: "vector-9" }), expect: no("unknown_key") }],
  ["kid named like an object member", { head: custom({ ...header, kid: "constructor" }), expect: no("unknown_key") }],
  ["pinned kid, wrong key", { head: custom(header, payload(), stranger), expect: no("bad_signature") }],
  ["payload changed after signing", {
    head: JSON.stringify({ ...parsed, payload: b64(payload({ generation: 101 })) }), expect: no("bad_signature"),
  }],
  ["truncated signature", { head: JSON.stringify({ ...parsed, signature: parsed.signature.slice(0, 40) }), expect: no("bad_signature") }],
  ["signed payload of a later format", { head: custom(header, payload({ v: 3 })), expect: no("unsupported_version") }],
  ["signed payload without a generation", { head: custom(header, payload({ generation: undefined })), expect: no("malformed") }],
  ["shard list that does not match shard_bits", { head: custom(header, payload({ shard_bits: 1 })), expect: no("malformed") }],
  ["not JSON", { head: "<html>502</html>", expect: no("malformed") }],
  ["same head seen before", { head: good, seen: seen(100), expect: active }],
  ["newer head than the one seen", { head: good, seen: seen(99, signed({ generation: 99 })), expect: active }],
  ["older head than the one seen", { head: good, seen: seen(101, signed({ generation: 101 })), expect: no("rolled_back") }],
  ["same generation, other content", { head: good, seen: seen(100, signed({ ledger_seq: 41 })), expect: no("generation_conflict") }],
  ["rollback memory from a key that is no longer pinned", { head: good, seen: { ...seen(900), kid: "vector-0" }, expect: active }],
  ["shard bytes changed", { head: good, corrupt_shard: true, expect: no("shard_mismatch") }],
  ["shard missing", { head: signed({ shards: [hex("missing")] }), expect: no("network") }],
];

const file = {
  about:
    "Vectors for src/edge/verifier.ts. Serve `head` at v2/head.json and `shards` at v2/shards/<sha256>.json as exact UTF-8 bytes. " +
    "With `corrupt_shard`, append one space to every shard. The private keys were never stored.",
  pinned_keys: { [signer.kid]: signer.publicJwk.x },
  default_now: iso(0),
  default_edition_id: "active-edition",
  shards: Object.fromEntries([...one, ...four].map((s) => [s.sha256, Buffer.from(s.body).toString()])),
  cases: cases.map(([name, c]) => ({ name, ...c })),
};
writeFileSync(new URL("./edge-manifest-v2.json", import.meta.url), `${JSON.stringify(file, null, 2)}\n`);
