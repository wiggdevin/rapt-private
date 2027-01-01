import { describe } from "vitest";
import { InMemoryExceptionQueue } from "../../src/qa/memory.js";
import { QUEUE_START, queueTests } from "./queue-cases.js";

describe("InMemoryExceptionQueue", () => {
  queueTests(() => {
    let nowMs = QUEUE_START;
    const queue = new InMemoryExceptionQueue({ now: () => new Date(nowMs), claimLeaseMs: 60_000 });
    return { queue, enqueue: (decision) => queue.enqueue(decision), advance: (ms) => (nowMs += ms) };
  });
});
