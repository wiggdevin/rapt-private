import type { Buyer } from "./buyer.js";
import { createHash } from "node:crypto";
import type { CheckoutAttempt, CreateCheckoutSessionParams, StripeCheckoutSession } from "./checkout.js";
import {
  disputeSupersedes,
  paymentConflict,
  refundFits,
  refundsExceed,
  refundSupersedes,
  type AccountingCommand,
  type MarkPaidCommand,
  type MarkPaymentFailedCommand,
  type OrderCommand,
  type ReviewReason,
} from "./commands.js";
import { isChargeable } from "./config.js";
import type { HandledEvent, InboxEvent, InboxLane, Money } from "./events.js";
import { StripeApiError, type FailureCode } from "./failures.js";
import type {
  CheckoutOrder,
  ClaimedEvent,
  Clock,
  CommandResult,
  InboxOutcome,
  OrderCommands,
  RejectionReason,
  StripeApi,
  WebhookInbox,
} from "./ports.js";
import {
  contradicts,
  restrictionOf,
  samePayment,
  sameRestriction,
  type HoldKind,
  type PaymentReference,
  type Restriction,
} from "./restrictions.js";

/** In-memory ports for tests and local development. Nothing here is durable. */

const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

export class ManualClock implements Clock {
  private ms: number;
  constructor(start: Date) {
    this.ms = start.getTime();
  }
  now(): Date {
    return new Date(this.ms);
  }
  advance(ms: number): void {
    this.ms += ms;
  }
}

/**
 * Both kinds of restriction. The inbox writes the pending ones, the commands port the permanent
 * ones, and the "may play" read needs both, so the two ports must be given the same instance.
 */
export class InMemoryRestrictions {
  private readonly pending = new Map<string, Restriction>();
  private readonly permanent = new Map<string, Restriction>();

  /** An event has one, and the first one stays. Replacing it could take the hold off its payment. */
  addPending(restriction: Restriction): void {
    if (!this.hasPending(restriction.eventId)) this.pending.set(restriction.eventId, copy(restriction));
  }
  hasPending(eventId: string): boolean {
    return this.pending.has(eventId);
  }
  dropPending(eventId: string): void {
    this.pending.delete(eventId);
  }
  /** The first one stays here too, even if it names the wrong payment. Then that card is off as well. */
  addPermanent(restriction: Restriction): void {
    if (!this.permanent.has(restriction.eventId)) this.permanent.set(restriction.eventId, copy(restriction));
  }
  /** If this one is in, for the same payment. One of the same event for another payment does not count. */
  isPermanent(restriction: Restriction): boolean {
    const found = this.permanent.get(restriction.eventId);
    return found !== undefined && sameRestriction(found, restriction);
  }
  /** Why a payment's card is off. Empty if nothing holds it. */
  holdsOn(payment: PaymentReference, stage: "pending" | "permanent" | "either" = "either"): HoldKind[] {
    const found = [
      ...(stage === "permanent" ? [] : this.pending.values()),
      ...(stage === "pending" ? [] : this.permanent.values()),
    ].filter((restriction) => samePayment(restriction, payment));
    return [...new Set(found.map(({ hold }) => hold))].sort();
  }
}

export interface InboxRow {
  event: InboxEvent;
  /** The lane it is in now. Null for a type we do not act on. */
  lane: InboxLane | null;
  status: "waiting" | "leased" | "ignored" | InboxOutcome["status"];
  attempt: number;
  /** When a waiting event may be claimed, or a lease runs out. */
  dueAtMs: number;
  /** Why it needs review, or what went wrong last. */
  note: ReviewReason | FailureCode | null;
  /** Set with `needs_review`, so a queue can show inquiries first. */
  hold: HoldKind | null;
}

/** The restriction the stored event calls for. */
const neededBy = ({ event }: InboxRow): Restriction | null => (event.handled ? restrictionOf(event) : null);

export class InMemoryWebhookInbox implements WebhookInbox {
  private readonly rows = new Map<string, InboxRow>();

  constructor(
    private readonly clock: Clock,
    private readonly restrictions: InMemoryRestrictions,
  ) {}

