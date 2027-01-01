import { randomUUID } from "node:crypto";
import type { DurableDeletionStore, FenceRefusal, IdRefusal } from "./ports.js";

const RELEASE_TRIES = 3;

/** Waits before a release is tried again. `failures` counts from 1. */
export type PauseAfter = (failures: number) => Promise<void>;
export const pauseLonger: PauseAfter = (failures) => new Promise((resolve) => setTimeout(resolve, failures * 200));

/**
 * The store did not confirm the release of a promotion, so it may still hold the second sweep back. Another promotion does
 * not release it: call `store.releasePromotion(orderId, promotionId)` once the store answers again.
 */
export class PromotionReleaseError extends Error {
  constructor(
    readonly orderId: string,
    readonly promotionId: string,
    /** Whether the file was copied. Null if storage gave no answer. */
    readonly copied: boolean | null,
    /** What failed before the release: the registration or the copy. Undefined if neither did. */
    readonly operationError: unknown,
    options: ErrorOptions,
  ) {
    const copy = copied === null ? "may have been copied" : copied ? "was copied" : "was not copied";
    super(`The release of promotion ${promotionId} of order ${orderId} failed. The file ${copy}.`, options);
    this.name = "PromotionReleaseError";
  }
}

type PromotionStore = Pick<DurableDeletionStore, "registerPromotion" | "releasePromotion">;

/**
 * The only way to write under `orders/<order>/`. The file is registered with the deletion fence before `write` begins and
 * released when it has ended, so a deletion either refuses it or waits for it. `write` writes `finalKey` and nothing else,
 * and must end within `maxJobRuntimeSeconds` of the horizon, also when it fails.
 */
export async function writeFinalFile<T extends { copied: boolean }>(
  store: PromotionStore,
  { orderId, generation, finalKey }: { orderId: string; generation: number; finalKey: string },
  write: () => Promise<T>,
  pauseAfter: PauseAfter = pauseLonger,
): Promise<{ ok: true; result: T } | { ok: false; reason: FenceRefusal | IdRefusal }> {
  const promotionId = randomUUID();
  let copied: boolean | null = false;
  let operationError: unknown;
  // Inside the `try`: if the answer to the registration is lost, it may still have been stored.
  try {
    const registered = await store.registerPromotion({ orderId, generation, promotionId, finalKey });
    if (!registered.ok) return { ok: false, reason: registered.reason };
    copied = null;
    const result = await write();
    copied = result.copied;
    return { ok: true, result };
  } catch (error) {
    operationError = error;
    throw error;
  } finally {
    await release(store, orderId, promotionId, copied, operationError, pauseAfter);
  }
}

/** The same id each time, so it does not matter whether a try that failed was stored. */
async function release(
  store: PromotionStore, orderId: string, promotionId: string, copied: boolean | null, operationError: unknown, pauseAfter: PauseAfter,
): Promise<void> {
  for (let failures = 1; ; failures++) {
    try {
      return await store.releasePromotion(orderId, promotionId);
    } catch (cause) {
      if (failures === RELEASE_TRIES) throw new PromotionReleaseError(orderId, promotionId, copied, operationError, { cause });
    }
    await pauseAfter(failures);
  }
}
