import { afterAll, beforeAll, expect, it } from "vitest";
import { PostgresDeletionStore } from "../../src/db/deletion-store.js";
import { violatesConstraint } from "../../src/db/errors.js";
import {
  DeletionNotReadyError,
  InMemoryDeletionStore,
  InMemoryMediaBucket,
  RaceFreeDeletionFence,
  type DurableDeletionStore,
} from "../../src/deletion/fence.js";
import { checkSweepRecords, type Clock } from "../deletion/fence-kit.js";
import { openHarness, type Harness } from "./deletion-fixture.js";
import { describeWithDatabase } from "./support.js";

const LIMITS = {
  maxTokenLifeSeconds: 120,
  maxJobRuntimeSeconds: 300,
  maxUploadTransferSeconds: 200,
  clockSkewSeconds: 5,
  transactionDelaySeconds: 5,
};
const HORIZON_MS = 630_000;
const PRINT = { copyId: "print-1", kind: "print_vendor" as const };

/** A fence with an ordinary bucket for media and a backup that keeps versions. */
function fenceOn(store: DurableDeletionStore, clock: Clock) {
  const now = () => new Date(clock.nowMs());
  const media = new InMemoryMediaBucket(now);
  const backup = new InMemoryMediaBucket(now, { keepsVersions: true });
  const fence = new RaceFreeDeletionFence({ media, others: [backup] }, store, { limits: LIMITS, pauseAfter: async () => {} });
  return { fence, media, backup, keys: async () => [...(await media.keys()), ...(await backup.keys())] };
}
const errorOf = (promise: Promise<unknown>) => promise.then(() => undefined, (error: unknown) => error);

/** A whole deletion, from the upload links to FINAL, and then a late file. Answers with all that the store keeps. */
async function deleteOrder(store: DurableDeletionStore, clock: Clock, orderId: string) {
  const startMs = clock.nowMs();
  const { fence, media, backup, keys } = fenceOn(store, clock);
  const finalize = () => fence.finalizeSweepAndIssueReceipt({ orderId });

  await fence.registerActiveOrder(orderId);
  const used = await fence.issueSingleKeyStagingGrant(orderId, 1);
  await clock.advance(1_000);
  const open = await fence.issueSingleKeyStagingGrant(orderId, 2);
  expect([used.expiresAtMs, open.expiresAtMs]).toEqual([startMs + 120_000, startMs + 121_000]);
  const { etag } = await media.putObject(used.key, "photo", used.expiresAtMs);
  const promotion = { orderId, jobGeneration: 1, stagingKey: used.key, verifiedEtag: etag, finalFilename: "photo.jpg" };
  expect(await fence.promoteStagingToFinal(promotion)).toEqual({ promoted: true });
  await backup.putObject(`orders/${orderId}/photo.jpg`, "photo");
  await backup.deleteObject(`orders/${orderId}/photo.jpg`); // Leaves the bytes behind a delete marker.
  expect(await store.authorizeExternalCopy({ orderId, generation: 1, ...PRINT })).toEqual({ ok: true });

  await clock.advance(1_000);
  const horizonExpiresAtMs = clock.nowMs() + HORIZON_MS;
  expect(await fence.initiateDeletion(orderId)).toMatchObject({ deletionState: "DELETING", horizonExpiresAtMs });
  expect(await keys()).toEqual([]);
  expect(await fence.promoteStagingToFinal(promotion)).toEqual({ promoted: false, reason: "order_state_DELETING" });
  await expect(fence.issueSingleKeyStagingGrant(orderId, 3)).rejects.toThrow("order_state_DELETING");
  await store.closeExternalCopies({ orderId, copies: [] });

  // The link that was still open is used, and the second sweep has to wait for it.
  await media.putObject(open.key, "second photo", open.expiresAtMs);
  await clock.advance(HORIZON_MS - 1);
  await expect(finalize()).rejects.toMatchObject({ code: "horizon_not_passed", retryAtMs: horizonExpiresAtMs });
  expect(await keys()).toEqual([open.key]);
  await clock.advance(1);
  expect(await finalize()).toMatchObject({ status: "PROVISIONAL", externalCopies: { print_vendor: "outstanding" } });
  expect(await keys()).toEqual([]);

  await clock.advance(1_000);
  const confirmation = { orderId, copyId: PRINT.copyId, confirmedBy: "vendor", evidenceRef: "statement-1" };
  const final = await fence.confirmExternalDeletion(confirmation);
  expect(final).toMatchObject({ status: "FINAL", externalCopies: { print_vendor: "confirmed" } });

  await clock.advance(1_000);
  await backup.putObject(`orders/${orderId}/late.jpg`, "late");
  expect(await fence.scanForOrphans()).toEqual({ cleaned: [orderId], failed: [], unclear: [], unknownOrders: [] });
  expect(await keys()).toEqual([]);
  const correction = { correctsRevision: final!.revision, correctionOpenedAt: new Date(clock.nowMs()).toISOString() };
  const reopened = { status: "PROVISIONAL", internalPrefixEmptyVerifiedAt: null, ...correction };
  expect(await store.getReceipt(orderId)).toMatchObject(reopened);
  await clock.advance(1_000);
  expect(await finalize()).toMatchObject({ status: "FINAL", ...correction });

  return {
    order: await store.getOrder(orderId),
    grants: await store.listStagingGrants(orderId),
    promotions: await store.listPromotions(orderId),
    copies: await store.listExternalCopies(orderId),
    sweeps: await store.listSweeps(orderId),
    receipts: await store.listReceiptRevisions(orderId),
    incidents: await store.listIncidents(orderId),
  };
}