  async insertIfNew(event: InboxEvent, pending: Restriction | null): Promise<"inserted" | "duplicate"> {
    if (this.rows.has(event.eventId)) return "duplicate";
    const row: InboxRow = {
      event: copy(event),
      lane: event.handled ? event.lane : null,
      status: event.handled ? "waiting" : "ignored",
      attempt: 0,
      dueAtMs: this.nowMs(),
      note: null,
      hold: null,
    };
    // Everything that can fail on its own is done. Now both are written, or neither.
    const { eventId } = row.event;
    const hadPending = this.restrictions.hasPending(eventId);
    try {
      if (pending) this.restrictions.addPending(pending);
      this.rows.set(eventId, row);
    } catch (error) {
      this.rows.delete(eventId);
      if (!hadPending) this.restrictions.dropPending(eventId);
      throw error;
    }
    return "inserted";
  }

  async ensurePending(eventId: string, delivered: Restriction | null): Promise<void> {
    const row = this.rows.get(eventId);
    if (!row) throw new Error("event is not stored");
    const needed = neededBy(row) ?? delivered;
    if (needed && !this.restrictions.isPermanent(needed)) this.restrictions.addPending(needed);
  }

  async claim(request: { lane: InboxLane; limit: number; leaseMs: number }): Promise<ClaimedEvent[]> {
    const nowMs = this.nowMs();
    const due = [...this.rows.values()]
      .filter(({ lane, status, dueAtMs }) => {
        return lane === request.lane && (status === "waiting" || status === "leased") && dueAtMs <= nowMs;
      })
      // The sort is stable and a Map keeps insertion order, so a tie goes to the event stored first.
      .sort((a, b) => a.dueAtMs - b.dueAtMs)
      .slice(0, request.limit);
    return due.map((row) => {
      row.status = "leased";
      row.attempt += 1;
      row.dueAtMs = nowMs + request.leaseMs;
      return { event: copy(row.event as HandledEvent), lane: request.lane, attempt: row.attempt };
    });
  }

  async moveToAccounting(claimed: ClaimedEvent): Promise<boolean> {
    const row = this.leasedRow(claimed);
    if (!row) return false;
    const dueAtMs = this.nowMs();
    // From the row, not from `claimed`: what the worker was given may name another payment.
    const needed = neededBy(row);
    if (needed) {
      if (!this.restrictions.isPermanent(needed)) return false;
      this.restrictions.dropPending(needed.eventId);
    }
    // If the row calls for none, a pending one came from a later delivery. Nothing replaces it, so it stays.
    row.lane = "accounting";
    row.status = "waiting";
    row.dueAtMs = dueAtMs;
    row.note = null;
    return true;
  }

  async complete(claimed: ClaimedEvent, outcome: InboxOutcome): Promise<boolean> {
    const row = this.leasedRow(claimed);
    if (!row) return false;
    row.status = outcome.status;
    row.note = outcome.status === "needs_review" ? outcome.reason : null;
    row.hold = outcome.status === "needs_review" ? outcome.hold : null;
    return true;
  }

  async release(claimed: ClaimedEvent, retry: { delayMs: number; failure: FailureCode }): Promise<boolean> {
    const row = this.leasedRow(claimed);
    if (!row) return false;
    row.status = "waiting";
    row.dueAtMs = this.nowMs() + retry.delayMs;
    row.note = retry.failure;
    return true;
  }

  /** For assertions and local inspection. */
  get(eventId: string): InboxRow | undefined {
    const row = this.rows.get(eventId);
    return row && copy(row);
  }
  all(): InboxRow[] {
    return [...this.rows.values()].map(copy);
  }

  private nowMs(): number {
    return this.clock.now().getTime();
  }
  private leasedRow({ event, attempt }: ClaimedEvent): InboxRow | null {
    const row = this.rows.get(event.eventId);
    return row?.status === "leased" && row.attempt === attempt && row.dueAtMs > this.nowMs() ? row : null;
  }
}

export interface InMemoryOrder {
  orderId: string;
  createdAt: Date;
  lines: CheckoutOrder["lines"];
  total: Money;
}

/** The books for one payment of one order. */
export interface PaymentRecord {
  orderId: string;
  paymentIntentId: string;
  chargeId: string;
  paid: Money;
  refundedTotal: Money | null;
  fullyRefunded: boolean;
  refunds: Record<string, { status: string; occurredAt: number; amount: Money }>;
  disputes: Record<string, { status: string; occurredAt: number; amount: Money; reason: string }>;
}

interface OrderState {
  order: InMemoryOrder;
  status: "pending_payment" | "paid" | "payment_failed" | "closed";
  checkoutRequest: CreateCheckoutSessionParams | null;
  checkoutSession: StripeCheckoutSession | null;
  payment: PaymentRecord | null;
  buyer: Buyer | null;
}

