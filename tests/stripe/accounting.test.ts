import { describe, expect, it } from "vitest";
import {
  isChargeable,
  refundFits,
  refundsExceed,
  type AccountingCommand,
  type OrderCommands,
} from "../../src/stripe/index.js";
import {
  charge,
  CHARGE_ID,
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
} from "./support.js";

const paid = (overrides: Record<string, unknown> = {}) =>
  stripeEvent("checkout.session.completed", session(overrides));
const usd = (amountMinor: number) => ({ amountMinor, currency: "USD" });

/** Refunds that cannot be about a payment of $18.99. */
const MISFITS: [string, string, Record<string, unknown>][] = [
  ["a total in another currency", "charge.refunded", charge({ currency: "eur", amount_refunded: 3000 })],
  ["the right number in another currency", "charge.refunded", charge({ currency: "eur" })],
  ["a total above the payment", "charge.refunded", charge({ amount_refunded: 1900 })],
  ["a total of nothing", "charge.refunded", charge({ amount_refunded: 0, refunded: false })],
  ["a part that says it is all", "charge.refunded", charge({ amount_refunded: 500, refunded: true })],
  ["all that says it is a part", "charge.refunded", charge({ refunded: false })],
  ["a total for a smaller charge", "charge.refunded", charge({ amount: 5, amount_refunded: 100, refunded: false })],
  ["all of a smaller charge", "charge.refunded", charge({ amount: 500, amount_refunded: 500 })],
  ["a part of a larger charge", "charge.refunded", charge({ amount: 1900, amount_refunded: 500, refunded: false })],
  ["one refund in another currency", "refund.updated", refund({ currency: "eur" })],
  ["one refund above the payment", "refund.updated", refund({ amount: 1900 })],
];

