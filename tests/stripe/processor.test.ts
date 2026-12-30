import { describe, expect, it, vi } from "vitest";
import {
  disputeSupersedes,
  DrainIncompleteError,
  planCommands,
  refundSupersedes,
  StripeInboxProcessor,
  toInboxEvent,
  type ClaimedEvent,
  type HandledEvent,
  type OrderCommand,
  type OrderCommands,
  type WebhookInbox,
} from "../../src/stripe/index.js";
import {
  charge,
  dispute,
  harness,
  ORDER_ID,
  PAYMENT_ID,
  refund,
  session,
  START_SECONDS,
  stripeEvent,
  TOTAL,
  type StripeEventJson,
} from "./support.js";

const completed = (overrides: Record<string, unknown> = {}) =>
  stripeEvent("checkout.session.completed", session(overrides));
const asyncSucceeded = () => stripeEvent("checkout.session.async_payment_succeeded", session());
const asyncFailed = () =>
  stripeEvent("checkout.session.async_payment_failed", session({ payment_status: "unpaid" }));
const refunded = (overrides: Record<string, unknown> = {}) => stripeEvent("charge.refunded", charge(overrides));

type Harness = ReturnType<typeof harness>;
const paidCount = (h: Harness) => h.kinds().filter((kind) => kind === "mark_paid").length;

