import { describe, expect, it } from "vitest";
import {
  STRIPE_PORT_CONFORMANCE,
  type AtStep,
  type StripePorts,
  type StripeStore,
} from "../../src/stripe/conformance.js";
import {
  InMemoryOrderCommands,
  InMemoryRestrictions,
  InMemoryWebhookInbox,
  ManualClock,
  type ClaimedEvent,
  type CommandResult,
  type InboxEvent,
  type InboxLane,
  type InboxRow,
  type OrderCommand,
  type Restriction,
} from "../../src/stripe/index.js";
import { START } from "./support.js";

/** The in-memory ports do each thing in one go, so a worker can only die just before or just after. */
function stepped<T extends object>(port: T, atStep: AtStep): T {
  return new Proxy(port, {
    get(target, name) {
      const value: unknown = Reflect.get(target, name);
      if (typeof value !== "function") return value;
      return async (...args: unknown[]) => {
        await atStep();
        const result: unknown = await value.apply(target, args);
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
/** Replaces methods of the working ports. It runs once for every worker. */
type Breakage = (parts: Parts, atStep: AtStep) => { inbox?: object; orders?: object };

function inMemoryStore(breakage?: Breakage): () => Promise<StripeStore> {
  return async () => {
    const parts = new Parts();
    const { clock, restrictions, inbox, orders } = parts;
    return {
      async worker(atStep = async () => undefined): Promise<StripePorts> {
        const broken = breakage?.(parts, atStep) ?? {};
        return {
          inbox: stepped(Object.assign(Object.create(inbox) as typeof inbox, broken.inbox), atStep),
          orders: stepped(Object.assign(Object.create(orders) as typeof orders, broken.orders), atStep),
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
});

/** Not mistakes: the contract allows both, so every case has to pass them. */
const VARIANTS: [variant: string, Breakage][] = [
  [
    "answers not yet when two commands for one payment meet",
    (parts) => {
      const locks = parts as Parts & { busy?: boolean };
      return {
        orders: {
          async apply(command: OrderCommand) {
            // A withdrawal waits for nobody.
            if (command.kind === "withdraw_playback") return parts.orders.apply(command);
            if (locks.busy) throw new Error("not yet");
            locks.busy = true;
            try {
              await new Promise((resolve) => setImmediate(resolve));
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
];

describe.each(VARIANTS)("an adapter that %s passes", (_, variant) => {
  it.each(STRIPE_PORT_CONFORMANCE)("$name", ({ run }) => run(inMemoryStore(variant)), 30_000);
});

/** Plausible mistakes in an adapter, and the case that has to catch each one. */
const MISTAKES: [mistake: string, caughtBy: string, Breakage][] = [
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
      inbox: { ensurePending: async (pending: Restriction) => restrictions.addPending(pending) },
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
    "a handover in the middle of a repeat",
    ({ restrictions }, atStep) => ({
      inbox: {
        async ensurePending(pending: Restriction) {
          if (restrictions.isPermanent(pending.eventId)) return;
          await atStep();
          restrictions.addPending(pending);
        },
      },
    }),
  ],
  [
    "goes by the lane to see if a restriction is missing, and moves the event last",
    "a repeat in the middle of the handover",
    (parts, atStep) => ({
      inbox: {
        async ensurePending(pending: Restriction) {
          if (parts.row(pending.eventId).lane === "restricting") parts.restrictions.addPending(pending);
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
        ensurePending: async (pending: Restriction) => {
          if (pending.paymentIntentId) await inbox.ensurePending(pending);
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
          async ensurePending(pending: Restriction) {
            restrictions.addPending({ ...pending, eventId: pending.chargeId ?? "" });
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
            if ("status" in command && command.status === ending) permanent.clear();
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
      },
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
    await expect(caseNamed(caughtBy).run(inMemoryStore(breakage))).rejects.toMatchObject(failure);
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
