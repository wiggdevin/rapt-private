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

const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
const signer = createEdgeSigner({ privateKey, kid: "vector-1" });
const stranger = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey;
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
    readAtMs: NOW,
    primary: true,
    reinstatements: [],
    activeEditions: [edition("active-edition"), edition("private-edition", false), edition("unreadable-edition")],
    withdrawnEditionIds: ["withdrawn-edition"],
    withdrawnCopies: [
      { copyId: "copy-withdrawn", editionId: "active-edition" },
      // No copy id: the edition is turned off.
      { copyId: "", editionId: "unreadable-edition" },
    ],
    deletedOrders: [{ orderId: "order-deleted", editionId: "private-edition", copyIds: ["copy-deleted"] }],
  },
  [refs],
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
const custom = (header, body = payload(), key = privateKey, dsaEncoding = "ieee-p1363") => {
  const input = `${b64(header)}.${b64(body)}`;
  const [protectedHeader, body64] = input.split(".");
  return JSON.stringify({
    payload: body64,
    protected: protectedHeader,
    signature: sign("sha256", Buffer.from(input), { key, dsaEncoding }).toString("base64url"),
  });
};
const header = { alg: "ES256", kid: "vector-1", typ: "rapt-edge-head+jws" };
const good = signed();
const parsed = JSON.parse(good);

const digest = (head) => hex(Buffer.from(JSON.parse(head).payload, "base64url"));
const seen = (over = {}) => ({
  kid: "vector-1",
  generation: over.generation ?? 100,
  ledgerEpoch: over.ledger_epoch ?? 1,
  ledgerSeq: over.ledger_seq ?? 42,
  digest: digest(signed(over)),
});
const active = { status: "active" };
const gone = { status: "withdrawn", scope: "copy" };
const copy = (copyId) => ({ kind: "physical_copy", copyRef: refs.copyRef(copyId) });
/** `answer` is what the live check returns; null means that the call fails. */
const personalized = (over) => ({
  kind: "personalized",
  answer: over && {
    status: "entitled",
    editionId: "private-edition",
    copyRef: refs.copyRef("copy-good"),
    orderRef: refs.orderRef("order-good"),
    ledgerEpoch: 1,
    ledgerSeq: 42,
    ...over,
  },
});
const mine = (over, expect) => ({
  head: good, edition_id: "private-edition", identity: personalized(over), expect,
});
const no = (reason) => ({ status: "unavailable", reason });

