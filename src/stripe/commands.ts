import type { HandledEvent, HandledEventType, Money, StripeFacts } from "./events.js";
import { restrictionOf, type HoldKind, type PaymentReference } from "./restrictions.js";

interface CommandBase {
  /** Stable for the same effect, however often the event is delivered or processed. */
  commandId: string;
  eventId: string;
  /** When Stripe created the event, in Unix seconds. */
  occurredAt: number;
}

export interface MarkPaidCommand extends CommandBase {
  kind: "mark_paid";
  orderId: string;
  checkoutSessionId: string;
  paymentIntentId: string;
  /** Looked up at Stripe, because the session event does not have it. A dispute may name nothing else. */
  chargeId: string;
  amount: Money;
}
export interface MarkPaymentFailedCommand extends CommandBase {
  kind: "mark_payment_failed";
  orderId: string;
  checkoutSessionId: string;
}
/** Names the payment, not the order, so it can be applied before the order is known to be paid. */
export interface WithdrawPlaybackCommand extends CommandBase, PaymentReference {
  kind: "withdraw_playback";
  hold: HoldKind;
}
export interface RecordRefundTotalCommand extends CommandBase, PaymentReference {
  kind: "record_refund_total";
  /** What the charge was for. */
  charged: Money;
  refundedTotal: Money;
  fullyRefunded: boolean;
}
export interface RecordRefundCommand extends CommandBase, PaymentReference {
  kind: "record_refund";
  refundId: string;
  amount: Money;
  status: string;
}
export interface RecordDisputeCommand extends CommandBase, PaymentReference {
  kind: "record_dispute";
  disputeId: string;
  /** What the bank claims. It can be part of the payment, or in another currency. */
  amount: Money;
  status: string;
  reason: string;
}

export type AccountingCommand = RecordRefundTotalCommand | RecordRefundCommand | RecordDisputeCommand;
export type OrderCommand = MarkPaidCommand | MarkPaymentFailedCommand | WithdrawPlaybackCommand | AccountingCommand;
/** A `mark_paid` whose charge the processor still has to look up. */
export type PaymentToConfirm = Omit<MarkPaidCommand, "chargeId">;

/** Why a person has to look at an event. Nothing here is retried. */
export const REVIEW_REASONS = [
  // Money arrived and no order was marked paid.
  "paid_without_order_id",
  "paid_without_payment_intent",
  "no_payment_required",
  "amount_not_chargeable",
  "unknown_order",
  "amount_mismatch",
  "currency_mismatch",
  "paid_by_another_payment",
  "order_closed",
  // The event ties a payment or session to a second order, or an order to a second session.
  "payment_bound_to_another_order",
  "session_bound_to_another_order",
  "order_bound_to_another_session",
  // No session was saved for the order, so nothing but the event says that this one is the order's.
  "unknown_session",
  // The payment we already have for this order comes back with another charge.
  "payment_has_another_charge",
  // Stripe says a payment failed on an order that is already paid.
  "already_paid",
  // The type and the status do not go together, or the status is one we do not know.
  "unexpected_event_state",
  // A refund or dispute that names no payment. No card was taken off.
  "no_payment_reference",
  // It names only a charge. The card is off if that charge paid for an order.
  "missing_payment_intent",
  // The card is off, but the amounts or the status could not be read, so nothing was recorded.
  "unreadable_details",
  // Every card it names is off, but the refund or dispute has the intent of one payment and the charge
  // of another. Nobody knows whose it is, so it was not recorded. Can be on a payment event as well.
  "payment_reference_conflict",
  // The card is off, but this refund cannot belong to the payment, so it was not recorded. On a
  // payment event it is about refunds that came first. Then check their sum as well.
  "refund_does_not_fit_payment",
  // The card is off. Each refund was recorded, but together they come to more than was paid.
  "refunds_exceed_payment",
  // The card is off because the bank asked a question. It is not a chargeback yet.
  "inquiry_opened",
  // The buyer kept paying for the card, and playback is off. Only a person may turn it back on.
  "refund_did_not_complete",
  "dispute_closed_in_our_favour",
  // The order is paid, but nobody can be reached: Stripe has no email for it, or one we cannot use. The
  // customer and the address are missing. Both are in the payment in Stripe.
  "buyer_email_unusable",
  // The order is paid and has its customer, but no address to send the card to.
  "shipping_address_unusable",
  // The commands port gave a reason that is not on this list.
  "unrecognized_refusal",
] as const;
export type ReviewReason = (typeof REVIEW_REASONS)[number];

export interface EventPlan {
  /** Committed first, on its own, before anything else is tried. */
  withdraw: WithdrawPlaybackCommand | null;
  /** The bookkeeping, or the payment. */
  settle: PaymentToConfirm | MarkPaymentFailedCommand | AccountingCommand | null;
  /** One reason, the most pressing. The event in Stripe has the rest. */
  review: ReviewReason | null;
}

