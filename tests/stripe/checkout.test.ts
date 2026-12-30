import { describe, expect, it } from "vitest";
import {
  buildCheckoutSessionRequest,
  CHECKOUT_CURRENCIES,
  CHECKOUT_WINDOW_SECONDS,
  CheckoutError,
  CheckoutService,
  FakeStripeApi,
  InMemoryOrderCommands,
  ManualClock,
  parseCheckoutSessionResponse,
  STRIPE_API_VERSION,
  StripeApiError,
  type CheckoutConfig,
  type CreateCheckoutSessionParams,
  type InMemoryOrder,
} from "../../src/stripe/index.js";
import { order, ORDER_ID, PAYMENT_ID, START, START_SECONDS, TOTAL } from "./support.js";

const CONFIG: CheckoutConfig = {
  successUrl: "https://raptcards.com/thanks?session_id={CHECKOUT_SESSION_ID}",
  cancelUrl: "https://raptcards.com/cart",
  livemode: false,
};
const usd = (amountMinor: number) => ({ amountMinor, currency: "USD" });

function setup(overrides: Partial<InMemoryOrder> = {}, options: { config?: CheckoutConfig; stripeLive?: boolean } = {}) {
  const clock = new ManualClock(START);
  const orders = new InMemoryOrderCommands();
  orders.addOrder(order(overrides));
  const stripe = new FakeStripeApi(clock, options.stripeLive);
  const calls: { params: CreateCheckoutSessionParams; key: string }[] = [];
  const recording = {
    createCheckoutSession: (params: CreateCheckoutSessionParams, key: string) => {
      calls.push({ params, key });
      return stripe.createCheckoutSession(params, key);
    },
  };
  const checkout = new CheckoutService({ config: options.config ?? CONFIG, orders, stripe: recording, clock });
  return { clock, orders, stripe, calls, checkout };
}

async function codeOf(work: Promise<unknown>): Promise<string> {
  const error: unknown = await work.then(
    () => null,
    (reason: unknown) => reason,
  );
  if (error instanceof CheckoutError) return error.code;
  if (error instanceof StripeApiError) return error.kind;
  return error === null ? "ok" : String(error);
}

