import assert from "node:assert/strict";
import {
  planEvent,
  restrictionOf,
  storeEvent,
  STRIPE_API_VERSION,
  StripeInboxProcessor,
  toInboxEvent,
  type AccountingCommand,
  type ClaimedEvent,
  type CommandResult,
  type CreateCheckoutSessionParams,
  type HandledEvent,
  type HoldKind,
  type InboxEvent,
  type InboxLane,
  type InboxRow,
  type MarkPaidCommand,
  type Money,
  type OrderCommand,
  type OrderCommands,
  type PaymentReference,
  type RejectionReason,
  type StripeCheckoutSession,
  type WebhookInbox,
  type WithdrawPlaybackCommand,
} from "../../src/stripe/index.js";

/**
 * What every implementation of the inbox and restriction ports has to pass, on any database. It
 * needs no test framework: a case is a name and a function that throws. `docs/stripe/conformance.md`
 * says how to run it.
 */

/** Called, and awaited, at every point where a worker can die or be held up. */
export type AtStep = () => Promise<void>;

/** The ports under test, as one process has them. */
export interface StripePorts {
  inbox: WebhookInbox;
  orders: Pick<OrderCommands, "apply" | "mayPlayOrPrint" | "saveCheckoutRequest" | "saveCheckoutSession">;
}

export type StoredInboxRow = Pick<InboxRow, "lane" | "status" | "attempt" | "note" | "hold">;

/** An empty store and what the kit needs besides the ports. Every case opens its own. */
export interface StripeStore {
  /**
   * The ports of a new process on this store. Nothing in memory may be shared between two workers.
   *
   * Call `atStep` just before every statement goes out and again once its reply is in, `commit`
   * included. If it throws, the connection broke right there: close it without sending anything
   * more, and let the error through. If the whole process died, it keeps throwing after that.
   */
  worker(atStep?: AtStep): Promise<StripePorts>;
  /** Adds an order that waits for its payment. It has no checkout session yet. */
  addOrder(order: { orderId: string; total: Money }): Promise<void>;
  /** What cancels an order, or starts its deletion, whether it is paid or not. */
  closeOrder(orderId: string, why: "canceled" | "deleting"): Promise<void>;
  /** Makes time pass for leases and retry delays. On a database clock, move every due time back. */
  elapse(ms: number): Promise<void>;
  /** The row as it is stored, or null. A review queue and an alert read the same. */
  inboxRow(eventId: string): Promise<StoredInboxRow | null>;
  /** The kinds of restriction that name the payment or its charge, sorted, each once. */
  holds(payment: PaymentReference, stage: "pending" | "permanent"): Promise<HoldKind[]>;
  /** Deletes the pending restriction of an event and nothing else, as a bug or a repair by hand could. */
  losePending(eventId: string): Promise<void>;
  close(): Promise<void>;
}

export interface ConformanceCase {
  name: string;
  /** Throws if the ports break the rule in `name`. */
  run(open: () => Promise<StripeStore>): Promise<void>;
}

const MINUTE = 60_000;
const LEASE_MS = 10 * MINUTE;
const YEAR = 365 * 24 * 60 * MINUTE;
/** Far more than a withdrawal takes, and less than a lock timeout. */
const PROMPTLY_MS = 3_000;
/** Enough for a unit of work that waits for nobody, a new connection included. */
const BESIDE_MS = 50;
const STEPS_MISSING = "atStep has to be called before and after everything the worker sends";
/** No port needs this many steps. A worker that never gets through would go on forever. */
const MOST_STEPS = 5_000;

const TOTAL = { amountMinor: 1899, currency: "USD" };

interface Purchase {
  orderId: string;
  sessionId: string;
  payment: { paymentIntentId: string; chargeId: string };
  paid: HandledEvent;
}

const CREATED = 1_800_000_000;
const inboxEvent = (id: string, type: string, object: object, overrides: object = {}) =>
  toInboxEvent({
    id: `evt_${id}`,
    type,
    created: CREATED,
    livemode: false,
    api_version: STRIPE_API_VERSION,
    data: { object },
    ...overrides,
  });
function handled(...args: Parameters<typeof inboxEvent>): HandledEvent {
  const event = inboxEvent(...args);
  assert(event.handled);
  return event;
}

const sessionOf = (name: string, overrides: object = {}) => ({
  id: `cs_${name}`,
  object: "checkout.session",
  mode: "payment",
  status: "complete",
  payment_status: "paid",
  payment_intent: `pi_${name}`,
  amount_total: TOTAL.amountMinor,
  currency: "usd",
  metadata: { order_id: `ord_${name}` },
  ...overrides,
});
const refundOf = (name: string, overrides: object = {}) => ({
  id: `re_${name}`,
  object: "refund",
  amount: TOTAL.amountMinor,
  charge: `ch_${name}`,
  payment_intent: `pi_${name}`,
  currency: "usd",
  status: "pending",
  ...overrides,
});
const disputeOf = (name: string, overrides: object = {}) => ({
  id: `du_${name}`,
  object: "dispute",
  amount: TOTAL.amountMinor,
  charge: `ch_${name}`,
  payment_intent: `pi_${name}`,
  currency: "usd",
  status: "needs_response",
  reason: "fraudulent",
  ...overrides,
});
const chargeOf = (name: string, overrides: object = {}) => ({
  id: `ch_${name}`,
  object: "charge",
  payment_intent: `pi_${name}`,
  amount: TOTAL.amountMinor,
  amount_refunded: TOTAL.amountMinor,
  currency: "usd",
  refunded: true,
  ...overrides,
});

const refunded = (id: string, name: string, overrides: object = {}) =>
  handled(id, "refund.created", refundOf(name, overrides));
const disputed = (id: string, name: string, overrides: object = {}) =>
  handled(id, "charge.dispute.created", disputeOf(name, overrides));

const purchase = (name: string): Purchase => ({
  orderId: `ord_${name}`,
  sessionId: `cs_${name}`,
  payment: { paymentIntentId: `pi_${name}`, chargeId: `ch_${name}` },
  paid: handled(`paid_${name}`, "checkout.session.completed", sessionOf(name)),
});

function withdrawal(event: HandledEvent): WithdrawPlaybackCommand {
  const { withdraw } = planEvent(event);
  assert(withdraw);
  return withdraw;
}
function payment({ paid, payment }: Purchase): MarkPaidCommand {
  const { settle } = planEvent(paid);
  assert(settle?.kind === "mark_paid");
  return { ...settle, chargeId: payment.chargeId };
}

function booking(event: HandledEvent): AccountingCommand {
  const { settle } = planEvent(event);
  assert(settle && settle.kind !== "mark_paid" && settle.kind !== "mark_payment_failed");
  return settle;
}

/** An answer may carry more than the contract names, so only that is looked at. */
function isRejected(answer: CommandResult, reason: RejectionReason, why?: string): void {
  assert.equal(answer.outcome === "rejected" ? answer.reason : answer.outcome, reason, why);
}
function isDone(answer: CommandResult, outcome: "applied" | "duplicate", review?: RejectionReason, why?: string): void {
  assert.equal(answer.outcome === "rejected" ? answer.reason : answer.outcome, outcome, why);
  assert.equal("review" in answer ? answer.review : undefined, review, why);
}

/** What the intake does with a verified event. */
const receive = ({ inbox }: StripePorts, event: ReturnType<typeof inboxEvent>) => storeEvent(inbox, event);

async function claimOne({ inbox }: StripePorts, lane: InboxLane): Promise<ClaimedEvent | null> {
  const claimed = await inbox.claim({ lane, limit: 1, leaseMs: LEASE_MS });
  assert(claimed.length <= 1, "claim returned more events than its limit");
  return claimed[0] ?? null;
}
async function mustClaim(ports: StripePorts, lane: InboxLane, event: HandledEvent): Promise<ClaimedEvent> {
  const claimed = await claimOne(ports, lane);
  assert.equal(claimed?.event.eventId, event.eventId, `the ${lane} lane should have handed out this event`);
  assert.equal(claimed.lane, lane);
  return claimed;
}
async function nothingDue(ports: StripePorts, why: string): Promise<void> {
  for (const lane of ["restricting", "accounting", "standard"] as const) {
    assert.equal(await claimOne(ports, lane), null, `the ${lane} lane handed out ${why}`);
  }
}

async function handOver({ inbox, orders }: StripePorts, claimed: ClaimedEvent): Promise<void> {
  assert.notEqual((await orders.apply(withdrawal(claimed.event))).outcome, "rejected");
  assert.equal(await inbox.moveToAccounting(claimed), true);
}
/** The processor's own steps for a withdrawal, up to the end of the handover. */
async function withdraw(ports: StripePorts, event: HandledEvent): Promise<void> {
  await handOver(ports, await mustClaim(ports, "restricting", event));
}

const pageOf = (id: string, total: Money = TOTAL): StripeCheckoutSession => ({
  id,
  url: `https://checkout.stripe.com/c/pay/${id}`,
  total,
  expiresAt: CREATED + 60 * 60,
  livemode: false,
});
const requestOf = (orderId: string, total: Money = TOTAL): CreateCheckoutSessionParams => ({
  orderId,
  currency: "USD",
  lines: [{ description: "Card", unitAmountMinor: total.amountMinor, quantity: 1 }],
  successUrl: "https://raptcards.com/order-status/?session_id={CHECKOUT_SESSION_ID}",
  cancelUrl: "https://raptcards.com/cart/",
  expiresAt: CREATED + 60 * 60,
});

/** An order whose buyer can pay now: checkout has saved the session it opened. */
async function openOrder(
  store: StripeStore,
  { orders }: StripePorts,
  { orderId, sessionId }: Pick<Purchase, "orderId" | "sessionId">,
  total: Money = TOTAL,
): Promise<void> {
  await store.addOrder({ orderId, total });
  await orders.saveCheckoutRequest(requestOf(orderId, total));
  assert.equal(await orders.saveCheckoutSession(orderId, pageOf(sessionId, total)), true, "the session is free");
}

async function buy(store: StripeStore, ports: StripePorts, bought: Purchase): Promise<void> {
  await openOrder(store, ports, bought);
  await receive(ports, bought.paid);
  const claimed = await mustClaim(ports, "standard", bought.paid);
  assert.equal((await ports.orders.apply(payment(bought))).outcome, "applied");
  assert.equal(await ports.inbox.complete(claimed, { status: "processed" }), true);
  assert.equal(await ports.orders.mayPlayOrPrint(bought.orderId), true, "a paid card with no restriction must play");
}

const drain = ({ inbox, orders }: StripePorts) =>
  new StripeInboxProcessor({
    inbox,
    orders,
    stripe: { getChargeId: async (paymentIntentId) => paymentIntentId.replace(/^pi_/, "ch_") },
  }).drain();

/**
 * Drains until nothing has to be tried again. An adapter may answer "not yet" by throwing, for
 * example when two commands for one payment meet.
 */
async function workOff(store: StripeStore, ports: StripePorts): Promise<void> {
  for (let round = 0; round < 10; round++) {
    const { retried } = await drain(ports);
    if (retried === 0) return;
    await store.elapse(60 * MINUTE);
  }
}