export class InMemoryOrderCommands implements OrderCommands {
  private readonly orders = new Map<string, OrderState>();
  /** Refunds and disputes whose payment is not known yet. */
  private aside: AccountingCommand[] = [];
  /** Each finished command, and the review it asked for, so a repeat after a crash asks again. */
  private readonly finished = new Map<string, { command: OrderCommand; review: RejectionReason | undefined }>();
  /** Every command that had an effect, in order. */
  readonly applied: OrderCommand[] = [];

  constructor(private readonly restrictions: InMemoryRestrictions) {}

  /** Adds an order, or changes the stored one, as a price correction would. */
  addOrder(order: InMemoryOrder): void {
    const existing = this.orders.get(order.orderId);
    if (existing) existing.order = order;
    else this.orders.set(order.orderId, {
      order,
      status: "pending_payment",
      checkoutRequest: null,
      checkoutSession: null,
      payment: null,
      buyer: null,
    });
  }

  /** Stands for an order that was canceled or whose deletion has started. */
  closeOrder(orderId: string): void {
    const state = this.orders.get(orderId);
    if (state) state.status = "closed";
  }

  async getCheckoutOrder(orderId: string): Promise<CheckoutOrder | null> {
    const state = this.orders.get(orderId);
    if (!state) return null;
    return { ...state.order, payable: state.status === "pending_payment", checkout: this.attemptOf(state) };
  }

  async saveCheckoutRequest(request: CreateCheckoutSessionParams): Promise<CheckoutAttempt> {
    const state = this.orders.get(request.orderId);
    if (!state) throw new Error("unknown order");
    state.checkoutRequest ??= copy(request);
    return { request: copy(state.checkoutRequest), session: copy(state.checkoutSession) };
  }

  async saveCheckoutSession(orderId: string, session: StripeCheckoutSession): Promise<boolean> {
    const state = this.orders.get(orderId);
    if (!state || this.sessionConflict(state, session.id)) return false;
    state.checkoutSession = copy(session);
    return true;
  }

  async mayPlayOrPrint(orderId: string): Promise<boolean> {
    const state = this.orders.get(orderId);
    if (state?.status !== "paid" || !state.payment) return false;
    return this.restrictions.holdsOn(state.payment).length === 0;
  }

  async apply(command: OrderCommand, buyer?: Buyer): Promise<CommandResult> {
    const before = this.finished.get(command.commandId);
    if (before) {
      const { command: applied, review } = before;
      const conflict =
        applied.kind === "mark_paid" && command.kind === "mark_paid" ? paymentConflict(applied, command) : null;
      return conflict ? reject(conflict) : withReview("duplicate", review);
    }
    const result = this.run(command, buyer);
    if (result.outcome !== "rejected") {
      this.finished.set(command.commandId, { command: copy(command), review: result.review });
      if (result.outcome === "applied") this.applied.push(copy(command));
    }
    return result;
  }

  orderStatus(orderId: string): OrderState["status"] | null {
    return this.orders.get(orderId)?.status ?? null;
  }
  /** The books for an order's payment, or null while it has none. */
  payment(orderId: string): PaymentRecord | null {
    return copy(this.orders.get(orderId)?.payment ?? null);
  }
  /** Refunds and disputes that wait for their payment. */
  unmatched(): AccountingCommand[] {
    return copy(this.aside);
  }

  /** Who paid for an order, or null while nobody has. */
  buyer(orderId: string): Buyer | null {
    return copy(this.orders.get(orderId)?.buyer ?? null);
  }

  private run(command: OrderCommand, buyer?: Buyer): CommandResult {
    switch (command.kind) {
      case "mark_paid":
        return this.markPaid(command, buyer);
      case "mark_payment_failed":
        return this.markPaymentFailed(command);
      case "withdraw_playback": {
        const { eventId, paymentIntentId, chargeId, hold } = command;
        this.restrictions.addPermanent({ eventId, paymentIntentId, chargeId, hold });
        return { outcome: "applied" };
      }
      default:
        return this.record(command);
    }
  }

