import { z } from "zod";

/** The one place the Stripe API version is set. Create the webhook endpoint with the same version. */
export const STRIPE_API_VERSION = "2025-03-31.basil";

/** Currencies we charge in. USD only at launch. */
export const CHECKOUT_CURRENCIES = ["USD"] as const;
export type CheckoutCurrency = (typeof CHECKOUT_CURRENCIES)[number];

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

export const CheckoutConfigSchema = z
  .object({
    /** May contain Stripe's `{CHECKOUT_SESSION_ID}` placeholder in the query string. */
    successUrl: returnUrl,
    cancelUrl: returnUrl,
    /** True in production. A session created in the other mode is refused. */
    livemode: z.boolean(),
  })
  .strict();
export type CheckoutConfig = z.infer<typeof CheckoutConfigSchema>;
