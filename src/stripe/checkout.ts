import { z } from "zod";
import {
  CHECKOUT_CURRENCIES,
  CheckoutConfigSchema,
  isChargeable,
  STRIPE_API_VERSION,
  type CheckoutConfig,
  type CheckoutCurrency,
} from "./config.js";
import { OrderIdSchema, type Money } from "./events.js";
import { acrossPort, inspect, PortError, StripeApiError, stripeErrorKindOf } from "./failures.js";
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

/** Everything needed to reach an order's page again. */
export interface CheckoutAttempt {
  /** The request as first sent. Sent again unchanged, so a new return URL does not break a retry. */
  request: CreateCheckoutSessionParams;
  /** Null until Stripe's answer has been saved. Then a page may or may not be open. */
  session: StripeCheckoutSession | null;
}

/** Where to send the buyer. */
export interface CheckoutPage {
  sessionId: string;
  url: string;
  expiresAt: Date;
}

export type CheckoutErrorCode =
  | "order_not_found"
  | "order_not_payable"
  /** No page is open for this order and none can be opened. Only now is it safe to make a new order. */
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

const UNUSABLE_SESSION = "unexpected session shape";

const CheckoutLineSchema = z.object({
  description: z.string().trim().min(1).max(250),
  unitAmountMinor: z.number().int().nonnegative().safe(),
  quantity: z.number().int().min(1).max(100),
});

function invalid(detail: string): never {
  throw new CheckoutError("invalid_order", detail);
}

type PricedOrder = Pick<CreateCheckoutSessionParams, "currency" | "lines">;
type CheckoutOrders = Pick<OrderCommands, "getCheckoutOrder" | "saveCheckoutRequest" | "saveCheckoutSession">;

/** Checks the stored order: one currency we sell in, whole amounts, and lines that add up to the total. */
function priceOrder(order: CheckoutOrder): PricedOrder {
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
  if (!isChargeable({ amountMinor: sum, currency })) invalid("total is less or more than Stripe can charge");
  if (sum !== order.total.amountMinor) invalid("lines do not add up to the total");
  return { currency, lines };
}

export const checkoutIdempotencyKey = (orderId: string): string => `checkout-session/${orderId}`;

/**
 * Opens the Stripe Checkout page for an order, or finds the one already open. The caller supplies
 * an order id and nothing else: every price comes from the stored order.
 *
 * - **Opening** stops 31 minutes before the page would close, because Stripe refuses a shorter one.
 * - **Finding** works until the page closes. The request is saved before it is sent and the session
 *   as soon as it is known. If the answer was lost, the saved request goes out again under the same
 *   key, and Stripe answers with the session it made the first time.
 */
export class CheckoutService {
  private readonly config: CheckoutConfig;
  private readonly orders: CheckoutOrders;
  private readonly stripe: Pick<StripeApi, "createCheckoutSession">;
  private readonly clock: Clock;

  constructor(deps: {
    config: CheckoutConfig;
    orders: CheckoutOrders;
    stripe: Pick<StripeApi, "createCheckoutSession">;
    clock?: Clock;
  }) {
    this.config = CheckoutConfigSchema.parse(deps.config);
    this.orders = deps.orders;
    this.stripe = deps.stripe;
    this.clock = deps.clock ?? systemClock;
  }

  /**
   * A `StripeApiError` of kind `unavailable` means we do not know whether a page is open. Call again
   * for the same order. Do not make a new one, or the buyer could pay twice. The same goes for a
   * `PortError`, which means that our own store failed, perhaps after Stripe had opened the page.
   */
  async start(orderId: string): Promise<CheckoutPage> {
    try {
      return await this.openOrFind(orderId);
    } catch (error) {
      if (error instanceof CheckoutError || error instanceof StripeApiError || error instanceof PortError) throw error;
      // All that is left is a port that answered with something other than its type says.
      throw new PortError("port_failed");
    }
  }

