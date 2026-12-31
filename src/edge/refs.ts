import { createHash, createHmac, hkdfSync } from "node:crypto";

/**
 * Opaque public names for things that must never appear in a public manifest.
 *
 * A ref is `<ref_kid>.<16 base64url characters>`: 96 bits of HMAC-SHA256 under a key only Plane C holds. The key
 * is derived from EDGE_MANIFEST_SIGNING_KEY, so ids cannot be recovered by guessing them. A player cannot compute a
 * ref: it must be given one. See "Identity" in docs/edge/manifest-v2.md.
 */
export interface EdgeRefDeriver {
  readonly refKid: string;
  copyRef(copyId: string): string;
  orderRef(orderId: string): string;
  /** Published next to the `copyRef` of every copy of a deleted order, so that reinstating the copy cannot lift it. */
  deletedCopyMark(copyId: string): string;
}

export function createEdgeRefDeriver(signingKey: string): EdgeRefDeriver {
  if (signingKey.length < 32) throw new Error("EDGE_MANIFEST_SIGNING_KEY must have at least 32 characters");
  const derive = (info: string) => Buffer.from(hkdfSync("sha256", signingKey, "", info, 32));
  const key = derive("rapt-edge-ref-v2");
  // A fingerprint from a separate derivation, so publishing it says nothing about the key in use.
  const refKid = createHash("sha256").update(derive("rapt-edge-ref-kid-v2")).digest("hex").slice(0, 8);
  const ref = (kind: "copy" | "order" | "deleted-copy", id: string) =>
    `${refKid}.${createHmac("sha256", key).update(`${kind}\0${id}`, "utf8").digest("base64url").slice(0, 16)}`;
  return {
    refKid,
    copyRef: (id) => ref("copy", id),
    orderRef: (id) => ref("order", id),
    deletedCopyMark: (id) => ref("deleted-copy", id),
  };
}
