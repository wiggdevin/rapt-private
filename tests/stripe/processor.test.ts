import { describe, expect, it, vi } from "vitest";
import {
  CheckoutService,
  disputeSupersedes,
  DrainIncompleteError,
  planEvent,
  refundSupersedes,
  restrictionOf,
  StripeApiError,
  StripeInboxProcessor,
  toInboxEvent,
  type ClaimedEvent,
  type CommandResult,
  type HandledEvent,
  type InboxLane,
  type OrderCommand,
  type OrderCommands,
  type StripeApi,
  type WebhookInbox,
} from "../../src/stripe/index.js";
import {
  charge,
  CHARGE_ID,
  CHECKOUT_CONFIG,
  dispute,
  harness,
  openPage,
  order,
  ORDER_ID,
  PAYMENT_ID,
  refund,
  session,
  START_SECONDS,
  stripeEvent,
  TOTAL,
  type Harness,
  type StripeEventJson,
} from "./support.js";

const completed = (overrides: Record<string, unknown> = {}) =>
  stripeEvent("checkout.session.completed", session(overrides));
const asyncSucceeded = () => stripeEvent("checkout.session.async_payment_succeeded", session());
const asyncFailed = () =>
  stripeEvent("checkout.session.async_payment_failed", session({ payment_status: "unpaid" }));
const opened = (overrides: Record<string, unknown> = {}) =>
  stripeEvent("charge.dispute.created", dispute(overrides));
const updated = (overrides: Record<string, unknown> = {}) =>
  stripeEvent("charge.dispute.updated", dispute(overrides));
const closed = (overrides: Record<string, unknown> = {}) =>
  stripeEvent("charge.dispute.closed", dispute(overrides));
const refunded = (overrides: Record<string, unknown> = {}) => stripeEvent("charge.refunded", charge(overrides));

const paidCount = (h: Harness) => h.kinds().filter((kind) => kind === "mark_paid").length;

/** Wraps a port so that `before` can delay or fail a call. */
function intercept(before: (command: OrderCommand) => Promise<void> | void) {
  return (orders: OrderCommands): Pick<OrderCommands, "apply"> => ({
    async apply(command) {
      await before(command);
      return orders.apply(command);
    },
  });
}

