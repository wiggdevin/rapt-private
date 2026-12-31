import { z } from "zod";
import { planEvent, REVIEW_REASONS, type ReviewReason } from "./commands.js";
import { StripeFactsSchema, type HandledEvent, type InboxLane } from "./events.js";
import { CodedFailure, failureCodeOf, type FailureCode } from "./failures.js";
import type { ClaimedEvent, InboxOutcome, OrderCommands, StripeApi, WebhookInbox } from "./ports.js";
import { restrictionOf, type HoldKind } from "./restrictions.js";

const ProcessorOptionsSchema = z
  .object({
    /** Events of one lane worked on at once. */
    batchSize: z.number().int().min(1).max(100).default(10),
    /** How long a claimed event is ours. A crashed worker's events come back after this. */
    leaseMs: z.number().int().min(1).max(3_600_000).default(60_000),
    /** A call to a port that takes longer counts as failed, so one stuck order cannot hold up a drain. */
    callTimeoutMs: z.number().int().min(1).max(300_000).default(10_000),
    /** From this attempt on, an event is listed in `DrainReport.stuck`. It is still retried. */
    stuckAfterAttempts: z.number().int().min(1).max(1_000).default(8),
  })
  .strict()
  // An event takes at most two calls to other ports and one to the inbox. The lease has to outlast all three.
  .refine(({ leaseMs, callTimeoutMs }) => leaseMs > 3 * callTimeoutMs, {
    message: "leaseMs must be more than three times callTimeoutMs",
    path: ["leaseMs"],
  });
export type ProcessorOptions = z.input<typeof ProcessorOptionsSchema>;

export interface DrainReport {
  processed: number;
  /** Settled in this drain and waiting for a person. The inbox rows are the full list. */
  needsReview: { eventId: string; reason: ReviewReason; hold: HoldKind | null }[];
  /** Failed and will be tried again. */
  retried: number;
  /** The retried events that have failed often enough to alert on. */
  stuck: { eventId: string; attempt: number; failure: FailureCode }[];
  /** Finished after the lease ran out. The event will be, or is being, done again. */
  leaseLost: number;
}

/**
 * The inbox failed, so the drain stopped early. Nothing is lost: unfinished events come back when
 * their lease runs out. `report` covers what was finished, and `failure` is the first failure.
 */
export class DrainIncompleteError extends Error {
  override readonly name = "DrainIncompleteError";
  constructor(
    readonly report: DrainReport,
    readonly failure: FailureCode,
  ) {
    super(`Stripe inbox drain did not finish: ${failure}`);
  }
}

const FIRST_RETRY_MS = 5_000;
/** A withdrawal waits less than a minute, so a drain every minute retries it every time. */
const LONGEST_RETRY_MS: Record<InboxLane, number> = {
  restricting: 45_000,
  accounting: 30 * 60_000,
  standard: 30 * 60_000,
};

async function withTimeout<T>(work: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new CodedFailure("call_timeout")), timeoutMs);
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
 * The facts were stored as JSON, perhaps by another release. Checked per event, and not in `claim`,
 * so that a row we cannot read is retried on its own and does not stop its whole batch.
 */
function readStored(event: HandledEvent): HandledEvent {
  const facts = StripeFactsSchema.safeParse(event.facts);
  if (!facts.success) throw new CodedFailure("stored_event_unreadable");
  return { ...event, facts: facts.data };
}

const knownReason = (reason: string): ReviewReason =>
  REVIEW_REASONS.find((known) => known === reason) ?? "unrecognized_refusal";

/**
 * Second half of the webhook: turns stored events into order commands.
 *
 * A crash at any point is safe. Until `complete` commits the event stays in the inbox, and running
 * it again issues the same commands with the same ids. Any number of drains may run at once.
 */
export class StripeInboxProcessor {
  private readonly inbox: WebhookInbox;
  private readonly orders: Pick<OrderCommands, "apply">;
  private readonly stripe: Pick<StripeApi, "getChargeId">;
  private readonly options: z.output<typeof ProcessorOptionsSchema>;

