import { failureCodeOf } from "../stripe/failures.js";
import { pruneExpiredAuthRows } from "../auth/maintenance.js";
import { PlaneCDatabaseError, CommitOutcomeUnknownError, DatabaseBusyError, safeDbError } from "../db/errors.js";
import { PostgresCardStore } from "../db/card-store.js";
import type { PlaneCDatabase } from "../db/client.js";
import { PostgresRefundStore } from "../db/refund-store.js";
import { PostgresStorefrontOrders } from "../db/storefront-orders.js";
import { PostgresWebhookInbox } from "../db/stripe-inbox.js";
import { PostgresOrderCommands } from "../db/stripe-orders.js";
import { ArtworkError } from "../cards/artwork.js";
import { PromotionReleaseError } from "../deletion/promotion.js";
import { EdgeStoreError } from "../edge/r2.js";
import { QaGateError } from "../qa/service.js";
import { PostgresSweepCursor } from "../db/stripe-sweep-cursor.js";
import {
  DrainIncompleteError, StripeEventSweep, StripeInboxProcessor, SweepIncompleteError, systemClock, WrongStripeModeError,
  type Clock, type DrainReport, type InboxLane, type StripeApi, type StripeEventsApi, type SweepOptions, type SweepReport,
} from "../stripe/index.js";
import { cardJobs, type CardWork } from "./cards.js";
import { mailJob, staleMailJob, type MailWork } from "./mail.js";
import { JobFailure, type Job, type JobFacts } from "./runner.js";

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
/** A backlog is worked off in runs of about this long, so that each one counts as a good run and is logged. */
const DRAIN_FOR_MS = MINUTE;
/** More ids than this say no more than their number does. */
const IDS_IN_A_LINE = 50;
/** Stripe can list an event a little after the time it gives for it. */
const LISTED_LATE_SECONDS = 60 * 60;
/** Further apart than this, one of the two clocks is wrong, and the cursor could move past what was never looked at. */
const CLOCKS_APART_SECONDS = 5 * 60;
/** Stripe keeps its events for 30 days. */
const STRIPE_KEEPS_SECONDS = 30 * 24 * 60 * 60;
/** Where the very first run begins. A day less than Stripe has, or a second try would already come too late for it. */
const FIRST_LOOK_BACK_SECONDS = STRIPE_KEEPS_SECONDS - 24 * 60 * 60;

interface StripeDeps {
  database: PlaneCDatabase;
  /** A pool of its own, so that refunds and disputes get through when the other one is busy. */
  restricting: PlaneCDatabase;
  stripe: Pick<StripeApi, "getChargeId" | "getBuyer">;
  config: { callTimeoutMs: number; emailHmacKey: Buffer };
}

export function createStripeProcessor({ database, restricting, stripe, config }: StripeDeps): StripeInboxProcessor {
  if (database === restricting) throw new Error("Stripe restrictions need a dedicated pool");
  return new StripeInboxProcessor({
    inbox: new PostgresWebhookInbox(database), orders: new PostgresOrderCommands(database, config.emailHmacKey), stripe,
    restricting: {
      inbox: new PostgresWebhookInbox(restricting), orders: new PostgresOrderCommands(restricting, config.emailHmacKey),
    },
    options: { callTimeoutMs: config.callTimeoutMs },
  });
}

export interface WorkerDeps extends StripeDeps {
  events: StripeEventsApi;
  /** Without it, no cards are made, and the paid orders are only reported. */
  cards?: CardWork;
  /** Without it, mail stays in the outbox. */
  mail?: MailWork;
  config: StripeDeps["config"] & { livemode: boolean; sessionIdleMinutes: number };
  clock?: Clock;
  /** Unix seconds on a second clock. The database's, unless a test gives another. */
  databaseNow?: () => Promise<number>;
  sweep?: SweepOptions;
  drainForMs?: number;
}

/** A list for the log. Only the fields named here go in, and only so many entries. */
const listed = <T>(name: string, entries: readonly T[], show: (entry: T) => JobFacts): JobFacts =>
  entries.length === 0 ? {} : { [name]: entries.slice(0, IDS_IN_A_LINE).map(show), [`${name}Count`]: entries.length };

const counted = (name: string, count: number): JobFacts => (count === 0 ? {} : { [name]: count });
const orNothing = (facts: JobFacts): JobFacts | null => (Object.keys(facts).length === 0 ? null : facts);