describe("payments", () => {
  it("turns a paid session into one mark-paid command", async () => {
    const h = harness();
    await h.deliver(completed());
    expect(await h.processor.drain()).toMatchObject({ processed: 1, needsReview: [], retried: 0 });
    expect(h.orders.applied).toEqual([
      expect.objectContaining({
        kind: "mark_paid",
        orderId: ORDER_ID,
        paymentIntentId: PAYMENT_ID,
        chargeId: CHARGE_ID,
        checkoutSessionId: "cs_test_100",
        amount: TOTAL,
      }),
    ]);
    expect(await h.playable()).toBe(true);
  });

  it("marks an order paid once across repeats, both paid events and separate event objects", async () => {
    const h = harness();
    const first = completed();
    for (const event of [first, first, asyncSucceeded(), completed(), first]) {
      await h.deliver(event);
      await h.processor.drain();
    }
    expect(h.orders.applied).toHaveLength(1);
    expect(h.inbox.all().map((row) => row.status)).toEqual(["processed", "processed", "processed"]);
  });

  it("gives both paid events the same command id", () => {
    const ids = [completed(), asyncSucceeded()].map(
      (event) => planEvent(toInboxEvent(event) as HandledEvent).settle?.commandId,
    );
    expect(ids).toEqual([`mark_paid/${ORDER_ID}/${PAYMENT_ID}`, `mark_paid/${ORDER_ID}/${PAYMENT_ID}`]);
  });

  it("waits for the async result of a delayed payment method", async () => {
    const h = harness();
    await h.deliver(completed({ payment_status: "unpaid" }));
    expect(await h.processor.drain()).toMatchObject({ processed: 1, needsReview: [] });
    expect(h.orders.orderStatus(ORDER_ID)).toBe("pending_payment");
    await h.deliver(asyncSucceeded());
    await h.processor.drain();
    expect(h.orders.orderStatus(ORDER_ID)).toBe("paid");
  });

  it("records a failed delayed payment, and never over a paid order", async () => {
    const failed = harness();
    await failed.deliver(asyncFailed());
    await failed.processor.drain();
    expect(failed.orders.orderStatus(ORDER_ID)).toBe("payment_failed");

    const paid = harness();
    await paid.deliver(completed());
    await paid.processor.drain();
    await paid.deliver(asyncFailed());
    expect((await paid.processor.drain()).needsReview).toMatchObject([{ reason: "already_paid" }]);
    expect(paid.orders.orderStatus(ORDER_ID)).toBe("paid");
  });

  it("takes a delayed payment that goes through after it was reported as failed", async () => {
    const h = harness();
    await h.deliver(asyncFailed());
    await h.processor.drain();
    expect(h.orders.orderStatus(ORDER_ID)).toBe("payment_failed");
    await h.deliver(asyncSucceeded());
    expect(await h.processor.drain()).toMatchObject({ processed: 1, needsReview: [] });
    expect(h.orders.orderStatus(ORDER_ID)).toBe("paid");
    expect(await h.playable()).toBe(true);
  });

  it.each([
    ["amount_mismatch", { amount_total: TOTAL.amountMinor - 1 }],
    ["amount_mismatch", { amount_total: TOTAL.amountMinor + 1 }],
    ["currency_mismatch", { currency: "eur" }],
    ["unknown_order", { metadata: { order_id: "ord_missing" } }],
    ["paid_without_order_id", { metadata: {} }],
    ["paid_without_payment_intent", { payment_intent: null }],
    ["no_payment_required", { payment_status: "no_payment_required", amount_total: 0, payment_intent: null }],
    ["unexpected_event_state", { payment_status: "partially_paid" }],
    ["unexpected_event_state", { mode: "new_mode" }],
    ["unexpected_event_state", { status: "expired" }],
    ["unexpected_event_state", { status: "open" }],
    ["unexpected_event_state", { status: null }],
    ["unexpected_event_state", { status: "new_status" }],
    ["unexpected_event_state", { status: "open", payment_status: "unpaid" }],
  ])("sends %s to a person instead of marking the order paid", async (reason, overrides) => {
    const h = harness();
    const event = completed(overrides);
    await h.deliver(event);
    expect((await h.processor.drain()).needsReview).toEqual([{ eventId: event.id, reason, hold: null }]);
    expect(h.inbox.get(event.id)).toMatchObject({ status: "needs_review", note: reason });
    expect(h.orders.applied).toEqual([]);
    // Settled: it is not picked up again.
    h.clock.advance(86_400_000);
    expect(await h.processor.drain()).toMatchObject({ processed: 0, needsReview: [], retried: 0 });
  });

  it("reports a second payment for a paid order", async () => {
    const h = harness();
    await h.deliver(completed());
    await h.deliver(completed({ id: "cs_test_200", payment_intent: "pi_200" }));
    expect((await h.processor.drain()).needsReview).toMatchObject([{ reason: "paid_by_another_payment" }]);
    expect(paidCount(h)).toBe(1);
  });

  it("sends an async event to a person when its status says the opposite", async () => {
    for (const [type, status] of [
      ["checkout.session.async_payment_succeeded", "unpaid"],
      ["checkout.session.async_payment_failed", "paid"],
    ] as const) {
      const h = harness();
      await h.deliver(stripeEvent(type, session({ payment_status: status })));
      expect((await h.processor.drain()).needsReview).toMatchObject([{ reason: "unexpected_event_state" }]);
      expect(h.orders.applied).toEqual([]);
    }
  });

  it.each(["expired", "open", null])("takes no payment on the page we opened while it is %s", async (status) => {
    const h = harness({ checkedOut: false });
    const { sessionId } = await new CheckoutService({
      config: CHECKOUT_CONFIG,
      orders: h.orders,
      stripe: h.stripe,
      clock: h.clock,
    }).start(ORDER_ID);
    const event = stripeEvent("checkout.session.async_payment_succeeded", session({ id: sessionId, status }));
    await h.deliver(event);
    expect((await h.processor.drain()).needsReview).toMatchObject([{ reason: "unexpected_event_state" }]);
    expect(h.orders.applied).toEqual([]);
    expect(await h.playable()).toBe(false);
  });

  it("plans a payment only for the two types that report one", () => {
    const event = toInboxEvent(completed()) as HandledEvent;
    for (const type of ["checkout.session.expired", "charge.refunded", "", "constructor"]) {
      expect(planEvent({ ...event, type })).toEqual({ withdraw: null, settle: null, review: "unexpected_event_state" });
    }
  });

  it("asks Stripe about the payment in the event, so a hold by charge alone finds any order", async () => {
    const h = harness();
    h.orders.addOrder(order({ orderId: "ord_200" }));
    await openPage(h.orders, "ord_200", "cs_test_200");
    h.stripe.setCharge("pi_200", "ch_of_another_name");
    await h.deliver(completed({ id: "cs_test_200", payment_intent: "pi_200", metadata: { order_id: "ord_200" } }));
    await h.processor.drain();
    expect(await h.playable("ord_200")).toBe(true);
    await h.deliver(stripeEvent("refund.created", refund({ payment_intent: null, charge: "ch_of_another_name" })));
    expect(await h.playable("ord_200")).toBe(false);
    await h.processor.drain();
    expect(await h.playable("ord_200")).toBe(false);
  });

  it("does not mark an order paid until Stripe has named the charge", async () => {
    let down = true;
    const h = harness({
      wrapStripe: (stripe) => ({
        getBuyer: (id) => stripe.getBuyer(id),
        getChargeId: async (id) => (down ? Promise.reject(new StripeApiError("unavailable")) : stripe.getChargeId(id)),
      }),
    });
    const event = completed();
    await h.deliver(event);
    expect(await h.processor.drain()).toMatchObject({ processed: 0, retried: 1 });
    expect(h.inbox.get(event.id)).toMatchObject({ status: "waiting", note: "stripe_unavailable" });
    expect(await h.playable()).toBe(false);
    down = false;
    h.clock.advance(5_000);
    expect(await h.processor.drain()).toMatchObject({ processed: 1 });
    expect(await h.playable()).toBe(true);
  });

  it("marks an order paid without its buyer once the event is stuck", async () => {
    const h = harness({
      processor: { stuckAfterAttempts: 3 },
      wrapStripe: (stripe) => ({
        getBuyer: () => Promise.reject(new StripeApiError("rejected")), getChargeId: (id) => stripe.getChargeId(id),
      }),
    });
    const event = completed();
    await h.deliver(event);
    for (let attempt = 1; attempt < 3; attempt++) {
      expect(await h.processor.drain()).toMatchObject({ processed: 0, retried: 1, stuck: [] });
      expect(await h.playable()).toBe(false);
      h.clock.advance(60 * 60_000);
    }
    // These orders have a customer, so nobody has to look. tests/server/storefront.test.ts has one without.
    expect(await h.processor.drain()).toMatchObject({ processed: 1, retried: 0, stuck: [] });
    expect(await h.playable()).toBe(true);
  });

  it("never marks an order paid without its charge, however often the event was tried", async () => {
    const h = harness({
      processor: { stuckAfterAttempts: 1 },
      wrapStripe: (stripe) => ({ getBuyer: (id) => stripe.getBuyer(id), getChargeId: () => Promise.reject(new StripeApiError("rejected")) }),
    });
    await h.deliver(completed());
    expect(await h.processor.drain()).toMatchObject({ retried: 1, stuck: [{ attempt: 1, failure: "stripe_rejected" }] });
    expect(await h.playable()).toBe(false);
  });

  it.each([null, undefined, "", { id: CHARGE_ID }])("does not take %j for the name of a charge", async (answer) => {
    const h = harness({ wrapStripe: (stripe) => ({ getBuyer: (id) => stripe.getBuyer(id), getChargeId: async () => answer as string }) });
    const event = completed();
    await h.deliver(event);
    expect(await h.processor.drain()).toMatchObject({ processed: 0, retried: 1 });
    expect(h.inbox.get(event.id)?.note).toBe("port_failed");
    expect(h.orders.applied).toEqual([]);
  });

  it("does not count a command as done when the answer does not say so", async () => {
    for (const answer of [{}, { outcome: "ok" }, null]) {
      const h = harness({ wrapOrders: () => ({ apply: async () => answer as CommandResult }) });
      const events = [completed(), refunded()];
      for (const event of events) await h.deliver(event);
      expect(await h.processor.drain()).toMatchObject({ processed: 0, leaseLost: 0, retried: 2 });
      expect(events.map(({ id }) => h.inbox.get(id)?.note)).toEqual(["port_failed", "port_failed"]);
    }
  });

  it("does not reopen an order that was closed while its payment page was open", async () => {
    const h = harness();
    h.orders.closeOrder(ORDER_ID);
    await h.deliver(completed());
    expect((await h.processor.drain()).needsReview).toMatchObject([{ reason: "order_closed" }]);
    expect(h.orders.orderStatus(ORDER_ID)).toBe("closed");
    expect(h.orders.applied).toEqual([]);
  });

  it("does not reopen a closed order over a late failure of its own payment", async () => {
    const h = harness();
    h.orders.closeOrder(ORDER_ID);
    await h.deliver(asyncFailed());
    expect(await h.processor.drain()).toMatchObject({ processed: 1, needsReview: [] });
    expect(h.orders.orderStatus(ORDER_ID)).toBe("closed");
    await h.deliver(asyncSucceeded());
    expect((await h.processor.drain()).needsReview).toMatchObject([{ reason: "order_closed" }]);
    expect(await h.playable()).toBe(false);
  });

  it("drops a failed payment for an order that was closed before it had a session", async () => {
    const answers: CommandResult[] = [];
    const h = harness({
      checkedOut: false,
      wrapOrders: (orders) => ({
        async apply(command) {
          const answer = await orders.apply(command);
          answers.push(answer);
          return answer;
        },
      }),
    });
    h.orders.addOrder(order({ orderId: "ord_200" }));
    h.orders.closeOrder(ORDER_ID);
    await h.deliver(asyncFailed());
    expect(await h.processor.drain()).toMatchObject({ processed: 1, needsReview: [] });
    expect(answers).toEqual([{ outcome: "duplicate" }]);
    expect(h.orders.orderStatus(ORDER_ID)).toBe("closed");
    // The closed order did not take the session, so another one still can.
    expect(await openPage(h.orders, "ord_200", "cs_test_100")).toBe(true);
  });

  it("asks a person about a failed payment that names the session of another order, even if it is closed", async () => {
    const h = harness({ checkedOut: false });
    h.orders.addOrder(order({ orderId: "ord_200" }));
    await openPage(h.orders, "ord_200", "cs_test_100");
    h.orders.closeOrder(ORDER_ID);
    await h.deliver(asyncFailed());
    expect((await h.processor.drain()).needsReview).toMatchObject([{ reason: "session_bound_to_another_order" }]);
    expect(h.orders.orderStatus("ord_200")).toBe("pending_payment");
  });

  it("treats a late repeat of a payment as a repeat after the order was closed", async () => {
    const h = harness();
    await h.deliver(completed());
    await h.processor.drain();
    h.orders.closeOrder(ORDER_ID);
    await h.deliver(asyncSucceeded());
    expect(await h.processor.drain()).toMatchObject({ processed: 1, needsReview: [] });
  });

  it("does nothing for a subscription or set-up session", async () => {
    const h = harness();
    await h.deliver(completed({ mode: "subscription" }));
    expect(await h.processor.drain()).toMatchObject({ processed: 1, needsReview: [] });
    expect(h.orders.applied).toEqual([]);
  });
});

