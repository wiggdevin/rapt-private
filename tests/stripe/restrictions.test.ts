import { describe, expect, it } from "vitest";
import {
  InMemoryRestrictions,
  restrictionOf,
  contradicts,
  samePayment,
  StripeInboxProcessor,
  toInboxEvent,
  type HandledEvent,
  type OrderCommand,
  type WebhookInbox,
} from "../../src/stripe/index.js";
import {
  charge,
  CHARGE_ID,
  dispute,
  harness,
  observe,
  ORDER_ID,
  PAYMENT_ID,
  refund,
  session,
  stripeEvent,
  type Harness,
  type HarnessOptions,
} from "./support.js";

const paid = (overrides: Record<string, unknown> = {}) =>
  stripeEvent("checkout.session.completed", session(overrides));
const refunded = (overrides: Record<string, unknown> = {}) => stripeEvent("charge.refunded", charge(overrides));
const unrelated = (index: number) => refunded({ id: `ch_other_${index}`, payment_intent: `pi_other_${index}` });
const THIS_PAYMENT = { paymentIntentId: PAYMENT_ID, chargeId: CHARGE_ID };

/** Asks "may play" after every single port call, and keeps the answers. */
function watched(options: Pick<HarnessOptions, "wrapOrders" | "processor"> = {}) {
  const answers: { after: string; playable: boolean }[] = [];
  const look = async (after: string): Promise<void> => {
    answers.push({ after, playable: await h.playable() });
  };
  const h: Harness = harness({
    processor: options.processor,
    wrapInbox: (inbox) => observe(inbox, look),
    wrapOrders: (orders) => observe(options.wrapOrders?.(orders) ?? orders, look),
  });
  return { h, answers, everPlayable: () => answers.some(({ playable }) => playable) };
}

const failing = (kind: OrderCommand["kind"], isDown: () => boolean): HarnessOptions["wrapOrders"] =>
  (orders) => ({
    apply: async (command) => {
      if (isDown() && command.kind === kind) throw new Error("ledger down");
      return orders.apply(command);
    },
  });

