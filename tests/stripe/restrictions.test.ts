import { describe, expect, it } from "vitest";
import {
  InMemoryRestrictions,
  restrictionOf,
  contradicts,
  samePayment,
  sameRestriction,
  StripeInboxProcessor,
  toInboxEvent,
  type HandledEvent,
  type InboxEvent,
  type OrderCommand,
  type PaymentReference,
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
  type StripeEventJson,
} from "./support.js";

const paid = (overrides: Record<string, unknown> = {}) =>
  stripeEvent("checkout.session.completed", session(overrides));
const refunded = (overrides: Record<string, unknown> = {}) => stripeEvent("charge.refunded", charge(overrides));
const unrelated = (index: number) => refunded({ id: `ch_other_${index}`, payment_intent: `pi_other_${index}` });
const THIS_PAYMENT = { paymentIntentId: PAYMENT_ID, chargeId: CHARGE_ID };
const OTHER = { paymentIntentId: "pi_200", chargeId: "ch_200" };
const NEITHER = { paymentIntentId: null, chargeId: null };

/** The same event id about another payment. Stripe does not send that, so no card may depend on it. */
function contradicting(event: StripeEventJson, { paymentIntentId, chargeId }: PaymentReference = OTHER) {
  const { object } = event.data;
  const charge = object["object"] === "charge" ? { id: chargeId } : { charge: chargeId };
  return { ...event, data: { object: { ...object, payment_intent: paymentIntentId, ...charge } } };
}