async function isOff({ orders }: StripePorts, { orderId }: Purchase, when: string): Promise<void> {
  assert.equal(await orders.mayPlayOrPrint(orderId), false, `the card could play ${when}`);
}

/** What a repeat, a late worker or a crash must leave as it was. */
async function snapshot(store: StripeStore, event: HandledEvent, { payment }: Purchase) {
  const row = await store.inboxRow(event.eventId);
  assert(row, "the event is not stored");
  const { lane, status, attempt, note, hold } = row;
  return {
    row: { lane, status, attempt, note, hold },
    pending: await store.holds(payment, "pending"),
    permanent: await store.holds(payment, "permanent"),
  };
}

/** A pending restriction that is still there now would hold the card for good, whatever an owner decides. */
async function isHandedOver(store: StripeStore, { payment }: Purchase): Promise<void> {
  assert.deepEqual(await store.holds(payment, "permanent"), ["refund"]);
  assert.deepEqual(await store.holds(payment, "pending"), [], "nobody will ever drop this restriction");
}

async function promptly<T>(work: Promise<T>, failure: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new assert.AssertionError({ message: failure })), PROMPTLY_MS);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** Gives work of another worker the time to end, well or not, unless it waits for the one held up here. */
async function beside(work: Promise<unknown>): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, BESIDE_MS);
  });
  await Promise.race([work.catch(() => undefined), timeout]);
  clearTimeout(timer);
}

/** One step in a worker's life, counted from 1, and what happens there. */
class Moment {
  private step = 0;
  /** Kept, because an adapter may replace an error that passes through it. */
  failure: unknown = null;
  constructor(readonly at: number) {}

  get reached(): boolean {
    return this.step >= this.at;
  }
  readonly death: AtStep = async () => {
    this.step += 1;
    if (this.reached) throw new Error("the worker died");
  };
  /** Fails there once. The worker lives on. */
  readonly fault: AtStep = async () => {
    this.step += 1;
    if (this.step === this.at) throw new Error("the connection broke");
  };
  /** Holds the worker up there until `meanwhile` is done. */
  pause(meanwhile: () => Promise<unknown>): AtStep {
    return async () => {
      this.step += 1;
      if (this.step !== this.at) return;
      try {
        await meanwhile();
      } catch (error) {
        this.failure = error;
        throw error;
      }
    };
  }
  /** Lets the errors of a worker that died or failed pass, and nothing else. */
  readonly excuse = (error: unknown): undefined => {
    if (!this.reached) throw error;
    return undefined;
  };
}

/** Looks at the store from outside at every step of `work`. */
async function watched(
  store: StripeStore,
  look: () => Promise<void>,
  work: (ports: StripePorts) => Promise<unknown>,
): Promise<void> {
  let looks = 0;
  let failure: unknown = null;
  const ports = await store.worker(async () => {
    looks += 1;
    try {
      await look();
    } catch (error) {
      failure ??= error;
      throw error;
    }
  });
  await work(ports).catch((error: unknown) => (failure ??= error));
  if (failure !== null) throw failure;
  assert(looks >= 2, STEPS_MISSING);
}

/**
 * Two workers at the same moment: the first is held up there while the second gets its turn. Gives
 * the answers they have in the end. A port may answer "not yet" by throwing, and is asked again.
 */
async function meet<T>(
  store: StripeStore,
  moment: Moment,
  first: (ports: StripePorts) => Promise<T>,
  second: (ports: StripePorts) => Promise<T>,
): Promise<[T, T]> {
  const free = await store.worker();
  let started: Promise<T> | undefined;
  const heldUp = await store.worker(moment.pause(() => beside((started = second(free)))));
  const [one] = await Promise.allSettled([first(heldUp)]);
  const [two] = await Promise.allSettled([started ?? second(free)]);
  return [
    one.status === "fulfilled" ? one.value : await first(free),
    two.status === "fulfilled" ? two.value : await second(free),
  ];
}
/** For a port that answers "not yet" by throwing. What the kit itself found wrong is not tried again. */
const orAgain =
  <T>(work: () => Promise<T>) =>
  (error: unknown): Promise<T> => {
    if (error instanceof assert.AssertionError) throw error;
    return work();
  };
const applying =
  (command: OrderCommand) =>
  ({ orders }: StripePorts): Promise<CommandResult> =>
    orders.apply(command);

const conformanceCase = (name: string, scenario: (store: StripeStore) => Promise<void>): ConformanceCase => ({
  name,
  run: (open) => onNewStore(open, scenario),
});

async function onNewStore(open: () => Promise<StripeStore>, scenario: (store: StripeStore) => Promise<void>) {
  const store = await open();
  try {
    await scenario(store);
  } finally {
    await store.close();
  }
}

/** Repeats a scenario with the moment at step 1, 2, 3 and so on, until the worker has no step left. */
const atEveryStep = (
  name: string,
  scenario: (store: StripeStore, moment: Moment) => Promise<void>,
): ConformanceCase => ({
  name,
  async run(open) {
    for (let at = 1; at <= MOST_STEPS; at++) {
      const moment = new Moment(at);
      await onNewStore(open, async (store) => {
        try {
          await scenario(store, moment);
        } catch (error) {
          throw moment.failure ?? error;
        }
      });
      if (moment.failure !== null) throw moment.failure;
      if (!moment.reached) {
        assert(at > 2, STEPS_MISSING);
        return;
      }
    }
    assert.fail(`still not through after ${MOST_STEPS} steps`);
  },
});

/** The three ways Stripe names a payment. Any of them has to be enough. */
const NAMED_BY = {
  both: {},
  "payment intent": { charge: null },
  charge: { payment_intent: null },
};