describe("one payment, one order", () => {
  /** Two orders at the same price, so the amount check cannot tell them apart. */
  function twoOrders(secondCheckedOut = true) {
    const h = harness();
    h.orders.addOrder(order({ orderId: "ord_200" }));
    if (secondCheckedOut) void openPage(h.orders, "ord_200", "cs_test_200");
    return h;
  }
  const forOrder = (orderId: string, overrides: Record<string, unknown> = {}) =>
    completed({ metadata: { order_id: orderId }, ...overrides });

  it.each([
    ["the same session and payment", {}, "session_bound_to_another_order"],
    ["the same payment in another session", { id: "cs_test_200" }, "payment_bound_to_another_order"],
    ["the same session with another payment", { payment_intent: "pi_200" }, "session_bound_to_another_order"],
  ])("pays one order when a second names %s", async (_, overrides, reason) => {
    for (const together of [true, false]) {
      const h = twoOrders("id" in overrides);
      await h.deliver(forOrder(ORDER_ID));
      if (!together) await h.processor.drain();
      const second = forOrder("ord_200", overrides);
      await h.deliver(second);
      expect((await h.processor.drain()).needsReview).toEqual([{ eventId: second.id, reason, hold: null }]);
      expect(paidCount(h)).toBe(1);
      expect(await h.playable(ORDER_ID)).toBe(true);
      expect(await h.playable("ord_200")).toBe(false);
      expect(h.orders.orderStatus("ord_200")).toBe("pending_payment");
    }
  });

  it("does not let one charge pay two orders", async () => {
    const h = twoOrders();
    h.stripe.setCharge("pi_200", CHARGE_ID);
    await h.deliver(forOrder(ORDER_ID));
    await h.deliver(forOrder("ord_200", { id: "cs_test_200", payment_intent: "pi_200" }));
    expect((await h.processor.drain()).needsReview).toMatchObject([{ reason: "payment_bound_to_another_order" }]);
    expect(await h.playable("ord_200")).toBe(false);
  });

  it("does not let one payment intent pay two orders, even if Stripe names another charge", async () => {
    const h = twoOrders();
    await h.deliver(forOrder(ORDER_ID));
    await h.processor.drain();
    h.stripe.setCharge(PAYMENT_ID, "ch_200");
    await h.deliver(forOrder("ord_200", { id: "cs_test_200" }));
    expect((await h.processor.drain()).needsReview).toMatchObject([{ reason: "payment_bound_to_another_order" }]);
    expect(await h.playable("ord_200")).toBe(false);
  });

  it("keeps a session whose payment failed to its order", async () => {
    const h = twoOrders(false);
    await h.deliver(asyncFailed());
    await h.processor.drain();
    await h.deliver(forOrder("ord_200"));
    expect((await h.processor.drain()).needsReview).toMatchObject([{ reason: "session_bound_to_another_order" }]);
    expect(await h.playable("ord_200")).toBe(false);
  });

  it("does not let another order's session pay an order whose payment failed", async () => {
    const h = twoOrders();
    await h.deliver(asyncFailed());
    await h.processor.drain();
    const wrong = forOrder(ORDER_ID, { id: "cs_test_200", payment_intent: "pi_200" });
    await h.deliver(wrong);
    expect((await h.processor.drain()).needsReview).toEqual([
      { eventId: wrong.id, reason: "order_bound_to_another_session", hold: null },
    ]);
    expect(h.orders.orderStatus(ORDER_ID)).toBe("payment_failed");
    // The other order can still be paid on it.
    await h.deliver(forOrder("ord_200", { id: "cs_test_200", payment_intent: "pi_200" }));
    expect(await h.processor.drain()).toMatchObject({ processed: 1, needsReview: [] });
    expect([await h.playable(ORDER_ID), await h.playable("ord_200")]).toEqual([false, true]);
  });

  it("keeps to the session that checkout opened, in both directions", async () => {
    const h = twoOrders(false);
    await h.deliver(forOrder("ord_200"));
    expect((await h.processor.drain()).needsReview).toMatchObject([{ reason: "session_bound_to_another_order" }]);
    await h.deliver(forOrder(ORDER_ID, { id: "cs_test_300" }));
    expect((await h.processor.drain()).needsReview).toMatchObject([{ reason: "order_bound_to_another_session" }]);
    expect(h.orders.applied).toEqual([]);
    await h.deliver(forOrder(ORDER_ID));
    await h.processor.drain();
    expect(await h.playable(ORDER_ID)).toBe(true);
  });

  it("does not tie a session to a second order, or an order to a second session", async () => {
    const { orders } = harness({ checkedOut: false });
    orders.addOrder(order({ orderId: "ord_200" }));
    expect(await openPage(orders, ORDER_ID, "cs_a")).toBe(true);
    expect(await openPage(orders, ORDER_ID, "cs_a")).toBe(true);
    expect(await openPage(orders, "ord_200", "cs_a")).toBe(false);
    expect(await openPage(orders, ORDER_ID, "cs_b")).toBe(false);
    expect(await openPage(orders, "ord_200", "cs_b")).toBe(true);
  });

  it("does not fail an order over a session that is not its own", async () => {
    for (const id of ["cs_test_200", "cs_of_nobody"]) {
      const h = twoOrders();
      const failure = () =>
        stripeEvent("checkout.session.async_payment_failed", session({ id, payment_status: "unpaid" }));
      await h.deliver(failure());
      expect((await h.processor.drain()).needsReview).toMatchObject([{ reason: "order_bound_to_another_session" }]);
      expect(h.orders.orderStatus(ORDER_ID)).toBe("pending_payment");
      // A closed order has nothing left to fail, but the session is still not its own.
      h.orders.closeOrder(ORDER_ID);
      await h.deliver(failure());
      expect((await h.processor.drain()).needsReview).toMatchObject([{ reason: "order_bound_to_another_session" }]);
      expect(h.orders.orderStatus(ORDER_ID)).toBe("closed");
    }
  });

  it("does not fail an order over another order's session", async () => {
    const h = twoOrders(false);
    await h.deliver(
      stripeEvent(
        "checkout.session.async_payment_failed",
        session({ payment_status: "unpaid", metadata: { order_id: "ord_200" } }),
      ),
    );
    expect((await h.processor.drain()).needsReview).toMatchObject([{ reason: "session_bound_to_another_order" }]);
    expect(h.orders.orderStatus("ord_200")).toBe("pending_payment");
  });
});

describe("a session whose order we are not sure of", () => {
  /** Stripe opened a page for the first order, and we never got the answer. */
  async function lostAnswer() {
    const h = harness({ checkedOut: false });
    h.orders.addOrder(order({ orderId: "ord_200" }));
    const checkout = new CheckoutService({ config: CHECKOUT_CONFIG, ...h });
    h.stripe.loseNextReply = true;
    await expect(checkout.start(ORDER_ID)).rejects.toMatchObject({ kind: "unavailable" });
    const sessionId = h.stripe.sessions[0]?.id ?? "";
    expect(sessionId).toMatch(/^cs_/);
    return { h, checkout, sessionId };
  }

  it("does not pay the order that its metadata names", async () => {
    const { h, checkout, sessionId } = await lostAnswer();
    const wrong = completed({ id: sessionId, metadata: { order_id: "ord_200" } });
    await h.deliver(wrong);
    expect((await h.processor.drain()).needsReview).toEqual([
      { eventId: wrong.id, reason: "unknown_session", hold: null },
    ]);
    expect(h.orders.applied).toEqual([]);

    // The first order finds its session again, and that one still counts.
    expect(await checkout.start(ORDER_ID)).toMatchObject({ sessionId });
    await h.deliver(completed({ id: sessionId }));
    expect(await h.processor.drain()).toMatchObject({ processed: 1, needsReview: [] });
    expect([await h.playable(ORDER_ID), await h.playable("ord_200")]).toEqual([true, false]);
  });

  it("neither pays nor fails its own order before the session is saved", async () => {
    for (const type of ["checkout.session.completed", "checkout.session.async_payment_failed"]) {
      const { h, sessionId } = await lostAnswer();
      const status = type.endsWith("failed") ? "unpaid" : "paid";
      await h.deliver(stripeEvent(type, session({ id: sessionId, payment_status: status })));
      expect((await h.processor.drain()).needsReview).toMatchObject([{ reason: "unknown_session" }]);
      expect(h.orders.orderStatus(ORDER_ID)).toBe("pending_payment");
    }
  });
});

