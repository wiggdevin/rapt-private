import type { PlaneCDatabase } from "../db/client.js";
import { PostgresDeletionStore, type AppendDeleteOrder } from "../db/deletion-store.js";
import { PostgresDeletionWork } from "../db/deletion-work.js";
import { DeletionNotReadyError, RaceFreeDeletionFence, type DeletionNotReadyCode, type MediaBucket } from "../deletion/fence.js";
import type { KnownBucket } from "../deletion/bucket-identity.js";
import { MAX_GRANT_HORIZON_MS } from "../server/config.js";
import { callPort } from "../stripe/failures.js";
import { BuyerMail } from "./buyer-mail.js";
import { eachOrder, Retries } from "./each-order.js";
import { counted, listed, orNothing } from "./facts.js";
import { PostgresDeletionWatch } from "../db/deletion-watch.js";
import { JobFailure, type Job, type JobFacts } from "./runner.js";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** The mails have their own time, so that a run full of sweeps cannot keep them back. */
const MAILS_FOR_MS = 10_000;

export interface DeletionWork {
  bucket: KnownBucket;
  append: AppendDeleteOrder;
}

/**
 * Carries on what the owner started. It never starts a deletion: no state of an order, a refund or a buyer is enough for
 * that. Every step is stored, so a run that was cut off is taken up by the next one.
 */
export function deletionsJob(
  database: PlaneCDatabase, { emailHmacKey, callTimeoutMs }: { emailHmacKey: Buffer; callTimeoutMs: number }, { media, append }: { media: MediaBucket; append: AppendDeleteOrder },
  forMs: number, describe: (error: unknown) => JobFacts,
): Job {
  const store = new PostgresDeletionStore(database, (orderId, generation) => callPort(() => append(orderId, generation), callTimeoutMs));
  const work = new PostgresDeletionWork(database, emailHmacKey);
  const fence = new RaceFreeDeletionFence({ media, others: [] }, store, {
    maxGrantHorizonMs: MAX_GRANT_HORIZON_MS, mayCheckAgain: async (orderId) => (await work.due({ only: orderId })).length > 0,
  });
  const mail = new BuyerMail((without) => work.tellBuyers(without));
  const behind = new Retries();
  return {
    name: "order-deletions", everyMs: MINUTE, overdueAfterMs: 15 * MINUTE,
    async run(signal) {
      const waiting: { orderId: string; reason: DeletionNotReadyCode }[] = [];
      let started = 0;
      let finished = 0;
      let confirmed = 0;
      let emptyAgain = 0;
      const step = async (orderId: string): Promise<number> => {
        const before = await store.getOrder(orderId);
        // `initiateDeletion` would start one for an ACTIVE order.
        if (!before || before.deletionState === "ACTIVE") return 0;
        if (before.deletionState === "DELETED") {
          // Every copy elsewhere is confirmed now, or a person knows why media turned up again. This looks at our own storage
          // again before it says so.
          const receipt = await fence.finalizeSweepAndIssueReceipt({ orderId });
          if (receipt.status === "FINAL") confirmed++;
          // Null: another process found media in the meantime, so this was not recorded.
          else if (receipt.internalPrefixEmptyVerifiedAt !== null) emptyAgain++;
          return 1;
        }
        try {
          const order = await fence.initiateDeletion(orderId);
          if (before.firstSweepDoneAtMs === undefined && order.firstSweepDoneAtMs !== undefined) started++;
          if (signal.aborted) return 0;
          // Only an ACTIVE order gives a file away, so by now every copy outside is known.
          await store.closeExternalCopies({ orderId, copies: [] });
          if (signal.aborted) return 0;
          await fence.finalizeSweepAndIssueReceipt({ orderId });
          finished++;
          return 1;
        } catch (error) {
          if (!(error instanceof DeletionNotReadyError) || error.code === "media_remains") throw error;
          if (error.code !== "horizon_not_passed") {
            waiting.push({ orderId, reason: error.code });
            // It takes its turn behind the others, or the oldest that wait could fill every run.
            behind.ids.add(orderId);
          }
          return 0;
        }
      };
      let failure: JobFacts | undefined;
      try {
        await eachOrder(behind, (which) => work.due(which), step, signal, forMs, describe);
      } catch (error) {
        // One order that fails is no reason to leave the buyers of the others without word.
        if (!(error instanceof JobFailure)) throw error;
        failure = error.facts;
      }
      const facts = (): JobFacts => ({
        ...counted("started", started), ...counted("finished", finished), ...counted("confirmed", confirmed), ...counted("emptyAgain", emptyAgain), ...listed("waiting", waiting, (order) => order),
      });
      let told: JobFacts;
      const until = performance.now() + Math.min(forMs, MAILS_FOR_MS);
      try {
        told = await mail.tell(() => !signal.aborted && performance.now() < until);
      } catch (error) {
        throw new JobFailure({ ...facts(), ...failure, ...(failure ? { mail: describe(error) } : describe(error)) });
      }
      if (failure) throw new JobFailure({ ...facts(), ...told, ...failure });
      return orNothing({ ...facts(), ...told });
    },
  };
}

/**
 * Lists all media once a day, and at each start of the worker. What belongs to a finished deletion is recorded and removed.
 * The names of folders that belong to no order are only counted: nobody knows what is in them.
 */
export function orphansJob(database: PlaneCDatabase, { media, append }: { media: MediaBucket; append: AppendDeleteOrder }): Job {
  const fence = new RaceFreeDeletionFence({ media, others: [] }, new PostgresDeletionStore(database, append), { maxGrantHorizonMs: MAX_GRANT_HORIZON_MS });
  return {
    name: "deletion-orphans", everyMs: DAY, overdueAfterMs: 3 * DAY,
    async run(signal) {
      const { cleaned, failed, unclear, unknownOrders } = await fence.scanForOrphans(signal);
      const facts = {
        ...counted("cleaned", cleaned.length), ...counted("failed", failed.length), ...counted("unclear", unclear.length),
        ...counted("unknownOrders", unknownOrders.length),
      };
      if (orNothing(facts) === null) return null;
      // These prove nothing yet, so it scans again soon.
      if (failed.length + unclear.length > 0) throw new JobFailure({ failure: "orphans_not_settled", alert: true, ...facts });
      return { alert: true, ...facts };
    },
  };
}

/**
 * Says every hour which deletions need a person, from the database alone. So it also works when the bucket or the ledger
 * does not, or when the job that deletes is not there at all. It changes nothing.
 */
export function deletionsWatchJob(database: PlaneCDatabase): Job {
  const watch = new PostgresDeletionWatch(database);
  return {
    name: "deletions-watch", everyMs: HOUR, overdueAfterMs: 3 * HOUR,
    async run() {
      const { standingStill, findings, copiesOpen, mailFailed, erasedWithMedia, refundedWithMedia } = await watch.look();
      const alerts = {
        ...listed("standingStill", standingStill, (order) => order), ...listed("findings", findings, (order) => order),
        ...listed("copiesOpen", copiesOpen, (order) => order), ...listed("mailFailed", mailFailed, (mail) => mail),
        ...listed("erasedWithMedia", erasedWithMedia, (orderId) => ({ orderId })),
      };
      return orNothing({
        ...(orNothing(alerts) && { alert: true }), ...alerts,
        // No fault: nothing but the owner deletes them.
        ...listed("refundedWithMedia", refundedWithMedia, (orderId) => ({ orderId })),
      });
    },
  };
}
