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
import { JobFailure, type Job, type JobFacts } from "./runner.js";

const MINUTE = 60_000;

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
  const fence = new RaceFreeDeletionFence({ media, others: [] }, store, { maxGrantHorizonMs: MAX_GRANT_HORIZON_MS });
  const work = new PostgresDeletionWork(database, emailHmacKey);
  const mail = new BuyerMail((without) => work.tellBuyers(without));
  const behind = new Retries();
  return {
    name: "order-deletions", everyMs: MINUTE, overdueAfterMs: 15 * MINUTE,
    async run(signal) {
      const waiting: { orderId: string; reason: DeletionNotReadyCode }[] = [];
      let started = 0;
      let finished = 0;
      let confirmed = 0;
      const step = async (orderId: string): Promise<number> => {
        const before = await store.getOrder(orderId);
        // `initiateDeletion` would start one for an ACTIVE order.
        if (!before || before.deletionState === "ACTIVE") return 0;
        if (before.deletionState === "DELETED") {
          // Every copy elsewhere is confirmed now. This looks at our own storage again before it says so.
          const receipt = await store.getReceipt(orderId);
          if (receipt?.status !== "PROVISIONAL" || receipt.internalPrefixEmptyVerifiedAt === null) return 0;
          if ((await fence.finalizeSweepAndIssueReceipt({ orderId })).status === "FINAL") confirmed++;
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
        ...counted("started", started), ...counted("finished", finished), ...counted("confirmed", confirmed), ...listed("waiting", waiting, (order) => order),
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