const STORING: ConformanceCase[] = [
  conformanceCase("a repeated delivery changes nothing, whatever state the event is in", async (store) => {
    const ports = await store.worker();
    const bought = purchase("a");
    await buy(store, ports, bought);
    const event = refunded("refund", "a");
    assert.equal(await receive(ports, event), "inserted");

    const repeat = async (state: string): Promise<void> => {
      const before = await snapshot(store, event, bought);
      assert.equal(await receive(await store.worker(), event), "duplicate", `delivered again while ${state}`);
      assert.deepEqual(await snapshot(store, event, bought), before, `a repeat changed an event that was ${state}`);
    };
    await repeat("waiting");
    const claimed = await mustClaim(ports, "restricting", event);
    await repeat("leased");
    await ports.orders.apply(withdrawal(event));
    await ports.inbox.moveToAccounting(claimed);
    // From here on the pending restriction is gone, and a repeat must not bring it back.
    await repeat("waiting for its bookkeeping");
    await ports.inbox.complete(await mustClaim(ports, "accounting", event), { status: "processed" });
    await repeat("finished");
    await store.elapse(YEAR);
    await repeat("finished long ago");
    await nothingDue(ports, "a finished event after a repeat");
  }),

  conformanceCase("an event delivered many times at once is stored once", async (store) => {
    const workers = await Promise.all(Array.from({ length: 8 }, () => store.worker()));
    const event = refunded("refund", "a");
    const answers = await Promise.all(workers.map((ports) => receive(ports, event).catch(() => null)));
    // Stripe delivers again what it got no 2xx for.
    for (const [index, ports] of workers.entries()) answers[index] ??= await receive(ports, event);
    assert.equal(answers.filter((answer) => answer === "inserted").length, 1);
    const [ports] = workers;
    assert(ports);
    await mustClaim(ports, "restricting", event);
    await nothingDue(ports, "a second copy");
  }),

  conformanceCase("every field of an event comes back unchanged", async (store) => {
    const ports = await store.worker();
    const longest = "x".repeat(250);
    const events = [
      handled("paid", "checkout.session.completed", sessionOf("a"), { livemode: true }),
      handled("free", "checkout.session.completed", {
        ...sessionOf("b", { status: null, payment_intent: null, amount_total: null, currency: null, metadata: {} }),
      }),
      handled("order", "checkout.session.async_payment_failed", sessionOf("c", { metadata: { order_id: "o".repeat(64) } })),
      handled("total", "charge.refunded", chargeOf("d", { amount: Number.MAX_SAFE_INTEGER, amount_refunded: 0, refunded: false })),
      handled("null_status", "refund.updated", refundOf("e", { status: null })),
      handled("no_payment", "refund.failed", refundOf("f", { payment_intent: null })),
      handled("no_reference", "refund.updated", refundOf("g", { payment_intent: null, charge: null })),
      handled("no_details", "charge.dispute.created", disputeOf("h", { amount: "unreadable" }), { api_version: "other" }),
      handled("no_status", "charge.dispute.created", disputeOf("j", { status: 7 })),
      handled(longest, "charge.dispute.closed", disputeOf("i", { charge: null, id: `du_${longest}`, payment_intent: `pi_${longest}` }), {
        api_version: null,
        created: CREATED + 1,
      }),
    ];
    for (const event of events) {
      assert.equal(await receive(ports, event), "inserted");
      const claimed = await mustClaim(ports, event.lane, event);
      assert.deepEqual(claimed.event, event);
      if (event.lane !== "restricting") continue;
      if (restrictionOf(event)) await ports.orders.apply(withdrawal(event));
      assert.equal(await ports.inbox.moveToAccounting(claimed), true);
      // `event.lane` stays the lane it started in. `lane` beside it is the one it is in now.
      assert.deepEqual((await mustClaim(ports, "accounting", event)).event, event);
    }
  }),

  conformanceCase("an event of a type we do not act on is remembered and never handed out", async (store) => {
    const ports = await store.worker();
    const event = inboxEvent("other", "customer.created", {});
    assert.equal(event.handled, false);
    assert.equal(await receive(ports, event), "inserted");
    assert.equal(await receive(ports, event), "duplicate");
    await nothingDue(ports, "an event we do not act on");
    await store.elapse(YEAR);
    await nothingDue(ports, "an event we do not act on");
  }),

  conformanceCase("nobody ever sees an event without its restriction, or a restriction without its event", async (store) => {
    const reader = await store.worker();
    const bought = purchase("a");
    await buy(store, reader, bought);
    const event = refunded("refund", "a");
    const look = async (): Promise<void> => {
      const stored = (await store.inboxRow(event.eventId)) !== null;
      const held = (await store.holds(bought.payment, "pending")).length > 0;
      assert.equal(held, stored, stored ? "stored, but the card is still on" : "restricted by an event that is not stored");
      assert.equal(await reader.orders.mayPlayOrPrint(bought.orderId), !stored);
    };
    await watched(store, look, (ports) => receive(ports, event));
    await isOff(reader, bought, "after its refund was acknowledged");
  }),

  atEveryStep("a worker that dies while it stores leaves both the event and its restriction, or neither", async (store, moment) => {
    const ports = await store.worker();
    const bought = purchase("a");
    await buy(store, ports, bought);
    const event = refunded("refund", "a");
    await receive(await store.worker(moment.death), event).catch(moment.excuse);

    const stored = (await store.inboxRow(event.eventId)) !== null;
    assert.deepEqual(await store.holds(bought.payment, "pending"), stored ? ["refund"] : []);
    // Stripe saw no 2xx, so it sends the event again.
    assert.equal(await receive(ports, event), stored ? "duplicate" : "inserted");
    await isOff(ports, bought, "after its refund was delivered again");
    await mustClaim(ports, "restricting", event);
  }),

  atEveryStep("a delivery that fails at any one statement is made good by the next one", async (store, moment) => {
    const ports = await store.worker();
    const bought = purchase("a");
    await buy(store, ports, bought);
    // Named by its charge alone, so nobody can go by the payment intent.
    const event = disputed("dispute", "a", { payment_intent: null });
    await receive(await store.worker(moment.fault), event).catch(moment.excuse);
    const stored = (await store.inboxRow(event.eventId)) !== null;
    assert.deepEqual(await store.holds(bought.payment, "pending"), stored ? ["dispute"] : [], "only one of the two is in");
    assert.equal(await receive(ports, event), stored ? "duplicate" : "inserted");
    assert.deepEqual(await store.holds(bought.payment, "pending"), ["dispute"]);
    await isOff(ports, bought, "after its dispute was delivered again");
    await mustClaim(ports, "restricting", event);
    await nothingDue(ports, "a second copy");
  }),

  conformanceCase("a restriction that was lost comes back with the next delivery", async (store) => {
    const ports = await store.worker();
    const bought = purchase("a");
    await buy(store, ports, bought);
    const event = refunded("refund", "a");
    await receive(ports, event);
    for (const state of ["waiting", "leased"]) {
      const claimed = state === "leased" ? await mustClaim(ports, "restricting", event) : null;
      await store.losePending(event.eventId);
      assert.equal(await receive(ports, event), "duplicate");
      assert.deepEqual(await store.holds(bought.payment, "pending"), ["refund"], `lost while ${state}, and not repaired`);
      await isOff(ports, bought, "after its refund was delivered again");
      if (claimed) assert.equal(await ports.inbox.release(claimed, { delayMs: 0, failure: "port_failed" }), true);
    }
    await withdraw(ports, event);
    assert.deepEqual(await store.holds(bought.payment, "pending"), []);
    // Every event holds on its own. An owner can lift the first one while the next still waits.
    const next = refunded("next", "a");
    await receive(ports, next);
    await store.losePending(next.eventId);
    await receive(ports, next);
    assert.deepEqual(await store.holds(bought.payment, "pending"), ["refund"], "not repaired, for the sake of another event");
  }),

  conformanceCase("the event as stored says which card is off, whatever a repeat with its id says", async (store) => {
    const ports = await store.worker();
    for (const [index, ids] of Object.values(NAMED_BY).entries()) {
      const [id, name, others] = [`refund_${index}`, `card_${index}`, `other_${index}`];
      const [bought, other] = [purchase(name), purchase(others)];
      for (const each of [bought, other]) await buy(store, ports, each);
      const event = refunded(id, name, ids);
      const repeats = {
        "another payment": refunded(id, others),
        "the charge of another": refunded(id, name, { charge: other.payment.chargeId }),
        "the payment intent of another": refunded(id, name, { payment_intent: other.payment.paymentIntentId }),
        "no payment": refunded(id, others, { payment_intent: null, charge: null }),
        "a checkout": handled(id, "checkout.session.completed", sessionOf(others)),
        "something we do not act on": inboxEvent(id, "customer.created", {}),
      };
      const isHeld = async (stage: "pending" | "permanent", when: string): Promise<void> => {
        for (const each of ["pending", "permanent"] as const) {
          assert.deepEqual(await store.holds(bought.payment, each), each === stage ? ["refund"] : [], `${each}, ${when}`);
          assert.deepEqual(await store.holds(other.payment, each), [], `the other card is held, ${when}`);
        }
        await isOff(ports, bought, when);
      };
      await receive(ports, event);
      for (const [what, repeat] of Object.entries(repeats)) {
        assert.equal(await receive(ports, repeat), "duplicate");
        await isHeld("pending", `after a repeat that names ${what}`);
        await store.losePending(event.eventId);
        await receive(ports, repeat);
        await isHeld("pending", `after it was lost, and a repeat named ${what}`);
      }
      const claimed = await mustClaim(ports, "restricting", event);
      assert.deepEqual(claimed.event, event, "a repeat changed the stored event");
      await handOver(ports, claimed);
      for (const [what, repeat] of Object.entries(repeats)) {
        await receive(ports, repeat);
        await isHeld("permanent", `after the handover and a repeat that names ${what}`);
      }
    }
  }),

  conformanceCase("an event stored without a payment holds the one that a later delivery names, for good", async (store) => {
    const ports = await store.worker();
    const nameless = (id: string) => refunded(id, "nobody", { payment_intent: null, charge: null });
    // As an earlier release stored it, which did not know the type.
    const ignored = inboxEvent("ignored", "customer.created", {});
    // How far the event has got when a repeat names the payment.
    const [waits, moved, finished] = [0, 1, 2];
    for (const [name, stored, state, status] of [
      ["ignored", ignored, waits, "processed"],
      ["waiting", nameless("waiting"), waits, "needs_review"],
      ["moved", nameless("moved"), moved, "processed"],
      ["processed", nameless("processed"), finished, "processed"],
      ["in_review", nameless("in_review"), finished, "needs_review"],
    ] as const) {
      const [bought, other] = [purchase(name), purchase(`${name}_other`)];
      for (const each of [bought, other]) await buy(store, ports, each);
      const moveOn = async (): Promise<void> => {
        if (!stored.handled) return;
        const claimed = await mustClaim(ports, "restricting", stored);
        assert.equal(await ports.inbox.moveToAccounting(claimed), true, "it names no payment, so nothing keeps it");
      };
      const finish = async (): Promise<void> => {
        if (!stored.handled) return;
        const outcome = status === "processed" ? { status } : { status, reason: "no_payment_reference" as const, hold: "refund" as const };
        assert.equal(await ports.inbox.complete(await mustClaim(ports, "accounting", stored), outcome), true);
      };
      assert.equal(await receive(ports, stored), "inserted");
      if (state >= moved) await moveOn();
      if (state >= finished) await finish();
      assert.equal(await ports.orders.mayPlayOrPrint(bought.orderId), true, "nothing has named this card yet");

      assert.equal(await receive(ports, refunded(name, name)), "duplicate");
      await isOff(ports, bought, `after a repeat named it (${name})`);
      // Nothing takes that back: not a repeat about another payment, or none, and not the move.
      for (const repeat of [refunded(name, `${name}_other`), stored]) {
        await receive(ports, repeat);
        await isOff(ports, bought, `after one more repeat (${name})`);
      }
      if (state < moved) await moveOn();
      await isOff(ports, bought, `after the event moved on (${name})`);
      if (state < finished) await finish();
      await isOff(ports, bought, `after the event was finished (${name})`);
      assert.deepEqual(await store.holds(bought.payment, "pending"), ["refund"]);
    }
  }),

  conformanceCase("the restriction of an event that is not stored cannot be repaired", async (store) => {
    const ports = await store.worker();
    const bought = purchase("a");
    await buy(store, ports, bought);
    const event = refunded("refund", "a");
    // A yes would acknowledge an event that nobody has.
    for (const delivered of [restrictionOf(event), null]) {
      await assert.rejects(ports.inbox.ensurePending(event.eventId, delivered), "it has to throw");
    }
    assert.deepEqual(await store.holds(bought.payment, "pending"), []);
    assert.equal(await receive(ports, event), "inserted");
    await isOff(ports, bought, "after its refund was stored");
  }),

  atEveryStep("a repair that fails at any one statement is made good by the next delivery", async (store, moment) => {
    const ports = await store.worker();
    const [bought, other] = [purchase("a"), purchase("b")];
    for (const each of [bought, other]) await buy(store, ports, each);
    const [event, repeat] = [refunded("refund", "a"), refunded("refund", "b")];
    await receive(ports, event);
    await store.losePending(event.eventId);
    await receive(await store.worker(moment.fault), repeat).catch(moment.excuse);
    assert.deepEqual(await store.holds(other.payment, "pending"), [], "the stored event does not name this one");
    await receive(ports, repeat);
    assert.deepEqual(await store.holds(bought.payment, "pending"), ["refund"]);
    assert.deepEqual(await store.holds(other.payment, "pending"), []);
    await isOff(ports, bought, "after its restriction was repaired");
  }),

  atEveryStep("two deliveries with one id and different payments, at the same moment: the stored one counts", async (store, moment) => {
    const deliver = (name: string) => (worker: StripePorts) => receive(worker, refunded("refund", name));
    const answers = await meet(store, moment, deliver("a"), deliver("b"));
    assert.deepEqual([...answers].sort(), ["duplicate", "inserted"]);
    const [stored, repeated] = answers[0] === "inserted" ? ["a", "b"] : ["b", "a"];
    const ports = await store.worker();
    assert.deepEqual((await mustClaim(ports, "restricting", refunded("refund", stored))).event, refunded("refund", stored));
    assert.deepEqual(await store.holds(purchase(stored).payment, "pending"), ["refund"]);
    assert.deepEqual(await store.holds(purchase(repeated).payment, "pending"), []);
  }),

  atEveryStep("a repeat that arrives while the first delivery is being stored waits for how that ends", async (store, moment) => {
    const event = refunded("refund", "a");
    const { payment } = purchase("a");
    const ports = await store.worker();
    const deliver = (worker: StripePorts) => receive(worker, event);
    assert.deepEqual((await meet(store, moment, deliver, deliver)).sort(), ["duplicate", "inserted"]);
    assert.deepEqual(await store.holds(payment, "pending"), ["refund"]);
    await mustClaim(ports, "restricting", event);
    await nothingDue(ports, "a second copy");
  }),
];

