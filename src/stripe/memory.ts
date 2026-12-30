import type { CreateCheckoutSessionParams, StripeCheckoutSession } from "./checkout.js";
import { disputeSupersedes, refundSupersedes, type MarkPaidCommand, type OrderCommand } from "./commands.js";
import type { HandledEvent, InboxEvent, InboxLane, Money } from "./events.js";
import {
  StripeApiError,
  type CheckoutOrder,
  type ClaimedEvent,
  type Clock,
  type CommandResult,
  type InboxOutcome,
  type OrderCommands,
  type StripeApi,
  type WebhookInbox,
} from "./ports.js";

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

export interface InboxRow {
  event: InboxEvent;
  status: "waiting" | "leased" | "ignored" | InboxOutcome["status"];
  attempt: number;
  /** When a waiting event may be claimed, or a lease runs out. */
  dueAtMs: number;
  /** Review reason, or the name of the last error. */
  note: string | null;
}

export class InMemoryWebhookInbox implements WebhookInbox {
  private readonly rows = new Map<string, InboxRow>();

  constructor(private readonly clock: Clock) {}

  async insertIfNew(event: InboxEvent): Promise<"inserted" | "duplicate"> {
    if (this.rows.has(event.eventId)) return "duplicate";
    this.rows.set(event.eventId, {
      event: copy(event),
      status: event.handled ? "waiting" : "ignored",
      attempt: 0,
      dueAtMs: this.clock.now().getTime(),
      note: null,
    });
    return "inserted";
  }

  async claim(request: { lane: InboxLane; limit: number; leaseMs: number }): Promise<ClaimedEvent[]> {
    const nowMs = this.clock.now().getTime();
    const claimed: ClaimedEvent[] = [];
    // A Map keeps insertion order, so this is oldest first.
    for (const row of this.rows.values()) {
      if (claimed.length >= request.limit) break;
      if (!row.event.handled || row.event.lane !== request.lane) continue;
      if ((row.status !== "waiting" && row.status !== "leased") || row.dueAtMs > nowMs) continue;
      row.status = "leased";
      row.attempt += 1;
      row.dueAtMs = nowMs + request.leaseMs;
      claimed.push({ event: copy<HandledEvent>(row.event), attempt: row.attempt });
    }
    return claimed;
  }

  async complete(claimed: ClaimedEvent, outcome: InboxOutcome): Promise<boolean> {
    const row = this.leasedRow(claimed);
    if (!row) return false;
    row.status = outcome.status;
    row.note = outcome.status === "needs_review" ? outcome.reason : null;
    return true;
  }

  async release(claimed: ClaimedEvent, retry: { delayMs: number; errorName: string }): Promise<boolean> {
    const row = this.leasedRow(claimed);
    if (!row) return false;
    row.status = "waiting";
    row.dueAtMs = this.clock.now().getTime() + retry.delayMs;
    row.note = retry.errorName;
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

  private leasedRow({ event, attempt }: ClaimedEvent): InboxRow | null {
    const row = this.rows.get(event.eventId);
    return row?.status === "leased" && row.attempt === attempt ? row : null;
  }
}

export interface InMemoryOrder {
  orderId: string;
  createdAt: Date;
  lines: CheckoutOrder["lines"];
  total: Money;
}

export interface PaymentRecord {
  /** Set by the first refund or dispute, and never cleared. */
  withdrawn: boolean;
  refundedMinor: number;
  fullyRefunded: boolean;
  refunds: Record<string, { status: string; occurredAt: number; amount: Money }>;
  disputes: Record<string, { status: string; occurredAt: number; amount: Money; reason: string }>;
}

interface OrderState {
  order: InMemoryOrder;
  status: "pending_payment" | "paid" | "payment_failed" | "closed";
  paymentIntentId: string | null;
}

export class InMemoryOrderCommands implements OrderCommands {
  private readonly orders = new Map<string, OrderState>();
  /** Keyed by payment, so a refund that arrives before its payment has somewhere to go. */
  private readonly payments = new Map<string, PaymentRecord>();
  private readonly appliedIds = new Set<string>();
  /** Every command that had an effect, in order. */
  readonly applied: OrderCommand[] = [];

  addOrder(order: InMemoryOrder): void {
    this.orders.set(order.orderId, { order, status: "pending_payment", paymentIntentId: null });
  }

  /** Stands for an order that was canceled or whose deletion has started. */
  closeOrder(orderId: string): void {
    const state = this.orders.get(orderId);
    if (state) state.status = "closed";
  }

  async getCheckoutOrder(orderId: string): Promise<CheckoutOrder | null> {
    const state = this.orders.get(orderId);
    return state ? { ...state.order, payable: state.status === "pending_payment" } : null;
  }

  async apply(command: OrderCommand): Promise<CommandResult> {
    if (this.appliedIds.has(command.commandId)) return { outcome: "duplicate" };
    const result = this.run(command);
    if (result.outcome !== "rejected") {
      this.appliedIds.add(command.commandId);
      if (result.outcome === "applied") this.applied.push(copy(command));
    }
    return result;
  }