describe("refund accounting", () => {
  it.each(MISFITS)("withdraws, and leaves out %s", async (_, type, object) => {
    const h = harness();
    await h.deliver(paid());
    await h.processor.drain();
    const event = stripeEvent(type, object);
    await h.deliver(event);
    expect((await h.processor.drain()).needsReview).toEqual([
      { eventId: event.id, reason: "refund_does_not_fit_payment", hold: "refund" },
    ]);
    expect(h.kinds()).toEqual(["mark_paid", "withdraw_playback"]);
    expect(await h.playable()).toBe(false);
    expect(h.orders.payment(ORDER_ID)).toMatchObject({ refundedTotal: null, fullyRefunded: false, refunds: {} });
  });

  it.each(MISFITS)("checks %s when the payment arrives later", async (_, type, object) => {
    const h = harness();
    const good = stripeEvent("charge.refunded", charge({ amount_refunded: 400, refunded: false }));
    for (const event of [stripeEvent(type, object), good]) await h.deliver(event);
    // Nothing to check it against yet.
    expect(await h.processor.drain()).toMatchObject({ processed: 2, needsReview: [] });
    expect(h.orders.unmatched()).toHaveLength(2);
    expect(h.orders.payment(ORDER_ID)).toBeNull();

    const payment = paid();
    await h.deliver(payment);
    expect((await h.processor.drain()).needsReview).toEqual([
      { eventId: payment.id, reason: "refund_does_not_fit_payment", hold: null },
    ]);
    expect(h.orders.orderStatus(ORDER_ID)).toBe("paid");
    expect(await h.playable()).toBe(false);
    expect(h.orders.unmatched()).toEqual([]);
    // The one that fits is not lost with it.
    expect(h.orders.payment(ORDER_ID)).toMatchObject({ refundedTotal: usd(400), fullyRefunded: false, refunds: {} });
  });

  const oneRefund = (id: string, amount: number, overrides: Record<string, unknown> = {}, at = 0) =>
    stripeEvent("refund.updated", refund({ id, amount, ...overrides }), { created: START_SECONDS + at });

  it.each([
    [1899, 1],
    [1000, 900],
    [1, 1899],
  ])("sends successful refunds of %i and %i to a person, whenever the payment arrives", async (first, second) => {
    const refunds = [oneRefund("re_1", first), oneRefund("re_2", second)];
    const recorded = { re_1: { amount: usd(first) }, re_2: { amount: usd(second) } };

    const after = harness();
    await after.deliver(paid());
    for (const event of refunds) await after.deliver(event);
    expect((await after.processor.drain()).needsReview).toEqual([
      { eventId: refunds[1]?.id, reason: "refunds_exceed_payment", hold: "refund" },
    ]);
    expect(after.orders.payment(ORDER_ID)?.refunds).toMatchObject(recorded);

    const before = harness();
    for (const event of refunds) await before.deliver(event);
    expect(await before.processor.drain()).toMatchObject({ processed: 2, needsReview: [] });
    const payment = paid();
    await before.deliver(payment);
    expect((await before.processor.drain()).needsReview).toEqual([
      { eventId: payment.id, reason: "refunds_exceed_payment", hold: null },
    ]);
    expect(before.orders.payment(ORDER_ID)?.refunds).toMatchObject(recorded);
    for (const h of [after, before]) expect(await h.playable()).toBe(false);
  });

  it("counts each refund once, and only the ones that went through", async () => {
    const h = harness();
    await h.deliver(paid());
    for (const event of [
      oneRefund("re_1", 1000),
      // The same refund again, and the total of the charge, are not more money.
      oneRefund("re_1", 1000, {}, 1),
      stripeEvent("charge.refunded", charge({ amount_refunded: 1000, refunded: false })),
      oneRefund("re_2", 1000, { status: "pending" }),
      oneRefund("re_3", 899),
      stripeEvent("charge.refunded", charge()),
    ]) {
      await h.deliver(event);
      expect((await h.processor.drain()).needsReview).toEqual([]);
    }
    // Now the pending one goes through as well.
    const last = oneRefund("re_2", 1000, {}, 2);
    await h.deliver(last);
    expect((await h.processor.drain()).needsReview).toMatchObject([
      { eventId: last.id, reason: "refunds_exceed_payment" },
    ]);
    // News about another refund is reported as what it is.
    await h.deliver(stripeEvent("refund.failed", refund({ id: "re_4", amount: 1, status: "failed" })));
    expect((await h.processor.drain()).needsReview).toMatchObject([{ reason: "refund_did_not_complete" }]);
  });

  it("ends with the same books whether a failed refund is heard of before or after its replacement", async () => {
    const wentOut = oneRefund("re_1", 1899);
    const failed = refund({ id: "re_1", status: "failed" });
    const cameBack = stripeEvent("refund.failed", failed, { created: START_SECONDS + 5 });
    const again = oneRefund("re_2", 1899, {}, 6);
    const books = new Set<string>();
    for (const sequence of [
      [wentOut, cameBack, again],
      [wentOut, again, cameBack],
      [again, wentOut, cameBack],
    ]) {
      const h = harness();
      await h.deliver(paid());
      for (const event of sequence) {
        await h.deliver(event);
        await h.processor.drain();
      }
      const { re_1, re_2 } = h.orders.payment(ORDER_ID)?.refunds ?? {};
      books.add(JSON.stringify([re_1?.status, re_2?.status]));

      // The same three before the payment. Nothing is wrong once all of them are known.
      const early = harness();
      for (const event of sequence) await early.deliver(event);
      await early.processor.drain();
      await early.deliver(paid());
      expect((await early.processor.drain()).needsReview).toEqual([]);
    }
    expect([...books]).toEqual(['["failed","succeeded"]']);
  });

  it("adds up successful refunds against the payment", () => {
    const entry = (status: string, amountMinor: number) => ({ status, amount: usd(amountMinor) });
    expect(refundsExceed([], TOTAL)).toBe(false);
    expect(refundsExceed([entry("succeeded", 1000), entry("succeeded", 899)], TOTAL)).toBe(false);
    expect(refundsExceed([entry("succeeded", 1000), entry("succeeded", 900)], TOTAL)).toBe(true);
    const others = ["pending", "requires_action", "failed", "canceled", "new"].map((status) => entry(status, 1899));
    expect(refundsExceed([entry("succeeded", 1899), ...others], TOTAL)).toBe(false);
  });

  it("puts what the books found before what the event alone said", async () => {
    const h = harness();
    await h.deliver(paid());
    const byCharge = { payment_intent: null };
    for (const [event, reason] of [
      [oneRefund("re_1", 1899, byCharge), "missing_payment_intent"],
      [oneRefund("re_2", 1899, byCharge), "refunds_exceed_payment"],
      [oneRefund("re_3", 1900, byCharge), "refund_does_not_fit_payment"],
    ] as const) {
      await h.deliver(event);
      expect((await h.processor.drain()).needsReview).toEqual([{ eventId: event.id, reason, hold: "refund" }]);
    }
  });

  it("says what is wrong with a repeat, not what was wrong the first time", async () => {
    const h = harness();
    await h.deliver(stripeEvent("charge.refunded", charge({ currency: "eur" })));
    await h.processor.drain();
    await h.deliver(paid());
    expect((await h.processor.drain()).needsReview).toMatchObject([{ reason: "refund_does_not_fit_payment" }]);
    await h.deliver(paid({ amount_total: 1 }));
    expect((await h.processor.drain()).needsReview).toMatchObject([{ reason: "amount_mismatch" }]);
  });

  it("asks for the same review again when the worker died after the payment was applied", async () => {
    let die = true;
    const h = harness({
      wrapOrders: (orders: OrderCommands) => ({
        apply: async (command) => {
          const result = await orders.apply(command);
          if (die && command.kind === "mark_paid") throw new Error("died");
          return result;
        },
      }),
    });
    await h.deliver(stripeEvent("charge.refunded", charge({ currency: "eur" })));
    await h.processor.drain();
    const payment = paid();
    await h.deliver(payment);
    expect(await h.processor.drain()).toMatchObject({ retried: 1, needsReview: [] });
    die = false;
    h.clock.advance(5_000);
    expect((await h.processor.drain()).needsReview).toEqual([
      { eventId: payment.id, reason: "refund_does_not_fit_payment", hold: null },
    ]);
  });

  it("keeps early refunds and disputes aside and records them once the payment is known", async () => {
    const h = harness();
    await h.deliver(stripeEvent("charge.refunded", charge()));
    await h.deliver(stripeEvent("refund.updated", refund({ payment_intent: null })));
    await h.deliver(stripeEvent("charge.dispute.created", dispute()));
    await h.deliver(stripeEvent("charge.refunded", charge({ id: "ch_other", payment_intent: "pi_other" })));
    await h.processor.drain();
    expect(h.orders.unmatched()).toHaveLength(4);
    await h.deliver(paid());
    expect((await h.processor.drain()).needsReview).toEqual([]);
    expect(h.orders.payment(ORDER_ID)).toEqual({
      orderId: ORDER_ID,
      paymentIntentId: PAYMENT_ID,
      chargeId: CHARGE_ID,
      paid: TOTAL,
      refundedTotal: TOTAL,
      fullyRefunded: true,
      refunds: { re_100: { status: "succeeded", occurredAt: START_SECONDS, amount: TOTAL } },
      disputes: {
        du_100: { status: "needs_response", occurredAt: START_SECONDS, amount: TOTAL, reason: "fraudulent" },
      },
    });
    expect(h.orders.unmatched()).toHaveLength(1);
  });

  describe("with the intent of one payment and the charge of another", () => {
    const SECOND = "ord_200";
    const mixed = { payment_intent: PAYMENT_ID, charge: "ch_200" };
    const other = { id: "cs_test_200", payment_intent: "pi_200", metadata: { order_id: SECOND } };
    const twoOrders = () => {
      const h = harness();
      h.orders.addOrder(order({ orderId: SECOND }));
      void openPage(h.orders, SECOND, other.id);
      return h;
    };
    /** The other way round. Now the first payment on record matches by its charge. */
    const crossed = { payment_intent: "pi_200", charge: CHARGE_ID };
    /** With the whole charge in it, which Stripe can send in place of the id. */
    const expanded = { payment_intent: PAYMENT_ID, charge: { id: "ch_200", object: "charge" } };
    const events: [string, string, Record<string, unknown>, string][] = [
      ["a refund total", "charge.refunded", charge({ id: "ch_200" }), "refund"],
      ["a crossed refund total", "charge.refunded", charge({ payment_intent: "pi_200" }), "refund"],
      ["an expanded refund total", "charge.refunded", charge({ payment_intent: { id: "pi_200" } }), "refund"],
      ["one refund", "refund.updated", refund(mixed), "refund"],
      ["one crossed refund", "refund.updated", refund(crossed), "refund"],
      ["one expanded refund", "refund.created", refund(expanded), "refund"],
      ["a dispute", "charge.dispute.created", dispute(mixed), "dispute"],
      ["a crossed dispute", "charge.dispute.created", dispute(crossed), "dispute"],
      ["an expanded dispute", "charge.dispute.updated", dispute(expanded), "dispute"],
    ];
    const emptyBooks = { refundedTotal: null, fullyRefunded: false, refunds: {}, disputes: {} };

    it.each(events)("holds both cards for %s and books it for neither", async (_, type, object, hold) => {
      const h = twoOrders();
      for (const event of [paid(), paid(other)]) await h.deliver(event);
      await h.processor.drain();
      expect([await h.playable(), await h.playable(SECOND)]).toEqual([true, true]);
      const event = stripeEvent(type, object);
      await h.deliver(event);
      expect((await h.processor.drain()).needsReview).toEqual([
        { eventId: event.id, reason: "payment_reference_conflict", hold },
      ]);
      for (const orderId of [ORDER_ID, SECOND]) {
        expect(await h.playable(orderId)).toBe(false);
        expect(h.orders.payment(orderId)).toMatchObject(emptyBooks);
      }
      expect(h.orders.unmatched()).toEqual([]);
    });

    it.each(events)("says so on both payments when %s came first, and keeps it aside", async (_, type, object) => {
      const h = twoOrders();
      // One that is plainly about the first payment, one that does not fit it, and the mixed one.
      const fits = stripeEvent("refund.updated", refund({ id: "re_fits", amount: 400 }));
      const misfit = stripeEvent("refund.updated", refund({ id: "re_misfit", amount: 1900 }));
      for (const event of [stripeEvent(type, object), fits, misfit]) await h.deliver(event);
      expect(await h.processor.drain()).toMatchObject({ processed: 3, needsReview: [] });
      for (const [event, orderId] of [
        [paid(), ORDER_ID],
        [paid(other), SECOND],
      ] as const) {
        await h.deliver(event);
        expect((await h.processor.drain()).needsReview).toEqual([
          { eventId: event.id, reason: "payment_reference_conflict", hold: null },
        ]);
        expect(await h.playable(orderId)).toBe(false);
      }
      expect(h.orders.payment(ORDER_ID)).toMatchObject({ ...emptyBooks, refunds: { re_fits: { amount: usd(400) } } });
      expect(h.orders.payment(SECOND)).toMatchObject(emptyBooks);
      expect(h.orders.unmatched()).toHaveLength(1);
    });

    it("is not suspected when the refund names only one of the two", async () => {
      const h = harness();
      await h.deliver(paid());
      await h.deliver(stripeEvent("refund.updated", refund({ charge: null })));
      await h.deliver(stripeEvent("refund.updated", refund({ id: "re_2", amount: 1, status: "pending" })));
      expect((await h.processor.drain()).needsReview).toEqual([]);
      expect(Object.keys(h.orders.payment(ORDER_ID)?.refunds ?? {})).toEqual(["re_100", "re_2"]);
    });
  });

  it("only ever raises the refunded total", async () => {
    const h = harness();
    await h.deliver(paid());
    for (const amount of [100, 200, 100]) {
      await h.deliver(stripeEvent("charge.refunded", charge({ amount_refunded: amount, refunded: false })));
      await h.processor.drain();
    }
    expect(h.orders.payment(ORDER_ID)?.refundedTotal).toEqual(usd(200));
  });

  it("records a dispute for another amount or currency than was paid", async () => {
    for (const claimed of [{ amount: 500 }, { amount: 2500 }, { amount: 1750, currency: "eur" }]) {
      const h = harness();
      await h.deliver(paid());
      await h.deliver(stripeEvent("charge.dispute.created", dispute(claimed)));
      expect(await h.processor.drain()).toMatchObject({ processed: 2, needsReview: [] });
      expect(h.orders.payment(ORDER_ID)?.disputes["du_100"]?.amount.amountMinor).toBe(claimed.amount);
    }
  });

  it("accepts a refund up to the full payment", () => {
    const command: AccountingCommand = {
      kind: "record_refund",
      commandId: "c",
      eventId: "evt_1",
      occurredAt: START_SECONDS,
      paymentIntentId: PAYMENT_ID,
      chargeId: CHARGE_ID,
      refundId: "re_1",
      status: "succeeded",
      amount: usd(1899),
    };
    expect(refundFits(command, TOTAL)).toBe(true);
    expect(refundFits({ ...command, amount: usd(1) }, TOTAL)).toBe(true);
    expect(refundFits({ ...command, amount: usd(0) }, TOTAL)).toBe(false);
  });

  it("accepts a refund total only from a charge for exactly the payment", () => {
    const fits = (charged: { amountMinor: number; currency: string }) => {
      const base = { commandId: "c", eventId: "evt_1", occurredAt: START_SECONDS };
      const payment = { paymentIntentId: PAYMENT_ID, chargeId: CHARGE_ID };
      const total = { kind: "record_refund_total", refundedTotal: usd(100), fullyRefunded: false } as const;
      return refundFits({ ...base, ...payment, ...total, charged }, TOTAL);
    };
    expect(fits(TOTAL)).toBe(true);
    for (const charged of [usd(100), usd(1898), usd(1900), { ...TOTAL, currency: "EUR" }]) {
      expect(fits(charged)).toBe(false);
    }
  });
});

describe("the price rule for a payment", () => {
  it("is the one checkout uses", () => {
    expect([50, 99_999_999].map((cents) => isChargeable(usd(cents)))).toEqual([true, true]);
    expect([49, 100_000_000].map((cents) => isChargeable(usd(cents)))).toEqual([false, false]);
    for (const total of [usd(0), usd(-100), usd(50.5), usd(Number.NaN), { amountMinor: 1899, currency: "EUR" }]) {
      expect(isChargeable(total)).toBe(false);
    }
  });

  it.each([0, 49, 100_000_000])("does not mark an order for %s cents paid", async (cents) => {
    const h = harness();
    const lines = [{ description: "Card", unitAmount: usd(cents), quantity: 1 }];
    h.orders.addOrder(order({ total: usd(cents), lines }));
    await h.deliver(paid({ amount_total: cents }));
    expect((await h.processor.drain()).needsReview).toMatchObject([{ reason: "amount_not_chargeable" }]);
    expect(h.orders.applied).toEqual([]);
    expect(await h.playable()).toBe(false);
  });
});
