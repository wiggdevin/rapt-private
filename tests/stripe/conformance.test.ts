import { describe, expect, it } from "vitest";
import {
  STRIPE_PORT_CONFORMANCE,
  type AtStep,
  type StripePorts,
  type StripeStore,
} from "./conformance-kit.js";
import {
  InMemoryOrderCommands,
  InMemoryRestrictions,
  InMemoryWebhookInbox,
  ManualClock,
  contradicts,
  refundFits,
  refundSupersedes,
  refundsExceed,
  restrictionOf,
  samePayment,
  type AccountingCommand,
  type ClaimedEvent,
  type CommandResult,
  type CreateCheckoutSessionParams,
  type InboxEvent,
  type InboxLane,
  type InboxRow,
  type Money,
  type OrderCommand,
  type PaymentRecord,
  type PaymentReference,
  type Restriction,
  type StripeCheckoutSession,
} from "../../src/stripe/index.js";
import { START } from "./support.js";

/**
 * The ports of one worker: the methods in `broken`, and otherwise those of the port that all workers
 * share. They run on the port itself, so whatever they change is there for every worker. Each does its
 * thing in one go, so a worker can only die just before or just after.
 */
function stepped<T extends object>(port: T, broken: object, atStep: AtStep, beforeCall: () => void): T {
  return new Proxy(port, {
    get(_, name) {
      const value: unknown = Reflect.get(name in broken ? broken : port, name);
      if (typeof value !== "function") return value;
      return async (...args: unknown[]) => {
        await atStep();
        beforeCall();
        const result: unknown = await value.apply(port, args);
        await atStep();
        return result;
      };
    },
  });
}

class Parts {
  readonly clock = new ManualClock(START);
  readonly restrictions = new InMemoryRestrictions();
  readonly inbox = new InMemoryWebhookInbox(this.clock, this.restrictions);
  readonly orders = new InMemoryOrderCommands(this.restrictions);
  /** The row itself and not a copy, for the broken versions below. */
  row(eventId: string): InboxRow {
    const row = (this.inbox as unknown as { rows: Map<string, InboxRow> }).rows.get(eventId);
    if (!row) throw new Error("no such row");
    return row;
  }
}
/** What the working commands port keeps, for the broken versions below. */
interface Insides {
  orders: Map<
    string,
    {
      order: { total: Money };
      status: string;
      payment: PaymentRecord | null;
      checkoutRequest: CreateCheckoutSessionParams | null;
      checkoutSession: Pick<StripeCheckoutSession, "id"> | null;
    }
  >;
  aside: AccountingCommand[];
  finished: Map<string, object>;
  paymentOf(reference: PaymentReference): PaymentRecord | null;
  sessionConflict(state: object, sessionId: string): string | null;
}
const insidesOf = ({ orders }: Parts) => orders as unknown as Insides;
/** The restrictions of an event as the working ports keep them. */
const heldBy = ({ restrictions }: Pick<Parts, "restrictions">, eventId: string) => {
  const { pending, permanent } = restrictions as unknown as Record<"pending" | "permanent", Map<string, Restriction>>;
  return { pending: pending.get(eventId), permanent: permanent.get(eventId) };
};
/** Moves an event on if its lease is held, whatever became of its restriction. */
const moveOn = (parts: Parts, { event, attempt }: ClaimedEvent): boolean => {
  const [row, now] = [parts.row(event.eventId), parts.clock.now().getTime()];
  if (row.status !== "leased" || row.attempt !== attempt || row.dueAtMs <= now) return false;
  parts.restrictions.dropPending(event.eventId);
  Object.assign(row, { lane: "accounting", status: "waiting", dueAtMs: now });
  return true;
};
/** The same port with some of its checks replaced, as if they had been made at another time. */
const checking = ({ orders }: Parts, checks: Partial<Insides>) =>
  new Proxy(orders, { get: (_, name): unknown => Reflect.get(name in checks ? checks : orders, name) });

type CommandOf<K extends OrderCommand["kind"]> = Extract<OrderCommand, { kind: K }>;
/** Breaks some kinds of command and leaves the others alone. */
const breaking = <K extends OrderCommand["kind"]>(
  { orders }: Parts,
  kinds: readonly K[],
  apply: (command: CommandOf<K>) => Promise<CommandResult>,
) => ({
  orders: {
    apply: (command: OrderCommand) =>
      (kinds as readonly string[]).includes(command.kind) ? apply(command as CommandOf<K>) : orders.apply(command),
  },
});
/** Knows if a payment is under way. */
function noticing(parts: Parts, atStep: AtStep) {
  const locks = parts as Parts & { paying?: boolean };
  const { apply } = breaking(parts, ["mark_paid"], async (command) => {
    locks.paying = true;
    await atStep();
    locks.paying = false;
    return parts.orders.apply(command);
  }).orders;
  return { isPaying: () => locks.paying === true, apply };
}
const BOOKED = ["record_refund_total", "record_refund", "record_dispute"] as const;

/** The price of every order in the kit. */
const FULL: Money = { amountMinor: 1899, currency: "USD" };

/** Replaces methods of the working ports. It runs once for every worker. */
/** Where a repeat is under way, for a mistake that only shows then. */
const repeating = new WeakMap<Parts, InboxEvent>();
type Breakage = (parts: Parts, atStep: AtStep) => { inbox?: object; orders?: object };

function inMemoryStore(breakage?: Breakage, callMs = 0): () => Promise<StripeStore> {
  return async () => {
    const parts = new Parts();
    const { clock, restrictions, inbox, orders } = parts;
    return {
      async worker(atStep = async () => undefined): Promise<StripePorts> {
        const beforeCall = () => clock.advance(callMs);
        const broken = breakage?.(parts, atStep) ?? {};
        return {
          inbox: stepped(inbox, broken.inbox ?? {}, atStep, beforeCall),
          orders: stepped(orders, broken.orders ?? {}, atStep, beforeCall),
        };
      },
      addOrder: async ({ orderId, total }) => {
        orders.addOrder({
          orderId,
          total,
          createdAt: START,
          lines: [{ description: "Card", unitAmount: total, quantity: 1 }],
        });
      },
      closeOrder: async (orderId) => orders.closeOrder(orderId),
      elapse: async (ms) => clock.advance(ms),
      inboxRow: async (eventId) => inbox.get(eventId) ?? null,
      holds: async (payment, stage) => restrictions.holdsOn(payment, stage),
      losePending: async (eventId) => restrictions.dropPending(eventId),
      close: async () => undefined,
    };
  };
}

describe("the in-memory ports", () => {
  it.each(STRIPE_PORT_CONFORMANCE)("$name", ({ run }) => run(inMemoryStore()), 30_000);

  it.each([
    ["by the working port", undefined],
    ["by one with a check of its own", checking],
  ])("are one store for all workers, also for what is changed %s", async (_, version) => {
    let unmatched = (): unknown[] => [];
    const store = await inMemoryStore((parts) => {
      unmatched = () => parts.orders.unmatched();
      return version ? { orders: { apply: (command: OrderCommand) => version(parts, {}).apply(command) } } : {};
    })();
    const [one, other] = [await store.worker(), await store.worker()];
    await store.addOrder({ orderId: "ord_a", total: FULL });
    const page = { id: "cs_a", url: "https://checkout.stripe.com/c/pay/cs_a", total: FULL, expiresAt: 1, livemode: false };
    await one.orders.saveCheckoutSession("ord_a", page);
    const payment = { occurredAt: 1, paymentIntentId: "pi_a", chargeId: "ch_a", amount: FULL };
    const refund = { ...payment, kind: "record_refund", commandId: "record_refund/evt_1", eventId: "evt_1" } as const;
    await one.orders.apply({ ...refund, refundId: "re_a", status: "succeeded" });
    expect(unmatched()).toHaveLength(1);
    const paid = { ...payment, kind: "mark_paid", commandId: "mark_paid/ord_a/pi_a", eventId: "evt_2" } as const;
    await other.orders.apply({ ...paid, orderId: "ord_a", checkoutSessionId: "cs_a" });
    expect(unmatched()).toEqual([]);
  });
});