const CLAIMING: ConformanceCase[] = [
  conformanceCase("an event waits in one lane at a time, and every claim counts", async (store) => {
    const ports = await store.worker();
    const { paid } = purchase("a");
    const event = refunded("refund", "b");
    await receive(ports, paid);
    await receive(ports, event);
    assert.equal(await claimOne(ports, "accounting"), null);
    const withdrawing = await mustClaim(ports, "restricting", event);
    assert.equal(withdrawing.attempt, 1);
    assert.equal(await claimOne(ports, "restricting"), null);
    assert.equal(await claimOne(ports, "accounting"), null);
    await ports.orders.apply(withdrawal(event));
    assert.equal(await ports.inbox.moveToAccounting(withdrawing), true);
    assert.equal(await claimOne(ports, "restricting"), null, "an event that moved on is still in its old lane");
    // Goes on counting, so that the first claim cannot pass for this one.
    assert.equal((await mustClaim(ports, "accounting", event)).attempt, 2);
    assert.equal((await mustClaim(ports, "standard", paid)).attempt, 1);
    await nothingDue(ports, "an event that is leased");
  }),

  conformanceCase("the event that was due first goes first, then the one stored first", async (store) => {
    const ports = await store.worker();
    const events = [0, 1, 2, 3].map((index) => refunded(`refund_${index}`, `payment_${index}`));
    const [first, second, third, fourth] = events as [HandledEvent, HandledEvent, HandledEvent, HandledEvent];
    for (const event of events) await receive(ports, event);
    const claims = [];
    for (const event of events) claims.push(await mustClaim(ports, "restricting", event));
    // Two are put off for longer than the lease of the others lasts.
    const later = (claim: ClaimedEvent | undefined, delayMs: number) => {
      assert(claim);
      return ports.inbox.release(claim, { delayMs, failure: "port_failed" });
    };
    assert.equal(await later(claims[0], 4 * LEASE_MS), true);
    assert.equal(await later(claims[1], 2 * LEASE_MS), true);
    await store.elapse(6 * LEASE_MS);
    const newest = refunded("refund_4", "payment_4");
    await receive(ports, newest);
    for (const event of [third, fourth, second, first, newest]) await mustClaim(ports, "restricting", event);
  }),

  conformanceCase("an event that moves on goes behind the ones that wait there already", async (store) => {
    const ports = await store.worker();
    const [late, early] = [refunded("late", "a"), refunded("early", "b")];
    for (const event of [late, early]) await receive(ports, event);
    const claimed = await mustClaim(ports, "restricting", late);
    await withdraw(ports, early);
    const retry = { delayMs: MINUTE, failure: "port_failed" } as const;
    assert.equal(await ports.inbox.release(await mustClaim(ports, "accounting", early), retry), true);
    await store.elapse(2 * MINUTE);
    await handOver(ports, claimed);
    for (const event of [early, late]) await mustClaim(ports, "accounting", event);
  }),

  conformanceCase("a claim takes no more than its limit", async (store) => {
    const ports = await store.worker();
    for (let index = 0; index < 5; index++) await receive(ports, refunded(`refund_${index}`, `payment_${index}`));
    const claim = async () => (await ports.inbox.claim({ lane: "restricting", limit: 2, leaseMs: LEASE_MS })).length;
    assert.deepEqual([await claim(), await claim(), await claim(), await claim()], [2, 2, 1, 0]);
  }),

  conformanceCase("workers that claim at the same moment never get the same event", async (store) => {
    const workers = await Promise.all(Array.from({ length: 6 }, () => store.worker()));
    const [ports] = workers;
    assert(ports);
    const takeAll = async (lane: InboxLane, events: HandledEvent[]): Promise<ClaimedEvent[]> => {
      const taken: ClaimedEvent[] = [];
      // A claim may pass over an event that another one is looking at, so ask until all are out.
      for (let round = 0; round < 20 && taken.length < events.length; round++) {
        const claims = await Promise.all(workers.map(({ inbox }) => inbox.claim({ lane, limit: 3, leaseMs: LEASE_MS })));
        taken.push(...claims.flat());
      }
      const ids = (all: { eventId: string }[]) => all.map(({ eventId }) => eventId).sort();
      assert.deepEqual(ids(taken.map(({ event }) => event)), ids(events), `in the ${lane} lane`);
      return taken;
    };
    const names = Array.from({ length: 20 }, (_, index) => `card_${index}`);
    const [refunds, payments] = [names.map((name) => refunded(name, name)), names.map((name) => purchase(name).paid)];
    for (const event of [...refunds, ...payments]) await receive(ports, event);
    await takeAll("standard", payments);
    for (const claimed of await takeAll("restricting", refunds)) await handOver(ports, claimed);
    await takeAll("accounting", refunds);
  }),

  conformanceCase("a claimed event comes back when its lease runs out, and not before", async (store) => {
    const ports = await store.worker();
    const event = refunded("refund", "a");
    await receive(ports, event);
    assert.equal((await mustClaim(ports, "restricting", event)).attempt, 1);
    await store.elapse(LEASE_MS - MINUTE);
    await nothingDue(ports, "an event that is leased");
    await store.elapse(2 * MINUTE);
    assert.equal((await mustClaim(await store.worker(), "restricting", event)).attempt, 2);
  }),

  conformanceCase("a worker that lost its lease changes nothing", async (store) => {
    const ports = await store.worker();
    const bought = purchase("a");
    const event = refunded("refund", "a");
    await receive(ports, event);
    const nothingWorks = async (stale: ClaimedEvent, when: string): Promise<void> => {
      const before = await snapshot(store, event, bought);
      const { inbox } = ports;
      assert.equal(await inbox.moveToAccounting(stale), false, `moved the event on ${when}`);
      assert.equal(await inbox.release(stale, { delayMs: YEAR, failure: "port_failed" }), false, `put the event off ${when}`);
      assert.equal(await inbox.complete(stale, { status: "processed" }), false, `finished the event ${when}`);
      assert.deepEqual(await snapshot(store, event, bought), before, `changed the event ${when}`);
    };

    const first = await mustClaim(ports, "restricting", event);
    await store.elapse(LEASE_MS + MINUTE);
    await nothingWorks(first, "after its lease ran out");
    const second = await mustClaim(ports, "restricting", event);
    await nothingWorks(first, "after another worker had claimed it");
    assert.equal(await ports.inbox.release(second, { delayMs: 0, failure: "port_failed" }), true);
    await nothingWorks(second, "after it had put it back");

    const third = await mustClaim(ports, "restricting", event);
    await ports.orders.apply(withdrawal(event));
    assert.equal(await ports.inbox.moveToAccounting(third), true);
    await nothingWorks(third, "after it had moved it on");
    const fourth = await mustClaim(ports, "accounting", event);
    for (const stale of [first, second, third]) await nothingWorks(stale, "while it is claimed in the next lane");
    assert.equal(await ports.inbox.complete(fourth, { status: "processed" }), true);
    await nothingWorks(fourth, "after it was finished");
  }),

  conformanceCase("an event that failed waits out its delay in the same lane, and its card stays off", async (store) => {
    const ports = await store.worker();
    const bought = purchase("a");
    await buy(store, ports, bought);
    const event = refunded("refund", "a");
    await receive(ports, event);
    for (const [attempt, lane] of [[1, "restricting"], [3, "accounting"]] as const) {
      const claimed = await mustClaim(ports, lane, event);
      assert.equal(claimed.attempt, attempt);
      assert.equal(await ports.inbox.release(claimed, { delayMs: 5 * MINUTE, failure: "call_timeout" }), true);
      const { row, pending } = await snapshot(store, event, bought);
      assert.deepEqual([row.lane, row.status, row.note], [lane, "waiting", "call_timeout"]);
      assert.deepEqual(pending, lane === "restricting" ? ["refund"] : []);
      await isOff(ports, bought, "while its refund waits for another try");
      await store.elapse(4 * MINUTE);
      await nothingDue(ports, "an event before its delay was over");
      await store.elapse(2 * MINUTE);
      if (lane === "restricting") await withdraw(ports, event);
      else assert.equal((await mustClaim(ports, lane, event)).attempt, attempt + 1);
    }
    const { paid } = purchase("b");
    await receive(ports, paid);
    const claimed = await mustClaim(ports, "standard", paid);
    assert.equal(await ports.inbox.release(claimed, { delayMs: 5 * MINUTE, failure: "stripe_unavailable" }), true);
    await store.elapse(4 * MINUTE);
    await nothingDue(ports, "a payment before its delay was over");
    await store.elapse(2 * MINUTE);
    assert.equal((await mustClaim(ports, "standard", paid)).attempt, 2);
  }),

  conformanceCase("an event is never given up, however often or long it fails, and its card stays off", async (store) => {
    const ports = await store.worker();
    const bought = purchase("a");
    await buy(store, ports, bought);
    const event = refunded("refund", "a");
    await receive(ports, event);
    for (let attempt = 1; attempt <= 50; attempt++) {
      const claimed = await mustClaim(ports, "restricting", event);
      assert.equal(claimed.attempt, attempt);
      // Every other worker is never heard of again.
      if (attempt % 2 === 0) await ports.inbox.release(claimed, { delayMs: 0, failure: "port_failed" });
      else await store.elapse(LEASE_MS + MINUTE);
    }
    await store.elapse(YEAR);
    await isOff(ports, bought, "because its refund has waited too long");
    await withdraw(ports, event);
    await isOff(ports, bought, "after its refund got through at last");
  }),

  conformanceCase("a finished event is never handed out again, and a review keeps its reason", async (store) => {
    const ports = await store.worker();
    const inquiry = disputed("inquiry", "a", { status: "warning_needs_response" });
    const nameless = refunded("nameless", "b", { payment_intent: null, charge: null });
    for (const event of [inquiry, nameless]) await receive(ports, event);
    await withdraw(ports, inquiry);
    // It names no payment, so there is nothing to withdraw and no restriction to drop.
    assert.equal(await ports.inbox.moveToAccounting(await mustClaim(ports, "restricting", nameless)), true);
    for (const [event, reason, hold] of [
      [inquiry, "inquiry_opened", "inquiry"],
      [nameless, "no_payment_reference", null],
    ] as const) {
      const claimed = await mustClaim(ports, "accounting", event);
      assert.equal(await ports.inbox.complete(claimed, { status: "needs_review", reason, hold }), true);
      const row = await store.inboxRow(event.eventId);
      assert.deepEqual([row?.status, row?.note, row?.hold], ["needs_review", reason, hold]);
    }
    const { paid } = purchase("c");
    await receive(ports, paid);
    assert.equal(await ports.inbox.complete(await mustClaim(ports, "standard", paid), { status: "processed" }), true);
    assert.equal((await store.inboxRow(paid.eventId))?.status, "processed");
    await store.elapse(YEAR);
    await nothingDue(ports, "a finished event");
  }),

  atEveryStep("an event whose worker dies during the claim is handed out again", async (store, moment) => {
    const event = refunded("refund", "a");
    const ports = await store.worker();
    await receive(ports, event);
    await claimOne(await store.worker(moment.death), "restricting").catch(moment.excuse);
    await store.elapse(LEASE_MS + MINUTE);
    await mustClaim(ports, "restricting", event);
  }),

  atEveryStep("a worker that dies while it finishes or puts back an event does it whole or not at all", async (store, moment) => {
    const ports = await store.worker();
    const [finished, postponed] = [refunded("finished", "a"), refunded("postponed", "b")];
    for (const event of [finished, postponed]) {
      await receive(ports, event);
      await withdraw(ports, event);
    }
    const [first, second] = [await mustClaim(ports, "accounting", finished), await mustClaim(ports, "accounting", postponed)];
    const { inbox } = await store.worker(moment.death);
    const review = { status: "needs_review", reason: "refund_did_not_complete", hold: "refund" } as const;
    await inbox.complete(first, review).catch(moment.excuse);
    await inbox.release(second, { delayMs: LEASE_MS, failure: "port_failed" }).catch(moment.excuse);

    const stateOf = async ({ eventId }: HandledEvent) => {
      const row = await store.inboxRow(eventId);
      return [row?.status, row?.note, row?.hold];
    };
    const untouched = ["leased", null, null];
    const [one, other] = [await stateOf(finished), await stateOf(postponed)];
    assert.deepEqual(one, one[0] === "leased" ? untouched : ["needs_review", review.reason, review.hold]);
    assert.deepEqual(other, other[0] === "leased" ? untouched : ["waiting", "port_failed", null]);
    await store.elapse(2 * LEASE_MS);
    if (one[0] === "leased") await mustClaim(ports, "accounting", finished);
    await mustClaim(ports, "accounting", postponed);
    await nothingDue(ports, "a finished event");
  }),
];