describe("starting checkout", () => {
  it("prices the session from the stored order", async () => {
    const { checkout, calls } = setup();
    const page = await checkout.start(ORDER_ID);
    expect(page.url).toMatch(/^https:\/\//);
    expect(page.expiresAt).toEqual(new Date(START.getTime() + 23 * 3_600_000));
    expect(calls).toEqual([
      {
        key: `checkout-session/${ORDER_ID}`,
        params: {
          orderId: ORDER_ID,
          currency: "USD",
          lines: [
            { description: "Date Book card", unitAmountMinor: 1299, quantity: 1 },
            { description: "Shipping", unitAmountMinor: 600, quantity: 1 },
          ],
          successUrl: CONFIG.successUrl,
          cancelUrl: CONFIG.cancelUrl,
          expiresAt: START_SECONDS + CHECKOUT_WINDOW_SECONDS,
        },
      },
    ]);
  });

  it("opens one page per order, however often and however late it is asked", async () => {
    const { checkout, stripe, clock } = setup();
    const first = await checkout.start(ORDER_ID);
    clock.advance(6 * 3_600_000);
    expect(await checkout.start(ORDER_ID)).toEqual(first);
    await Promise.all([checkout.start(ORDER_ID), checkout.start(ORDER_ID)]);
    expect(stripe.sessions).toHaveLength(1);
  });

  it("recovers the same page when Stripe's reply was lost", async () => {
    const { checkout, stripe } = setup();
    stripe.loseNextReply = true;
    expect(await codeOf(checkout.start(ORDER_ID))).toBe("unavailable");
    await checkout.start(ORDER_ID);
    expect(stripe.sessions).toHaveLength(1);
  });

  it("never opens a second page, even after Stripe has forgotten the key", async () => {
    for (let firstAtHour = 0; firstAtHour <= 23; firstAtHour++) {
      const { checkout, stripe, clock } = setup();
      clock.advance(firstAtHour * 3_600_000);
      await checkout.start(ORDER_ID).catch(() => undefined);
      for (let hour = 0; hour < 72; hour++) {
        clock.advance(3_600_000);
        await checkout.start(ORDER_ID).catch(() => undefined);
      }
      expect(stripe.sessions.length).toBeLessThanOrEqual(1);
      expect(await codeOf(checkout.start(ORDER_ID))).toBe("checkout_window_closed");
    }
  });

  it("stops 31 minutes before the page closes", async () => {
    const { checkout, clock } = setup();
    clock.advance((CHECKOUT_WINDOW_SECONDS - 31 * 60) * 1000);
    expect(await codeOf(checkout.start(ORDER_ID))).toBe("ok");
    clock.advance(1000);
    expect(await codeOf(checkout.start(ORDER_ID))).toBe("checkout_window_closed");
  });

  it("refuses to change the price of a page that is already open", async () => {
    const { checkout, orders } = setup();
    await checkout.start(ORDER_ID);
    orders.addOrder(order({ lines: [{ description: "Card", unitAmount: usd(100), quantity: 1 }], total: usd(100) }));
    expect(await codeOf(checkout.start(ORDER_ID))).toBe("idempotency_mismatch");
  });

  it("refuses an order that is missing or already paid", async () => {
    const { checkout, orders, calls } = setup();
    for (const id of ["ord_missing", "", "../ord_100", "ord 100"]) {
      expect(await codeOf(checkout.start(id))).toBe("order_not_found");
    }
    await orders.apply({
      kind: "mark_paid",
      commandId: "c1",
      eventId: "evt_1",
      occurredAt: START_SECONDS,
      orderId: ORDER_ID,
      checkoutSessionId: "cs_1",
      paymentIntentId: PAYMENT_ID,
      amount: TOTAL,
    });
    expect(await codeOf(checkout.start(ORDER_ID))).toBe("order_not_payable");
    expect(calls).toEqual([]);
  });
});

describe("pricing rules", () => {
  const line = (overrides: Partial<InMemoryOrder["lines"][number]> = {}) => ({
    description: "Card",
    unitAmount: usd(1000),
    quantity: 1,
    ...overrides,
  });

  it("sells in USD only", async () => {
    expect(CHECKOUT_CURRENCIES).toEqual(["USD"]);
    const eur = { amountMinor: 1000, currency: "EUR" };
    const { checkout } = setup({ lines: [line({ unitAmount: eur })], total: eur });
    expect(await codeOf(checkout.start(ORDER_ID))).toBe("invalid_order");
  });

  it.each<[string, Partial<InMemoryOrder>]>([
    [
      "two currencies",
      { lines: [line(), line({ unitAmount: { amountMinor: 1000, currency: "EUR" } })], total: usd(2000) },
    ],
    ["a fraction of a cent", { lines: [line({ unitAmount: usd(999.5), quantity: 2 })], total: usd(1999) }],
    ["a negative line", { lines: [line(), line({ unitAmount: usd(-100) })], total: usd(900) }],
    ["a total that does not add up", { lines: [line()], total: usd(999) }],
    ["a free order", { lines: [line({ unitAmount: usd(0) })], total: usd(0) }],
    ["no lines", { lines: [], total: usd(1000) }],
    ["too many lines", { lines: Array.from({ length: 101 }, () => line()), total: usd(101_000) }],
    ["half a card", { lines: [line({ quantity: 0.5 })], total: usd(500) }],
    ["a blank description", { lines: [line({ description: " " })], total: usd(1000) }],
  ])("refuses an order with %s", async (_, overrides) => {
    const { checkout, calls } = setup(overrides);
    expect(await codeOf(checkout.start(ORDER_ID))).toBe("invalid_order");
    expect(calls).toEqual([]);
  });

  it("does not send the buyer to a page that disagrees with the order", async () => {
    expect(await codeOf(setup({}, { stripeLive: true }).checkout.start(ORDER_ID))).toBe("session_mismatch");
    const { orders, clock } = setup();
    for (const total of [usd(1), { ...TOTAL, currency: "EUR" }]) {
      const stripe = {
        createCheckoutSession: async () => ({
          id: "cs_1",
          url: "https://checkout.stripe.com/c/pay/cs_1",
          total,
          expiresAt: START_SECONDS + 3600,
          livemode: false,
        }),
      };
      const checkout = new CheckoutService({ config: CONFIG, orders, stripe, clock });
      expect(await codeOf(checkout.start(ORDER_ID))).toBe("session_mismatch");
    }
  });
});

describe("return URLs", () => {
  it.each([
    "http://raptcards.com/thanks",
    "https://raptcards.com.evil.example/thanks",
    "https://evil.example/?next=https://raptcards.com",
    "https://www.raptcards.com/thanks",
    "https://user:pw@raptcards.com/thanks",
    "https://user@raptcards.com/thanks",
    "https://raptcards.com:8443/thanks",
    "https://raptcards.com/thanks#code",
    "https://raptcards.com@evil.example/",
    "javascript:alert(1)//raptcards.com",
    "/thanks",
    "",
  ])("refuses %s", (url) => {
    expect(() => setup({}, { config: { ...CONFIG, successUrl: url } })).toThrow(/raptcards\.com/);
    expect(() => setup({}, { config: { ...CONFIG, cancelUrl: url } })).toThrow(/raptcards\.com/);
  });
});

describe("the request to Stripe", () => {
  async function request() {
    const { checkout, calls } = setup();
    await checkout.start(ORDER_ID);
    const [call] = calls;
    if (!call) throw new Error("no call");
    return buildCheckoutSessionRequest(call.params, call.key);
  }

  it("pins the API version and carries the idempotency key, and no credential", async () => {
    const { method, url, headers } = await request();
    expect(STRIPE_API_VERSION).toBe("2025-03-31.basil");
    expect({ method, url, headers }).toEqual({
      method: "POST",
      url: "https://api.stripe.com/v1/checkout/sessions",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        "Idempotency-Key": `checkout-session/${ORDER_ID}`,
        "Stripe-Version": "2025-03-31.basil",
      },
    });
  });

  it("sends exactly these fields, and only the order id as metadata", async () => {
    expect(Object.fromEntries(new URLSearchParams((await request()).body))).toEqual({
      mode: "payment",
      success_url: CONFIG.successUrl,
      cancel_url: CONFIG.cancelUrl,
      expires_at: String(START_SECONDS + CHECKOUT_WINDOW_SECONDS),
      "adaptive_pricing[enabled]": "false",
      "metadata[order_id]": ORDER_ID,
      "payment_intent_data[metadata][order_id]": ORDER_ID,
      "line_items[0][quantity]": "1",
      "line_items[0][price_data][currency]": "usd",
      "line_items[0][price_data][unit_amount]": "1299",
      "line_items[0][price_data][product_data][name]": "Date Book card",
      "line_items[1][quantity]": "1",
      "line_items[1][price_data][currency]": "usd",
      "line_items[1][price_data][unit_amount]": "600",
      "line_items[1][price_data][product_data][name]": "Shipping",
    });
  });

  it("reads Stripe's reply and refuses one it cannot use", () => {
    const reply = {
      id: "cs_test_1",
      object: "checkout.session",
      url: "https://checkout.stripe.com/c/pay/cs_test_1",
      amount_total: 1899,
      currency: "usd",
      expires_at: START_SECONDS + 3600,
      livemode: false,
    };
    expect(parseCheckoutSessionResponse(reply)).toEqual({
      id: "cs_test_1",
      url: reply.url,
      total: TOTAL,
      expiresAt: START_SECONDS + 3600,
      livemode: false,
    });
    for (const bad of [null, {}, { ...reply, url: null }, { ...reply, url: "http://x.example" }, { ...reply, amount_total: 1.5 }]) {
      expect(() => parseCheckoutSessionResponse(bad)).toThrow(CheckoutError);
    }
  });
});