describeWithDatabase("the deletion fence on Postgres", (t) => {
  let harness: Harness;
  beforeAll(async () => void (harness = await openHarness(t, (database, append) => new PostgresDeletionStore(database, append))));
  afterAll(() => harness?.close());

  it("deletes an order from its upload links to FINAL, corrects the receipt for a late file, and keeps what the in-memory store keeps", async () => {
    const { store, clock, deleteOrderLogs } = await harness.open();
    let nowMs = clock.nowMs();
    const onPostgres = await deleteOrder(store, clock, "whole");
    expect(onPostgres.receipts.map(({ status }) => status)).toEqual([
      "PROVISIONAL", // The start.
      "PROVISIONAL", // Our storage is empty, the vendor still has a copy.
      "PROVISIONAL", // The vendor confirmed.
      "FINAL",
      "PROVISIONAL", // The late file.
      "FINAL",
    ]);
    expect(onPostgres.incidents).toMatchObject([{ contradictsRevision: 4, leftovers: 1 }]);
    expect(await deleteOrderLogs("whole")).toEqual([[2], [2]]);

    const inMemory = new InMemoryDeletionStore(() => new Date(nowMs));
    const sameClock = { nowMs: () => nowMs, advance: async (ms: number) => void (nowMs += ms) };
    expect(onPostgres).toEqual(await deleteOrder(inMemory, sameClock, "whole"));
  });

  checkSweepRecords(() => harness.open());

  it("releases a promotion wherever its connection breaks, and finishes the deletion", { timeout: 30_000 }, async () => {
    const { store, clock, cut } = await harness.open();
    const seen = { promoted: 0, failed: 0 };
    for (let point = 1, isCut = true; isCut; point++) {
      const orderId = `broken-${point}`;
      const { fence, media, keys } = fenceOn(store, clock);
      await fence.registerActiveOrder(orderId);
      const { key: stagingKey, expiresAtMs } = await fence.issueSingleKeyStagingGrant(orderId, 1);
      const { etag: verifiedEtag } = await media.putObject(stagingKey, "photo", expiresAtMs);
      const promotion = { orderId, jobGeneration: 1, stagingKey, verifiedEtag, finalFilename: "photo.jpg" };
      let failure: unknown;
      isCut = await cut(async () => void (failure = await errorOf(fence.promoteStagingToFinal(promotion))), point);
      // Without an answer to the registration nothing is copied. After it, only the release can break, and it is repeated.
      expect(await media.keys("orders/")).toHaveLength(failure === undefined ? 1 : 0);
      if (isCut) seen[failure === undefined ? "promoted" : "failed"]++;
      expect(await store.listPromotions(orderId)).toEqual([]);

      await fence.initiateDeletion(orderId);
      await store.closeExternalCopies({ orderId, copies: [] });
      await clock.advance(HORIZON_MS);
      expect(await fence.finalizeSweepAndIssueReceipt({ orderId })).toMatchObject({ status: "FINAL" });
      expect(await keys()).toEqual([]);
    }
    expect(Math.min(seen.promoted, seen.failed)).toBeGreaterThan(1);
  });

  it("answers with the start and the horizon that were stored, and waits for that horizon", { timeout: 30_000 }, async () => {
    const { store, clock, overlap } = await harness.open();
    let later = 0;
    for (let point = 1, isReached = true; isReached; point++) {
      const orderId = `later-${point}`;
      const { fence } = fenceOn(store, clock);
      await fence.registerActiveOrder(orderId);
      const askedAtMs = clock.nowMs();
      let answer: unknown;
      isReached = await overlap(async () => void (answer = await fence.initiateDeletion(orderId)), () => clock.advance(17), point);
      const order = (await store.getOrder(orderId))!;
      const { deletionStartedAtMs, horizonExpiresAtMs: retryAtMs } = order;
      expect(answer).toEqual(order);
      expect(retryAtMs).toBe(deletionStartedAtMs! + HORIZON_MS);
      if (isReached && deletionStartedAtMs! > askedAtMs) later++;

      await store.closeExternalCopies({ orderId, copies: [] });
      await clock.advance(retryAtMs! - 1 - clock.nowMs());
      const finalize = () => fence.finalizeSweepAndIssueReceipt({ orderId });
      await expect(finalize()).rejects.toMatchObject({ code: "horizon_not_passed", retryAtMs });
      await clock.advance(1);
      expect(await finalize()).toMatchObject({ status: "FINAL" });
    }
    expect(later).toBeGreaterThan(1);
  });

  // Many short deletions, one for each pause point of the step, so they get more time than other tests.
  const steps = ["promote", "initiate", "finalize", "confirm", "scan"] as const;
  it.each(steps)("goes on when the clock went back during a call and the call is repeated: %s", { timeout: 30_000 }, async (step) => {
    const { store, clock, overlap } = await harness.open();
    const isBehind = (error: unknown) => error instanceof DeletionNotReadyError && error.code === "clock_behind_receipt";
    const seen = { refused: 0, beforeStart: 0, behind: 0 };
    for (let point = 1, isReached = true; isReached; point++) {
      const orderId = `${step}-${point}`;
      const { fence, media, keys } = fenceOn(store, clock);
      /** Runs one step of the deletion. It is only disturbed if this round is about it. */
      const run = async (name: (typeof steps)[number], call: () => Promise<unknown>, check?: () => Promise<void>) => {
        if (name === step) {
          await clock.advance(10); // The step back must not reach what happened before.
          let failure: unknown;
          isReached = await overlap(async () => void (failure = await errorOf(call())), () => clock.advance(-1), point);
          if (failure !== undefined) {
            seen.refused++;
            if (!isBehind(failure)) expect(violatesConstraint(failure, "deletion_time"), `${orderId}: ${String(failure)}`).toBe(true);
            await check?.();
            // Once more, on the same clock. Only a check after a confirmation has to wait until the clock caught up.
            failure = await errorOf(call());
            if (isBehind(failure)) {
              seen.behind++;
              await clock.advance(1);
              await call();
            } else if (failure !== undefined) throw failure;
          }
          await clock.advance(1); // No receipt is ahead of the next step.
        } else await call();
      };

      await fence.registerActiveOrder(orderId);
      const { key: stagingKey, expiresAtMs } = await fence.issueSingleKeyStagingGrant(orderId, 1);
      const { etag: verifiedEtag } = await media.putObject(stagingKey, "photo", expiresAtMs);
      const finalFilename = "photo.jpg";
      const promotion = { orderId, jobGeneration: 1, stagingKey, verifiedEtag, finalFilename };
      await run("promote", async () => expect(await fence.promoteStagingToFinal(promotion)).toEqual({ promoted: true }));
      expect(await store.listPromotions(orderId)).toEqual([]);
      const copy = { copyId: `${orderId}-print`, kind: PRINT.kind };
      await store.authorizeExternalCopy({ orderId, generation: 1, ...copy });

      await run("initiate", () => fence.initiateDeletion(orderId), async () => {
        const order = (await store.getOrder(orderId))!;
        if (order.deletionState !== "ACTIVE") return;
        // Nothing was stored, so nothing was removed either.
        expect(order).toMatchObject({ orderGeneration: 1, durableDeleteRecorded: false });
        expect(await store.getReceipt(orderId)).toBeNull();
        expect(await keys()).toHaveLength(2);
        seen.beforeStart++;
      });
      const { firstSweepDoneAtMs, horizonExpiresAtMs } = (await store.getOrder(orderId))!;
      expect(firstSweepDoneAtMs).toEqual(expect.any(Number));
      await store.closeExternalCopies({ orderId, copies: [] });
      await clock.advance(horizonExpiresAtMs! - clock.nowMs());

      const finalize = () => fence.finalizeSweepAndIssueReceipt({ orderId });
      await run("finalize", finalize);
      const { copyId } = copy;
      await run("confirm", () => fence.confirmExternalDeletion({ orderId, copyId, confirmedBy: "vendor", evidenceRef: "e" }));
      expect(await store.getReceipt(orderId)).toMatchObject({ status: "FINAL" });

      await media.putObject(`orders/${orderId}/late.jpg`, "late");
      const scan = async () => {
        const { cleaned, failed } = await fence.scanForOrphans();
        if (failed.length > 0) seen.refused++;
        return [...cleaned, ...failed];
      };
      await run("scan", async () => expect(await scan()).toEqual([orderId]));
      // The scan answers with a list instead of an error.
      if ((await keys()).length > 0) expect(await scan()).toEqual([orderId]);
      expect(await store.listIncidents(orderId)).toHaveLength(1);
      expect(await finalize()).toMatchObject({ status: "FINAL", correctsRevision: expect.any(Number) });
      expect(await keys()).toEqual([]);
    }
    // A promotion is never refused for this, so it is always released.
    expect(seen.refused > 0).toBe(step !== "promote");
    expect(seen.beforeStart > 0).toBe(step === "initiate");
    if (step === "initiate") expect(seen.refused).toBeGreaterThan(seen.beforeStart);
    expect(seen.behind > 0).toBe(step === "confirm");
  });
});
