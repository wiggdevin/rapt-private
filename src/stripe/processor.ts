import { z } from "zod";
import { AnsweredBuyer, type Buyer } from "./buyer.js";
import { planEvent, REVIEW_REASONS, type OrderCommand, type PaymentToConfirm, type ReviewReason } from "./commands.js";
import { isConsistent, StripeFactsSchema, StripeIdSchema, type HandledEvent, type InboxLane } from "./events.js";
import { callPort, failureCodeOf, PortError, type FailureCode } from "./failures.js";
import type {
  ClaimedEvent,
  CommandResult,
  InboxOutcome,
  OrderCommands,
  StripeApi,
  WebhookInbox,
} from "./ports.js";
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
  // An event waits at most twice for other ports, as the two lookups run together, and once for the inbox. The lease has to outlast all three.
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
  /**
   * The inbox did not take the result: the lease ran out, or a withdrawal left no permanent
   * restriction behind. The event will be, or is being, done again.
   */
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

function retryDelayMs(lane: InboxLane, attempt: number): number {
  return Math.min(FIRST_RETRY_MS * 2 ** Math.min(attempt - 1, 20), LONGEST_RETRY_MS[lane]);
}

/**
 * The facts were stored as JSON, perhaps by another release. Checked per event, and not in `claim`,
 * so that a row we cannot read is retried on its own and does not stop its whole batch. A row whose
 * type, facts and lane do not belong together is refused too, before any command is made from it.
 */
