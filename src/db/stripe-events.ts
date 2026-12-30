import type { PlaneCDatabase, PlaneCTransaction } from "./client.js";
import { stripeEvents } from "./schema.js";

export interface StripeEventIdentity {
  eventId: string;
  type: string;
  objectId?: string;
  livemode: boolean;
  createdAt: Date;
}

/**
 * Applies a verified Stripe event exactly once. The event row and the effects commit together: a
 * concurrent duplicate waits on the primary key, then returns `duplicate`; if `apply` throws,
 * nothing is recorded and Stripe's retry runs it again. Pass `null` for an event type we do not
 * handle, which records it as `ignored`.
 *
 * `apply` can run again after a serialization failure, so it must only write to the database.
 */
export function runStripeEventOnce(
  database: PlaneCDatabase,
  event: StripeEventIdentity,
  apply: ((tx: PlaneCTransaction) => Promise<void>) | null,
): Promise<"processed" | "ignored" | "duplicate"> {
  const outcome = apply ? "processed" : "ignored";
  return database.withTransaction(async (tx) => {
    // Claimed first, so a duplicate does no work.
    const claimed = await tx
      .insert(stripeEvents)
      .values({
        eventId: event.eventId,
        type: event.type,
        objectId: event.objectId ?? null,
        livemode: event.livemode,
        stripeCreatedAt: event.createdAt,
        outcome,
      })
      .onConflictDoNothing({ target: stripeEvents.eventId })
      .returning({ id: stripeEvents.eventId });
    if (claimed.length === 0) return "duplicate";
    await apply?.(tx);
    return outcome;
  });
}