  private markPaid(command: MarkPaidCommand, buyer?: Buyer): CommandResult {
    const { orderId, checkoutSessionId, paymentIntentId, chargeId, amount } = command;
    const state = this.orders.get(orderId);
    if (!state) return reject("unknown_order");
    // The same payment has the same command id, so it never gets here.
    if (state.payment) return reject("paid_by_another_payment");
    if (state.status === "closed") return reject("order_closed");
    const conflict = this.wrongSession(state, checkoutSessionId);
    if (conflict) return reject(conflict);
    if (this.paymentOf(command)) return reject("payment_bound_to_another_order");
    const { total } = state.order;
    if (amount.currency !== total.currency) return reject("currency_mismatch");
    if (amount.amountMinor !== total.amountMinor) return reject("amount_mismatch");
    if (!isChargeable(amount)) return reject("amount_not_chargeable");

    state.status = "paid";
    const payment: PaymentRecord = {
      orderId,
      paymentIntentId,
      chargeId,
      paid: amount,
      refundedTotal: null,
      fullyRefunded: false,
      refunds: {},
      disputes: {},
    };
    state.payment = payment;
    state.buyer = copy(buyer ?? null);
    const named = this.aside.filter((entry) => samePayment(entry, command));
    const waiting = named.filter((entry) => !contradicts(entry, command));
    this.aside = this.aside.filter((entry) => !waiting.includes(entry));
    const leftOut = waiting.filter((entry) => this.record(entry).outcome === "rejected");
    if (waiting.length < named.length) return withReview("applied", "payment_reference_conflict");
    if (leftOut.length > 0) return withReview("applied", "refund_does_not_fit_payment");
    // Only now that all are in: on the way there, one that failed later can still count as paid out.
    return withReview("applied", this.overRefunded(payment) ?? (buyer && missingFrom(buyer)));
  }

  private markPaymentFailed({ orderId, checkoutSessionId }: MarkPaymentFailedCommand): CommandResult {
    const state = this.orders.get(orderId);
    if (!state) return reject("unknown_order");
    if (state.status === "paid") return reject("already_paid");
    const conflict = this.wrongSession(state, checkoutSessionId);
    // A closed order has nothing left to fail, even if it never had a session.
    if (state.status === "closed" && (conflict === null || conflict === "unknown_session")) return { outcome: "duplicate" };
    if (conflict) return reject(conflict);
    state.status = "payment_failed";
    return { outcome: "applied" };
  }

  private record(command: AccountingCommand): CommandResult {
    const payment = this.paymentOf(command);
    if (!payment) {
      this.aside.push(copy(command));
      return { outcome: "applied" };
    }
    if (contradicts(command, payment)) return reject("payment_reference_conflict");
    if (!refundFits(command, payment.paid)) return reject("refund_does_not_fit_payment");
    const { occurredAt } = command;
    switch (command.kind) {
      case "record_refund_total": {
        const { refundedTotal, fullyRefunded } = command;
        if (refundedTotal.amountMinor <= (payment.refundedTotal?.amountMinor ?? 0)) return { outcome: "duplicate" };
        payment.refundedTotal = refundedTotal;
        payment.fullyRefunded = fullyRefunded;
        return { outcome: "applied" };
      }
      case "record_refund": {
        const { refundId, status, amount } = command;
        if (!refundSupersedes(command, payment.refunds[refundId])) return { outcome: "duplicate" };
        payment.refunds[refundId] = { status, occurredAt, amount };
        return withReview("applied", status === "succeeded" ? this.overRefunded(payment) : undefined);
      }
      case "record_dispute": {
        const { disputeId, status, amount, reason } = command;
        if (!disputeSupersedes(command, payment.disputes[disputeId])) return { outcome: "duplicate" };
        payment.disputes[disputeId] = { status, occurredAt, amount, reason };
        return { outcome: "applied" };
      }
    }
  }

  private overRefunded({ refunds, paid }: PaymentRecord): RejectionReason | undefined {
    return refundsExceed(Object.values(refunds), paid) ? "refunds_exceed_payment" : undefined;
  }
  private attemptOf({ checkoutRequest, checkoutSession }: OrderState): CheckoutAttempt | null {
    return checkoutRequest && copy({ request: checkoutRequest, session: checkoutSession });
  }
  private paymentOf(reference: PaymentReference): PaymentRecord | null {
    for (const { payment } of this.orders.values()) {
      if (payment && samePayment(payment, reference)) return payment;
    }
    return null;
  }
  private sessionConflict(state: OrderState, sessionId: string): RejectionReason | null {
    if (state.checkoutSession && state.checkoutSession.id !== sessionId) return "order_bound_to_another_session";
    for (const other of this.orders.values()) {
      if (other !== state && other.checkoutSession?.id === sessionId) return "session_bound_to_another_order";
    }
    return null;
  }
  /** Only the session that was saved for an order may report on it. */
  private wrongSession(state: OrderState, sessionId: string): RejectionReason | null {
    return this.sessionConflict(state, sessionId) ?? (state.checkoutSession ? null : "unknown_session");
  }
}