function readStored({ event: stored, lane }: ClaimedEvent): HandledEvent {
  const facts = StripeFactsSchema.safeParse(stored.facts);
  if (!facts.success) throw new PortError("stored_event_unreadable");
  const event = { ...stored, facts: facts.data };
  const inItsLane = lane === event.lane || (lane === "accounting" && event.lane === "restricting");
  if (!inItsLane || !isConsistent(event)) throw new PortError("stored_event_unreadable");
  return event;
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
  private readonly restricting: { inbox: WebhookInbox; orders: Pick<OrderCommands, "apply"> };
  private readonly inbox: WebhookInbox;
  private readonly orders: Pick<OrderCommands, "apply">;
  private readonly stripe: Pick<StripeApi, "getChargeId" | "getBuyer">;
  private readonly options: z.output<typeof ProcessorOptionsSchema>;

  constructor(deps: {
    inbox: WebhookInbox;
    orders: Pick<OrderCommands, "apply">;
    stripe: Pick<StripeApi, "getChargeId" | "getBuyer">;
    restricting?: { inbox: WebhookInbox; orders: Pick<OrderCommands, "apply"> };
    options?: ProcessorOptions;
  }) {
    this.inbox = deps.inbox;
    this.restricting = deps.restricting ?? { inbox: deps.inbox, orders: deps.orders };
    this.orders = deps.orders;
    this.stripe = deps.stripe;
    this.options = ProcessorOptionsSchema.parse(deps.options ?? {});
  }

  /**
   * Processes everything that is due. The lanes run side by side, so a payment or bookkeeping that
   * is slow or failing never delays a refund or dispute, and withdrawals that keep coming never
   * hold up the books. An event that fails goes back with a later due time. Throws
   * `DrainIncompleteError` if the inbox itself fails, after all lanes have stopped.
   */
  async drain(options: { signal?: AbortSignal } = {}): Promise<DrainReport> {
    const { signal } = options;
    const report: DrainReport = { processed: 0, needsReview: [], retried: 0, stuck: [], leaseLost: 0 };
    let books = Promise.resolve();
    /** One more look at the books, after the ones before it. If one fails, so do all after it. */
    const keepBooks = (): void => {
      books = books.then(() => this.drainLane("accounting", report, undefined, signal));
      // Reported below. Until then it must not count as unhandled.
      books.catch(() => undefined);
    };
    keepBooks();
    // Every batch of withdrawals leaves bookkeeping behind.
    const withdrawals = this.drainLane("restricting", report, keepBooks, signal);
    const lanes = await Promise.allSettled([
      withdrawals,
      withdrawals.catch(() => undefined).then(() => books),
      this.drainLane("standard", report, undefined, signal),
    ]);
    for (const lane of lanes) {
      if (lane.status === "rejected") throw new DrainIncompleteError(report, failureCodeOf(lane.reason));
    }
    return report;
  }

  /**
   * Drains only the restricting lane and its accounting follow-up, so a dedicated worker schedule
   * can process newly arriving restrictions even while standard-lane slots are occupied.
   */
  async drainRestricting(options: { signal?: AbortSignal } = {}): Promise<DrainReport> {
    const { signal } = options;
    const report: DrainReport = { processed: 0, needsReview: [], retried: 0, stuck: [], leaseLost: 0 };
    let books = Promise.resolve();
    const keepBooks = (): void => {
      books = books.then(() => this.drainLane("accounting", report, undefined, signal));
      books.catch(() => undefined);
    };
    const withdrawals = this.drainLane("restricting", report, keepBooks, signal);
    const lanes = await Promise.allSettled([
      withdrawals,
      withdrawals.catch(() => undefined).then(() => books),
    ]);
    for (const lane of lanes) {
      if (lane.status === "rejected") throw new DrainIncompleteError(report, failureCodeOf(lane.reason));
    }
    return report;
  }

  private async drainLane(
    lane: InboxLane,
    report: DrainReport,
    afterBatch?: () => void,
    signal?: AbortSignal,
  ): Promise<void> {
    const { batchSize, leaseMs } = this.options;
    const inbox = lane === "restricting" ? this.restricting.inbox : this.inbox;
    for (;;) {
      if (signal?.aborted) return;
      const batch = await this.call(() => inbox.claim({ lane, limit: batchSize, leaseMs }));
      if (batch.length === 0) return;
      const settled = await Promise.allSettled(batch.map((claimed) => this.process(claimed, report)));
      afterBatch?.();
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
      const retry = { delayMs: retryDelayMs(lane, attempt), failure };
      const held = await this.call(() => (lane === "restricting" ? this.restricting.inbox : this.inbox).release(claimed, retry));
      if (!held) {
        report.leaseLost += 1;
        return;
      }
      report.retried += 1;
      if (attempt >= this.options.stuckAfterAttempts) report.stuck.push({ eventId: event.eventId, attempt, failure });
      return;
    }
    const laneInbox = lane === "restricting" ? this.restricting.inbox : this.inbox;
    const taken = await this.call(() =>
      outcome === "withdrawn" ? this.restricting.inbox.moveToAccounting(claimed) : laneInbox.complete(claimed, outcome),
    );
    if (!taken) report.leaseLost += 1;
    else if (outcome === "withdrawn") return;
    else if (outcome.status === "needs_review") {
      const { reason, hold } = outcome;
      report.needsReview.push({ eventId: event.eventId, reason, hold });
    } else report.processed += 1;
  }

  /** Makes the restriction permanent. Until the caller moves the event on, the pending one stands too. */
  private async withdraw(claimed: ClaimedEvent): Promise<"withdrawn"> {
    const { withdraw } = planEvent(readStored(claimed));
    if (withdraw) {
      const result = await this.apply(withdraw);
      // There is no valid reason to turn a withdrawal away, so keep trying.
      if (result.outcome === "rejected") throw new PortError("withdrawal_refused");
    }
    return "withdrawn";
  }

  private async settle(claimed: ClaimedEvent): Promise<InboxOutcome> {
    const event = readStored(claimed);
    const { settle, review } = planEvent(event);
    let reason: ReviewReason | null = review;
    if (settle) {
      const result = settle.kind === "mark_paid" ? await this.pay(settle, claimed.attempt) : await this.apply(settle);
      if (result.outcome === "rejected") reason = knownReason(result.reason);
      else if (result.review !== undefined) reason = knownReason(result.review);
    }
    if (reason === null) return { status: "processed" };
    return { status: "needs_review", reason, hold: restrictionOf(event)?.hold ?? null };
  }

  /**
   * The payment does not wait for the buyer for good. If Stripe still does not say who paid when the event counts as
   * stuck, the order is paid without them, and a person looks at it.
   */
  private async pay(payment: PaymentToConfirm, attempt: number): Promise<CommandResult> {
    const [chargeId, buyer] = await Promise.all([
      this.chargeOf(payment.paymentIntentId),
      this.call(async () => AnsweredBuyer.parse(await this.stripe.getBuyer(payment.checkoutSessionId))).catch((error: unknown) => {
        if (attempt < this.options.stuckAfterAttempts) throw error;
        return undefined;
      }),
    ]);
    return this.apply({ ...payment, chargeId }, buyer);
  }

  /** Without a real charge id, a dispute that names only the charge could not take the card off. */
  private async chargeOf(paymentIntentId: string): Promise<string> {
    const chargeId = StripeIdSchema.safeParse(await this.call(() => this.stripe.getChargeId(paymentIntentId)));
    if (!chargeId.success) throw new PortError("port_failed");
    return chargeId.data;
  }

  /** An answer that is none of the three does not say that anything was done. */
  private async apply(command: OrderCommand, buyer?: Buyer): Promise<CommandResult> {
    const orders = command.kind === "withdraw_playback" ? this.restricting.orders : this.orders;
    const result = await this.call(() => orders.apply(command, buyer));
    if (!["applied", "duplicate", "rejected"].includes(result.outcome)) throw new PortError("port_failed");
    return result;
  }

  private call<T>(work: () => Promise<T>): Promise<T> {
    return callPort(work, this.options.callTimeoutMs);
  }
}