/** Wraps a port so that `before` can delay or fail a call. */
function intercept(before: (command: OrderCommand) => Promise<void> | void) {
  return (orders: OrderCommands): OrderCommands => ({
    getCheckoutOrder: (orderId) => orders.getCheckoutOrder(orderId),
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
        checkoutSessionId: "cs_test_100",
        amount: TOTAL,
      }),
    ]);
    expect(h.orders.isPlayable(ORDER_ID)).toBe(true);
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
      (event) => planCommands(toInboxEvent(event) as HandledEvent).commands[0]?.commandId,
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

  it.each([
    ["amount_mismatch", { amount_total: TOTAL.amountMinor - 1 }],
    ["amount_mismatch", { amount_total: TOTAL.amountMinor + 1 }],
    ["currency_mismatch", { currency: "eur" }],
    ["unknown_order", { metadata: { order_id: "ord_missing" } }],
    ["paid_without_order_id", { metadata: {} }],
    ["paid_without_payment_intent", { payment_intent: null }],
    ["no_payment_required", { payment_status: "no_payment_required", amount_total: 0, payment_intent: null }],
  ])("sends %s to a person instead of marking the order paid", async (reason, overrides) => {
    const h = harness();
    const event = completed(overrides);
    await h.deliver(event);
    expect((await h.processor.drain()).needsReview).toEqual([{ eventId: event.id, reason }]);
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

  it("does not reopen an order that was closed while its payment page was open", async () => {
    const h = harness();
    h.orders.closeOrder(ORDER_ID);
    await h.deliver(completed());
    expect((await h.processor.drain()).needsReview).toMatchObject([{ reason: "order_closed" }]);
    expect(h.orders.orderStatus(ORDER_ID)).toBe("closed");
    expect(h.orders.applied).toEqual([]);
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

describe("refunds and disputes", () => {
  it.each([
    ["full refund", "refund", refunded(), "record_refund_total"],
    ["partial refund", "refund", refunded({ amount_refunded: 100, refunded: false }), "record_refund_total"],
    ["pending refund", "refund", stripeEvent("refund.updated", refund({ status: "pending" })), "record_refund"],
    ["finished refund", "refund", stripeEvent("refund.updated", refund()), "record_refund"],
    ["refund in an unknown state", "refund", stripeEvent("refund.updated", refund({ status: "new" })), "record_refund"],
    ["dispute", "dispute", stripeEvent("charge.dispute.created", dispute()), "record_dispute"],
    [
      "bank inquiry",
      "dispute",
      stripeEvent("charge.dispute.created", dispute({ status: "warning_needs_response" })),
      "record_dispute",
    ],
    ["lost dispute", "dispute", stripeEvent("charge.dispute.closed", dispute({ status: "lost" })), "record_dispute"],
  ])("withdraws playback before it records a %s", async (_, reason, event, record) => {
    const h = harness();
    await h.deliver(completed());
    await h.processor.drain();
    await h.deliver(event);
    expect(await h.processor.drain()).toMatchObject({ processed: 1, needsReview: [] });
    expect(h.kinds()).toEqual(["mark_paid", "withdraw_playback", record]);
    expect(h.orders.applied[1]).toMatchObject({ reason, paymentIntentId: PAYMENT_ID });
    expect(h.orders.isPlayable(ORDER_ID)).toBe(false);
  });

  it("tells a partial refund from a full one", async () => {
    const h = harness();
    await h.deliver(refunded({ amount_refunded: 100, refunded: false }));
    await h.processor.drain();
    expect(h.orders.payment(PAYMENT_ID)).toMatchObject({ refundedMinor: 100, fullyRefunded: false });
    await h.deliver(refunded());
    await h.processor.drain();
    expect(h.orders.payment(PAYMENT_ID)).toMatchObject({ refundedMinor: 1899, fullyRefunded: true });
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
    expect(h.orders.isPlayable(ORDER_ID)).toBe(false);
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
    expect(h.orders.isPlayable(ORDER_ID)).toBe(false);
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
    ["dispute_closed_in_our_favour", "charge.dispute.closed", dispute({ status: "won" })],
    ["dispute_closed_in_our_favour", "charge.dispute.closed", dispute({ status: "warning_closed" })],
    ["refund_did_not_complete", "refund.failed", refund({ status: "failed" })],
    ["refund_did_not_complete", "refund.updated", refund({ status: "failed" })],
    ["refund_did_not_complete", "refund.updated", refund({ status: "canceled" })],
  ])("asks a person, and does not restore playback itself: %s", async (reason, type, object) => {
    const h = harness();
    await h.deliver(completed());
    await h.deliver(type.startsWith("refund.") ? refunded() : stripeEvent("charge.dispute.created", dispute()));
    await h.processor.drain();
    await h.deliver(stripeEvent(type, object, { created: START_SECONDS + 60 }));
    expect((await h.processor.drain()).needsReview).toMatchObject([{ reason }]);
    expect(h.orders.isPlayable(ORDER_ID)).toBe(false);
  });

  it("withdraws nothing when a dispute was won or a refund never went through", async () => {
    const h = harness();
    await h.deliver(completed());
    await h.deliver(stripeEvent("charge.dispute.closed", dispute({ status: "won" })));
    await h.deliver(stripeEvent("refund.updated", refund({ status: "canceled" })));
    await h.processor.drain();
    expect(h.kinds().sort()).toEqual(["mark_paid", "record_dispute", "record_refund"]);
    expect(h.orders.isPlayable(ORDER_ID)).toBe(true);
  });

  it("asks a person about a refund that names no payment", async () => {
    const h = harness();
    await h.deliver(refunded({ payment_intent: null }));
    expect((await h.processor.drain()).needsReview).toMatchObject([{ reason: "missing_payment_intent" }]);
  });

  it("keeps retrying if a withdrawal is ever turned away", async () => {
    const h = harness({
      wrapOrders: (orders) => ({
        getCheckoutOrder: (orderId) => orders.getCheckoutOrder(orderId),
        apply: async () => ({ outcome: "rejected", reason: "unknown_order" }),
      }),
    });
    await h.deliver(refunded());
    expect(await h.processor.drain()).toMatchObject({ retried: 1, needsReview: [] });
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
    const events: StripeEventJson[] = [
      completed(),
      refunded({ amount_refunded: 500, refunded: false }),
      stripeEvent("charge.refunded", charge(), { created: START_SECONDS + 10 }),
      stripeEvent("refund.updated", refund({ status: "pending" }), { created: START_SECONDS + 10 }),
      stripeEvent("refund.updated", refund({ status: "succeeded" }), { created: START_SECONDS + 10 }),
      stripeEvent("charge.dispute.closed", dispute({ status: "won" }), { created: START_SECONDS + 30 }),
    ];
    const states = new Set<string>();
    for (const sequence of permutations(events)) {
      const h = harness();
      for (const event of sequence) {
        await h.deliver(event);
        await h.processor.drain();
        await h.deliver(event);
      }
      await h.processor.drain();
      expect(paidCount(h)).toBe(1);
      expect(h.orders.isPlayable(ORDER_ID)).toBe(false);
      states.add(JSON.stringify([h.orders.orderStatus(ORDER_ID), h.orders.payment(PAYMENT_ID)]));
    }
    expect([...states].map((state) => JSON.parse(state) as unknown)).toEqual([
      [
        "paid",
        {
          withdrawn: true,
          refundedMinor: 1899,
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
    await h.deliver(stripeEvent("refund.updated", refund({ status: "succeeded" })));
    await h.deliver(stripeEvent("refund.updated", refund({ status: "requires_action" }), { created: START_SECONDS + 9 }));
    await h.processor.drain();
    expect(h.orders.payment(PAYMENT_ID)?.refunds["re_100"]?.status).toBe("requires_action");
  });

  it("gives a tie in the same second to the later stage", () => {
    const at = (status: string) => ({ status, occurredAt: START_SECONDS });
    const stages = ["requires_action", "pending", "succeeded", "failed"];
    for (const [index, later] of stages.entries()) {
      for (const earlier of stages.slice(0, index)) {
        expect(refundSupersedes(at(later), at(earlier))).toBe(true);
        expect(refundSupersedes(at(earlier), at(later))).toBe(false);
      }
    }
    expect(refundSupersedes(at("canceled"), at("succeeded"))).toBe(true);
    for (const closed of ["won", "lost", "warning_closed"]) {
      expect(disputeSupersedes(at(closed), at("needs_response"))).toBe(true);
      expect(disputeSupersedes(at("needs_response"), at(closed))).toBe(false);
    }
  });

  it("does not let a late dispute.created reopen a closed dispute", async () => {
    const h = harness();
    await h.deliver(stripeEvent("charge.dispute.closed", dispute({ status: "lost" })));
    await h.deliver(stripeEvent("charge.dispute.created", dispute()));
    await h.processor.drain();
    expect(h.orders.payment(PAYMENT_ID)?.disputes["du_100"]?.status).toBe("lost");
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
        insertIfNew: (event) => step(() => inbox.insertIfNew(event)),
        claim: (request) => step(() => inbox.claim(request)),
        complete: (claimed, outcome) => step(() => inbox.complete(claimed, outcome)),
        release: (claimed, retry) => step(() => inbox.release(claimed, retry)),
      }),
      wrapOrders: (orders: OrderCommands): OrderCommands => ({
        getCheckoutOrder: (orderId) => orders.getCheckoutOrder(orderId),
        apply: (command) => step(() => orders.apply(command)),
      }),
    };
  }

  it("processes an event whose worker died right after it was stored", async () => {
    const h = harness();
    const event = completed();
    await h.deliver(event);
    // Nothing ran. A new process starts with only the inbox.
    const restarted = new StripeInboxProcessor({ inbox: h.inbox, orders: h.orders });
    expect(await restarted.drain()).toMatchObject({ processed: 1 });
    expect(paidCount(h)).toBe(1);
  });

  it("loses nothing and repeats nothing, wherever the process dies", async () => {
    let crashes = 0;
    for (const when of ["before", "after"] as const) {
      for (let crashAt = 1; ; crashAt++) {
        const ports = crashingPorts(crashAt, when);
        const h = harness({ wrapInbox: ports.wrapInbox, wrapOrders: ports.wrapOrders });
        const events = [completed(), refunded(), stripeEvent("charge.dispute.created", dispute())];
        const unacknowledged: StripeEventJson[] = [];
        for (const event of events) {
          if ((await h.deliver(event)).status !== 200) unacknowledged.push(event);
        }
        await h.processor.drain().catch(() => undefined);
        const crashed = ports.crashed();

        ports.restart();
        h.clock.advance(3_600_000);
        // Stripe resends only what it saw no 2xx for.
        for (const event of unacknowledged) expect((await h.deliver(event)).status).toBe(200);
        await h.processor.drain();

        expect(h.inbox.all().map((row) => row.status)).toEqual(["processed", "processed", "processed"]);
        expect(h.kinds().sort()).toEqual(["mark_paid", "record_dispute", "record_refund_total", "withdraw_playback"]);
        expect(h.orders.isPlayable(ORDER_ID)).toBe(false);
        if (!crashed) break;
        crashes += 1;
      }
    }
    // 3 inserts, 4 claims, 5 commands and 3 completions, before and after each.
    expect(crashes).toBe(30);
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
    expect(await h.inbox.release(stale as ClaimedEvent, { delayMs: 0, errorName: "x" })).toBe(false);
    expect(h.inbox.get(event.id)?.status).toBe("leased");
    expect(await h.inbox.complete(current as ClaimedEvent, { status: "processed" })).toBe(true);
  });

  it("does not hand one event to two workers", async () => {
    const h = harness();
    for (let i = 0; i < 25; i++) await h.deliver(refunded());
    const reports = await Promise.all([h.processor.drain(), h.processor.drain(), h.processor.drain()]);
    expect(reports.reduce((sum, report) => sum + report.processed, 0)).toBe(25);
    expect(h.inbox.all().every((row) => row.attempt === 1)).toBe(true);
  });

  /** Makes one inbox method fail, or hang, when `when` says so. */
  function faultyInbox(
    method: "claim" | "complete" | "release",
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
    expect(error.report.needsReview).toEqual([{ eventId: wrongAmount.id, reason: "amount_mismatch" }]);
    expect(error.cause).toBeInstanceOf(RangeError);
  });

  it("finishes refunds when the payment lane cannot reach the inbox", async () => {
    const h = harness({ wrapInbox: faultyInbox("claim", ({ lane }) => lane === "standard", databaseDown) });
    await h.deliver(refunded());
    expect((await failedDrain(h)).report.processed).toBe(1);
    expect(h.kinds()).toEqual(["withdraw_playback", "record_refund_total"]);
  });

  it("ends the drain when an inbox call hangs", async () => {
    for (const method of ["claim", "complete"] as const) {
      const h = harness({
        processor: { callTimeoutMs: 20, leaseMs: 1_000 },
        wrapInbox: faultyInbox(method, () => true, () => new Promise(() => undefined)),
      });
      await h.deliver(refunded());
      expect((await failedDrain(h)).cause).toMatchObject({ name: "CallTimeoutError" });
    }
  });

  it("reports an event it finished after losing the lease", async () => {
    const h = harness({ wrapInbox: (inbox) => Object.assign(Object.create(inbox), { complete: async () => false }) });
    await h.deliver(refunded());
    expect(await h.processor.drain()).toMatchObject({ processed: 0, leaseLost: 1 });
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
    expect(h.inbox.get(first.id)).toMatchObject({ status: "waiting", note: "ZodError" });
    unreadable = "";
    h.clock.advance(5_000);
    expect(await h.processor.drain()).toMatchObject({ processed: 1, retried: 0 });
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
    expect(last.stuck).toContainEqual({ eventId: refundEvent.id, attempt: 13, errorName: "TypeError" });
    expect(h.inbox.get(refundEvent.id)).toMatchObject({ status: "waiting", note: "TypeError" });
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

  it("needs a lease that outlasts its commands", () => {
    const { inbox, orders } = harness();
    const options = { leaseMs: 30_000, callTimeoutMs: 10_000 };
    expect(() => new StripeInboxProcessor({ inbox, orders, options })).toThrow(/leaseMs/);
  });
});
