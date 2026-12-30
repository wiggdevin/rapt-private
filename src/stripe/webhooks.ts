import { createHmac, timingSafeEqual } from "node:crypto";

export interface VerifiedStripeEvent {
  id: string;
  type: "checkout.session.completed" | "charge.refunded" | "charge.dispute.created" | string;
  data: { object: Record<string, unknown> };
}

/** Verifies Stripe-Signature (`t=...,v1=...`) without external SDK dependency on the hot path. */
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
  const parts = Object.fromEntries(
    signatureHeader.split(",").map((kv) => {
      const idx = kv.indexOf("=");
      return idx === -1 ? [kv, ""] : [kv.slice(0, idx).trim(), kv.slice(idx + 1).trim()];
    }),
  );
  const timestamp = Number.parseInt(parts.t ?? "", 10);
  const v1 = parts.v1 ?? "";
  if (!Number.isFinite(timestamp) || !v1) {
    throw new Error("Malformed Stripe-Signature header");
  }
  if (Math.abs(nowSeconds - timestamp) > toleranceSeconds) {
    throw new Error("Stripe webhook timestamp outside tolerance");
  }
  const signedPayload = `${timestamp}.${rawBody}`;
  const expected = createHmac("sha256", webhookSecret).update(signedPayload, "utf8").digest("hex");
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(v1, "utf8");
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    throw new Error("Invalid Stripe webhook signature");
  }
  return JSON.parse(rawBody) as VerifiedStripeEvent;
}