/**
 * Decides what an event means, from the event alone. It never looks at what arrived before, so
 * the commands are the same in any delivery order.
 */
export function planEvent(event: HandledEvent): EventPlan {
  const { facts } = event;
  return facts.kind === "checkout_session" ? planCheckoutSession(event, facts) : planRestriction(event, facts);
}

function baseFor(event: HandledEvent, kind: OrderCommand["kind"]): CommandBase {
  return { commandId: `${kind}/${event.eventId}`, eventId: event.eventId, occurredAt: event.createdAt };
}

type RestrictingFacts = Exclude<StripeFacts, { kind: "checkout_session" }>;

/** Every refund and dispute event takes the card off, whatever its status. A webhook never puts it back. */
function planRestriction(event: HandledEvent, facts: RestrictingFacts): EventPlan {
  const restriction = restrictionOf(event);
  if (!restriction) return { withdraw: null, settle: null, review: "no_payment_reference" };
  const { paymentIntentId, chargeId, hold } = restriction;
  const kind = "withdraw_playback";
  const withdraw: WithdrawPlaybackCommand = { ...baseFor(event, kind), kind, paymentIntentId, chargeId, hold };

  const recorded = planRecord(event, facts, { paymentIntentId, chargeId });
  if (typeof recorded === "string") return { withdraw, settle: null, review: recorded };
  return { withdraw, ...recorded, review: paymentIntentId === null ? "missing_payment_intent" : recorded.review };
}

/** `prevented` is only in API versions later than ours. */
const DISPUTE_CLOSED = new Set(["won", "lost", "warning_closed", "prevented"]);
const DISPUTE_CLOSED_IN_OUR_FAVOUR = new Set(["won", "warning_closed"]);
const REFUND_DID_NOT_COMPLETE = new Set(["failed", "canceled"]);

/** What to write in the books, or the reason nothing can be. */
function planRecord(
  event: HandledEvent,
  facts: RestrictingFacts,
  payment: PaymentReference,
): { settle: AccountingCommand; review: ReviewReason | null } | ReviewReason {
  if (facts.details === null) return "unreadable_details";
  switch (facts.kind) {
    case "charge_refunded": {
      const kind = "record_refund_total";
      return { settle: { ...baseFor(event, kind), kind, ...payment, ...facts.details }, review: null };
    }
    case "refund": {
      const failedEvent = event.type === "refund.failed";
      const status = facts.details.status ?? (failedEvent ? "failed" : "pending");
      if (failedEvent && status !== "failed") return "unexpected_event_state";
      const kind = "record_refund";
      return {
        settle: { ...baseFor(event, kind), kind, ...payment, ...facts.details, status },
        review: REFUND_DID_NOT_COMPLETE.has(status) ? "refund_did_not_complete" : null,
      };
    }
    case "dispute": {
      const { status } = facts;
      if (status === null) return "unreadable_details";
      const inOurFavour = DISPUTE_CLOSED_IN_OUR_FAVOUR.has(status);
      // A dispute can be lost the moment it is opened, but not won. An update can come at any time.
      if (event.type === "charge.dispute.created" && inOurFavour) return "unexpected_event_state";
      if (event.type === "charge.dispute.closed" && !DISPUTE_CLOSED.has(status)) return "unexpected_event_state";
      const kind = "record_dispute";
      const settle: AccountingCommand = { ...baseFor(event, kind), kind, ...payment, ...facts.details, status };
      if (inOurFavour) return { settle, review: "dispute_closed_in_our_favour" };
      return { settle, review: status.startsWith("warning_") ? "inquiry_opened" : null };
    }
  }
}

/** The only types that can lead to a payment. */
const PAID_EVENTS: ReadonlySet<string> = new Set<HandledEventType>([
  "checkout.session.completed",
  "checkout.session.async_payment_succeeded",
]);

