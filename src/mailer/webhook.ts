import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import type { InMemoryMailSuppression, MailSuppressionReason } from "./suppression.js";
import { isFilled, normalizeMailAddress } from "./types.js";

const TOLERANCE_S = 5 * 60;
/** Resend keeps retrying one event for about 28 hours: https://resend.com/docs/webhooks/retries-and-replays */
const REPLAY_RETENTION_MS = 7 * 24 * 3_600_000;

export type MailWebhookRefusal = "missing_header" | "stale_timestamp" | "bad_signature" | "malformed_event";

/** Answer 400. The message carries the code only. */
export class MailWebhookError extends Error {
  constructor(readonly code: MailWebhookRefusal) {
    super(`Email webhook refused: ${code}`);
    this.name = "MailWebhookError";
  }
}

/**
 * The event was not stored, or we cannot tell. Answer 500, so the provider sends it again. The error of the store is left
 * out on purpose: the detail of a database error can hold the address. The store logs its own failures, without it.
 */
export class MailWebhookStoreError extends Error {
  constructor() {
    super("Email webhook not stored");
    this.name = "MailWebhookStoreError";
  }
}

/** The three `svix-*` request headers. The route refuses a request that repeats one of them, see the doc. */
export interface SvixHeaders {
  id: string | null | undefined;
  timestamp: string | null | undefined;
  signature: string | null | undefined;
}

/** Throws unless one `v1` signature matches these exact raw bytes and the timestamp is within five minutes. */
export function verifySvixSignature(rawBody: string, headers: SvixHeaders, secret: string, nowMs: number): void {
  const key = decodeSvixSecret(secret);
  const { id, timestamp, signature } = headers;
  if (!isFilled(id) || !isFilled(timestamp) || !isFilled(signature)) throw new MailWebhookError("missing_header");
  // A clock that gives NaN would be within any tolerance.
  if (!Number.isFinite(nowMs) || !/^\d{1,12}$/.test(timestamp) || Math.abs(nowMs / 1000 - Number(timestamp)) > TOLERANCE_S) {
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

export function decodeSvixSecret(secret: string): Buffer {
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

export interface MailWebhookRecord {
  /** `svix-id`: the same for every repeat of one event. */
  eventId: string;
  nowMs: number;
  /** The row may be deleted after this. */
  expiresAtMs: number;
  event: MailWebhookEvent;
  /** Addresses in the stored form to stop writing to, or null. */
  suppress: { addresses: readonly string[]; reason: MailSuppressionReason } | null;
}

export interface MailWebhookStorePort {
  /**
   * In ONE transaction: insert the event under its unique id, and add the suppressions. If the id is there already,
   * change nothing and return the event stored under it. Commit before returning; throw if the commit is not certain.
   *
   * Before the suppressions, take the lock that `MailSuppressionPort.whileNotSuppressed` holds, for every address and
   * in sorted order, and keep it until the commit. An email that is about to start then goes first.
   */
  record(entry: MailWebhookRecord): Promise<{ recorded: boolean; event: MailWebhookEvent }>;
}

/** For tests and local runs. */
export class InMemoryMailWebhookStore implements MailWebhookStorePort {
  /** Replaced as a whole, together with the suppressions, never changed in place. */
  private events: ReadonlyMap<string, { event: MailWebhookEvent; expiresAtMs: number }> = new Map<string, { event: MailWebhookEvent; expiresAtMs: number }>();

  constructor(private readonly suppression: InMemoryMailSuppression) {}

  record(entry: MailWebhookRecord): Promise<{ recorded: boolean; event: MailWebhookEvent }> {
    const { eventId, nowMs, expiresAtMs, suppress } = entry;
    // Copies on the way in and out, so that a caller cannot change what the next repeat gets.
    const event = { ...entry.event };
    const addresses = [...(suppress?.addresses ?? [])];
    return this.suppression.transaction(addresses, (add, alsoCommit) => {
      const known = this.events.get(eventId);
      if (known && known.expiresAtMs > nowMs) return { recorded: false, event: { ...known.event } };
      if (suppress) for (const address of addresses) add(address, suppress.reason);
      const events = new Map([...this.events, [eventId, { event, expiresAtMs }]]);
      alsoCommit(() => (this.events = events));
      return { recorded: true, event: { ...event } };
    });
  }
}

export type MailWebhookResult =
  /** Stored now. `event` has no address: match it to an outbox row by `providerId`. */
  | { status: "handled"; event: MailWebhookEvent }
  /**
   * Stored earlier. The process may have died right after storing it, so act on `event` here too, in a way that is
   * safe to repeat.
   */
  | { status: "duplicate"; event: MailWebhookEvent }
  /** Signed, but a type we do not act on. */
  | { status: "ignored" };

export interface ResendWebhookOptions {
  secret: string;
  store: MailWebhookStorePort;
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
   * `rawBody` must be the body exactly as received. Throws `MailWebhookError` for anything unproven or unreadable, and
   * `MailWebhookStoreError` when the store failed: answer 500 so the provider sends the event again.
   */
  async handle(rawBody: string, headers: SvixHeaders): Promise<MailWebhookResult> {
    const nowMs = this.now();
    verifySvixSignature(rawBody, headers, this.#options.secret, nowMs);
    const parsed = parseEvent(rawBody);
    if (!parsed) return { status: "ignored" };
    const reason = suppressionReason(parsed.event);
    try {
      const { recorded, event } = await this.#options.store.record({
        eventId: headers.id ?? "",
        nowMs,
        expiresAtMs: nowMs + REPLAY_RETENTION_MS,
        event: parsed.event,
        suppress: reason && { addresses: parsed.recipients, reason },
      });
      return { status: recorded ? "handled" : "duplicate", event };
    } catch {
      throw new MailWebhookStoreError();
    }
  }
}

function suppressionReason(event: MailWebhookEvent): MailSuppressionReason | null {
  if (event.type === "complained") return "complaint";
  return event.type === "bounced" && event.permanent ? "hard_bounce" : null;
}

/**
 * The stored form of an address in a report. The provider may add a name or capitals, and missing a complaint for that
 * would be worse than reading it generously. Only A to Z: lower-casing a few foreign letters gives somebody else's address.
 */
function reportedAddress(to: string): string | null {
  const address = /<([^<>]+)>\s*$/.exec(to)?.[1] ?? to;
  return normalizeMailAddress(address.trim().replace(/[A-Z]/g, (letter) => letter.toLowerCase()));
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
  const recipients = data.to.map(reportedAddress);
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
