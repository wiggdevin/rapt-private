import { describe, expect, it } from "vitest";
import { QA_DEFAULT_CONFIG, qaConfigVersion } from "../../src/qa/config.js";
import { InMemoryExceptionQueue } from "../../src/qa/memory.js";
import type { QaReasonCode } from "../../src/qa/reasons.js";
import { qaAssetDisposition } from "../../src/qa/service.js";
import type { QaDecisionRecord } from "../../src/qa/types.js";
import { goodMeasurements } from "./records.js";

function decision(n: number, over: Partial<QaDecisionRecord> = {}): QaDecisionRecord {
  return {
    decisionId: `qad_${n}`,
    orderId: `ord-${n}`,
    orderGeneration: 1,
    assetSha256: "a".repeat(64),
    assetKind: "print_composite",
    inputFingerprint: "f",
    outcome: "exception",
    reasonCodes: ["image_blurry"],
    findings: [],
    measurements: goodMeasurements(),
    thresholds: QA_DEFAULT_CONFIG.thresholds.print_composite,
    configVersion: qaConfigVersion(QA_DEFAULT_CONFIG),
    visionModelId: null,
    visionModelVersion: null,
    decidedAt: "2027-01-10T12:00:00.000Z",
    ...over,
  };
}

function setup() {
  let nowMs = Date.UTC(2027, 0, 10, 12);
  const queue = new InMemoryExceptionQueue({ now: () => new Date(nowMs), claimLeaseMs: 60_000 });
  return { queue, advance: (ms: number) => (nowMs += ms) };
}
const code = (c: string) => expect.objectContaining({ code: c });

describe("InMemoryExceptionQueue", () => {
  it("enqueues once per decision and takes only exceptions", async () => {
    const { queue } = setup();
    const first = await queue.enqueue(decision(1));
    await queue.claim(first.exceptionId, "rev-1");
    expect((await queue.enqueue(decision(1))).status).toBe("claimed");
    expect(await queue.list()).toHaveLength(1);
    await expect(queue.enqueue(decision(2, { outcome: "auto_approve" }))).rejects.toEqual(code("not_an_exception"));
  });

  it("gives a claim to one reviewer until it expires", async () => {
    const { queue, advance } = setup();
    const { exceptionId } = await queue.enqueue(decision(1));
    const results = await Promise.allSettled([queue.claim(exceptionId, "rev-1"), queue.claim(exceptionId, "rev-2")]);
    expect(results.map((r) => r.status)).toEqual(["fulfilled", "rejected"]);
    advance(59_999);
    await expect(queue.claim(exceptionId, "rev-2")).rejects.toEqual(code("already_claimed"));
    advance(1);
    await expect(queue.resolve(exceptionId, "rev-1", "approve")).rejects.toEqual(code("not_claimed_by_reviewer"));
    expect((await queue.claim(exceptionId, "rev-2")).claimedBy).toBe("rev-2");
  });

  it("resolves only for the claiming reviewer, once", async () => {
    const { queue } = setup();
    const { exceptionId } = await queue.enqueue(decision(1));
    await expect(queue.resolve(exceptionId, "rev-1", "approve")).rejects.toEqual(code("not_claimed_by_reviewer"));
    await queue.claim(exceptionId, "rev-1");
    await expect(queue.resolve(exceptionId, "rev-2", "approve")).rejects.toEqual(code("not_claimed_by_reviewer"));
    const done = await queue.resolve(exceptionId, "rev-1", "approve");
    expect(done).toMatchObject({ status: "resolved", resolution: "approve", resolvedBy: "rev-1" });
    expect(await queue.resolve(exceptionId, "rev-1", "approve")).toEqual(done);
    await expect(queue.resolve(exceptionId, "rev-1", "reject")).rejects.toEqual(code("already_resolved"));
    await expect(queue.claim(exceptionId, "rev-2")).rejects.toEqual(code("already_resolved"));
  });

  it("will not approve bytes that are not the expected asset", async () => {
    const { queue } = setup();
    const { exceptionId } = await queue.enqueue(decision(1, { reasonCodes: ["asset_hash_mismatch"] }));
    await queue.claim(exceptionId, "rev-1");
    await expect(queue.resolve(exceptionId, "rev-1", "approve")).rejects.toEqual(code("approval_not_allowed"));
    expect((await queue.resolve(exceptionId, "rev-1", "request_reupload")).resolution).toBe("request_reupload");
  });

  it("keeps emails out of reviewer ids and reports unknown rows", async () => {
    const { queue } = setup();
    const { exceptionId } = await queue.enqueue(decision(1));
    await expect(queue.claim(exceptionId, "someone@example.com")).rejects.toEqual(code("invalid_reviewer"));
    await expect(queue.claim("qax_nope", "rev-1")).rejects.toEqual(code("not_found"));
  });

  it("lists oldest first with filters and pages, and returns copies", async () => {
    const { queue } = setup();
    const reasons: QaReasonCode[][] = [["image_blurry"], ["too_dark"], ["image_blurry", "too_dark"]];
    for (let i = 0; i < 3; i++) await queue.enqueue(decision(i + 1, { reasonCodes: reasons[i]! }));
    const orders = (rows: Awaited<ReturnType<typeof queue.list>>) => rows.map((r) => r.decision.orderId);
    expect(orders(await queue.list())).toEqual(["ord-1", "ord-2", "ord-3"]);
    expect(orders(await queue.list({ reasonCode: "too_dark" }))).toEqual(["ord-2", "ord-3"]);
    expect(orders(await queue.list({ orderId: "ord-2" }))).toEqual(["ord-2"]);
    const page = await queue.list({ limit: 2 });
    expect(orders(await queue.list({ after: page[1]!.exceptionId }))).toEqual(["ord-3"]);

    page[0]!.decision.reasonCodes.length = 0;
    expect((await queue.findByDecision("qad_1"))!.decision.reasonCodes).toEqual(["image_blurry"]);

    await queue.claim("qax_qad_1", "rev-1");
    await queue.resolve("qax_qad_1", "rev-1", "reject");
    expect(orders(await queue.list())).toEqual(["ord-2", "ord-3"]);
    expect(orders(await queue.list({ statuses: ["resolved"] }))).toEqual(["ord-1"]);
  });
});

describe("qaAssetDisposition", () => {
  it("is printable only after an automatic or a human approval of this very decision", async () => {
    expect(qaAssetDisposition(decision(1, { outcome: "auto_approve", reasonCodes: [] }), null)).toBe("printable");
    expect(qaAssetDisposition(decision(1, { outcome: "reject", reasonCodes: ["image_blank"] }), null)).toBe("blocked");
    expect(qaAssetDisposition(decision(1), null)).toBe("awaiting_review");

    const expected = { approve: "printable", reject: "blocked", request_reupload: "needs_reupload" } as const;
    for (const [resolution, disposition] of Object.entries(expected)) {
      const { queue } = setup();
      const { exceptionId } = await queue.enqueue(decision(1));
      expect(qaAssetDisposition(decision(1), await queue.claim(exceptionId, "rev-1"))).toBe("awaiting_review");
      const row = await queue.resolve(exceptionId, "rev-1", resolution as keyof typeof expected);
      expect(qaAssetDisposition(decision(1), row)).toBe(disposition);
      expect(qaAssetDisposition(decision(2), row)).toBe("awaiting_review");
    }
  });
});
