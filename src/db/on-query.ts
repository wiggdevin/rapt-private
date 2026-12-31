import type pg from "pg";

/**
 * Calls `onQuery` before every `client.query`, also for BEGIN, COMMIT and ROLLBACK. One call can hold several
 * statements, as the one that opens a transaction does. `onQuery` gets no text and no values.
 *
 * `onQuery` must be synchronous: nobody waits for a promise it returns, and one that rejects is an unhandled rejection.
 * It must not throw either: the query is then not sent, and fails as if the connection had been lost.
 */
export function watchQueries(client: pg.ClientBase, onQuery: (() => void) | undefined): void {
  if (!onQuery) return;
  const query = client.query.bind(client) as (...args: unknown[]) => Promise<unknown>;
  client.query = (async (...args: unknown[]) => {
    onQuery();
    return query(...args);
  }) as typeof client.query;
}