  constructor(deps: {
    inbox: WebhookInbox;
    orders: Pick<OrderCommands, "apply">;
    stripe: Pick<StripeApi, "getChargeId">;
    options?: ProcessorOptions;
  }) {
    this.inbox = deps.inbox;
    this.orders = deps.orders;
    this.stripe = deps.stripe;
    this.options = ProcessorOptionsSchema.parse(deps.options ?? {});
  }

  /**
   * Processes everything that is due. Payments run beside the rest, so a payment that is slow or
   * failing never delays a refund or dispute. Bookkeeping starts once the withdrawals are through,
   * in its own lane, so it cannot take their place either. An event that fails goes back with a
   * later due time. Throws `DrainIncompleteError` if the inbox itself fails, after all lanes have
   * stopped.
   */
  async drain(): Promise<DrainReport> {
    const report: DrainReport = { processed: 0, needsReview: [], retried: 0, stuck: [], leaseLost: 0 };
    const withdrawals = this.drainLane("restricting", report);
    const lanes = await Promise.allSettled([
      withdrawals,
      withdrawals.catch(() => undefined).then(() => this.drainLane("accounting", report)),
      this.drainLane("standard", report),
    ]);
    for (const lane of lanes) {
      if (lane.status === "rejected") throw new DrainIncompleteError(report, failureCodeOf(lane.reason));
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
    const { event, lane, attempt } = claimed;
    let outcome: InboxOutcome | "withdrawn";
    try {
      outcome = lane === "restricting" ? await this.withdraw(claimed) : await this.settle(claimed);
    } catch (error) {
      const failure = failureCodeOf(error);
      const held = await this.call(this.inbox.release(claimed, { delayMs: retryDelayMs(lane, attempt), failure }));
      if (!held) {
        report.leaseLost += 1;
        return;
      }
      report.retried += 1;
      if (attempt >= this.options.stuckAfterAttempts) report.stuck.push({ eventId: event.eventId, attempt, failure });
      return;
    }
    if (outcome === "withdrawn") {
      if (!(await this.call(this.inbox.moveToAccounting(claimed)))) report.leaseLost += 1;
    } else if (!(await this.call(this.inbox.complete(claimed, outcome)))) {
      report.leaseLost += 1;
    } else if (outcome.status === "needs_review") {
      const { reason, hold } = outcome;
      report.needsReview.push({ eventId: event.eventId, reason, hold });
    } else report.processed += 1;
  }

  /** Makes the restriction permanent. Until the caller moves the event on, the pending one stands too. */
  private async withdraw({ event }: ClaimedEvent): Promise<"withdrawn"> {
    const { withdraw } = planEvent(readStored(event));
    if (withdraw) {
      const result = await this.call(this.orders.apply(withdraw));
      // There is no valid reason to turn a withdrawal away, so keep trying.
      if (result.outcome === "rejected") throw new CodedFailure("withdrawal_refused");
    }
    return "withdrawn";
  }

  private async settle({ event: stored }: ClaimedEvent): Promise<InboxOutcome> {
    const event = readStored(stored);
    const { settle, review } = planEvent(event);
    let reason: ReviewReason | null = review;
    if (settle) {
      const command =
        settle.kind === "mark_paid"
          ? { ...settle, chargeId: await this.call(this.stripe.getChargeId(settle.paymentIntentId)) }
          : settle;
      const result = await this.call(this.orders.apply(command));
      const found = result.outcome === "rejected" ? result.reason : result.review;
      if (found !== undefined) reason = knownReason(found);
    }
    if (reason === null) return { status: "processed" };
    return { status: "needs_review", reason, hold: restrictionOf(event)?.hold ?? null };
  }

  private call<T>(work: Promise<T>): Promise<T> {
    return withTimeout(work, this.options.callTimeoutMs);
  }
}
