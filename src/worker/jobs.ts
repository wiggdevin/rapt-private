import { failureCodeOf } from "../stripe/failures.js";
import { pruneExpiredAuthRows } from "../auth/maintenance.js";
import { PlaneCDatabaseError, CommitOutcomeUnknownError, DatabaseBusyError, safeDbError } from "../db/errors.js";
import type { PlaneCDatabase } from "../db/client.js";
import { PostgresWebhookInbox } from "../db/stripe-inbox.js";
import { PostgresOrderCommands } from "../db/stripe-orders.js";
import { PostgresSweepCursor } from "../db/stripe-sweep-cursor.js";
import {
  DrainIncompleteError, StripeEventSweep, StripeInboxProcessor, SweepIncompleteError, systemClock, WrongStripeModeError,
  type Clock, type DrainReport, type InboxLane, type StripeApi, type StripeEventsApi, type SweepOptions, type SweepReport,
} from "../stripe/index.js";
import { JobFailure, type Job, type JobFacts } from "./runner.js";

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
/** More ids than this say no more than their number does. */
const IDS_IN_A_LINE = 50;
/** Stripe can list an event a little after the time it gives for it. */
const LISTED_LATE_SECONDS = 60 * 60;
/** Stripe keeps its events for 30 days. */
const STRIPE_KEEPS_SECONDS = 30 * 24 * 60 * 60;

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
  config: StripeDeps["config"] & { livemode: boolean; sessionIdleMinutes: number };
  clock?: Clock;
  sweep?: SweepOptions;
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
  return { failure: failureCodeOf(error) };
}

const LANES = ["restricting", "accounting", "standard"] as const satisfies readonly InboxLane[];

function drainJob(processor: StripeInboxProcessor, lane: InboxLane): Job {
  return {
    name: `stripe-${lane}`, everyMs: 5 * SECOND, overdueAfterMs: 2 * MINUTE,
    async run(signal) {
      try {
        return orNothing(drainFacts(await processor.drainLane(lane, signal)));
      } catch (error) {
        if (error instanceof DrainIncompleteError) throw new JobFailure({ failure: error.failure, ...drainFacts(error.report) });
        throw error;
      }
    },
  };
}

function sweepJob({ database, events, config, clock = systemClock, sweep: options }: WorkerDeps): Job {
  const cursor = new PostgresSweepCursor(database);
  const sweep = new StripeEventSweep({
    livemode: config.livemode, inbox: new PostgresWebhookInbox(database), stripe: events, clock,
    options: { callTimeoutMs: config.callTimeoutMs, ...options },
  });
  return {
    name: "stripe-sweep", everyMs: HOUR, overdueAfterMs: 3 * HOUR,
    async run(signal) {
      const start = Math.floor(clock.now().getTime() / 1000);
      const read = await cursor.read();
      // Stripe no longer has some of what was missed. It has to be looked up by hand, so say it also if the rest is fine.
      const gap = read !== null && start - read > STRIPE_KEEPS_SECONDS ? { lostBefore: start - STRIPE_KEEPS_SECONDS, lostFrom: read } : {};
      try {
        // A clock that was set back must not make the sweep refuse its own cursor.
        const report = await sweep.run({ from: read === null ? null : Math.min(read, start), signal });
        await cursor.advance(read, start - LISTED_LATE_SECONDS);
        return orNothing({ ...gap, ...(report.replayed.length > 0 ? sweepFacts(report) : {}) });
      } catch (error) {
        if (!(error instanceof SweepIncompleteError)) throw error;
        const facts = { failure: error.failures[0], failures: error.failures, ...gap, ...sweepFacts(error.report) };
        try {
          await cursor.holdAt(error.nextFrom);
        } catch (cause) {
          throw new JobFailure({ ...facts, cursor: describeError(cause) });
        }
        throw new JobFailure(facts);
      }
    },
  };
}

/** What the worker does, each on its own clock. */
export function createWorkerJobs(deps: WorkerDeps): Job[] {
  const processor = createStripeProcessor(deps);
  return [
    ...LANES.map((lane) => drainJob(processor, lane)),
    sweepJob(deps),
    {
      name: "sign-in-cleanup", everyMs: HOUR, overdueAfterMs: 3 * HOUR,
      async run() {
        await pruneExpiredAuthRows(deps.database, deps.config.sessionIdleMinutes);
        return null;
      },
    },
  ];
}