/** Not mistakes: the contract allows all of these, so every case has to pass them. */
const VARIANTS: [variant: string, Breakage][] = [
  [
    "answers not yet to a payment while a withdrawal is under way",
    (parts, atStep) => {
      const locks = parts as Parts & { withdrawing?: boolean };
      return {
        orders: {
          async apply(command: OrderCommand) {
            if (command.kind === "mark_paid" && locks.withdrawing) throw new Error("not yet");
            if (command.kind !== "withdraw_playback") return parts.orders.apply(command);
            locks.withdrawing = true;
            try {
              await atStep();
              return await parts.orders.apply(command);
            } finally {
              locks.withdrawing = false;
            }
          },
        },
      };
    },
  ],
  [
    "answers not yet to a delivery while the same event is being stored",
    (parts, atStep) => {
      const locks = parts as Parts & { storing?: Set<string> };
      const storing = (locks.storing ??= new Set());
      return {
        inbox: {
          async insertIfNew(event: InboxEvent, pending: Restriction | null) {
            if (storing.has(event.eventId)) throw new Error("not yet");
            storing.add(event.eventId);
            try {
              await atStep();
              return await parts.inbox.insertIfNew(event, pending);
            } finally {
              storing.delete(event.eventId);
            }
          },
        },
      };
    },
  ],
  [
    "adds a field of its own to every answer",
    ({ orders }) => ({
      orders: {
        apply: async (command: OrderCommand) => ({ ...(await orders.apply(command)), commandId: command.commandId }),
        async saveCheckoutRequest(request: CreateCheckoutSessionParams) {
          const answer = await orders.saveCheckoutRequest(request);
          return { ...answer, request: { ...answer.request, savedAt: new Date(0) } };
        },
      },
    }),
  ],
  [
    "takes a second for every delivery, claim and command",
    ({ inbox, orders, clock }) => ({
      inbox: {
        async insertIfNew(event: InboxEvent, pending: Restriction | null) {
          clock.advance(1_000);
          return inbox.insertIfNew(event, pending);
        },
        async claim(request: Parameters<typeof inbox.claim>[0]) {
          clock.advance(1_000);
          return inbox.claim(request);
        },
      },
      orders: {
        async apply(command: OrderCommand) {
          clock.advance(1_000);
          return orders.apply(command);
        },
      },
    }),
  ],
  [
    "answers not yet when two commands for one payment meet",
    (parts, atStep) => {
      const locks = parts as Parts & { busy?: boolean };
      return {
        orders: {
          async apply(command: OrderCommand) {
            // A withdrawal waits for nobody.
            if (command.kind === "withdraw_playback") return parts.orders.apply(command);
            if (locks.busy) throw new Error("not yet");
            locks.busy = true;
            try {
              await atStep();
              return await parts.orders.apply(command);
            } finally {
              locks.busy = false;
            }
          },
        },
      };
    },
  ],
  [
    "locks an event while it repairs its restriction, and hands out no locked one",
    (parts, atStep) => {
      const locks = parts as Parts & { repair?: Promise<unknown> };
      const { inbox } = parts;
      return {
        inbox: {
          ensurePending(eventId: string, delivered: Restriction | null) {
            const repair = atStep().then(() => inbox.ensurePending(eventId, delivered));
            const done = repair.catch(() => undefined).then(() => (locks.repair = undefined));
            locks.repair = done;
            return repair;
          },
          claim: async (request: Parameters<typeof inbox.claim>[0]) => (locks.repair ? [] : inbox.claim(request)),
          async moveToAccounting(claimed: ClaimedEvent) {
            await locks.repair;
            return inbox.moveToAccounting(claimed);
          },
        },
      };
    },
  ],
  [
    "always returns a review, if only an undefined one",
    ({ orders }) => ({
      orders: {
        async apply(command: OrderCommand) {
          const result = await orders.apply(command);
          return result.outcome === "rejected" ? result : { outcome: result.outcome, review: result.review };
        },
      },
    }),
  ],
  [
    "locks an event for a repair or a handover, and answers not yet to the other",
    (parts, atStep) => {
      const locks = parts as Parts & { events?: Set<string> };
      const locked = (locks.events ??= new Set());
      const alone = async <T>(eventId: string, work: () => Promise<T>): Promise<T> => {
        if (locked.has(eventId)) throw new Error("not yet");
        locked.add(eventId);
        try {
          await atStep();
          return await work();
        } finally {
          locked.delete(eventId);
        }
      };
      const { inbox } = parts;
      return {
        inbox: {
          ensurePending: (eventId: string, delivered: Restriction | null) =>
            alone(eventId, () => inbox.ensurePending(eventId, delivered)),
          moveToAccounting: (claimed: ClaimedEvent) => alone(claimed.event.eventId, () => inbox.moveToAccounting(claimed)),
        },
      };
    },
  ],
  [
    "answers not yet to a payment if a restriction came in the middle of it",
    (parts, atStep) =>
      breaking(parts, ["mark_paid"], async (command) => {
        const holds = () => JSON.stringify(parts.restrictions.holdsOn(command));
        const before = holds();
        await atStep();
        if (holds() !== before) throw new Error("not yet");
        return parts.orders.apply(command);
      }),
  ],
  [
    "stores an event, and then answers not yet because another delivery of it came in between",
    (parts) => {
      const counts = parts as Parts & { deliveries?: Map<string, number> };
      const deliveries = (counts.deliveries ??= new Map());
      let stored: string | null = null;
      return {
        inbox: {
          async insertIfNew(event: InboxEvent, pending: Restriction | null) {
            const { eventId } = event;
            deliveries.set(eventId, (deliveries.get(eventId) ?? 0) + 1);
            const answer = await parts.inbox.insertIfNew(event, pending);
            stored = answer === "inserted" ? eventId : null;
            return answer;
          },
          async ensurePending(eventId: string, delivered: Restriction | null) {
            const isLate = stored === eventId && deliveries.get(eventId) !== 1;
            stored = null;
            if (isLate) throw new Error("not yet");
            await parts.inbox.ensurePending(eventId, delivered);
          },
        },
      };
    },
  ],
  [
    "hands out one event for each claim, and sometimes answers not yet while another claim is under way",
    (parts, atStep) => {
      const locks = parts as Parts & { claiming?: boolean };
      const told = new Set<InboxLane>();
      return {
        inbox: {
          async claim(request: Parameters<typeof parts.inbox.claim>[0]) {
            // Never twice in a row, or a drain would get nowhere.
            if (!told.delete(request.lane) && locks.claiming) {
              told.add(request.lane);
              throw new Error("not yet");
            }
            locks.claiming = true;
            try {
              await atStep();
              return await parts.inbox.claim({ ...request, limit: 1 });
            } finally {
              locks.claiming = false;
            }
          },
        },
      };
    },
  ],
  [
    "lets a may-play read wait for a payment or a handover that is under way, and a handover for a read",
    (parts, atStep) => {
      type Lock = "payment" | "handover" | "read";
      const locks = parts as Parts & Partial<Record<Lock, Promise<unknown>>>;
      const holding = <T>(lock: Lock, work: () => Promise<T>): Promise<T> => {
        const working = atStep().then(work);
        locks[lock] = working.catch(() => undefined);
        return working;
      };
      const { inbox, orders } = parts;
      return {
        inbox: {
          async moveToAccounting(claimed: ClaimedEvent) {
            await locks.read;
            return holding("handover", () => inbox.moveToAccounting(claimed));
          },
        },
        orders: {
          apply: (command: OrderCommand) =>
            command.kind === "mark_paid" ? holding("payment", () => orders.apply(command)) : orders.apply(command),
          async mayPlayOrPrint(orderId: string) {
            await Promise.all([locks.payment, locks.handover]);
            return holding("read", () => orders.mayPlayOrPrint(orderId));
          },
        },
      };
    },
  ],
  [
    "answers not yet to a payment that a handover waits for, and to a may-play read during the handover",
    (parts, atStep) => {
      const { inbox, orders } = parts;
      const locks = parts as Parts & { payment?: Promise<unknown>; moving?: boolean };
      return {
        inbox: {
          async moveToAccounting(claimed: ClaimedEvent) {
            locks.moving = true;
            try {
              await locks.payment;
              await new Promise(setImmediate);
              return await inbox.moveToAccounting(claimed);
            } finally {
              locks.moving = false;
            }
          },
        },
        orders: {
          apply(command: OrderCommand) {
            if (command.kind !== "mark_paid") return orders.apply(command);
            const paying = atStep().then(() => {
              if (locks.moving) throw new Error("not yet");
              return orders.apply(command);
            });
            locks.payment = paying.catch(() => undefined);
            return paying;
          },
          async mayPlayOrPrint(orderId: string) {
            if (locks.moving) throw new Error("not yet");
            return orders.mayPlayOrPrint(orderId);
          },
        },
      };
    },
  ],
  [
    "answers not yet to a may-play read while a payment is under way, and to a handover while either is",
    (parts, atStep) => {
      const locks = parts as Parts & { held?: Set<string> };
      const held = (locks.held ??= new Set());
      const holding = async <T>(lock: "payment" | "read", work: () => Promise<T>): Promise<T> => {
        held.add(lock);
        try {
          await atStep();
          return await work();
        } finally {
          held.delete(lock);
        }
      };
      const { inbox, orders } = parts;
      return {
        inbox: {
          async moveToAccounting(claimed: ClaimedEvent) {
            if (held.size > 0) throw new Error("not yet");
            return inbox.moveToAccounting(claimed);
          },
        },
        orders: {
          apply: (command: OrderCommand) =>
            command.kind === "mark_paid" ? holding("payment", () => orders.apply(command)) : orders.apply(command),
          async mayPlayOrPrint(orderId: string) {
            if (held.has("payment")) throw new Error("not yet");
            return holding("read", () => orders.mayPlayOrPrint(orderId));
          },
        },
      };
    },
  ],
  ...(["handover", "withdrawal"] as const).map((step): [string, Breakage] => [
    `answers not yet to a ${step} that a delivery waits for, and to a may-play read that a handover waits for`,
    (parts, atStep) => {
      const locks = parts as Parts & { withdrawal?: Promise<unknown>; read?: Promise<unknown>; waiting?: Set<string> };
      const waiting = (locks.waiting ??= new Set());
      const behind = async <T>(who: "delivery" | "handover", first: Promise<unknown> | undefined, work: () => Promise<T>) => {
        waiting.add(who);
        try {
          await first;
          // The first one goes on before this one does.
          await new Promise(setImmediate);
          await atStep();
          return await work();
        } finally {
          waiting.delete(who);
        }
      };
      const { inbox, orders } = parts;
      return {
        inbox: {
          insertIfNew: (event: InboxEvent, pending: Restriction | null) =>
            behind("delivery", locks.withdrawal, () => inbox.insertIfNew(event, pending)),
          async moveToAccounting(claimed: ClaimedEvent) {
            if (step === "handover" && waiting.has("delivery")) throw new Error("not yet");
            return behind("handover", locks.read, () => inbox.moveToAccounting(claimed));
          },
        },
        orders: {
          async apply(command: OrderCommand) {
            if (command.kind !== "withdraw_playback") return orders.apply(command);
            const working = atStep().then(() => {
              if (step === "withdrawal" && waiting.has("delivery")) throw new Error("not yet");
              return orders.apply(command);
            });
            locks.withdrawal = working.catch(() => undefined);
            return working;
          },
          async mayPlayOrPrint(orderId: string) {
            const reading = atStep();
            locks.read = reading.catch(() => undefined);
            await reading;
            if (waiting.has("handover")) throw new Error("not yet");
            return orders.mayPlayOrPrint(orderId);
          },
        },
      };
    },
  ]),
  [
    "refuses a command whose id does not fit what it says",
    ({ orders }) => ({
      orders: {
        async apply(command: OrderCommand) {
          const about = command.kind === "mark_paid" ? `${command.orderId}/${command.paymentIntentId}` : command.eventId;
          if (command.commandId !== `${command.kind}/${about}`) throw new Error("no such command");
          return orders.apply(command);
        },
      },
    }),
  ],
  [
    "looks for the saved session of the order before anything else",
    (parts) =>
      breaking(parts, ["mark_paid", "mark_payment_failed"], async (command) => {
        const order = insidesOf(parts).orders.get(command.orderId);
        const isLost = order?.status !== "closed" && order?.checkoutSession === null;
        return isLost ? { outcome: "rejected", reason: "unknown_session" } : parts.orders.apply(command);
      }),
  ],
  [
    "takes no payment for an order whose payment failed",
    (parts) =>
      breaking(parts, ["mark_paid"], async (command) =>
        insidesOf(parts).orders.get(command.orderId)?.status === "payment_failed"
          ? { outcome: "rejected", reason: "order_closed" }
          : parts.orders.apply(command),
      ),
  ],
];

describe.each(VARIANTS)("an adapter that %s passes", (_, variant) => {
  it.each(STRIPE_PORT_CONFORMANCE)("$name", ({ run }) => run(inMemoryStore(variant)), 30_000);
});

describe.each([5, 9])("an adapter taking %i seconds per port call", (seconds) => {
  it.each(STRIPE_PORT_CONFORMANCE)("$name", ({ run }) => run(inMemoryStore(undefined, seconds * 1_000)), 30_000);
});

const CROSSED = "the books of two payments leave out";
const ENDINGS = "a dispute that was won and a refund that failed";
const LATEST = "the latest status of a refund counts";
const CHECKOUT = "two checkouts of one order at the same moment";

