export type StripeApiErrorKind =
  /** The key was used before with different parameters. */
  | "idempotency_mismatch"
  /** Stripe read the request and refused it, so nothing was created. Sending it again will not help. */
  | "rejected"
  /** The outcome is not known: no answer, a rate limit, a 409, a refused key or a server error. Safe to repeat. */
  | "unavailable";

export class StripeApiError extends Error {
  override readonly name = "StripeApiError";
  constructor(readonly kind: StripeApiErrorKind) {
    super(`Stripe request failed: ${kind}`);
  }
}

/**
 * Everything we ever say about a failure in a port. A database or HTTP error can quote the row or
 * request it failed on, so its name, message and cause stay with the adapter, which may log them.
 */
export type FailureCode =
  | "port_failed"
  | "call_timeout"
  | "stripe_idempotency_mismatch"
  | "stripe_rejected"
  | "stripe_unavailable"
  /** The stored facts do not match what this release expects. */
  | "stored_event_unreadable"
  /** The commands port turned a withdrawal away, which it never may. */
  | "withdrawal_refused";

/** A failure found by this module itself. */
export class CodedFailure extends Error {
  override readonly name = "CodedFailure";
  constructor(readonly code: FailureCode) {
    super(code);
  }
}

/** Reads the kind through a fixed list, so an error that lies about its type still gives a known value. */
export function stripeErrorKindOf(error: unknown): StripeApiErrorKind {
  const kind = error instanceof StripeApiError ? error.kind : null;
  return kind === "idempotency_mismatch" || kind === "rejected" ? kind : "unavailable";
}

export function failureCodeOf(error: unknown): FailureCode {
  if (error instanceof CodedFailure) return error.code;
  if (error instanceof StripeApiError) return `stripe_${stripeErrorKindOf(error)}`;
  return "port_failed";
}