describe("a payment that comes back with other facts", () => {
  /** The same order and payment intent as the first event each time, so the same command id. */
  const variants: [string, Record<string, unknown>, string | null, string][] = [
    ["session", { id: "cs_test_200" }, null, "order_bound_to_another_session"],
    ["amount", { amount_total: 1 }, null, "amount_mismatch"],
    ["currency", { currency: "eur" }, null, "currency_mismatch"],
    ["charge", {}, "ch_200", "payment_has_another_charge"],
  ];

  it.each(variants)("goes to a person when it has another %s", async (_, overrides, otherCharge, reason) => {
    for (const together of [true, false]) {
      let lookups = 0;
      const h = harness({
        wrapStripe: (stripe) => ({
          getBuyer: (id) => stripe.getBuyer(id),
          getChargeId: async (id) => {
            const usual = await stripe.getChargeId(id);
            lookups += 1;
            return lookups > 1 && otherCharge !== null ? otherCharge : usual;
          },
        }),
      });
      await h.deliver(completed());
      if (!together) await h.processor.drain();
      const again = completed(overrides);
      await h.deliver(again);
      expect((await h.processor.drain()).needsReview).toEqual([{ eventId: again.id, reason, hold: null }]);
      expect(paidCount(h)).toBe(1);
      expect(h.orders.payment(ORDER_ID)).toMatchObject({ paid: TOTAL, chargeId: CHARGE_ID });
      expect(await h.playable()).toBe(true);
      // The real one is still recognised.
      await h.deliver(asyncSucceeded());
      if (otherCharge === null) expect(await h.processor.drain()).toMatchObject({ processed: 1, needsReview: [] });
    }
  });

  it.each(variants)("is turned away with another %s when both run at once", async (_, overrides, charge, reason) => {
    const h = harness();
    const command = (event: StripeEventJson, chargeId: string) =>
      ({ ...planEvent(toInboxEvent(event) as HandledEvent).settle, chargeId }) as OrderCommand;
    const results = await Promise.all([
      h.orders.apply(command(completed(), CHARGE_ID)),
      h.orders.apply(command(completed(overrides), charge ?? CHARGE_ID)),
    ]);
    expect(results).toEqual([{ outcome: "applied" }, { outcome: "rejected", reason }]);
  });

  it("is told apart after the order was closed too", async () => {
    const h = harness();
    await h.deliver(completed());
    await h.processor.drain();
    h.orders.closeOrder(ORDER_ID);
    await h.deliver(completed({ id: "cs_test_200" }));
    expect((await h.processor.drain()).needsReview).toMatchObject([{ reason: "order_bound_to_another_session" }]);
  });
});

describe("refunds and disputes", () => {
  it.each([
    ["full refund", "refund", refunded(), "record_refund_total"],
    ["partial refund", "refund", refunded({ amount_refunded: 100, refunded: false }), "record_refund_total"],
    ["pending refund", "refund", stripeEvent("refund.updated", refund({ status: "pending" })), "record_refund"],
    ["finished refund", "refund", stripeEvent("refund.updated", refund()), "record_refund"],
    ["refund just created", "refund", stripeEvent("refund.created", refund({ status: "pending" })), "record_refund"],
    ["refund without a status", "refund", stripeEvent("refund.created", refund({ status: null })), "record_refund"],
    ["refund in an unknown state", "refund", stripeEvent("refund.updated", refund({ status: "new" })), "record_refund"],
    ["dispute", "dispute", stripeEvent("charge.dispute.created", dispute()), "record_dispute"],
    ["dispute lost at once", "dispute", opened({ status: "lost" }), "record_dispute"],
    ["prevented dispute", "dispute", closed({ status: "prevented" }), "record_dispute"],
    ["dispute with new evidence", "dispute", updated({ status: "under_review" }), "record_dispute"],
    ["dispute that was lost since", "dispute", updated({ status: "lost" }), "record_dispute"],
    ["lost dispute", "dispute", stripeEvent("charge.dispute.closed", dispute({ status: "lost" })), "record_dispute"],
  ])("withdraws playback before it records a %s", async (_, hold, event, record) => {
    const h = harness();
    await h.deliver(completed());
    await h.processor.drain();
    await h.deliver(event);
    expect(await h.processor.drain()).toMatchObject({ processed: 1, needsReview: [] });
    expect(h.kinds()).toEqual(["mark_paid", "withdraw_playback", record]);
    expect(h.orders.applied[1]).toMatchObject({ hold, paymentIntentId: PAYMENT_ID, chargeId: CHARGE_ID });
    expect(await h.playable()).toBe(false);
  });

  it("tells a partial refund from a full one", async () => {
    const h = harness();
    await h.deliver(completed());
    await h.deliver(refunded({ amount_refunded: 100, refunded: false }));
    await h.processor.drain();
    const usd = (amountMinor: number) => ({ amountMinor, currency: "USD" });
    expect(h.orders.payment(ORDER_ID)).toMatchObject({ refundedTotal: usd(100), fullyRefunded: false });
    await h.deliver(refunded());
    await h.processor.drain();
    expect(h.orders.payment(ORDER_ID)).toMatchObject({ refundedTotal: usd(1899), fullyRefunded: true });
  });

  it("records nothing until the withdrawal has succeeded", async () => {
    let down = true;
    const h = harness({
      wrapOrders: intercept((command) => {
        if (down && command.kind === "withdraw_playback") throw new Error("ledger down");
      }),
    });
    await h.deliver(refunded());
    expect(await h.processor.drain()).toMatchObject({ processed: 0, retried: 1 });
    expect(h.orders.applied).toEqual([]);
    down = false;
    h.clock.advance(5_000);
    await h.processor.drain();
    expect(h.kinds()).toEqual(["withdraw_playback", "record_refund_total"]);
  });

  it("keeps a refunded order off when the payment event arrives last", async () => {
    const h = harness();
    await h.deliver(refunded());
    await h.processor.drain();
    expect(h.kinds()).toEqual(["withdraw_playback", "record_refund_total"]);
    await h.deliver(completed());
    await h.processor.drain();
    expect(h.orders.orderStatus(ORDER_ID)).toBe("paid");
    expect(await h.playable()).toBe(false);
  });

  it("runs refunds at once while a payment command hangs", async () => {
    let release = (): void => undefined;
    const hung = new Promise<void>((resolve) => (release = resolve));
    const h = harness({ wrapOrders: intercept((command) => (command.kind === "mark_paid" ? hung : undefined)) });
    await h.deliver(completed());
    await h.deliver(refunded());
    const hungDrain = h.processor.drain();
    // The same drain gets the refund through while its payment is still hanging.
    await vi.waitFor(() => expect(h.kinds()).toEqual(["withdraw_playback", "record_refund_total"]));
    // So does a second drain, for a dispute that arrives in the meantime.
    await h.deliver(stripeEvent("charge.dispute.created", dispute({ payment_intent: "pi_200" })));
    expect(await h.processor.drain()).toMatchObject({ processed: 1 });
    expect(paidCount(h)).toBe(0);
    release();
    await hungDrain;
    expect(paidCount(h)).toBe(1);
    expect(await h.playable()).toBe(false);
  });

  it("runs a refund in the same drain as a full batch of hanging payments", async () => {
    const h = harness({
      processor: { batchSize: 1, callTimeoutMs: 50, leaseMs: 1_000 },
      wrapOrders: intercept((command) => (command.kind === "mark_paid" ? new Promise(() => undefined) : undefined)),
    });
    for (let i = 0; i < 3; i++) await h.deliver(completed());
    await h.deliver(refunded());
    expect(await h.processor.drain()).toMatchObject({ processed: 1, retried: 3 });
    expect(h.kinds()).toEqual(["withdraw_playback", "record_refund_total"]);
  });

  it.each([
    ["dispute_closed_in_our_favour", "dispute", "charge.dispute.closed", dispute({ status: "won" })],
    ["dispute_closed_in_our_favour", "inquiry", "charge.dispute.closed", dispute({ status: "warning_closed" })],
    ["inquiry_opened", "inquiry", "charge.dispute.created", dispute({ status: "warning_needs_response" })],
    ["inquiry_opened", "inquiry", "charge.dispute.updated", dispute({ status: "warning_under_review" })],
    ["dispute_closed_in_our_favour", "dispute", "charge.dispute.updated", dispute({ status: "won" })],
    ["refund_did_not_complete", "refund", "refund.failed", refund({ status: "failed" })],
    ["refund_did_not_complete", "refund", "refund.failed", refund({ status: null })],
    ["refund_did_not_complete", "refund", "refund.updated", refund({ status: "failed" })],
    ["refund_did_not_complete", "refund", "refund.updated", refund({ status: "canceled" })],
  ])("holds the card and asks a person, even with no opening event: %s (%s)", async (reason, hold, type, object) => {
    const h = harness();
    await h.deliver(completed());
    await h.processor.drain();
    const event = stripeEvent(type, object);
    await h.deliver(event);
    expect(await h.playable()).toBe(false);
    expect((await h.processor.drain()).needsReview).toEqual([{ eventId: event.id, reason, hold }]);
    expect(h.inbox.get(event.id)).toMatchObject({ status: "needs_review", note: reason, hold });
    expect(await h.playable()).toBe(false);
    expect(h.kinds()).toHaveLength(3);
  });

  it("records a failed refund as failed when Stripe leaves the status out", async () => {
    const h = harness();
    await h.deliver(completed());
    await h.deliver(stripeEvent("refund.failed", refund({ status: null })));
    await h.processor.drain();
    expect(h.orders.payment(ORDER_ID)?.refunds["re_100"]?.status).toBe("failed");
  });

  it.each([
    ["refund.failed", refund({ status: "succeeded" })],
    ["refund.failed", refund({ status: "canceled" })],
    ["charge.dispute.closed", dispute({ status: "needs_response" })],
    ["charge.dispute.closed", dispute({ status: "warning_under_review" })],
    ["charge.dispute.created", dispute({ status: "won" })],
    ["charge.dispute.created", dispute({ status: "warning_closed" })],
  ])("holds the card and records nothing when a %s contradicts itself", async (type, object) => {
    const h = harness();
    await h.deliver(completed());
    await h.deliver(stripeEvent(type, object));
    expect((await h.processor.drain()).needsReview).toMatchObject([{ reason: "unexpected_event_state" }]);
    expect(h.kinds().sort()).toEqual(["mark_paid", "withdraw_playback"]);
    expect(await h.playable()).toBe(false);
  });

  it("keeps retrying if a withdrawal is ever turned away", async () => {
    const h = harness({
      wrapOrders: () => ({ apply: async () => ({ outcome: "rejected", reason: "unknown_order" }) }),
    });
    const event = refunded();
    await h.deliver(event);
    expect(await h.processor.drain()).toMatchObject({ retried: 1, needsReview: [] });
    expect(h.inbox.get(event.id)).toMatchObject({ lane: "restricting", note: "withdrawal_refused" });
    expect(h.restrictions.holdsOn({ paymentIntentId: PAYMENT_ID, chargeId: null }, "pending")).toEqual(["refund"]);
  });
});

