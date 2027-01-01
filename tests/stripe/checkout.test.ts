import { describe, expect, it } from "vitest";
import {
  buildCheckoutSessionRequest,
  buildPaymentIntentRequest,
  CHECKOUT_CURRENCIES,
  CHECKOUT_WINDOW_SECONDS,
  CheckoutError,
  CheckoutService,
  FakeStripeApi,
  InMemoryOrderCommands,
  InMemoryRestrictions,
  ManualClock,
  parseCheckoutSessionResponse,
  parsePaymentIntentCharge,
  STRIPE_API_VERSION,
  StripeApiError,
  type CheckoutConfig,
  type CreateCheckoutSessionParams,
  type InMemoryOrder,
  type MarkPaidCommand,
  type StripeCheckoutSession,
  type WithdrawPlaybackCommand,
} from "../../src/stripe/index.js";
import {
  CHARGE_ID,
  CHECKOUT_CONFIG as CONFIG,
  order,
  ORDER_ID,
  PAYMENT_ID,
  START,
  START_SECONDS,
  TOTAL,
} from "./support.js";

const usd = (amountMinor: number) => ({ amountMinor, currency: "USD" });

function setup(overrides: Partial<InMemoryOrder> = {}, options: { config?: CheckoutConfig } = {}) {
  const clock = new ManualClock(START);
  const orders = new InMemoryOrderCommands(new InMemoryRestrictions());
  orders.addOrder(order(overrides));
  const stripe = new FakeStripeApi(clock);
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

const paramsFor = (orderId: string): CreateCheckoutSessionParams => ({
  orderId,
  currency: "USD",
  lines: [{ description: "Card", unitAmountMinor: TOTAL.amountMinor, quantity: 1 }],
  successUrl: CONFIG.successUrl,
  cancelUrl: CONFIG.cancelUrl,
  shippingCountries: CONFIG.shippingCountries,
  expiresAt: START_SECONDS + CHECKOUT_WINDOW_SECONDS,
});

const paidBy = (checkoutSessionId: string): MarkPaidCommand => ({
  kind: "mark_paid",
  commandId: "c1",
  eventId: "evt_1",
  occurredAt: START_SECONDS,
  orderId: ORDER_ID,
  checkoutSessionId,
  paymentIntentId: PAYMENT_ID,
  chargeId: CHARGE_ID,
  amount: TOTAL,
});
const withdrawn: WithdrawPlaybackCommand = {
  kind: "withdraw_playback",
  commandId: "c2",
  eventId: "evt_2",
  occurredAt: START_SECONDS,
  paymentIntentId: PAYMENT_ID,
  chargeId: CHARGE_ID,
  hold: "refund",
};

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
          shippingCountries: ["US"],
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

  it("gives every order its own page and its own key", async () => {
    const { checkout, orders, stripe, calls } = setup();
    orders.addOrder(order({ orderId: "ord_200" }));
    const pages = [await checkout.start(ORDER_ID), await checkout.start("ord_200")];
    expect(new Set(pages.map(({ sessionId }) => sessionId)).size).toBe(2);
    expect(calls.map(({ key }) => key)).toEqual(["checkout-session/ord_100", "checkout-session/ord_200"]);
    expect(stripe.sessions).toHaveLength(2);
  });

  it("asks Stripe once and then answers from the saved session", async () => {
    const { checkout, calls, orders } = setup();
    const page = await checkout.start(ORDER_ID);
    expect((await orders.getCheckoutOrder(ORDER_ID))?.checkout?.session?.id).toBe(page.sessionId);
    await checkout.start(ORDER_ID);
    expect(calls).toHaveLength(1);
  });

  const SECOND = 1_000;
  /** The last moment a page can be opened: 22 hours and 29 minutes after the order was made. */
  const CUTOFF_MS = (CHECKOUT_WINDOW_SECONDS - 31 * 60) * SECOND;
  const CLOSES_MS = CHECKOUT_WINDOW_SECONDS * SECOND;

  it.each([
    ["at once", 0, 0],
    ["a day's work later", 0, 20 * 3_600 * SECOND],
    ["one millisecond after a page opened at the cutoff", CUTOFF_MS, 1],
    ["ten minutes after the cutoff", CUTOFF_MS - SECOND, 10 * 60 * SECOND],
    ["in the page's last second", 0, CLOSES_MS - SECOND],
  ])("finds the same page after a lost reply: %s", async (_, openedAfter, wait) => {
    const { checkout, stripe, clock } = setup();
    clock.advance(openedAfter);
    stripe.loseNextReply = true;
    expect(await codeOf(checkout.start(ORDER_ID))).toBe("unavailable");
    clock.advance(wait);
    const page = await checkout.start(ORDER_ID);
    expect(stripe.sessions).toHaveLength(1);
    expect(page.sessionId).toBe(stripe.sessions[0]?.id);
    // And again, without Stripe.
    expect(await checkout.start(ORDER_ID)).toEqual(page);
  });

  it("finds an open page until it closes, and not after", async () => {
    const { checkout, clock } = setup();
    const page = await checkout.start(ORDER_ID);
    clock.advance(CLOSES_MS - 1);
    expect(await checkout.start(ORDER_ID)).toEqual(page);
    clock.advance(1);
    expect(await codeOf(checkout.start(ORDER_ID))).toBe("checkout_window_closed");
  });

  it("sends the same request again after a return URL was changed", async () => {
    const { checkout, stripe, orders, clock, calls } = setup();
    stripe.loseNextReply = true;
    expect(await codeOf(checkout.start(ORDER_ID))).toBe("unavailable");
    const config = { ...CONFIG, successUrl: "https://raptcards.com/new-order-status/" };
    const redeployed = new CheckoutService({ config, orders, stripe, clock });
    expect((await redeployed.start(ORDER_ID)).sessionId).toBe(stripe.sessions[0]?.id);
    expect((await orders.getCheckoutOrder(ORDER_ID))?.checkout?.request).toEqual(calls[0]?.params);
  });

  it("keeps the first request when two are saved at once", async () => {
    const { orders } = setup();
    const first = paramsFor(ORDER_ID);
    const second = { ...first, cancelUrl: "https://raptcards.com/other/" };
    const saved = await Promise.all([orders.saveCheckoutRequest(first), orders.saveCheckoutRequest(second)]);
    expect(saved).toEqual([
      { request: first, session: null },
      { request: first, session: null },
    ]);
  });

  it("reports an answer it cannot read as a mismatch, not as no answer", async () => {
    const { orders, clock } = setup();
    const stripe = { createCheckoutSession: async () => parseCheckoutSessionResponse({ id: "cs_1" }) };
    const checkout = new CheckoutService({ config: CONFIG, orders, stripe, clock });
    expect(await codeOf(checkout.start(ORDER_ID))).toBe("session_mismatch");
  });

  it("says the window is closed only once it knows that no page is open", async () => {
    const { orders, clock } = setup();
    let answer = new StripeApiError("unavailable");
    const stripe = { createCheckoutSession: () => Promise.reject(answer) };
    const checkout = new CheckoutService({ config: CONFIG, orders, stripe, clock });
    expect(await codeOf(checkout.start(ORDER_ID))).toBe("unavailable");
    clock.advance(CUTOFF_MS + SECOND);
    expect(await codeOf(checkout.start(ORDER_ID))).toBe("unavailable");
    // Stripe refuses so short a page, and has no earlier answer to repeat.
    answer = new StripeApiError("rejected");
    expect(await codeOf(checkout.start(ORDER_ID))).toBe("checkout_window_closed");
  });

  it("does not say that no page is open when Stripe knows the key", async () => {
    const { orders, clock, stripe, checkout } = setup();
    stripe.loseNextReply = true;
    expect(await codeOf(checkout.start(ORDER_ID))).toBe("unavailable");
    clock.advance(CLOSES_MS - 20 * 60 * SECOND);
    const mismatch = { createCheckoutSession: () => Promise.reject(new StripeApiError("idempotency_mismatch")) };
    const second = new CheckoutService({ config: CONFIG, orders, stripe: mismatch, clock });
    expect(await codeOf(second.start(ORDER_ID))).toBe("idempotency_mismatch");
  });

  it("passes on a refusal while a page could still be opened", async () => {
    const { orders, clock } = setup();
    const stripe = { createCheckoutSession: () => Promise.reject(new StripeApiError("rejected")) };
    const checkout = new CheckoutService({ config: CONFIG, orders, stripe, clock });
    clock.advance(CUTOFF_MS);
    expect(await codeOf(checkout.start(ORDER_ID))).toBe("rejected");
  });

  it("does not send the buyer to a page that belongs to another order", async () => {
    const { orders, clock, stripe } = setup();
    orders.addOrder(order({ orderId: "ord_200" }));
    const session = { ...(await stripe.createCheckoutSession(paramsFor(ORDER_ID), "k")) };
    const same = { createCheckoutSession: async () => session };
    const checkout = new CheckoutService({ config: CONFIG, orders, stripe: same, clock });
    expect(await codeOf(checkout.start(ORDER_ID))).toBe("ok");
    expect(await codeOf(checkout.start("ord_200"))).toBe("session_mismatch");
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

  it("opens no new page in the last 31 minutes, and does not ask Stripe for one", async () => {
    const inTime = setup();
    inTime.clock.advance(CUTOFF_MS);
    expect(await codeOf(inTime.checkout.start(ORDER_ID))).toBe("ok");
    const late = setup();
    late.clock.advance(CUTOFF_MS + 1);
    expect(await codeOf(late.checkout.start(ORDER_ID))).toBe("checkout_window_closed");
    expect(late.calls).toEqual([]);
  });

  it("refuses to change the price of a page that is already open", async () => {
    const { checkout, orders } = setup();
    await checkout.start(ORDER_ID);
    orders.addOrder(order({ lines: [{ description: "Card", unitAmount: usd(100), quantity: 1 }], total: usd(100) }));
    expect(await codeOf(checkout.start(ORDER_ID))).toBe("session_mismatch");
  });

  it("keeps the payment of an order that is added again with other facts", async () => {
    const { checkout, orders } = setup();
    const { sessionId } = await checkout.start(ORDER_ID);
    await orders.apply(paidBy(sessionId));
    const paid = orders.payment(ORDER_ID);
    expect(paid).toMatchObject({ paymentIntentId: PAYMENT_ID, chargeId: CHARGE_ID, paid: TOTAL });
    const changed = {
      lines: [{ description: "Card", unitAmount: usd(2030), quantity: 1 }],
      total: usd(2030),
      createdAt: new Date(START.getTime() + 60_000),
    };
    for (const playable of [true, false]) {
      if (!playable) await orders.apply(withdrawn);
      orders.addOrder(order(playable ? changed : {}));
      expect(await orders.getCheckoutOrder(ORDER_ID)).toMatchObject({ ...order(playable ? changed : {}), payable: false });
      expect(orders.payment(ORDER_ID)).toEqual(paid);
      expect(orders.orderStatus(ORDER_ID)).toBe("paid");
      expect(await orders.mayPlayOrPrint(ORDER_ID)).toBe(playable);
    }
  });

  it("refuses an order that is missing or already paid", async () => {
    const { checkout, orders, calls } = setup();
    const asked: string[] = [];
    const getCheckoutOrder = orders.getCheckoutOrder.bind(orders);
    orders.getCheckoutOrder = (id) => {
      asked.push(id);
      return getCheckoutOrder(id);
    };
    for (const id of ["ord_missing", "", "../ord_100", "ord 100"]) {
      expect(await codeOf(checkout.start(id))).toBe("order_not_found");
    }
    expect(asked).toEqual(["ord_missing"]);
    const { sessionId } = await checkout.start(ORDER_ID);
    calls.length = 0;
    await orders.apply(paidBy(sessionId));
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
    ["none of a card", { lines: [line(), line({ quantity: 0 })], total: usd(1000) }],
    ["101 of a card", { lines: [line({ quantity: 101 })], total: usd(101_000) }],
    ["a total of 49 cents", { lines: [line({ unitAmount: usd(49) })], total: usd(49) }],
    ["a total of nine digits", { lines: [line({ unitAmount: usd(100_000_000) })], total: usd(100_000_000) }],
    ["a blank description", { lines: [line({ description: " " })], total: usd(1000) }],
  ])("refuses an order with %s", async (_, overrides) => {
    const { checkout, calls } = setup(overrides);
    expect(await codeOf(checkout.start(ORDER_ID))).toBe("invalid_order");
    expect(calls).toEqual([]);
  });

  it.each<[string, Partial<InMemoryOrder>]>([
    ["100 of a card", { lines: [line({ quantity: 100 })], total: usd(100_000) }],
    ["a total of 50 cents", { lines: [line({ unitAmount: usd(50) })], total: usd(50) }],
    ["a total of eight digits", { lines: [line({ unitAmount: usd(99_999_999) })], total: usd(99_999_999) }],
  ])("accepts %s", async (_, overrides) => {
    expect(await codeOf(setup(overrides).checkout.start(ORDER_ID))).toBe("ok");
  });

  it("does not send the buyer to a page that disagrees with the order, or save it", async () => {
    const good: StripeCheckoutSession = {
      id: "cs_1",
      url: "https://checkout.stripe.com/c/pay/cs_1",
      total: TOTAL,
      expiresAt: START_SECONDS + CHECKOUT_WINDOW_SECONDS,
      livemode: false,
    };
    const start = async (session: StripeCheckoutSession) => {
      const { orders, clock } = setup();
      const stripe = { createCheckoutSession: async () => session };
      const code = await codeOf(new CheckoutService({ config: CONFIG, orders, stripe, clock }).start(ORDER_ID));
      return [code, (await orders.getCheckoutOrder(ORDER_ID))?.checkout?.session ?? null];
    };
    expect(await start(good)).toEqual(["ok", good]);
    for (const wrong of [
      { total: usd(1) },
      { total: { ...TOTAL, currency: "EUR" } },
      { livemode: true },
      { expiresAt: good.expiresAt + 2 * 86_400 },
      { expiresAt: good.expiresAt - 1 },
    ]) {
      expect(await start({ ...good, ...wrong })).toEqual(["session_mismatch", null]);
    }
  });
});

describe("return URLs", () => {
  it("sends the buyer to the order-status page, and back to the cart on cancel", async () => {
    const { checkout, calls } = setup();
    await checkout.start(ORDER_ID);
    const [call] = calls;
    const sent = new URLSearchParams(call && (buildCheckoutSessionRequest(call.params, call.key).body ?? ""));
    // Stripe fills in the placeholder, so it has to arrive as written.
    expect(sent.get("success_url")).toBe("https://raptcards.com/order-status/?session_id={CHECKOUT_SESSION_ID}");
    expect(sent.get("cancel_url")).toBe("https://raptcards.com/cart/");
  });

  it.each([
    "http://raptcards.com/order-status/",
    "https://raptcards.com.evil.example/order-status/",
    "https://evil.example/?next=https://raptcards.com",
    "https://www.raptcards.com/order-status/",
    "https://user:pw@raptcards.com/order-status/",
    "https://user@raptcards.com/order-status/",
    "https://raptcards.com:8443/order-status/",
    "https://raptcards.com/order-status/#code",
    "https://raptcards.com@evil.example/",
    "javascript:alert(1)//raptcards.com",
    "/order-status/",
    "",
  ])("refuses %s", (url) => {
    expect(() => setup({}, { config: { ...CONFIG, successUrl: url } })).toThrow(/raptcards\.com/);
    expect(() => setup({}, { config: { ...CONFIG, cancelUrl: url } })).toThrow(/raptcards\.com/);
  });
});

describe("the request to Stripe", () => {
  async function request(overrides: Partial<InMemoryOrder> = {}) {
    const { checkout, calls } = setup(overrides);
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
    expect(Object.fromEntries(new URLSearchParams((await request()).body ?? ""))).toEqual({
      mode: "payment",
      success_url: CONFIG.successUrl,
      cancel_url: CONFIG.cancelUrl,
      "shipping_address_collection[allowed_countries][0]": "US",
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

  it("sends the quantity of each line", async () => {
    const lines = [{ description: "Card", unitAmount: usd(500), quantity: 2 }];
    const sent = new URLSearchParams((await request({ lines, total: usd(1000) })).body ?? "");
    expect(sent.get("line_items[0][quantity]")).toBe("2");
    expect(sent.get("line_items[0][price_data][unit_amount]")).toBe("500");
  });

  it("looks up the charge of a payment", () => {
    expect(buildPaymentIntentRequest(PAYMENT_ID)).toEqual({
      method: "GET",
      url: "https://api.stripe.com/v1/payment_intents/pi_100",
      headers: { "Stripe-Version": "2025-03-31.basil" },
      body: null,
    });
    expect(buildPaymentIntentRequest("../charges").url).toBe("https://api.stripe.com/v1/payment_intents/..%2Fcharges");
    expect(parsePaymentIntentCharge({ id: PAYMENT_ID, latest_charge: CHARGE_ID })).toBe(CHARGE_ID);
    for (const body of [null, {}, { latest_charge: null }, { latest_charge: "" }]) {
      expect(() => parsePaymentIntentCharge(body)).toThrow(StripeApiError);
    }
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
    for (const wrong of [{ url: null }, { url: "http://x.example" }, { amount_total: 1.5 }, { expires_at: null }]) {
      expect(() => parseCheckoutSessionResponse({ ...reply, ...wrong })).toThrow(CheckoutError);
    }
    expect(() => parseCheckoutSessionResponse(null)).toThrow(CheckoutError);
  });

  it("refuses an address that would only work after a repair, and stores nothing", async () => {
    const reply = {
      id: "cs_test_1",
      url: "https://checkout.example/test",
      amount_total: TOTAL.amountMinor,
      currency: "usd",
      expires_at: START_SECONDS + CHECKOUT_WINDOW_SECONDS,
      livemode: false,
    };
    const start = async (url: string) => {
      const { orders, clock } = setup();
      const stripe = { createCheckoutSession: async () => parseCheckoutSessionResponse({ ...reply, url }) };
      const code = await codeOf(new CheckoutService({ config: CONFIG, orders, stripe, clock }).start(ORDER_ID));
      return [code, (await orders.getCheckoutOrder(ORDER_ID))?.checkout?.session?.url ?? null];
    };
    expect(await start(reply.url)).toEqual(["ok", reply.url]);
    for (const url of ["ht\ttps://checkout.example/test", " https://checkout.example/test", "\nhttps://checkout.example/test", "https://"]) {
      expect(await start(url), JSON.stringify(url)).toEqual(["session_mismatch", null]);
    }
  });
});