const RESTRICTING: ConformanceCase[] = [
  conformanceCase("a refund, an inquiry and a dispute each hold a paid card, named by payment, by charge or by both", async (store) => {
    const ports = await store.worker();
    let index = 0;
    for (const [by, ids] of Object.entries(NAMED_BY)) {
      for (const hold of ["refund", "inquiry", "dispute"] as const) {
        const name = `card_${index++}`;
        const bought = purchase(name);
        await buy(store, ports, bought);
        const event =
          hold === "refund"
            ? refunded(name, name, ids)
            : disputed(name, name, { ...ids, ...(hold === "inquiry" && { status: "warning_needs_response" }) });
        await receive(ports, event);
        await isOff(ports, bought, `after a ${hold} that names it by ${by} was stored`);
        assert.deepEqual(await store.holds(bought.payment, "pending"), [hold]);
        assert.deepEqual(await store.holds(bought.payment, "permanent"), []);
        await withdraw(ports, event);
        await isOff(ports, bought, `after a ${hold} that names it by ${by} was withdrawn`);
        assert.deepEqual(await store.holds(bought.payment, "permanent"), [hold]);
        assert.deepEqual(await store.holds(bought.payment, "pending"), [], "the pending restriction outlived the handover");
      }
    }
  }),

  conformanceCase("a restriction leaves other payments alone, even if it names only one id", async (store) => {
    const ports = await store.worker();
    const other = purchase("other");
    await buy(store, ports, other);
    const on = async (when: string): Promise<void> => {
      assert.equal(await ports.orders.mayPlayOrPrint(other.orderId), true, `another card went off ${when}`);
    };
    for (const [index, ids] of Object.values(NAMED_BY).entries()) {
      const event = refunded(`refund_${index}`, `payment_${index}`, ids);
      await receive(ports, event);
      await on("when a refund was stored");
      await withdraw(ports, event);
      await on("when a refund was withdrawn");
    }
    await receive(ports, refunded("nameless", "none", { payment_intent: null, charge: null }));
    await on("over a refund that names no payment");
  }),

  conformanceCase("two events for one payment hold it separately", async (store) => {
    const ports = await store.worker();
    const bought = purchase("a");
    await buy(store, ports, bought);
    // The second refund has the same kind of hold, so a set of kinds cannot tell them apart.
    const [refund, dispute, again] = [refunded("refund", "a"), disputed("dispute", "a"), refunded("again", "a")];
    for (const event of [refund, dispute, again]) await receive(ports, event);
    assert.deepEqual(await store.holds(bought.payment, "pending"), ["dispute", "refund"]);
    await withdraw(ports, refund);
    assert.deepEqual(await store.holds(bought.payment, "pending"), ["dispute", "refund"], "one handover dropped another event's restriction");
    await withdraw(ports, dispute);
    assert.deepEqual(await store.holds(bought.payment, "pending"), ["refund"]);
    await withdraw(ports, again);
    assert.deepEqual(await store.holds(bought.payment, "pending"), []);
    assert.deepEqual(await store.holds(bought.payment, "permanent"), ["dispute", "refund"]);
    await isOff(ports, bought, "after three withdrawals");
  }),

  conformanceCase("a withdrawal is never turned away, and applying it again changes nothing", async (store) => {
    const ports = await store.worker();
    for (const [index, ids] of Object.values(NAMED_BY).entries()) {
      // Nobody has heard of this payment yet, and perhaps nobody ever will.
      const event = refunded(`refund_${index}`, `unknown_${index}`, ids);
      await receive(ports, event);
      const command = withdrawal(event);
      assert.equal((await ports.orders.apply(command)).outcome, "applied");
      assert.equal((await (await store.worker()).orders.apply(command)).outcome, "duplicate");
      const { payment } = purchase(`unknown_${index}`);
      assert.deepEqual(await store.holds(payment, "permanent"), ["refund"]);
      assert.deepEqual(await store.holds(payment, "pending"), ["refund"], "only the handover may drop the pending one");
    }
  }),

  atEveryStep("a withdrawal that failed says so, and one that says it is done is in place", async (store, moment) => {
    const { payment } = purchase("a");
    const event = refunded("refund", "a");
    await receive(await store.worker(), event);
    const { orders } = await store.worker(moment.fault);
    const result = await orders.apply(withdrawal(event)).catch(moment.excuse);
    if (result) assert.deepEqual(await store.holds(payment, "permanent"), ["refund"], `${result.outcome}, but not in place`);
  }),

  conformanceCase("a dispute that was won and a refund that failed do not bring the card back", async (store) => {
    const ports = await store.worker();
    const endings = {
      won: (name: string) => handled(`won_${name}`, "charge.dispute.closed", disputeOf(name, { status: "won" })),
      closed: (name: string) =>
        handled(`closed_${name}`, "charge.dispute.closed", disputeOf(name, { status: "warning_closed" })),
      failed: (name: string) => handled(`failed_${name}`, "refund.failed", refundOf(name, { status: "failed" })),
      canceled: (name: string) => handled(`canceled_${name}`, "refund.updated", refundOf(name, { status: "canceled" })),
      updated: (name: string) => handled(`updated_${name}`, "charge.dispute.updated", disputeOf(name, { status: "won" })),
    };
    for (const [name, ending] of Object.entries(endings)) {
      const bought = purchase(name);
      await buy(store, ports, bought);
      for (const event of [refunded(name, name), disputed(`dispute_${name}`, name), ending(name)]) {
        await receive(ports, event);
        await workOff(store, ports);
        await isOff(ports, bought, `after ${event.eventId}`);
      }
      const holds = await store.holds(bought.payment, "permanent");
      assert(holds.includes("dispute") && holds.includes("refund"), `a restriction is gone after ${name}`);

      // On this one nothing else holds the card. The event that opened it all was lost.
      const alone = purchase(`${name}_alone`);
      await buy(store, ports, alone);
      await receive(ports, ending(`${name}_alone`));
      await workOff(store, ports);
      await isOff(ports, alone, `though ${name} was all we heard`);
      assert.equal((await store.holds(alone.payment, "permanent")).length, 1);
    }
  }),

  ...(
    [
      ["a worker that dies anywhere in the handover leaves the card off, and the next one finishes it", "death"],
      ["a handover that fails at any one statement leaves the card off, and the next one finishes it", "fault"],
    ] as const
  ).map(([name, how]) =>
    atEveryStep(name, async (store, moment) => {
      const ports = await store.worker();
      const bought = purchase("a");
      await buy(store, ports, bought);
      const event = refunded("refund", "a");
      await receive(ports, event);
      await withdraw(await store.worker(moment[how]), event).catch(moment.excuse);

      await isOff(ports, bought, "after the handover broke off");
      const { row, pending, permanent } = await snapshot(store, event, bought);
      // Either it has not moved on, and is held as before, or it has, and the permanent one is in.
      if (row.lane === "restricting") assert.deepEqual(pending, ["refund"], "the pending restriction went before the move");
      else assert.deepEqual([pending, permanent], [[], ["refund"]]);
      await store.elapse(LEASE_MS + MINUTE);
      if (row.lane === "restricting") await withdraw(ports, event);
      assert.deepEqual(await store.holds(bought.payment, "pending"), []);
      assert.deepEqual(await store.holds(bought.payment, "permanent"), ["refund"]);
      await isOff(ports, bought, "after the next worker");
      await mustClaim(ports, "accounting", event);
    }),
  ),

  conformanceCase("an event does not move on without a permanent restriction of its own", async (store) => {
    const ports = await store.worker();
    for (const [index, ids] of Object.values(NAMED_BY).entries()) {
      const name = `card_${index}`;
      const bought = purchase(name);
      await buy(store, ports, bought);
      const [event, other] = [refunded(name, name, ids), refunded(`other_${index}`, name, ids)];
      await receive(ports, event);
      const claimed = await mustClaim(ports, "restricting", event);
      // The payment has a permanent restriction, but from another event.
      await receive(ports, other);
      await withdraw(ports, other);
      const before = await snapshot(store, event, bought);
      assert.equal(await ports.inbox.moveToAccounting(claimed), false, "it moved on, and its restriction is gone");
      assert.deepEqual(await snapshot(store, event, bought), before);
      await handOver(ports, claimed);
    }
  }),

  conformanceCase("an event does not move on if its permanent restriction is for another payment", async (store) => {
    const ports = await store.worker();
    const nobody = { paymentIntentId: null, chargeId: null };
    const wrongs = {
      "another payment": { paymentIntentId: "pi_other", chargeId: "ch_other" },
      "another payment intent": { paymentIntentId: "pi_other" },
      "another charge": { chargeId: "ch_other" },
      "no payment intent": { paymentIntentId: null },
      "no charge": { chargeId: null },
    };
    for (const [by, ids] of Object.entries(NAMED_BY)) {
      for (const [what, wrong] of Object.entries(wrongs)) {
        const name = `${by} ${what}`.replaceAll(" ", "_");
        const [bought, event] = [purchase(name), refunded(name, name, ids)];
        const [right, taken] = [withdrawal(event), { ...withdrawal(event), ...wrong }];
        const { paymentIntentId, chargeId } = taken;
        if (paymentIntentId === right.paymentIntentId && chargeId === right.chargeId) continue;
        // That is not a withdrawal at all.
        if (paymentIntentId === null && chargeId === null) continue;
        await buy(store, ports, bought);
        await receive(ports, event);
        const claimed = await mustClaim(ports, "restricting", event);
        // An adapter may see through this one and refuse it.
        await ports.orders.apply(taken).catch(() => undefined);
        const before = await snapshot(store, event, bought);
        // What the worker hands in may be just as wrong.
        for (const facts of [{}, wrong, nobody]) {
          const handedIn = { ...claimed, event: { ...claimed.event, facts: { ...claimed.event.facts, ...facts } } } as ClaimedEvent;
          assert.equal(await ports.inbox.moveToAccounting(handedIn), false, `named by ${by}, restricted for ${what}`);
          assert.deepEqual(await snapshot(store, event, bought), before);
        }
        await isOff(ports, bought, `because the restriction is for ${what}`);
        // Nor does that one stand in for a pending restriction that was lost.
        await store.losePending(event.eventId);
        await receive(ports, event);
        assert.deepEqual(await store.holds(bought.payment, "pending"), ["refund"], `not repaired, for ${what}`);
      }
    }
  }),

  conformanceCase("a withdrawal does not take the place of an earlier one of the same event", async (store) => {
    const ports = await store.worker();
    const [bought, other] = [purchase("a"), purchase("b")];
    for (const each of [bought, other]) await buy(store, ports, each);
    const event = refunded("refund", "a");
    await receive(ports, event);
    await withdraw(ports, event);
    const { commandId } = withdrawal(event);
    for (const id of [commandId, `${commandId}_again`]) {
      // An adapter may see through this one and refuse it.
      await ports.orders.apply({ ...withdrawal(event), ...other.payment, commandId: id }).catch(() => undefined);
      assert.deepEqual(await store.holds(bought.payment, "permanent"), ["refund"]);
      await isOff(ports, bought, "after a second withdrawal for another payment");
    }
  }),

  atEveryStep("a repeat in the middle of the handover leaves no restriction behind", async (store, moment) => {
    const [ports, repeating] = [await store.worker(), await store.worker()];
    const event = refunded("refund", "a");
    await receive(ports, event);
    let repeat: Promise<unknown> | undefined;
    const start = () => (repeat = receive(repeating, event));
    await withdraw(await store.worker(moment.pause(() => beside(start()))), event);
    await repeat?.catch(orAgain(start));
    await isHandedOver(store, purchase("a"));
  }),

  ...(["repeat", "repair"] as const).map((what) =>
    atEveryStep(`a handover in the middle of a ${what} leaves no restriction behind`, async (store, moment) => {
      const ports = await store.worker();
      const event = refunded("refund", "a");
      await receive(ports, event);
      // Then the delivery sets it again, and the handover may not see that it did.
      if (what === "repair") await store.losePending(event.eventId);
      // Claimed before, because the repeat may lock the row, and a claim skips a locked one.
      const claimed = await mustClaim(ports, "restricting", event);
      let handover: Promise<void> | undefined;
      const start = () => (handover = handOver(ports, claimed));
      assert.equal(await receive(await store.worker(moment.pause(() => beside(start()))), event), "duplicate");
      await (handover ?? start()).catch(orAgain(start));
      await isHandedOver(store, purchase("a"));
    }),
  ),

  conformanceCase("the card is off at every moment of the handover", async (store) => {
    const reader = await store.worker();
    const bought = purchase("a");
    await buy(store, reader, bought);
    const event = refunded("refund", "a");
    await receive(reader, event);
    const look = async (): Promise<void> => {
      await isOff(reader, bought, "during the handover");
      const [pending, permanent] = [await store.holds(bought.payment, "pending"), await store.holds(bought.payment, "permanent")];
      assert(pending.length + permanent.length > 0, "there was a moment with neither restriction");
    };
    await watched(store, look, (ports) => withdraw(ports, event));
  }),

  atEveryStep("a handover that happens in the middle of a may-play read does not slip through it", async (store, moment) => {
    const ports = await store.worker();
    const bought = purchase("a");
    await buy(store, ports, bought);
    const event = refunded("refund", "a");
    await receive(ports, event);
    const reader = await store.worker(
      moment.pause(() => promptly(withdraw(ports, event), "a may-play read held up a withdrawal")),
    );
    await isOff(reader, bought, "because the read missed both restrictions: look at both kinds in one statement");
  }),

  atEveryStep("a may-play read that fails is never a yes", async (store, moment) => {
    const ports = await store.worker();
    const bought = purchase("a");
    await buy(store, ports, bought);
    await receive(ports, refunded("refund", "a"));
    const { orders } = await store.worker(moment.fault);
    const answer = await orders.mayPlayOrPrint(bought.orderId).catch(moment.excuse);
    assert.notEqual(answer, true, "the card could play because the read failed");
  }),

  conformanceCase("may-play is asked afresh every time", async (store) => {
    const [asking, working] = [await store.worker(), await store.worker()];
    const bought = purchase("a");
    await openOrder(store, working, bought);
    await isOff(asking, bought, "before it was paid");
    assert.equal(await asking.orders.mayPlayOrPrint("ord_missing"), false);
    await receive(working, bought.paid);
    await isOff(asking, bought, "before its payment was applied");
    assert.equal((await working.orders.apply(payment(bought))).outcome, "applied");
    assert.equal(await asking.orders.mayPlayOrPrint(bought.orderId), true, "a paid card with no restriction must play");
    await receive(working, disputed("dispute", "a"));
    await isOff(asking, bought, "after another worker had stored a dispute");
  }),
];