describe("delivery order", () => {
  function permutations<T>(items: T[]): T[][] {
    if (items.length <= 1) return [items];
    return items.flatMap((item, index) =>
      permutations([...items.slice(0, index), ...items.slice(index + 1)]).map((rest) => [item, ...rest]),
    );
  }

  it("reaches the same state in all 720 orders of six events, each delivered twice", async () => {
    const events = [
      completed(),
      refunded({ amount_refunded: 500, refunded: false }),
      stripeEvent("charge.refunded", charge(), { created: START_SECONDS + 10 }),
      stripeEvent("refund.updated", refund({ status: "pending" }), { created: START_SECONDS + 10 }),
      stripeEvent("refund.updated", refund({ status: "succeeded" }), { created: START_SECONDS + 10 }),
      stripeEvent("charge.dispute.closed", dispute({ status: "won" }), { created: START_SECONDS + 30 }),
    ].map((event) => toInboxEvent(event) as HandledEvent);
    const thisPayment = { paymentIntentId: PAYMENT_ID, chargeId: null };
    const states = new Set<string>();
    for (const sequence of permutations(events)) {
      const h = harness();
      // Straight into the inbox. The HTTP part does not depend on the order, and is most of the time.
      const store = (event: HandledEvent) => h.inbox.insertIfNew(event, restrictionOf(event));
      for (const event of sequence) {
        await store(event);
        await h.processor.drain();
        await store(event);
      }
      await h.processor.drain();
      expect(paidCount(h)).toBe(1);
      expect(await h.playable()).toBe(false);
      const payment = h.orders.payment(ORDER_ID);
      states.add(JSON.stringify([h.orders.orderStatus(ORDER_ID), h.restrictions.holdsOn(thisPayment), payment]));
      expect(h.orders.unmatched()).toEqual([]);
    }
    expect([...states].map((state) => JSON.parse(state) as unknown)).toEqual([
      [
        "paid",
        ["dispute", "refund"],
        {
          orderId: ORDER_ID,
          paymentIntentId: PAYMENT_ID,
          chargeId: CHARGE_ID,
          paid: TOTAL,
          refundedTotal: TOTAL,
          fullyRefunded: true,
          refunds: { re_100: { status: "succeeded", occurredAt: START_SECONDS + 10, amount: TOTAL } },
          disputes: {
            du_100: { status: "won", occurredAt: START_SECONDS + 30, amount: TOTAL, reason: "fraudulent" },
          },
        },
      ],
    ]);
  });

  it("follows a refund that moves back because the bank returned the money", async () => {
    const h = harness();
    await h.deliver(completed());
    await h.deliver(stripeEvent("refund.updated", refund({ status: "succeeded" })));
    const later = stripeEvent("refund.updated", refund({ status: "requires_action" }), { created: START_SECONDS + 9 });
    await h.deliver(later);
    await h.processor.drain();
    expect(h.orders.payment(ORDER_ID)?.refunds["re_100"]?.status).toBe("requires_action");
    // An older event that comes last changes nothing, though its status is a later stage.
    await h.deliver(stripeEvent("refund.updated", refund({ status: "failed" }), { created: START_SECONDS + 8 }));
    await h.processor.drain();
    expect(h.orders.payment(ORDER_ID)?.refunds["re_100"]?.status).toBe("requires_action");
  });

  it("gives a tie in the same second to the same status, whichever comes first", () => {
    const at = (status: string) => ({ status, occurredAt: START_SECONDS });
    const refunds = ["new_status", "requires_action", "pending", "succeeded", "canceled", "failed"];
    const disputes = ["needs_response", "under_review", "won", "warning_closed", "prevented", "lost"];
    for (const [stages, supersedes] of [
      [refunds, refundSupersedes],
      [disputes, disputeSupersedes],
    ] as const) {
      for (const [index, later] of stages.entries()) {
        for (const earlier of stages.slice(0, index)) {
          expect(supersedes(at(later), at(earlier))).toBe(true);
          expect(supersedes(at(earlier), at(later))).toBe(false);
        }
        expect(supersedes(at(later), at(later))).toBe(false);
      }
    }
  });

  it("does not let a late dispute.created reopen a closed dispute", async () => {
    const h = harness();
    await h.deliver(completed());
    await h.deliver(stripeEvent("charge.dispute.closed", dispute({ status: "lost" })));
    await h.deliver(stripeEvent("charge.dispute.created", dispute()));
    await h.processor.drain();
    expect(h.orders.payment(ORDER_ID)?.disputes["du_100"]?.status).toBe("lost");
  });
});

