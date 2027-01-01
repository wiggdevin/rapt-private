import { createHash } from "node:crypto";
import type { MailClaim, MailOutboxPort, MailOutcome } from "./outbox.js";
import { InProcessMailRateLimiter, type MailRateLimiterPort } from "./rate-limit.js";
import type { MailSuppressionPort } from "./suppression.js";
import {
  mailDigest,
  normalizeMailAddress,
  validateMail,
  type MailLogEvent,
  type MailLogSink,
  type MailMessage,
  type MailResult,
  type QueuedMail,
} from "./types.js";

export const RESEND_EMAILS_URL = "https://api.resend.com/emails";
const MAX_HTTP_TRIES = 4;
const HTTP_TIMEOUT_MS = 10_000;
/** A longer Retry-After goes to the outbox instead of holding the caller. */
const MAX_IN_PROCESS_WAIT_MS = 8_000;
/** The outbox believes no Retry-After beyond this. */
const MAX_RETRY_AFTER_MS = 24 * 3_600_000;
/** One limit for everything before a request: the locked address, the read of the list and the wait for a slot. */
const MAX_ADMISSION_MS = 8_000;
/** Longer than 4 timeouts, 3 waits and 4 admissions, which is 96 s. A slow outbox can still use it up. */
const LEASE_MS = 120_000;
/** No request starts later than this into a lease, so it ends before another worker may take the row. */
const LAST_START_MS = LEASE_MS - 2 * HTTP_TIMEOUT_MS;
/** Long enough to outlast a wrong key or a used-up quota. Uncertain sends stop much earlier, see below. */
export const MAX_MAIL_AGE_MS = 7 * 24 * 3_600_000;
/** Resend forgets an idempotency key after 24 h. Past that, repeating an uncertain send could deliver it twice. */
const UNCERTAIN_LIMIT_MS = 23 * 3_600_000;

export interface MailerOptions {
  apiKey: string;
  /** `RESEND_FROM_DOMAIN`, the verified sending domain. */
  fromDomain: string;
  /** Local part of the sender, for example `hello`. The domain cannot be changed per message. */
  fromLocalPart: string;
  fromName: string;
  replyTo?: string;
  outbox: MailOutboxPort;
  suppression: MailSuppressionPort;
  /** Default: `DEFAULT_SENDS_PER_SECOND` for this mailer. Give all mailers in one process the same limiter. */
  rateLimiter?: MailRateLimiterPort;
  log?: MailLogSink;
  fetch?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
}

/** `accepted: "unknown"` means the provider may have taken the email although we did not see it. */
interface Transient {
  kind: "transient";
  code: string;
  httpStatus?: number;
  accepted: "no" | "unknown";
  retryAfterMs?: number;
}

/** Every answer but `suppressed` is a code to defer with, because not knowing counts as "do not send yet". */
type Begun =
  | { delivery: Promise<Delivery> }
  | "suppressed"
  | "rate_limited"
  | "suppression_unavailable"
  | "lease_running_out";

type Delivery =
  | { kind: "sent"; providerId: string }
  | { kind: "permanent"; code: string; httpStatus: number }
  | Transient;

/**
 * Sends transactional email through Resend, at most once per idempotency key.
 *
 * `send` stores the message first, then tries to deliver it. Whatever it could not finish stays in the outbox, so a
 * job must call `dispatchDue` about once a minute.
 */
export class ResendMailer {
  private readonly from: string;
  private readonly replyTo: string | null;

  /** `#`, not `private`: it holds the API key and must stay out of `console.log` and `JSON.stringify`. */
  readonly #options: MailerOptions;
  private readonly rateLimiter: MailRateLimiterPort;

