import { createHmac } from "node:crypto";
import {
  createStripeWebhookHandler,
  FakeStripeApi,
  InMemoryOrderCommands,
  InMemoryRestrictions,
  InMemoryWebhookInbox,
  ManualClock,
  STRIPE_API_VERSION,
  StripeInboxProcessor,
  StripeWebhookIntake,
  type CheckoutConfig,
  type InMemoryOrder,
  type OrderCommands,
  type ProcessorOptions,
  type StripeApi,
  type StripeWebhookConfig,
  type WebhookHandlerOptions,
  type WebhookInbox,
} from "../../src/stripe/index.js";

/** Built at run time from repeated letters: none of these is, or looks like, a real secret. */
export const SECRET = `whsec_${"a".repeat(32)}`;
export const OLD_SECRET = `whsec_${"b".repeat(32)}`;
export const OTHER_SECRET = `whsec_${"c".repeat(32)}`;

export const START = new Date("2027-01-20T12:00:00.000Z");
export const START_SECONDS = START.getTime() / 1000;

export const WEBHOOK_CONFIG: StripeWebhookConfig = { signingSecret: SECRET, livemode: false };

/** The site's real order-status and cart pages. */
export const CHECKOUT_CONFIG: CheckoutConfig = {
  successUrl: "https://raptcards.com/order-status/?session_id={CHECKOUT_SESSION_ID}",
  cancelUrl: "https://raptcards.com/cart/",
  shippingCountries: ["US"],
  livemode: false,
};

export const sign = (body: string | Uint8Array, secret: string, seconds: number | string): string =>
  createHmac("sha256", secret).update(`${seconds}.`).update(body).digest("hex");

export const signatureHeader = (body: string | Uint8Array, secret = SECRET, seconds: number = START_SECONDS): string =>
  `t=${seconds},v1=${sign(body, secret, seconds)}`;

export const ORDER_ID = "ord_100";
export const PAYMENT_ID = "pi_100";
/** What the fake Stripe answers for `PAYMENT_ID`. */
export const CHARGE_ID = "ch_100";
export const TOTAL = { amountMinor: 1899, currency: "USD" };

export function order(overrides: Partial<InMemoryOrder> = {}): InMemoryOrder {
  return {
    orderId: ORDER_ID,
    createdAt: START,
    lines: [
      { description: "Date Book card", unitAmount: { amountMinor: 1299, currency: "USD" }, quantity: 1 },
      { description: "Shipping", unitAmount: { amountMinor: 600, currency: "USD" }, quantity: 1 },
    ],
    total: TOTAL,
    ...overrides,
  };
}

let nextEvent = 0;
export interface StripeEventJson {
  id: string;
  type: string;
  created: number;
  livemode: boolean;
  api_version: string;
  data: { object: Record<string, unknown> };
}
export function stripeEvent(
  type: string,
  object: Record<string, unknown>,
  overrides: Partial<StripeEventJson> = {},
): StripeEventJson {
  nextEvent += 1;
  return {
    id: `evt_${nextEvent}`,
    type,
    created: START_SECONDS,
    livemode: false,
    api_version: STRIPE_API_VERSION,
    data: { object },
    ...overrides,
  };
}

/** Includes the personal data Stripe really sends, so tests can check it goes nowhere. */
export const BUYER_EMAIL = "buyer@example.com";
export const session = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: "cs_test_100",
  object: "checkout.session",
  mode: "payment",
  status: "complete",
  payment_status: "paid",
  payment_intent: PAYMENT_ID,
  amount_total: TOTAL.amountMinor,
  currency: "usd",
  metadata: { order_id: ORDER_ID },
  customer_details: { email: BUYER_EMAIL, name: "Test Buyer" },
  ...overrides,
});
export const charge = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: CHARGE_ID,
  object: "charge",
  amount: TOTAL.amountMinor,
  amount_refunded: TOTAL.amountMinor,
  refunded: true,
  payment_intent: PAYMENT_ID,
  currency: "usd",
  billing_details: { email: BUYER_EMAIL },
  ...overrides,
});
export const refund = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: "re_100",
  object: "refund",
  amount: TOTAL.amountMinor,
  charge: CHARGE_ID,
  payment_intent: PAYMENT_ID,
  currency: "usd",
  status: "succeeded",
  ...overrides,
});
export const dispute = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: "du_100",
  object: "dispute",
  amount: TOTAL.amountMinor,
  charge: CHARGE_ID,
  payment_intent: PAYMENT_ID,
  currency: "usd",
  status: "needs_response",
  reason: "fraudulent",
  ...overrides,
});