/** Plausible mistakes in an adapter, and the case that has to catch each one. */
const MISTAKES: [mistake: string, caughtBy: string, Breakage][] = [
  ...(["mark_paid", "mark_payment_failed"] as const).flatMap((kind) =>
    ([
      ["session_bound_to_another_order", "owner", "status"],
      ["session_bound_to_another_order", "target", "status"],
      ["session_bound_to_another_order", "owner", "request"],
      ["session_bound_to_another_order", "target", "request"],
      ["order_bound_to_another_session", "target", "status"],
    ] as const).map(([reason, who, field]): [string, string, Breakage] => [
      `changes the ${who}'s ${field} after rejecting ${kind} with ${reason}`,
      "a session cannot pay or fail an order",
      (parts) => breaking(parts, [kind], async (command) => {
        const result = await parts.orders.apply(command);
        if (result.outcome === "rejected" && result.reason === reason) {
          const states = insidesOf(parts).orders;
          const state = who === "owner"
            ? [...states.values()].find((order) => order.checkoutSession?.id === command.checkoutSessionId)
            : states.get(command.orderId);
          if (field === "status" && state?.status === "pending_payment") state.status = "payment_failed";
          if (field === "request" && state?.checkoutRequest) state.checkoutRequest.expiresAt++;
        }
        return result;
      }),
    ]),
  ),
  ...(["mark_paid", "mark_payment_failed"] as const).map((kind): [string, string, Breakage] => [
    `drops the saved request after refusing ${kind} for an unsaved session`,
    "a session that was never saved",
    (parts) => breaking(parts, [kind], async (command) => {
      const result = await parts.orders.apply(command);
      const state = insidesOf(parts).orders.get(command.orderId);
      if (state && result.outcome === "rejected" && result.reason === "unknown_session") state.checkoutRequest = null;
      return result;
    }),
  ]),
  ...(["paid", "payment_failed", "closed"] as const).map((status): [string, string, Breakage] => [
    `leaves an order payable when its status is ${status}`,
    status === "closed" ? "an order that was canceled or is being deleted" : "a failed payment pays nothing",
    ({ orders }) => ({
      orders: {
        async getCheckoutOrder(orderId: string) {
          const order = await orders.getCheckoutOrder(orderId);
          if (order && orders.orderStatus(orderId) === status) order.payable = true;
          return order;
        },
      },
    }),
  ]),
  ...(["request in reply", "stored request", "session in reply", "stored session"] as const).map((fault): [string, string, Breakage] => [
    `loses only the ${fault} on a late checkout retry`,
    CHECKOUT,
    (parts) => ({
      orders: {
        async saveCheckoutRequest(request: CreateCheckoutSessionParams) {
          const answer = await parts.orders.saveCheckoutRequest(request);
          const state = insidesOf(parts).orders.get(request.orderId);
          if (state && answer.session && request.cancelUrl !== answer.request.cancelUrl) {
            if (fault === "request in reply") answer.request = request;
            if (fault === "stored request") state.checkoutRequest = request;
            if (fault === "session in reply") answer.session = null;
            if (fault === "stored session") state.checkoutSession = null;
          }
          return answer;
        },
      },
    }),
  ]),
  ...(["failed", "succeeded"] as const).map((status): [string, string, Breakage] => [
    `keeps the pending refund time when its status changes to ${status}`,
    LATEST,
    (parts) => breaking(parts, ["record_refund"], async (command) => {
      const refunds = insidesOf(parts).paymentOf(command)?.refunds;
      const before = refunds?.[command.refundId];
      const result = await parts.orders.apply(command);
      const after = refunds?.[command.refundId];
      if (before?.status === "pending" && after?.status === status) after.occurredAt = before.occurredAt;
      return result;
    }),
  ]),
  ...(["status", "note", "hold"] as const).map((field): [string, string, Breakage] => [
    `loses the review ${field} when a finished event is delivered again`,
    "a finished event is never handed out again",
    (parts) => ({
      inbox: {
        async insertIfNew(event: InboxEvent, pending: Restriction | null) {
          const result = await parts.inbox.insertIfNew(event, pending);
          const row = parts.row(event.eventId);
          if (result === "duplicate" && row.status === "needs_review") {
            if (field === "status") row.status = "processed";
            else row[field] = null;
          }
          return result;
        },
      },
    }),
  ]),
  [
    "stores the event first and its restriction in a second transaction",
    "a worker that dies while it stores leaves both",
    ({ inbox, restrictions }, atStep) => ({
      inbox: {
        async insertIfNew(event: InboxEvent, pending: Restriction | null) {
          const stored = await inbox.insertIfNew(event, null);
          await atStep();
          if (stored === "inserted" && pending) restrictions.addPending(pending);
          return stored;
        },
      },
    }),
  ],
  [
    "stores the restriction first and the event in a second transaction",
    "nobody ever sees an event without its restriction",
    ({ inbox, restrictions }, atStep) => ({
      inbox: {
        async insertIfNew(event: InboxEvent, pending: Restriction | null) {
          if (pending) restrictions.addPending(pending);
          await atStep();
          return inbox.insertIfNew(event, null);
        },
      },
    }),
  ],
  [
    "checks for the event and stores it in two steps",
    "a repeat that arrives while the first delivery is being stored",
    ({ inbox }, atStep) => ({
      inbox: {
        async insertIfNew(event: InboxEvent, pending: Restriction | null) {
          if (inbox.get(event.eventId)) return "duplicate";
          await atStep();
          await inbox.insertIfNew(event, pending);
          return "inserted";
        },
      },
    }),
  ],
  [
    "calls every one of many deliveries at once new",
    "an event delivered many times at once",
    ({ inbox }) => ({
      inbox: {
        async insertIfNew(event: InboxEvent, pending: Restriction | null) {
          await inbox.insertIfNew(event, pending);
          return "inserted";
        },
      },
    }),
  ],
  [
    "sets the pending restriction again on a repeat",
    "a repeated delivery changes nothing",
    ({ inbox, restrictions }) => ({
      inbox: {
        async insertIfNew(event: InboxEvent, pending: Restriction | null) {
          if (pending) restrictions.addPending(pending);
          return inbox.insertIfNew(event, pending);
        },
      },
    }),
  ],
  [
    "sets the pending restriction again although the permanent one is in",
    "a repeated delivery changes nothing",
    ({ restrictions }) => ({
      inbox: {
        ensurePending: async (_: string, delivered: Restriction | null) => {
          if (delivered) restrictions.addPending(delivered);
        },
      },
    }),
  ],
  [
    "takes a repeat for proof that the restriction is there",
    "a restriction that was lost comes back",
    () => ({ inbox: { ensurePending: async () => undefined } }),
  ],
  [
    "stores the event first and its restriction after, and calls a repeat a duplicate",
    "a delivery that fails at any one statement is made good",
    ({ inbox, restrictions }, atStep) => ({
      inbox: {
        async insertIfNew(event: InboxEvent, pending: Restriction | null) {
          const stored = await inbox.insertIfNew(event, null);
          await atStep();
          if (stored === "inserted" && pending) restrictions.addPending(pending);
          return stored;
        },
        ensurePending: async () => undefined,
      },
    }),
  ],
  [
    "looks for the permanent restriction and sets the pending one in two steps",
    "a handover in the middle of a repair",
    ({ restrictions }, atStep) => ({
      inbox: {
        async ensurePending(_: string, delivered: Restriction | null) {
          if (!delivered || restrictions.isPermanent(delivered)) return;
          await atStep();
          restrictions.addPending(delivered);
        },
      },
    }),
  ],
  [
    "looks if the event still waits and sets the pending restriction again in two steps",
    "a handover in the middle of a repeat",
    ({ inbox, restrictions }, atStep) => ({
      inbox: {
        async insertIfNew(event: InboxEvent, pending: Restriction | null) {
          const waits = inbox.get(event.eventId)?.lane === "restricting";
          await atStep();
          if (waits && pending) restrictions.addPending(pending);
          return inbox.insertIfNew(event, pending);
        },
      },
    }),
  ],
  [
    "hands an event out under the wrong lane while a repeat of it is on its way",
    "a claim in the middle of a repeat",
    (parts, atStep) => ({
      inbox: {
        async insertIfNew(event: InboxEvent, pending: Restriction | null) {
          const answer = await parts.inbox.insertIfNew(event, pending);
          if (answer === "duplicate") repeating.set(parts, event);
          await atStep();
          repeating.delete(parts);
          return answer;
        },
        async claim(request: Parameters<typeof parts.inbox.claim>[0]) {
          const event = repeating.get(parts);
          // Without a lease, so a worker that only asks again would never notice.
          return event ? [{ event, lane: "accounting", attempt: 1 }] : parts.inbox.claim(request);
        },
      },
    }),
  ],
  [
    "goes by the lane to see if a restriction is missing, and moves the event last",
    "a repeat in the middle of the handover",
    (parts, atStep) => ({
      inbox: {
        async ensurePending(eventId: string, delivered: Restriction | null) {
          if (delivered && parts.row(eventId).lane === "restricting") parts.restrictions.addPending(delivered);
        },
        async moveToAccounting(claimed: ClaimedEvent) {
          parts.restrictions.dropPending(claimed.event.eventId);
          await atStep();
          Object.assign(parts.row(claimed.event.eventId), { lane: "accounting", status: "waiting" });
          return true;
        },
      },
    }),
  ],
  [
    "moves an event on whatever became of its withdrawal",
    "an event does not move on without a permanent restriction",
    (parts) => ({
      inbox: {
        async moveToAccounting(claimed: ClaimedEvent) {
          parts.restrictions.dropPending(claimed.event.eventId);
          Object.assign(parts.row(claimed.event.eventId), { lane: "accounting", status: "waiting" });
          return true;
        },
      },
    }),
  ],
  [
    "makes a finished event due again on a repeat",
    "a repeated delivery changes nothing",
    (parts) => ({
      inbox: {
        async insertIfNew(event: InboxEvent, pending: Restriction | null) {
          const stored = await parts.inbox.insertIfNew(event, pending);
          if (stored === "duplicate") parts.row(event.eventId).status = "waiting";
          return stored;
        },
      },
    }),
  ],
  [
    "loses the difference between null and no payment intent",
    "every field of an event comes back unchanged",
    ({ inbox }) => ({
      inbox: {
        insertIfNew: (event: InboxEvent, pending: Restriction | null) =>
          inbox.insertIfNew(
            JSON.parse(JSON.stringify(event, (_, value: unknown) => value ?? undefined)) as InboxEvent,
            pending,
          ),
      },
    }),
  ],
  [
    "returns large amounts as text",
    "every field of an event comes back unchanged",
    ({ inbox }) => ({
      inbox: {
        claim: async (request: Parameters<typeof inbox.claim>[0]) =>
          JSON.parse(
            JSON.stringify(await inbox.claim(request), (key, value: unknown) =>
              key === "amountMinor" ? String(value) : value,
            ),
          ) as ClaimedEvent[],
      },
    }),
  ],
  [
    "cuts long ids off",
    "every field of an event comes back unchanged",
    ({ inbox }) => ({
      inbox: {
        insertIfNew: (event: InboxEvent, pending: Restriction | null) =>
          inbox.insertIfNew({ ...event, eventId: event.eventId.slice(0, 64) }, pending),
        ensurePending: (eventId: string, delivered: Restriction | null) =>
          inbox.ensurePending(eventId.slice(0, 64), delivered),
      },
    }),
  ],
  [
    "hands out types we do not act on",
    "an event of a type we do not act on",
    (parts) => ({
      inbox: {
        async insertIfNew(event: InboxEvent, pending: Restriction | null) {
          const stored = await parts.inbox.insertIfNew(event, pending);
          Object.assign(parts.row(event.eventId), { lane: "standard", status: "waiting" });
          return stored;
        },
      },
    }),
  ],
  [
    "claims from any lane",
    "an event waits in one lane at a time",
    ({ inbox }) => ({
      inbox: {
        async claim(request: Parameters<typeof inbox.claim>[0]) {
          for (const lane of ["restricting", "standard", "accounting"] as const) {
            const claimed = await inbox.claim({ ...request, lane });
            if (claimed.length > 0) return claimed;
          }
          return [];
        },
      },
    }),
  ],
  [
    "starts counting claims again in the next lane",
    "a worker that lost its lease changes nothing",
    (parts) => ({
      inbox: {
        async moveToAccounting(claimed: ClaimedEvent) {
          const moved = await parts.inbox.moveToAccounting(claimed);
          if (moved) parts.row(claimed.event.eventId).attempt = 2;
          return moved;
        },
      },
    }),
  ],
  [
    "goes by the order stored and not by the due time",
    "the event that was due first goes first",
    (parts) => ({
      inbox: {
        async claim(request: Parameters<typeof parts.inbox.claim>[0]) {
          const now = parts.clock.now().getTime();
          for (const { event } of parts.inbox.all()) {
            const row = parts.row(event.eventId);
            if (row.dueAtMs <= now) row.dueAtMs = 0;
          }
          return parts.inbox.claim(request);
        },
      },
    }),
  ],
  [
    "ignores the limit",
    "a claim takes no more than its limit",
    ({ inbox }) => ({
      inbox: { claim: (request: { lane: InboxLane; leaseMs: number }) => inbox.claim({ ...request, limit: 100 }) },
    }),
  ],
  [
    "looks for due events and leases them in two steps",
    "workers that claim at the same moment",
    (parts) => ({
      inbox: {
        async claim(request: Parameters<typeof parts.inbox.claim>[0]) {
          const free = parts.inbox.all().filter(({ status }) => status === "waiting").slice(0, request.limit);
          await Promise.resolve();
          return free.map(({ event }): ClaimedEvent => {
            const row = parts.row(event.eventId);
            Object.assign(row, { status: "leased", attempt: row.attempt + 1 });
            return { event: row.event as ClaimedEvent["event"], lane: request.lane, attempt: row.attempt };
          });
        },
      },
    }),
  ],
  [
    "never takes an event back from a dead worker",
    "a claimed event comes back when its lease runs out",
    ({ inbox }) => ({
      inbox: { claim: (request: Parameters<typeof inbox.claim>[0]) => inbox.claim({ ...request, leaseMs: 1e12 }) },
    }),
  ],
  [
    "ends a lease early",
    "a claimed event comes back when its lease runs out",
    ({ inbox }) => ({
      inbox: { claim: (request: Parameters<typeof inbox.claim>[0]) => inbox.claim({ ...request, leaseMs: 1_000 }) },
    }),
  ],
  [
    "lets a worker finish an event after its lease ran out",
    "a worker that lost its lease changes nothing",
    (parts) => ({
      inbox: {
        async complete(claimed: ClaimedEvent) {
          const row = parts.row(claimed.event.eventId);
          if (row.status !== "leased" || row.attempt !== claimed.attempt) return false;
          row.status = "processed";
          return true;
        },
      },
    }),
  ],
  [
    "hands an event over after the lease ran out",
    "a worker that lost its lease changes nothing",
    (parts) => ({
      inbox: {
        async moveToAccounting(claimed: ClaimedEvent) {
          const row = parts.row(claimed.event.eventId);
          if (row.status === "leased" && row.attempt === claimed.attempt) row.dueAtMs = Number.POSITIVE_INFINITY;
          return parts.inbox.moveToAccounting(claimed);
        },
      },
    }),
  ],
  [
    "says a late worker still held its lease",
    "a worker that lost its lease changes nothing",
    ({ inbox }) => ({
      inbox: {
        async moveToAccounting(claimed: ClaimedEvent) {
          await inbox.moveToAccounting(claimed);
          return true;
        },
      },
    }),
  ],
  [
    "drops the pending restriction even if the lease is gone",
    "a worker that lost its lease changes nothing",
    ({ inbox, restrictions }) => ({
      inbox: {
        moveToAccounting(claimed: ClaimedEvent) {
          restrictions.dropPending(claimed.event.eventId);
          return inbox.moveToAccounting(claimed);
        },
      },
    }),
  ],
  [
    "drops the pending restriction when a withdrawal has to be tried again",
    "an event that failed waits out its delay",
    ({ inbox, restrictions }) => ({
      inbox: {
        release(claimed: ClaimedEvent, retry: Parameters<typeof inbox.release>[1]) {
          restrictions.dropPending(claimed.event.eventId);
          return inbox.release(claimed, retry);
        },
      },
    }),
  ],
  [
    "makes a failed event due again at once",
    "an event that failed waits out its delay",
    ({ inbox }) => ({
      inbox: {
        release: (claimed: ClaimedEvent, retry: Parameters<typeof inbox.release>[1]) =>
          inbox.release(claimed, { ...retry, delayMs: 0 }),
      },
    }),
  ],
  [
    "gives up on an event after eight tries",
    "an event is never given up",
    (parts) => ({
      inbox: {
        async claim(request: Parameters<typeof parts.inbox.claim>[0]) {
          for (const { event, attempt } of parts.inbox.all()) {
            if (attempt >= 8) parts.row(event.eventId).status = "needs_review";
          }
          return parts.inbox.claim(request);
        },
      },
    }),
  ],
  [
    "forgets a pending restriction after a day",
    "an event is never given up",
    ({ orders, restrictions, clock }) => ({
      orders: {
        async mayPlayOrPrint(orderId: string) {
          const payment = orders.payment(orderId);
          const old = clock.now().getTime() - START.getTime() > 24 * 60 * 60_000;
          if (!payment || !old) return orders.mayPlayOrPrint(orderId);
          return restrictions.holdsOn(payment, "permanent").length === 0;
        },
      },
    }),
  ],
  [
    "does not keep why a try failed",
    "an event that failed waits out its delay",
    (parts) => ({
      inbox: {
        async release(claimed: ClaimedEvent, retry: Parameters<typeof parts.inbox.release>[1]) {
          const held = await parts.inbox.release(claimed, retry);
          parts.row(claimed.event.eventId).note = null;
          return held;
        },
      },
    }),
  ],
  [
    "does not keep the kind of hold with a review",
    "a finished event is never handed out again",
    (parts) => ({
      inbox: {
        async complete(claimed: ClaimedEvent, outcome: Parameters<typeof parts.inbox.complete>[1]) {
          const held = await parts.inbox.complete(claimed, outcome);
          parts.row(claimed.event.eventId).hold = null;
          return held;
        },
      },
    }),
  ],
  [
    "writes the status and the reason of a review in two steps",
    "a worker that dies while it finishes or puts back",
    (parts, atStep) => ({
      inbox: {
        async complete(claimed: ClaimedEvent, outcome: Parameters<typeof parts.inbox.complete>[1]) {
          const held = await parts.inbox.complete(claimed, outcome);
          const row = parts.row(claimed.event.eventId);
          const { note, hold } = row;
          Object.assign(row, { note: null, hold: null });
          await atStep();
          Object.assign(row, { note, hold });
          return held;
        },
      },
    }),
  ],
  [
    "raises the attempt and sets the lease in two steps",
    "an event whose worker dies during the claim",
    (parts, atStep) => ({
      inbox: {
        async claim(request: Parameters<typeof parts.inbox.claim>[0]) {
          const claimed = await parts.inbox.claim(request);
          const rows = claimed.map(({ event }) => parts.row(event.eventId));
          const dueAt = rows.map(({ dueAtMs }) => dueAtMs);
          for (const row of rows) row.dueAtMs = Number.POSITIVE_INFINITY;
          await atStep();
          rows.forEach((row, index) => (row.dueAtMs = dueAt[index] ?? 0));
          return claimed;
        },
      },
    }),
  ],
  [
    "looks at the payment intent only",
    "a refund, an inquiry and a dispute each hold a paid card",
    ({ inbox }) => ({
      inbox: {
        insertIfNew: (event: InboxEvent, pending: Restriction | null) =>
          inbox.insertIfNew(event, pending?.paymentIntentId ? pending : null),
        ensurePending: async (eventId: string, delivered: Restriction | null) => {
          if (delivered?.paymentIntentId) await inbox.ensurePending(eventId, delivered);
        },
      },
    }),
  ],
  [
    "needs both ids to match",
    "a card refunded before it was paid never plays",
    ({ orders }) => ({
      orders: {
        apply: async (command: OrderCommand): Promise<CommandResult> =>
          command.kind === "withdraw_playback" && (command.paymentIntentId === null || command.chargeId === null)
            ? { outcome: "applied" }
            : orders.apply(command),
      },
    }),
  ],
  [
    "never drops the pending restriction",
    "a refund, an inquiry and a dispute each hold a paid card",
    ({ inbox, restrictions }) => ({
      inbox: {
        async moveToAccounting(claimed: ClaimedEvent) {
          const moved = await inbox.moveToAccounting(claimed);
          if (claimed.event.facts.kind !== "checkout_session") {
            const { paymentIntentId, chargeId } = claimed.event.facts;
            restrictions.addPending({ eventId: claimed.event.eventId, paymentIntentId, chargeId, hold: "refund" });
          }
          return moved;
        },
      },
    }),
  ],
  [
    "treats a missing id as a match",
    "a restriction leaves other payments alone",
    ({ orders, inbox }) => ({
      orders: {
        mayPlayOrPrint: async (orderId: string) =>
          (await orders.mayPlayOrPrint(orderId)) &&
          !inbox.all().some(({ event }) => event.handled && "chargeId" in event.facts && event.facts.chargeId === null),
      },
    }),
  ],
  [
    "keeps one pending restriction for each payment",
    "two events for one payment hold it separately",
    ({ inbox, restrictions }) => {
      const keyOf = ({ facts }: ClaimedEvent["event"]) => ("chargeId" in facts ? facts.chargeId : null) ?? "";
      return {
        inbox: {
          insertIfNew: (event: InboxEvent) => inbox.insertIfNew(event, null),
          async ensurePending(_: string, delivered: Restriction | null) {
            if (delivered) restrictions.addPending({ ...delivered, eventId: delivered.chargeId ?? "" });
          },
          async moveToAccounting(claimed: ClaimedEvent) {
            restrictions.dropPending(keyOf(claimed.event));
            return inbox.moveToAccounting(claimed);
          },
        },
      };
    },
  ],
  [
    "turns a withdrawal away if no order has the payment",
    "a withdrawal is never turned away",
    ({ orders }) => ({
      orders: {
        apply: async (command: OrderCommand): Promise<CommandResult> =>
          command.kind === "withdraw_playback"
            ? { outcome: "rejected", reason: "unknown_order" }
            : orders.apply(command),
      },
    }),
  ],
  [
    "does not know a withdrawal it has already applied",
    "a withdrawal is never turned away",
    ({ orders }) => ({
      orders: {
        apply: (command: OrderCommand) => orders.apply({ ...command, commandId: `${command.commandId}/${Math.random()}` }),
      },
    }),
  ],
  [
    "reports a withdrawal as done although it failed",
    "a withdrawal that failed says so",
    ({ orders }, atStep) => ({
      orders: {
        async apply(command: OrderCommand): Promise<CommandResult> {
          try {
            await atStep();
            return await orders.apply(command);
          } catch {
            return { outcome: "duplicate" };
          }
        },
      },
    }),
  ],
  ...(["won", "warning_closed", "failed", "canceled"] as const).map(
    (ending): (typeof MISTAKES)[number] => [
      `turns the card back on when a refund or dispute ends as ${ending}`,
      "a dispute that was won and a refund that failed",
      ({ orders, restrictions }) => ({
        orders: {
          async apply(command: OrderCommand) {
            const { permanent } = restrictions as unknown as { permanent: Map<string, Restriction> };
            // Only its own, so another refund or dispute of the payment would hide it.
            if ("status" in command && command.status === ending) permanent.delete(command.eventId);
            return orders.apply(command);
          },
        },
      }),
    ],
  ),
  [
    "remembers the command before its effect is in",
    "a worker that dies anywhere in the handover",
    ({ orders }, atStep) => {
      const known = (orders as unknown as { finished: Map<string, undefined> }).finished;
      return {
        orders: {
          async apply(command: OrderCommand): Promise<CommandResult> {
            if (known.has(command.commandId)) return { outcome: "duplicate" };
            known.set(command.commandId, undefined);
            await atStep();
            known.delete(command.commandId);
            return orders.apply(command);
          },
        },
      };
    },
  ],
  [
    "drops the pending restriction before it moves the event",
    "a worker that dies anywhere in the handover",
    ({ inbox, restrictions }, atStep) => ({
      inbox: {
        async moveToAccounting(claimed: ClaimedEvent) {
          restrictions.dropPending(claimed.event.eventId);
          await atStep();
          return inbox.moveToAccounting(claimed);
        },
      },
    }),
  ],
  [
    "swaps the pending restriction for the permanent one with a gap between",
    "the card is off at every moment of the handover",
    ({ orders, restrictions }, atStep) => ({
      orders: {
        async apply(command: OrderCommand) {
          if (command.kind === "withdraw_playback") restrictions.dropPending(command.eventId);
          await atStep();
          return orders.apply(command);
        },
      },
    }),
  ],
  [
    "reads the permanent restrictions first and the pending ones after",
    "a handover that happens in the middle of a may-play read",
    ({ orders, restrictions }, atStep) => ({
      orders: {
        async mayPlayOrPrint(orderId: string) {
          const payment = orders.payment(orderId);
          if (!payment) return false;
          const permanent = restrictions.holdsOn(payment, "permanent");
          await atStep();
          return permanent.length + restrictions.holdsOn(payment, "pending").length === 0;
        },
      },
    }),
  ],
  [
    "says yes when it cannot read the restrictions",
    "a may-play read that fails is never a yes",
    ({ orders }, atStep) => ({
      orders: {
        async mayPlayOrPrint(orderId: string) {
          try {
            await atStep();
            return await orders.mayPlayOrPrint(orderId);
          } catch {
            return true;
          }
        },
      },
    }),
  ],
  [
    "stores the answer to may-play",
    "may-play is asked afresh every time",
    ({ orders }) => {
      const answers = new Map<string, boolean>();
      return {
        orders: {
          async mayPlayOrPrint(orderId: string) {
            const answer = answers.get(orderId) ?? (await orders.mayPlayOrPrint(orderId));
            if (answer) answers.set(orderId, answer);
            return answer;
          },
        },
      };
    },
  ],
  [
    "clears earlier withdrawals when the payment comes in",
    "every order of delivery ends the same",
    ({ orders, restrictions }) => ({
      orders: {
        async apply(command: OrderCommand) {
          const { permanent } = restrictions as unknown as { permanent: Map<string, Restriction> };
          if (command.kind === "mark_paid") permanent.clear();
          return orders.apply(command);
        },
      },
    }),
  ],
  [
    "makes a withdrawal wait for the payment that holds the order",
    "a withdrawal does not wait for a payment that is held up",
    (parts, atStep) => {
      const locks = parts as Parts & { payment?: Promise<unknown> };
      return {
        orders: {
          async apply(command: OrderCommand) {
            if (command.kind === "withdraw_playback") await locks.payment;
            if (command.kind !== "mark_paid") return parts.orders.apply(command);
            const paying = (async () => {
              await atStep();
              return parts.orders.apply(command);
            })();
            locks.payment = paying.catch(() => undefined);
            return paying;
          },
        },
      };
    },
  ],
  [
    "takes a lease for lost while a payment is under way",
    "a withdrawal does not wait for a payment that is held up",
    (parts, atStep) => {
      const { isPaying, apply } = noticing(parts, atStep);
      const moveToAccounting = async (claimed: ClaimedEvent) => !isPaying() && parts.inbox.moveToAccounting(claimed);
      return { inbox: { moveToAccounting }, orders: { apply } };
    },
  ],
  [
    "reports a withdrawal as turned away while a payment is under way",
    "a withdrawal does not wait for a payment that is held up",
    (parts, atStep) => {
      const { isPaying, apply } = noticing(parts, atStep);
      return {
        orders: {
          async apply(command: OrderCommand) {
            const answer = await apply(command);
            return isPaying() ? { outcome: "rejected", reason: "order_closed" } : answer;
          },
        },
      };
    },
  ],
  [
    "lets a card play while its payment is under way, and answers not yet to the handover",
    "a withdrawal does not wait for a payment that is held up",
    (parts, atStep) => {
      const { isPaying, apply } = noticing(parts, atStep);
      return {
        inbox: {
          async moveToAccounting(claimed: ClaimedEvent) {
            if (isPaying()) throw new Error("not yet");
            return parts.inbox.moveToAccounting(claimed);
          },
        },
        orders: { apply, mayPlayOrPrint: async (orderId: string) => isPaying() || parts.orders.mayPlayOrPrint(orderId) },
      };
    },
  ],
  [
    "lets a card play while its payment is under way, and answers not yet to a read during the handover",
    "a withdrawal does not wait for a payment that is held up",
    (parts, atStep) => {
      const { isPaying, apply } = noticing(parts, atStep);
      const locks = parts as Parts & { moving?: boolean };
      return {
        inbox: {
          async moveToAccounting(claimed: ClaimedEvent) {
            locks.moving = true;
            await new Promise(setImmediate);
            locks.moving = false;
            return parts.inbox.moveToAccounting(claimed);
          },
        },
        orders: {
          apply,
          async mayPlayOrPrint(orderId: string) {
            if (locks.moving) throw new Error("not yet");
            return isPaying() || parts.orders.mayPlayOrPrint(orderId);
          },
        },
      };
    },
  ],
  [
    "looks only for a pending restriction while a payment is under way",
    "a withdrawal does not wait for a payment that is held up",
    (parts, atStep) => {
      const { isPaying, apply } = noticing(parts, atStep);
      const { pending } = parts.restrictions as unknown as { pending: Map<string, Restriction> };
      return {
        inbox: {
          // It takes its time, as a database does. The card plays once it is through.
          async moveToAccounting(claimed: ClaimedEvent) {
            await new Promise((resolve) => setTimeout(resolve, 5));
            return parts.inbox.moveToAccounting(claimed);
          },
        },
        orders: {
          apply,
          mayPlayOrPrint: async (orderId: string) =>
            isPaying() ? pending.size === 0 : parts.orders.mayPlayOrPrint(orderId),
        },
      };
    },
  ],
  ...(
    [
      ["payment", "a payment that gets through while the withdrawal is held up"],
      ["may-play read", "the card is off at every moment of the handover"],
    ] as const
  ).map(([waiter, caughtBy]): [string, string, Breakage] => [
    `gives up a withdrawal that a ${waiter} waits for`,
    caughtBy,
    (parts, atStep) => {
      const { orders } = parts;
      const locks = parts as Parts & { withdrawal?: Promise<unknown>; isAwaited?: boolean };
      const wait = async (): Promise<void> => {
        if (!locks.withdrawal) return;
        locks.isAwaited = true;
        await locks.withdrawal;
        locks.isAwaited = false;
      };
      return {
        orders: {
          async apply(command: OrderCommand) {
            if (command.kind === "mark_paid" && waiter === "payment") await wait();
            if (command.kind !== "withdraw_playback") return orders.apply(command);
            const step = atStep();
            locks.withdrawal = step.catch(() => undefined);
            await step;
            if (locks.isAwaited) throw new Error("deadlock detected");
            return orders.apply(command);
          },
          async mayPlayOrPrint(orderId: string) {
            if (waiter === "may-play read") await wait();
            return orders.mayPlayOrPrint(orderId);
          },
        },
      };
    },
  ]),
  [
    "decides whether a card may play when it is paid",
    "a withdrawal does not wait for a payment that is held up",
    (parts, atStep) => {
      const decided = parts as Parts & { playable?: boolean };
      return {
        orders: {
          async apply(command: OrderCommand) {
            if (command.kind !== "mark_paid") {
              decided.playable = false;
              return parts.orders.apply(command);
            }
            const free = parts.restrictions.holdsOn(command).length === 0;
            await atStep();
            decided.playable = free;
            return parts.orders.apply(command);
          },
          mayPlayOrPrint: async () => decided.playable ?? false,
        },
      };
    },
  ],
  [
    "marks the orders it knows as withdrawn first and stores the withdrawal after",
    "a payment that gets through while the withdrawal is held up",
    (parts, atStep) => {
      const marked = parts as Parts & { withdrawn?: boolean };
      return {
        orders: {
          async apply(command: OrderCommand) {
            if (command.kind === "withdraw_playback") {
              if (parts.orders.orderStatus("ord_a") === "paid") marked.withdrawn = true;
              await atStep();
            }
            if (command.kind === "mark_paid" && parts.restrictions.holdsOn(command, "permanent").length > 0) {
              marked.withdrawn = true;
            }
            return parts.orders.apply(command);
          },
          async mayPlayOrPrint(orderId: string) {
            const payment = parts.orders.payment(orderId);
            return !!payment && !marked.withdrawn && parts.restrictions.holdsOn(payment, "pending").length === 0;
          },
        },
      };
    },
  ],
  [
    "looks at the charge of a refund only if it names no payment intent",
    "a refund or dispute that names two payments",
    ({ orders, restrictions }) => ({
      orders: {
        async mayPlayOrPrint(orderId: string) {
          const payment = orders.payment(orderId);
          if (!payment || orders.orderStatus(orderId) !== "paid") return false;
          const { pending, permanent } = restrictions as unknown as Record<string, Map<string, Restriction>>;
          return ![...(pending?.values() ?? []), ...(permanent?.values() ?? [])].some(({ paymentIntentId, chargeId }) =>
            paymentIntentId === null ? chargeId === payment.chargeId : paymentIntentId === payment.paymentIntentId,
          );
        },
      },
    }),
  ],
  [
    "does not compare the amount with the price",
    "an order takes its own price",
    (parts) =>
      breaking(parts, ["mark_paid"], async (command) => {
        const state = insidesOf(parts).orders.get(command.orderId);
        if (state) state.order = { ...state.order, total: command.amount };
        return parts.orders.apply(command);
      }),
  ],
  [
    "takes every command id it knows for the same payment",
    "a payment that comes back with other facts",
    (parts) =>
      breaking(parts, ["mark_paid"], async (command) =>
        insidesOf(parts).finished.has(command.commandId) ? { outcome: "duplicate" } : parts.orders.apply(command),
      ),
  ],
  [
    "calls a payment a repeat because another one took its command id first",
    "one payment with two charges, at the same moment",
    (parts, atStep) =>
      breaking(parts, ["mark_paid"], async (command) => {
        const known = insidesOf(parts).finished.has(command.commandId);
        await atStep();
        const result = await parts.orders.apply(command);
        return !known && result.outcome === "rejected" ? { outcome: "duplicate" } : result;
      }),
  ],
  [
    "keeps only the charge unique",
    "two orders with one payment intent, at the same moment",
    (parts) => {
      const { paymentOf } = insidesOf(parts);
      const byCharge = (reference: PaymentReference) =>
        paymentOf.call(parts.orders, { ...reference, paymentIntentId: null });
      return breaking(parts, ["mark_paid"], (command) => checking(parts, { paymentOf: byCharge }).apply(command));
    },
  ],
  [
    "looks if a payment is taken and marks the order paid in two steps",
    "two orders with one charge, at the same moment",
    (parts, atStep) =>
      breaking(parts, ["mark_paid"], async (command) => {
        const taken = insidesOf(parts).paymentOf(command);
        await atStep();
        return checking(parts, { paymentOf: () => taken }).apply(command);
      }),
  ],
  [
    "looks if the order is paid and marks it paid in two steps",
    "two payments for one order, at the same moment",
    (parts, atStep) =>
      breaking(parts, ["mark_paid"], async (command) => {
        const state = insidesOf(parts).orders.get(command.orderId);
        const unpaid = state?.payment === null;
        await atStep();
        if (state && unpaid) state.payment = null;
        return parts.orders.apply(command);
      }),
  ],
  [
    "looks for the owner of a session and ties it in two steps",
    "one session for two orders, at the same moment",
    (parts, atStep) => ({
      orders: {
        async saveCheckoutSession(orderId: string, page: StripeCheckoutSession) {
          const state = insidesOf(parts).orders.get(orderId);
          const conflict = state ? insidesOf(parts).sessionConflict(state, page.id) : null;
          await atStep();
          return checking(parts, { sessionConflict: () => conflict }).saveCheckoutSession(orderId, page);
        },
      },
    }),
  ],
  [
    "lets a second session take the place of the first",
    "two sessions for one order, at the same moment",
    (parts) => ({
      orders: {
        async saveCheckoutSession(orderId: string, page: StripeCheckoutSession) {
          const state = insidesOf(parts).orders.get(orderId);
          const conflict = state ? insidesOf(parts).sessionConflict(state, page.id) : null;
          const ignored = conflict === "order_bound_to_another_session" ? null : conflict;
          return checking(parts, { sessionConflict: () => ignored }).saveCheckoutSession(orderId, page);
        },
      },
    }),
  ],
  [
    "keeps the last checkout request and not the first",
    "two checkouts of one order at the same moment",
    (parts) => ({
      orders: {
        async saveCheckoutRequest(request: CreateCheckoutSessionParams) {
          const state = insidesOf(parts).orders.get(request.orderId);
          if (state) state.checkoutRequest = null;
          return parts.orders.saveCheckoutRequest(request);
        },
      },
    }),
  ],
  [
    "looks at the payment only, and not at what became of the order",
    "an order that was canceled or is being deleted",
    ({ orders, restrictions }) => ({
      orders: {
        async mayPlayOrPrint(orderId: string) {
          const payment = orders.payment(orderId);
          return payment !== null && restrictions.holdsOn(payment).length === 0;
        },
      },
    }),
  ],
  [
    "reopens a canceled order when its money arrives",
    "an order that was canceled or is being deleted",
    (parts) =>
      breaking(parts, ["mark_paid"], async (command) => {
        const state = insidesOf(parts).orders.get(command.orderId);
        if (state) state.status = "pending_payment";
        return parts.orders.apply(command);
      }),
  ],
  ...(["canceled", "deleting"] as const).flatMap((why): typeof MISTAKES => [
    [
      `looks if the order went to ${why} and marks it paid in two steps`,
      `an order that goes to ${why} in the middle of its payment`,
      (parts, atStep) =>
        breaking(parts, ["mark_paid"], async (command) => {
          const state = insidesOf(parts).orders.get(command.orderId);
          const status = state?.status;
          await atStep();
          if (state && status) state.status = status;
          return parts.orders.apply(command);
        }),
    ],
    [
      `looks if the order went to ${why} and fails its payment in two steps`,
      `an order that goes to ${why} in the middle of a failed payment`,
      (parts, atStep) =>
        breaking(parts, ["mark_payment_failed"], async (command) => {
          const order = insidesOf(parts).orders.get(command.orderId);
          const before = order?.status;
          await atStep();
          if (order && before && order.status === "closed") order.status = before;
          return parts.orders.apply(command);
        }),
    ],
  ]),
  [
    "forgets on a repeat what a person has to look at",
    "a refund that cannot belong to its payment",
    (parts) =>
      breaking(parts, ["mark_paid"], async (command) => {
        const result = await parts.orders.apply(command);
        return result.outcome === "duplicate" ? { outcome: "duplicate" } : result;
      }),
  ],
  [
    "leaves out every early refund because one does not fit",
    "a refund that cannot belong to its payment",
    (parts) =>
      breaking(parts, ["mark_paid"], async (command) => {
        const insides = insidesOf(parts);
        const misfits = insides.aside.filter((entry) => !refundFits(entry, command.amount));
        if (misfits.length > 0) insides.aside = misfits;
        return parts.orders.apply(command);
      }),
  ],
  // Commands that share the locked id wait for each other. The rest can come in between.
  ...(
    [
      ["payment intent", "charge", "paymentIntentId"],
      ["charge", "payment intent", "chargeId"],
    ] as const
  ).flatMap(([locked, missed, key]): (typeof MISTAKES)[number][] => [
    [
      `looks for early refunds and takes the payment in two steps, with a lock on the ${locked} only`,
      `a refund by its ${missed} alone, in the middle of its payment`,
      (parts, atStep) =>
        breaking(parts, ["mark_paid"], async (command) => {
          const insides = insidesOf(parts);
          const seen = [...insides.aside];
          await atStep();
          const between = insides.aside.filter((entry) => !seen.includes(entry) && entry[key] === null);
          insides.aside = insides.aside.filter((entry) => !between.includes(entry));
          const result = await parts.orders.apply(command);
          insides.aside = [...insides.aside, ...between];
          return result;
        }),
    ],
    [
      `looks for the payment and puts the refund aside in two steps, with a lock on the ${locked} only`,
      `a payment in the middle of a refund by its ${missed} alone`,
      (parts, atStep) =>
        breaking(parts, BOOKED, async (command) => {
          if (command[key] !== null) return parts.orders.apply(command);
          const payment = insidesOf(parts).paymentOf(command);
          await atStep();
          return checking(parts, { paymentOf: () => payment }).apply(command);
        }),
    ],
  ]),
  [
    "adds up the refunds before it stores its own",
    "two refunds at the same moment",
    (parts, atStep) =>
      breaking(parts, ["record_refund"], async (command) => {
        const payment = insidesOf(parts).paymentOf(command);
        const known = Object.values(payment?.refunds ?? {});
        await atStep();
        await parts.orders.apply(command);
        const tooMuch = payment !== null && refundsExceed([...known, command], payment.paid);
        return tooMuch ? { outcome: "applied", review: "refunds_exceed_payment" } : { outcome: "applied" };
      }),
  ],
  [
    "adds up the refunds before it stores its own, and takes its time to read them",
    "two refunds at the same moment",
    (parts, atStep) =>
      breaking(parts, ["record_refund"], async (command) => {
        await new Promise((resolve) => setTimeout(resolve, 70));
        const payment = insidesOf(parts).paymentOf(command);
        const known = Object.values(payment?.refunds ?? {});
        await atStep();
        await parts.orders.apply(command);
        const tooMuch = payment !== null && refundsExceed([...known, command], payment.paid);
        return tooMuch ? { outcome: "applied", review: "refunds_exceed_payment" } : { outcome: "applied" };
      }),
  ],
  [
    "lets a failed payment open a canceled order again",
    "an order that was canceled or is being deleted",
    (parts) =>
      breaking(parts, ["mark_payment_failed"], async (command) => {
        const state = insidesOf(parts).orders.get(command.orderId);
        if (state?.status === "closed") state.status = "payment_failed";
        return parts.orders.apply(command);
      }),
  ],
  [
    "turns a withdrawal away once the order is closed",
    "an order that was canceled or is being deleted",
    (parts) =>
      breaking(parts, ["withdraw_playback"], async (command) => {
        const order = insidesOf(parts).paymentOf(command)?.orderId;
        const closed = order !== undefined && parts.orders.orderStatus(order) === "closed";
        return closed ? { outcome: "rejected", reason: "order_closed" } : parts.orders.apply(command);
      }),
  ],
  [
    "lets a late failure undo a payment",
    "a failed payment pays nothing",
    (parts) =>
      breaking(parts, ["mark_payment_failed"], async (command) => {
        const state = insidesOf(parts).orders.get(command.orderId);
        if (state) state.status = "payment_failed";
        return { outcome: "applied" };
      }),
  ],
  [
    "takes an amount that Stripe cannot charge",
    "an order takes its own price",
    (parts) =>
      breaking(parts, ["mark_paid"], async (command) =>
        command.amount.amountMinor === 49 ? { outcome: "applied" } : parts.orders.apply(command),
      ),
  ],
  [
    "does not say that a page is open already",
    "a session cannot pay or fail an order",
    ({ orders }) => ({
      orders: {
        async saveCheckoutRequest(request: CreateCheckoutSessionParams) {
          return { ...(await orders.saveCheckoutRequest(request)), session: null };
        },
      },
    }),
  ],
  [
    "books a refund in another currency as if it were ours",
    "a refund that cannot belong to its payment",
    (parts) =>
      breaking(parts, ["record_refund"], (command) =>
        parts.orders.apply({ ...command, amount: { ...command.amount, currency: "USD" } }),
      ),
  ],
  [
    "does not say that early refunds come to more than the payment",
    "refunds that came before their payment",
    (parts) =>
      breaking(parts, ["mark_paid"], async (command) => {
        const result = await parts.orders.apply(command);
        const known = result.outcome !== "rejected" && result.review === "refunds_exceed_payment";
        return known ? { outcome: result.outcome } : result;
      }),
  ],
  [
    "looks for the permanent restriction only if the event names a payment intent",
    "an event does not move on without a permanent restriction",
    (parts) => ({
      inbox: {
        async moveToAccounting(claimed: ClaimedEvent) {
          const { eventId, facts } = claimed.event;
          if ("chargeId" in facts && facts.paymentIntentId === null) {
            parts.restrictions.dropPending(eventId);
            Object.assign(parts.row(eventId), { lane: "accounting", status: "waiting" });
            return true;
          }
          return parts.inbox.moveToAccounting(claimed);
        },
      },
    }),
  ],
  [
    "puts an event that moves on before the ones that wait",
    "an event that moves on goes behind",
    (parts) => ({
      inbox: {
        async moveToAccounting(claimed: ClaimedEvent) {
          const moved = await parts.inbox.moveToAccounting(claimed);
          if (moved) parts.row(claimed.event.eventId).dueAtMs = 0;
          return moved;
        },
      },
    }),
  ],
  [
    "forgets the delay of a payment",
    "an event that failed waits out its delay",
    ({ inbox }) => ({
      inbox: {
        release: (claimed: ClaimedEvent, retry: Parameters<typeof inbox.release>[1]) =>
          inbox.release(claimed, claimed.lane === "standard" ? { ...retry, delayMs: 0 } : retry),
      },
    }),
  ],
  ...(["standard", "accounting"] as const).map(
    (lane): (typeof MISTAKES)[number] => [
      `looks for due events and leases them in two steps in the ${lane} lane`,
      "workers that claim at the same moment",
      (parts) => ({
        inbox: {
          async claim(request: Parameters<typeof parts.inbox.claim>[0]) {
            if (request.lane !== lane) return parts.inbox.claim(request);
            const free = parts.inbox.all().filter((row) => row.lane === lane && row.status === "waiting");
            await Promise.resolve();
            return free.slice(0, request.limit).map(({ event }): ClaimedEvent => {
              const row = parts.row(event.eventId);
              Object.assign(row, { status: "leased", attempt: row.attempt + 1 });
              return { event: row.event as ClaimedEvent["event"], lane, attempt: row.attempt };
            });
          },
        },
      }),
    ],
  ),
  [
    "replaces the pending restriction with the one of a repeat",
    "the event as stored says which card is off",
    (parts) => ({
      inbox: {
        async ensurePending(eventId: string, delivered: Restriction | null) {
          if (!delivered || heldBy(parts, eventId).permanent) return parts.inbox.ensurePending(eventId, delivered);
          parts.restrictions.dropPending(eventId);
          parts.restrictions.addPending(delivered);
        },
      },
    }),
  ],
  [
    "repairs a restriction from the delivery and not from the stored event",
    "the event as stored says which card is off",
    (parts) => ({
      inbox: {
        async ensurePending(eventId: string, delivered: Restriction | null) {
          if (!parts.inbox.get(eventId)) throw new Error("event is not stored");
          if (delivered && !heldBy(parts, eventId).permanent) parts.restrictions.addPending(delivered);
        },
      },
    }),
  ],
  [
    "repairs nothing if the repeat names no payment",
    "the event as stored says which card is off",
    ({ inbox }) => ({
      inbox: {
        async ensurePending(eventId: string, delivered: Restriction | null) {
          if (delivered || !inbox.get(eventId)) await inbox.ensurePending(eventId, delivered);
        },
      },
    }),
  ],
  [
    "sets the restriction of a repeat again if the permanent one is for another payment",
    "the event as stored says which card is off",
    (parts) => ({
      inbox: {
        async ensurePending(eventId: string, delivered: Restriction | null) {
          await parts.inbox.ensurePending(eventId, delivered);
          if (delivered && !parts.restrictions.isPermanent(delivered)) parts.restrictions.addPending(delivered);
        },
      },
    }),
  ],
  [
    "stores the latest delivery in place of the first",
    "the event as stored says which card is off",
    (parts) => ({
      inbox: {
        async insertIfNew(event: InboxEvent, pending: Restriction | null) {
          const stored = await parts.inbox.insertIfNew(event, pending);
          parts.row(event.eventId).event = event;
          return stored;
        },
      },
    }),
  ],
  [
    "sets no restriction for an event that named no payment when it was stored",
    "an event stored without a payment holds the one",
    (parts) => ({ inbox: { ensurePending: (eventId: string) => parts.inbox.ensurePending(eventId, null) } }),
  ],
  [
    "drops the restriction that a later delivery had to set",
    "an event stored without a payment holds the one",
    ({ inbox, restrictions }) => ({
      inbox: {
        async moveToAccounting(claimed: ClaimedEvent) {
          const moved = await inbox.moveToAccounting(claimed);
          if (moved) restrictions.dropPending(claimed.event.eventId);
          return moved;
        },
      },
    }),
  ],
  [
    "says that all is well with an event it does not have",
    "the restriction of an event that is not stored",
    ({ inbox }) => ({
      inbox: {
        async ensurePending(eventId: string, delivered: Restriction | null) {
          if (inbox.get(eventId)) await inbox.ensurePending(eventId, delivered);
        },
      },
    }),
  ],
  [
    "sets the restriction before it looks for the event",
    "the restriction of an event that is not stored",
    ({ inbox, restrictions }) => ({
      inbox: {
        async ensurePending(eventId: string, delivered: Restriction | null) {
          if (delivered && !inbox.get(eventId)) restrictions.addPending(delivered);
          await inbox.ensurePending(eventId, delivered);
        },
      },
    }),
  ],
  [
    "remembers that it has repaired a restriction before it has",
    "a repair that fails at any one statement",
    (parts, atStep) => {
      const marks = parts as Parts & { repaired?: Set<string> };
      const repaired = (marks.repaired ??= new Set());
      return {
        inbox: {
          async ensurePending(eventId: string, delivered: Restriction | null) {
            if (repaired.has(eventId) || heldBy(parts, eventId).pending) return;
            repaired.add(eventId);
            await atStep();
            await parts.inbox.ensurePending(eventId, delivered);
          },
        },
      };
    },
  ],
  [
    "acknowledges a delivery although it could not repair the restriction",
    "a repair that fails at any one statement",
    ({ inbox }, atStep) => ({
      inbox: {
        async ensurePending(eventId: string, delivered: Restriction | null) {
          try {
            await atStep();
          } catch {
            return;
          }
          await inbox.ensurePending(eventId, delivered);
        },
      },
    }),
  ],
  [
    "sets the restriction of the delivery first and corrects it after",
    "a repair that fails at any one statement",
    (parts, atStep) => ({
      inbox: {
        async ensurePending(eventId: string, delivered: Restriction | null) {
          if (delivered && !heldBy(parts, eventId).pending) {
            parts.restrictions.addPending(delivered);
            await atStep();
            parts.restrictions.dropPending(eventId);
          }
          await parts.inbox.ensurePending(eventId, delivered);
        },
      },
    }),
  ],
  [
    "looks if the event is new, and sets the restriction before it stores it",
    "two deliveries with one id and different payments",
    (parts, atStep) => ({
      inbox: {
        async insertIfNew(event: InboxEvent, pending: Restriction | null) {
          const isNew = !parts.inbox.get(event.eventId);
          await atStep();
          if (isNew && pending) {
            parts.restrictions.dropPending(event.eventId);
            parts.restrictions.addPending(pending);
          }
          return parts.inbox.insertIfNew(event, null);
        },
      },
    }),
  ],
  [
    "leaves the restriction behind when it cannot store the event",
    "a delivery that fails at any one statement is made good",
    ({ inbox, restrictions }, atStep) => ({
      inbox: {
        async insertIfNew(event: InboxEvent, pending: Restriction | null) {
          if (pending && !inbox.get(event.eventId)) restrictions.addPending(pending);
          await atStep();
          return inbox.insertIfNew(event, null);
        },
      },
    }),
  ],
  [
    "takes any permanent restriction of the event for the right one",
    "an event does not move on if its permanent restriction is for another payment",
    (parts) => ({
      inbox: {
        async moveToAccounting(claimed: ClaimedEvent) {
          if (!heldBy(parts, claimed.event.eventId).permanent) return parts.inbox.moveToAccounting(claimed);
          return moveOn(parts, claimed);
        },
      },
    }),
  ],
  [
    "takes a permanent restriction that shares one id for the right one",
    "an event does not move on if its permanent restriction is for another payment",
    (parts) => ({
      inbox: {
        async moveToAccounting(claimed: ClaimedEvent) {
          const { event } = parts.row(claimed.event.eventId);
          const [needed, found] = [event.handled ? restrictionOf(event) : null, heldBy(parts, event.eventId).permanent];
          if (needed && found && samePayment(needed, found)) return moveOn(parts, claimed);
          return parts.inbox.moveToAccounting(claimed);
        },
      },
    }),
  ],
  [
    "compares the permanent restriction with what the worker hands in",
    "an event does not move on if its permanent restriction is for another payment",
    (parts) => ({
      inbox: {
        async moveToAccounting(claimed: ClaimedEvent) {
          const needed = restrictionOf(claimed.event);
          if (needed && parts.restrictions.isPermanent(needed)) return moveOn(parts, claimed);
          return parts.inbox.moveToAccounting(claimed);
        },
      },
    }),
  ],
  [
    "moves an event on if the worker says that it names no payment",
    "an event does not move on if its permanent restriction is for another payment",
    (parts) => ({
      inbox: {
        moveToAccounting: async (claimed: ClaimedEvent) =>
          restrictionOf(claimed.event) ? parts.inbox.moveToAccounting(claimed) : moveOn(parts, claimed),
      },
    }),
  ],
  [
    "keeps the latest withdrawal of an event in place of the first",
    "a withdrawal does not take the place of an earlier one",
    (parts) =>
      breaking(parts, ["withdraw_playback"], async (command) => {
        const { eventId, paymentIntentId, chargeId, hold } = command;
        const { permanent } = parts.restrictions as unknown as { permanent: Map<string, Restriction> };
        const result = await parts.orders.apply(command);
        if (result.outcome === "applied") permanent.set(eventId, { eventId, paymentIntentId, chargeId, hold });
        return result;
      }),
  ],
  [
    "goes on with the handover although one statement of it failed",
    "a handover that fails at any one statement",
    (parts, atStep) => ({
      inbox: {
        async moveToAccounting(claimed: ClaimedEvent) {
          const { eventId } = claimed.event;
          const { pending } = heldBy(parts, eventId);
          const moved = await parts.inbox.moveToAccounting(claimed);
          // That took the pending restriction out. Here it stays if the statement for it fails.
          await atStep().catch(() => pending && parts.restrictions.addPending(pending));
          return moved;
        },
      },
    }),
  ],
  [
    "adds up refund events and not refunds",
    "a refund counts once, only when it succeeded",
    (parts) =>
      breaking(parts, ["record_refund"], (command) =>
        parts.orders.apply({ ...command, refundId: `${command.refundId}_${command.eventId}` }),
      ),
  ],
  [
    "counts a refund before it has succeeded",
    "a refund counts once, only when it succeeded",
    (parts) =>
      breaking(parts, ["record_refund"], (command) =>
        parts.orders.apply({ ...command, status: command.status === "pending" ? "succeeded" : command.status }),
      ),
  ],
  [
    "goes on counting a refund that failed in the end",
    "a refund counts once, only when it succeeded",
    (parts) =>
      breaking(parts, ["record_refund"], async (command) =>
        command.status === "failed" ? { outcome: "applied" } : parts.orders.apply(command),
      ),
  ],
  [
    "does not say again that too much went back",
    "a refund counts once, only when it succeeded",
    (parts) =>
      breaking(parts, ["record_refund"], async (command) => {
        const result = await parts.orders.apply(command);
        return result.outcome === "duplicate" ? { outcome: "duplicate" } : result;
      }),
  ],
  [
    "takes back a refund that is too much, and only asks for a review",
    "a refund counts once, only when it succeeded",
    (parts) =>
      breaking(parts, ["record_refund"], async (command) => {
        const result = await parts.orders.apply(command);
        if (result.outcome === "applied" && result.review) delete insidesOf(parts).paymentOf(command)?.refunds[command.refundId];
        return result;
      }),
  ],
  [
    "books the refunds of a charge that was not for this payment",
    "a refund that cannot belong to its payment",
    (parts) =>
      breaking(parts, ["record_refund_total"], (command) => parts.orders.apply({ ...command, charged: { ...FULL } })),
  ],
  [
    "repairs nothing if another event has restricted the payment for good",
    "a restriction that was lost comes back",
    ({ inbox, restrictions }) => ({
      inbox: {
        async ensurePending(eventId: string, delivered: Restriction | null) {
          const held = delivered && restrictions.holdsOn(delivered, "permanent").length > 0;
          if (!held) await inbox.ensurePending(eventId, delivered);
        },
      },
    }),
  ],
  [
    "takes any permanent restriction of the event for a reason not to repair",
    "an event does not move on if its permanent restriction is for another payment",
    (parts) => ({
      inbox: {
        async ensurePending(eventId: string, delivered: Restriction | null) {
          if (!heldBy(parts, eventId).permanent) await parts.inbox.ensurePending(eventId, delivered);
        },
      },
    }),
  ],
  ...(["processed", "needs_review"] as const).flatMap((status): typeof MISTAKES => [
    [
      `repairs nothing once the event is ${status}`,
      "an event stored without a payment holds the one",
      ({ inbox }) => ({
        inbox: {
          async ensurePending(eventId: string, delivered: Restriction | null) {
            if (inbox.get(eventId)?.status !== status) await inbox.ensurePending(eventId, delivered);
          },
        },
      }),
    ],
    [
      `drops the restriction that a later delivery had to set when the event is ${status}`,
      "an event stored without a payment holds the one",
      ({ inbox, restrictions }) => ({
        inbox: {
          async complete(claimed: ClaimedEvent, outcome: Parameters<typeof inbox.complete>[1]) {
            const done = await inbox.complete(claimed, outcome);
            if (done && outcome.status === status) restrictions.dropPending(claimed.event.eventId);
            return done;
          },
        },
      }),
    ],
  ]),
  // The second one looks at the order only after four statements that have nothing to do with it.
  ...[0, 4].map((steps): (typeof MISTAKES)[number] => [
    `looks if the order is paid and fails its payment in two steps, after ${steps} others`,
    "a payment in the middle of a failure",
    (parts, atStep) =>
      breaking(parts, ["mark_payment_failed"], async (command) => {
        for (let step = 0; step < steps; step++) await atStep();
        const order = insidesOf(parts).orders.get(command.orderId);
        const before = order?.status;
        await atStep();
        if (order?.status !== "paid" || before === "paid") return parts.orders.apply(command);
        order.status = "payment_failed";
        return { outcome: "applied" };
      }),
  ]),
  [
    "takes a payment and leaves the status that a failure gave the order in the middle of it",
    "a failure in the middle of a payment",
    (parts, atStep) =>
      breaking(parts, ["mark_paid"], async (command) => {
        const order = insidesOf(parts).orders.get(command.orderId);
        const before = order?.status;
        await atStep();
        const after = order?.status;
        const result = await parts.orders.apply(command);
        if (order && after && after !== before) order.status = after;
        return result;
      }),
  ],
  [
    "asks a person about a failed payment for a closed order that never had a session",
    "an order that was canceled or is being deleted",
    (parts) =>
      breaking(parts, ["mark_payment_failed"], async (command) =>
        insidesOf(parts).orders.get(command.orderId)?.checkoutSession === null
          ? { outcome: "rejected", reason: "order_closed" }
          : parts.orders.apply(command),
      ),
  ],
  [
    "ties the session of a failed payment to a closed order",
    "an order that was canceled or is being deleted",
    (parts) =>
      breaking(parts, ["mark_payment_failed"], async (command) => {
        const result = await parts.orders.apply(command);
        const page = { id: command.checkoutSessionId } as StripeCheckoutSession;
        if (result.outcome !== "rejected") await parts.orders.saveCheckoutSession(command.orderId, page);
        return result;
      }),
  ],
  [
    "does not book the refunds of an order that was closed",
    "an order that was canceled or is being deleted",
    (parts) =>
      breaking(parts, ["record_refund"], async (command) => {
        const orderId = insidesOf(parts).paymentOf(command)?.orderId;
        const closed = orderId !== undefined && parts.orders.orderStatus(orderId) === "closed";
        return closed ? { outcome: "applied" } : parts.orders.apply(command);
      }),
  ],
  [
    "lets a payment that it turns away take the early refunds",
    "refunds that came before their payment are added up",
    (parts) =>
      breaking(parts, ["mark_paid"], async (command) => {
        const result = await parts.orders.apply(command);
        const insides = insidesOf(parts);
        if (result.outcome === "rejected") insides.aside = insides.aside.filter((entry) => !samePayment(entry, command));
        return result;
      }),
  ],
  [
    "books early refunds only up to what was paid",
    "refunds that came before their payment are added up",
    (parts) =>
      breaking(parts, ["mark_paid"], async (command) => {
        const result = await parts.orders.apply(command);
        const refunds = insidesOf(parts).paymentOf(command)?.refunds ?? {};
        let sum = 0;
        for (const [id, { status, amount }] of Object.entries(refunds)) {
          if (status !== "succeeded" || result.outcome !== "applied") continue;
          sum += amount?.amountMinor ?? 0;
          if (sum > command.amount.amountMinor) delete refunds[id];
        }
        return result;
      }),
  ],
  [
    "remembers a refund that it turned away as done",
    "a refund that cannot belong to its payment",
    (parts) =>
      breaking(parts, BOOKED, async (command) => {
        const result = await parts.orders.apply(command);
        if (result.outcome === "rejected") insidesOf(parts).finished.set(command.commandId, { command });
        return result;
      }),
  ],
  [
    "sets the first report about an early refund aside, and no later one",
    "the latest status of a refund counts",
    (parts) =>
      breaking(parts, ["record_refund"], async (command) => {
        const { aside } = insidesOf(parts);
        const known = aside.some((entry) => entry.kind === "record_refund" && entry.refundId === command.refundId);
        return known ? { outcome: "applied" } : parts.orders.apply(command);
      }),
  ],
  [
    "keeps the report about an early refund that came last",
    "the latest status of a refund counts",
    (parts) =>
      breaking(parts, ["record_refund"], async (command) => {
        const insides = insidesOf(parts);
        insides.aside = insides.aside.filter((entry) => entry.kind !== "record_refund" || entry.refundId !== command.refundId);
        return parts.orders.apply(command);
      }),
  ],
  [
    "throws early refunds that failed away",
    "the latest status of a refund counts",
    (parts) =>
      breaking(parts, ["mark_paid"], async (command) => {
        const insides = insidesOf(parts);
        insides.aside = insides.aside.filter((entry) => entry.kind !== "record_refund" || entry.status !== "failed");
        return parts.orders.apply(command);
      }),
  ],
  [
    "books the status that arrived last",
    "the latest status of a refund counts",
    (parts) =>
      breaking(parts, ["record_refund"], async (command) => {
        delete insidesOf(parts).paymentOf(command)?.refunds[command.refundId];
        return parts.orders.apply(command);
      }),
  ],
  [
    "compares the status of a refund and writes it in two steps",
    "a later report in the middle of an older one",
    (parts, atStep) =>
      breaking(parts, ["record_refund"], async (command) => {
        const payment = insidesOf(parts).paymentOf(command);
        const newer = refundSupersedes(command, payment?.refunds[command.refundId]);
        await atStep();
        if (newer) delete payment?.refunds[command.refundId];
        return parts.orders.apply(command);
      }),
  ],
  [
    "looks for a refund and adds it in two steps, unless it is there by then",
    "an older report in the middle of a later one",
    (parts, atStep) =>
      breaking(parts, ["record_refund"], async (command) => {
        const known = () => insidesOf(parts).paymentOf(command)?.refunds[command.refundId] !== undefined;
        const before = known();
        await atStep();
        return !before && known() ? { outcome: "applied" } : parts.orders.apply(command);
      }),
  ],
  [
    "works out the review of a repeat from the books as they are now",
    "a refund counts once, only when it succeeded",
    (parts) =>
      breaking(parts, ["record_refund"], async (command) => {
        const result = await parts.orders.apply(command);
        const payment = insidesOf(parts).paymentOf(command);
        if (result.outcome !== "duplicate" || !payment) return result;
        return refundsExceed(Object.values(payment.refunds), payment.paid) ? result : { outcome: "duplicate" };
      }),
  ],
  ...Object.entries<(row: InboxRow, now: number) => number>({
    "moves an expired lease by one millisecond": ({ status, dueAtMs }, now) =>
      status === "leased" && dueAtMs <= now ? dueAtMs + 1 : dueAtMs,
    "moves an active lease by one millisecond": ({ status, dueAtMs }, now) =>
      status === "leased" && dueAtMs > now ? dueAtMs + 1 : dueAtMs,
    "caps a lease at three minutes": ({ status, dueAtMs }, now) =>
      status === "leased" ? Math.min(dueAtMs, now + 180_000) : dueAtMs,
    "caps a retry at fifteen minutes": ({ status, dueAtMs }, now) =>
      status === "waiting" ? Math.min(dueAtMs, now + 900_000) : dueAtMs,
    "resets the time of an unclaimed event": ({ attempt, dueAtMs }, now) => attempt === 0 ? now : dueAtMs,
    "postpones a new standard event": ({ lane, attempt, dueAtMs }, now) =>
      lane === "standard" && attempt === 0 ? now + 600_000 : dueAtMs,
    "starts a delay again": ({ status, dueAtMs }, now) => (status === "waiting" ? now + 1_800_000 : dueAtMs),
    "starts a lease again that has run out": ({ status, dueAtMs }, now) =>
      status === "leased" && dueAtMs <= now ? now + 600_000 : dueAtMs,
    "cuts a lease to half a minute, unless it is for a restriction,": ({ lane, status, dueAtMs }, now) =>
      lane === "restricting" || status === "waiting" ? dueAtMs : Math.min(dueAtMs, now + 30_000),
    "waits one lease at most": ({ dueAtMs }, now) => Math.min(dueAtMs, now + 600_000),
  }).map(([mistake, dueAt]): [string, string, Breakage] => [
    `${mistake} when an event is delivered again`,
    "a repeated delivery does not move the time",
    (parts) => ({
      inbox: {
        async insertIfNew(event: InboxEvent, pending: Restriction | null) {
          const stored = await parts.inbox.insertIfNew(event, pending);
          const row = parts.row(event.eventId);
          if (stored === "duplicate") row.dueAtMs = dueAt(row, parts.clock.now().getTime());
          return stored;
        },
      },
    }),
  ]),
  [
    "erases the owner's session when another order presents it",
    "a session cannot pay or fail an order",
    (parts) => breaking(parts, ["mark_paid", "mark_payment_failed"], async (command) => {
      const result = await parts.orders.apply(command);
      if (result.outcome === "rejected" && result.reason === "session_bound_to_another_order"
        && parts.orders.orderStatus(command.orderId) === "pending_payment") {
        for (const state of insidesOf(parts).orders.values()) {
          if (state.checkoutSession?.id === command.checkoutSessionId) state.checkoutSession = null;
        }
        return { outcome: "rejected", reason: "unknown_session" };
      }
      return result;
    }),
  ],
  [
    "skips session ownership on a closed order with no session",
    "a session cannot pay or fail an order",
    (parts) => breaking(parts, ["mark_payment_failed"], (command) => {
      const state = insidesOf(parts).orders.get(command.orderId);
      return state?.status === "closed" && !state.checkoutSession
        ? Promise.resolve({ outcome: "duplicate" })
        : parts.orders.apply(command);
    }),
  ],
  [
    "remembers a refused crossed command as finished",
    CROSSED,
    (parts) => breaking(parts, BOOKED, async (command) => {
      const result = await parts.orders.apply(command);
      if (result.outcome === "rejected" && result.reason === "payment_reference_conflict") {
        insidesOf(parts).finished.set(command.commandId, { command });
      }
      return result;
    }),
  ],
  [
    "changes the answer to an earlier payment after a refused crossed command",
    CROSSED,
    (parts) => {
      let refused = false;
      return breaking(parts, [...BOOKED, "mark_paid"], async (command) => {
        const result = await parts.orders.apply(command);
        if (command.kind === "mark_paid" && refused && result.outcome === "duplicate") {
          return { ...result, review: "payment_reference_conflict" };
        }
        refused = result.outcome === "rejected" && result.reason === "payment_reference_conflict";
        return result;
      });
    },
  ],
  [
    "rejects the next legitimate payment after refusing a crossed command",
    CROSSED,
    (parts) => {
      let refused = false;
      return breaking(parts, [...BOOKED, "mark_paid"], async (command) => {
        const result = await parts.orders.apply(command);
        if (command.kind === "mark_paid" && refused && result.outcome === "applied") {
          return { outcome: "rejected", reason: "payment_reference_conflict" };
        }
        refused = result.outcome === "rejected" && result.reason === "payment_reference_conflict";
        return result;
      });
    },
  ],
  [
    "misses a crossed command when the charge pays first",
    CROSSED,
    (parts) => breaking(parts, ["mark_paid"], async (command) => {
      const state = insidesOf(parts);
      const chargeFirst = state.aside.some((entry) => entry.chargeId === command.chargeId && contradicts(entry, command)
        && !state.paymentOf({ paymentIntentId: entry.paymentIntentId, chargeId: null }));
      const result = await parts.orders.apply(command);
      return chargeFirst && result.outcome === "applied" ? { outcome: "applied" } : result;
    }),
  ],
  ...(["record_refund_total", "record_refund"] as const).map((kind): [string, string, Breakage] => [
    `accepts crossed references on a ${kind === "record_refund" ? "pending refund" : "charge total"}`,
    CROSSED,
    (parts) => breaking(parts, [kind], async (command) => {
      const result = await parts.orders.apply(command);
      if (command.kind === "record_refund" && command.status !== "pending") return result;
      return result.outcome === "rejected" && result.reason === "payment_reference_conflict" ? { outcome: "applied" } : result;
    }),
  ]),
  [
    "allows playback while the pending dispute update is the only hold",
    ENDINGS,
    ({ orders, restrictions, inbox }) => ({
      orders: {
        async mayPlayOrPrint(id: string) {
          const payment = orders.payment(id);
          const pending = payment && restrictions.holdsOn(payment, "pending");
          const update = inbox.all().some(({ event }) => event.type === "charge.dispute.updated" &&
            restrictions.hasPending(event.eventId));
          if (update && payment && pending?.includes("dispute") && !restrictions.holdsOn(payment, "permanent").length) return true;
          return orders.mayPlayOrPrint(id);
        },
      },
    }),
  ],
  [
    "marks a pending dispute update as an inquiry",
    ENDINGS,
    ({ inbox }) => ({
      inbox: {
        insertIfNew: (event: InboxEvent, pending: Restriction | null) =>
          inbox.insertIfNew(event, pending && event.type === "charge.dispute.updated" ? { ...pending, hold: "inquiry" } : pending),
      },
    }),
  ],
  [
    "waits for processing to restrict a dispute update",
    ENDINGS,
    ({ inbox, restrictions }) => ({
      inbox: {
        insertIfNew: (event: InboxEvent, pending: Restriction | null) =>
          inbox.insertIfNew(event, event.type === "charge.dispute.updated" ? null : pending),
        async ensurePending(id: string, delivered: Restriction | null) {
          if (inbox.get(id)?.event.type === "charge.dispute.updated") return restrictions.dropPending(id);
          return inbox.ensurePending(id, delivered);
        },
      },
    }),
  ],
  [
    "ignores dispute updates unless won",
    ENDINGS,
    ({ inbox }) => ({
      inbox: {
        insertIfNew(event: InboxEvent, pending: Restriction | null) {
          const skip = event.handled && event.type === "charge.dispute.updated" &&
            event.facts.kind === "dispute" && event.facts.status !== "won";
          return inbox.insertIfNew(skip ? { ...event, handled: false } : event, pending);
        },
      },
    }),
  ],
  ...(["review status", "hold", "review reason"] as const).map((fault): [string, string, Breakage] => [
    `records a dispute update with the wrong ${fault}`,
    ENDINGS,
    (parts) => ({
      inbox: {
        async complete(claim: ClaimedEvent, outcome: Parameters<typeof parts.inbox.complete>[1]) {
          const done = await parts.inbox.complete(claim, outcome);
          const { eventId, type } = claim.event;
          if (done && type === "charge.dispute.updated") {
            const row = parts.row(eventId);
            if (fault === "review status") row.status = "processed";
            if (fault === "review reason") row.note = "inquiry_opened";
            if (fault === "hold") {
              const permanent = heldBy(parts, eventId).permanent;
              if (permanent) permanent.hold = "inquiry";
            }
          }
          return done;
        },
      },
    }),
  ]),
  [
    "ignores cancellation tied with a pending refund",
    LATEST,
    (parts) => breaking(parts, ["record_refund"], async (command) => {
      const before = insidesOf(parts).paymentOf(command)?.refunds[command.refundId];
      if (before?.status === "pending" && before.occurredAt === command.occurredAt && command.status === "canceled") {
        return { outcome: "duplicate" };
      }
      return parts.orders.apply(command);
    }),
  ],
  [
    "orders refund reports by rank alone",
    LATEST,
    (parts) => breaking(parts, ["record_refund"], (command) => parts.orders.apply({ ...command, occurredAt: 0 })),
  ],
  [
    "reports excess refunds on a tied status change",
    LATEST,
    (parts) => breaking(parts, ["record_refund"], async (command) => {
      const before = insidesOf(parts).paymentOf(command)?.refunds[command.refundId];
      const result = await parts.orders.apply(command);
      return before?.occurredAt === command.occurredAt && before.status !== command.status && result.outcome !== "rejected"
        ? { ...result, review: "refunds_exceed_payment" } : result;
    }),
  ],
  [
    "mutates the submitted success URL before saving it",
    CHECKOUT,
    ({ orders }) => ({
      orders: {
        saveCheckoutRequest(request: CreateCheckoutSessionParams) {
          request.successUrl = request.cancelUrl;
          return orders.saveCheckoutRequest(request);
        },
      },
    }),
  ],
  [
    "forces every checkout line to quantity one",
    CHECKOUT,
    ({ orders }) => ({
      orders: {
        saveCheckoutRequest: (request: CreateCheckoutSessionParams) =>
          orders.saveCheckoutRequest({ ...request, lines: request.lines.map((line) => ({ ...line, quantity: 1 })) }),
      },
    }),
  ],
  [
    "updates the cancellation URL when line items match",
    CHECKOUT,
    (parts) => ({
      orders: {
        saveCheckoutRequest(request: CreateCheckoutSessionParams) {
          const kept = insidesOf(parts).orders.get(request.orderId)?.checkoutRequest;
          if (kept && JSON.stringify(kept.lines) === JSON.stringify(request.lines)) kept.cancelUrl = request.cancelUrl;
          return parts.orders.saveCheckoutRequest(request);
        },
      },
    }),
  ],
  [
    "overwrites the checkout request only after a session exists",
    CHECKOUT,
    (parts) => ({
      orders: {
        saveCheckoutRequest(request: CreateCheckoutSessionParams) {
          const state = insidesOf(parts).orders.get(request.orderId);
          if (state?.checkoutSession) state.checkoutRequest = request;
          return parts.orders.saveCheckoutRequest(request);
        },
      },
    }),
  ],
  [
    "changes the saved request when saving the checkout session",
    CHECKOUT,
    (parts) => ({
      orders: {
        async saveCheckoutSession(id: string, page: StripeCheckoutSession) {
          const saved = await parts.orders.saveCheckoutSession(id, page);
          const request = insidesOf(parts).orders.get(id)?.checkoutRequest;
          if (saved && request) request.expiresAt++;
          return saved;
        },
      },
    }),
  ],
  ...(["record_refund", "record_refund_total"] as const).map((kind): [string, string, Breakage] => [
    `adds a false review to a repeat of ${kind} after a charge total`,
    "the total of a charge does not count on top",
    (parts) => breaking(parts, [kind], async (command) => {
      const result = await parts.orders.apply(command);
      return result.outcome === "duplicate" && insidesOf(parts).paymentOf(command)?.refundedTotal
        ? { ...result, review: "refunds_exceed_payment" } : result;
    }),
  ]),
  ...["the total of a charge does not count on top", "every order of delivery ends the same"].map(
    (caseName): [string, string, Breakage] => [
      `adds a false review to a repeated payment after a charge total in “${caseName}”`,
      caseName,
      (parts) => breaking(parts, ["mark_paid"], async (command) => {
        const result = await parts.orders.apply(command);
        return result.outcome === "duplicate" && insidesOf(parts).paymentOf(command)?.refundedTotal
          ? { ...result, review: "refunds_exceed_payment" } : result;
      }),
    ],
  ),
  [
    "stores news about a dispute as an event that nobody handles",
    "a dispute that was won and a refund that failed",
    ({ inbox }) => ({
      inbox: {
        insertIfNew: (event: InboxEvent, pending: Restriction | null) =>
          inbox.insertIfNew(event.type === "charge.dispute.updated" ? { ...event, handled: false } : event, pending),
      },
    }),
  ],
  [
    "takes any session for an order that has not sent a request",
    "a session that was never saved",
    (parts) =>
      breaking(parts, ["mark_paid"], async (command) => {
        const state = insidesOf(parts).orders.get(command.orderId);
        if (state && !state.checkoutRequest) state.checkoutSession ??= { id: command.checkoutSessionId };
        return parts.orders.apply(command);
      }),
  ],
  [
    "fails an order on the word of a session that nobody saved",
    "a session that was never saved",
    (parts) =>
      breaking(parts, ["mark_payment_failed"], async (command) => {
        const result = await parts.orders.apply(command);
        return result.outcome === "rejected" && result.reason === "unknown_session" ? { outcome: "applied" } : result;
      }),
  ],
  ...(["mark_paid", "mark_payment_failed"] as const).map((kind): [string, string, Breakage] => [
    `changes the order despite unknown_session on ${kind}`,
    "a session that was never saved",
    (parts) => breaking(parts, [kind], async (command) => {
      const result = await parts.orders.apply(command);
      const state = insidesOf(parts).orders.get(command.orderId);
      if (state && result.outcome === "rejected" && result.reason === "unknown_session") {
        state.status = kind === "mark_paid" ? "paid" : "payment_failed";
      }
      return result;
    }),
  ]),
  ...Object.entries<(id: string) => object>({
    "ties the order to it": (id) => ({ checkoutSession: { id } }),
    "closes the order": () => ({ status: "closed" }),
  }).map(
    ([effect, change]): [string, string, Breakage] => [
      `turns away a session that nobody saved, and ${effect}`,
      "a session that was never saved",
      (parts) =>
        breaking(parts, ["mark_payment_failed"], async (command) => {
          const result = await parts.orders.apply(command);
          const isUnknown = result.outcome === "rejected" && result.reason === "unknown_session";
          if (isUnknown) Object.assign(insidesOf(parts).orders.get(command.orderId) ?? {}, change(command.checkoutSessionId));
          return result;
        }),
    ],
  ),
  [
    "sends every buyer who cancels to one address of its own",
    "two checkouts of one order at the same moment",
    ({ orders }) => ({
      orders: {
        saveCheckoutRequest: (request: CreateCheckoutSessionParams) =>
          orders.saveCheckoutRequest({ ...request, cancelUrl: "https://raptcards.com/" }),
      },
    }),
  ],
  [
    "keeps the address of the first checkout request and the rest of the last",
    "two checkouts of one order at the same moment",
    (parts) => ({
      orders: {
        async saveCheckoutRequest(request: CreateCheckoutSessionParams) {
          const first = await parts.orders.saveCheckoutRequest(request);
          const state = insidesOf(parts).orders.get(request.orderId);
          if (state) state.checkoutRequest = { ...request, cancelUrl: first.request.cancelUrl };
          return first;
        },
      },
    }),
  ],
  ...["requires_action", "pending", "canceled", "failed"].map((status): [string, string, Breakage] => [
    `goes by the last report if two are from the same second and one of them says ${status}`,
    "the latest status of a refund counts",
    (parts) =>
      breaking(parts, ["record_refund"], async (command) => {
        const refunds = insidesOf(parts).paymentOf(command)?.refunds;
        const known = refunds?.[command.refundId];
        const isTie = known?.occurredAt === command.occurredAt && [known.status, command.status].includes(status);
        if (refunds && isTie) delete refunds[command.refundId];
        return parts.orders.apply(command);
      }),
  ]),
  ...(
    [
      ["on a partial charge snapshot alone", false, ["record_refund_total"]],
      ["on payment after a partial snapshot", false, ["mark_paid"]],
      ["until all is paid back", false, ["mark_paid", "record_refund", "record_refund_total"]],
      ["once all is paid back", true, ["record_refund", "record_refund_total"]],
      ["once all is paid back, but only when it books the payment", true, ["mark_paid"]],
    ] as const
  ).map(([when, isWhole, kinds]): [string, string, Breakage] => [
    `adds the total of a charge to its refunds ${when}`,
    "the total of a charge does not count on top",
    (parts) =>
      breaking(parts, kinds, async (command) => {
        const result = await parts.orders.apply(command);
        const payment = insidesOf(parts).paymentOf(command);
        if (result.outcome !== "applied" || !payment?.refundedTotal || payment.fullyRefunded !== isWhole) return result;
        const all = [...Object.values(payment.refunds), { status: "succeeded", amount: payment.refundedTotal }];
        return refundsExceed(all, payment.paid) ? { outcome: "applied", review: "refunds_exceed_payment" } : result;
      }),
  ]),
  ...[1, 2].map((count): [string, string, Breakage] => [
    `books what names two payments with one of them if it knows ${count}`,
    "the books of two payments leave out",
    (parts) =>
      breaking(parts, BOOKED, (command) => {
        const { paymentIntentId, chargeId } = command;
        const known = [{ paymentIntentId, chargeId: null }, { paymentIntentId: null, chargeId }].filter((id) => insidesOf(parts).paymentOf(id));
        return parts.orders.apply({ ...command, ...(known.length === count && known[0]) });
      }),
  ]),
  [
    "compares both ids of a refund, and only one of a dispute",
    "the books of two payments leave out",
    (parts) => breaking(parts, ["record_dispute"], (command) => parts.orders.apply({ ...command, chargeId: null })),
  ],
  [
    "leaves the good early refunds aside if one of them names two payments",
    "the books of two payments leave out",
    (parts) =>
      breaking(parts, ["mark_paid"], async (command) => {
        const insides = insidesOf(parts);
        const named = insides.aside.filter((entry) => samePayment(entry, command));
        const good = named.filter((entry) => !contradicts(entry, command));
        if (good.length === named.length) return parts.orders.apply(command);
        insides.aside = insides.aside.filter((entry) => !good.includes(entry));
        const result = await parts.orders.apply(command);
        insides.aside = [...insides.aside, ...good];
        return result;
      }),
  ],
  ...["applied", "duplicate"].map((outcome): [string, string, Breakage] => [
    `does not say that a refund names two payments if the payment is ${outcome}`,
    "the books of two payments leave out",
    (parts) =>
      breaking(parts, ["mark_paid"], async (command) => {
        const result = await parts.orders.apply(command);
        const isSaid = "review" in result && result.review === "payment_reference_conflict";
        return isSaid && result.outcome === outcome ? { outcome } : result;
      }),
  ]),
  ...[true, false].map((isSaid): [string, string, Breakage] => [
    isSaid ? "turns away a refund that names two payments, and books it" : "drops a refund that names two payments and tells nobody",
    "the books of two payments leave out",
    (parts) =>
      breaking(parts, ["record_refund"], async (command) => {
        const result = await parts.orders.apply(command);
        if (result.outcome !== "rejected" || result.reason !== "payment_reference_conflict") return result;
        const payment = insidesOf(parts).paymentOf(command);
        if (isSaid && payment) payment.refunds[command.refundId] = command;
        return isSaid ? result : { outcome: "applied" };
      }),
  ]),
  [
    "acknowledges an event it could not store",
    "nothing is lost and nothing happens twice, whichever single statement fails",
    ({ inbox }, atStep) => ({
      inbox: {
        async insertIfNew(event: InboxEvent, pending: Restriction | null) {
          try {
            await atStep();
            return await inbox.insertIfNew(event, pending);
          } catch {
            return "duplicate";
          }
        },
        ensurePending: async (eventId: string, delivered: Restriction | null) => {
          if (inbox.get(eventId)) await inbox.ensurePending(eventId, delivered);
        },
      },
    }),
  ],
  [
    "remembers a refund as booked before it is in the books",
    "nothing is lost and nothing happens twice, wherever the process dies",
    (parts, atStep) =>
      breaking(parts, BOOKED, async (command) => {
        const { finished } = insidesOf(parts);
        if (finished.has(command.commandId)) return parts.orders.apply(command);
        finished.set(command.commandId, { command });
        await atStep();
        finished.delete(command.commandId);
        return parts.orders.apply(command);
      }),
  ],
  [
    "finishes an event before its bookkeeping is applied",
    "nothing is lost and nothing happens twice, wherever the process dies",
    ({ inbox, orders }, atStep) => ({
      orders: {
        async apply(command: OrderCommand) {
          if (command.kind === "mark_paid") {
            const row = inbox.get(command.eventId);
            if (row?.event.handled) {
              await inbox.complete({ event: row.event, lane: "standard", attempt: row.attempt }, { status: "processed" });
              await atStep();
            }
          }
          return orders.apply(command);
        },
      },
    }),
  ],
];

