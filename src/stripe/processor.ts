import { planCommands } from "./commands.js";
import { StripeFactsSchema, type InboxLane } from "./events.js";
import type { ClaimedEvent, InboxOutcome, OrderCommands, WebhookInbox } from "./ports.js";

export interface ProcessorOptions {
  /** Events worked on at once. */
  batchSize?: number;
  /** How long a claimed event is ours. A crashed worker's events come back after this. */
  leaseMs?: number;
  /** A call to a port that takes longer counts as failed, so one stuck order cannot hold up a drain. */
  callTimeoutMs?: number;
  /** From this attempt on, an event is listed in `DrainReport.stuck`. It is still retried. */
  stuckAfterAttempts?: number;
}

export interface DrainReport {
  processed: number;
  /** Settled in this drain and waiting for a person. The inbox rows are the full list. */
  needsReview: { eventId: string; reason: string }[];
  /** Failed and will be tried again. */
  retried: number;
  /** The retried events that have failed often enough to alert on. */
  stuck: { eventId: string; attempt: number; errorName: string }[];
  /** Finished after the lease ran out. Another worker has the event. */
  leaseLost: number;
}

/**
 * The inbox failed, so the drain stopped early. Nothing is lost: unfinished events come back when
 * their lease runs out. `report` covers what was finished, and `cause` is the first failure.
 */
export class DrainIncompleteError extends Error {
  override readonly name = "DrainIncompleteError";
  constructor(
    readonly report: DrainReport,
    cause: unknown,
  ) {
    super("Stripe inbox drain did not finish", { cause });
  }
}

const FIRST_RETRY_MS = 5_000;
/** Refunds and disputes wait less than a minute, so a drain every minute retries them every time. */
const LONGEST_RETRY_MS: Record<InboxLane, number> = { restricting: 45_000, standard: 30 * 60_000 };

class CallTimeoutError extends Error {
  override readonly name = "CallTimeoutError";
}
class UnexpectedRejectionError extends Error {
  override readonly name = "UnexpectedRejectionError";
}

async function withTimeout<T>(work: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new CallTimeoutError()), timeoutMs);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

function retryDelayMs(lane: InboxLane, attempt: number): number {
  return Math.min(FIRST_RETRY_MS * 2 ** Math.min(attempt - 1, 20), LONGEST_RETRY_MS[lane]);
}

/**
 * Second half of the webhook: turns stored events into order commands.
 *
 * A crash at any point is safe. Until `complete` commits the event stays in the inbox, and running
 * it again issues the same commands with the same ids. Any number of drains may run at once.
 */
export class StripeInboxProcessor {
  private readonly inbox: WebhookInbox;
  private readonly orders: OrderCommands;
  private readonly options: Required<ProcessorOptions>;

  constructor(deps: { inbox: WebhookInbox; orders: OrderCommands; options?: ProcessorOptions }) {
    this.inbox = deps.inbox;
    this.orders = deps.orders;
    this.options = { batchSize: 10, leaseMs: 60_000, callTimeoutMs: 10_000, stuckAfterAttempts: 8, ...deps.options };
    // An event takes at most two commands and one inbox call. The lease has to outlast all three.
    if (this.options.leaseMs <= 3 * this.options.callTimeoutMs) {
      throw new Error("leaseMs must be more than three times callTimeoutMs");
    }
  }

  /**
   * Processes everything that is due. Both lanes run side by side, so a payment that is slow or
   * failing never delays a refund or dispute. An event that fails goes back with a later due time.
   * Throws `DrainIncompleteError` if the inbox itself fails, after both lanes have stopped.
   */
  async drain(): Promise<DrainReport> {
    const report: DrainReport = { processed: 0, needsReview: [], retried: 0, stuck: [], leaseLost: 0 };
    const lanes = await Promise.allSettled([this.drainLane("restricting", report), this.drainLane("standard", report)]);
    for (const lane of lanes) {
      if (lane.status === "rejected") throw new DrainIncompleteError(report, lane.reason);
    }
    return report;
  }

  private async drainLane(lane: InboxLane, report: DrainReport): Promise<void> {
    const { batchSize, leaseMs } = this.options;
    for (;;) {
      const batch = await this.call(this.inbox.claim({ lane, limit: batchSize, leaseMs }));
      if (batch.length === 0) return;
      const settled = await Promise.allSettled(batch.map((claimed) => this.process(claimed, report)));
      // Only the inbox itself can fail here.
      for (const result of settled) {
        if (result.status === "rejected") throw result.reason;
      }
    }
  }

  private async process(claimed: ClaimedEvent, report: DrainReport): Promise<void> {
    const { event, attempt } = claimed;
    let outcome: InboxOutcome;
    try {
      outcome = await this.issueCommands(claimed);
    } catch (error) {
      const errorName = error instanceof Error ? error.name : "unknown";
      const delayMs = retryDelayMs(event.lane, attempt);
      const held = await this.call(this.inbox.release(claimed, { delayMs, errorName }));
      if (!held) {
        report.leaseLost += 1;
        return;
      }
      report.retried += 1;
      if (attempt >= this.options.stuckAfterAttempts) report.stuck.push({ eventId: event.eventId, attempt, errorName });
      return;
    }
    if (!(await this.call(this.inbox.complete(claimed, outcome)))) report.leaseLost += 1;
    else if (outcome.status === "needs_review") {
      report.needsReview.push({ eventId: event.eventId, reason: outcome.reason });
    } else report.processed += 1;
  }

  private async issueCommands({ event }: ClaimedEvent): Promise<InboxOutcome> {
    // The facts were stored as JSON, perhaps by another release. Checked here, and not in `claim`,
    // so that a row we cannot read is retried on its own and does not stop its whole batch.
    const plan = planCommands({ ...event, facts: StripeFactsSchema.parse(event.facts) });
    let review: string | null = plan.review;
    for (const command of plan.commands) {
      const result = await this.call(this.orders.apply(command));
      if (result.outcome !== "rejected") continue;
      // Refunds and disputes have no valid reason to be turned away, so keep trying.
      if (event.lane === "restricting") throw new UnexpectedRejectionError();
      review = result.reason;
    }
    return review === null ? { status: "processed" } : { status: "needs_review", reason: review };
  }

  private call<T>(work: Promise<T>): Promise<T> {
    return withTimeout(work, this.options.callTimeoutMs);
  }
}