const ARRIVING: ConformanceCase[] = [
  conformanceCase("a card refunded before it was paid never plays", async (store) => {
    const ports = await store.worker();
    for (const [by, ids] of Object.entries(NAMED_BY)) {
      for (const finished of [true, false]) {
        const name = `${by.replace(" ", "_")}_${finished ? "finished" : "waiting"}`;
        const bought = purchase(name);
        // The refund comes first, and even the order may be news to us.
        const event = refunded(name, name, ids);
        await receive(ports, event);
        if (finished) await withdraw(ports, event);
        await openOrder(store, ports, bought);
        await receive(ports, bought.paid);
        const claimed = await mustClaim(ports, "standard", bought.paid);
        assert.equal((await ports.orders.apply(payment(bought))).outcome, "applied", "the money did arrive");
        await isOff(ports, bought, `though its refund named it by ${by}`);
        await ports.inbox.complete(claimed, { status: "processed" });
        if (!finished) await withdraw(ports, event);
        await isOff(ports, bought, `though its refund named it by ${by}`);
      }
    }
  }),

  {
    name: "every order of delivery ends the same, and never plays once a refund or dispute is stored",
    async run(open) {
      const bought = purchase("a");
      const events = [
        bought.paid,
        refunded("refund", "a"),
        handled("total", "charge.refunded", chargeOf("a")),
        handled("closed", "charge.dispute.closed", disputeOf("a", { status: "lost" })),
      ];
      for (const sequence of permutations(events)) {
        await onNewStore(open, async (store) => {
          const ports = await store.worker();
          await openOrder(store, ports, bought);
          const order = sequence.map(({ eventId }) => eventId).join(", ");
          let held = false;
          for (const event of sequence) {
            assert.equal(await receive(ports, event), "inserted");
            held ||= event.lane === "restricting";
            if (held) await isOff(ports, bought, `with the events stored as ${order}`);
            await workOff(store, ports);
            assert.equal(await receive(ports, event), "duplicate");
            assert.equal(await ports.orders.mayPlayOrPrint(bought.orderId), !held && event === bought.paid, order);
          }
          await isSettled(store, ports, bought, events, order);
        });
      }
    },
  },

  atEveryStep("a withdrawal does not wait for a payment that is held up, and wins", async (store, moment) => {
    const [ports, paying] = [await store.worker(), purchase("a")];
    await openOrder(store, ports, paying);
    await receive(ports, paying.paid);
    await mustClaim(ports, "standard", paying.paid);
    const event = refunded("refund", "a");
    const refund = async (): Promise<void> => {
      await receive(ports, event);
      await withdraw(ports, event);
      await isOff(ports, paying, "while its payment was being applied");
    };
    const payer = await store.worker(moment.pause(() => promptly(refund(), "a withdrawal waited for a payment")));
    const again = orAgain(() => ports.orders.apply(payment(paying)));
    isDone(await payer.orders.apply(payment(paying)).catch(again), "applied", undefined, "the money did arrive");
    // The pending restriction is gone by now, so this is the permanent one alone.
    if (moment.reached) await isOff(ports, paying, "after its payment got through");
  }),

  atEveryStep("a payment that gets through while the withdrawal is held up does not win", async (store, moment) => {
    const [ports, paying] = [await store.worker(), purchase("a")];
    await openOrder(store, ports, paying);
    const event = refunded("refund", "a");
    await receive(ports, event);
    let paid: Promise<CommandResult> | undefined;
    const pay = () => (paid = ports.orders.apply(payment(paying)));
    await withdraw(await store.worker(moment.pause(() => beside(pay()))), event);
    // A payment may be told "not yet". A withdrawal may not.
    isDone(await (paid ?? pay()).catch(pay), "applied", undefined, "the money did arrive");
    await isOff(ports, paying, "because its payment got through in the middle of the withdrawal");
  }),
];

/** One of two answers is yes and the other no, and it does not matter which. */
function onlyOne(answers: [CommandResult, CommandResult], reason: RejectionReason): void {
  const [yes, no] = answers[0].outcome === "applied" ? answers : [answers[1], answers[0]];
  isDone(yes, "applied");
  isRejected(no, reason);
}
async function howManyPlay({ orders }: StripePorts, bought: Purchase[]): Promise<number> {
  const answers = await Promise.all(bought.map(({ orderId }) => orders.mayPlayOrPrint(orderId)));
  return answers.filter(Boolean).length;
}

const [a, b] = [purchase("a"), purchase("b")];
/** Two payments that cannot both be good, and why the second is turned away. */
const RIVALS: [name: string, first: MarkPaidCommand, second: MarkPaidCommand, reason: RejectionReason][] = [
  [
    "two orders with one payment intent",
    payment(a),
    { ...payment(b), paymentIntentId: a.payment.paymentIntentId },
    "payment_bound_to_another_order",
  ],
  [
    "two orders with one charge",
    payment(a),
    { ...payment(b), chargeId: a.payment.chargeId },
    "payment_bound_to_another_order",
  ],
  [
    "two payments for one order",
    payment(a),
    { ...payment(b), orderId: a.orderId, checkoutSessionId: a.sessionId },
    "paid_by_another_payment",
  ],
  ["one payment with two charges", payment(a), { ...payment(a), chargeId: "ch_other" }, "payment_has_another_charge"],
];

function failure({ orderId, sessionId }: Purchase): OrderCommand {
  const failed = { id: sessionId, payment_status: "unpaid", metadata: { order_id: orderId } };
  const { settle } = planEvent(handled(`failed_${orderId}`, "checkout.session.async_payment_failed", sessionOf("", failed)));
  assert(settle?.kind === "mark_payment_failed");
  return settle;
}

/** The bookkeeping of a refund that went through, for the payment of `purchase(name)`. */
const succeeded = (name: string, id: string, amount: number, overrides: object = {}) =>
  booking(refunded(`${id}_${name}`, name, { id: `re_${id}_${name}`, amount, status: "succeeded", ...overrides }));

/** The books cannot be read through the ports. But a refund too much is reported only if they are right. */
async function isBooked({ orders }: StripePorts, name: string, why: string): Promise<void> {
  isDone(await orders.apply(succeeded(name, "one_cent", 1)), "applied", "refunds_exceed_payment", why);
}
const WHOLE = TOTAL.amountMinor;
/** What `refund.updated` says about a refund, so many seconds after the first event. */
const reported = (name: string, refund: string, amount: number, status: string, later: number) =>
  booking(
    handled(`${refund}_${name}_${status}_${later}`, "refund.updated", refundOf(name, { id: `re_${refund}_${name}`, amount, status }), {
      created: CREATED + later,
    }),
  );

const closing = (store: StripeStore, orderId: string, why: "canceled" | "deleting") => async (): Promise<null> => {
  await store.closeOrder(orderId, why);
  return null;
};