describe("a card is off from the moment the refund is acknowledged", () => {
  it.each([
    ["refund.created", refund({ status: "pending" })],
    ["refund.updated", refund()],
    ["refund.failed", refund({ status: "failed" })],
    ["charge.refunded", charge()],
    ["charge.dispute.created", dispute()],
    ["charge.dispute.created", dispute({ status: "warning_needs_response" })],
    ["charge.dispute.updated", dispute({ status: "under_review" })],
    ["charge.dispute.updated", dispute({ status: "warning_under_review" })],
    ["charge.dispute.closed", dispute({ status: "won" })],
  ])("before anything has processed a %s", async (type, object) => {
    const h = harness();
    await h.deliver(paid());
    await h.processor.drain();
    expect(await h.playable()).toBe(true);
    expect(await h.deliver(stripeEvent(type, object))).toEqual({ status: 200, code: "stored" });
    expect(await h.playable()).toBe(false);
  });

  it("when ten other refunds and then the payment are processed around it", async () => {
    const { h, everPlayable, answers } = watched();
    for (let index = 0; index < 10; index++) await h.deliver(unrelated(index));
    await h.deliver(refunded());
    await h.deliver(paid());
    await h.processor.drain();
    expect(h.orders.orderStatus(ORDER_ID)).toBe("paid");
    expect(answers.length).toBeGreaterThan(50);
    expect(everPlayable()).toBe(false);
  });

  it("when the worker that claimed the refund dies and another takes the payment", async () => {
    const { h, everPlayable } = watched();
    await h.deliver(refunded());
    await h.inbox.claim({ lane: "restricting", limit: 10, leaseMs: 60_000 });
    await h.deliver(paid());
    const second = new StripeInboxProcessor({ inbox: h.inbox, orders: h.orders, stripe: h.stripe });
    await second.drain();
    expect(h.orders.orderStatus(ORDER_ID)).toBe("paid");
    for (const elapsed of [0, 1, 59_998, 1]) {
      h.clock.advance(elapsed);
      expect(await h.playable()).toBe(false);
    }
    await h.processor.drain();
    expect(h.kinds()).toEqual(["mark_paid", "withdraw_playback", "record_refund_total"]);
    expect(everPlayable()).toBe(false);
  });

  it("when the withdrawal keeps failing while the payment goes through", async () => {
    let down = true;
    const { h, everPlayable } = watched({ wrapOrders: failing("withdraw_playback", () => down) });
    await h.deliver(refunded());
    await h.deliver(paid());
    for (let tries = 0; tries < 5; tries++) {
      await h.processor.drain();
      h.clock.advance(45_000);
    }
    expect(h.kinds()).toEqual(["mark_paid"]);
    down = false;
    await h.processor.drain();
    expect(h.kinds()).toEqual(["mark_paid", "withdraw_playback", "record_refund_total"]);
    expect(everPlayable()).toBe(false);
  });

  it("when the inbox cannot hand out refunds and the payment goes through", async () => {
    const h = harness({
      wrapInbox: (inbox) => {
        const claim = inbox.claim.bind(inbox);
        return Object.assign(Object.create(inbox) as typeof inbox, {
          claim: (request: Parameters<typeof claim>[0]) =>
            request.lane === "restricting" ? Promise.reject(new Error()) : claim(request),
        });
      },
    });
    await h.deliver(refunded());
    await h.deliver(paid());
    await expect(h.processor.drain()).rejects.toThrow();
    expect(h.orders.orderStatus(ORDER_ID)).toBe("paid");
    expect(await h.playable()).toBe(false);
  });

  it("through every step of the handover from pending to permanent", async () => {
    const { h, answers } = watched();
    await h.deliver(paid());
    await h.processor.drain();
    expect(answers.at(-1)).toMatchObject({ playable: true });
    const before = answers.length;
    await h.deliver(refunded());
    expect(h.restrictions.holdsOn(THIS_PAYMENT, "pending")).toEqual(["refund"]);
    expect(h.restrictions.holdsOn(THIS_PAYMENT, "permanent")).toEqual([]);
    await h.processor.drain();
    expect(h.restrictions.holdsOn(THIS_PAYMENT, "pending")).toEqual([]);
    expect(h.restrictions.holdsOn(THIS_PAYMENT, "permanent")).toEqual(["refund"]);
    const seen = answers.slice(before);
    expect(seen.map(({ after }) => after)).toEqual(
      expect.arrayContaining(["insertIfNew", "claim", "apply", "moveToAccounting", "complete"]),
    );
    expect(seen.filter(({ playable }) => playable)).toEqual([]);
  });

  it("keeps the pending restriction until the permanent one is in, however long that takes", async () => {
    const h = harness({ wrapOrders: failing("withdraw_playback", () => true) });
    await h.deliver(refunded());
    for (let tries = 0; tries < 20; tries++) {
      await h.processor.drain();
      h.clock.advance(60_000);
    }
    expect(h.restrictions.holdsOn(THIS_PAYMENT, "pending")).toEqual(["refund"]);
  });

  it("only if the delivery was acknowledged: a failed store leaves neither row nor restriction", async () => {
    const h = harness({
      wrapInbox: (inbox) =>
        Object.assign(Object.create(inbox) as typeof inbox, { insertIfNew: () => Promise.reject(new Error()) }),
    });
    expect((await h.deliver(refunded())).status).toBe(500);
    expect(h.inbox.all()).toEqual([]);
    expect(h.restrictions.holdsOn(THIS_PAYMENT)).toEqual([]);
  });

  const establishing = [
    ["refund.created", refund({ status: "pending" }), "refund"],
    ["refund.updated", refund(), "refund"],
    ["refund.failed", refund({ status: "failed" }), "refund"],
    ["charge.refunded", charge(), "refund"],
    ["charge.dispute.created", dispute({ status: "warning_needs_response" }), "inquiry"],
    ["charge.dispute.created", dispute(), "dispute"],
    ["charge.dispute.updated", dispute({ status: "warning_under_review" }), "inquiry"],
    ["charge.dispute.closed", dispute({ status: "won" }), "dispute"],
  ] as const;

  /** An adapter that commits the row, then fails on the restriction, and calls every repeat a duplicate. */
  function halfStored(failures: number) {
    return (inbox: WebhookInbox): WebhookInbox =>
      Object.assign(Object.create(inbox) as WebhookInbox, {
        insertIfNew: async (event: Parameters<WebhookInbox["insertIfNew"]>[0]) => {
          const stored = await inbox.insertIfNew(event, null);
          if (stored === "inserted" && failures-- > 0) throw new Error("restriction not written");
          return stored;
        },
      });
  }

  it.each(establishing)(
    "once a delivery is acknowledged, even if the row went in without its hold: %s (%#)",
    async (type, object, hold) => {
      for (const paidFirst of [true, false]) {
        // One payment and one refund, and only the refund can fail.
        const h = harness({ wrapInbox: halfStored(paidFirst ? 2 : 1) });
        const event = stripeEvent(type, object);
        const payment = paid();
        if (paidFirst) {
          expect((await h.deliver(payment)).status).toBe(500);
          expect((await h.deliver(payment)).code).toBe("duplicate");
          await h.processor.drain();
          expect(await h.playable()).toBe(true);
        }
        expect(await h.deliver(event)).toEqual({ status: 500, code: "not_stored" });
        expect(h.inbox.get(event.id)?.status).toBe("waiting");
        expect(h.restrictions.holdsOn(THIS_PAYMENT)).toEqual([]);

        expect(await h.deliver(event)).toEqual({ status: 200, code: "duplicate" });
        expect(h.restrictions.holdsOn(THIS_PAYMENT, "pending")).toEqual([hold]);
        expect(await h.playable()).toBe(false);

        if (!paidFirst) await h.deliver(payment);
        await h.processor.drain();
        expect(h.orders.orderStatus(ORDER_ID)).toBe("paid");
        expect(await h.playable()).toBe(false);
        expect(h.restrictions.holdsOn(THIS_PAYMENT, "pending")).toEqual([]);
        expect(h.restrictions.holdsOn(THIS_PAYMENT, "permanent")).toEqual([hold]);
      }
    },
  );

  it("on the first delivery too, if the adapter forgot the hold and did not say so", async () => {
    const h = harness({ wrapInbox: halfStored(0) });
    await h.deliver(paid());
    await h.processor.drain();
    expect(await h.deliver(refunded())).toEqual({ status: 200, code: "stored" });
    expect(await h.playable()).toBe(false);
  });

  it("or it is not acknowledged: every delivery fails until the hold is in", async () => {
    let down = true;
    const h = harness({
      wrapInbox: (inbox) =>
        Object.assign(Object.create(halfStored(1)(inbox)) as WebhookInbox, {
          ensurePending: async (pending: Parameters<WebhookInbox["ensurePending"]>[0]) => {
            if (down) throw new Error("restriction not written");
            await inbox.ensurePending(pending);
          },
        }),
    });
    const event = refunded();
    for (let tries = 0; tries < 3; tries++) {
      expect(await h.deliver(event)).toEqual({ status: 500, code: "not_stored" });
    }
    down = false;
    expect(await h.deliver(event)).toEqual({ status: 200, code: "duplicate" });
    expect(h.restrictions.holdsOn(THIS_PAYMENT, "pending")).toEqual(["refund"]);
  });

  it.each(establishing)(
    "or nothing is stored: the in-memory inbox keeps no row when the hold fails: %s (%#)",
    async (type, object, hold) => {
      const h = harness();
      await h.deliver(paid());
      await h.processor.drain();
      const addPending = h.restrictions.addPending.bind(h.restrictions);
      h.restrictions.addPending = () => {
        h.restrictions.addPending = addPending;
        throw new Error("restriction not written");
      };
      const event = stripeEvent(type, object);
      expect(await h.deliver(event)).toEqual({ status: 500, code: "not_stored" });
      expect(h.inbox.get(event.id)).toBeUndefined();
      expect(h.restrictions.holdsOn(THIS_PAYMENT)).toEqual([]);

      expect(await h.deliver(event)).toEqual({ status: 200, code: "stored" });
      expect(h.restrictions.holdsOn(THIS_PAYMENT, "pending")).toEqual([hold]);
      expect(await h.playable()).toBe(false);
    },
  );

  it.each([
    ["a refund", refund()],
    ["a refund that names only a charge", refund({ payment_intent: null })],
  ])("and is not handed over before the permanent restriction of %s is really there", async (_, object) => {
    let lying = false;
    const h = harness({
      wrapOrders: (orders) => ({
        apply: async (command) =>
          lying && command.kind === "withdraw_playback" ? { outcome: "applied" } : orders.apply(command),
      }),
    });
    await h.deliver(paid());
    await h.processor.drain();
    for (const earlier of [false, true]) {
      // The second time round the payment has a permanent restriction, but from another event.
      const event = stripeEvent("refund.updated", object);
      lying = true;
      await h.deliver(event);
      expect(await h.processor.drain()).toMatchObject({ processed: 0, leaseLost: 1 });
      expect(h.inbox.get(event.id)).toMatchObject({ lane: "restricting", status: "leased" });
      expect(h.restrictions.holdsOn(THIS_PAYMENT, "pending")).toEqual(["refund"]);
      expect(h.restrictions.holdsOn(THIS_PAYMENT, "permanent")).toEqual(earlier ? ["refund"] : []);
      expect(await h.playable()).toBe(false);
      lying = false;
      h.clock.advance(60_000);
      expect(await h.processor.drain()).toMatchObject({ leaseLost: 0 });
      expect(h.inbox.get(event.id)?.lane).toBe("accounting");
      expect(h.restrictions.holdsOn(THIS_PAYMENT, "pending")).toEqual([]);
    }
  });

  it("also when another event already has a permanent hold on the payment", async () => {
    const h = harness({ wrapInbox: halfStored(2) });
    const [first, second] = [refunded(), stripeEvent("charge.dispute.created", dispute())];
    await h.deliver(first);
    await h.deliver(first);
    await h.processor.drain();
    expect(h.restrictions.holdsOn(THIS_PAYMENT, "permanent")).toEqual(["refund"]);
    expect((await h.deliver(second)).status).toBe(500);
    expect((await h.deliver(second)).status).toBe(200);
    expect(h.restrictions.holdsOn(THIS_PAYMENT, "pending")).toEqual(["dispute"]);
  });

  it("and leaves no pending hold behind when the handover fails halfway", async () => {
    const h = harness();
    await h.deliver(refunded());
    const dropPending = h.restrictions.dropPending.bind(h.restrictions);
    h.restrictions.dropPending = () => {
      h.restrictions.dropPending = dropPending;
      throw new Error("restriction not dropped");
    };
    await expect(h.processor.drain()).rejects.toThrow();
    expect(h.restrictions.holdsOn(THIS_PAYMENT)).toEqual(["refund"]);
    h.clock.advance(60_000);
    expect(await h.processor.drain()).toMatchObject({ processed: 1 });
    expect(h.restrictions.holdsOn(THIS_PAYMENT, "pending")).toEqual([]);
    expect(h.restrictions.holdsOn(THIS_PAYMENT, "permanent")).toEqual(["refund"]);
  });

  it("keeps each hold under its own event id", () => {
    const restrictions = new InMemoryRestrictions();
    restrictions.addPermanent({ eventId: "evt_1", ...THIS_PAYMENT, hold: "refund" });
    expect(["evt_1", "evt_2"].map((id) => restrictions.isPermanent(id))).toEqual([true, false]);
  });

  it("does not set the pending restriction again when the event is delivered again", async () => {
    const h = harness();
    const event = refunded();
    await h.deliver(event);
    await h.processor.drain();
    expect(await h.deliver(event)).toMatchObject({ code: "duplicate" });
    expect(h.restrictions.holdsOn(THIS_PAYMENT, "pending")).toEqual([]);
  });

  it("does not touch the cards of other payments", async () => {
    const h = harness();
    await h.deliver(paid());
    for (let index = 0; index < 3; index++) await h.deliver(unrelated(index));
    await h.processor.drain();
    expect(await h.playable()).toBe(true);
  });

  it("does not let an order play or print before it is paid, or after it was closed", async () => {
    const h = harness();
    expect(await h.playable()).toBe(false);
    expect(await h.playable("ord_missing")).toBe(false);
    await h.deliver(paid());
    await h.processor.drain();
    h.orders.closeOrder(ORDER_ID);
    expect(await h.playable()).toBe(false);
  });
});

