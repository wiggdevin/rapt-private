import { and, eq, sql } from "drizzle-orm";
import type { PlaneCDatabase } from "./client.js";
import { stripeSweepCursor } from "./schema.js";

const ROW = eq(stripeSweepCursor.id, "events");

/** Every event that Stripe created before the cursor is in the inbox. Times are Unix seconds. */
export class PostgresSweepCursor {
  constructor(private readonly database: PlaneCDatabase) {}

  /** Null before the first run. */
  async read(): Promise<number | null> {
    const [row] = await this.database.db.select({ nextFrom: stripeSweepCursor.nextFrom }).from(stripeSweepCursor).where(ROW);
    return row?.nextFrom ?? null;
  }

  /**
   * After a run that finished. It moves only from what that run has read: if another run moved the cursor
   * back in the meantime, that one found a gap which this one may not have looked at.
   */
  async advance(read: number | null, nextFrom: number): Promise<void> {
    if (read === null) await this.database.db.insert(stripeSweepCursor).values({ nextFrom }).onConflictDoNothing();
    else await this.database.db.update(stripeSweepCursor).set({ nextFrom }).where(and(ROW, eq(stripeSweepCursor.nextFrom, read)));
  }

  /** After a run that did not finish. Never moves the cursor forward. */
  async holdAt(nextFrom: number): Promise<void> {
    await this.database.db.insert(stripeSweepCursor).values({ nextFrom }).onConflictDoUpdate({
      target: stripeSweepCursor.id,
      set: { nextFrom: sql`least(${stripeSweepCursor.nextFrom}, excluded.next_from)` },
    });
  }
}
