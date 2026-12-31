import type pg from "pg";

/**
 * Calls `onQuery` before every `client.query`, also for BEGIN, COMMIT and ROLLBACK. One call can hold several
 * statements, as the one that opens a transaction does. `onQuery` gets no text and no values, and must not throw: the
 * query would then fail as if the connection had been lost.
 */
export function watchQueries(client: pg.ClientBase, onQuery: (() => void) | undefined): void {
  if (!onQuery) return;
  const query = client.query.bind(client) as (...args: unknown[]) => Promise<unknown>;
  client.query = (async (...args: unknown[]) => {
    onQuery();
    return query(...args);
  }) as typeof client.query;
}
