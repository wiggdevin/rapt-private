import type { HandledEvent } from "./events.js";

/** Why a card is off. An `inquiry` is a question from the bank. It can end without a chargeback. */
export type HoldKind = "refund" | "inquiry" | "dispute";

/** What ties a refund or dispute to a payment. Stripe allows either id to be missing. */
export interface PaymentReference {
  paymentIntentId: string | null;
  chargeId: string | null;
}

/** Takes a payment's card off. The event id says which refund or dispute did it. */
export interface Restriction extends PaymentReference {
  eventId: string;
  hold: HoldKind;
}

/** One shared id is enough. A missing id matches nothing. */
export function samePayment(a: PaymentReference, b: PaymentReference): boolean {
  return (
    (a.paymentIntentId !== null && a.paymentIntentId === b.paymentIntentId) ||
    (a.chargeId !== null && a.chargeId === b.chargeId)
  );
}

/**
 * Whether two references name different payments with either id. A refund or dispute that shares one
 * id with a payment and contradicts the other still holds the card, but does not go in the books.
 */
export function contradicts(a: PaymentReference, b: PaymentReference): boolean {
  return (
    (a.paymentIntentId !== null && b.paymentIntentId !== null && a.paymentIntentId !== b.paymentIntentId) ||
    (a.chargeId !== null && b.chargeId !== null && a.chargeId !== b.chargeId)
  );
}

/**
 * The same event and the same payment, both ids. Unlike in `samePayment`, two missing ids are equal
 * here, and one shared id is not enough: a restriction on less would no longer cover all of it.
 */
export function sameRestriction(a: Restriction, b: Restriction): boolean {
  return a.eventId === b.eventId && a.paymentIntentId === b.paymentIntentId && a.chargeId === b.chargeId;
}

function holdOf({ facts }: HandledEvent): HoldKind | null {
  if (facts.kind === "checkout_session") return null;
  if (facts.kind !== "dispute") return "refund";
  return facts.status?.startsWith("warning_") ? "inquiry" : "dispute";
}

/**
 * The restriction an event sets, whatever its status: a won dispute was a dispute, and a failed
 * refund was a refund. So it does not matter whether the event that opened it ever arrives. Null
 * for a payment event, and for a refund or dispute that names no payment.
 */
export function restrictionOf(event: HandledEvent): Restriction | null {
  const hold = holdOf(event);
  if (hold === null || event.facts.kind === "checkout_session") return null;
  const { paymentIntentId, chargeId } = event.facts;
  if (paymentIntentId === null && chargeId === null) return null;
  return { eventId: event.eventId, paymentIntentId, chargeId, hold };
}
