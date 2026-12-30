import type { CreateCheckoutSessionParams, StripeCheckoutSession } from "./checkout.js";
import type { OrderCommand } from "./commands.js";
import type { InboxEvent, HandledEvent, InboxLane, Money } from "./events.js";

export interface Clock {
  now(): Date;
}
export const systemClock: Clock = { now: () => new Date() };

/** A claimed event. `attempt` is the fencing token: it goes up by one with every claim. */
export interface ClaimedEvent {
  event: HandledEvent;
  attempt: number;
}

export type InboxOutcome =
  | { status: "processed" }
  /** The commands ran as far as they should. A person has to look at the rest. */
  | { status: "needs_review"; reason: string };

/**
 * Durable store of verified events. An event is acknowledged to Stripe only after `insertIfNew`
 * has committed, so from then on this store is what guarantees it is handled.
 */
export interface WebhookInbox {
  /** Atomic on `eventId`. An event with `handled: false` is stored as finished. */
  insertIfNew(event: InboxEvent): Promise<"inserted" | "duplicate">;
  /**
   * Leases up to `limit` waiting events of one lane, oldest first, and raises their `attempt`.
   * Includes events whose lease ran out, which is how a crashed worker's events come back.
   * Two callers never hold the same event at once.
   */
  claim(request: { lane: InboxLane; limit: number; leaseMs: number }): Promise<ClaimedEvent[]>;
  /** Finishes an event. Returns false, and changes nothing, unless `attempt` still holds the lease. */
  complete(claimed: ClaimedEvent, outcome: InboxOutcome): Promise<boolean>;
  /** Makes an event claimable again after `delayMs`. Same `attempt` rule as `complete`. */
  release(claimed: ClaimedEvent, retry: { delayMs: number; errorName: string }): Promise<boolean>;
}

export type RejectionReason =
  | "unknown_order"
  | "amount_mismatch"
  | "currency_mismatch"
  | "paid_by_another_payment"
  /** The order was canceled, or its deletion has started, before the buyer paid. */
  | "order_closed"
  | "already_paid";

export type CommandResult =
  | { outcome: "applied" }
  /** The effect was already in place. */
  | { outcome: "duplicate" }
  /** Will never succeed. Only `mark_paid` and `mark_payment_failed` may be rejected. */
  | { outcome: "rejected"; reason: RejectionReason };

export interface CheckoutOrder {
  orderId: string;
  /** Must never change: the session's expiry is derived from it. */
  createdAt: Date;
  /** False once the order is paid, failed, canceled or being deleted. */
  payable: boolean;
  /** What the buyer sees and pays, shipping and tax included. Discounts are already taken off. */
  lines: { description: string; unitAmount: Money; quantity: number }[];
  total: Money;
}

export interface OrderCommands {
  /**
   * Applies one command atomically. Must hold:
   *
   * - The same command twice has one effect. An order is marked paid at most once.
   * - `mark_paid` is applied only if the amount and currency equal the order's own. It never
   *   reopens a canceled or deleting order: that is `order_closed`.
   * - `withdraw_playback` is kept against the payment, so an order paid later by that payment
   *   never becomes playable and is never fulfilled. No command here undoes it.
   * - Refund and dispute commands are accepted for a payment that has no order, and may never
   *   have one.
   * - `mark_paid` and `withdraw_playback` for one payment can run at the same moment. The
   *   withdrawal must win, and must not wait for a lock that a payment or a grant can hold.
   * - A status older than the one on record is dropped (`refundSupersedes`, `disputeSupersedes`),
   *   and a refund total only grows.
   *
   * Throw if the command could not be applied yet. It is retried until it succeeds. End the work
   * before the processor's `callTimeoutMs`: the processor stops waiting, but cannot stop it.
   */
  apply(command: OrderCommand): Promise<CommandResult>;
  /** The order as priced on the server, or null if there is none. */
  getCheckoutOrder(orderId: string): Promise<CheckoutOrder | null>;
}

export type StripeApiErrorKind =
  /** The key was used before with different parameters. */
  | "idempotency_mismatch"
  /** Stripe refused the request. Sending it again will not help. */
  | "rejected"
  /** No answer, a rate limit, a 409 or a server error. Safe to repeat with the same key. */
  | "unavailable";

export class StripeApiError extends Error {
  override readonly name = "StripeApiError";
  constructor(readonly kind: StripeApiErrorKind) {
    super(`Stripe request failed: ${kind}`);
  }
}

export interface StripeApi {
  createCheckoutSession(params: CreateCheckoutSessionParams, idempotencyKey: string): Promise<StripeCheckoutSession>;
}
