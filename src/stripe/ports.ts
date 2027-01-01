import type { Buyer } from "./buyer.js";
import type { CheckoutAttempt, CreateCheckoutSessionParams, StripeCheckoutSession } from "./checkout.js";
import type { OrderCommand, ReviewReason } from "./commands.js";
import type { HandledEvent, InboxEvent, InboxLane, Money } from "./events.js";
import type { FailureCode } from "./failures.js";
import type { HoldKind, Restriction } from "./restrictions.js";

export interface Clock {
  now(): Date;
}
export const systemClock: Clock = { now: () => new Date() };

/** A claimed event. `attempt` is the fencing token: it goes up by one with every claim. */
export interface ClaimedEvent {
  event: HandledEvent;
  /** The lane it was claimed from. */
  lane: InboxLane;
  attempt: number;
}

export type InboxOutcome =
  | { status: "processed" }
  /** The commands ran as far as they should. A person has to look at the rest, inquiries first. */
  | { status: "needs_review"; reason: ReviewReason; hold: HoldKind | null };

/**
 * Durable store of verified events. An event is acknowledged to Stripe only after `insertIfNew`
 * has committed, so from then on this store is what guarantees it is handled.
 *
 * `moveToAccounting`, `complete` and `release` return false, and change nothing, unless the lease
 * is still held: same `attempt`, and not run out. A worker that finishes late has lost the event
 * even if nobody has claimed it since.
 */
export interface WebhookInbox {
  /**
   * Atomic on `eventId`, and atomic as a whole: a new event and its pending restriction are stored
   * together or not at all. From the moment this resolves, `mayPlayOrPrint` says no for that
   * payment. A duplicate changes nothing. An event with `handled: false` is stored as finished.
   */
  insertIfNew(event: InboxEvent, pending: Restriction | null): Promise<"inserted" | "duplicate">;
  /**
   * Makes sure that a stored event has its restriction, if it needs one. Called on every delivery of
   * every event, duplicates too, before the delivery is acknowledged. So if the restriction was ever
   * lost, the next delivery repairs it. Throw if the event is not stored.
   *
   * The stored event decides, not the delivery: set the pending restriction that `restrictionOf`
   * gives for the row. Only if the row calls for none, set the `delivered` one, if there is one. That
   * happens when an earlier release ignored the type, or when the stored event names no payment. Only
   * add, and never replace: if the event has a pending restriction, or its permanent one is in
   * (`sameRestriction`), change nothing.
   *
   * It can run at the same moment as `moveToAccounting`. If the row calls for a restriction, a repeat
   * during or after the handover must never leave a pending one behind: nobody would drop it, and the
   * card would stay off even after an owner has reinstated it. A `delivered` one is never handed over.
   * It stays until a person removes it.
   */
  ensurePending(eventId: string, delivered: Restriction | null): Promise<void>;
  /**
   * Leases up to `limit` events of one lane that are due, and raises their `attempt`. Earliest due
   * time first, then the order they were stored in. An event is due when it is new, when its retry
   * delay is over, or when its lease ran out, which is how a crashed worker's events come back.
   * Two callers never hold the same event at once.
   */
  claim(request: { lane: InboxLane; limit: number; leaseMs: number }): Promise<ClaimedEvent[]>;
  /**
   * Hands over from the `restricting` lane: drops the event's pending restriction and makes it due
   * now in the `accounting` lane, in one step. Called after `withdraw_playback` has committed the
   * permanent restriction, so there is no moment without one. Do not trust the caller on that, or
   * the event it hands in. Take the restriction that `restrictionOf` gives for the stored row. If the
   * permanent one is not in, or names another payment (`sameRestriction`), return false and change
   * nothing. If the row calls for none, just move it, and leave a pending restriction where it is.
   */
  moveToAccounting(claimed: ClaimedEvent): Promise<boolean>;
  /** Finishes an event. */
  complete(claimed: ClaimedEvent, outcome: InboxOutcome): Promise<boolean>;
  /** Makes an event due again after `delayMs`, in the same lane. */
  release(claimed: ClaimedEvent, retry: { delayMs: number; failure: FailureCode }): Promise<boolean>;
}

export type RejectionReason = Extract<
  ReviewReason,
  | "unknown_order"
  | "amount_not_chargeable"
  | "amount_mismatch"
  | "currency_mismatch"
  | "paid_by_another_payment"
  | "payment_bound_to_another_order"
  | "session_bound_to_another_order"
  | "order_bound_to_another_session"
  | "unknown_session"
  | "payment_has_another_charge"
  /** The order was canceled, or its deletion has started, before the buyer paid. */
  | "order_closed"
  | "already_paid"
  | "payment_reference_conflict"
  | "refund_does_not_fit_payment"
  | "refunds_exceed_payment"
  | "buyer_email_unusable"
  | "shipping_address_unusable"
>;

export type CommandResult =
  /** `review` is set when the effect is in place and a person still has to look at something. */
  | { outcome: "applied"; review?: RejectionReason }
  /** The effect was already in place. Repeats the `review` of the first time. */
  | { outcome: "duplicate"; review?: RejectionReason }
  /**
   * Nothing was changed, and as things are it never succeeds. Do not remember it: once a person has put
   * right what was wrong, the same command has to go through. `withdraw_playback` may not be rejected.
   */
  | { outcome: "rejected"; reason: RejectionReason };

