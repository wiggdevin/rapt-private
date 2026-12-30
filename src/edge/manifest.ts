import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";

export const EdgeEditionEntrySchema = z.object({
  edition_id: z.string().min(1),
  design_id: z.string().min(1),
  bundle_sha256: z.string().regex(/^[a-f0-9]{64}$/i),
  bundle_url: z.string().url(),
  min_shell_version: z.string().min(1),
  generic_public: z.boolean(),
  status: z.enum(["active", "withdrawn"]),
  publication_rev: z.number().int().nonnegative(),
  release_epoch: z.number().int().nonnegative(),
  updated_at: z.string().datetime(),
});
export type EdgeEditionEntry = z.infer<typeof EdgeEditionEntrySchema>;

export const SignedEdgeManifestSchema = z.object({
  manifest_version: z.literal(1),
  ledger_seq: z.number().int().nonnegative(),
  release_epoch: z.number().int().nonnegative(),
  generated_at: z.string().datetime(),
  editions: z.record(z.string(), EdgeEditionEntrySchema),
  tombstoned_editions: z.array(z.string().min(1)),
  tombstoned_bundles: z.array(z.string().regex(/^[a-f0-9]{64}$/i)),
  signature_kid: z.string().min(1),
  signature_hex: z.string().min(64),
});
export type SignedEdgeManifest = z.infer<typeof SignedEdgeManifestSchema>;

function canonicalStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map((v) => canonicalStringify(v)).join(",") + "]";
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return "{" + keys.map((k) => `${JSON.stringify(k)}:${canonicalStringify(obj[k])}`).join(",") + "}";
}

/**
 * Publishes an HMAC-signed static entitlement & tombstone manifest for R2/CDN edge serving.
 * Keeps Plane C Supabase DB completely off the 100k+/day public Valentine's scan hot path.
 */
export function signEdgeManifest(
  unsigned: Omit<SignedEdgeManifest, "signature_hex">,
  signingKey: string,
): SignedEdgeManifest {
  const payload = canonicalStringify(unsigned);
  const signature_hex = createHmac("sha256", signingKey).update(payload, "utf8").digest("hex");
  return SignedEdgeManifestSchema.parse({ ...unsigned, signature_hex });
}

export function verifyEdgeManifest(manifest: SignedEdgeManifest, signingKey: string): boolean {
  const parsed = SignedEdgeManifestSchema.parse(manifest);
  const { signature_hex, ...unsigned } = parsed;
  const expected = createHmac("sha256", signingKey).update(canonicalStringify(unsigned), "utf8").digest("hex");
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(signature_hex, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Evaluates a public generic scan purely from the verified CDN manifest (zero Plane C DB hit!). */
export function evaluateGenericScan(
  manifest: SignedEdgeManifest,
  editionId: string,
  signingKey: string,
): { allowed: boolean; reason: "active" | "withdrawn_edition" | "requires_copy_check" | "invalid_signature" | "unknown_edition"; bundleUrl?: string } {
  if (!verifyEdgeManifest(manifest, signingKey)) {
    return { allowed: false, reason: "invalid_signature" };
  }
  if (manifest.tombstoned_editions.includes(editionId)) {
    return { allowed: false, reason: "withdrawn_edition" };
  }
  const entry = manifest.editions[editionId];
  if (!entry) {
    return { allowed: false, reason: "unknown_edition" };
  }
  if (entry.status !== "active" || manifest.tombstoned_bundles.includes(entry.bundle_sha256)) {
    return { allowed: false, reason: "withdrawn_edition" };
  }
  if (!entry.generic_public) {
    return { allowed: false, reason: "requires_copy_check" };
  }
  return { allowed: true, reason: "active", bundleUrl: entry.bundle_url };
}