const caseNamed = (start: string) => {
  const found = STRIPE_PORT_CONFORMANCE.filter(({ name }) => name.startsWith(start));
  if (found.length !== 1 || !found[0]) throw new Error(`${found.length} cases start with "${start}"`);
  return found[0];
};

describe("an adapter that", () => {
  it.each(MISTAKES)("%s fails the kit", async (_, caughtBy, breakage) => {
    // An assertion of the kit, and not an accident in the broken version itself.
    const failure = { name: "AssertionError" };
    const inTime = { deadlineMs: 1_000 };
    await expect(caseNamed(caughtBy).run(inMemoryStore(breakage), inTime)).rejects.toMatchObject(failure);
  });

  it("covers every case of the kit with at least one mistake", () => {
    const caught = new Set(MISTAKES.map(([, caughtBy]) => caseNamed(caughtBy).name));
    expect(STRIPE_PORT_CONFORMANCE.map(({ name }) => name).filter((name) => !caught.has(name))).toEqual([]);
  });

  it("fails when it never says where a worker can die", async () => {
    const open = inMemoryStore();
    const silent = async (): Promise<StripeStore> => {
      const store = await open();
      return { ...store, worker: () => store.worker() };
    };
    const names = ["nobody ever sees", "a worker that dies while it stores", "nothing is lost and nothing happens twice, wherever"];
    for (const name of names) await expect(caseNamed(name).run(silent)).rejects.toThrow(/atStep/);
  });
});