describe("crashes and retries", () => {
  class Crash extends Error {}

  /**
   * Counts every port call and stops the process at call `crashAt`, either before the call took
   * effect or after it. After that nothing works until `restart`.
   */
  function crashingPorts(crashAt: number, when: "before" | "after") {
    let calls = 0;
    let dead = false;
    async function step<T>(work: () => Promise<T>): Promise<T> {
      if (dead) throw new Crash();
      calls += 1;
      if (calls !== crashAt) return work();
      if (when === "after") await work();
      dead = true;
      throw new Crash();
    }
    return {
      crashed: () => dead,
      restart: () => {
        dead = false;
        crashAt = 0;
      },
      wrapInbox: (inbox: WebhookInbox): WebhookInbox => ({
        insertIfNew: (event, pending) => step(() => inbox.insertIfNew(event, pending)),
        ensurePending: (eventId, delivered) => step(() => inbox.ensurePending(eventId, delivered)),
        claim: (request) => step(() => inbox.claim(request)),
        moveToAccounting: (claimed) => step(() => inbox.moveToAccounting(claimed)),
        complete: (claimed, outcome) => step(() => inbox.complete(claimed, outcome)),
        release: (claimed, retry) => step(() => inbox.release(claimed, retry)),
      }),
      wrapOrders: (orders: OrderCommands): Pick<OrderCommands, "apply"> => ({
        apply: (command, buyer) => step(() => orders.apply(command, buyer)),
      }),
      wrapStripe: (stripe: StripeApi): Pick<StripeApi, "getChargeId" | "getBuyer"> => ({
        getBuyer: (checkoutSessionId) => step(() => stripe.getBuyer(checkoutSessionId)),
        getChargeId: (paymentIntentId) => step(() => stripe.getChargeId(paymentIntentId)),
      }),
    };
  }

  it("processes an event whose worker died right after it was stored", async () => {
    const h = harness();
    const event = completed();
    await h.deliver(event);
    // Nothing ran. A new process starts with only the inbox.
    const restarted = new StripeInboxProcessor({ inbox: h.inbox, orders: h.orders, stripe: h.stripe });
    expect(await restarted.drain()).toMatchObject({ processed: 1 });
    expect(paidCount(h)).toBe(1);
  });

  it("loses nothing and repeats nothing, wherever the process dies", async () => {
    let crashes = 0;
    for (const when of ["before", "after"] as const) {
      for (let crashAt = 1; ; crashAt++) {
        const ports = crashingPorts(crashAt, when);
        const h = harness(ports);
        const events = [completed(), refunded(), stripeEvent("charge.dispute.created", dispute())];
        const unacknowledged: StripeEventJson[] = [];
        for (const event of events) {
          if ((await h.deliver(event)).status !== 200) unacknowledged.push(event);
        }
        await h.processor.drain().catch(() => undefined);
        const crashed = ports.crashed();
        // Whatever was cut short, an acknowledged refund or dispute holds the card.
        if (unacknowledged.length < 2) expect(await h.playable()).toBe(false);

        ports.restart();
        h.clock.advance(3_600_000);
        // Stripe resends only what it saw no 2xx for.
        for (const event of unacknowledged) expect((await h.deliver(event)).status).toBe(200);
        await h.processor.drain();

        expect(h.inbox.all().map((row) => row.status)).toEqual(["processed", "processed", "processed"]);
        expect(h.kinds().sort()).toEqual([
          "mark_paid",
          "record_dispute",
          "record_refund_total",
          "withdraw_playback",
          "withdraw_playback",
        ]);
        expect(await h.playable()).toBe(false);
        if (!crashed) break;
        crashes += 1;
      }
    }
    // 3 inserts, 3 checks of the restriction, 7 claims, 2 lookups, 5 commands, 2 moves and 3
    // completions, before and after each.
    expect(crashes).toBe(50);
  });

  it("gives a dead worker's event to another once the lease runs out, and ignores the dead one", async () => {
    const h = harness();
    const event = completed();
    await h.deliver(event);
    const [stale] = await h.inbox.claim({ lane: "standard", limit: 1, leaseMs: 60_000 });
    expect(await h.processor.drain()).toMatchObject({ processed: 0 });
    h.clock.advance(60_000);
    const [current] = await h.inbox.claim({ lane: "standard", limit: 1, leaseMs: 60_000 });
    expect(current?.attempt).toBe(2);
    expect(await h.inbox.complete(stale as ClaimedEvent, { status: "processed" })).toBe(false);
    expect(await h.inbox.release(stale as ClaimedEvent, { delayMs: 0, failure: "port_failed" })).toBe(false);
    expect(h.inbox.get(event.id)?.status).toBe("leased");
    expect(await h.inbox.complete(current as ClaimedEvent, { status: "processed" })).toBe(true);
  });

  it("does not hand one event to two workers", async () => {
    const h = harness();
    for (let i = 0; i < 25; i++) await h.deliver(refunded());
    const reports = await Promise.all([h.processor.drain(), h.processor.drain(), h.processor.drain()]);
    expect(reports.reduce((sum, report) => sum + report.processed, 0)).toBe(25);
    // Once to withdraw and once to record.
    expect(h.inbox.all().every((row) => row.attempt === 2)).toBe(true);
  });

  it("does not let a worker settle, move or postpone an event after its lease ran out", async () => {
    const h = harness();
    const [payment, refund] = [completed(), refunded()];
    await h.deliver(payment);
    await h.deliver(refund);
    for (const [lane, event] of [["standard", payment], ["restricting", refund]] as const) {
      const [late] = await h.inbox.claim({ lane, limit: 1, leaseMs: 60_000 });
      h.clock.advance(60_000);
      const before = h.inbox.get(event.id);
      expect(await h.inbox.complete(late as ClaimedEvent, { status: "processed" })).toBe(false);
      expect(await h.inbox.moveToAccounting(late as ClaimedEvent)).toBe(false);
      expect(await h.inbox.release(late as ClaimedEvent, { delayMs: 1_800_000, failure: "port_failed" })).toBe(false);
      expect(h.inbox.get(event.id)).toEqual(before);
      // It is due at once, for whoever asks next.
      const [next] = await h.inbox.claim({ lane, limit: 1, leaseMs: 60_000 });
      expect(next).toMatchObject({ lane, attempt: 2 });
      h.clock.advance(59_999);
      expect(await h.inbox.complete(next as ClaimedEvent, { status: "processed" })).toBe(true);
    }
  });

  /** Makes one inbox method fail, or hang, when `when` says so. */
  function faultyInbox(
    method: "claim" | "moveToAccounting" | "complete" | "release",
    when: (argument: { lane?: string; event?: { eventId: string } }) => boolean,
    fault: () => Promise<never>,
  ) {
    return (inbox: WebhookInbox): WebhookInbox => {
      const real = inbox[method].bind(inbox) as (...args: unknown[]) => Promise<unknown>;
      return Object.assign(Object.create(inbox) as WebhookInbox, {
        [method]: (...args: unknown[]) => (when(args[0] as never) ? fault() : real(...args)),
      });
    };
  }
  const databaseDown = () => Promise.reject(new RangeError("db down"));
  /** The next turn of the event loop. Node has reported a rejection that nobody handled by then. */
  const later = () => new Promise<void>((resolve) => setImmediate(resolve));

  async function failedDrain(h: Harness): Promise<DrainIncompleteError> {
    const error: unknown = await h.processor.drain().catch((reason: unknown) => reason);
    if (!(error instanceof DrainIncompleteError)) throw new Error("the drain should have failed");
    return error;
  }

  it("finishes payments, and reports them, when the refund lane cannot reach the inbox", async () => {
    const h = harness({ wrapInbox: faultyInbox("claim", ({ lane }) => lane === "restricting", databaseDown) });
    const wrongAmount = completed({ amount_total: 1 });
    await h.deliver(wrongAmount);
    const error = await failedDrain(h);
    expect(error.report.needsReview).toEqual([{ eventId: wrongAmount.id, reason: "amount_mismatch", hold: null }]);
    expect(error.failure).toBe("port_failed");
  });

  it("keeps the books of earlier refunds when the refund lane cannot reach the inbox", async () => {
    let down = false;
    const h = harness({
      wrapInbox: faultyInbox("claim", ({ lane }) => down && lane === "restricting", databaseDown),
      wrapOrders: intercept((command) => {
        if (!down && command.kind === "record_refund_total") throw new Error();
      }),
    });
    await h.deliver(refunded());
    expect(await h.processor.drain()).toMatchObject({ retried: 1 });
    down = true;
    h.clock.advance(60_000);
    expect((await failedDrain(h)).report.processed).toBe(1);
  });

  it("withdraws every refund, and says so, when the bookkeeping cannot reach the inbox", async () => {
    const h = harness({
      processor: { batchSize: 1 },
      wrapInbox: faultyInbox("claim", ({ lane }) => lane === "accounting", databaseDown),
    });
    for (let index = 0; index < 5; index++) await h.deliver(refunded({ id: `ch_${index}` }));
    expect((await failedDrain(h)).failure).toBe("port_failed");
    expect(h.kinds()).toEqual(Array(5).fill("withdraw_playback"));
  });

  it("keeps the books of a refund when another of its batch could not be handed over", async () => {
    const lost = refunded({ id: "ch_200", payment_intent: "pi_200" });
    const h = harness({
      wrapInbox: faultyInbox("moveToAccounting", ({ event }) => event?.eventId === lost.id, databaseDown),
      // The one that works takes longer, so the failure comes first.
      wrapOrders: intercept((command) =>
        command.kind === "withdraw_playback" && command.chargeId === CHARGE_ID ? later() : undefined,
      ),
    });
    const kept = refunded();
    for (const event of [lost, kept]) await h.deliver(event);
    expect(await failedDrain(h)).toMatchObject({ failure: "port_failed", report: { processed: 1 } });
    expect(h.inbox.get(kept.id)?.status).toBe("processed");
    expect(h.inbox.get(lost.id)).toMatchObject({ lane: "restricting", status: "leased" });
  });

  it("reports bookkeeping that fails while a withdrawal still runs, and leaves no failure unhandled", async () => {
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    const h = harness({
      wrapInbox: faultyInbox("claim", ({ lane }) => lane === "accounting", databaseDown),
      wrapOrders: intercept(async () => {
        for (let turn = 0; turn < 5; turn++) await later();
      }),
    });
    await h.deliver(refunded());
    expect((await failedDrain(h)).failure).toBe("port_failed");
    process.off("unhandledRejection", unhandled);
    expect(h.kinds()).toEqual(["withdraw_playback"]);
    expect(unhandled).not.toHaveBeenCalled();
  });

  it("finishes refunds when the payment lane cannot reach the inbox", async () => {
    const h = harness({ wrapInbox: faultyInbox("claim", ({ lane }) => lane === "standard", databaseDown) });
    await h.deliver(refunded());
    expect((await failedDrain(h)).report.processed).toBe(1);
    expect(h.kinds()).toEqual(["withdraw_playback", "record_refund_total"]);
  });

  it("ends the drain when an inbox call hangs", async () => {
    for (const method of ["claim", "moveToAccounting", "complete"] as const) {
      const h = harness({
        processor: { callTimeoutMs: 20, leaseMs: 1_000 },
        wrapInbox: faultyInbox(method, () => true, () => new Promise(() => undefined)),
      });
      await h.deliver(refunded());
      expect((await failedDrain(h)).failure).toBe("call_timeout");
    }
  });

  it("reports an event it finished after losing the lease", async () => {
    for (const method of ["complete", "moveToAccounting"]) {
      const h = harness({ wrapInbox: (inbox) => Object.assign(Object.create(inbox), { [method]: async () => false }) });
      await h.deliver(refunded());
      expect(await h.processor.drain()).toMatchObject({ processed: 0, leaseLost: 1 });
    }
  });

  it("retries a stored event it cannot read without holding up the others", async () => {
    let unreadable = "";
    const h = harness({
      wrapInbox: (inbox) =>
        Object.assign(Object.create(inbox) as WebhookInbox, {
          claim: async (request: Parameters<WebhookInbox["claim"]>[0]) =>
            (await inbox.claim(request)).map((claimed) =>
              claimed.event.eventId === unreadable
                ? { ...claimed, event: { ...claimed.event, facts: { kind: "from_another_release" } } }
                : claimed,
            ),
        }),
    });
    const [first, second] = [refunded(), refunded()];
    unreadable = first.id;
    await h.deliver(first);
    await h.deliver(second);
    expect(await h.processor.drain()).toMatchObject({ processed: 1, retried: 1 });
    expect(h.inbox.get(first.id)).toMatchObject({ status: "waiting", note: "stored_event_unreadable" });
    unreadable = "";
    h.clock.advance(5_000);
    expect(await h.processor.drain()).toMatchObject({ processed: 1, retried: 0 });
  });

  it.each<[string, () => StripeEventJson, Partial<HandledEvent>]>([
    ["a payment under a type we ignore", completed, { type: "customer.created" }],
    ["a payment under a type that takes a card off", completed, { type: "charge.refunded" }],
    ["a refund under a payment type", refunded, { type: "checkout.session.completed" }],
    ["a refund under the type of another refund object", refunded, { type: "refund.updated" }],
    ["a refund that would skip its withdrawal", refunded, { lane: "standard" }],
    ["a payment in the lane for withdrawals", completed, { lane: "restricting" }],
  ])("refuses a stored row that contradicts itself before any command runs: %s", async (_, original, changes) => {
    const h = harness();
    const event = toInboxEvent(original()) as HandledEvent;
    await h.inbox.insertIfNew({ ...event, ...changes }, restrictionOf(event));
    expect(await h.processor.drain()).toMatchObject({ processed: 0, needsReview: [], retried: 1 });
    expect(h.inbox.get(event.eventId)).toMatchObject({ status: "waiting", note: "stored_event_unreadable" });
    expect(h.orders.applied).toEqual([]);
    const held = h.restrictions.holdsOn({ paymentIntentId: PAYMENT_ID, chargeId: CHARGE_ID }, "pending");
    expect(held).toEqual(event.facts.kind === "checkout_session" ? [] : ["refund"]);
  });

  it("refuses a row that has come to contradict itself by the time of the bookkeeping", async () => {
    const h = harness({
      wrapInbox: (inbox) =>
        Object.assign(Object.create(inbox) as WebhookInbox, {
          claim: async (request: Parameters<WebhookInbox["claim"]>[0]) =>
            (await inbox.claim(request)).map((claimed) =>
              request.lane === "accounting"
                ? { ...claimed, event: { ...claimed.event, type: "refund.failed" } }
                : claimed,
            ),
        }),
    });
    const event = refunded();
    await h.deliver(event);
    expect(await h.processor.drain()).toMatchObject({ processed: 0, retried: 1 });
    expect(h.inbox.get(event.id)).toMatchObject({ lane: "accounting", note: "stored_event_unreadable" });
    expect(h.kinds()).toEqual(["withdraw_playback"]);
  });

  it("refuses a stored payment that does not say how its session ended", async () => {
    const h = harness();
    const event = toInboxEvent(completed()) as HandledEvent;
    const { sessionStatus: _, ...facts } = event.facts as Extract<HandledEvent["facts"], { kind: "checkout_session" }>;
    await h.inbox.insertIfNew({ ...event, facts: facts as HandledEvent["facts"] }, null);
    expect(await h.processor.drain()).toMatchObject({ processed: 0, retried: 1 });
    expect(await h.playable()).toBe(false);
  });

  it("refuses a row that was claimed from a lane it does not belong in", async () => {
    for (const [event, from, to] of [
      [refunded(), "restricting", "standard"],
      [completed(), "standard", "accounting"],
      [completed(), "standard", "restricting"],
    ] as const) {
      const h = harness({
        wrapInbox: (inbox) =>
          Object.assign(Object.create(inbox) as WebhookInbox, {
            claim: async (request: Parameters<WebhookInbox["claim"]>[0]) =>
              request.lane === to
                ? (await inbox.claim({ ...request, lane: from })).map((claimed) => ({ ...claimed, lane: to }))
                : [],
          }),
      });
      await h.deliver(event);
      expect(await h.processor.drain()).toMatchObject({ processed: 0, retried: 1 });
      expect(h.inbox.get(event.id)?.note).toBe("stored_event_unreadable");
      expect(h.orders.applied).toEqual([]);
    }
  });

  it("backs off, retries refunds within the minute, and never gives up", async () => {
    const h = harness({
      wrapOrders: intercept(() => {
        throw new TypeError("secret connection string");
      }),
    });
    const refundEvent = refunded();
    const paidEvent = completed();
    await h.deliver(refundEvent);
    await h.deliver(paidEvent);
    const waits: number[] = [];
    let last = await h.processor.drain();
    for (let i = 0; i < 12; i++) {
      const row = h.inbox.get(refundEvent.id);
      waits.push(((row?.dueAtMs ?? 0) - h.clock.now().getTime()) / 1000);
      h.clock.advance(60_000);
      last = await h.processor.drain();
      expect(last.stuck.some(({ eventId }) => eventId === refundEvent.id)).toBe(i + 2 >= 8);
    }
    expect(waits.slice(0, 6)).toEqual([5, 10, 20, 40, 45, 45]);
    expect(last.stuck).toContainEqual({ eventId: refundEvent.id, attempt: 13, failure: "port_failed" });
    expect(h.inbox.get(refundEvent.id)).toMatchObject({ status: "waiting", note: "port_failed" });
    expect(h.inbox.get(paidEvent.id)?.status).toBe("waiting");
  });

  it("does not let one bad event hold up the rest of its batch", async () => {
    const h = harness({
      wrapOrders: intercept((command) => {
        if (command.kind === "withdraw_playback" && command.paymentIntentId === "pi_bad") throw new Error();
      }),
    });
    await h.deliver(refunded({ payment_intent: "pi_bad" }));
    await h.deliver(refunded());
    expect(await h.processor.drain()).toMatchObject({ processed: 1, retried: 1 });
  });

  it.each([
    ["a payment", completed(), [640, 1_280, 1_800, 1_800]],
    // One claim ahead, because the withdrawal took one.
    ["bookkeeping", refunded(), [1_280, 1_800, 1_800, 1_800]],
  ])("waits at most half an hour between tries of %s", async (_, event, seconds) => {
    const h = harness({
      wrapOrders: intercept((command) => {
        if (command.kind !== "withdraw_playback") throw new Error();
      }),
    });
    await h.deliver(event);
    const waits: number[] = [];
    for (let i = 0; i < 11; i++) {
      await h.processor.drain();
      const waitMs = (h.inbox.get(event.id)?.dueAtMs ?? 0) - h.clock.now().getTime();
      waits.push(waitMs / 1_000);
      h.clock.advance(waitMs);
    }
    expect(waits.slice(7)).toEqual(seconds);
  });

  it.each([
    ["batchSize", { batchSize: 0 }],
    ["batchSize", { batchSize: 1.5 }],
    ["batchSize", { batchSize: 101 }],
    ["batchSize", { batchSize: Number.POSITIVE_INFINITY }],
    ["callTimeoutMs", { callTimeoutMs: 0 }],
    ["callTimeoutMs", { callTimeoutMs: Number.NaN }],
    // A timer longer than 24.8 days fires at once.
    ["callTimeoutMs", { callTimeoutMs: 2 ** 31, leaseMs: 2 ** 33 }],
    ["callTimeoutMs", { callTimeoutMs: 300_001, leaseMs: 3_600_000 }],
    ["leaseMs", { leaseMs: -1 }],
    ["leaseMs", { leaseMs: 30_000, callTimeoutMs: 10_000 }],
    ["leaseMs", { leaseMs: 3_600_001 }],
    ["stuckAfterAttempts", { stuckAfterAttempts: 0 }],
    ["stuckAfterAttempts", { stuckAfterAttempts: 1_001 }],
  ])("refuses a %s that would stop it from working", (name, options) => {
    const { inbox, orders, stripe } = harness();
    expect(() => new StripeInboxProcessor({ inbox, orders, stripe, options })).toThrow(new RegExp(name));
  });

  it("accepts every option at its highest and lowest", () => {
    const { inbox, orders, stripe } = harness();
    for (const options of [
      { batchSize: 100, leaseMs: 3_600_000, callTimeoutMs: 300_000, stuckAfterAttempts: 1_000 },
      { batchSize: 1, leaseMs: 4, callTimeoutMs: 1, stuckAfterAttempts: 1 },
    ]) {
      expect(() => new StripeInboxProcessor({ inbox, orders, stripe, options })).not.toThrow();
    }
  });

  it("treats an option left undefined as not given", async () => {
    const h = harness({ processor: { batchSize: undefined } });
    await h.deliver(completed());
    expect(await h.processor.drain()).toMatchObject({ processed: 1 });
  });
});

