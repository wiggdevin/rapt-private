/**
 * The simulated load workload: 1,500 orders in the peak hour and 100,000 scans a
 * day, against in-memory ports. Everything it prints is simulated.
 *
 *   npx vitest run tests/load
 */
import { readFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { MemoryDatabase, SimulatedFault } from "./memory.js";
import type { InboxEvent, QueueName } from "./ports.js";
import { ordersByHour, PEAK_DAY, scansByHour, SMALL_DAY } from "./scenario.js";
import { decideEvent, referenceEdge, referenceEndpoint, toInboxEvent, type EdgeDeps } from "./system.js";
import { databaseCallsCausedByScans, runWorkload, type Overrides, type Report } from "./workload.js";

const TIMEOUT = 120_000;
const HOUR = 3_600_000;

/** An edge whose scan does the honest thing and also reads the database, whenever `defer` says. */
const scanThatReadsTheDatabase =
  (defer: (read: () => Promise<unknown>, clock: EdgeDeps["clock"]) => unknown) => (deps: EdgeDeps) => {
    const honest = referenceEdge(deps);
    return {
      ...honest,
      scan: async (editionId: string) => {
        await defer(() => deps.db.getOrder("ord_sim_1"), deps.clock);
        return honest.scan(editionId);
      },
    };
  };

/** An edge whose publisher stops after an hour, so its manifest goes stale. */
const publisherStops = (deps: EdgeDeps) => {
  const honest = referenceEdge(deps);
  let published = 0;
  return {
    ...honest,
    publish: async () => {
      if (++published <= 60) await honest.publish();
    },
  };
};

describe("simulated load workload: the peak day", () => {
  it(
    "serves every scan without the database, loses and repeats no webhook, and drains every queue",
    async () => {
      const { report, violations } = await runWorkload(PEAK_DAY);
      console.log(`SIMULATED load report\n${JSON.stringify(report, null, 2)}`);

      expect(violations).toEqual([]);
      expect(Math.max(...ordersByHour(PEAK_DAY))).toBe(1_500);
      expect(report.scans.simulated_scans_served).toBe(100_000);
      expect(report.scans.simulated_scan_database_calls).toBe(0);
      expect(report.webhooks.simulated_events_dropped).toBe(0);
      expect(report.webhooks.simulated_events_applied_twice).toBe(0);
      for (const [name, value] of Object.entries(report.queues)) {
        if (name.startsWith("simulated_left_at_end_")) expect(value, name).toBe(0);
        // An unused queue would count as drained.
        if (name.startsWith("simulated_items_")) expect(value, name).toBeGreaterThan(0);
      }
      // A run where nothing went wrong would prove nothing about duplicates or retries.
      expect(report.webhooks.simulated_concurrent_duplicate_sends).toBeGreaterThan(100);
      expect(report.webhooks.simulated_lost_acknowledgements).toBeGreaterThan(50);
      expect(report.webhooks.simulated_forged_or_stale_refused).toBeGreaterThan(50);
      expect(report.faultsInjected.simulated_store_failures).toBeGreaterThan(50);
      expect(report.faultsInjected.simulated_crashes_before_commit).toBeGreaterThan(50);
      expect(report.faultsInjected.simulated_print_requests_lost).toBeGreaterThan(10);
      expect(report.faultsInjected.simulated_print_replies_lost).toBeGreaterThan(10);
      expect(report.faultsInjected.simulated_mail_requests_lost).toBeGreaterThan(10);
      expect(report.faultsInjected.simulated_mail_replies_lost).toBeGreaterThan(10);
      expect(report.webhooks.simulated_late_replays).toBeGreaterThan(100);
      expect(report.webhooks.simulated_second_refund_events).toBeGreaterThan(10);
      expect(report.webhooks.simulated_shipped_callbacks_before_submission_recorded).toBeGreaterThan(0);
      expect(report.faultsInjected.simulated_stalled_workers).toBeGreaterThan(20);
      expect(report.queues.simulated_stale_completions_refused).toBeGreaterThan(20);
      expect(report.scans.simulated_scans_refused_withdrawn).toBeGreaterThan(1_000);
    },
    TIMEOUT,
  );

  it("labels every number it reports as simulated", async () => {
    const { report } = await runWorkload(SMALL_DAY);
    const unlabelled: string[] = [];
    const walk = (value: unknown, path: string[]) => {
      if (typeof value === "number" && !path.at(-1)?.startsWith("simulated_")) unlabelled.push(path.join("."));
      else if (value && typeof value === "object") {
        for (const [key, child] of Object.entries(value)) walk(child, [...path, key]);
      }
    };
    walk(report satisfies Report, []);
    expect(report.label).toBe("SIMULATED");
    expect(unlabelled).toEqual([]);
  });

  it("repeats exactly from its seed", async () => {
    expect(await runWorkload(SMALL_DAY)).toEqual(await runWorkload(SMALL_DAY));
  });

  it("makes the same database calls whether or not anyone scans", async () => {
    expect(await databaseCallsCausedByScans({ ...SMALL_DAY, scansPerDay: 5_000 })).toEqual({});
    expect(scansByHour(SMALL_DAY).reduce((a, b) => a + b, 0)).toBe(SMALL_DAY.scansPerDay);
  });

  it("uses a scan decision that cannot reach a database", () => {
    // Follow every import from the module that decides a generic scan.
    const root = fileURLToPath(new URL("../../src/", import.meta.url));
    const files = [resolve(root, "edge/manifest.ts")];
    const packages = new Set<string>();
    for (const file of files) {
      for (const { fileName } of ts.preProcessFile(readFileSync(file, "utf8"), true, true).importedFiles) {
        if (!fileName.startsWith(".")) packages.add(fileName);
        else {
          const next = resolve(dirname(file), fileName.replace(/\.js$/, ".ts"));
          if (!files.includes(next)) files.push(next);
        }
      }
    }
    expect(files.map((f) => relative(root, f))).toEqual(["edge/manifest.ts"]);
    expect([...packages].sort()).toEqual(["node:crypto", "zod"]);
  });
});

/** Each of these breaks one thing on purpose. A proof that cannot fail proves nothing. */
describe("simulated load workload: the proofs catch what they are for", () => {
  const broke = async (...run: Parameters<typeof runWorkload>) => (await runWorkload(...run)).violations.join("\n");

  it("passes the short day when nothing is broken", async () => {
    expect((await runWorkload(SMALL_DAY)).violations).toEqual([]);
  });

  it("a scan that reads the database", async () => {
    const violations = await broke(SMALL_DAY, { edge: scanThatReadsTheDatabase((read) => read()) });
    expect(violations).toMatch(/database calls were made while serving generic scans/);
  });

  it("a scan that puts off its database work until later", async () => {
    const onSimulatedClock = scanThatReadsTheDatabase((read, clock) => clock.after(60_000, () => void read()));
    const onRealTick = scanThatReadsTheDatabase((read) => void setImmediate(() => void read()));
    const pastTheRun = scanThatReadsTheDatabase((read, clock) => clock.after(48 * HOUR, () => void read()));
    expect(await broke(SMALL_DAY, { edge: onSimulatedClock })).toMatch(/while serving generic scans/);
    expect(await broke(SMALL_DAY, { edge: onRealTick })).toMatch(/while serving generic scans/);
    expect(await broke(SMALL_DAY, { edge: pastTheRun })).toMatch(/events were still scheduled/);
  });

  it("a scan that hands its database work to the publisher", async () => {
    const difference = await databaseCallsCausedByScans(SMALL_DAY, {
      edge: (deps) => {
        const honest = referenceEdge(deps);
        let scanned = 0;
        return {
          ...honest,
          scan: async (editionId) => {
            scanned += 1;
            return honest.scan(editionId);
          },
          publish: async () => {
            for (; scanned > 0; scanned -= 1) await deps.db.getOrder("ord_sim_1");
            await honest.publish();
          },
        };
      },
    });
    expect(difference.simulated_database_calls_publisher).toBeGreaterThan(0);
  });

  it("an endpoint that acknowledges before the event is stored", async () => {
    const violations = await broke(SMALL_DAY, {
      endpoint: (db, clock, secrets) => {
        const honest = referenceEndpoint(db, clock, secrets);
        return {
          deliver: async (...request) => {
            void honest.deliver(...request).catch(() => {});
            return { status: 200 };
          },
        };
      },
    });
    expect(violations).toMatch(/events were dropped/);
  });

  it("an inbox with no unique key on the event id", async () => {
    class NoUniqueKey extends MemoryDatabase {
      override async storeEvent(event: InboxEvent): Promise<"stored" | "duplicate"> {
        this.insertEvent(event);
        return "stored";
      }
    }
    const violations = await broke(SMALL_DAY, { database: NoUniqueKey });
    expect(violations).toMatch(/events were applied more than once/);
  });

  it("an inbox that checks for the event and then inserts it", async () => {
    class CheckThenInsert extends MemoryDatabase {
      override async storeEvent(event: InboxEvent): Promise<"stored" | "duplicate"> {
        const seen = this.storedEventIds.has(event.eventId);
        await undefined;
        if (seen) return "duplicate";
        this.storedEventIds.add(event.eventId);
        this.insertEvent(event);
        return "stored";
      }
    }
    const violations = await broke(SMALL_DAY, { database: CheckThenInsert });
    expect(violations).toMatch(/events were applied more than once/);
  });

  it("an endpoint that does not check signatures", async () => {
    const violations = await broke(SMALL_DAY, {
      endpoint: (db) => ({
        deliver: async (_source, rawBody) => {
          await db.storeEvent(toInboxEvent(JSON.parse(rawBody)));
          return { status: 200 };
        },
      }),
    });
    expect(violations).toMatch(/forged or stale requests were accepted/);
  });

  it("an idempotency key that changes on every attempt", async () => {
    const violations = await broke(SMALL_DAY, {
      idempotencyKey: (claim) => `${claim.item.queue}/${claim.item.orderId}/${claim.attempt}`,
    });
    expect(violations).toMatch(/orders were printed twice/);
    expect(violations).toMatch(/emails went out twice/);
  });

  it("too few workers for the peak", async () => {
    const violations = await broke({
      ...SMALL_DAY,
      workers: { ...SMALL_DAY.workers, prepare: 1 },
      serviceMs: { ...SMALL_DAY.serviceMs, prepare: [600_000, 600_000] },
    });
    expect(violations).toMatch(/queue prepare kept an item waiting/);
  });

  it("a job that fails every time", async () => {
    const violations = await broke(SMALL_DAY, {
      jobWork: (work) => async (claim) => {
        if (claim.item.queue === "print" && claim.item.orderId === "ord_sim_7") {
          throw new SimulatedFault("poison job");
        }
        await work(claim);
      },
    });
    expect(violations).toMatch(/queue print still holds 1 items/);
  });

  it("a publisher that stops, so withdrawals and freshness stop reaching scans", async () => {
    const { report, violations } = await runWorkload(SMALL_DAY, { edge: publisherStops });
    expect(violations.join("\n")).toMatch(/scans of a live edition were refused/);
    // Even with a stale manifest the real decision code refuses without asking the database.
    expect(report.scans.simulated_scan_database_calls).toBe(0);
  });

  it("a scan that falls back to the database when the manifest is stale", async () => {
    const violations = await broke(SMALL_DAY, {
      edge: (deps) => {
        const stopped = publisherStops(deps);
        return {
          ...stopped,
          scan: async (editionId) => {
            const result = await stopped.scan(editionId);
            if (result.reason === "stale_manifest") await deps.db.readCatalogue();
            return result;
          },
        };
      },
    });
    expect(violations).toMatch(/database calls were made while serving generic scans/);
  });

  it("an inbox that forgets an event id after an hour", async () => {
    class ForgetsAfterAnHour extends MemoryDatabase {
      private readonly storedAt = new Map<string, number>();
      override async storeEvent(event: InboxEvent): Promise<"stored" | "duplicate"> {
        const before = this.storedAt.get(event.eventId);
        if (before !== undefined && this.clock.now() - before < HOUR) return "duplicate";
        this.storedAt.set(event.eventId, this.clock.now());
        this.insertEvent(event);
        return "stored";
      }
    }
    const violations = await broke(SMALL_DAY, { database: ForgetsAfterAnHour });
    expect(violations).toMatch(/events were applied more than once/);
  });

  // The two usual ways a worker loses a job when the provider cannot be reached.
  type JobWork = NonNullable<Overrides["jobWork"]>;
  const finishesAfterFailure =
    (queue: QueueName): JobWork =>
    (work, db) =>
    async (claim) => {
      try {
        await work(claim);
      } catch (error) {
        if (claim.item.queue !== queue) throw error;
        await db.completeJob(claim, () => ({}));
      }
    };
  const finishesBeforeCall =
    (queue: QueueName): JobWork =>
    (work, db) =>
    async (claim) => {
      if (claim.item.queue === queue) await db.completeJob(claim, () => ({}));
      await work(claim);
    };
  const unsentEmails = /queued emails never reached the mail provider/;
  const unsentPrints = /queued print jobs never reached the print vendor/;

  it.each([
    ["a dropped email: the job is finished although the send failed", finishesAfterFailure("email"), unsentEmails],
    ["a dropped email: the job is finished before the send", finishesBeforeCall("email"), unsentEmails],
    ["a dropped print job: the job is finished although the call failed", finishesAfterFailure("print"), unsentPrints],
    ["a dropped print job: the job is finished before the call", finishesBeforeCall("print"), unsentPrints],
  ])("%s", async (_name, jobWork, expected) => {
    // No crashes, so the only errors to mishandle are the providers'.
    const violations = await broke(
      { ...SMALL_DAY, faults: { ...SMALL_DAY.faults, completionCrash: 0 } },
      { jobWork },
    );
    expect(violations).toMatch(expected);
    expect(violations).not.toMatch(expected === unsentEmails ? unsentPrints : unsentEmails);
  });

  it("a shipped callback ignored until the submission is recorded", async () => {
    // Many lost replies, so that callbacks really do arrive before the submission is recorded.
    const violations = await broke(
      { ...SMALL_DAY, faults: { ...SMALL_DAY.faults, providerReplyLost: 0.2 } },
      {
        decide: (event) => (order) =>
          event.type === "print.shipped" && order.status === "paid" ? {} : decideEvent(event)(order),
      },
    );
    expect(violations).toMatch(/orders ended in the wrong state/);
  });

  it("a payment applied without looking at the order's state", async () => {
    const violations = await broke(
      { ...SMALL_DAY, refundShare: 0.2 },
      {
        decide: (event) => (order) => {
          const paid = event.type === "checkout.session.completed" && event.paid;
          return decideEvent(event)(paid ? { ...order, status: "awaiting_payment" } : order);
        },
      },
    );
    expect(violations).toMatch(/orders ended in the wrong state/);
  });
});
