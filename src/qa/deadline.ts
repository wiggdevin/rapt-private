export class QaDeadlineError extends Error {}

/**
 * Rejects at the deadline even if the work ignores the abort signal. A result that arrives late is
 * refused as well: work that blocks the event loop stops the timer from firing, so the elapsed time
 * is checked again on a monotonic clock before the result is accepted.
 */
export async function withQaDeadline<T>(ms: number, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const startedAt = performance.now();
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new QaDeadlineError());
      controller.abort();
    }, ms);
  });
  try {
    const value = await Promise.race([(async () => work(controller.signal))(), deadline]);
    if (performance.now() - startedAt >= ms) {
      controller.abort();
      throw new QaDeadlineError();
    }
    return value;
  } finally {
    clearTimeout(timer);
  }
}