export interface CheckoutOrder {
  orderId: string;
  /** Fixes when the checkout page closes, so it must never change. */
  createdAt: Date;
  /** False once the order is paid, failed, canceled or being deleted. */
  payable: boolean;
  /**
   * What the buyer sees and pays, shipping and tax included. Discounts are already taken off.
   * `description` is catalog text. It goes to Stripe, so never put a name or a message in it.
   */
  lines: { description: string; unitAmount: Money; quantity: number }[];
  total: Money;
  /** What `saveCheckoutRequest` and `saveCheckoutSession` stored. Null before the first try. */
  checkout: CheckoutAttempt | null;
}

export interface OrderCommands {
  /**
   * Applies one command atomically. Must hold:
   *
   * - The same command twice has one effect. An order is marked paid at most once.
   * - A `mark_paid` with a known command id is a duplicate only if it is the same payment in full.
   *   Keep the session, charge, amount and currency that were applied, and compare them with
   *   `paymentConflict`. If they differ, reject with the reason it gives.
   * - A payment intent, a charge and a checkout session each belong to one order for good, and an
   *   order to one of each. A command that says otherwise is rejected and changes neither order.
   *   Two of them at the same moment must not both pass.
   * - Only the session that `saveCheckoutSession` saved for an order may pay or fail it. If none was
   *   saved, that is `unknown_session`. The order id in the event is no proof: the buyer gets the
   *   address after the save, so nobody can have paid on a page of this order.
   * - `mark_paid` is applied only if the amount equals the order's own and is one we can charge
   *   (`isChargeable`), so a free order is never paid. It never reopens a canceled or deleting
   *   order: that is `order_closed`. On such an order `mark_payment_failed` is a duplicate, also if no
   *   session was ever saved for it.
   * - `withdraw_playback` is kept against the payment, by payment intent and by charge, so an order
   *   paid later by that payment never becomes playable. No command here undoes it.
   * - `mark_paid` and `withdraw_playback` for one payment can run at the same moment. The
   *   withdrawal must win, and must not wait for a lock that a payment or a grant can hold.
   * - A refund or dispute that names one payment by intent and another by charge (`contradicts`) goes
   *   in the books of neither: `payment_reference_conflict`. If it came first, it stays aside, and
   *   `mark_paid` of either payment reports the same in `review`, before anything else.
   * - A refund goes in the books only if it fits the payment (`refundFits`). If the payment is not
   *   known yet, keep the refund or dispute aside. `mark_paid` then checks and records it, and
   *   reports `refund_does_not_fit_payment` in `review` if it had to leave one out.
   * - If the successful refunds of a payment come to more than was paid (`refundsExceed`), record the
   *   refund and report `refunds_exceed_payment` in `review`. `mark_paid` does the same for refunds
   *   that came first, unless it already has a refund to report that does not fit.
   * - Two refunds of one payment at the same moment must not miss each other, and neither may a
   *   refund or dispute and the `mark_paid` of its payment. Or it stays aside for good.
   * - A status older than the one on record is dropped (`refundSupersedes`, `disputeSupersedes`),
   *   and a refund total only grows.
   *
   * `buyer` comes with a `mark_paid`. It is not part of the command, because commands are kept and compared, and it is
   * personal data. An order without a customer gets this one and the address in the same step as its payment. An order
   * that has a customer keeps it. If the buyer cannot be stored, the payment still counts: report
   * `buyer_email_unusable` or `shipping_address_unusable` in `review`, unless the money needs a look first.
   *
   * Throw if the command could not be applied yet. It is retried until it succeeds. End the work
   * before the processor's `callTimeoutMs`: the processor stops waiting, but cannot stop it.
   */
  apply(command: OrderCommand, buyer?: Buyer): Promise<CommandResult>;
  /**
   * "May play" and "may print": the order was paid, it has not been canceled since and its deletion
   * has not started, and no restriction, pending or permanent, names its payment intent or its
   * charge. Look at both kinds in one snapshot, or a restriction that is being handed over can be
   * missed. Ask each time, right before the card is played, a grant is published or a print is handed
   * over. Never store the answer.
   */
  mayPlayOrPrint(orderId: string): Promise<boolean>;
  /** The order as priced on the server, or null if there is none. */
  getCheckoutOrder(orderId: string): Promise<CheckoutOrder | null>;
  /** Saves the request before it is first sent. If the order already has one, that one is kept and returned. */
  saveCheckoutRequest(request: CreateCheckoutSessionParams): Promise<CheckoutAttempt>;
  /**
   * Saves the session Stripe opened and ties it to the order. Returns false, and changes nothing,
   * if the session belongs to another order or the order has another session.
   */
  saveCheckoutSession(orderId: string, session: StripeCheckoutSession): Promise<boolean>;
}

/** Every method throws a plain `Error` if the request cannot be built. */
export interface StripeApi {
  /** An unusable session raises CheckoutError("session_mismatch"). Stripe failures raise StripeApiError. */
  createCheckoutSession(params: CreateCheckoutSessionParams, idempotencyKey: string): Promise<StripeCheckoutSession>;
  /** The charge that paid a payment intent. Fails with `StripeApiError` if there is none yet. */
  getChargeId(paymentIntentId: string): Promise<string>;
  /** Who paid on a checkout page, and where the card goes. Never log or keep the answer outside the order. */
  getBuyer(checkoutSessionId: string): Promise<Buyer>;
}
