import { expect, it } from "vitest";
import type { ExceptionQueuePort, QaExceptionRecord } from "../../src/qa/ports.js";
import type { QaReasonCode } from "../../src/qa/reasons.js";
import type { QaDecisionRecord } from "../../src/qa/types.js";
import { decisionFor } from "./records.js";

export const QUEUE_START = Date.UTC(2027, 0, 10, 12);

/** The queue does not look at measurements, so these rows only need a reason. */
export const waiting = (n: number, over: Partial<QaDecisionRecord> = {}): QaDecisionRecord => ({
  ...decisionFor(n),
  decisionId: `qad_${n}`,
  outcome: "exception",
  reasonCodes: ["image_blurry"],
  ...over,
});
const code = (c: string) => expect.objectContaining({ code: c });

export interface QueueSetup {
  queue: ExceptionQueuePort;
  /** Queues a decision that the store under test knows. */
  enqueue: (decision: QaDecisionRecord) => Promise<QaExceptionRecord>;
  advance: (ms: number) => unknown;
}

/** What every queue has to do. `setup` gives an empty one with a lease of 60 s, and a clock that starts at `QUEUE_START`. */
export function queueTests(setup: () => QueueSetup | Promise<QueueSetup>): void {
  it("enqueues once per decision and takes only exceptions", async () => {
    const { queue, enqueue } = await setup();
    const first = await enqueue(waiting(1));
    await queue.claim(first.exceptionId, "rev-1");
    expect((await enqueue(waiting(1))).status).toBe("claimed");
    expect(await queue.list()).toHaveLength(1);
    await expect(enqueue(waiting(2, { outcome: "auto_approve" }))).rejects.toEqual(code("not_an_exception"));
  });

  it("gives a claim to one reviewer until it expires", async () => {
    const { queue, enqueue, advance } = await setup();
    const { exceptionId } = await enqueue(waiting(1));
    const results = await Promise.allSettled([queue.claim(exceptionId, "rev-1"), queue.claim(exceptionId, "rev-2")]);
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    const [winner, other] = results[0]!.status === "fulfilled" ? ["rev-1", "rev-2"] : ["rev-2", "rev-1"];
    await advance(59_999);
    await expect(queue.claim(exceptionId, other)).rejects.toEqual(code("already_claimed"));
    await advance(1);
    await expect(queue.resolve(exceptionId, winner, "approve")).rejects.toEqual(code("not_claimed_by_reviewer"));
    expect((await queue.claim(exceptionId, other)).claimedBy).toBe(other);
  });

  it("resolves only for the claiming reviewer, once", async () => {
    const { queue, enqueue } = await setup();
    const { exceptionId } = await enqueue(waiting(1));
    await expect(queue.resolve(exceptionId, "rev-1", "approve")).rejects.toEqual(code("not_claimed_by_reviewer"));
    await queue.claim(exceptionId, "rev-1");
    await expect(queue.resolve(exceptionId, "rev-2", "approve")).rejects.toEqual(code("not_claimed_by_reviewer"));
    const done = await queue.resolve(exceptionId, "rev-1", "approve");
    expect(done).toMatchObject({ status: "resolved", resolution: "approve", resolvedBy: "rev-1" });
    expect(await queue.resolve(exceptionId, "rev-1", "approve")).toEqual(done);
    await expect(queue.resolve(exceptionId, "rev-1", "reject")).rejects.toEqual(code("already_resolved"));
    await expect(queue.claim(exceptionId, "rev-2")).rejects.toEqual(code("already_resolved"));
  });

  it("keeps every reviewer in an append-only history", async () => {
    const { queue, enqueue, advance } = await setup();
    const { exceptionId } = await enqueue(waiting(1));
    await enqueue(waiting(1));
    await queue.claim(exceptionId, "rev-1");
    await advance(30_000);
    await queue.claim(exceptionId, "rev-1");
    await expect(queue.claim(exceptionId, "rev-2")).rejects.toEqual(code("already_claimed"));
    await advance(60_000);
    await queue.claim(exceptionId, "rev-2");
    await queue.resolve(exceptionId, "rev-2", "approve");
    await queue.resolve(exceptionId, "rev-2", "approve");

    const history = await queue.history(exceptionId);
    expect(history.map((e) => [e.sequence, e.kind, e.reviewerId, e.previousReviewerId, e.resolution])).toEqual([
      [1, "queued", null, null, null],
      [2, "claimed", "rev-1", null, null],
      [3, "claim_extended", "rev-1", null, null],
      [4, "claim_taken_over", "rev-2", "rev-1", null],
      [5, "resolved", "rev-2", null, "approve"],
    ]);
    expect(history[3]!.at).toBe("2027-01-10T12:01:30.000Z");
    history.length = 0;
    expect(await queue.history(exceptionId)).toHaveLength(5);
    expect(await queue.history("qax_nope")).toEqual([]);
  });

  it("will not approve bytes that are not the expected asset", async () => {
    const { queue, enqueue } = await setup();
    const { exceptionId } = await enqueue(waiting(1, { reasonCodes: ["asset_hash_mismatch"] }));
    await queue.claim(exceptionId, "rev-1");
    await expect(queue.resolve(exceptionId, "rev-1", "approve")).rejects.toEqual(code("approval_not_allowed"));
    expect((await queue.resolve(exceptionId, "rev-1", "request_reupload")).resolution).toBe("request_reupload");
  });

  it("keeps emails out of reviewer ids and reports unknown rows", async () => {
    const { queue, enqueue } = await setup();
    const { exceptionId } = await enqueue(waiting(1));
    await expect(queue.claim(exceptionId, "someone@example.com")).rejects.toEqual(code("invalid_reviewer"));
    await expect(queue.claim("qax_nope", "rev-1")).rejects.toEqual(code("not_found"));
  });

  it("lists oldest first with filters and pages, and returns copies", async () => {
    const { queue, enqueue } = await setup();
    const reasons: QaReasonCode[][] = [["image_blurry"], ["too_dark"], ["image_blurry", "too_dark"]];
    for (let i = 0; i < 3; i++) await enqueue(waiting(i + 1, { reasonCodes: reasons[i]! }));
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
}
