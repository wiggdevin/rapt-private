import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  InMemoryDeletionStore,
  InMemoryMediaBucket,
  RaceFreeDeletionFence,
} from "../src/deletion/fence.js";
import { evaluateGenericScan, signEdgeManifest, verifyEdgeManifest } from "../src/edge/manifest.js";
import { evaluateAutomatedQaGate } from "../src/qa/gate.js";
import { verifyStripeWebhookSignature } from "../src/stripe/webhooks.js";

const FAKE_SHA = "a".repeat(64);
/** A horizon of 60 seconds. */
const SHORT_LIMITS = {
  maxTokenLifeSeconds: 30,
  maxJobRuntimeSeconds: 10,
  maxUploadTransferSeconds: 10,
  clockSkewSeconds: 5,
  transactionDelaySeconds: 5,
};
const PRINT = { copyId: "print-1", kind: "print_vendor" } as const;
const PRINT_CONFIRMATION = { copyId: PRINT.copyId, confirmedBy: "print-partner", evidenceRef: "statement-1" };

describe("rapt-private Hardened Plane C Core", () => {
  it("normalizes extra DB fields before signing and enforces manifest currency (TTL + minRequiredLedgerSeq)", () => {
    const key = "test-edge-signing-key";
    const unsignedWithExtra = {
      manifest_version: 1 as const,
      ledger_seq: 42,
      release_epoch: 1,
      generated_at: "2027-01-10T12:00:00.000Z",
      signature_kid: "edge-k1",
      tombstoned_editions: ["revoked-ed"],
      tombstoned_bundles: [],
      extraDbColumn: "should-be-stripped-before-signing",
      editions: {
        "date-book-v1": {
          edition_id: "date-book-v1",
          design_id: "our-date-book",
          bundle_sha256: FAKE_SHA,
          bundle_url: `https://cdn.raptcards.com/r/${FAKE_SHA}/`,
          min_shell_version: "1.0.0",
          generic_public: true,
          status: "active" as const,
          publication_rev: 1,
          release_epoch: 1,
          updated_at: "2027-01-10T12:00:00.000Z",
        },
      },
    };

    const manifest = signEdgeManifest(unsignedWithExtra, key);
    expect(verifyEdgeManifest(manifest, key)).toBe(true);

    // Fresh manifest passes
    const freshNow = new Date("2027-01-10T12:02:00.000Z");
    expect(evaluateGenericScan(manifest, "date-book-v1", key, { now: freshNow }).allowed).toBe(true);

    // Stale manifest (>5 min old) fails closed!
    const staleNow = new Date("2027-01-10T12:10:00.000Z");
    expect(evaluateGenericScan(manifest, "date-book-v1", key, { now: staleNow }).reason).toBe("stale_manifest");

    // Manifest lagging behind a newer known withdrawal ledger_seq fails closed!
    expect(
      evaluateGenericScan(manifest, "date-book-v1", key, { now: freshNow, minRequiredLedgerSeq: 43 }).reason,
    ).toBe("stale_manifest");
  });

  it("enforces durable DELETING fence, horizon wait, version+multipart cleanup, non-reopen & zero stray objects past FINAL", async () => {
    let clockMs = Date.UTC(2027, 0, 10, 12, 0, 0);
    const now = () => new Date(clockMs);
    const bucket = new InMemoryMediaBucket(now, { keepsVersions: true });
    const store = new InMemoryDeletionStore(now);
    const fence = new RaceFreeDeletionFence({ media: bucket, others: [] }, store, { limits: SHORT_LIMITS });

    await fence.registerActiveOrder("ord-100");
    const grant = await fence.issueSingleKeyStagingGrant("ord-100", 1);
    const { etag } = await bucket.putObject(grant.key, "rendered-face-clip-bytes", grant.expiresAtMs);
    bucket.startMultipartUpload("staging/ord-100/1/mp-1");

    // Refund arrives -> terminal DELETING & durable DELETE_ORDER recorded
    const deleting = await fence.initiateDeletion("ord-100");
    expect(deleting.deletionState).toBe("DELETING");
    expect(store.durableDeleteLog).toEqual([{ orderId: "ord-100", orderGeneration: 2 }]);

    // Terminal order CANNOT be reset by registerActiveOrder, and retry does NOT double-increment generation
    await expect(fence.registerActiveOrder("ord-100")).rejects.toThrow(/terminal/);
    const retried = await fence.initiateDeletion("ord-100");
    expect(retried.orderGeneration).toBe(2);

    // Sweeping BEFORE horizon elapses MUST be refused!
    await store.closeExternalCopies({ orderId: "ord-100", copies: [PRINT] });
    await expect(fence.finalizeSweepAndIssueReceipt({ orderId: "ord-100" })).rejects.toThrow(/horizon/);

    // Advance clock past storage-enforced grant expiration horizon
    clockMs += 65_000;

    // Late worker trying to upload with expired grant is rejected by storage!
    await expect(bucket.putObject(grant.key, "too-late", grant.expiresAtMs)).rejects.toThrow(/expired/);
    // And trying to promote stale gen 1 is rejected!
    expect(
      (
        await fence.promoteStagingToFinal({
          orderId: "ord-100",
          jobGeneration: grant.generation,
          stagingKey: grant.key,
          verifiedEtag: etag,
          finalFilename: "final.mp4",
        })
      ).promoted,
    ).toBe(false);

    // Now sweep cleanly removes objects, versions, and multipart uploads -> issues PROVISIONAL receipt
    bucket.startMultipartUpload("staging/ord-100/1/mp-2");
    const provisional = await fence.finalizeSweepAndIssueReceipt({ orderId: "ord-100" });
    expect(provisional.status).toBe("PROVISIONAL");
    expect(await bucket.keys()).toEqual([]);

    // Confirming external vendor deletion promotes PROVISIONAL -> FINAL with zero stray objects
    const finalReceipt = await fence.confirmExternalDeletion({ orderId: "ord-100", ...PRINT_CONFIRMATION });
    expect(finalReceipt?.status).toBe("FINAL");
  });

  it("supports Stripe multi-v1 signing-secret rotation and never returns empty QA escalation reasons", () => {
    const secret = "whsec_new_rotated";
    const body = JSON.stringify({ id: "evt_rot", type: "charge.refunded", data: { object: { id: "ch_2" } } });
    const ts = 1700000000;
    const oldSig = "0".repeat(64);
    const newSig = createHmac("sha256", secret).update(`${ts}.${body}`).digest("hex");

    // Multiple v1 entries in header (old + new during rotation) MUST succeed!
    const evt = verifyStripeWebhookSignature(body, `t=${ts},v1=${oldSig},v1=${newSig}`, secret, ts + 5);
    expect(evt.id).toBe("evt_rot");

    // QA gate with all individual thresholds passing (0.86/0.86/0.95 -> avg 89 < 90) MUST provide non-empty reason!
    const esc = evaluateAutomatedQaGate({
      orderId: "o-mid",
      faceVisibilityScore: 0.86,
      cropAlignmentScore: 0.86,
      qrReadabilityScore: 0.95,
      safetyPass: true,
      printDpi: 300,
    });
    expect(esc.decision).toBe("escalate_human_exception");
    expect(esc.reasons.length).toBeGreaterThan(0);
  });

  it("handles concurrent promote vs delete without reopening DELETING, retries failed durable log, enforces >= grant expiry, and blocks FINAL on stray multiparts", async () => {
    let clockMs = Date.UTC(2027, 0, 10, 12, 0, 0);
    const now = () => new Date(clockMs);
    const bucket = new InMemoryMediaBucket(now);

    let failDurableOnce = true;
    class FaultyStore extends InMemoryDeletionStore {
      override async recordDurableDeleteOrder(orderId: string, orderGeneration: number): Promise<void> {
        if (failDurableOnce) {
          failDurableOnce = false;
          throw new Error("Simulated transient Log A outage");
        }
        return super.recordDurableDeleteOrder(orderId, orderGeneration);
      }
    }
    const store = new FaultyStore(now);
    const fence = new RaceFreeDeletionFence({ media: bucket, others: [] }, store, { limits: SHORT_LIMITS });

    await fence.registerActiveOrder("ord-race");
    const grant = await fence.issueSingleKeyStagingGrant("ord-race", 1);
    const { etag } = await bucket.putObject(grant.key, "payload", grant.expiresAtMs);

    // Exact boundary: now === grant.expiresAtMs MUST be rejected!
    clockMs = grant.expiresAtMs;
    await expect(bucket.putObject(grant.key, "exact-expiry", grant.expiresAtMs)).rejects.toThrow(/expired/);

    // Reset clock before expiry and run concurrent promoteStagingToFinal while initiateDeletion fails on durable log
    clockMs = Date.UTC(2027, 0, 10, 12, 0, 10);
    let releaseCopy!: () => void;
    const origCopy = bucket.copyObject.bind(bucket);
    bucket.copyObject = async (...args) => {
      await new Promise<void>((r) => {
        releaseCopy = r;
      });
      return origCopy(...args);
    };

    const promotePromise = fence.promoteStagingToFinal({
      orderId: "ord-race",
      jobGeneration: grant.generation,
      stagingKey: grant.key,
      verifiedEtag: etag,
      finalFilename: "final.mp4",
    });

    // Wait a tick so promote has acquired its slot and is paused inside copyObject
    await new Promise((r) => setTimeout(r, 5));

    // First initiateDeletion transitions ACTIVE -> DELETING, then fails durable log
    await expect(fence.initiateDeletion("ord-race")).rejects.toThrow(/Simulated transient/);

    // Unblock in-flight promotion so it finishes and releases its registration!
    releaseCopy();
    const promoRes = await promotePromise;
    expect(promoRes.promoted).toBe(true);

    // Order MUST STILL be DELETING (never clobbered back to ACTIVE!) and inFlightPromotions === 0
    const afterRace = await store.getOrder("ord-race");
    expect(afterRace?.deletionState).toBe("DELETING");
    expect(afterRace?.inFlightPromotions).toBe(0);
    expect(await store.listPromotions("ord-race")).toEqual([]);
    expect(afterRace?.durableDeleteRecorded).toBe(false);

    // Retrying initiateDeletion MUST now execute recordDurableDeleteOrder (never silently skipped!)
    const retried = await fence.initiateDeletion("ord-race");
    expect(retried.durableDeleteRecorded).toBe(true);
    expect(store.durableDeleteLog).toEqual([{ orderId: "ord-race", orderGeneration: 2 }]);

    // Advance past horizon and finalize sweep -> PROVISIONAL
    clockMs += 65_000;
    await store.closeExternalCopies({ orderId: "ord-race", copies: [PRINT] });
    const prov = await fence.finalizeSweepAndIssueReceipt({ orderId: "ord-race" });
    expect(prov.status).toBe("PROVISIONAL");

    // Inject a stray multipart upload -> confirmExternalDeletion MUST refuse FINAL!
    bucket.startMultipartUpload("staging/ord-race/2/stray-mp");
    await expect(
      fence.confirmExternalDeletion({ orderId: "ord-race", ...PRINT_CONFIRMATION }),
    ).rejects.toThrow(/Orphaned/);
    expect((await store.getReceipt("ord-race"))?.status).toBe("PROVISIONAL");
  });
});
