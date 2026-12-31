import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { IsoTimeSchema } from "../iso-time.js";

export const EdgeEditionEntrySchema = z.object({
  edition_id: z.string().min(1),
  design_id: z.string().min(1),
  bundle_sha256: z.string().regex(/^[a-f0-9]{64}$/i),
  // Checks the text as it came and keeps it: `z.url()` would trim it first, and so accept more than a URL parser does.
  bundle_url: z.string().refine((value) => URL.canParse(value)),
  min_shell_version: z.string().min(1),
  generic_public: z.boolean(),
  status: z.enum(["active", "withdrawn"]),
  publication_rev: z.number().int().nonnegative(),
  release_epoch: z.number().int().nonnegative(),
  updated_at: IsoTimeSchema,
});
export type EdgeEditionEntry = z.infer<typeof EdgeEditionEntrySchema>;

export const UnsignedEdgeManifestSchema = z.object({
  manifest_version: z.literal(1),
  ledger_seq: z.number().int().nonnegative(),
  release_epoch: z.number().int().nonnegative(),
  generated_at: IsoTimeSchema,
  editions: z.record(z.string(), EdgeEditionEntrySchema),
  tombstoned_editions: z.array(z.string().min(1)),
  tombstoned_bundles: z.array(z.string().regex(/^[a-f0-9]{64}$/i)),
  signature_kid: z.string().min(1),
});
export type UnsignedEdgeManifest = z.infer<typeof UnsignedEdgeManifestSchema>;

export const SignedEdgeManifestSchema = UnsignedEdgeManifestSchema.extend({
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
 * Normalizes via UnsignedEdgeManifestSchema BEFORE signing so extra DB fields stripped during verification
 * can NEVER break sign/verify round-trips.
 */
export function signEdgeManifest(unsigned: UnsignedEdgeManifest, signingKey: string): SignedEdgeManifest {
  const normalized = UnsignedEdgeManifestSchema.parse(unsigned);
  const signature_hex = createHmac("sha256", signingKey)
    .update(canonicalStringify(normalized), "utf8")
    .digest("hex");
  return SignedEdgeManifestSchema.parse({ ...normalized, signature_hex });
}

/**
 * Parses a manifest and checks its signature. Returns the parsed copy, in which the signature covers every
 * field but `signature_hex` itself, or null when it does not match. Throws when the manifest does not fit
 * the schema.
 */
function readSignedManifest(manifest: SignedEdgeManifest, signingKey: string): SignedEdgeManifest | null {
  const parsed = SignedEdgeManifestSchema.parse(manifest);
  const { signature_hex, ...unsigned } = parsed;
  const expected = createHmac("sha256", signingKey)
    .update(canonicalStringify(unsigned), "utf8")
    .digest("hex");
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(signature_hex, "utf8");
  return a.length === b.length && timingSafeEqual(a, b) ? parsed : null;
}

export function verifyEdgeManifest(manifest: SignedEdgeManifest, signingKey: string): boolean {
  return readSignedManifest(manifest, signingKey) !== null;
}

/**
 * Evaluates a public generic scan from the verified CDN manifest WITH currency enforcement:
 * - Rejects stale manifests older than `maxAgeSeconds` (default 300s).
 * - Rejects manifests lagging behind a known `minRequiredLedgerSeq` (fail-closed against stale cache).
 * Reads only the copy that was parsed and checked, never the object it was handed.
 */
export function evaluateGenericScan(
  manifest: SignedEdgeManifest,
  editionId: string,
  signingKey: string,
  options: { now?: Date; maxAgeSeconds?: number; minRequiredLedgerSeq?: number } = {},
): {
  allowed: boolean;
  reason:
    | "active"
    | "withdrawn_edition"
    | "requires_copy_check"
    | "invalid_signature"
    | "stale_manifest"
    | "unknown_edition";
  bundleUrl?: string;
} {
  const checked = readSignedManifest(manifest, signingKey);
  if (checked === null) {
    return { allowed: false, reason: "invalid_signature" };
  }
  const nowMs = (options.now ?? new Date()).getTime();
  const maxAgeMs = (options.maxAgeSeconds ?? 300) * 1000;
  const generatedMs = Date.parse(checked.generated_at);
  if (nowMs - generatedMs > maxAgeMs) {
    return { allowed: false, reason: "stale_manifest" };
  }
  if (options.minRequiredLedgerSeq !== undefined && checked.ledger_seq < options.minRequiredLedgerSeq) {
    return { allowed: false, reason: "stale_manifest" };
  }
  if (checked.tombstoned_editions.includes(editionId)) {
    return { allowed: false, reason: "withdrawn_edition" };
  }
  const entry = Object.hasOwn(checked.editions, editionId) ? checked.editions[editionId] : undefined;
  if (!entry) {
    return { allowed: false, reason: "unknown_edition" };
  }
  if (entry.status !== "active" || checked.tombstoned_bundles.includes(entry.bundle_sha256)) {
    return { allowed: false, reason: "withdrawn_edition" };
  }
  if (!entry.generic_public) {
    return { allowed: false, reason: "requires_copy_check" };
  }
  return { allowed: true, reason: "active", bundleUrl: entry.bundle_url };
}
