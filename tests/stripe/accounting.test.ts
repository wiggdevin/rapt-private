import { describe, expect, it } from "vitest";
import { isChargeable, refundFits, type AccountingCommand, type OrderCommands } from "../../src/stripe/index.js";
import {
  charge,
  CHARGE_ID,
  dispute,
  harness,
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
