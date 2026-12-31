import { describe, expect, it } from "vitest";
import {
  type EdgeEditionEntry,
  evaluateGenericScan,
  type SignedEdgeManifest,
  signEdgeManifest,
  verifyEdgeManifest,
} from "../../src/edge/manifest.js";

const KEY = "edge-manifest-test-key";
const NOW = new Date("2026-12-31T10:01:00Z");

function entry(id: string, change: Partial<EdgeEditionEntry> = {}): EdgeEditionEntry {
  return {
    edition_id: id,
    design_id: "design-1",
    bundle_sha256: "a".repeat(64),
    bundle_url: `https://cdn.example.test/${id}.json`,
    min_shell_version: "1.0.0",
    generic_public: true,
    status: "active",
    publication_rev: 1,
    release_epoch: 1,
    updated_at: "2026-12-31T10:00:00Z",
    ...change,
  };
}

function signed(): SignedEdgeManifest {
  return signEdgeManifest(
    {
      manifest_version: 1,
      ledger_seq: 7,
      release_epoch: 1,
      generated_at: "2026-12-31T10:00:00Z",
      editions: {
        open: entry("open"),
        withdrawn: entry("withdrawn", { status: "withdrawn" }),
        recalled: entry("recalled"),
        "old-bundle": entry("old-bundle", { bundle_sha256: "b".repeat(64) }),
        copies: entry("copies", { generic_public: false }),
      },
      tombstoned_editions: ["recalled"],
      tombstoned_bundles: ["b".repeat(64)],
      signature_kid: "key-1",
    },
    KEY,
  );
}

const scan = (manifest: SignedEdgeManifest, id: string, options: { now?: Date; minRequiredLedgerSeq?: number } = {}) =>
  evaluateGenericScan(manifest, id, KEY, { now: NOW, ...options });