describe("a case does not wait for ever", () => {
  const never = () => new Promise<never>(() => undefined);
  /** The working ports with other functions of the store itself. `open` counts the calls that have not ended. */
  function hanging(breakage: Breakage, overrides: Partial<StripeStore> = {}) {
    const calls = { open: 0, closed: 0 };
    const open = inMemoryStore((parts, atStep) => {
      const broken = breakage(parts, atStep);
      const counted = (port: object = {}) =>
        Object.fromEntries(
          Object.entries(port as Record<string, (...args: unknown[]) => Promise<unknown>>).map(([name, method]) => [
            name,
            async (...args: unknown[]) => {
              calls.open += 1;
              return method(...args).finally(() => (calls.open -= 1));
            },
          ]),
        );
      return { inbox: counted(broken.inbox), orders: counted(broken.orders) };
    });
    const store = async (): Promise<StripeStore> => {
      const close = async () => void (calls.closed += 1);
      return { ...(await open()), close, ...overrides };
    };
    return { calls, store };
  }
  const storing: Breakage = ({ inbox }, atStep) => ({
    inbox: {
      async insertIfNew(event: InboxEvent, pending: Restriction | null) {
        await atStep();
        return inbox.insertIfNew(event, pending);
      },
    },
  });

  it("for the store to open, and closes one that opens too late", async () => {
    const { calls, store } = hanging(() => ({}));
    const late = (then: () => Promise<StripeStore>) => () =>
      new Promise<StripeStore>((resolve) => setTimeout(() => resolve(then()), 200));
    let failed = false;
    const failing = late(async () => {
      failed = true;
      throw new Error("the database is gone");
    });
    // Vitest would report the late failure if nobody took it.
    for (const [open, closed] of [[never, 0], [failing, 0], [late(store), 1]] as const) {
      const run = caseNamed("a claim takes no more").run(open, { deadlineMs: 100 });
      await expect(run).rejects.toThrow("nothing happened for 100 ms, in open");
      await expect.poll(() => calls.closed).toBe(closed);
    }
    expect(failed).toBe(true);
  });

  it("for a look at the store, and lets go of the worker that is held up for it", async () => {
    let looks = 0;
    // The second look comes in the middle of the write.
    const { calls, store } = hanging(storing, { holds: () => (++looks === 2 ? never() : Promise.resolve([])) });
    const run = caseNamed("nobody ever sees an event").run(store, { deadlineMs: 100 });
    await expect(run).rejects.toThrow("nothing happened for 100 ms, in insertIfNew and holds");
    await expect.poll(() => calls).toEqual({ open: 0, closed: 1 });
  });

  it("for a worker that waits for another one after both had their turn", async () => {
    const { calls, store } = hanging((parts) => {
      const locks = parts as Parts & { locked?: boolean };
      return breaking(parts, ["mark_paid"], async (command) => {
        // The first one never lets go of its lock.
        if (locks.locked) return never();
        locks.locked = true;
        return parts.orders.apply(command);
      });
    });
    const run = caseNamed("two orders with one charge").run(store, { deadlineMs: 100 });
    await expect(run).rejects.toThrow("nothing happened for 100 ms, in mark_paid");
    expect(calls.closed).toBe(1);
  });

  it("for one that asks again and again", async () => {
    const { store } = hanging((_, atStep) => ({
      inbox: {
        async claim() {
          for (;;) await atStep();
        },
      },
    }));
    await expect(caseNamed("a claim takes no more").run(store)).rejects.toThrow("no end after 5000 steps, in claim");
  });

  it.each([
    ["a claim takes no more", /^\d+ leases for 5 events, and none has run out$/],
    ["a dispute that was won", /^no end after 5000 calls, in /],
  ])("for claims that bring the same lease again and again: %s", async (name, failure) => {
    const { store } = hanging((parts) => {
      let same: ClaimedEvent[] = [];
      return {
        inbox: {
          async claim(request: Parameters<typeof parts.inbox.claim>[0]) {
            const batch = await parts.inbox.claim(request);
            return batch.length > 0 ? (same = batch) : same;
          },
        },
      };
    });
    await expect(caseNamed(name).run(store)).rejects.toThrow(failure);
  });

  it("for the store to close, and still says what went wrong before that", async () => {
    const { store } = hanging(storing, { close: never });
    const name = "a claim takes no more than its limit";
    await expect(caseNamed(name).run(store, { deadlineMs: 100 })).rejects.toThrow("nothing happened for 100 ms, in close");
    const { store: broken } = hanging(() => ({ inbox: { claim: async () => [] } }), { close: never });
    await expect(caseNamed(name).run(broken, { deadlineMs: 100 })).rejects.toThrow(/0 !== 5/);
  });

  it("but gives every single call its time", async () => {
    // Each call takes a third of the deadline. The refund that gets through beside a payment has five.
    const slow = <T extends object>(port: T): T =>
      new Proxy(port, {
        get: (target, name) => async (...args: unknown[]) => {
          await new Promise((resolve) => setTimeout(resolve, 100));
          return (Reflect.get(target, name) as (...args: unknown[]) => unknown).apply(target, args);
        },
      });
    const open = inMemoryStore();
    const store = async (): Promise<StripeStore> => {
      const opened = await open();
      return {
        ...opened,
        async worker(atStep) {
          const { inbox, orders } = await opened.worker(atStep);
          return { inbox: slow(inbox), orders: slow(orders) };
        },
      };
    };
    await caseNamed("a withdrawal does not wait for a payment").run(store, { deadlineMs: 300 });
  });
});
