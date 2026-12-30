import { z } from "zod";
import {
  CHECKOUT_CURRENCIES,
  CheckoutConfigSchema,
  STRIPE_API_VERSION,
  type CheckoutConfig,
  type CheckoutCurrency,
} from "./config.js";
import { OrderIdSchema, type Money } from "./events.js";
import { systemClock, type CheckoutOrder, type Clock, type OrderCommands, type StripeApi } from "./ports.js";

/**
 * How long after the order was created its checkout page stays open. Under 24 hours on purpose:
 * Stripe keeps an idempotency key for at least 24 hours, so the key always outlives the page, and
 * an order can never have two pages open to pay on.
 */
export const CHECKOUT_WINDOW_SECONDS = 23 * 60 * 60;
/** Stripe refuses a session that expires sooner than this. The extra minute covers clock drift. */
const SHORTEST_SESSION_SECONDS = 31 * 60;
/** Stripe's limit for one session. */
const MAX_LINES = 100;

export interface CreateCheckoutSessionParams {
  orderId: string;
  currency: CheckoutCurrency;
  lines: { description: string; unitAmountMinor: number; quantity: number }[];
  successUrl: string;
  cancelUrl: string;
  /** Unix seconds. */
  expiresAt: number;
}

export interface StripeCheckoutSession {
  id: string;
  url: string;
  total: Money;
  /** Unix seconds. */
  expiresAt: number;
  livemode: boolean;
}

export type CheckoutErrorCode =
  | "order_not_found"
  | "order_not_payable"
  /** Too old to open a checkout page for. The buyer needs a new order once the old page has closed. */
  | "checkout_window_closed"
  /** The stored order breaks a pricing rule. A bug on our side. */
  | "invalid_order"
  /** Stripe's session does not match the order. Do not send the buyer to it. */
  | "session_mismatch";

export class CheckoutError extends Error {
  override readonly name = "CheckoutError";
  constructor(
    readonly code: CheckoutErrorCode,
    detail?: string,
  ) {
    super(detail ? `${code}: ${detail}` : code);
  }
}

const CheckoutLineSchema = z.object({
  description: z.string().trim().min(1).max(250),
  unitAmountMinor: z.number().int().nonnegative().safe(),
  quantity: z.number().int().min(1).max(100),
});

function invalid(detail: string): never {
  throw new CheckoutError("invalid_order", detail);
}

/** Checks the stored order: one currency we sell in, whole amounts, and lines that add up to the total. */
function priceOrder(order: CheckoutOrder): Pick<CreateCheckoutSessionParams, "currency" | "lines"> {
  const currency = CHECKOUT_CURRENCIES.find((code) => code === order.total.currency);
  if (!currency) invalid("currency is not sold");
  if (order.lines.length === 0 || order.lines.length > MAX_LINES) invalid(`needs 1 to ${MAX_LINES} lines`);

  let sum = 0;
  const lines = order.lines.map(({ description, unitAmount, quantity }) => {
    if (unitAmount.currency !== currency) invalid("more than one currency");
    const line = CheckoutLineSchema.safeParse({ description, unitAmountMinor: unitAmount.amountMinor, quantity });
    if (!line.success) invalid("bad line");
    sum += line.data.unitAmountMinor * line.data.quantity;
    return line.data;
  });
  if (!Number.isSafeInteger(sum) || sum <= 0) invalid("total must be positive");
  if (sum !== order.total.amountMinor) invalid("lines do not add up to the total");
  return { currency, lines };
}

export const checkoutIdempotencyKey = (orderId: string): string => `checkout-session/${orderId}`;

/**
 * Opens the Stripe Checkout page for an order. The caller supplies an order id and nothing else:
 * every price comes from the stored order.
 *
 * Calling again for the same order returns the same page, until 31 minutes before it closes. That
 * holds after a timeout too, because the request is built only from the stored order and the
 * configuration, so it is identical.
 */
export class CheckoutService {
  private readonly config: CheckoutConfig;
  private readonly orders: Pick<OrderCommands, "getCheckoutOrder">;
  private readonly stripe: StripeApi;
  private readonly clock: Clock;