const drainFacts = ({ processed, retried, leaseLost, needsReview, stuck }: DrainReport): JobFacts => ({
  ...counted("processed", processed), ...counted("retried", retried), ...counted("leaseLost", leaseLost),
  ...listed("needsReview", needsReview, ({ eventId, reason, hold }) => ({ eventId, reason, hold })),
  ...listed("stuck", stuck, ({ eventId, attempt, failure }) => ({ eventId, attempt, failure })),
});

const sweepFacts = ({ checked, replayed, unreadable, notStored }: SweepReport): JobFacts => ({
  checked,
  ...listed("replayed", replayed, ({ eventId, eventType, createdAt }) => ({ eventId, eventType, createdAt })),
  ...listed("unreadable", unreadable, ({ eventId, eventType }) => ({ eventId, eventType })),
  ...listed("notStored", notStored, ({ eventId, eventType, failure }) => ({ eventId, eventType, failure })),
});

/** For everything a job does not explain itself. Error messages can quote a row or a request, so none is used. */
export function describeError(error: unknown): JobFacts {
  if (error instanceof WrongStripeModeError) return { failure: "wrong_stripe_mode" };
  if (error instanceof DatabaseBusyError) return { failure: `database_${error.reason}` };
  if (error instanceof CommitOutcomeUnknownError) return { failure: "commit_unknown" };
  if (error instanceof PlaneCDatabaseError) return { failure: "database_error", sqlState: safeDbError(error).sqlState };
  if (error instanceof ArtworkError) return { failure: error.code };
  if (error instanceof QaGateError) return { failure: `qa_${error.code}` };
  if (error instanceof EdgeStoreError) return { failure: `storage_${error.operation}`, status: error.status };
  // Somebody has to release it, or a deletion of this order waits for it.
  if (error instanceof PromotionReleaseError) return { failure: "promotion_not_released", promotionId: error.promotionId };
  return { failure: failureCodeOf(error) };
}

const LANES = ["restricting", "accounting", "standard"] as const satisfies readonly InboxLane[];

function drainJob(processor: StripeInboxProcessor, lane: InboxLane, forMs: number): Job {
  return {
    name: `stripe-${lane}`, everyMs: 5 * SECOND, overdueAfterMs: 2 * MINUTE,
    async run(signal) {
      try {
        return orNothing(drainFacts(await processor.drainLane(lane, AbortSignal.any([signal, AbortSignal.timeout(forMs)]))));
      } catch (error) {
        if (error instanceof DrainIncompleteError) throw new JobFailure({ failure: error.failure, ...drainFacts(error.report) });
        throw error;
      }
    },
  };
}

function sweepJob({ database, restricting, events, config, clock = systemClock, databaseNow, sweep: options }: WorkerDeps): Job {
  // On the refunds' pool, as all that a missed refund has to pass. Only missed payments go over the other one.
  const cursor = new PostgresSweepCursor(restricting);
  const secondClock = databaseNow ?? (() => cursor.now());
  const sweep = new StripeEventSweep({
    livemode: config.livemode, stripe: events, clock,
    inbox: new PostgresWebhookInbox(database), restrictingInbox: new PostgresWebhookInbox(restricting),
    options: { callTimeoutMs: config.callTimeoutMs, ...options },
  });
  return {
    name: "stripe-sweep", everyMs: HOUR, overdueAfterMs: 3 * HOUR,
    async run(signal) {
      const other = await secondClock();
      const own = Math.floor(clock.now().getTime() / 1000);
      if (!(Math.abs(own - other) <= CLOCKS_APART_SECONDS)) throw new JobFailure({ failure: "clocks_differ", aheadBySeconds: own - other });
      const start = Math.min(own, other);
      const { nextFrom: read, lost: before } = await cursor.open(start - FIRST_LOOK_BACK_SECONDS);
      // By the later clock, and with time to spare: better a little too much to look up by hand than an event nobody heard of.
      const kept = Math.max(own, other) - STRIPE_KEEPS_SECONDS + LISTED_LATE_SECONDS;
      const gap = read < kept ? { lostFrom: read, lostBefore: kept } : null;
      // Every run says it until somebody has looked it up.
      const lost = gap && before
        ? { lostFrom: Math.min(gap.lostFrom, before.lostFrom), lostBefore: Math.max(gap.lostBefore, before.lostBefore) }
        : gap ?? before;
      const keepPlace = async (facts: JobFacts, move: () => Promise<void>) => {
        try {
          await move();
        } catch (cause) {
          throw new JobFailure({ ...lost, ...facts, failure: "cursor_not_kept", cursor: describeError(cause) });
        }
      };
      try {
        // A clock that was set back must not make the sweep refuse its own cursor.
        const facts = sweepFacts(await sweep.run({ from: Math.min(read, start), signal }));
        await keepPlace(facts, () => cursor.advance(read, start - LISTED_LATE_SECONDS, gap));
        return { ...lost, ...facts };
      } catch (error) {
        if (!(error instanceof SweepIncompleteError)) throw error;
        const facts = { failure: error.failures[0], failures: error.failures, ...sweepFacts(error.report) };
        await keepPlace(facts, () => cursor.holdAt(error.nextFrom));
        throw new JobFailure({ ...lost, ...facts });
      }
    },
  };
}