export const webhookRequest = (body: string, header: string | null = signatureHeader(body)): Request =>
  new Request("https://raptcards.com/api/stripe/webhook", {
    method: "POST",
    body,
    headers: header === null ? {} : { "stripe-signature": header },
  });

export interface HarnessOptions {
  config?: StripeWebhookConfig;
  processor?: ProcessorOptions;
  wrapInbox?: (inbox: WebhookInbox) => WebhookInbox;
  wrapOrders?: (orders: OrderCommands) => Pick<OrderCommands, "apply">;
  wrapStripe?: (stripe: StripeApi) => Pick<StripeApi, "getChargeId" | "getBuyer">;
  handler?: Pick<WebhookHandlerOptions, "onStored" | "onFailure">;
  /** False for an order that has not been through checkout. */
  checkedOut?: boolean;
}

/** What checkout does before a buyer can pay: without a saved session, no payment counts. */
export function openPage(orders: OrderCommands, orderId: string, sessionId: string): Promise<boolean> {
  return orders.saveCheckoutSession(orderId, {
    id: sessionId,
    url: `https://checkout.stripe.com/c/pay/${sessionId}`,
    total: TOTAL,
    expiresAt: START_SECONDS + 3600,
    livemode: false,
  });
}

/** The whole path from HTTP request to order commands, on in-memory ports. */
export function harness(options: HarnessOptions = {}) {
  const clock = new ManualClock(START);
  const restrictions = new InMemoryRestrictions();
  const inbox = new InMemoryWebhookInbox(clock, restrictions);
  const orders = new InMemoryOrderCommands(restrictions);
  const stripe = new FakeStripeApi(clock);
  orders.addOrder(order());
  // The in-memory port saves it before it returns.
  if (options.checkedOut !== false) void openPage(orders, ORDER_ID, "cs_test_100");
  const inboxPort = options.wrapInbox?.(inbox) ?? inbox;
  const intake = new StripeWebhookIntake({ config: options.config ?? WEBHOOK_CONFIG, inbox: inboxPort, clock });
  const handle = createStripeWebhookHandler({ intake, ...options.handler });
  const processor = new StripeInboxProcessor({
    inbox: inboxPort,
    orders: options.wrapOrders?.(orders) ?? orders,
    stripe: options.wrapStripe?.(stripe) ?? stripe,
    options: options.processor,
  });
  return {
    clock,
    restrictions,
    inbox,
    orders,
    stripe,
    handle,
    processor,
    /** Signs at the current time, as Stripe does for every delivery attempt. */
    async deliver(event: StripeEventJson): Promise<{ status: number; code: string }> {
      // Indented, as Stripe sends it, so a body that was parsed and serialised again does not verify.
      const body = JSON.stringify(event, null, 2);
      const seconds = Math.floor(clock.now().getTime() / 1000);
      const response = await handle(webhookRequest(body, signatureHeader(body, SECRET, seconds)));
      return { status: response.status, code: ((await response.json()) as { code: string }).code };
    },
    kinds: () => orders.applied.map((command) => command.kind),
    /** The "may play" and "may print" read. */
    playable: (orderId = ORDER_ID) => orders.mayPlayOrPrint(orderId),
  };
}

export type Harness = ReturnType<typeof harness>;

/** Passes every call through and runs `after` once it has taken effect, or once it has failed. */
export function observe<T extends object>(port: T, after: (method: string) => Promise<void>): T {
  return new Proxy(port, {
    get(target, name) {
      const value: unknown = Reflect.get(target, name);
      if (typeof value !== "function") return value;
      return async (...args: unknown[]) => {
        try {
          return (await value.apply(target, args)) as unknown;
        } finally {
          await after(String(name));
        }
      };
    },
  });
}
