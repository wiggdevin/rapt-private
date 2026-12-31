import type pg from "pg";

export interface QueryWatch {
  /**
   * Called before every query that goes to the server. A single statement on `db` is three: BEGIN, itself, COMMIT. It
   * gets no text and no values, and must not throw: the query would then fail as if the connection had been lost.
   */
  onQuery?: (() => void) | undefined;
  /**
   * @internal For tests of what a lost connection leaves behind. Awaited before every query goes out and again when its
   * reply is in. If it throws, the connection counts as lost at that moment: nothing more is sent on it, not even
   * ROLLBACK.
   */
  atStep?: (() => Promise<void>) | undefined;
}

/**
 * Watches every `client.query`, also BEGIN, COMMIT and ROLLBACK. One call can hold several statements, as the one that
 * opens a transaction does. Without a watch the client stays as it is.
 */
export function watchQueries(client: pg.ClientBase, { onQuery, atStep }: QueryWatch): void {
  if (!onQuery && !atStep) return;
  const query = client.query.bind(client) as (...args: unknown[]) => Promise<unknown>;
  client.query = (async (...args: unknown[]) => {
    onQuery?.();
    if (!atStep) return query(...args);
    await atStep();
    try {
      return await query(...args);
    } finally {
      await atStep();
    }
  }) as typeof client.query;
}