const ABANDONED_AT_ONCE = 500;

function abandonedJob(database: PlaneCDatabase, forMs: number): Job {
  const orders = new PostgresStorefrontOrders(database);
  return {
    name: "orders-abandoned", everyMs: HOUR, overdueAfterMs: 3 * HOUR,
    async run(signal) {
      const until = performance.now() + forMs;
      let canceled = 0;
      for (let found = ABANDONED_AT_ONCE; found === ABANDONED_AT_ONCE && !signal.aborted && performance.now() < until;) {
        canceled += found = await orders.cancelAbandoned(ABANDONED_AT_ONCE);
      }
      return orNothing(counted("canceled", canceled));
    },
  };
}

function refundsJob(database: PlaneCDatabase, emailHmacKey: Buffer, forMs: number): Job {
  const refunds = new PostgresRefundStore(database, emailHmacKey);
  /** Refunds of blocked addresses. They leave no mail behind, so without this every run would begin with all of them. An address can be corrected. */
  const blocked = new Set<string>();
  let forgetAt = performance.now() + HOUR;
  return {
    name: "orders-refunded", everyMs: MINUTE, overdueAfterMs: 15 * MINUTE,
    async run(signal) {
      // First, so that no mail can keep an order from ending.
      const until = performance.now() + forMs;
      const goOn = () => !signal.aborted && performance.now() < until;
      let refunded = 0;
      for (let found = 1; found > 0 && goOn();) refunded += found = await refunds.finish();
      if (performance.now() >= forgetAt) {
        blocked.clear();
        forgetAt = performance.now() + HOUR;
      }
      const seen = [...blocked];
      let told = 0;
      let notTold = 0;
      for (let found = 1; found > 0 && goOn();) {
        const batch = await refunds.tellBuyers(seen);
        found = batch.seen.length;
        seen.push(...batch.seen);
        for (const id of batch.blocked) blocked.add(id);
        told += batch.told;
        notTold += batch.notTold;
      }
      return orNothing({ ...counted("told", told), ...counted("notTold", notTold), ...counted("refunded", refunded) });
    },
  };
}

/** What the worker does, each on its own clock. */
export function createWorkerJobs(deps: WorkerDeps): Job[] {
  const processor = createStripeProcessor(deps);
  const forMs = deps.drainForMs ?? DRAIN_FOR_MS;
  return [
    ...LANES.map((lane) => drainJob(processor, lane, forMs)),
    sweepJob(deps),
    ...cardJobs({ database: deps.database, store: new PostgresCardStore(deps.database, deps.config.emailHmacKey), emailHmacKey: deps.config.emailHmacKey }, deps.cards, { forMs, callTimeoutMs: deps.config.callTimeoutMs }, describeError),
    ...(deps.mail ? [mailJob(deps.database, deps.config.emailHmacKey, deps.mail, { forMs })] : []),
    staleMailJob(deps.database, deps.config.emailHmacKey, forMs),
    refundsJob(deps.database, deps.config.emailHmacKey, forMs),
    abandonedJob(deps.database, forMs),
    {
      name: "sign-in-cleanup", everyMs: HOUR, overdueAfterMs: 3 * HOUR,
      async run() {
        await pruneExpiredAuthRows(deps.database, deps.config.sessionIdleMinutes);
        return null;
      },
    },
  ];
}
