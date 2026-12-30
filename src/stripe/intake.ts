import { STRIPE_API_VERSION, StripeWebhookConfigSchema, type StripeWebhookConfig } from "./config.js";
import { toInboxEvent, UnexpectedEventShapeError } from "./events.js";
import { systemClock, type Clock, type WebhookInbox } from "./ports.js";
import { StripeSignatureError, verifyStripeWebhookSignature } from "./webhooks.js";

/** Far above any Stripe event. Stops an unsigned caller from making us hash a huge body. */
export const MAX_WEBHOOK_BODY_BYTES = 1024 * 1024;

export class WrongStripeModeError extends Error {
  override readonly name = "WrongStripeModeError";
  constructor() {
    super("Stripe event is from the other mode (live or test)");
  }
}

export interface IntakeReceipt {
  eventId: string;
  eventType: string;
  /** `ignored` is a type we do not handle. */
  outcome: "stored" | "duplicate" | "ignored";
  /** False means the endpoint is not set to `STRIPE_API_VERSION`. The event was still accepted. */
  apiVersionMatches: boolean;
}

/**
 * First half of the webhook: verify, then store. Nothing is acted on here, so once this resolves
 * the delivery can be acknowledged, and until it does Stripe keeps retrying.
 */
export class StripeWebhookIntake {
  private readonly config: StripeWebhookConfig;
  private readonly inbox: WebhookInbox;
  private readonly clock: Clock;

  constructor(deps: { config: StripeWebhookConfig; inbox: WebhookInbox; clock?: Clock }) {
    this.config = StripeWebhookConfigSchema.parse(deps.config);
    this.inbox = deps.inbox;
    this.clock = deps.clock ?? systemClock;
  }

  async receive(rawBody: Uint8Array, signatureHeader: string | null): Promise<IntakeReceipt> {
    const { signingSecret, previousSigningSecret, livemode } = this.config;
    const verified = verifyStripeWebhookSignature(
      rawBody,
      signatureHeader,
      previousSigningSecret === undefined ? [signingSecret] : [signingSecret, previousSigningSecret],
      Math.floor(this.clock.now().getTime() / 1000),
    );
    const event = toInboxEvent(verified);
    // A test payment must never mark a real order paid.
    if (event.livemode !== livemode) throw new WrongStripeModeError();

    const stored = await this.inbox.insertIfNew(event);
    return {
      eventId: event.eventId,
      eventType: event.type,
      outcome: stored === "duplicate" ? "duplicate" : event.handled ? "stored" : "ignored",
      // Reported, not refused: the shape was checked, and a refund must not be lost over a label.
      apiVersionMatches: event.apiVersion === STRIPE_API_VERSION,
    };
  }
}

export type IntakeFailure =
  | { code: StripeSignatureError["code"] | "wrong_mode" }
  | { code: "method_not_allowed" | "body_too_large" | "body_unreadable" }
  | { code: "unexpected_event_shape"; eventId: string | null; eventType: string | null; fields: string[] }
  /** The event could not be written to the inbox. */
  | { code: "not_stored"; errorName: string }
  /** `onStored` failed. The delivery was still acknowledged. */
  | { code: "processing_not_started"; errorName: string };

export interface WebhookHandlerOptions {
  intake: StripeWebhookIntake;
  /**
   * Called once the event is safe, to start processing without delaying the reply. Hand the work
   * to the platform's `waitUntil`. A failure here loses nothing: the next drain picks the event up.
   */
  onStored?: (receipt: IntakeReceipt) => unknown;
  /** For logs and alerts. Holds ids and codes only. */
  onFailure?: (failure: IntakeFailure) => unknown;
}

const errorNameOf = (error: unknown): string => (error instanceof Error ? error.name : "unknown");

function reply(status: number, code: string, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify({ code }), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store", ...headers },
  });
}

/** Reads the body, but gives up as soon as it is over the limit. Copies, so tiny chunks cost nothing extra. */
async function readBody(request: Request): Promise<Uint8Array | "body_too_large" | "body_unreadable"> {
  const buffer = Buffer.allocUnsafe(MAX_WEBHOOK_BODY_BYTES);
  let size = 0;
  try {
    if (request.body) {
      // Leaving the loop early cancels the rest of the stream.
      for await (const chunk of request.body as unknown as AsyncIterable<Uint8Array>) {
        if (size + chunk.byteLength > buffer.length) return "body_too_large";
        buffer.set(chunk, size);
        size += chunk.byteLength;
      }
    }
  } catch {
    return "body_unreadable";
  }
  return buffer.subarray(0, size);
}

/**
 * HTTP side of the intake. 2xx means the event is stored. 4xx means nothing proved the request to
 * be a delivery for this endpoint. 500 means it is one, and we could not keep it. Stripe retries
 * both.
 */
export function createStripeWebhookHandler(options: WebhookHandlerOptions): (request: Request) => Promise<Response> {
  // A broken logger must not change the answer Stripe gets, or end the process.
  const report = (failure: IntakeFailure): void => {
    void (async () => options.onFailure?.(failure))().catch(() => undefined);
  };
  const fail = (status: number, failure: IntakeFailure, headers?: Record<string, string>): Response => {
    report(failure);
    return reply(status, failure.code, headers);
  };

  return async (request) => {
    if (request.method !== "POST") return fail(405, { code: "method_not_allowed" }, { allow: "POST" });

    const body = await readBody(request);
    if (body === "body_too_large") return fail(413, { code: body });
    if (body === "body_unreadable") return fail(400, { code: body });

    let receipt: IntakeReceipt;
    try {
      receipt = await options.intake.receive(body, request.headers.get("stripe-signature"));
    } catch (error) {
      if (error instanceof StripeSignatureError) return fail(400, { code: error.code });
      if (error instanceof WrongStripeModeError) return fail(400, { code: "wrong_mode" });
      if (error instanceof UnexpectedEventShapeError) {
        const { eventId, eventType, fields } = error;
        return fail(500, { code: "unexpected_event_shape", eventId, eventType, fields });
      }
      return fail(500, { code: "not_stored", errorName: errorNameOf(error) });
    }

    // The event is safe now, so nothing after this point may fail the delivery or delay the reply.
    void (async () => options.onStored?.(receipt))().catch((error: unknown) => {
      report({ code: "processing_not_started", errorName: errorNameOf(error) });
    });
    return reply(200, receipt.outcome);
  };
}