describe("refunds and disputes that name only a charge", () => {
  const byCharge = [
    ["refund.created", refund({ payment_intent: null })],
    ["charge.refunded", charge({ payment_intent: null })],
    ["charge.dispute.created", dispute({ payment_intent: null })],
    ["charge.dispute.closed", dispute({ payment_intent: null, status: "won" })],
  ] as const;

  it.each(byCharge)("hold a paid card at once: %s", async (type, object) => {
    const h = harness();
    await h.deliver(paid());
    await h.processor.drain();
    await h.deliver(stripeEvent(type, object));
    expect(await h.playable()).toBe(false);
    expect((await h.processor.drain()).needsReview).toMatchObject([{ reason: "missing_payment_intent" }]);
    expect(await h.playable()).toBe(false);
    expect(h.orders.applied[1]).toMatchObject({ paymentIntentId: null, chargeId: CHARGE_ID });
    expect(h.orders.unmatched()).toEqual([]);
  });

  it.each(byCharge)("hold a card that is paid later: %s", async (type, object) => {
    const { h, everPlayable } = watched();
    await h.deliver(stripeEvent(type, object));
    await h.processor.drain();
    await h.deliver(paid());
    await h.processor.drain();
    expect(h.orders.orderStatus(ORDER_ID)).toBe("paid");
    expect(everPlayable()).toBe(false);
  });

  it("go to a person, and hold nothing, when they name neither", async () => {
    const h = harness();
    await h.deliver(paid());
    const event = stripeEvent("refund.updated", refund({ payment_intent: null, charge: null }));
    await h.deliver(event);
    expect((await h.processor.drain()).needsReview).toEqual([
      { eventId: event.id, reason: "no_payment_reference", hold: null },
    ]);
    expect(h.kinds()).toEqual(["mark_paid"]);
    expect(await h.playable()).toBe(true);
  });

  it("match on either id, and never on a missing one", () => {
    const ids = (paymentIntentId: string | null, chargeId: string | null) => ({ paymentIntentId, chargeId });
    expect(samePayment(ids("pi_1", null), ids("pi_1", "ch_1"))).toBe(true);
    expect(samePayment(ids(null, "ch_1"), ids("pi_1", "ch_1"))).toBe(true);
    expect(samePayment(ids("pi_2", "ch_1"), ids("pi_1", "ch_1"))).toBe(true);
    expect(samePayment(ids("pi_1", "ch_2"), ids("pi_1", "ch_1"))).toBe(true);
    expect(samePayment(ids(null, null), ids(null, null))).toBe(false);
    expect(samePayment(ids(null, "ch_2"), ids("pi_1", "ch_1"))).toBe(false);
  });

  it("contradict a payment when either id is another one, and not when one is missing", () => {
    const ids = (paymentIntentId: string | null, chargeId: string | null) => ({ paymentIntentId, chargeId });
    const payment = ids("pi_1", "ch_1");
    for (const other of [ids("pi_1", "ch_2"), ids("pi_2", "ch_1"), ids("pi_2", "ch_2"), ids(null, "ch_2")]) {
      expect(contradicts(other, payment)).toBe(true);
      expect(contradicts(payment, other)).toBe(true);
    }
    for (const other of [payment, ids("pi_1", null), ids(null, "ch_1"), ids(null, null)]) {
      expect(contradicts(other, payment)).toBe(false);
      expect(contradicts(payment, other)).toBe(false);
    }
  });
});

