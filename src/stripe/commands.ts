import type { HandledEvent, Money, StripeFacts } from "./events.js";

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
  amount: Money;
}
export interface MarkPaymentFailedCommand extends CommandBase {
  kind: "mark_payment_failed";
  orderId: string;
  checkoutSessionId: string;
}
/** Names the payment, not the order, so it can be applied before the order is known to be paid. */
export interface WithdrawPlaybackCommand extends CommandBase {
  kind: "withdraw_playback";
  paymentIntentId: string;
  reason: "refund" | "dispute";
}
export interface RecordRefundTotalCommand extends CommandBase {
  kind: "record_refund_total";
  paymentIntentId: string;
  refundedTotal: Money;
  fullyRefunded: boolean;
}
export interface RecordRefundCommand extends CommandBase {
  kind: "record_refund";
  paymentIntentId: string;
  refundId: string;
  amount: Money;
  status: string;
}
export interface RecordDisputeCommand extends CommandBase {
  kind: "record_dispute";
  paymentIntentId: string;
  disputeId: string;
  amount: Money;
  status: string;
  reason: string;
}

export type OrderCommand =
  | MarkPaidCommand
  | MarkPaymentFailedCommand
  | WithdrawPlaybackCommand
  | RecordRefundTotalCommand
  | RecordRefundCommand
  | RecordDisputeCommand;

/** Why a person has to look at an event. Nothing here is retried. */
export type ReviewReason =
  // Money arrived and no order was marked paid.
  | "paid_without_order_id"
  | "paid_without_payment_intent"
  | "no_payment_required"
  | "unknown_order"
  | "amount_mismatch"
  | "currency_mismatch"
  | "paid_by_another_payment"
  | "order_closed"
  // Stripe says a payment failed on an order that is already paid.
  | "already_paid"
  // A refund or dispute we cannot tie to a payment.
  | "missing_payment_intent"
  // The buyer kept paying for the card, and playback is off. Only a person may turn it back on.
  | "refund_did_not_complete"
  | "dispute_closed_in_our_favour";

export interface CommandPlan {
  /** Issued in this order. Each one must succeed before the next is tried. */
  commands: OrderCommand[];
  review: ReviewReason | null;
}

const REFUND_DID_NOT_COMPLETE = new Set(["failed", "canceled"]);
const DISPUTE_CLOSED_IN_OUR_FAVOUR = new Set(["won", "warning_closed"]);

/**
 * Decides what an event means, from the event alone. It never looks at what arrived before, so
 * the commands are the same in any delivery order.
 */
export function planCommands(event: HandledEvent): CommandPlan {
  const { facts } = event;
  switch (facts.kind) {
    case "checkout_session":
      return planCheckoutSession(event, facts);
    case "charge_refunded":
      return planRestriction(event, facts, "refund", (paymentIntentId, base) => ({
        ...base("record_refund_total"),
        kind: "record_refund_total",
        paymentIntentId,
        refundedTotal: facts.refundedTotal,
        fullyRefunded: facts.fullyRefunded,
      }));
    case "refund":
      return planRestriction(
        event,
        facts,
        "refund",
        (paymentIntentId, base) => ({
          ...base("record_refund"),
          kind: "record_refund",
          paymentIntentId,
          refundId: facts.refundId,
          amount: facts.amount,
          status: facts.status,
        }),
        REFUND_DID_NOT_COMPLETE.has(facts.status) ? "refund_did_not_complete" : null,
      );
    case "dispute":
      return planRestriction(
        event,
        facts,
        "dispute",
        (paymentIntentId, base) => ({
          ...base("record_dispute"),
          kind: "record_dispute",
          paymentIntentId,
          disputeId: facts.disputeId,
          amount: facts.amount,
          status: facts.status,
          reason: facts.reason,
        }),
        DISPUTE_CLOSED_IN_OUR_FAVOUR.has(facts.status) ? "dispute_closed_in_our_favour" : null,
      );
  }
}

type BaseFor = (kind: OrderCommand["kind"]) => CommandBase;

function eventBase(event: HandledEvent): BaseFor {
  return (kind) => ({ commandId: `${kind}/${event.eventId}`, eventId: event.eventId, occurredAt: event.createdAt });
}

/**
 * Withdraws playback first, then keeps the books. `released` is set when the refund or dispute
 * ended with the buyer still paying: then nothing new is withdrawn and a person decides whether
 * to restore what was. A webhook never restores playback. Any status we do not recognise withdraws.
 */
function planRestriction(
  event: HandledEvent,
  facts: { paymentIntentId: string | null },
  reason: WithdrawPlaybackCommand["reason"],
  record: (paymentIntentId: string, base: BaseFor) => OrderCommand,
  released: ReviewReason | null = null,
): CommandPlan {
  const { paymentIntentId } = facts;
  if (paymentIntentId === null) return { commands: [], review: "missing_payment_intent" };
  const base = eventBase(event);
  const withdraw: WithdrawPlaybackCommand = {
    ...base("withdraw_playback"),
    kind: "withdraw_playback",
    paymentIntentId,
    reason,
  };
  const recorded = record(paymentIntentId, base);
  return { commands: released ? [recorded] : [withdraw, recorded], review: released };
}

function planCheckoutSession(
  event: HandledEvent,
  session: Extract<StripeFacts, { kind: "checkout_session" }>,
): CommandPlan {
  const { orderId, sessionId, paymentIntentId, amount } = session;
  const nothing: CommandPlan = { commands: [], review: null };
  // Subscriptions and card set-ups are not card orders.
  if (session.mode !== "payment") return nothing;

  if (event.type === "checkout.session.async_payment_failed") {
    if (orderId === null) return nothing;
    return {
      commands: [
        {
          ...eventBase(event)("mark_payment_failed"),
          kind: "mark_payment_failed",
          orderId,
          checkoutSessionId: sessionId,
        },
      ],
      review: null,
    };
  }

  // A delayed payment method completes the session first. The async event decides the outcome.
  if (session.paymentStatus === "unpaid") return nothing;
  // Every order has a price, so a free session was not priced by us.
  if (session.paymentStatus !== "paid") return { commands: [], review: "no_payment_required" };
  if (orderId === null) return { commands: [], review: "paid_without_order_id" };
  if (paymentIntentId === null || amount === null) return { commands: [], review: "paid_without_payment_intent" };
  return {
    commands: [
      {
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
    ],
    review: null,
  };
}

const REFUND_RANK: Record<string, number> = { requires_action: 0, pending: 1, succeeded: 2, failed: 3, canceled: 3 };
const DISPUTE_RANK: Record<string, number> = { won: 1, lost: 1, warning_closed: 1 };

interface StatusAt {
  status: string;
  occurredAt: number;
}

function supersedes(ranks: Record<string, number>, incoming: StatusAt, current: StatusAt | undefined): boolean {
  if (!current) return true;
  if (incoming.occurredAt !== current.occurredAt) return incoming.occurredAt > current.occurredAt;
  return (ranks[incoming.status] ?? 0) > (ranks[current.status] ?? 0);
}

/**
 * Whether a refund or dispute status should replace the one on record. Stripe does not deliver in
 * order and its event times have one-second precision, so a tie goes to the later stage. Only the
 * books depend on this. Playback does not.
 */
export const refundSupersedes = (incoming: StatusAt, current: StatusAt | undefined): boolean =>
  supersedes(REFUND_RANK, incoming, current);
export const disputeSupersedes = (incoming: StatusAt, current: StatusAt | undefined): boolean =>
  supersedes(DISPUTE_RANK, incoming, current);
