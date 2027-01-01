import { z } from "zod";
import { StripeWebhookConfigSchema, type StripeWebhookConfig } from "./config.js";
import { toInboxEvent, UnexpectedEventShapeError, type InboxEvent } from "./events.js";
import { acrossPort, PortError, readClock } from "./failures.js";
import { systemClock, type Clock, type WebhookInbox } from "./ports.js";
import { restrictionOf } from "./restrictions.js";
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

const StoredAnswer = z.enum(["inserted", "duplicate"]);

/**
 * Stores a verified event, and with a refund or dispute its restriction. Do the same for an event
 * that did not come from a webhook, such as one read back from Stripe after an outage. Once this
 * resolves the card is off. If it throws, a `PortError`, nothing is certain: store the event again.
 */
export async function storeEvent(
  inbox: Pick<WebhookInbox, "insertIfNew" | "ensurePending">,
  event: InboxEvent,
): Promise<"inserted" | "duplicate"> {
  const pending = event.handled ? restrictionOf(event) : null;
  // The adapter gets copies, so it cannot change what is read here afterwards.
  const stored = await acrossPort(
    async () => StoredAnswer.safeParse(await inbox.insertIfNew({ ...event }, pending && { ...pending })).data,
  );
  // On every delivery, whatever it says and whatever the store just answered. An earlier try may have
  // stored the row and then failed on the restriction, and only the stored event says if it needs one.
  await acrossPort(async () => void (await inbox.ensurePending(event.eventId, pending)));
  // Last, so that the card is off by now even if the store answers something it never should.
  if (!stored) throw new PortError("port_failed");
  return stored;
}

/**
 * First half of the webhook: verify, then store. A refund or dispute takes its card off in the
 * same step. No command is issued here, so once this resolves the delivery can be acknowledged,
 * and until it does Stripe keeps retrying. A port that fails gives a `PortError`.
 */
export class StripeWebhookIntake {
  private readonly config: StripeWebhookConfig;
  private readonly inbox: WebhookInbox;
  private readonly restrictingInbox: WebhookInbox;
  private readonly clock: Clock;

  constructor(deps: { config: StripeWebhookConfig; inbox: WebhookInbox; restrictingInbox?: WebhookInbox; clock?: Clock }) {
    this.config = StripeWebhookConfigSchema.parse(deps.config);
    this.inbox = deps.inbox;
    this.restrictingInbox = deps.restrictingInbox ?? deps.inbox;
    this.clock = deps.clock ?? systemClock;
  }

  async receive(rawBody: Uint8Array, signatureHeader: string | null): Promise<IntakeReceipt> {
    const { signingSecret, previousSigningSecret, livemode } = this.config;
    const nowMs = await readClock(this.clock);
    const verified = verifyStripeWebhookSignature(
      rawBody,
      signatureHeader,
      previousSigningSecret === undefined ? [signingSecret] : [signingSecret, previousSigningSecret],
      Math.floor(nowMs / 1000),
    );
    const event = toInboxEvent(verified);
    // A test payment must never mark a real order paid.
    if (event.livemode !== livemode) throw new WrongStripeModeError();

    // Route only after verification. Keep both writes on the same lane, including on a retry.
    const inbox = event.handled && event.lane === "restricting" ? this.restrictingInbox : this.inbox;
    const stored = await storeEvent(inbox, event);
    return {
      eventId: event.eventId,
      eventType: event.type,
      outcome: stored === "duplicate" ? "duplicate" : event.handled ? "stored" : "ignored",
      // Reported, not refused: the shape was checked, and a refund must not be lost over a label.
      apiVersionMatches: event.apiVersion === "pinned",
    };
  }
}

export type IntakeFailure =
  | { code: StripeSignatureError["code"] | "wrong_mode" }
  | { code: "method_not_allowed" | "body_too_large" | "body_unreadable" }
  | { code: "unexpected_event_shape"; eventId: string | null; eventType: string | null; fields: string[] }
  /**
   * The event or its restriction could not be written, or `onStored` failed after they were. The
   * error itself is not passed on, because it can quote the data it failed on. Log it in the adapter.
   */
  | { code: "not_stored" | "processing_not_started" };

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
      return fail(500, { code: "not_stored" });
    }

    // The event is safe now, so nothing after this point may fail the delivery or delay the reply.
    void (async () => options.onStored?.(receipt))().catch(() => report({ code: "processing_not_started" }));
    return reply(200, receipt.outcome);
  };
}
