import { createHmac, timingSafeEqual } from "node:crypto";
import { SIGNATURE_TOLERANCE_SECONDS } from "./config.js";

export interface VerifiedStripeEvent {
  id: string;
  type: "checkout.session.completed" | "charge.refunded" | "charge.dispute.created" | string;
  data: { object: Record<string, unknown> };
}

export type StripeSignatureErrorCode =
  | "missing_header"
  | "malformed_header"
  | "timestamp_outside_tolerance"
  | "signature_mismatch"
  | "invalid_payload";

/** The delivery is not proven to come from Stripe. Never carries the body, header or secret. */
export class StripeSignatureError extends Error {
  override readonly name = "StripeSignatureError";
  constructor(
    readonly code: StripeSignatureErrorCode,
    message: string,
  ) {
    super(message);
  }
}

/** `t` is kept as the exact text Stripe signed. A header with two `t` entries is ambiguous, so it is refused. */
function parseSignatureHeader(header: string): { timestamp: string; signatures: Buffer[] } {
  const timestamps: string[] = [];
  const signatures: Buffer[] = [];
  for (const part of header.split(",")) {
    const separator = part.indexOf("=");
    if (separator === -1) continue;
    const key = part.slice(0, separator).trim();
    const value = part.slice(separator + 1).trim();
    if (key === "t") timestamps.push(value);
    else if (key === "v1" && /^[0-9a-f]{64}$/.test(value)) signatures.push(Buffer.from(value, "hex"));
  }
  const [timestamp] = timestamps;
  if (timestamps.length !== 1 || timestamp === undefined || !/^\d{1,12}$/.test(timestamp) || signatures.length === 0) {
    throw new StripeSignatureError("malformed_header", "Malformed Stripe-Signature header");
  }
  return { timestamp, signatures };
}

/**
 * Verifies a `Stripe-Signature` header (`t=...,v1=...,v1=...`) over the raw body bytes and returns
 * the parsed event. Every `v1` value is tried against every secret, so a delivery passes during a
 * signing-secret rotation whichever secret signed it.
 *
 * Pass the body exactly as received. A body that was parsed and re-serialised will not verify.
 */
export function verifyStripeWebhookSignature(
  rawBody: string | Uint8Array,
  signatureHeader: string | null,
  webhookSecret: string | readonly string[],
  nowSeconds = Math.floor(Date.now() / 1000),
  toleranceSeconds = SIGNATURE_TOLERANCE_SECONDS,
): VerifiedStripeEvent {
  const secrets = typeof webhookSecret === "string" ? [webhookSecret] : webhookSecret;
  // An empty key would make every signature forgeable, so it is a configuration fault, not a bad delivery.
  if (secrets.length === 0 || secrets.some((secret) => secret.trim() === "")) {
    throw new Error("Stripe webhook secret is not configured");
  }
  if (!signatureHeader) {
    throw new StripeSignatureError("missing_header", "Missing Stripe-Signature header");
  }
  const { timestamp, signatures } = parseSignatureHeader(signatureHeader);
  // Written so that a NaN clock or tolerance refuses the delivery.
  if (!(Math.abs(nowSeconds - Number(timestamp)) <= toleranceSeconds)) {
    throw new StripeSignatureError("timestamp_outside_tolerance", "Stripe webhook timestamp outside tolerance");
  }

  const body = typeof rawBody === "string" ? Buffer.from(rawBody, "utf8") : rawBody;
  let matched = false;
  for (const secret of secrets) {
    const expected = createHmac("sha256", secret).update(`${timestamp}.`, "utf8").update(body).digest();
    for (const signature of signatures) {
      if (timingSafeEqual(signature, expected)) matched = true;
    }
  }
  if (!matched) {
    throw new StripeSignatureError("signature_mismatch", "Invalid Stripe webhook signature");
  }

  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body)) as VerifiedStripeEvent;
  } catch {
    // The parser's own message quotes the body, which holds customer data.
    throw new StripeSignatureError("invalid_payload", "Stripe webhook body is not valid JSON");
  }
}