describe("refunds and disputes that are only partly readable", () => {
  it.each([
    ["an unreadable amount", "charge.refunded", charge({ amount_refunded: "all of it" })],
    ["no status field", "refund.updated", refund({ status: undefined })],
    ["an unreadable reason", "charge.dispute.created", dispute({ reason: 7 })],
    ["another API version", "charge.dispute.created", dispute({ currency: undefined, balance: { currency: "usd" } })],
    ["no dispute status", "charge.dispute.created", dispute({ status: undefined })],
    ["no amount of the charge itself", "charge.refunded", charge({ amount: undefined })],
    ["a charge that says it is a refund", "charge.refunded", charge({ object: "refund" })],
    ["a refund that does not say what it is", "refund.updated", refund({ object: undefined })],
    ["a refund that says it is a charge", "refund.updated", refund({ object: "charge" })],
    ["a dispute that says it is a charge", "charge.dispute.created", dispute({ object: "charge" })],
  ])("still hold the card with %s", async (_, type, object) => {
    const h = harness();
    await h.deliver(paid());
    await h.processor.drain();
    const event = stripeEvent(type, object, { api_version: "2031-01-01.future" });
    expect(await h.deliver(event)).toEqual({ status: 200, code: "stored" });
    expect(await h.playable()).toBe(false);
    expect((await h.processor.drain()).needsReview).toMatchObject([{ reason: "unreadable_details" }]);
    expect(h.kinds()).toEqual(["mark_paid", "withdraw_playback"]);
    expect(await h.playable()).toBe(false);
  });

  it("hold the card by charge when the payment intent is unreadable, and the other way round", async () => {
    for (const object of [refund({ payment_intent: { id: PAYMENT_ID } }), refund({ charge: { id: CHARGE_ID } })]) {
      const h = harness();
      await h.deliver(paid());
      await h.processor.drain();
      expect((await h.deliver(stripeEvent("refund.updated", object))).status).toBe(200);
      expect(await h.playable()).toBe(false);
    }
  });

  it("are left with Stripe to send again when no payment can be read", async () => {
    for (const object of [
      refund({ payment_intent: 1, charge: 2 }),
      refund({ payment_intent: null, charge: 2 }),
      refund({ payment_intent: undefined, charge: null }),
    ]) {
      const h = harness();
      expect(await h.deliver(stripeEvent("refund.updated", object))).toEqual({
        status: 500,
        code: "unexpected_event_shape",
      });
      expect(h.inbox.all()).toEqual([]);
    }
  });
});

