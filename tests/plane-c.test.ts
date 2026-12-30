import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { InMemoryMediaBucket, RaceFreeDeletionFence } from "../src/deletion/fence.js";
import { evaluateGenericScan, signEdgeManifest, verifyEdgeManifest } from "../src/edge/manifest.js";
import { evaluateAutomatedQaGate } from "../src/qa/gate.js";
import { verifyStripeWebhookSignature } from "../src/stripe/webhooks.js";

const FAKE_SHA = "a".repeat(64);
const FAKE_SHA_WITHDRAWN = "b".repeat(64);

describe("rapt-private Plane C Core", () => {
  it("evaluates public scans purely from signed R2 edge manifest and blocks withdrawn editions/bundles", () => {
    const key = "test-edge-signing-key";
    const manifest = signEdgeManifest(
      {
        manifest_version: 1,
        ledger_seq: 42,
        release_epoch: 1,
        generated_at: "2027-01-10T12:00:00.000Z",
        signature_kid: "edge-k1",
        tombstoned_editions: ["revoked-ed"],
        tombstoned_bundles: [FAKE_SHA_WITHDRAWN],
        editions: {
          "date-book-v1": {
            edition_id: "date-book-v1",
            design_id: "our-date-book",
            bundle_sha256: FAKE_SHA,
            bundle_url: `https://cdn.raptcards.com/r/${FAKE_SHA}/`,
            min_shell_version: "1.0.0",
            generic_public: true,
            status: "active",
            publication_rev: 1,
            release_epoch: 1,
            updated_at: "2027-01-10T12:00:00.000Z",
          },
          "private-only-v1": {
            edition_id: "private-only-v1",
            design_id: "private-only",
            bundle_sha256: FAKE_SHA,
            bundle_url: `https://cdn.raptcards.com/r/${FAKE_SHA}/`,
            min_shell_version: "1.0.0",
            generic_public: false,
            status: "active",
            publication_rev: 1,
            release_epoch: 1,
            updated_at: "2027-01-10T12:00:00.000Z",
          },
          "tombstoned-bundle-ed": {
            edition_id: "tombstoned-bundle-ed",
            design_id: "old",
            bundle_sha256: FAKE_SHA_WITHDRAWN,
            bundle_url: `https://cdn.raptcards.com/r/${FAKE_SHA_WITHDRAWN}/`,
            min_shell_version: "1.0.0",
            generic_public: true,
            status: "active",
            publication_rev: 1,
            release_epoch: 1,
            updated_at: "2027-01-10T12:00:00.000Z",
          },
        },
      },
      key,
    );

    expect(verifyEdgeManifest(manifest, key)).toBe(true);
    expect(evaluateGenericScan(manifest, "date-book-v1", key)).toEqual({
      allowed: true,
      reason: "active",
      bundleUrl: `https://cdn.raptcards.com/r/${FAKE_SHA}/`,
    });
    expect(evaluateGenericScan(manifest, "revoked-ed", key).reason).toBe("withdrawn_edition");
    expect(evaluateGenericScan(manifest, "tombstoned-bundle-ed", key).reason).toBe("withdrawn_edition");
    expect(evaluateGenericScan(manifest, "private-only-v1", key).reason).toBe("requires_copy_check");
    expect(evaluateGenericScan(manifest, "date-book-v1", "wrong-key").reason).toBe("invalid_signature");
  });

  it("enforces race-free DELETING fence during active Mode B worker and PROVISIONAL -> FINAL external receipt", async () => {
    const bucket = new InMemoryMediaBucket();
    const fence = new RaceFreeDeletionFence(bucket);
    fence.registerActiveOrder("ord-100");

    // Active worker receives single-key staging grant (gen 1)
    const grant = fence.issueSingleKeyStagingGrant("ord-100", 1);
    await bucket.putObject(grant.key, "rendered-face-clip-bytes");

    // Refund arrives while worker is mid-flight -> terminal DELETING + sweep
    const provisional = await fence.executeDeletion({
      orderId: "ord-100",
      externalCopies: {
        ai_vendor: "confirmed",
        downloaded_print_composite: "not_applicable",
        print_vendor: "outstanding", // Prodigi 7-day deletion window
      },
    });
    expect(provisional.status).toBe("PROVISIONAL");

    // Late worker finishes and writes to staging & tries to promote -> MUST BE REJECTED!
    await bucket.putObject(grant.key, "late-straggler-bytes");
    const promoteAttempt = await fence.promoteStagingToFinal({
      orderId: "ord-100",
      jobGeneration: grant.generation,
      stagingKey: grant.key,
      finalFilename: "final.mp4",
    });
    expect(promoteAttempt.promoted).toBe(false);
    expect(await bucket.listPrefix("orders/ord-100/")).toEqual([]);

    // Once Prodigi confirms deletion -> receipt transitions PROVISIONAL -> FINAL
    const finalReceipt = fence.confirmExternalDeletion("ord-100", "print_vendor");
    expect(finalReceipt.status).toBe("FINAL");
    expect(finalReceipt.finalizedAt).toBeDefined();
  });

  it("auto-approves clean cards for 1,000/day scale, escalates borderline crops, and auto-rejects safety violations", () => {
    expect(
      evaluateAutomatedQaGate({
        orderId: "o1",
        faceVisibilityScore: 0.96,
        cropAlignmentScore: 0.94,
        qrReadabilityScore: 0.99,
        safetyPass: true,
        printDpi: 300,
      }).decision,
    ).toBe("auto_approved");

    const flagged = evaluateAutomatedQaGate({
      orderId: "o2",
      faceVisibilityScore: 0.72,
      cropAlignmentScore: 0.91,
      qrReadabilityScore: 0.98,
      safetyPass: true,
      printDpi: 300,
    });
    expect(flagged.decision).toBe("escalate_human_exception");
    expect(flagged.reasons).toContain("low_face_visibility:0.72");

    expect(
      evaluateAutomatedQaGate({
        orderId: "o3",
        faceVisibilityScore: 0.99,
        cropAlignmentScore: 0.99,
        qrReadabilityScore: 0.99,
        safetyPass: false,
        printDpi: 300,
      }).decision,
    ).toBe("auto_rejected");
  });

  it("verifies valid Stripe HMAC-SHA256 webhook signatures and rejects tampering or replay", () => {
    const secret = "whsec_test_secret";
    const body = JSON.stringify({ id: "evt_123", type: "charge.refunded", data: { object: { id: "ch_1" } } });
    const ts = 1700000000;
    const sig = createHmac("sha256", secret).update(`${ts}.${body}`).digest("hex");

    const evt = verifyStripeWebhookSignature(body, `t=${ts},v1=${sig}`, secret, ts + 10);
    expect(evt.type).toBe("charge.refunded");
    expect(() => verifyStripeWebhookSignature(body, `t=${ts},v1=${sig}`, secret, ts + 999)).toThrow(/tolerance/);
    expect(() => verifyStripeWebhookSignature(body, `t=${ts},v1=${"0".repeat(64)}`, secret, ts + 10)).toThrow(/Invalid/);
  });
});