/** What a JSON body with a `__proto__` key gives: an own key of that name. In an object literal, `__proto__: x` sets the prototype. */
function withOwnProtoKey(manifest: SignedEdgeManifest, id: string): SignedEdgeManifest {
  const editions = JSON.stringify(manifest.editions).replace(/^\{/, `{"__proto__":${JSON.stringify(entry(id))},`);
  return { ...manifest, editions: JSON.parse(editions) as SignedEdgeManifest["editions"] };
}

describe("evaluateGenericScan reads only the checked copy", () => {
  it("gives the same answers as before for a signed manifest", () => {
    const manifest = signed();
    expect(scan(manifest, "open")).toEqual({
      allowed: true,
      reason: "active",
      bundleUrl: "https://cdn.example.test/open.json",
    });
    expect(scan(manifest, "withdrawn")).toEqual({ allowed: false, reason: "withdrawn_edition" });
    expect(scan(manifest, "recalled")).toEqual({ allowed: false, reason: "withdrawn_edition" });
    expect(scan(manifest, "old-bundle")).toEqual({ allowed: false, reason: "withdrawn_edition" });
    expect(scan(manifest, "copies")).toEqual({ allowed: false, reason: "requires_copy_check" });
    expect(scan(manifest, "absent")).toEqual({ allowed: false, reason: "unknown_edition" });
    expect(scan(manifest, "open", { minRequiredLedgerSeq: 8 })).toEqual({ allowed: false, reason: "stale_manifest" });
    expect(scan(manifest, "open", { now: new Date("2026-12-31T10:06:00Z") }).reason).toBe("stale_manifest");
    expect(evaluateGenericScan(manifest, "open", "another key", { now: NOW }).reason).toBe("invalid_signature");
  });

  it("never allows an entry under `__proto__`, which the signature does not cover", () => {
    const manifest = withOwnProtoKey(signed(), "added");
    expect(Object.hasOwn(manifest.editions, "__proto__")).toBe(true);
    expect(verifyEdgeManifest(manifest, KEY)).toBe(true);
    expect(scan(manifest, "__proto__")).toEqual({ allowed: false, reason: "unknown_edition" });
    expect(scan(manifest, "open").allowed).toBe(true);
  });

  it("never allows an entry that is only inherited", () => {
    const manifest = signed();
    const editions = Object.assign(Object.create({ added: entry("added") }), manifest.editions) as typeof manifest.editions;
    expect(scan({ ...manifest, editions }, "added").allowed).toBe(false);
  });

  it("refuses an entry added after signing", () => {
    const manifest = signed();
    const added = { ...manifest, editions: { ...manifest.editions, added: entry("added") } };
    expect(scan(added, "added")).toEqual({ allowed: false, reason: "invalid_signature" });
  });

  it.each<[string, (manifest: SignedEdgeManifest) => SignedEdgeManifest]>([
    ["the bundle address", (m) => ({ ...m, editions: { ...m.editions, open: entry("open", { bundle_url: "https://other.example.test/" }) } })],
    ["a status", (m) => ({ ...m, editions: { ...m.editions, withdrawn: entry("withdrawn") } })],
    ["the withdrawn editions", (m) => ({ ...m, tombstoned_editions: [] })],
    ["the withdrawn bundles", (m) => ({ ...m, tombstoned_bundles: [] })],
    ["the time", (m) => ({ ...m, generated_at: "2026-12-31T10:00:59Z" })],
    ["the ledger position", (m) => ({ ...m, ledger_seq: 8 })],
  ])("refuses a manifest when %s changed after signing", (_name, change) => {
    const manifest = change(signed());
    expect(verifyEdgeManifest(manifest, KEY)).toBe(false);
    for (const id of Object.keys(manifest.editions)) expect(scan(manifest, id).reason).toBe("invalid_signature");
  });

  // Each case signs one value and gives another from the second read on, which would change the answer.
  it.each<[keyof SignedEdgeManifest, unknown, string, { now?: Date; minRequiredLedgerSeq?: number }, string]>([
    ["editions", { withdrawn: entry("withdrawn") }, "withdrawn", {}, "withdrawn_edition"],
    ["generated_at", "2026-12-31T10:06:00Z", "open", { now: new Date("2026-12-31T10:06:00Z") }, "stale_manifest"],
    ["ledger_seq", 8, "open", { minRequiredLedgerSeq: 8 }, "stale_manifest"],
    ["tombstoned_editions", [], "recalled", {}, "withdrawn_edition"],
    ["tombstoned_bundles", [], "old-bundle", {}, "withdrawn_edition"],
  ])("reads %s once, so it cannot differ between the check and the answer", (field, later, id, options, reason) => {
    const manifest = signed();
    const first = manifest[field];
    let reads = 0;
    Object.defineProperty(manifest, field, { enumerable: true, get: () => (reads++ === 0 ? first : later) });
    expect(scan(manifest, id, options)).toEqual({ allowed: false, reason });
    expect(reads).toBe(1);
  });

  it("accepts times that leave out the seconds", () => {
    const { signature_hex: _, ...unsigned } = signed();
    const editions = { open: entry("open", { updated_at: "2026-12-31T10:00Z" }) };
    const manifest = signEdgeManifest({ ...unsigned, generated_at: "2026-12-31T10:00Z", editions }, KEY);
    expect(manifest.generated_at).toBe("2026-12-31T10:00Z");
    expect(scan(manifest, "open").allowed).toBe(true);
    expect(scan(manifest, "open", { now: new Date("2026-12-31T10:06:00Z") }).reason).toBe("stale_manifest");
  });

  it("takes a bundle address as it came, or not at all", () => {
    const { signature_hex: _, ...unsigned } = signed();
    const url = "https://cdn.example.test/open.json";
    const sign = (bundle_url: string) => signEdgeManifest({ ...unsigned, editions: { open: entry("open", { bundle_url }) } }, KEY);
    expect(scan(sign(` ${url}`), "open").bundleUrl).toBe(` ${url}`);
    // A URL parser ignores a plain space in front, but not a no-break space.
    expect(() => sign(`\u00a0${url}`)).toThrow();
    expect(() => sign("open.json")).toThrow();
  });

  it.each(["constructor", "toString", "hasOwnProperty", "__proto__"])("does not know an edition called %s", (id) => {
    expect(scan(signed(), id)).toEqual({ allowed: false, reason: "unknown_edition" });
  });
});