const cases = [
  ["active edition", { head: good, expect: active }],
  ["active edition, four shards", { head: signed({ shard_bits: 2, shards: four.map((s) => s.sha256) }), expect: active }],
  ["withdrawn edition", { head: good, edition_id: "withdrawn-edition", expect: { status: "withdrawn", scope: "edition" } }],
  ["edition with a restriction nobody could read", { head: good, edition_id: "unreadable-edition", expect: no("edition_unavailable") }],
  ["preview of an edition with a withdrawn copy", { head: good, identity: { kind: "public_preview" }, expect: active }],
  ["withdrawn copy", { head: good, identity: copy("copy-withdrawn"), expect: gone }],
  ["copy known to be good", { head: good, identity: copy("copy-good"), expect: active }],
  ["no identity", { head: good, identity: null, expect: no("identity_required") }],
  ["identity of an unknown kind", { head: good, identity: { kind: "vip" }, expect: no("identity_required") }],
  ["physical copy without a ref", { head: good, identity: { kind: "physical_copy" }, expect: no("identity_required") }],
  ["physical copy with a malformed ref", {
    head: good, identity: { kind: "physical_copy", copyRef: "copy-good" }, expect: no("identity_required"),
  }],
  ["ref made with another key", {
    head: good, identity: { kind: "physical_copy", copyRef: "00000000.AAAAAAAAAAAAAAAA" }, expect: no("identity_outdated"),
  }],
  ["personalized edition as a preview", {
    head: good, edition_id: "private-edition", identity: { kind: "public_preview" }, expect: no("identity_required"),
  }],
  ["personalized edition with a copy ref only", {
    head: good, edition_id: "private-edition", identity: copy("copy-good"), expect: no("identity_required"),
  }],
  ["personalized and entitled", mine({}, active)],
  ["personalized, live check fails", mine(null, no("entitlement_unavailable"))],
  ["personalized, not entitled", mine({ status: "not_entitled" }, no("entitlement_refused"))],
  ["personalized, withdrawn by the live check", mine({ status: "withdrawn" }, gone)],
  ["personalized, unknown answer", mine({ status: "ok" }, no("entitlement_unavailable"))],
  ["personalized, answer for another edition", mine({ editionId: "active-edition" }, no("entitlement_unavailable"))],
  ["personalized, answer from an older ledger", mine({ ledgerSeq: 41 }, no("entitlement_unavailable"))],
  ["personalized, answer from an older ledger epoch", mine({ ledgerEpoch: 0, ledgerSeq: 99 }, no("entitlement_unavailable"))],
  ["personalized, answer without a copy", mine({ copyRef: undefined }, no("identity_required"))],
  ["personalized, answer without an order", mine({ orderRef: undefined }, no("identity_required"))],
  ["personalized, order deleted in the manifest", mine({ orderRef: refs.orderRef("order-deleted") }, gone)],
  ["personalized, copy of an order deleted in the manifest", mine({ copyRef: refs.copyRef("copy-deleted") }, gone)],
  ["edition nobody published", { head: good, edition_id: "constructor", expect: no("unknown_edition") }],
  ["one millisecond before expiry", { head: good, now: new Date(NOW + 539_999).toISOString(), expect: active }],
  ["exactly at expiry", { head: good, now: iso(540), expect: no("expired") }],
  ["phone clock 120 s slow", { head: good, now: iso(-180), expect: active }],
  ["phone clock more than 120 s slow", { head: good, now: iso(-181), expect: no("not_yet_valid") }],
  ["lifetime of 600 s", { head: signed({ issued_at: iso(-1), expires_at: iso(599) }), expect: active }],
  ["lifetime of 601 s", { head: signed({ issued_at: iso(-1), expires_at: iso(600) }), expect: no("lifetime_too_long") }],
  ["no signature", { head: JSON.stringify({ payload: parsed.payload, protected: parsed.protected }), expect: no("unsigned") }],
  ...[
    ["header with a crit member", { header: { crit: ["b64"] } }],
    ["header with another alg", { header: { alg: "none" } }],
    ["header with another typ", { header: { typ: "JWT" } }],
    ["empty header", { header: {} }],
    ["signatures next to a signature", { signatures: [{ protected: parsed.protected, signature: parsed.signature }] }],
    ["signatures without a signature", { signatures: [], signature: undefined }],
    ["any other member", { kid: "vector-1" }],
  ].map(([name, extra]) => [`unsigned envelope member: ${name}`, {
    head: JSON.stringify({ ...parsed, ...extra }), expect: no("malformed"),
  }]),
  ["alg none", { head: custom({ ...header, alg: "none" }), expect: no("unsigned") }],
  ["alg ES384", { head: custom({ ...header, alg: "ES384" }), expect: no("unsupported_version") }],
  ["alg HS256", { head: custom({ ...header, alg: "HS256" }), expect: no("unsupported_version") }],
  ["another typ", { head: custom({ ...header, typ: "JWT" }), expect: no("unsupported_version") }],
  ["unknown crit header", { head: custom({ ...header, crit: ["x"], x: 1 }), expect: no("unsupported_version") }],
  ["kid that is not pinned", { head: custom({ ...header, kid: "vector-9" }), expect: no("unknown_key") }],
  ["kid named like an object member", { head: custom({ ...header, kid: "constructor" }), expect: no("unknown_key") }],
  ["pinned kid, wrong key", { head: custom(header, payload(), stranger), expect: no("bad_signature") }],
  ["payload changed after signing", {
    head: JSON.stringify({ ...parsed, payload: b64(payload({ generation: 101 })) }), expect: no("bad_signature"),
  }],
  ["DER signature", { head: custom(header, payload(), privateKey, "der"), expect: no("bad_signature") }],
  ["truncated signature", { head: JSON.stringify({ ...parsed, signature: parsed.signature.slice(0, 40) }), expect: no("bad_signature") }],
  ["signed payload of a later format", { head: custom(header, payload({ v: 3 })), expect: no("unsupported_version") }],
  ["signed payload without a generation", { head: custom(header, payload({ generation: undefined })), expect: no("malformed") }],
  ["shard list that does not match shard_bits", { head: custom(header, payload({ shard_bits: 1 })), expect: no("malformed") }],
  ["not JSON", { head: "<html>502</html>", expect: no("malformed") }],
  ["same head seen before", { head: good, seen: seen(), expect: active }],
  ["newer head than the one seen", { head: good, seen: seen({ generation: 99, ledger_seq: 41 }), expect: active }],
  ["older head than the one seen", { head: good, seen: seen({ generation: 101 }), expect: no("rolled_back") }],
  ["newer generation, older ledger", { head: good, seen: seen({ generation: 99, ledger_seq: 43 }), expect: no("rolled_back") }],
  ["newer generation, older ledger epoch", {
    head: good, seen: seen({ generation: 99, ledger_epoch: 2, ledger_seq: 1 }), expect: no("rolled_back"),
  }],
  ["same generation, other content", { head: good, seen: seen({ expires_at: iso(541) }), expect: no("generation_conflict") }],
  ["rollback memory from a key that is no longer pinned", { head: good, seen: { ...seen({ generation: 900 }), kid: "vector-0" }, expect: active }],
  ["shard bytes changed", { head: good, corrupt_shard: true, expect: no("shard_mismatch") }],
  ["shard missing", { head: signed({ shards: [hex("missing")] }), expect: no("network") }],
];

const file = {
  about:
    "Vectors for src/edge/verifier.ts. Serve `head` at v2/head.json and `shards` at v2/shards/<sha256>.json as exact UTF-8 bytes. " +
    "Without `identity`, the card is a public_preview. For a personalized `identity`, the live check returns `answer`, or fails if " +
    "`answer` is null. With `corrupt_shard`, append one space to every shard. The private keys were never stored.",
  pinned_keys: { [signer.kid]: { x: signer.publicJwk.x, y: signer.publicJwk.y } },
  default_now: iso(0),
  default_edition_id: "active-edition",
  shards: Object.fromEntries([...one, ...four].map((s) => [s.sha256, Buffer.from(s.body).toString()])),
  cases: cases.map(([name, c]) => ({ name, ...c })),
};
writeFileSync(new URL("./edge-manifest-v2.json", import.meta.url), `${JSON.stringify(file, null, 2)}\n`);
