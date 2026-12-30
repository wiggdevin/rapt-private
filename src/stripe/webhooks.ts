import { createHmac, timingSafeEqual } from "node:crypto";

export interface VerifiedStripeEvent {
  id: string;
  type: "checkout.session.completed" | "charge.refunded" | "charge.dispute.created" | string;
  data: { object: Record<string, unknown> };
}

/**
 * Verifies Stripe-Signature (`t=...,v1=...,v1=...`), preserving ALL `v1` signatures
 * so legitimate Stripe signing-secret rotation never rejects valid webhooks.
 */
export function verifyStripeWebhookSignature(
  rawBody: string,
  signatureHeader: string | null,
  webhookSecret: string,
  nowSeconds = Math.floor(Date.now() / 1000),
  toleranceSeconds = 300,
): VerifiedStripeEvent {
  if (!signatureHeader) {
    throw new Error("Missing Stripe-Signature header");
  }
  let timestamp: number | null = null;
  const v1Sigs: string[] = [];
  for (const part of signatureHeader.split(",")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k === "t") {
      const parsed = Number.parseInt(v, 10);
      if (Number.isFinite(parsed)) timestamp = parsed;
    } else if (k === "v1" && v) {
      v1Sigs.push(v);
    }
  }
  if (timestamp === null || v1Sigs.length === 0) {
    throw new Error("Malformed Stripe-Signature header");
  }
  if (Math.abs(nowSeconds - timestamp) > toleranceSeconds) {
    throw new Error("Stripe webhook timestamp outside tolerance");
  }
  const expected = createHmac("sha256", webhookSecret).update(`${timestamp}.${rawBody}`, "utf8").digest("hex");
  const expectedBuf = Buffer.from(expected, "utf8");
  const matched = v1Sigs.some((sig) => {
    const sigBuf = Buffer.from(sig, "utf8");
    return sigBuf.length === expectedBuf.length && timingSafeEqual(sigBuf, expectedBuf);
  });
  if (!matched) {
    throw new Error("Invalid Stripe webhook signature");
  }
  return JSON.parse(rawBody) as VerifiedStripeEvent;
}
