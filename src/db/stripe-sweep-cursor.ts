import { and, eq, sql } from "drizzle-orm";
import type { PlaneCDatabase } from "./client.js";
import { stripeSweepCursor } from "./schema.js";

const ROW = eq(stripeSweepCursor.id, "events");

/** Events created from `lostFrom` up to `lostBefore` that Stripe no longer lists. */
export interface LostPeriod {
  lostFrom: number;
  lostBefore: number;
}
export interface SweepPlace {
  nextFrom: number;
  /** Until somebody has looked it up and cleared it. */
  lost: LostPeriod | null;
}

/** Every event that Stripe created before the cursor is in the inbox, or in the lost period. Times are Unix seconds. */
export class PostgresSweepCursor {
  constructor(private readonly database: PlaneCDatabase) {}

  /** The time on the database's clock, which is not the worker's. */
  async now(): Promise<number> {
    const { rows } = await this.database.db.execute<{ now: string }>(sql`select floor(extract(epoch from clock_timestamp()))::text as now`);
    return Number(rows[0]?.now);
  }

  /** Null before the first run. */
  async read(): Promise<SweepPlace | null> {
    const { nextFrom, lostFrom, lostBefore } = stripeSweepCursor;
    const [row] = await this.database.db.select({ nextFrom, lostFrom, lostBefore }).from(stripeSweepCursor).where(ROW);
    if (!row) return null;
    const lost = row.lostFrom === null || row.lostBefore === null ? null : { lostFrom: row.lostFrom, lostBefore: row.lostBefore };
    return { nextFrom: row.nextFrom, lost };
  }

  /**
   * After a run that finished. It moves only from what that run has read: if another run moved the cursor
   * back in the meantime, that one found a gap which this one may not have looked at. A lost period goes in
   * with the same statement, because after it nothing else shows that it was ever missed.
   */
  async advance(read: number | null, nextFrom: number, lost: LostPeriod | null = null): Promise<void> {
    if (read === null) {
      await this.database.db.insert(stripeSweepCursor).values({ nextFrom, ...lost }).onConflictDoNothing();
      return;
    }
    const { lostFrom, lostBefore } = stripeSweepCursor;
    await this.database.db.update(stripeSweepCursor).set({
      nextFrom,
      ...(lost && { lostFrom: sql`least(${lostFrom}, ${lost.lostFrom})`, lostBefore: sql`greatest(${lostBefore}, ${lost.lostBefore})` }),
    }).where(and(ROW, eq(stripeSweepCursor.nextFrom, read)));
  }

  /** After a run that did not finish. Never moves the cursor forward. */
  async holdAt(nextFrom: number): Promise<void> {
    await this.database.db.insert(stripeSweepCursor).values({ nextFrom }).onConflictDoUpdate({
      target: stripeSweepCursor.id,
      set: { nextFrom: sql`least(${stripeSweepCursor.nextFrom}, excluded.next_from)` },
    });
  }
}
