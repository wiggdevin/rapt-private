import { z } from "zod";
import { IsoTimeSchema } from "../iso-time.js";
import type { QaReasonCode } from "./reasons.js";
import type { QaRaster } from "./decode.js";
import {
  QaBoxSchema,
  QaComponentNameSchema,
  QaDecisionRecordSchema,
  QaOpaqueIdSchema,
  type QaAssetKey,
  type QaAssetKind,
  type QaDecisionRecord,
  type QaOutcome,
} from "./types.js";

// ---------------------------------------------------------------- media

export interface QaMediaRef {
  orderId: string;
  orderGeneration: number;
  assetKind: QaAssetKind;
  assetSha256: string;
}

export type QaMediaSource =
  | { kind: "stream"; stream: AsyncIterable<Uint8Array> }
  /**
   * Must be https, short-lived and on one of the origins the service allows. The gate never logs,
   * stores or rethrows it.
   */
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

/** Strict, so an adapter cannot smuggle captions or other free text about a person into a record. */
export const VisionModelResultSchema = z
  .object({
    modelId: QaComponentNameSchema,
    modelVersion: QaComponentNameSchema,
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
  /** Names the adapter code itself. The approval policy lists the exact pairs it accepts. */
  readonly adapterId: string;
  readonly adapterVersion: string;
  /**
   * May return anything: the gate validates it. Must stop work when the signal aborts, and must not
   * block the event loop: local inference belongs in a worker thread or another process. A blocked
   * loop stalls every other order, and the late answer is thrown away as a timeout.
   */
  analyze(request: VisionModelRequest, options: { signal: AbortSignal }): Promise<unknown>;
}

// ---------------------------------------------------------------- QR codes

export interface QrPayloadPort {
  /**
   * The payloads this print area must carry, from the order system of record, one per qr box and in
   * the same order as the qr boxes in `criticalRegions`. The gate holds them in memory for the
   * comparison only and never logs, stores or hashes them into a record.
   */
  expectedPayloads(
    ref: QaAssetKey & { sku: string; printArea: string },
    options: { signal: AbortSignal },
  ): Promise<readonly string[]>;
}

export interface QrVerifyRequest {
  /** The declared box with some margin, cut from the finished composite. */
  image: QaRaster;
  /** How many pixels of `image` make one printed inch. */
  pixelsPerInch: number;
  minModuleIn: number;
  /** A key to the card. Compare it with `qrPayloadsEqual`; never log it or put it in an error. */
  expectedPayload: string;
}

export interface QrVerifier {
  /** Names the implementation and its version, for the approval policy. */
  readonly verifierId: string;
  /** Anything else, or an exception, counts as a verifier error. Must not block the event loop. */
  verify(request: QrVerifyRequest, options: { signal: AbortSignal }): Promise<"verified" | "unreadable" | "mismatch">;
}

// ---------------------------------------------------------------- decisions and exceptions

/**
 * The service passes a signal to every store call and gives up at a deadline. Cancel the statement
 * when it aborts. A write may still land after that; the retry then finds it.
 */
export interface QaStoreOptions {
  signal?: AbortSignal;
}

export interface QaDecisionStorePort {
  find(key: QaAssetKey, options?: QaStoreOptions): Promise<QaDecisionRecord | null>;
  /**
   * INSERT ... ON CONFLICT (order_id, order_generation, asset_sha256) DO NOTHING, then return the
   * row that is in the table. The first writer wins and later writers get the winner back.
   */
  insertIfAbsent(record: QaDecisionRecord, options?: QaStoreOptions): Promise<QaDecisionRecord>;
}

/** As the deletion fence defines it: deleting an order raises its generation by one. */
export const QaOrderStateSchema = z
  .object({ state: z.enum(["ACTIVE", "DELETING", "DELETED"]), generation: z.number().int().positive() })
  .strict();
export type QaOrderState = z.infer<typeof QaOrderStateSchema>;

export interface QaOrderStatePort {
  /** A live read of the order row, never a cache or a replica. Null when there is no such order. */
  read(orderId: string, options?: QaStoreOptions): Promise<QaOrderState | null>;
}

export type QaExceptionStatus = "open" | "claimed" | "resolved";
export type QaResolution = "approve" | "reject" | "request_reupload";

/**
 * One row of `qa_exceptions`: the decision it belongs to plus the review state. Strict and complete,
 * because this row alone can release a card: a reviewer may only have resolved what they had claimed,
 * while that claim was live. All times are ISO 8601 in UTC and come from one clock.
 */
export const QaExceptionRecordSchema = z
  .object({
    exceptionId: z.string().min(1),
    /** Unique. Reason codes, findings and measured values live on the decision; never image bytes. */
    decisionId: z.string().min(1),
    decision: QaDecisionRecordSchema,
    status: z.enum(["open", "claimed", "resolved"]),
    claimedBy: QaOpaqueIdSchema.nullable(),
    claimedAt: IsoTimeSchema.nullable(),
    /** After this moment anyone may claim it, so an abandoned claim cannot strand an order. */
    claimExpiresAt: IsoTimeSchema.nullable(),
    resolution: z.enum(["approve", "reject", "request_reupload"]).nullable(),
    resolvedBy: QaOpaqueIdSchema.nullable(),
    resolvedAt: IsoTimeSchema.nullable(),
    createdAt: IsoTimeSchema,
  })
  .strict()
  .superRefine((row, ctx) => {
    const expect = (ok: boolean, field: keyof typeof row): void => {
      if (!ok) ctx.addIssue({ code: "custom", path: [field], message: `does not fit a row that is ${row.status}` });
    };
    const claimed = row.status !== "open";
    const resolved = row.status === "resolved";
    for (const field of ["claimedBy", "claimedAt", "claimExpiresAt"] as const) expect((row[field] !== null) === claimed, field);
    for (const field of ["resolution", "resolvedBy", "resolvedAt"] as const) expect((row[field] !== null) === resolved, field);
    const at = (text: string | null): number => (text === null ? Number.NaN : Date.parse(text));
    if (claimed) {
      expect(at(row.createdAt) <= at(row.claimedAt), "claimedAt");
      expect(at(row.claimedAt) < at(row.claimExpiresAt), "claimExpiresAt");
    }
    if (resolved) {
      expect(row.resolvedBy === row.claimedBy, "resolvedBy");
      expect(at(row.claimedAt) <= at(row.resolvedAt) && at(row.resolvedAt) < at(row.claimExpiresAt), "resolvedAt");
    }
  });
export type QaExceptionRecord = z.infer<typeof QaExceptionRecordSchema>;

export type QaReviewEventKind = "queued" | "claimed" | "claim_extended" | "claim_taken_over" | "resolved";

/** One row of `qa_review_events`. Append-only: never updated, and deleted only with the order. */
export interface QaReviewEvent {
  exceptionId: string;
  /** 1, 2, 3... within one exception. */
  sequence: number;
  kind: QaReviewEventKind;
  reviewerId: string | null;
  /** claim_taken_over: whose expired claim this replaced. */
  previousReviewerId: string | null;
  resolution: QaResolution | null;
  at: string;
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

/** Every change writes its QaReviewEvent in the same transaction, so the history cannot have gaps. */
export interface ExceptionQueuePort {
  /** Idempotent on decisionId: a replay returns the existing row in whatever state it is. */
  enqueue(decision: QaDecisionRecord, options?: QaStoreOptions): Promise<QaExceptionRecord>;
  /** Atomic open -> claimed. The same reviewer claiming again extends the lease. */
  claim(exceptionId: string, reviewerId: string): Promise<QaExceptionRecord>;
  /**
   * Needs a live claim by the same reviewer. Repeating the identical call is a no-op. Storage must
   * refuse to approve a decision with any reason code whose `humanMayApprove` is false.
   */
  resolve(exceptionId: string, reviewerId: string, resolution: QaResolution): Promise<QaExceptionRecord>;
  /** Oldest first. */
  list(filter?: QaExceptionFilter): Promise<QaExceptionRecord[]>;
  findByDecision(decisionId: string, options?: QaStoreOptions): Promise<QaExceptionRecord | null>;
  /** Oldest first, including reviewers whose claim ran out. */
  history(exceptionId: string): Promise<QaReviewEvent[]>;
}

// ---------------------------------------------------------------- logging

/** The complete list of what may be logged. There is no free-text field on purpose. */
export interface QaLogEvent {
  event: "qa_decision" | "qa_decision_replayed" | "qa_failure";
  orderId: string;
  orderGeneration: number;
  assetKind?: QaAssetKind;
  assetSha256: string;
  outcome?: QaOutcome | "needs_reevaluation";
  reasonCodes?: readonly QaReasonCode[];
  configVersion?: string;
  durationMs?: number;
  failure?: "busy" | "media_unavailable" | "media_origin_refused" | "idempotency_conflict" | "order_not_current" | "persistence_failed";
}

export type QaLogger = (event: QaLogEvent) => void;