const reject = (reason: RejectionReason): CommandResult => ({ outcome: "rejected", reason });
const withReview = (outcome: "applied" | "duplicate", review: RejectionReason | undefined): CommandResult =>
  review === undefined ? { outcome } : { outcome, review };

const missingFrom = ({ email, shipTo }: Buyer): RejectionReason | undefined =>
  email === null ? "buyer_email_unusable" : shipTo === null ? "shipping_address_unusable" : undefined;

/** Whoever pays on a `FakeStripeApi` page, unless the test says otherwise. */
export const FAKE_BUYER: Buyer = {
  email: "buyer@example.test",
  name: "Example Buyer",
  shipTo: {
    name: "Example Buyer", line1: "1 Example Street", line2: null, city: "Los Angeles", state: "CA",
    postalCode: "90001", country: "US",
  },
};

const fingerprint = (params: CreateCheckoutSessionParams): string =>
  createHash("sha256").update(JSON.stringify(params)).digest("hex");

/** Behaves as Stripe documents idempotency keys, including forgetting them after 24 hours. */
export class FakeStripeApi implements StripeApi {
  /** Requests are kept as a fingerprint, which is all it takes to tell two apart. */
  private readonly saved = new Map<
    string,
    { fingerprint: string; session: StripeCheckoutSession; savedAtMs: number }
  >();
  private readonly charges = new Map<string, string>();
  private readonly buyers = new Map<string, Buyer>();
  /** Every session created. A replayed request adds none. */
  readonly sessions: StripeCheckoutSession[] = [];
  /** Creates the session, then loses the reply. */
  loseNextReply = false;

  constructor(
    private readonly clock: Clock,
    private readonly livemode = false,
  ) {}

  /** Without this, the charge of `pi_100` is `ch_100`. */
  setCharge(paymentIntentId: string, chargeId: string): void {
    this.charges.set(paymentIntentId, chargeId);
  }

  /** Without this, `FAKE_BUYER` pays. */
  setBuyer(checkoutSessionId: string, buyer: Buyer): void {
    this.buyers.set(checkoutSessionId, copy(buyer));
  }

  async getBuyer(checkoutSessionId: string): Promise<Buyer> {
    return copy(this.buyers.get(checkoutSessionId) ?? FAKE_BUYER);
  }

  async getChargeId(paymentIntentId: string): Promise<string> {
    return this.charges.get(paymentIntentId) ?? paymentIntentId.replace(/^pi_/, "ch_");
  }

  async createCheckoutSession(params: CreateCheckoutSessionParams, key: string): Promise<StripeCheckoutSession> {
    const nowMs = this.clock.now().getTime();
    const previous = this.saved.get(key);
    if (previous && nowMs - previous.savedAtMs < 24 * 60 * 60 * 1000) {
      if (previous.fingerprint !== fingerprint(params)) throw new StripeApiError("idempotency_mismatch");
      return copy(previous.session);
    }

    const secondsOpen = params.expiresAt - nowMs / 1000;
    if (secondsOpen < 30 * 60 || secondsOpen > 24 * 60 * 60) throw new StripeApiError("rejected");
    const amountMinor = params.lines.reduce((sum, line) => sum + line.unitAmountMinor * line.quantity, 0);
    const total = { amountMinor, currency: params.currency };
    if (!isChargeable(total)) throw new StripeApiError("rejected");
    const id = `cs_test_fake${this.sessions.length + 1}`;
    const session: StripeCheckoutSession = {
      id,
      url: `https://checkout.stripe.com/c/pay/${id}`,
      total,
      expiresAt: params.expiresAt,
      livemode: this.livemode,
    };
    this.sessions.push(session);
    this.saved.set(key, { fingerprint: fingerprint(params), session, savedAtMs: nowMs });
    if (this.loseNextReply) {
      this.loseNextReply = false;
      throw new StripeApiError("unavailable");
    }
    return copy(session);
  }
}