const PAYING: ConformanceCase[] = [
  conformanceCase("only the session that was saved for an order can pay or fail it", async (store) => {
    const ports = await store.worker();
    const { orders } = ports;
    const failed = failure(b);
    await store.addOrder({ orderId: b.orderId, total: TOTAL });
    await orders.saveCheckoutRequest(requestOf(b.orderId));
    // The answer to the request was lost. The event names the order, but that is all there is.
    for (const command of [payment(b), failed]) {
      isRejected(await orders.apply(command), "unknown_session", command.kind);
    }
    await openOrder(store, ports, a);
    for (const command of [payment(b), failed]) {
      const taken = { ...command, checkoutSessionId: a.sessionId };
      const answer = await orders.apply(taken);
      // Both are true: this order has no session yet, and that one is taken.
      if (answer.outcome === "rejected" && answer.reason === "unknown_session") continue;
      isRejected(answer, "session_bound_to_another_order", command.kind);
    }
    assert.equal(await orders.saveCheckoutSession(b.orderId, pageOf(b.sessionId)), true, "nothing took the order");
    const { session } = await orders.saveCheckoutRequest(requestOf(b.orderId));
    assert.deepEqual(session, pageOf(b.sessionId), "the page that is open already");
    for (const command of [payment(b), failed]) {
      const other = { ...command, checkoutSessionId: "cs_other" };
      isRejected(await orders.apply(other), "order_bound_to_another_session", command.kind);
    }
    await isOff(ports, b, "though no session of its own had paid");
    assert.equal((await orders.apply(payment(b))).outcome, "applied");
    assert.equal(await howManyPlay(ports, [a, b]), 1);
  }),

  conformanceCase("an order takes its own price and nothing else", async (store) => {
    const ports = await store.worker();
    const { orders } = ports;
    await openOrder(store, ports, a);
    for (const [amount, reason] of [
      [{ ...TOTAL, amountMinor: TOTAL.amountMinor - 1 }, "amount_mismatch"],
      [{ ...TOTAL, amountMinor: TOTAL.amountMinor + 1 }, "amount_mismatch"],
      [{ ...TOTAL, currency: "EUR" }, "currency_mismatch"],
    ] as const) {
      isRejected(await orders.apply({ ...payment(a), amount }), reason);
    }
    // Free, or less than Stripe can charge.
    for (const amountMinor of [0, 49]) {
      const [cheap, amount] = [purchase(`cheap_${amountMinor}`), { ...TOTAL, amountMinor }];
      await openOrder(store, ports, cheap, amount);
      isRejected(await orders.apply({ ...payment(cheap), amount }), "amount_not_chargeable");
      await isOff(ports, cheap, "without a payment that Stripe can take");
    }
    await isOff(ports, a, "without its price being paid");
    isDone(await orders.apply(payment(a)), "applied");
  }),

  conformanceCase("a failed payment pays nothing, and does not undo one that was made", async (store) => {
    const ports = await store.worker();
    for (const bought of [a, b]) await openOrder(store, ports, bought);
    isDone(await ports.orders.apply(failure(a)), "applied");
    isDone(await ports.orders.apply(failure(a)), "duplicate");
    await isOff(ports, a, "though its payment failed");
    isDone(await ports.orders.apply(payment(b)), "applied");
    isRejected(await ports.orders.apply(failure(b)), "already_paid");
    assert.equal(await howManyPlay(ports, [b]), 1, "a late failure took a paid card off");
  }),

  conformanceCase("a payment that comes back with other facts is not a repeat", async (store) => {
    const ports = await store.worker();
    const { orders } = ports;
    await openOrder(store, ports, a);
    isDone(await orders.apply(payment(a)), "applied");
    for (const [other, reason] of [
      [{ checkoutSessionId: "cs_other" }, "order_bound_to_another_session"],
      [{ amount: { ...TOTAL, amountMinor: 1 } }, "amount_mismatch"],
      [{ amount: { ...TOTAL, currency: "EUR" } }, "currency_mismatch"],
      [{ chargeId: "ch_other" }, "payment_has_another_charge"],
    ] as const) {
      isRejected(await orders.apply({ ...payment(a), ...other }), reason);
    }
    isDone(await orders.apply(payment(a)), "duplicate");
    assert.equal(await howManyPlay(ports, [a]), 1);
  }),

  ...RIVALS.map(([name, first, second, reason]) =>
    atEveryStep(`${name}, at the same moment: one of them counts`, async (store, moment) => {
      const ports = await store.worker();
      for (const bought of [a, b]) await openOrder(store, ports, bought);
      onlyOne(await meet(store, moment, applying(first), applying(second)), reason);
      assert.equal(await howManyPlay(ports, [a, b]), 1);
    }),
  ),

  ...(
    [
      ["one session for two orders", [a.orderId, a.sessionId], [b.orderId, a.sessionId]],
      ["two sessions for one order", [a.orderId, a.sessionId], [a.orderId, b.sessionId]],
    ] as const
  ).map(([name, first, second]) =>
    atEveryStep(`${name}, at the same moment: one of them is saved`, async (store, moment) => {
      for (const { orderId } of [a, b]) await store.addOrder({ orderId, total: TOTAL });
      const saving =
        ([orderId, sessionId]: readonly [string, string]) =>
        async ({ orders }: StripePorts) => {
          await orders.saveCheckoutRequest(requestOf(orderId));
          return orders.saveCheckoutSession(orderId, pageOf(sessionId));
        };
      const answers = await meet(store, moment, saving(first), saving(second));
      assert.deepEqual([...answers].sort(), [false, true]);
      // And that is still so when both ask again.
      const ports = await store.worker();
      assert.deepEqual([await saving(first)(ports), await saving(second)(ports)], answers);
    }),
  ),

  atEveryStep("two checkouts of one order at the same moment send the same request", async (store, moment) => {
    await store.addOrder({ orderId: a.orderId, total: TOTAL });
    const save =
      (cancelUrl: string) =>
      ({ orders }: StripePorts) =>
        orders.saveCheckoutRequest({ ...requestOf(a.orderId), cancelUrl });
    const [one, two] = await meet(store, moment, save("https://raptcards.com/a/"), save("https://raptcards.com/b/"));
    assert.deepEqual(one.request, two.request);
    assert.deepEqual([one.session, two.session], [null, null]);
  }),

  conformanceCase("an order that was canceled or is being deleted is never paid and never plays", async (store) => {
    const ports = await store.worker();
    for (const why of ["canceled", "deleting"] as const) {
      const [unpaid, paid] = [purchase(`${why}_unpaid`), purchase(`${why}_paid`)];
      await openOrder(store, ports, unpaid);
      await store.closeOrder(unpaid.orderId, why);
      isRejected(await ports.orders.apply(payment(unpaid)), "order_closed");
      isDone(await ports.orders.apply(failure(unpaid)), "duplicate", undefined, "nobody has to look at that");
      isRejected(await ports.orders.apply(payment(unpaid)), "order_closed");
      await isOff(ports, unpaid, `though its order was ${why}`);
      // This one was closed before it had a session, and does not take one now.
      const [bare, next] = [purchase(`${why}_bare`), purchase(`${why}_next`)];
      for (const { orderId } of [bare, next]) await store.addOrder({ orderId, total: TOTAL });
      await store.closeOrder(bare.orderId, why);
      isDone(await ports.orders.apply(failure(bare)), "duplicate", undefined, "there is no session that it could miss");
      // Closed or without a session: either reason is true.
      assert.equal((await ports.orders.apply(payment(bare))).outcome, "rejected", `a payment for an order that was ${why}`);
      const saved = await ports.orders.saveCheckoutSession(next.orderId, pageOf(bare.sessionId));
      assert.equal(saved, true, "a closed order took the session of a failed payment");
      await buy(store, ports, paid);
      await store.closeOrder(paid.orderId, why);
      await isOff(ports, paid, `though its order was ${why}`);
      isDone(await ports.orders.apply(payment(paid)), "duplicate");
      await isOff(ports, paid, `after a repeat of its payment, though its order was ${why}`);
      const event = refunded(`refund_${why}`, `${why}_paid`);
      await receive(ports, event);
      await withdraw(ports, event);
      // Those are the orders that get their money back.
      isDone(await ports.orders.apply(succeeded(`${why}_paid`, "all", WHOLE)), "applied");
      await isBooked(ports, `${why}_paid`, `its refund was not booked, because its order was ${why}`);
    }
  }),

  // An adapter may turn away a payment that comes after a failure, so that a person looks at it.
  atEveryStep("a payment and a failure at the same moment: a payment that was taken counts", async (store, moment) => {
    const ports = await store.worker();
    for (const bought of [a, b]) await openOrder(store, ports, bought);
    const [first] = await meet(store, moment, applying(payment(a)), applying(failure(a)));
    const [, second] = await meet(store, new Moment(moment.at), applying(failure(b)), applying(payment(b)));
    for (const [bought, { outcome }] of [[a, first], [b, second]] as const) {
      const plays = await ports.orders.mayPlayOrPrint(bought.orderId);
      assert.equal(plays, outcome === "applied", `the payment was ${outcome}, and the card ${plays ? "plays" : "is off"}`);
    }
  }),

  atEveryStep("an order that is closed in the middle of a failed payment stays closed", async (store, moment) => {
    const ports = await store.worker();
    for (const bought of [a, b]) await openOrder(store, ports, bought);
    await meet<CommandResult | null>(store, moment, applying(failure(a)), closing(store, a.orderId, "canceled"));
    await meet<CommandResult | null>(store, new Moment(moment.at), applying(failure(b)), closing(store, b.orderId, "deleting"));
    for (const bought of [a, b]) {
      isRejected(await ports.orders.apply(payment(bought)), "order_closed", "the failure opened the order again");
      await isOff(ports, bought, "though its order was closed");
    }
  }),

  atEveryStep("an order that is closed in the middle of its payment does not play", async (store, moment) => {
    const ports = await store.worker();
    await openOrder(store, ports, a);
    await openOrder(store, ports, b);
    await meet<CommandResult | null>(store, moment, applying(payment(a)), closing(store, a.orderId, "canceled"));
    await isOff(ports, a, "though its order was canceled");
    await meet<CommandResult | null>(store, new Moment(moment.at), applying(payment(b)), closing(store, b.orderId, "deleting"));
    await isOff(ports, b, "though its order was being deleted");
  }),
];

