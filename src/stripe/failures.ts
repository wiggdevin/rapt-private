import { z } from "zod";
import { PrintRejectedError } from "../print/vendor.js";
import type { Clock } from "./ports.js";

export type StripeApiErrorKind =
  /** Stripe reported an idempotency conflict. Check the original request before retrying. */
  | "idempotency_mismatch"
  /** Stripe explicitly refused the request. Only this kind can rule out an open checkout session. */
  | "rejected"
  /** The outcome is unknown. Repeat checkout only for the same order under the same key. */
  | "unavailable";

export class StripeApiError extends Error {
  override readonly name = "StripeApiError";
  readonly requestId?: string;
  constructor(readonly kind: StripeApiErrorKind, requestId?: string | null) {
    super(`Stripe request failed: ${kind}`);
    if (typeof requestId === "string" && /^req_[A-Za-z0-9]{1,64}$/.test(requestId)) this.requestId = requestId;
  }
}

/**
 * Everything we ever say about a failure in a port. A database or HTTP error can quote the row or
 * request it failed on, so its name, message and cause stay with the adapter, which may log them.
 */
export const FAILURE_CODES = [
  /** Anything that is not one of the others. */
  "port_failed",
  "call_timeout",
  "stripe_idempotency_mismatch",
  "stripe_rejected",
  "stripe_unavailable",
  "printer_rejected",
  /** The stored facts do not match what this release expects, or the event type they are stored under. */
  "stored_event_unreadable",
  /** The commands port turned a withdrawal away, which it never may. */
  "withdrawal_refused",
] as const;
export type FailureCode = (typeof FAILURE_CODES)[number];

/** A port failed. Holds a code from the fixed list and nothing the adapter said. */
export class PortError extends Error {
  override readonly name = "PortError";
  constructor(readonly code: FailureCode) {
    super(`A port failed: ${code}`);
  }
}

/** Looks at something an adapter threw. Looking can throw as well, and that says nothing we want to repeat. */
export function inspect<T>(look: () => T, otherwise: T): T {
  try {
    return look();
  } catch {
    return otherwise;
  }
}

/** Reads the kind through a fixed list, so an error that lies about its type still gives a known value. */
export function stripeErrorKindOf(error: unknown): StripeApiErrorKind {
  const kind = inspect(() => (error instanceof StripeApiError ? error.kind : null), null);
  return kind === "idempotency_mismatch" || kind === "rejected" ? kind : "unavailable";
}

/** The fixed code for anything thrown. A code that is not on the list becomes `port_failed`. */
export function failureCodeOf(error: unknown): FailureCode {
  return inspect((): FailureCode => {
    if (error instanceof PortError) return FAILURE_CODES.find((known) => known === error.code) ?? "port_failed";
    if (error instanceof StripeApiError) return `stripe_${stripeErrorKindOf(error)}`;
    return error instanceof PrintRejectedError ? "printer_rejected" : "port_failed";
  }, "port_failed");
}

/**
 * Every call to a port goes through here. Whatever the adapter throws, the caller gets a new
 * `PortError`. That includes one of our own error classes: an adapter can build those too, and put
 * anything in them. Read what the adapter returned in here as well, because reading it can throw.
 */
export async function acrossPort<T>(call: () => T | Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    throw new PortError(failureCodeOf(error));
  }
}

/** The same for a call that may hang. The caller stops waiting for it, but cannot stop it. */
export function callPort<T>(call: () => Promise<T>, timeoutMs: number): Promise<T> {
  return acrossPort(async () => {
    // Before the timer, so that a call that ends at the last moment is still in time.
    const work = call();
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new PortError("call_timeout")), timeoutMs);
    });
    try {
      return await Promise.race([work, timeout]);
    } finally {
      clearTimeout(timer);
    }
  });
}

/** The time in milliseconds. */
export function readClock(clock: Clock): Promise<number> {
  return acrossPort(() => z.number().parse(clock.now().getTime()));
}