  private async openOrFind(orderId: string): Promise<CheckoutPage> {
    if (!OrderIdSchema.safeParse(orderId).success) throw new CheckoutError("order_not_found");
    const order = await acrossPort(() => this.orders.getCheckoutOrder(orderId));
    if (!order) throw new CheckoutError("order_not_found");
    if (!order.payable) throw new CheckoutError("order_not_payable");
    const priced = priceOrder(order);

    const { request, session: saved } = order.checkout ?? (await this.saveRequest(order, priced));
    if ((await this.secondsUntil(request.expiresAt)) <= 0) throw new CheckoutError("checkout_window_closed");

    const session = saved ?? (await this.send(request));
    if (
      session.total.amountMinor !== order.total.amountMinor ||
      session.total.currency !== order.total.currency ||
      session.expiresAt !== request.expiresAt ||
      session.livemode !== this.config.livemode
    ) {
      throw new CheckoutError("session_mismatch");
    }
    if (!saved && !(await acrossPort(() => this.orders.saveCheckoutSession(order.orderId, session)))) {
      throw new CheckoutError("session_mismatch", "tied to another order");
    }
    return { sessionId: session.id, url: session.url, expiresAt: new Date(session.expiresAt * 1000) };
  }

  private async secondsUntil(unixSeconds: number): Promise<number> {
    return unixSeconds - (await acrossPort(() => this.clock.now().getTime())) / 1000;
  }

  private async saveRequest(order: CheckoutOrder, priced: PricedOrder): Promise<CheckoutAttempt> {
    const expiresAt = Math.floor(order.createdAt.getTime() / 1000) + CHECKOUT_WINDOW_SECONDS;
    // Written so that an invalid date closes the window.
    if (!((await this.secondsUntil(expiresAt)) >= SHORTEST_SESSION_SECONDS)) {
      throw new CheckoutError("checkout_window_closed");
    }
    const { successUrl, cancelUrl } = this.config;
    const request = { orderId: order.orderId, ...priced, successUrl, cancelUrl, expiresAt };
    return acrossPort(() => this.orders.saveCheckoutRequest(request));
  }

  private async send(request: CreateCheckoutSessionParams): Promise<StripeCheckoutSession> {
    try {
      return await this.stripe.createCheckoutSession(request, checkoutIdempotencyKey(request.orderId));
    } catch (error) {
      // From `parseCheckoutSessionResponse`: Stripe answered, but not with a session we can use. A new
      // error, because the one we caught passed through the adapter.
      if (inspect(() => error instanceof CheckoutError && error.code === "session_mismatch", false)) {
        throw new CheckoutError("session_mismatch", UNUSABLE_SESSION);
      }
      const kind = stripeErrorKindOf(error);
      // Too late to open a page. Stripe would have repeated the first answer if there was one.
      if (kind === "rejected" && (await this.secondsUntil(request.expiresAt)) < SHORTEST_SESSION_SECONDS) {
        throw new CheckoutError("checkout_window_closed");
      }
      throw new StripeApiError(kind);
    }
  }
}

/** Without the `Authorization` header. The `StripeApi` adapter adds the key from its own secret store. */
export interface StripeHttpRequest {
  method: "GET" | "POST";
  url: string;
  headers: Record<string, string>;
  body: string | null;
}

/** The exact HTTP request for a session. It sends nothing. */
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
  if (!session.success) throw new CheckoutError("session_mismatch", UNUSABLE_SESSION);
  return session.data;
}

/** The exact HTTP request behind `StripeApi.getChargeId`. */
export function buildPaymentIntentRequest(paymentIntentId: string): StripeHttpRequest {
  return {
    method: "GET",
    url: `https://api.stripe.com/v1/payment_intents/${encodeURIComponent(paymentIntentId)}`,
    headers: { "Stripe-Version": STRIPE_API_VERSION },
    body: null,
  };
}

const PaymentIntentResponseSchema = z.object({ latest_charge: z.string().regex(/^[A-Za-z0-9_]{1,255}$/) });

/** Reads Stripe's reply to `buildPaymentIntentRequest`. No charge yet is worth another try later. */
export function parsePaymentIntentCharge(body: unknown): string {
  const paymentIntent = PaymentIntentResponseSchema.safeParse(body);
  if (!paymentIntent.success) throw new StripeApiError("unavailable");
  return paymentIntent.data.latest_charge;
}