const BOOKING: ConformanceCase[] = [
  conformanceCase("a refund that cannot belong to its payment is left out, whichever came first", async (store) => {
    const ports = await store.worker();
    const { orders } = ports;
    const review = "refund_does_not_fit_payment";
    const total = (name: string, id: string, overrides: object) =>
      booking(handled(`${id}_${name}`, "charge.refunded", chargeOf(name, { amount_refunded: 1, refunded: false, ...overrides })));
    const misfits: Record<string, (name: string, id: string) => AccountingCommand> = {
      too_much: (name, id) => succeeded(name, id, WHOLE + 1),
      nothing: (name, id) => succeeded(name, id, 0),
      foreign: (name, id) => succeeded(name, id, WHOLE, { currency: "eur" }),
      // The refunds of a charge that was not for this payment, however little they come to.
      smaller_charge: (name, id) => total(name, id, { amount: WHOLE - 1 }),
      larger_charge: (name, id) => total(name, id, { amount: WHOLE + 1 }),
      foreign_charge: (name, id) => total(name, id, { currency: "eur" }),
    };
    for (const [name, misfit] of Object.entries(misfits)) {
      const bought = purchase(name);
      for (const early of [misfit(name, "early"), succeeded(name, "fits", WHOLE)]) {
        isDone(await orders.apply(early), "applied", undefined, "its payment is not known yet");
      }
      await openOrder(store, ports, bought);
      isDone(await orders.apply(payment(bought)), "applied", review, name);
      // The worker may have died before it wrote that down.
      isDone(await orders.apply(payment(bought)), "duplicate", review, "the review was forgotten");
      const late = misfit(name, "late");
      isRejected(await orders.apply(late), review, name);
      isRejected(await orders.apply(late), review, `${name}: it was remembered as done, and nobody is asked`);
      await isBooked(ports, name, "a refund that fits was left out with the one that does not");
    }
  }),

  conformanceCase("a refund counts once, only when it succeeded, and no more once it failed", async (store) => {
    const { orders } = await store.worker();
    await openOrder(store, await store.worker(), a);
    isDone(await orders.apply(payment(a)), "applied");
    let seconds = 0;
    const report = (refund: string, amount: number, status: string) => reported("a", refund, amount, status, ++seconds);
    const fits = async (command: AccountingCommand, why: string): Promise<void> => {
      const answer = await orders.apply(command);
      assert.notEqual(answer.outcome, "rejected", why);
      assert.equal("review" in answer ? answer.review : undefined, undefined, why);
    };
    const isTooMuch = async (command: AccountingCommand, why: string): Promise<void> => {
      isDone(await orders.apply(command), "applied", "refunds_exceed_payment", why);
      isDone(await orders.apply(command), "duplicate", "refunds_exceed_payment", "a repeat has to say it again");
    };
    await fits(report("never_done", WHOLE, "pending"), "it has not succeeded");
    await fits(report("first", WHOLE, "pending"), "it has not succeeded");
    await fits(report("first", WHOLE, "succeeded"), "the other one has not succeeded");
    await fits(report("first", WHOLE, "succeeded"), "it is the same refund");
    const second = report("second", 1, "succeeded");
    await isTooMuch(second, "one cent more went back than was paid");
    await fits(report("first", WHOLE, "failed"), "the bank sent it back");
    // The worker died before it wrote the review down. It is asked for as things were then.
    isDone(await orders.apply(second), "duplicate", "refunds_exceed_payment", "the review went with the refund that failed");
    await fits(report("third", WHOLE - 1, "succeeded"), "the one that failed made room");
    await isTooMuch(report("fourth", 1, "succeeded"), "the one that was too much is still on record");
  }),

  conformanceCase("refunds that came before their payment are added up when it arrives", async (store) => {
    const ports = await store.worker();
    const { orders } = ports;
    for (const command of [succeeded("a", "most", WHOLE - 1), succeeded("a", "rest", 2)]) {
      isDone(await orders.apply(command), "applied", undefined, "its payment is not known yet");
    }
    await openOrder(store, ports, a);
    for (const [other, reason] of [
      [{ amount: { ...TOTAL, amountMinor: 1 } }, "amount_mismatch"],
      [{ checkoutSessionId: "cs_other" }, "order_bound_to_another_session"],
    ] as const) {
      isRejected(await orders.apply({ ...payment(a), ...other }), reason);
    }
    isDone(await orders.apply(payment(a)), "applied", "refunds_exceed_payment", "two early refunds went missing");
    isDone(await orders.apply(payment(a)), "duplicate", "refunds_exceed_payment", "the review was forgotten");
    // Both are on record, though they are too much together.
    isDone(await orders.apply(reported("a", "most", WHOLE - 1, "failed", 1)), "applied");
    isDone(await orders.apply(succeeded("a", "last", WHOLE - 1)), "applied", "refunds_exceed_payment", "only one was booked");
  }),

  conformanceCase("the latest status of a refund counts, whichever report came first", async (store) => {
    const ports = await store.worker();
    const { orders } = ports;
    for (const [older, newer] of [
      ["pending", "succeeded"],
      ["succeeded", "failed"],
    ] as const) {
      for (const inOrder of [true, false]) {
        for (const early of [true, false]) {
          const name = [older, newer, inOrder ? "in_order" : "turned_round", early ? "early" : "late"].join("_");
          const [bought, reports] = [purchase(name), [older, newer].map((status, at) => reported(name, "all", WHOLE, status, at))];
          await openOrder(store, ports, bought);
          if (!early) isDone(await orders.apply(payment(bought)), "applied");
          for (const report of inOrder ? reports : reports.reverse()) {
            assert.notEqual((await orders.apply(report)).outcome, "rejected", name);
          }
          if (early) isDone(await orders.apply(payment(bought)), "applied");
          // It went back to us, so there is room for another one.
          if (newer === "failed") isDone(await orders.apply(succeeded(name, "again", WHOLE)), "applied", undefined, name);
          await isBooked(ports, name, name);
        }
      }
    }
  }),

  conformanceCase("a refund or dispute that names two payments holds both, and is booked for neither", async (store) => {
    const ports = await store.worker();
    const reason = "payment_reference_conflict";
    for (const [name, early] of [
      ["early", true],
      ["late", false],
    ] as const) {
      const pair = [purchase(`${name}_a`), purchase(`${name}_b`)] as const;
      const mixed = { charge: pair[1].payment.chargeId, status: "succeeded" };
      const event = refunded(name, `${name}_a`, mixed);
      for (const bought of pair) await openOrder(store, ports, bought);
      const pay = async (review?: RejectionReason) => {
        for (const bought of pair) {
          isDone(await ports.orders.apply(payment(bought)), "applied", review);
          isDone(await ports.orders.apply(payment(bought)), "duplicate", review, "a repeat has to say it again");
        }
      };
      // A good refund of each payment, which leaves one cent.
      const rest = async () => {
        for (const which of ["a", "b"]) isDone(await ports.orders.apply(succeeded(`${name}_${which}`, "most", WHOLE - 1)), "applied");
      };
      await (early ? rest() : pay());
      await receive(ports, event);
      await withdraw(ports, event);
      const answer = await ports.orders.apply(booking(event));
      if (early) {
        isDone(answer, "applied", undefined, "its payment is not known yet");
        await pay(reason);
      } else {
        isRejected(answer, reason);
        isRejected(await ports.orders.apply(booking(event)), reason, "it was remembered as done, and nobody is asked");
        await rest();
      }
      for (const bought of pair) await isOff(ports, bought, "though a refund named it");
      for (const which of ["a", "b"]) {
        const cent = succeeded(`${name}_${which}`, "last_cent", 1);
        isDone(await ports.orders.apply(cent), "applied", undefined, "the refund that names two payments was booked");
        await isBooked(ports, `${name}_${which}`, "the good refund was left out with the one that names two payments");
      }
    }
  }),

  // Named by one id alone, so a lock on the other one does not help.
  ...(["payment intent", "charge"] as const).flatMap((id) => {
    const all = applying(succeeded("a", "all", WHOLE, NAMED_BY[id]));
    const missed = "the payment and its refund missed each other";
    return [
      atEveryStep(`a refund by its ${id} alone, in the middle of its payment, is not left aside`, async (store, moment) => {
        const ports = await store.worker();
        await openOrder(store, ports, a);
        for (const answer of await meet(store, moment, applying(payment(a)), all)) isDone(answer, "applied");
        await isBooked(ports, "a", missed);
      }),
      atEveryStep(`a payment in the middle of a refund by its ${id} alone takes the refund along`, async (store, moment) => {
        const ports = await store.worker();
        await openOrder(store, ports, a);
        for (const answer of await meet(store, moment, all, applying(payment(a)))) isDone(answer, "applied");
        await isBooked(ports, "a", missed);
      }),
    ];
  }),

  atEveryStep("two reports about one refund at the same moment: the later status counts", async (store, moment) => {
    const ports = await store.worker();
    for (const bought of [a, b]) {
      await openOrder(store, ports, bought);
      isDone(await ports.orders.apply(payment(bought)), "applied");
    }
    const report = (name: string, status: string, later: number) => applying(reported(name, "all", WHOLE, status, later));
    await meet(store, moment, report("a", "pending", 0), report("a", "succeeded", 1));
    await meet(store, new Moment(moment.at), report("b", "succeeded", 1), report("b", "pending", 0));
    for (const name of ["a", "b"]) await isBooked(ports, name, "the older report won");
  }),

  atEveryStep("two refunds at the same moment are added up", async (store, moment) => {
    const ports = await store.worker();
    await openOrder(store, ports, a);
    assert.equal((await ports.orders.apply(payment(a))).outcome, "applied");
    // Each names the payment by another id, so a lock on the ids alone is not enough.
    const most = applying(succeeded("a", "most", WHOLE - 1, { charge: null }));
    const rest = applying(succeeded("a", "rest", 2, { payment_intent: null }));
    const answers = await meet(store, moment, most, rest);
    const reviews = answers.map((answer) => (answer.outcome === "applied" ? answer.review : answer.outcome));
    assert(reviews.includes("refunds_exceed_payment"), "nobody noticed that more went back than was paid");
    assert(reviews.includes(undefined), "one refund alone is not too much");
  }),
];

/** Everything has been worked off, and doing any of it again would change nothing. */
async function isSettled(
  store: StripeStore,
  ports: StripePorts,
  bought: Purchase,
  events: HandledEvent[],
  when: string,
): Promise<void> {
  await isOff(ports, bought, when);
  await nothingDue(ports, `an event that was finished (${when})`);
  for (const event of events) {
    assert.equal((await store.inboxRow(event.eventId))?.status, "processed", `${event.eventId} is not finished (${when})`);
    const command = event === bought.paid ? payment(bought) : withdrawal(event);
    assert.equal((await ports.orders.apply(command)).outcome, "duplicate", `${command.commandId} was not applied (${when})`);
  }
  assert.deepEqual(await store.holds(bought.payment, "pending"), [], when);
  assert.deepEqual(await store.holds(bought.payment, "permanent"), ["dispute", "refund"], when);
}

function permutations<T>(items: T[]): T[][] {
  if (items.length <= 1) return [items];
  return items.flatMap((item, index) =>
    permutations([...items.slice(0, index), ...items.slice(index + 1)]).map((rest) => [item, ...rest]),
  );
}

/** Runs a payment, a refund and a dispute on a worker that fails somewhere, and finishes on another. */
async function failsSomewhere(store: StripeStore, moment: Moment, failure: AtStep): Promise<void> {
  const bought = purchase("a");
  const events = [bought.paid, refunded("refund", "a"), disputed("dispute", "a")];
  const [first, next] = [await store.worker(failure), await store.worker()];
  await openOrder(store, next, bought);
  const unacknowledged: HandledEvent[] = [];
  let held = false;
  for (const event of events) {
    try {
      await receive(first, event);
      held ||= event.lane === "restricting";
    } catch (error) {
      moment.excuse(error);
      unacknowledged.push(event);
    }
    if (held) await isOff(next, bought, "after its refund was acknowledged");
  }
  await drain(first).catch(moment.excuse);
  if (held) await isOff(next, bought, "after its refund was acknowledged and the worker failed");

  // Stripe sends again only what it saw no 2xx for.
  for (const event of unacknowledged) await receive(next, event);
  await isOff(next, bought, "after its refund was delivered again");
  await store.elapse(LEASE_MS + MINUTE);
  await workOff(store, next);
  await isSettled(store, next, bought, events, "after the next worker");
}

const CRASHING: ConformanceCase[] = [
  atEveryStep("nothing is lost and nothing happens twice, wherever the process dies", (store, moment) =>
    failsSomewhere(store, moment, moment.death),
  ),
  atEveryStep("nothing is lost and nothing happens twice, whichever single statement fails", (store, moment) =>
    failsSomewhere(store, moment, moment.fault),
  ),
];

/** Run every case, each on an empty store. */
export const STRIPE_PORT_CONFORMANCE: readonly ConformanceCase[] = [
  ...STORING,
  ...CLAIMING,
  ...RESTRICTING,
  ...ARRIVING,
  ...PAYING,
  ...BOOKING,
  ...CRASHING,
];
