import { createHash } from "node:crypto";
import { z } from "zod";
import { ArtworkError } from "../cards/artwork.js";
import type { PlaneCDatabase } from "../db/client.js";
import { newId } from "../db/ids.js";
import { PostgresPrintFollowStore } from "../db/print-follow-store.js";
import { PostgresPrinterStore, type DueJob } from "../db/printer-store.js";
import { finalPrefixFor } from "../deletion/fence.js";
import { MediaLinkRefusedError, type MediaLinkSigner } from "../edge/media-links.js";
import type { EdgeObjectStore } from "../edge/r2.js";
import { PRINT_ATTENTION, type PrintOrder, type PrintVendorPort } from "../print/vendor.js";
import type { QaDispositionAnswer } from "../qa/service.js";
import { callPort, PortError } from "../stripe/failures.js";
import { JobFailure, type Job, type JobFacts } from "./runner.js";

/** The coordinator gives the printer 95 seconds. */
const PRINTER_TIMEOUT_MS = 100_000;
const IDS_IN_A_LINE = 50;
const FILES_AT_ONCE = 4;

const VendorOrderSchema = z.object({ vendorOrderId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/), canceled: z.boolean() });
/** Text of a carrier, for people. What does not fit is left out: it must not keep the order from going on. */
const shown = z.string().nullable().transform((value) => {
  const text = value?.trim() ?? "";
  return text.length > 0 && text.length <= 80 && !/\p{Cc}/u.test(text) ? text : null;
});
const link = z.string().nullable().transform((value) => {
  const url = value === null ? null : URL.parse(value);
  return url?.protocol === "https:" && !url.username && !url.password && url.href.length <= 2048 ? url.href : null;
});
const ProgressSchema = z.object({
  stage: z.enum(["accepted", "in_production", "shipped", "cancelled"]),
  attention: z.enum(PRINT_ATTENTION).nullable().catch("unknown_status"),
  parcels: z.array(z.object({ id: z.string().min(1).max(255), carrier: shown, trackingNumber: shown, trackingUrl: link })).max(200),
  // Nobody asks about an order any more once it is shipped, so it is not while there is no parcel to tell the buyer about.
}).transform((progress) => progress.stage === "shipped" && progress.parcels.length === 0
  ? { ...progress, stage: "in_production" as const, attention: progress.attention ?? "unknown_status" } : progress);
const WithdrawalSchema = z.enum(["cancelled", "refused"]);

export interface PrinterWork {
  vendor: PrintVendorPort;
  links: Pick<MediaLinkSigner, "sign">;
}

/** What the quality gate says about a file now. */
type Gate = (file: { orderId: string; orderGeneration: number; assetSha256: string }) => Promise<QaDispositionAnswer>;

/** The printer did not answer as it should. There is no point in asking it about the next job now. */
class PrinterError extends Error {
  constructor(override readonly cause: unknown) {
    super("The printer could not be reached");
  }
}

/** Sends queued print jobs to the printer, and stops the ones whose order has ended. */
export class Printer {
  private readonly store: PostgresPrinterStore;
  private readonly following: PostgresPrintFollowStore;
  private readonly owner = newId("worker");

  constructor(
    database: PlaneCDatabase, emailHmacKey: Buffer, private readonly work: PrinterWork & { files: Pick<EdgeObjectStore, "get"> }, private readonly gate: Gate,
    private readonly options: { forMs: number; printerTimeoutMs?: number }, private readonly describe: (error: unknown) => JobFacts,
  ) {
    this.store = new PostgresPrinterStore(database);
    this.following = new PostgresPrintFollowStore(database, emailHmacKey);
  }

  jobs(): Job[] {
    // A lookup and a submission can take over three minutes together, and they come on top of a run.
    const often = { everyMs: 30_000, overdueAfterMs: 15 * 60_000 };
    return [
      { name: "print-submit", ...often, run: (signal) => this.submitDue(signal) },
      { name: "print-withdraw", ...often, run: (signal) => this.withdrawEnded(signal) },
      { name: "print-follow", ...often, run: (signal) => this.followAccepted(signal) },
    ];
  }