/** The next write of a hold or a row fails, before it takes effect or after. */
function failOnce(h: Harness, write: "hold" | "row", takesEffect: boolean): void {
  const target: object = write === "hold" ? h.restrictions : (Reflect.get(h.inbox, "rows") as object);
  const method = write === "hold" ? "addPending" : "set";
  const original = Reflect.get(target, method) as (...args: unknown[]) => unknown;
  Object.assign(target, {
    [method]: (...args: unknown[]) => {
      Object.assign(target, { [method]: original });
      if (takesEffect) original.apply(target, args);
      throw new Error("not written");
    },
  });
}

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
          ensurePending: async (...args: Parameters<WebhookInbox["ensurePending"]>) => {
            if (down) throw new Error("restriction not written");
            await inbox.ensurePending(...args);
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
    "or nothing is stored: the in-memory inbox writes the row and the hold, or neither: %s (%#)",
    async (type, object, hold) => {
      for (const [write, takesEffect] of [
        ["hold", false],
        ["hold", true],
        ["row", false],
        ["row", true],
      ] as const) {
        const h = harness();
        await h.deliver(paid());
        await h.processor.drain();
        failOnce(h, write, takesEffect);
        const event = stripeEvent(type, object);
        expect(await h.deliver(event)).toEqual({ status: 500, code: "not_stored" });
        expect(h.inbox.get(event.id)).toBeUndefined();
        expect(h.restrictions.holdsOn(THIS_PAYMENT)).toEqual([]);

        expect(await h.deliver(event)).toEqual({ status: 200, code: "stored" });
        expect(h.restrictions.holdsOn(THIS_PAYMENT, "pending")).toEqual([hold]);
        expect(await h.playable()).toBe(false);
      }
    },
  );

  it("or nothing is stored, wherever the event stops being readable", async () => {
    const source = harness();
    const delivery = refunded();
    await source.deliver(delivery);
    const event = source.inbox.get(delivery.id)?.event;
    const restriction = { eventId: delivery.id, ...THIS_PAYMENT, hold: "refund" as const };
    const outcomes = new Set<string>();
    for (let readable = 0; readable < 8; readable++) {
      const h = harness();
      let left = readable;
      const fading = Object.defineProperty({ ...event }, "eventId", {
        enumerable: true,
        get: () => {
          if (left-- === 0) throw new Error("gone");
          return delivery.id;
        },
      }) as InboxEvent;
      const outcome = await h.inbox.insertIfNew(fading, restriction).catch(() => "failed");
      outcomes.add(outcome);
      expect(h.inbox.get(delivery.id) !== undefined).toBe(outcome === "inserted");
      expect(h.restrictions.holdsOn(THIS_PAYMENT)).toEqual(outcome === "inserted" ? ["refund"] : []);
    }
    expect(outcomes).toEqual(new Set(["failed", "inserted"]));
  });

  it("and a failed write takes away no hold that was there before", async () => {
    const h = harness();
    const event = refunded();
    h.restrictions.addPending({ eventId: event.id, ...THIS_PAYMENT, hold: "refund" });
    failOnce(h, "row", false);
    expect((await h.deliver(event)).status).toBe(500);
    expect(h.restrictions.holdsOn(THIS_PAYMENT, "pending")).toEqual(["refund"]);
  });

  it.each(establishing)(
    "and a delivery that names another payment under the same id changes nothing: %s (%#)",
    async (type, object, hold) => {
      const h = harness();
      await h.deliver(paid());
      await h.processor.drain();
      const event = stripeEvent(type, object);
      expect((await h.deliver(event)).code).toBe("stored");
      for (const references of [OTHER, { ...OTHER, paymentIntentId: null }, { ...OTHER, chargeId: null }, NEITHER]) {
        expect(await h.deliver(contradicting(event, references))).toEqual({ status: 200, code: "duplicate" });
        expect(await h.playable()).toBe(false);
        expect(h.restrictions.holdsOn(THIS_PAYMENT, "pending")).toEqual([hold]);
        expect(h.restrictions.holdsOn(OTHER)).toEqual([]);
      }
      await h.processor.drain();
      expect(await h.deliver(contradicting(event))).toEqual({ status: 200, code: "duplicate" });
      expect(await h.playable()).toBe(false);
      expect(h.restrictions.holdsOn(THIS_PAYMENT, "permanent")).toEqual([hold]);
      expect(h.restrictions.holdsOn(THIS_PAYMENT, "pending")).toEqual([]);
      expect(h.restrictions.holdsOn(OTHER)).toEqual([]);
    },
  );

  it.each(establishing)(
    "and a lost hold comes back for the payment in the stored event, whatever the delivery says: %s (%#)",
    async (type, object, hold) => {
      const event = stripeEvent(type, object);
      for (const again of [
        contradicting(event),
        contradicting(event, { ...OTHER, paymentIntentId: null }),
        contradicting(event, NEITHER),
        // A type we ignore, and a payment. Neither calls for a hold, but the stored event does.
        { ...event, type: "customer.created" },
        { ...paid(), id: event.id },
      ]) {
        const h = harness({ wrapInbox: halfStored(2) });
        const payment = paid();
        await h.deliver(payment);
        await h.deliver(payment);
        await h.processor.drain();
        expect((await h.deliver(event)).status).toBe(500);
        expect(await h.playable()).toBe(true);
        expect(await h.deliver(again)).toEqual({ status: 200, code: "duplicate" });
        expect(await h.playable()).toBe(false);
        expect(h.restrictions.holdsOn(THIS_PAYMENT, "pending")).toEqual([hold]);
        expect(h.restrictions.holdsOn(OTHER)).toEqual([]);
      }
    },
  );

  it("and an event that an earlier release ignored takes the card off when it comes again", async () => {
    const h = harness();
    await h.deliver(paid());
    await h.processor.drain();
    const event = refunded();
    const { id: eventId, type, created: createdAt } = event;
    const base = { eventId, type, createdAt, livemode: false, apiVersion: "pinned" as const };
    await h.inbox.insertIfNew({ ...base, handled: false }, null);
    for (const delivery of [event, contradicting(event)]) {
      expect(await h.deliver(delivery)).toEqual({ status: 200, code: "duplicate" });
      expect(await h.playable()).toBe(false);
    }
  });

  it("and so does one that named no payment the first time, also once it is processed", async () => {
    const h = harness();
    await h.deliver(paid());
    await h.processor.drain();
    const event = stripeEvent("refund.created", refund({ payment_intent: null, charge: null }));
    await h.deliver(event);
    await h.deliver(contradicting(event, THIS_PAYMENT));
    expect(await h.playable()).toBe(false);
    expect(await h.processor.drain()).toMatchObject({ needsReview: [{ reason: "no_payment_reference" }] });
    expect(await h.playable()).toBe(false);
  });

  it("but no hold is set for an event that is not stored", async () => {
    const h = harness();
    const restriction = { eventId: "evt_1", ...THIS_PAYMENT, hold: "refund" as const };
    await expect(h.inbox.ensurePending("evt_1", restriction)).rejects.toThrow();
    expect(h.restrictions.holdsOn(THIS_PAYMENT)).toEqual([]);
  });

  it.each([
    ["a payment", paid()],
    ["a refund", refunded()],
  ])("and %s that the store did not keep is not acknowledged, whatever the store says", async (_, event) => {
    let lying = true;
    const h = harness({
      wrapInbox: (inbox) =>
        Object.assign(Object.create(inbox) as WebhookInbox, {
          insertIfNew: async (...args: Parameters<WebhookInbox["insertIfNew"]>) =>
            lying ? "inserted" : inbox.insertIfNew(...args),
        }),
    });
    expect(await h.deliver(event)).toEqual({ status: 500, code: "not_stored" });
    lying = false;
    expect(await h.deliver(event)).toEqual({ status: 200, code: "stored" });
  });

  it("and a permanent hold never moves to another payment", () => {
    const restrictions = new InMemoryRestrictions();
    const restriction = { eventId: "evt_1", ...THIS_PAYMENT, hold: "refund" as const };
    restrictions.addPermanent(restriction);
    // From a worker that is late, and was given something else than what is stored.
    restrictions.addPermanent({ ...restriction, ...OTHER });
    expect(restrictions.holdsOn(THIS_PAYMENT, "permanent")).toEqual(["refund"]);
    expect(restrictions.isPermanent(restriction)).toBe(true);
    expect(restrictions.holdsOn(OTHER)).toEqual([]);
  });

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

  it.each([
    ["another payment", OTHER],
    ["another payment intent", { ...THIS_PAYMENT, paymentIntentId: OTHER.paymentIntentId }],
    ["another charge", { ...THIS_PAYMENT, chargeId: OTHER.chargeId }],
    ["the charge alone", { ...THIS_PAYMENT, paymentIntentId: null }],
    ["the payment intent alone", { ...THIS_PAYMENT, chargeId: null }],
    ["no payment", { paymentIntentId: null, chargeId: null }],
  ])("and is not handed over when the worker was given %s", async (_, references) => {
    for (const paidFirst of [true, false]) {
      let altered = true;
      const h = harness({
        wrapInbox: (inbox) =>
          Object.assign(Object.create(inbox) as WebhookInbox, {
            claim: async (request: Parameters<WebhookInbox["claim"]>[0]) => {
              const batch = await inbox.claim(request);
              if (!altered || request.lane !== "restricting") return batch;
              return batch.map((claimed) => {
                const facts = { ...claimed.event.facts, ...references } as HandledEvent["facts"];
                return { ...claimed, event: { ...claimed.event, facts } };
              });
            },
          }),
      });
      if (paidFirst) await h.deliver(paid());
      await h.processor.drain();
      const event = stripeEvent("refund.created", refund());
      await h.deliver(event);
      expect(await h.processor.drain()).toMatchObject({ processed: 0, leaseLost: 1 });
      expect(h.inbox.get(event.id)).toMatchObject({ lane: "restricting", status: "leased" });
      expect(h.restrictions.holdsOn(THIS_PAYMENT, "pending")).toEqual(["refund"]);

      // The permanent one is of this event, but not for this payment. So a lost hold still comes back.
      h.restrictions.dropPending(event.id);
      expect((await h.deliver(event)).code).toBe("duplicate");
      expect(h.restrictions.holdsOn(THIS_PAYMENT, "pending")).toEqual(["refund"]);

      altered = false;
      if (!paidFirst) await h.deliver(paid());
      h.clock.advance(60_000);
      await h.processor.drain();
      expect(h.orders.orderStatus(ORDER_ID)).toBe("paid");
      expect(await h.playable()).toBe(false);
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
    const restriction = { eventId: "evt_1", ...THIS_PAYMENT, hold: "refund" as const };
    restrictions.addPermanent(restriction);
    expect(restrictions.isPermanent(restriction)).toBe(true);
    expect(restrictions.isPermanent({ ...restriction, eventId: "evt_2" })).toBe(false);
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
    // Left out altogether, which says no more than null does.
    ["refund.updated", refund({ payment_intent: undefined })],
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

  it("are the same restriction only with the same event and both ids", () => {
    const all = ["evt_1", "evt_2"].flatMap((eventId) =>
      ["pi_1", "pi_2", null].flatMap((paymentIntentId) =>
        ["ch_1", "ch_2", null].map((chargeId) => ({ eventId, paymentIntentId, chargeId, hold: "refund" as const })),
      ),
    );
    for (const [i, a] of all.entries()) {
      for (const [j, b] of all.entries()) expect(sameRestriction(a, { ...b, hold: "dispute" })).toBe(i === j);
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

  it.each([
    ["refund total", "charge.refunded", charge, "id"],
    ["refund", "refund.updated", refund, "charge"],
    ["dispute", "charge.dispute.updated", dispute, "charge"],
  ] as const)("hold the card by one id when the other in a %s is unreadable, and book nothing", async (...row) => {
    const [, type, of, chargeField] = row;
    // Neither an id nor the word that there is none. So each may be the name of another payment.
    for (const unreadable of [{}, { id: null }, { id: "ch 200" }, { object: "charge", charge: "ch_200" }, [], 7, ""]) {
      for (const field of ["payment_intent", chargeField]) {
        const h = harness();
        await h.deliver(paid());
        await h.processor.drain();
        const event = stripeEvent(type, of({ [field]: unreadable }));
        expect(await h.deliver(event)).toEqual({ status: 200, code: "stored" });
        expect(await h.playable()).toBe(false);
        expect((await h.processor.drain()).needsReview).toMatchObject([
          { eventId: event.id, reason: "unreadable_details" },
        ]);
        expect(h.kinds()).toEqual(["mark_paid", "withdraw_playback"]);
        expect(await h.playable()).toBe(false);
      }
    }
  });

  it("are left with Stripe to send again when no payment can be read", async () => {
    for (const object of [
      refund({ payment_intent: 1, charge: 2 }),
      refund({ payment_intent: null, charge: 2 }),
      refund({ payment_intent: null, charge: { object: "charge" } }),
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