  constructor(deps: {
    config: CheckoutConfig;
    orders: Pick<OrderCommands, "getCheckoutOrder">;
    stripe: StripeApi;
    clock?: Clock;
  }) {
    this.config = CheckoutConfigSchema.parse(deps.config);
    this.orders = deps.orders;
    this.stripe = deps.stripe;
    this.clock = deps.clock ?? systemClock;
  }

  async start(orderId: string): Promise<{ sessionId: string; url: string; expiresAt: Date }> {
    const order = OrderIdSchema.safeParse(orderId).success ? await this.orders.getCheckoutOrder(orderId) : null;
    if (!order) throw new CheckoutError("order_not_found");
    if (!order.payable) throw new CheckoutError("order_not_payable");
    const priced = priceOrder(order);

    const expiresAt = Math.floor(order.createdAt.getTime() / 1000) + CHECKOUT_WINDOW_SECONDS;
    // Written so that an invalid date closes the window.
    if (!(expiresAt - this.clock.now().getTime() / 1000 >= SHORTEST_SESSION_SECONDS)) {
      throw new CheckoutError("checkout_window_closed");
    }

    const session = await this.stripe.createCheckoutSession(
      {
        orderId: order.orderId,
        ...priced,
        successUrl: this.config.successUrl,
        cancelUrl: this.config.cancelUrl,
        expiresAt,
      },
      checkoutIdempotencyKey(order.orderId),
    );
    if (
      session.total.amountMinor !== order.total.amountMinor ||
      session.total.currency !== order.total.currency ||
      session.livemode !== this.config.livemode
    ) {
      throw new CheckoutError("session_mismatch");
    }
    return { sessionId: session.id, url: session.url, expiresAt: new Date(session.expiresAt * 1000) };
  }
}

export interface StripeHttpRequest {
  method: "POST";
  url: string;
  headers: Record<string, string>;
  body: string;
}

/**
 * The exact HTTP request for a session, without the `Authorization` header. It sends nothing: the
 * `StripeApi` adapter adds the key from its own secret store.
 */
export function buildCheckoutSessionRequest(
  params: CreateCheckoutSessionParams,
  idempotencyKey: string,
): StripeHttpRequest {
  const form = new URLSearchParams({
    mode: "payment",
    success_url: params.successUrl,
    cancel_url: params.cancelUrl,
    expires_at: String(params.expiresAt),
    // Otherwise the account's dashboard setting could charge the buyer in another currency.
    "adaptive_pricing[enabled]": "false",
    "metadata[order_id]": params.orderId,
    "payment_intent_data[metadata][order_id]": params.orderId,
  });
  params.lines.forEach((line, index) => {
    const item = `line_items[${index}]`;
    form.set(`${item}[quantity]`, String(line.quantity));
    form.set(`${item}[price_data][currency]`, params.currency.toLowerCase());
    form.set(`${item}[price_data][unit_amount]`, String(line.unitAmountMinor));
    form.set(`${item}[price_data][product_data][name]`, line.description);
  });
  return {
    method: "POST",
    url: "https://api.stripe.com/v1/checkout/sessions",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      "Idempotency-Key": idempotencyKey,
      "Stripe-Version": STRIPE_API_VERSION,
    },
    body: form.toString(),
  };
}

const SessionResponseSchema = z
  .object({
    id: z.string().regex(/^cs_[A-Za-z0-9_]{1,250}$/),
    url: z
      .string()
      .url()
      .refine((url) => url.startsWith("https://")),
    amount_total: z.number().int().nonnegative().safe(),
    currency: z.string().regex(/^[a-z]{3}$/),
    expires_at: z.number().int().positive().safe(),
    livemode: z.boolean(),
  })
  .transform(
    (session): StripeCheckoutSession => ({
      id: session.id,
      url: session.url,
      total: { amountMinor: session.amount_total, currency: session.currency.toUpperCase() },
      expiresAt: session.expires_at,
      livemode: session.livemode,
    }),
  );

/** Reads Stripe's reply to `buildCheckoutSessionRequest`. */
export function parseCheckoutSessionResponse(body: unknown): StripeCheckoutSession {
  const session = SessionResponseSchema.safeParse(body);
  if (!session.success) throw new CheckoutError("session_mismatch", "unexpected session shape");
  return session.data;
}
