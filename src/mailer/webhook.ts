import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import type { MailSuppressionPort } from "./suppression.js";
import { normalizeMailAddress } from "./types.js";

const TOLERANCE_S = 5 * 60;
/** Longer than the provider keeps retrying one event. */
const REPLAY_RETENTION_MS = 7 * 24 * 3_600_000;

export type MailWebhookRefusal = "missing_header" | "stale_timestamp" | "bad_signature" | "malformed_event";

/** Answer 400. The message carries the code only. */
export class MailWebhookError extends Error {
  constructor(readonly code: MailWebhookRefusal) {
    super(`Email webhook refused: ${code}`);
    this.name = "MailWebhookError";
  }
}

/** The three `svix-*` request headers. */
export interface SvixHeaders {
  id: string | null | undefined;
  timestamp: string | null | undefined;
  signature: string | null | undefined;
}

/** Throws unless one `v1` signature matches these exact raw bytes and the timestamp is within five minutes. */
export function verifySvixSignature(rawBody: string, headers: SvixHeaders, secret: string, nowMs: number): void {
  const key = decodeSvixSecret(secret);
  const { id, timestamp, signature } = headers;
  if (!id || !timestamp || !signature) throw new MailWebhookError("missing_header");
  if (!/^\d{1,12}$/.test(timestamp) || Math.abs(nowMs / 1000 - Number(timestamp)) > TOLERANCE_S) {
    throw new MailWebhookError("stale_timestamp");
  }
  const expected = createHmac("sha256", key).update(`${id}.${timestamp}.${rawBody}`, "utf8").digest();
  // During a secret rotation the header holds several signatures, separated by spaces.
  const matches = signature.split(" ").filter((part) => {
    if (!part.startsWith("v1,")) return false;
    const given = Buffer.from(part.slice(3), "base64");
    return given.length === expected.length && timingSafeEqual(given, expected);
  });
  if (matches.length === 0) throw new MailWebhookError("bad_signature");
}

function decodeSvixSecret(secret: string): Buffer {
  const encoded = secret.startsWith("whsec_") ? secret.slice("whsec_".length) : "";
  const key = /^[A-Za-z0-9+/]+={0,2}$/.test(encoded) ? Buffer.from(encoded, "base64") : Buffer.alloc(0);
  // An empty or truncated secret would make every signature forgeable.
  if (key.length < 16) throw new Error("RESEND_WEBHOOK_SECRET is not a usable whsec_ secret");
  return key;
}

const eventSchema = z.object({
  type: z.string(),
  data: z.object({
    email_id: z.string().regex(/^[A-Za-z0-9-]{1,64}$/),
    to: z.array(z.string()).min(1),
    bounce: z.object({ type: z.string() }).optional(),
  }),
});

export type MailWebhookEvent =
  | { type: "delivered"; providerId: string }
  | { type: "bounced"; providerId: string; permanent: boolean }
  | { type: "complained"; providerId: string };

/** Remembers handled `svix-id` values. */
export interface MailReplayPort {
  wasHandled(eventId: string, nowMs: number): Promise<boolean>;
  markHandled(eventId: string, expiresAtMs: number): Promise<void>;
}

/** For tests and local runs. */
export class InMemoryMailReplay implements MailReplayPort {
  private readonly seen = new Map<string, number>();

  async wasHandled(eventId: string, nowMs: number): Promise<boolean> {
    return (this.seen.get(eventId) ?? 0) > nowMs;
  }

  async markHandled(eventId: string, expiresAtMs: number): Promise<void> {
    this.seen.set(eventId, expiresAtMs);
  }
}

export type MailWebhookResult =
  /**
   * `event` has no address. Match it to an outbox row by `providerId`. Two copies that arrive at the same moment can
   * both be `handled`, so whatever you do with it must be safe to repeat.
   */
  | { status: "handled"; event: MailWebhookEvent }
  | { status: "duplicate" }
  /** Signed, but a type we do not act on. */
  | { status: "ignored" };

export interface ResendWebhookOptions {
  secret: string;
  suppression: MailSuppressionPort;
  replay: MailReplayPort;
  now?: () => number;
}

export class ResendWebhookHandler {
  private readonly now: () => number;

  /** `#`, not `private`: it holds the secret and must stay out of `console.log` and `JSON.stringify`. */
  readonly #options: ResendWebhookOptions;

  constructor(options: ResendWebhookOptions) {
    this.#options = options;
    decodeSvixSecret(options.secret); // Fail at start-up, not on the first event.
    this.now = options.now ?? Date.now;
  }

  /**
   * `rawBody` must be the body exactly as received. Throws `MailWebhookError` for anything unproven. Any other error
   * means a port failed: answer 500 so the provider sends the event again.
   */
  async handle(rawBody: string, headers: SvixHeaders): Promise<MailWebhookResult> {
    const nowMs = this.now();
    verifySvixSignature(rawBody, headers, this.#options.secret, nowMs);
    const eventId = headers.id ?? "";
    if (await this.#options.replay.wasHandled(eventId, nowMs)) return { status: "duplicate" };

    const parsed = parseEvent(rawBody);
    if (parsed) {
      const reason = suppressionReason(parsed.event);
      if (reason) {
        for (const address of parsed.recipients) await this.#options.suppression.suppress(address, reason, nowMs);
      }
    }
    // Marked last: a crash before this line repeats an idempotent write instead of losing a suppression.
    await this.#options.replay.markHandled(eventId, nowMs + REPLAY_RETENTION_MS);
    return parsed ? { status: "handled", event: parsed.event } : { status: "ignored" };
  }
}

function suppressionReason(event: MailWebhookEvent): "hard_bounce" | "complaint" | null {
  if (event.type === "complained") return "complaint";
  return event.type === "bounced" && event.permanent ? "hard_bounce" : null;
}

function parseEvent(rawBody: string): { event: MailWebhookEvent; recipients: string[] } | null {
  let json: unknown;
  try {
    json = JSON.parse(rawBody);
  } catch {
    throw new MailWebhookError("malformed_event");
  }
  const type = z.object({ type: z.string() }).safeParse(json);
  if (!type.success) throw new MailWebhookError("malformed_event");
  if (!["email.delivered", "email.bounced", "email.complained"].includes(type.data.type)) return null;

  const parsed = eventSchema.safeParse(json);
  if (!parsed.success) throw new MailWebhookError("malformed_event");
  const { data } = parsed.data;
  const recipients = data.to.map((to) => normalizeMailAddress(/<([^<>]+)>\s*$/.exec(to)?.[1] ?? to));
  if (!recipients.every((r) => r !== null)) throw new MailWebhookError("malformed_event");

  const providerId = data.email_id;
  const event: MailWebhookEvent =
    type.data.type === "email.delivered"
      ? { type: "delivered", providerId }
      : type.data.type === "email.complained"
        ? { type: "complained", providerId }
        : { type: "bounced", providerId, permanent: data.bounce?.type === "Permanent" };
  return { event, recipients };
}
