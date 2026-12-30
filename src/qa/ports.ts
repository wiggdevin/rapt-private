import { z } from "zod";
import type { QaReasonCode } from "./reasons.js";
import { QaBoxSchema, type QaAssetKind, type QaDecisionRecord, type QaOutcome } from "./types.js";

// ---------------------------------------------------------------- media

export interface QaMediaRef {
  orderId: string;
  orderGeneration: number;
  assetKind: QaAssetKind;
  assetSha256: string;
}

export type QaMediaSource =
  | { kind: "stream"; stream: AsyncIterable<Uint8Array> }
  /** Must be https and short-lived. The gate never logs, stores or rethrows it. */
  | { kind: "signed_url"; url: string };

export interface MediaReadPort {
  open(ref: QaMediaRef, options: { signal: AbortSignal }): Promise<QaMediaSource>;
}

/** Turns a signed URL into bytes. Injected so tests never touch the network. */
export type QaSignedUrlFetcher = (url: string, options: { signal: AbortSignal }) => Promise<AsyncIterable<Uint8Array>>;

// ---------------------------------------------------------------- vision model

export type QaVisionCheck = "safety" | "faces" | "text_legibility" | "trackability";

export interface VisionModelRequest {
  assetKind: QaAssetKind;
  mimeType: "image/png" | "image/jpeg";
  /** The original file. An adapter must not log it, store it or let the vendor train on it. */
  bytes: Uint8Array;
  widthPx: number;
  heightPx: number;
  /**
   * The response must hold a section for every check listed here. Face boxes are fractions of the
   * image as a person sees it, i.e. after any EXIF rotation; widthPx and heightPx are as stored.
   */
  checks: readonly QaVisionCheck[];
}

const score = z.number().min(0).max(1);
const scored = z.object({ score, confidence: score }).strict();
const modelName = z.string().regex(/^[A-Za-z0-9._:-]{1,80}$/);

/** Strict, so an adapter cannot smuggle captions or other free text about a person into a record. */
export const VisionModelResultSchema = z
  .object({
    modelId: modelName,
    modelVersion: modelName,
    safety: z.object({ verdict: z.enum(["safe", "unsafe", "uncertain"]), confidence: score }).strict(),
    faces: z
      .object({
        /** How sure the model is that this list is complete and correct. */
        confidence: score,
        boxes: z.array(z.object({ box: QaBoxSchema, confidence: score }).strict()).max(200),
      })
      .strict()
      .optional(),
    textLegibility: scored.optional(),
    trackability: scored.optional(),
  })
  .strict();
export type VisionModelResult = z.infer<typeof VisionModelResultSchema>;

export interface VisionModelPort {
  /** May return anything: the gate validates it. Must stop work when the signal aborts. */
  analyze(request: VisionModelRequest, options: { signal: AbortSignal }): Promise<unknown>;
}

// ---------------------------------------------------------------- decisions and exceptions

export interface QaDecisionStorePort {
  find(key: { orderId: string; orderGeneration: number; assetSha256: string }): Promise<QaDecisionRecord | null>;
  /**
   * INSERT ... ON CONFLICT (order_id, order_generation, asset_sha256) DO NOTHING, then return the
   * row that is in the table. The first writer wins and later writers get the winner back.
   */
  insertIfAbsent(record: QaDecisionRecord): Promise<QaDecisionRecord>;
}

export type QaExceptionStatus = "open" | "claimed" | "resolved";
export type QaResolution = "approve" | "reject" | "request_reupload";

/** One row of `qa_exceptions`: the decision it belongs to plus the review state. */
export interface QaExceptionRecord {
  exceptionId: string;
  /** Unique. Reason codes, findings and measured values live on the decision; never image bytes. */
  decisionId: string;
  decision: QaDecisionRecord;
  status: QaExceptionStatus;
  claimedBy: string | null;
  claimedAt: string | null;
  /** After this moment anyone may claim it, so an abandoned claim cannot strand an order. */
  claimExpiresAt: string | null;
  resolution: QaResolution | null;
  resolvedBy: string | null;
  resolvedAt: string | null;
  createdAt: string;
}

export interface QaExceptionFilter {
  /** Default: open and claimed. */
  statuses?: readonly QaExceptionStatus[];
  orderId?: string;
  reasonCode?: QaReasonCode;
  /** Default 50, at most 200. */
  limit?: number;
  /** exceptionId of the last row of the previous page. */
  after?: string;
}

export type QaQueueErrorCode =
  | "not_an_exception"
  | "not_found"
  | "invalid_reviewer"
  | "already_claimed"
  | "not_claimed_by_reviewer"
  | "already_resolved"
  | "approval_not_allowed";

export class QaQueueError extends Error {
  constructor(readonly code: QaQueueErrorCode) {
    super(`QA exception queue: ${code}`);
    this.name = "QaQueueError";
  }
}

export interface ExceptionQueuePort {
  /** Idempotent on decisionId: a replay returns the existing row in whatever state it is. */
  enqueue(decision: QaDecisionRecord): Promise<QaExceptionRecord>;
  /** Atomic open -> claimed. The same reviewer claiming again extends the lease. */
  claim(exceptionId: string, reviewerId: string): Promise<QaExceptionRecord>;
  /** Needs a live claim by the same reviewer. Repeating the identical call is a no-op. */
  resolve(exceptionId: string, reviewerId: string, resolution: QaResolution): Promise<QaExceptionRecord>;
  /** Oldest first. */
  list(filter?: QaExceptionFilter): Promise<QaExceptionRecord[]>;
  findByDecision(decisionId: string): Promise<QaExceptionRecord | null>;
}

// ---------------------------------------------------------------- logging

/** The complete list of what may be logged. There is no free-text field on purpose. */
export interface QaLogEvent {
  event: "qa_decision" | "qa_decision_replayed" | "qa_failure";
  orderId: string;
  orderGeneration: number;
  assetKind: QaAssetKind;
  assetSha256: string;
  outcome?: QaOutcome;
  reasonCodes?: readonly QaReasonCode[];
  configVersion?: string;
  durationMs?: number;
  failure?: "media_unavailable" | "idempotency_conflict" | "persistence_failed";
}

export type QaLogger = (event: QaLogEvent) => void;