  constructor(options: MailerOptions) {
    this.#options = options;
    this.rateLimiter = options.rateLimiter ?? new InProcessMailRateLimiter();
    if (!options.apiKey) throw new Error("RESEND_API_KEY is empty");
    const domain = options.fromDomain.toLowerCase();
    const sender = normalizeMailAddress(`${options.fromLocalPart}@${domain}`.toLowerCase());
    if (!sender || sender.split("@")[1] !== domain) throw new Error("The configured sender address is not valid");
    if (!/^[A-Za-z0-9][A-Za-z0-9 &'-]{0,63}$/.test(options.fromName)) throw new Error("fromName is not valid");
    this.from = `${options.fromName} <${sender}>`;
    this.replyTo = options.replyTo === undefined ? null : normalizeMailAddress(options.replyTo.trim().toLowerCase());
    if (options.replyTo !== undefined && !this.replyTo) throw new Error("replyTo is not one plain address");
  }

  /**
   * Throws `MailInvalidError` for a malformed message. Every delivery problem is a result, not an exception. An error
   * from the outbox port does pass through; the message is then either not stored or still leased, never lost.
   */
  async send(message: MailMessage): Promise<MailResult> {
    const mail = validateMail(message);
    const key = mail.idempotencyKey;
    const { outbox } = this.#options;
    const stored = await outbox.enqueue(mail, mailDigest(mail), this.now());
    if (stored === "conflict") {
      return this.report(mail.template, key, { status: "failed", code: "idempotency_key_reused" });
    }
    const askedMs = this.now();
    const claim = await outbox.claim(key, askedMs, LEASE_MS);
    if (claim) return this.deliver(claim, askedMs);
    return this.report(mail.template, key, await this.existing(key));
  }

  /** Delivers up to `limit` messages that are due. Leases one at a time, so several workers can run together. */
  async dispatchDue(limit = 50): Promise<MailResult[]> {
    const results: MailResult[] = [];
    while (results.length < limit) {
      const askedMs = this.now();
      const claim = await this.#options.outbox.claimNext(askedMs, LEASE_MS);
      if (!claim) break;
      results.push(await this.deliver(claim, askedMs));
    }
    return results;
  }

  private async existing(key: string): Promise<MailResult> {
    const state = await this.#options.outbox.state(key, this.now());
    if (!state) return { status: "in_progress" };
    if (state.state === "sent") return { status: "already_sent", providerId: state.providerId };
    if (state.state === "suppressed") return { status: "suppressed" };
    if (state.state === "failed") return { status: "failed", code: state.code };
    if (state.leased) return { status: "in_progress" };
    return { status: "deferred", code: state.code ?? "queued", retryAtMs: state.retryAtMs };
  }

  /**
   * `startedMs` is the time BEFORE the claim was asked for, because the lease runs from there. The answer can come so
   * late that another worker has sent the email and the provider has forgotten the key. Then no request may start.
   * How old the mail and its uncertainty are is another matter: the outbox's clock decides, see `claimedAtMs`.
   */
  private async deliver(claim: MailClaim, startedMs: number): Promise<MailResult> {
    const { mail } = claim;
    if (claim.uncertainSinceMs !== null && claim.claimedAtMs - claim.uncertainSinceMs > UNCERTAIN_LIMIT_MS) {
      return this.settle(claim, { state: "failed", code: "outcome_unknown", uncertainSinceMs: claim.uncertainSinceMs });
    }
    if (claim.claimedAtMs - claim.enqueuedAtMs > MAX_MAIL_AGE_MS) {
      return this.settle(claim, { state: "failed", code: "expired_in_outbox", uncertainSinceMs: claim.uncertainSinceMs });
    }

    let uncertainSinceMs = claim.uncertainSinceMs;
    for (let attempt = 1; ; attempt++) {
      const begun = await this.begin(mail, startedMs, uncertainSinceMs);
      if (begun === "suppressed") return this.settle(claim, { state: "suppressed", uncertainSinceMs });
      if (typeof begun === "string") {
        return this.defer(claim, { kind: "transient", code: begun, accepted: "no" }, uncertainSinceMs);
      }

      const delivery = await begun.delivery;
      if (delivery.kind === "sent") return this.settle(claim, { state: "sent", providerId: delivery.providerId }, 200);
      if (delivery.kind === "permanent") {
        return this.settle(claim, { state: "failed", code: delivery.code, uncertainSinceMs }, delivery.httpStatus);
      }
      if (delivery.accepted === "unknown") uncertainSinceMs ??= claim.claimedAtMs;
      const waitMs = (delivery.retryAfterMs ?? 0) + this.jitter(1000 * 2 ** (attempt - 1));
      if (!retryableNow(delivery) || attempt >= MAX_HTTP_TRIES || waitMs > MAX_IN_PROCESS_WAIT_MS) {
        return this.defer(claim, delivery, uncertainSinceMs);
      }
      this.log(mail.template, mail.idempotencyKey, "retrying", delivery.code, delivery.httpStatus);
      await this.sleep(waitMs);
    }
  }

  /**
   * Starts one request, or says why not. While no slot is free it waits WITHOUT the address, so a complaint can be stored
   * in the meantime, and then it reads the list again.
   */
  private async begin(mail: QueuedMail, startedMs: number, uncertainSinceMs: number | null): Promise<Begun> {
    const untilMs = this.now() + MAX_ADMISSION_MS;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // The clock cannot end a read or a sleep that never answers, and it can go back.
    const timeUp = new Promise<"time_up">((resolve) => (timer = setTimeout(resolve, MAX_ADMISSION_MS, "time_up")));
    try {
      for (;;) {
        const begun = await this.tryToBegin(mail, startedMs, untilMs, timeUp, uncertainSinceMs);
        if (typeof begun !== "number") return begun;
        if (this.now() + begun > untilMs) return "rate_limited";
        if ((await Promise.race([this.sleep(begun), timeUp])) === "time_up") return "rate_limited";
      }
    } finally {
      clearTimeout(timer);
    }
  }

  /** One read of the list, and the request if everything allows it. A number: no slot is free for that many ms. */
  private async tryToBegin(
    mail: QueuedMail,
    startedMs: number,
    untilMs: number,
    timeUp: Promise<"time_up">,
    uncertainSinceMs: number | null,
  ): Promise<Begun | number> {
    let begun: Begun | number | null = null;
    let open = true;
    // Synchronous on purpose: with an `await` in here, the lock could go between the last check and the request.
    const start = (): undefined => {
      const nowMs = this.now();
      // The port gave up before, it called us twice, or the read took too long.
      if (!open || begun !== null || nowMs > untilMs) return;
      if (nowMs - startedMs > LAST_START_MS) {
        begun = "lease_running_out";
        return;
      }
      let waitMs: number;
      try {
        waitMs = this.rateLimiter.take(nowMs);
      } catch {
        waitMs = Number.NaN;
      }
      if (waitMs === 0) begun = { delivery: this.post(mail) };
      else begun = waitMs > 0 ? waitMs : "rate_limited";
    };
    let allowed: boolean | "time_up" = true;
    try {
      allowed = await Promise.race([this.#options.suppression.whileNotSuppressed(mail.to, start, uncertainSinceMs), timeUp]);
    } catch {
      // A request that has started counts, whatever happened to the lock after it.
    } finally {
      open = false;
    }
    return begun ?? (allowed === false ? "suppressed" : "suppression_unavailable");
  }

  private sleep(ms: number): Promise<void> {
    return (this.#options.sleep ?? ((t: number) => new Promise<void>((r) => setTimeout(r, t))))(ms);
  }

  /** Calls `fetch` before it returns. `tryToBegin` relies on that. */
  private async post(mail: QueuedMail): Promise<Delivery> {
    let res: Response;
    let body: unknown;
    try {
      res = await (this.#options.fetch ?? fetch)(RESEND_EMAILS_URL, {
        method: "POST",
        headers: {
          authorization: `Bearer ${this.#options.apiKey}`,
          "content-type": "application/json",
          "idempotency-key": mail.idempotencyKey,
          // Resend answers 403 to requests without one.
          "user-agent": "rapt-mailer/1",
        },
        body: JSON.stringify({
          from: this.from,
          to: [mail.to],
          subject: mail.subject,
          html: mail.html,
          text: mail.text,
          ...(this.replyTo ? { reply_to: this.replyTo } : {}),
          tags: mail.tags,
        }),
        redirect: "error",
        signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
      });
    } catch {
      return { kind: "transient", code: "network_error", accepted: "unknown" };
    }
    try {
      body = await res.json();
    } catch {
      body = null;
    }
    return classifyResendResponse(res.status, body, res.headers.get("retry-after"), Date.parse(res.headers.get("date") ?? "") || this.now());
  }

  private defer(
    claim: MailClaim,
    delivery: Transient,
    uncertainSinceMs: number | null,
  ): Promise<MailResult> {
    const backoffMs = this.jitter(Math.min(60_000 * 2 ** (claim.attempt - 1), 6 * 3_600_000));
    const outcome: MailOutcome = {
      state: "pending",
      code: delivery.code,
      retryAtMs: this.now() + (delivery.retryAfterMs ?? 0) + backoffMs,
      uncertainSinceMs,
    };
    return this.settle(claim, outcome, delivery.httpStatus);
  }

  private async settle(claim: MailClaim, outcome: MailOutcome, httpStatus?: number): Promise<MailResult> {
    const { template, idempotencyKey: key } = claim.mail;
    if (!(await this.#options.outbox.settle(key, claim.leaseToken, outcome))) {
      // Another worker took over, so its result counts. What we saw was not stored and must not be reported.
      const stored = await this.existing(key);
      this.log(template, key, stored.status, "lease_lost", httpStatus);
      return stored;
    }
    const result: MailResult =
      outcome.state === "sent"
        ? { status: "sent", providerId: outcome.providerId }
        : outcome.state === "suppressed"
          ? { status: "suppressed" }
          : outcome.state === "failed"
            ? { status: "failed", code: outcome.code }
            : { status: "deferred", code: outcome.code, retryAtMs: outcome.retryAtMs };
    return this.report(template, key, result, httpStatus);
  }

  private report(template: string, key: string, result: MailResult, httpStatus?: number): MailResult {
    this.log(template, key, result.status, "code" in result ? result.code : undefined, httpStatus);
    return result;
  }

  /** The email is what counts: a logger that throws, or whose promise is rejected, is ignored. */
  private log(
    template: string,
    key: string,
    status: MailLogEvent["status"],
    code: string | undefined,
    httpStatus: number | undefined,
  ): void {
    const event: MailLogEvent = {
      event: "mail",
      template,
      key: createHash("sha256").update(key).digest("hex").slice(0, 12),
      status,
      ...(code === undefined ? {} : { code }),
      ...(httpStatus === undefined ? {} : { httpStatus }),
    };
    (async () => this.#options.log?.(event))().catch(() => {});
  }

  private now(): number {
    return (this.#options.now ?? Date.now)();
  }

  /** Between half of the value and all of it. */
  private jitter(ms: number): number {
    return Math.round(ms / 2 + ((this.#options.random ?? Math.random)() * ms) / 2);
  }
}

/** Only rate limiting and server errors are repeated while the caller waits. */
function retryableNow(delivery: Transient): boolean {
  if (delivery.httpStatus === undefined) return false;
  return delivery.httpStatus >= 500 || (delivery.httpStatus === 429 && !delivery.code.endsWith("_quota_exceeded"));
}

/**
 * Uses the status and Resend's error `name`, per https://resend.com/docs/api-reference/errors. The provider's
 * `message` can quote the address, so it is matched in one case and never passed on.
 */
function classifyResendResponse(
  status: number,
  body: unknown,
  retryAfter: string | null,
  /** The provider's own time if it gave one, because a `Retry-After` can be a date. */
  nowMs: number,
): Delivery {
  const field = (name: string): string | undefined => {
    const value = typeof body === "object" && body !== null ? (body as Record<string, unknown>)[name] : undefined;
    return typeof value === "string" ? value : undefined;
  };
  if (status >= 200 && status < 300) {
    const id = field("id");
    return id && /^[A-Za-z0-9-]{1,64}$/.test(id)
      ? { kind: "sent", providerId: id }
      : // Accepted, but we cannot tell which email it became. The same key returns the id on the next try.
        { kind: "transient", code: "unreadable_response", accepted: "unknown" };
  }
  const name = field("name") ?? "";
  const code = /^[a-z_]{1,64}$/.test(name) ? name : `http_${status}`;
  const retryAfterMs = parseRetryAfter(retryAfter, nowMs);
  const wait = retryAfterMs === null ? {} : { retryAfterMs };
  if (status === 429) return { kind: "transient", code, httpStatus: status, accepted: "no", ...wait };
  if (status >= 500) return { kind: "transient", code, httpStatus: status, accepted: "unknown", ...wait };
  // Another request with this key is still running, so the email may be on its way.
  if (code === "concurrent_idempotent_requests") {
    return { kind: "transient", code, httpStatus: status, accepted: "unknown" };
  }
  // "Retry the request after a short delay."
  if (code === "resource_locked") return { kind: "transient", code, httpStatus: status, accepted: "no", ...wait };
  // For a bad key Resend documents 400 as well as 401, with the name that it also uses for a bad field.
  if (status === 400 && code === "validation_error" && /^API key is invalid/i.test(field("message") ?? "")) {
    return { kind: "transient", code: "api_key_rejected", httpStatus: status, accepted: "no" };
  }
  // A bad key or an unverified domain is our fault, not the message's. Keep the mail until it is fixed.
  if (status === 401 || status === 403) return { kind: "transient", code, httpStatus: status, accepted: "no" };
  return { kind: "permanent", code, httpStatus: status };
}

function parseRetryAfter(value: string | null, nowMs: number): number | null {
  if (!value) return null;
  const ms = /^\d+$/.test(value.trim()) ? Number(value) * 1000 : Date.parse(value) - nowMs;
  // Very many digits give Infinity, which the cap covers too.
  return Number.isNaN(ms) ? null : Math.min(Math.max(ms, 0), MAX_RETRY_AFTER_MS);
}