function planCheckoutSession(
  event: HandledEvent,
  session: Extract<StripeFacts, { kind: "checkout_session" }>,
): EventPlan {
  const { orderId, sessionId, paymentIntentId, paymentStatus, amount } = session;
  const nothing: EventPlan = { withdraw: null, settle: null, review: null };
  const ask = (review: ReviewReason): EventPlan => ({ ...nothing, review });
  // Subscriptions and card set-ups are not card orders.
  if (session.mode === "subscription" || session.mode === "setup") return nothing;
  if (session.mode !== "payment") return ask("unexpected_event_state");

  if (event.type === "checkout.session.async_payment_failed") {
    if (paymentStatus !== "unpaid") return ask("unexpected_event_state");
    if (orderId === null) return nothing;
    const kind = "mark_payment_failed";
    return { ...nothing, settle: { ...baseFor(event, kind), kind, orderId, checkoutSessionId: sessionId } };
  }

  // Both types mean that the buyer is through. A session that says otherwise proves no payment.
  if (!PAID_EVENTS.has(event.type) || session.sessionStatus !== "complete") return ask("unexpected_event_state");
  // A delayed payment method completes the session first. The async event decides the outcome.
  if (paymentStatus === "unpaid" && event.type === "checkout.session.completed") return nothing;
  // Every order has a price, so a free session was not priced by us.
  if (paymentStatus === "no_payment_required") return ask("no_payment_required");
  if (paymentStatus !== "paid") return ask("unexpected_event_state");
  if (orderId === null) return ask("paid_without_order_id");
  if (paymentIntentId === null || amount === null) return ask("paid_without_payment_intent");
  return {
    ...nothing,
    settle: {
      // Not the event id: `completed` and `async_payment_succeeded` are the same payment.
      commandId: `mark_paid/${orderId}/${paymentIntentId}`,
      eventId: event.eventId,
      occurredAt: event.createdAt,
      kind: "mark_paid",
      orderId,
      checkoutSessionId: sessionId,
      paymentIntentId,
      amount,
    },
  };
}

/**
 * Compares a repeated `mark_paid` with the one that was applied under the same command id. Null if
 * they are the same payment. Otherwise it is not a repeat, and has to be rejected with this reason.
 */
export function paymentConflict(
  applied: MarkPaidCommand,
  repeat: MarkPaidCommand,
): Extract<
  ReviewReason,
  "order_bound_to_another_session" | "currency_mismatch" | "amount_mismatch" | "payment_has_another_charge"
> | null {
  if (repeat.checkoutSessionId !== applied.checkoutSessionId) return "order_bound_to_another_session";
  if (repeat.amount.currency !== applied.amount.currency) return "currency_mismatch";
  if (repeat.amount.amountMinor !== applied.amount.amountMinor) return "amount_mismatch";
  return repeat.chargeId === applied.chargeId ? null : "payment_has_another_charge";
}

/**
 * Whether a refund can belong to a payment: the same currency, more than nothing, and no more than
 * was paid. A total comes with its charge, which has to be for the whole payment. Not for disputes,
 * which may be in the bank's currency.
 */
export function refundFits(refund: AccountingCommand, paid: Money): boolean {
  if (refund.kind === "record_dispute") return true;
  const returned = refund.kind === "record_refund_total" ? refund.refundedTotal : refund.amount;
  if (returned.currency !== paid.currency) return false;
  if (returned.amountMinor <= 0 || returned.amountMinor > paid.amountMinor) return false;
  if (refund.kind === "record_refund") return true;
  if (refund.charged.currency !== paid.currency || refund.charged.amountMinor !== paid.amountMinor) return false;
  return refund.fullyRefunded === (returned.amountMinor === paid.amountMinor);
}

/**
 * Whether the successful refunds of one payment, one entry per refund id, come to more than was
 * paid. Leave out the totals from `record_refund_total`: they count the same money again.
 */
export function refundsExceed(refunds: Iterable<{ status: string; amount: Money }>, paid: Money): boolean {
  let returned = 0;
  for (const { status, amount } of refunds) if (status === "succeeded") returned += amount.amountMinor;
  return returned > paid.amountMinor;
}

const REFUND_RANK: Record<string, number> = { requires_action: 1, pending: 2, succeeded: 3, canceled: 4, failed: 5 };
const DISPUTE_RANK: Record<string, number> = { won: 1, warning_closed: 2, prevented: 3, lost: 4 };

interface StatusAt {
  status: string;
  occurredAt: number;
}

function supersedes(ranks: Record<string, number>, incoming: StatusAt, current: StatusAt | undefined): boolean {
  if (!current) return true;
  if (incoming.occurredAt !== current.occurredAt) return incoming.occurredAt > current.occurredAt;
  const lead = (ranks[incoming.status] ?? 0) - (ranks[current.status] ?? 0);
  // Any fixed rule will do for two statuses we do not know, as long as both orders end the same.
  return lead === 0 ? incoming.status > current.status : lead > 0;
}

/**
 * Whether a refund or dispute status should replace the one on record. Stripe does not deliver in
 * order and its event times have one-second precision, so a tie goes to the later stage, and
 * between two final ones to the one that is worse for us. Those cannot both be right, but one of
 * them says the money came back, and that event goes to a person, who reads the status in Stripe.
 * Only the books depend on this. Playback does not.
 */
export const refundSupersedes = (incoming: StatusAt, current: StatusAt | undefined): boolean =>
  supersedes(REFUND_RANK, incoming, current);
export const disputeSupersedes = (incoming: StatusAt, current: StatusAt | undefined): boolean =>
  supersedes(DISPUTE_RANK, incoming, current);