  private async submitDue(signal: AbortSignal): Promise<JobFacts | null> {
    const printing = await this.store.startPrinting();
    return this.eachJob(signal, (seen) => this.store.nextDue(seen), (job) => this.submit(job), { printing });
  }

  private withdrawEnded(signal: AbortSignal): Promise<JobFacts | null> {
    const stoppedHere = new Set<string>();
    return this.eachJob(signal, (seen) => this.store.nextToStop(seen.filter((id) => !stoppedHere.has(id))), async (job) => {
      if (job.open) {
        if (!await this.store.stopHere(job.id)) return null;
        stoppedHere.add(job.id); // It may be at the printer as well, so it comes once more.
        return "stopped";
      }
      stoppedHere.delete(job.id);
      return this.withdraw(job.id);
    });
  }

  private async followAccepted(signal: AbortSignal): Promise<JobFacts | null> {
    // What the last run stored counts first, so that a printer that is down does not hold up an order that is done.
    const facts = { shippedOrders: await this.following.finishPrinting(), told: 0, notTold: 0 };
    return this.eachJob(signal, (seen) => this.following.takeNext(seen), async ({ id, vendorOrderId }) => {
      const answer = await this.ask(() => this.work.vendor.follow({ reference: id, vendorOrderId }));
      // One that cannot be read says nothing about the other orders, so it does not end the run.
      const progress = ProgressSchema.parse(answer);
      const recorded = await this.following.record(id, progress);
      if (!recorded) return null;
      facts.told += recorded.told;
      facts.notTold += recorded.notTold;
      if (recorded.status === "cancelled") return "canceledByPrinter";
      return recorded.status === "shipped" ? "shipped" : progress.attention === null ? null : "needAttention";
    }, facts);
  }

  /** One after the other. A job that fails for a reason of its own does not hold up the others. */
  private async eachJob<T extends { id: string }>(
    signal: AbortSignal, next: (seen: string[]) => Promise<T | null>, work: (job: T) => Promise<string | null>, also: Record<string, number> = {},
  ): Promise<JobFacts | null> {
    const until = performance.now() + this.options.forMs;
    const seen: string[] = [];
    const done = new Map<string, string[]>();
    const failed: ({ printJobId: string } & JobFacts)[] = [];
    while (!signal.aborted && performance.now() < until) {
      const job = await next(seen);
      if (!job) break;
      seen.push(job.id);
      try {
        const outcome = await work(job);
        if (outcome) done.set(outcome, [...done.get(outcome) ?? [], job.id]);
      } catch (error) {
        const printer = error instanceof PrinterError;
        failed.push({ ...this.describe(printer ? error.cause : error), printJobId: job.id });
        if (printer) break;
      }
    }
    const facts: Record<string, unknown> = Object.fromEntries(Object.entries(also).filter(([, count]) => count > 0));
    for (const [outcome, ids] of done) Object.assign(facts, { [outcome]: ids.slice(0, IDS_IN_A_LINE), [`${outcome}Count`]: ids.length });
    if (failed.length > 0) {
      throw new JobFailure({ failure: "print_jobs_failed", ...facts, failed: failed.slice(0, IDS_IN_A_LINE), failedCount: failed.length });
    }
    return Object.keys(facts).length > 0 ? facts : null;
  }