describe("fair scheduling", () => {
  const bad = (index: number) => refunded({ id: `ch_bad_${index}`, payment_intent: `pi_bad_${index}` });
  const failing = (kind: OrderCommand["kind"]) =>
    intercept((command) => {
      if (command.kind === kind && "paymentIntentId" in command && command.paymentIntentId?.startsWith("pi_bad")) {
        throw new Error("down");
      }
    });

  it("claims by due time, then in the order stored", async () => {
    const h = harness();
    const events = Array.from({ length: 5 }, () => refunded());
    for (const event of events) await h.deliver(event);
    const claim = async (limit: number) => h.inbox.claim({ lane: "restricting", limit, leaseMs: 60_000 });
    const [first, second] = await claim(2);
    expect([first, second].map((claimed) => claimed?.event.eventId)).toEqual([events[0]?.id, events[1]?.id]);
    // The first is due again after the second, and both after the three that have not had a turn.
    await h.inbox.release(first as ClaimedEvent, { delayMs: 2_000, failure: "port_failed" });
    await h.inbox.release(second as ClaimedEvent, { delayMs: 1_000, failure: "port_failed" });
    h.clock.advance(5_000);
    const expected = [2, 3, 4, 1, 0].map((index) => events[index]?.id);
    expect((await claim(5)).map(({ event }) => event.eventId)).toEqual(expected);
  });

  it.each(["withdraw_playback", "record_refund_total"] as const)(
    "reaches a new refund behind 60 older ones whose %s keeps failing",
    async (kind) => {
      const h = harness({ wrapOrders: failing(kind) });
      for (let index = 0; index < 60; index++) await h.deliver(bad(index));
      // Six batches at nine seconds each take longer than the retry delay, so the old ones are always due.
      const turns: { lane: InboxLane; claimed: string[] }[] = [];
      const claim = h.inbox.claim.bind(h.inbox);
      h.inbox.claim = async (request) => {
        if (turns.length >= 120) return [];
        const batch = await claim(request);
        if (batch.length > 0) {
          turns.push({ lane: request.lane, claimed: batch.map(({ event }) => event.eventId) });
          h.clock.advance(9_000);
        }
        return batch;
      };
      const target = refunded();
      await h.deliver(target);
      await h.deliver(completed());
      await h.processor.drain();
      const turnOf = (wanted: InboxLane) =>
        turns.filter(({ lane }) => lane === wanted).findIndex(({ claimed }) => claimed.includes(target.id));
      // 61 events in batches of ten: the target is in the seventh.
      expect(turnOf("restricting")).toBe(6);
      if (kind === "withdraw_playback") expect(turns).toHaveLength(120);
      else {
        expect(turns.filter(({ lane }) => lane === "restricting")).toHaveLength(7);
        // The books start beside the withdrawals. So up to six batches of old ones come round again
        // before the target gets there, and they are behind it from then on.
        expect(turnOf("accounting")).toBeLessThanOrEqual(12);
        // The failing ones came round again, and still did not get in the way.
        expect(turns.length).toBeGreaterThan(20);
        expect(h.inbox.get(target.id)?.status).toBe("processed");
      }
      expect(h.kinds()).toContain("withdraw_playback");
      expect(await h.playable()).toBe(false);
    },
  );

  it.each([
    ["new ones keep coming", () => false],
    ["they keep failing", (command: OrderCommand) => command.kind === "withdraw_playback" && command.chargeId !== CHARGE_ID],
  ])("keeps the books in between while withdrawals never stop: %s", async (_, fails) => {
    const h = harness({
      processor: { batchSize: 1 },
      wrapOrders: intercept((command) => {
        if (fails(command)) throw new Error("not now");
      }),
    });
    const target = refunded();
    await h.deliver(target);
    let batches = 0;
    let doneAfter: number | null = null;
    const claim = h.inbox.claim.bind(h.inbox);
    h.inbox.claim = async (request) => {
      if (h.inbox.get(target.id)?.status === "processed") doneAfter ??= batches;
      if (request.lane === "restricting" && ++batches <= 120) await h.deliver(bad(batches));
      return claim(request);
    };
    await h.processor.drain();
    expect(batches).toBeGreaterThan(120);
    expect(doneAfter).toBeLessThan(5);
  });

  it("does not let bookkeeping that hangs hold up the withdrawals behind it", async () => {
    let release = (): void => undefined;
    const hung = new Promise<void>((resolve) => (release = resolve));
    const h = harness({
      processor: { batchSize: 1 },
      wrapOrders: intercept((command) => (command.kind === "record_refund_total" ? hung : undefined)),
    });
    for (let index = 0; index < 5; index++) await h.deliver(bad(index));
    const drained = h.processor.drain();
    await vi.waitFor(() => expect(h.kinds()).toEqual(Array(5).fill("withdraw_playback")));
    release();
    expect(await drained).toMatchObject({ processed: 5, retried: 0 });
  });

  it("withdraws a later refund while the bookkeeping of an earlier one hangs", async () => {
    let release = (): void => undefined;
    const hung = new Promise<void>((resolve) => (release = resolve));
    const h = harness({
      processor: { batchSize: 1 },
      wrapOrders: intercept((command) => {
        return command.kind === "record_refund_total" && command.paymentIntentId === "pi_bad_1" ? hung : undefined;
      }),
    });
    await h.deliver(bad(1));
    const first = h.processor.drain();
    await vi.waitFor(() => expect(h.inbox.all()[0]).toMatchObject({ lane: "accounting", status: "leased" }));
    const target = refunded();
    await h.deliver(target);
    await h.deliver(completed());
    const second = h.processor.drain();
    await vi.waitFor(() => expect(h.inbox.get(target.id)?.status).toBe("processed"));
    release();
    await Promise.all([first, second]);
    expect(await h.playable()).toBe(false);
  });
});