describe("the kind of hold", () => {
  const holdOf = (type: string, object: Record<string, unknown>) =>
    restrictionOf(toInboxEvent(stripeEvent(type, object)) as HandledEvent)?.hold;

  it("tells a refund, a bank inquiry and a formal dispute apart", () => {
    expect(holdOf("charge.refunded", charge())).toBe("refund");
    expect(holdOf("refund.created", refund())).toBe("refund");
    for (const status of ["warning_needs_response", "warning_under_review", "warning_closed"]) {
      expect(holdOf("charge.dispute.created", dispute({ status }))).toBe("inquiry");
    }
    for (const status of ["needs_response", "under_review", "won", "lost", "prevented", "new_status", 7]) {
      expect(holdOf("charge.dispute.created", dispute({ status }))).toBe("dispute");
    }
  });

  it.each([
    ["an unreadable reason", { reason: 7 }],
    ["no currency", { currency: undefined }],
    ["an unreadable amount", { amount: "all of it" }],
    ["an unreadable id", { id: null }],
    ["no payment intent as well", { currency: undefined, payment_intent: null }],
  ])("is still an inquiry with %s", async (_, overrides) => {
    for (const [type, status] of [
      ["charge.dispute.created", "warning_needs_response"],
      ["charge.dispute.closed", "warning_closed"],
    ] as const) {
      const h = harness();
      await h.deliver(paid());
      await h.processor.drain();
      const event = stripeEvent(type, dispute({ status, ...overrides }));
      await h.deliver(event);
      expect(h.restrictions.holdsOn(THIS_PAYMENT, "pending")).toEqual(["inquiry"]);
      expect((await h.processor.drain()).needsReview).toEqual([
        { eventId: event.id, reason: "unreadable_details", hold: "inquiry" },
      ]);
      expect(h.inbox.get(event.id)).toMatchObject({ note: "unreadable_details", hold: "inquiry" });
      expect(h.restrictions.holdsOn(THIS_PAYMENT, "permanent")).toEqual(["inquiry"]);
      expect(await h.playable()).toBe(false);
    }
  });

  it("keeps every kind that applies to a payment", async () => {
    const h = harness();
    await h.deliver(stripeEvent("charge.dispute.created", dispute({ status: "warning_needs_response" })));
    await h.deliver(stripeEvent("charge.dispute.closed", dispute({ status: "lost" })));
    await h.deliver(refunded());
    expect(h.restrictions.holdsOn(THIS_PAYMENT)).toEqual(["dispute", "inquiry", "refund"]);
    await h.processor.drain();
    expect(h.restrictions.holdsOn(THIS_PAYMENT, "permanent")).toEqual(["dispute", "inquiry", "refund"]);
  });

  it("is absent from a payment", () => {
    expect(restrictionOf(toInboxEvent(paid()) as HandledEvent)).toBeNull();
  });
});