  private async submit(job: DueJob): Promise<string | null> {
    const answer = await this.gateAnswer(job);
    if (!job.handedOver) {
      // These settings do not accept the approval. Another version of the worker may still be running that does.
      if (answer === "needs_reevaluation" && job.settled) return await this.store.returnCards(job.id) ? "returned" : null;
      if (answer !== "printable") return null;
    }
    const claim = await this.store.claim(job, this.owner);
    if (!claim) return null;
    if (job.handedOver) {
      const known = await this.lookup(job.id);
      if (known) return this.accept(job.id, known);
      if (answer !== "printable" || !claim.maySend) return null;
    }

    await this.checkFiles(job);
    // As late as possible, so that a corrected address still counts.
    const found = await this.store.orderOf(job.id);
    // A job takes no more lines once it is claimed. The gate was asked before that.
    if (!found || found.items.map(({ artworkSha256 }) => artworkSha256).sort().join() !== [...job.files].sort().join()) return null;
    const { orderId, items, ...rest } = found;
    // The clock of the database can be ahead of this one, and a link is never of a time to come.
    if (!job.handedOver) claim.signedAtMs = Math.min(claim.signedAtMs, Date.now());
    const signed: PrintOrder["items"] = [];
    try {
      for (const item of items) {
        const { url } = await this.work.links.sign({ orderId, filename: `${item.artworkSha256}.png`, use: "print" }, claim.signedAtMs);
        signed.push({ ...item, artworkUrl: url });
      }
    } catch (error) {
      if (error instanceof MediaLinkRefusedError && error.code === "order_not_active") return null; // its deletion just began
      throw error;
    }
    const order: PrintOrder = { ...rest, items: signed };
    // The links are signed with a secret key, so nobody can find an address by trying what gives this hash.
    const digest = createHash("sha256").update(JSON.stringify([this.work.vendor.version, order])).digest("hex");
    if (!await this.store.handOver(claim, digest)) return null;
    let accepted;
    try {
      accepted = await this.ask(async () => VendorOrderSchema.parse(await this.work.vendor.submit(order)));
    } catch (error) {
      const rejected = error instanceof PrinterError && error.cause instanceof PortError && error.cause.code === "printer_rejected";
      if (!rejected || job.handedOver) throw error;
      return await this.store.reject(claim) ? "rejected" : null;
    }
    return this.accept(job.id, accepted);
  }

  private async accept(id: string, order: { vendorOrderId: string; canceled: boolean }): Promise<string> {
    await this.store.accept(id, order);
    return order.canceled ? "canceledByPrinter" : "submitted";
  }

  private async withdraw(id: string): Promise<string | null> {
    const begun = await this.store.beginWithdrawal(id);
    if (!begun) return null;
    let { vendorOrderId } = begun;
    if (vendorOrderId === null) {
      const known = await this.lookup(id);
      if (!known) return begun.surelyKnown && await this.store.endWithdrawal(id, "not_found") ? "notAtPrinter" : null;
      await this.store.accept(id, known);
      if (known.canceled) {
        await this.store.endWithdrawal(id, "cancelled"); // in case the number was there by now
        return "withdrawn";
      }
      vendorOrderId = known.vendorOrderId;
    }
    const order = { reference: id, vendorOrderId };
    const answer = await this.ask(async () => WithdrawalSchema.parse(await this.work.vendor.cancel(order)));
    if (!await this.store.endWithdrawal(id, answer)) return null;
    return answer === "cancelled" ? "withdrawn" : "notWithdrawn";
  }

  private async gateAnswer({ orderId, orderGeneration, files }: DueJob): Promise<QaDispositionAnswer> {
    for (const assetSha256 of files) {
      const answer = await this.gate({ orderId, orderGeneration, assetSha256 });
      if (answer !== "printable") return answer;
    }
    return "printable";
  }

  /** The name of a file is the hash of what was approved. The printer fetches the file itself, so this is the last look at it. */
  private async checkFiles({ orderId, files }: DueJob): Promise<void> {
    for (let at = 0; at < files.length; at += FILES_AT_ONCE) {
      await Promise.all(files.slice(at, at + FILES_AT_ONCE).map(async (sha256) => {
        const file = await this.work.files.get(`${finalPrefixFor(orderId)}${sha256}.png`);
        if (!file || createHash("sha256").update(file.body).digest("hex") !== sha256) throw new ArtworkError("print_file_changed");
      }));
    }
  }

  private lookup(reference: string) {
    return this.ask(async () => VendorOrderSchema.nullable().parse(await this.work.vendor.lookup(reference)));
  }

  private async ask<T>(call: () => Promise<T>): Promise<T> {
    try {
      return await callPort(call, this.options.printerTimeoutMs ?? PRINTER_TIMEOUT_MS);
    } catch (error) {
      throw new PrinterError(error);
    }
  }
}
