import type { VisionModelPort, VisionModelRequest, VisionModelResult } from "./ports.js";

/**
 * Test double. Deliberately NOT exported from src/qa/index.ts: wired into production it would wave
 * through every image it is asked about.
 */
export class FakeVisionModel implements VisionModelPort {
  readonly adapterId = "fake-adapter";
  readonly adapterVersion = "test-1";
  readonly requests: VisionModelRequest[] = [];

  /** Pass a result, or a function to fail, hang or return nonsense. Default: a clean one-face pass. */
  constructor(
    private readonly answer: unknown | ((request: VisionModelRequest, signal: AbortSignal) => unknown) = goodVisionResult(),
  ) {}

  async analyze(request: VisionModelRequest, options: { signal: AbortSignal }): Promise<unknown> {
    this.requests.push(request);
    return typeof this.answer === "function" ? this.answer(request, options.signal) : this.answer;
  }
}

export function goodVisionResult(overrides: Partial<VisionModelResult> = {}): VisionModelResult {
  return {
    modelId: "fake-vision",
    modelVersion: "test-1",
    safety: { verdict: "safe", confidence: 0.99 },
    faces: { confidence: 0.98, boxes: [{ box: { x: 0.35, y: 0.3, width: 0.25, height: 0.35 }, confidence: 0.98 }] },
    textLegibility: { score: 0.98, confidence: 0.97 },
    trackability: { score: 0.9, confidence: 0.95 },
    ...overrides,
  };
}
