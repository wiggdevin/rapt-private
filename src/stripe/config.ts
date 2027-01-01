import { z } from "zod";
import type { Money } from "./events.js";

/** The one place the Stripe API version is set. Create the webhook endpoint with the same version. */
export const STRIPE_API_VERSION = "2025-03-31.basil";

/** Currencies we charge in. USD only at launch. */
export const CHECKOUT_CURRENCIES = ["USD"] as const;
export type CheckoutCurrency = (typeof CHECKOUT_CURRENCIES)[number];

/** The smallest and largest payment Stripe takes, in cents: $0.50, and eight digits. */
const CHARGE_LIMITS: Record<CheckoutCurrency, { min: number; max: number }> = { USD: { min: 50, max: 99_999_999 } };

/** Whether an order can cost this. Checkout and `mark_paid` both use it, so they cannot disagree. */
export function isChargeable({ amountMinor, currency }: Money): boolean {
  const sold = CHECKOUT_CURRENCIES.find((code) => code === currency);
  if (!sold || !Number.isSafeInteger(amountMinor)) return false;
  return amountMinor >= CHARGE_LIMITS[sold].min && amountMinor <= CHARGE_LIMITS[sold].max;
}

/** Stripe's documented default, in seconds. Applies to clocks that run ahead as well as behind. */
export const SIGNATURE_TOLERANCE_SECONDS = 300;

const CHECKOUT_RETURN_HOST = "raptcards.com";

const signingSecret = z.string().regex(/^whsec_[A-Za-z0-9+/=_-]{16,}$/, "must be a whsec_ signing secret");

export const StripeWebhookConfigSchema = z
  .object({
    signingSecret,
    /** The secret being retired. Set it only while a rotation is in progress. */
    previousSigningSecret: signingSecret.optional(),
    /** True in production. An event from the other mode is refused. */
    livemode: z.boolean(),
  })
  .strict();
export type StripeWebhookConfig = z.infer<typeof StripeWebhookConfigSchema>;

function isReturnUrl(value: string): boolean {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  return (
    url.protocol === "https:" &&
    url.hostname === CHECKOUT_RETURN_HOST &&
    url.port === "" &&
    url.username === "" &&
    url.password === "" &&
    url.hash === ""
  );
}

const returnUrl = z.string().max(2000).refine(isReturnUrl, `must be an https URL on ${CHECKOUT_RETURN_HOST}`);

/** The pages of the shop that Stripe sends the buyer back to. `checkout-client.js` of the shop has the same two. */
export const STOREFRONT_RETURN_URLS = {
  successUrl: `https://${CHECKOUT_RETURN_HOST}/order-status/?session_id={CHECKOUT_SESSION_ID}`,
  cancelUrl: `https://${CHECKOUT_RETURN_HOST}/cart/`,
} as const;

export const CheckoutConfigSchema = z
  .object({
    /** May contain Stripe's `{CHECKOUT_SESSION_ID}` placeholder in the query string. */
    successUrl: returnUrl,
    cancelUrl: returnUrl,
    /** Where we send cards. Stripe's page offers these countries and no other. */
    shippingCountries: z.array(z.string().regex(/^[A-Z]{2}$/, "must be a two-letter country code")).min(1).max(250)
      .refine((codes) => new Set(codes).size === codes.length, "names a country twice"),
    /** True in production. A session created in the other mode is refused. */
    livemode: z.boolean(),
  })
  .strict();
export type CheckoutConfig = z.infer<typeof CheckoutConfigSchema>;