  orderStatus(orderId: string): OrderState["status"] | null {
    return this.orders.get(orderId)?.status ?? null;
  }
  payment(paymentIntentId: string): PaymentRecord | null {
    const payment = this.payments.get(paymentIntentId);
    return payment ? copy(payment) : null;
  }
  /** Paid, and neither refunded nor disputed. Fulfilment has to pass the same check. */
  isPlayable(orderId: string): boolean {
    const state = this.orders.get(orderId);
    if (state?.status !== "paid" || state.paymentIntentId === null) return false;
    return !this.payments.get(state.paymentIntentId)?.withdrawn;
  }

  private run(command: OrderCommand): CommandResult {
    switch (command.kind) {
      case "mark_paid":
        return this.markPaid(command);
      case "mark_payment_failed": {
        const state = this.orders.get(command.orderId);
        if (!state) return { outcome: "rejected", reason: "unknown_order" };
        if (state.status === "paid") return { outcome: "rejected", reason: "already_paid" };
        if (state.status === "closed") return { outcome: "duplicate" };
        state.status = "payment_failed";
        return { outcome: "applied" };
      }
      case "withdraw_playback": {
        const payment = this.paymentFor(command.paymentIntentId);
        if (payment.withdrawn) return { outcome: "duplicate" };
        payment.withdrawn = true;
        return { outcome: "applied" };
      }
      case "record_refund_total": {
        const payment = this.paymentFor(command.paymentIntentId);
        payment.refundedMinor = Math.max(payment.refundedMinor, command.refundedTotal.amountMinor);
        payment.fullyRefunded ||= command.fullyRefunded;
        return { outcome: "applied" };
      }
      case "record_refund": {
        const { refunds } = this.paymentFor(command.paymentIntentId);
        if (!refundSupersedes(command, refunds[command.refundId])) return { outcome: "duplicate" };
        const { status, occurredAt, amount } = command;
        refunds[command.refundId] = { status, occurredAt, amount };
        return { outcome: "applied" };
      }
      case "record_dispute": {
        const { disputes } = this.paymentFor(command.paymentIntentId);
        if (!disputeSupersedes(command, disputes[command.disputeId])) return { outcome: "duplicate" };
        const { status, occurredAt, amount, reason } = command;
        disputes[command.disputeId] = { status, occurredAt, amount, reason };
        return { outcome: "applied" };
      }
    }
  }

  private markPaid(command: MarkPaidCommand): CommandResult {
    const state = this.orders.get(command.orderId);
    if (!state) return { outcome: "rejected", reason: "unknown_order" };
    // A repeat of the same payment has the same command id, so it never gets here.
    if (state.paymentIntentId !== null) return { outcome: "rejected", reason: "paid_by_another_payment" };
    if (state.status === "closed") return { outcome: "rejected", reason: "order_closed" };
    const { total } = state.order;
    if (command.amount.currency !== total.currency) return { outcome: "rejected", reason: "currency_mismatch" };
    if (command.amount.amountMinor !== total.amountMinor) return { outcome: "rejected", reason: "amount_mismatch" };
    state.status = "paid";
    state.paymentIntentId = command.paymentIntentId;
    return { outcome: "applied" };
  }

  private paymentFor(paymentIntentId: string): PaymentRecord {
    let payment = this.payments.get(paymentIntentId);
    if (!payment) {
      payment = { withdrawn: false, refundedMinor: 0, fullyRefunded: false, refunds: {}, disputes: {} };
      this.payments.set(paymentIntentId, payment);
    }
    return payment;
  }
}

/** Behaves as Stripe documents idempotency keys, including forgetting them after 24 hours. */
export class FakeStripeApi implements StripeApi {
  private readonly saved = new Map<string, { params: string; session: StripeCheckoutSession; savedAtMs: number }>();
  /** Every session created. A replayed request adds none. */
  readonly sessions: StripeCheckoutSession[] = [];
  /** Creates the session, then loses the reply. */
  loseNextReply = false;

  constructor(
    private readonly clock: Clock,
    private readonly livemode = false,
  ) {}

  async createCheckoutSession(params: CreateCheckoutSessionParams, key: string): Promise<StripeCheckoutSession> {
    const nowMs = this.clock.now().getTime();
    const serialised = JSON.stringify(params);
    const previous = this.saved.get(key);
    if (previous && nowMs - previous.savedAtMs < 24 * 60 * 60 * 1000) {
      if (previous.params !== serialised) throw new StripeApiError("idempotency_mismatch");
      return copy(previous.session);
    }

    const secondsOpen = params.expiresAt - nowMs / 1000;
    if (secondsOpen < 30 * 60 || secondsOpen > 24 * 60 * 60) throw new StripeApiError("rejected");
    const id = `cs_fake_${this.sessions.length + 1}`;
    const session: StripeCheckoutSession = {
      id,
      url: `https://checkout.stripe.com/c/pay/${id}`,
      total: {
        amountMinor: params.lines.reduce((sum, line) => sum + line.unitAmountMinor * line.quantity, 0),
        currency: params.currency,
      },
      expiresAt: params.expiresAt,
      livemode: this.livemode,
    };
    this.sessions.push(session);
    this.saved.set(key, { params: serialised, session, savedAtMs: nowMs });
    if (this.loseNextReply) {
      this.loseNextReply = false;
      throw new StripeApiError("unavailable");
    }
    return copy(session);
  }
}
