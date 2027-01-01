import { sql, type SQL } from "drizzle-orm";
import type { QaResolution } from "../qa/ports.js";
import { QA_REASONS, type QaReasonCode } from "../qa/reasons.js";
import type { PlaneCDatabase, PlaneCQueryable, PlaneCTransaction } from "./client.js";
import { mayPrint } from "./order-steps.js";
import { PostgresExceptionQueue } from "./qa-store.js";

/** The artwork of one card that waits for a person. */
export interface ArtworkReview {
  id: string;
  orderId: string;
  copyId: string;
  sku: string;
  /** 1 for the first drawing of this card. */
  revision: number;
  filename: string;
  reasons: { code: QaReasonCode; label: string; hint: string }[];
  /** False if one of the reasons can only end in `reject`. */
  mayApprove: boolean;
  waitingSince: string;
  /** Whoever looks at it now. Null again once their time is over. */
  claim: { mine: boolean; until: string } | null;
}

interface Row extends Record<string, unknown> {
  id: string; orderId: string; copyId: string; sku: string; revision: number; sha256: string; reasons: QaReasonCode[];
  waitingSince: string; claimedBy: string | null; until: string | null; resolvedBy: string | null; resolution: QaResolution | null;
}

type Step = (tx: PlaneCTransaction) => Promise<void>;
type StepFor<T> = (tx: PlaneCTransaction, review: ArtworkReview) => Promise<T>;

const PAGE = 50;
const utc = (time: SQL) => sql`to_char(${time} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;

const reviewOf = (row: Row, reviewerId: string): ArtworkReview => ({
  id: row.id, orderId: row.orderId, copyId: row.copyId, sku: row.sku, revision: row.revision, filename: `${row.sha256}.png`,
  reasons: row.reasons.map((code) => ({ code, label: QA_REASONS[code].label, hint: QA_REASONS[code].reviewerHint })),
  mayApprove: row.reasons.every((code) => QA_REASONS[code].humanMayApprove),
  waitingSince: row.waitingSince, claim: row.until === null ? null : { mine: row.claimedBy === reviewerId, until: row.until },
});

/** Only the last drawing of a card. What was said about an earlier one no longer matters. */
async function rows(db: PlaneCQueryable, which: SQL): Promise<Row[]> {
  const found = await db.execute<Row>(sql`
    select e.exception_id as id, d.order_id as "orderId", a.copy_id as "copyId", i.sku, a.revision, d.asset_sha256 as sha256,
      d.reason_codes as reasons, ${utc(sql`e.created_at`)} as "waitingSince", e.claimed_by as "claimedBy",
      case when e.status = 'claimed' and e.claim_expires_at > rapt_qa_clock() then ${utc(sql`e.claim_expires_at`)} end as until,
      e.resolved_by as "resolvedBy", e.resolution
    from qa_exceptions e join qa_decisions d on d.decision_id = e.decision_id
      join print_artworks a on a.content_sha256 = d.asset_sha256 and a.order_id = d.order_id and a.order_generation = d.order_generation
      join card_entitlements c on c.copy_id = a.copy_id join order_items i on i.id = c.order_item_id join orders o on o.id = d.order_id
    where d.asset_kind = 'print_composite' and not exists (
      select 1 from print_artworks later where later.copy_id = a.copy_id and later.revision > a.revision) and ${which}`);
  return found.rows;
}

/**
 * The review queue as people use it. `authorize` runs first in every transaction, and again when one is repeated.
 * The rules about claims and decisions are the queue's and the database's.
 */
export class PostgresArtworkReviews {
  private readonly queue: PostgresExceptionQueue;

  constructor(private readonly database: PlaneCDatabase) {
    this.queue = new PostgresExceptionQueue(database);
  }

  /** Oldest first, 50 at a time. Leaves out orders that are not going to print, because nobody can open those files. */
  list(reviewerId: string, { orderId, after }: { orderId?: string; after?: string }, authorize: Step): Promise<ArtworkReview[]> {
    return this.database.withTransaction(async (tx) => {
      await authorize(tx);
      const found = await rows(tx, sql`e.status in ('open', 'claimed') and ${mayPrint}
        and ${orderId === undefined ? sql`true` : sql`d.order_id = ${orderId}`}
        and ${after === undefined ? sql`true` : sql`coalesce((e.created_at, e.exception_id) >
          (select l.created_at, l.exception_id from qa_exceptions l where l.exception_id = ${after}), true)`}
        order by e.created_at, e.exception_id limit ${PAGE}`);
      return found.map((row) => reviewOf(row, reviewerId));
    });
  }

  /**
   * Whoever claims it has 15 minutes, and claiming again starts them anew. Null if there is no such review. `before` locks the order
   * and refuses one that may not print.
   */
  claim<T>(id: string, reviewerId: string, { authorize, before, after }: {
    authorize: Step; before: StepFor<T | null>; after: StepFor<void>;
  }): Promise<{ review: ArtworkReview; link: T } | null> {
    return this.database.withTransaction(async (tx) => {
      await authorize(tx);
      const [found] = await rows(tx, sql`e.exception_id = ${id}`);
      const link = found && await before(tx, reviewOf(found, reviewerId));
      // Until the order was locked it could be printed, or the card drawn again.
      const [row] = link ? await rows(tx, sql`e.exception_id = ${id} and ${mayPrint}`) : [];
      if (!row || !link) return null;
      const review = reviewOf(row, reviewerId);
      const { claimExpiresAt } = await this.queue.claim(id, reviewerId, tx);
      await after(tx, review);
      return { review: { ...review, claim: { mine: true, until: claimExpiresAt! } }, link };
    });
  }

  /** `already` if this person decided the same before. Null if there is no such review. */
  resolve(id: string, reviewerId: string, resolution: "approve" | "reject", { authorize, after }: {
    authorize: Step; after: StepFor<void>;
  }): Promise<"resolved" | "already" | null> {
    return this.database.withTransaction(async (tx) => {
      await authorize(tx);
      // A second request waits here for the first one and then sees what it decided.
      await tx.execute(sql`select 1 from qa_exceptions where exception_id = ${id} for update`);
      const [row] = await rows(tx, sql`e.exception_id = ${id}`);
      if (!row) return null;
      if (row.resolvedBy === reviewerId && row.resolution === resolution) return "already";
      await this.queue.resolve(id, reviewerId, resolution, tx);
      await after(tx, reviewOf(row, reviewerId));
      return "resolved";
    });
  }
}
