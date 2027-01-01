import { z } from "zod";
import { normalizeRecipientAddress } from "../emails/normalize-recipient.js";
import { STRIPE_API_VERSION } from "./config.js";
import type { StripeHttpRequest } from "./checkout.js";
import { StripeApiError } from "./failures.js";

/** Where the buyer asked Stripe to send the card. City and postal code are empty where a country has none. */
export interface ShippingAddress {
  name: string;
  line1: string;
  line2: string | null;
  city: string;
  state: string | null;
  postalCode: string;
  country: string;
}

/**
 * Who paid, as they typed it on Stripe's page. Personal data: it goes from Stripe to the order's own tables, and never
 * in an event, a command, a log or an error. Null means that Stripe has none, or one we cannot use.
 */
export interface Buyer {
  /** In the stored form of `docs/stripe/recipient-addresses.md`. */
  email: string | null;
  name: string | null;
  shipTo: ShippingAddress | null;
}

const MAX_TEXT = 500;
/** Postgres takes no NUL, and a line break in a name or an address would end up on a label. */
const usable = (text: string) => text.length <= MAX_TEXT && !/[\p{Cc}\p{Cs}\u2028\u2029]/u.test(text);
const Line = z.string().trim().min(1).refine(usable);
const OptionalText = z.string().trim().refine(usable).nullish();
const orNull = (text: string | null | undefined) => text || null;

const Details = z.object({
  name: Line,
  address: z.object({
    line1: Line,
    line2: OptionalText,
    city: OptionalText,
    state: OptionalText,
    postal_code: OptionalText,
    country: z.string().regex(/^[A-Z]{2}$/),
  }),
}).transform(({ name, address }): ShippingAddress => ({
  name,
  line1: address.line1,
  line2: orNull(address.line2),
  city: address.city ?? "",
  state: orNull(address.state),
  postalCode: address.postal_code ?? "",
  country: address.country,
}));

const Reply = z.object({
  id: z.string(),
  customer_details: z.looseObject({ email: z.unknown().optional(), name: z.unknown().optional() }).nullish(),
  collected_information: z.looseObject({ shipping_details: z.unknown().optional() }).nullish(),
});

/** The exact HTTP request behind `StripeApi.getBuyer`. */
export function buildBuyerRequest(checkoutSessionId: string): StripeHttpRequest {
  return {
    method: "GET",
    url: `https://api.stripe.com/v1/checkout/sessions/${encodeURIComponent(checkoutSessionId)}`,
    headers: { "Stripe-Version": STRIPE_API_VERSION },
    body: null,
  };
}

/**
 * Reads Stripe's reply to `buildBuyerRequest`. A reply that is not this session is worth another try. An email or an
 * address we cannot use is not: it will read the same next time, so it becomes null and a person looks at the order.
 * The address is taken as a whole or not at all, because a card sent to half an address is lost.
 */
export function parseBuyer(body: unknown, checkoutSessionId: string): Buyer {
  const reply = Reply.safeParse(body);
  if (!reply.success || reply.data.id !== checkoutSessionId) throw new StripeApiError("unavailable");
  const { customer_details: customer, collected_information: collected } = reply.data;
  const name = Line.safeParse(customer?.name);
  const shipTo = Details.safeParse(collected?.shipping_details);
  return {
    email: typeof customer?.email === "string" ? normalizeRecipientAddress(customer.email) : null,
    name: name.success ? name.data : null,
    shipTo: shipTo.success ? shipTo.data : null,
  };
}

/** What a `StripeApi` adapter answered. Read once, inside the boundary, as in `checkout.ts`. */
export const AnsweredBuyer = z.object({
  email: z.string().nullable(),
  name: z.string().nullable(),
  shipTo: z.object({
    name: z.string(), line1: z.string(), line2: z.string().nullable(), city: z.string(),
    state: z.string().nullable(), postalCode: z.string(), country: z.string(),
  }).nullable(),
});
