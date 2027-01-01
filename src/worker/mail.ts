import type { PlaneCDatabase } from "../db/client.js";
import { isRetryableTransactionError } from "../db/errors.js";
import { MAIL_BUSY, permanentClaimRefusals, PostgresMailOutbox, PostgresMailSuppression, type MailDeliveryClaim } from "../db/mail-store.js";
import { deletionReceiptOf, deletionStartedOf } from "../db/deletion-work.js";
import { cardShippedOf, orderConfirmationOf } from "../db/order-mail.js";
import { refundIssuedOf } from "../db/refund-store.js";
import { EmailValidationError, renderEmail, SENDING_DOMAIN, type EmailSendConfig, type RenderedEmail } from "../emails/index.js";
import {
  MailInvalidError, MAX_MAIL_AGE_MS, ResendMailer, validateMail,
  type MailClaim, type MailLogEvent, type MailOutboxPort, type MailOutboxState, type MailOutcome, type MailRateLimiterPort, type MailSuppressionPort,
} from "../mailer/index.js";
import { JobFailure, type Job, type JobFacts } from "./runner.js";

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const SENDER = "orders";
const BRAND = "Rapt Cards";
/** A mail that may not go out now, for example during a dispute, is looked at again after this long. */
const HELD_FOR_MS = 15 * MINUTE;
/** How many such mails one claim steps over. Those it has seen do not count again until their time is up. */
const MAX_HELD = 500;
const IDS_IN_A_LINE = 50;

export interface MailWork {
  apiKey: string;
  /** A mailbox that somebody reads. The sending domain receives nothing. */
  replyTo: string;
}

export const sendConfigOf = ({ replyTo }: Pick<MailWork, "replyTo">): EmailSendConfig => ({
  fromAddress: `${SENDER}@${SENDING_DOMAIN}`, replyTo, helpUrl: "https://raptcards.com/help", brandName: BRAND,
});

/** A mail that could not be written. It stays in the outbox, because a new version of the worker may be able to. */
class NotRendered extends Error {
  constructor(readonly code: string) {
    super("The mail could not be written");
  }
}

interface Claimed {
  mailId: string;
  template: string;
  orderId: string | null;
}

type PassedOver = { mailId: string; reason: string };

/** The outbox for the mailer. It holds references only, so each mail is written from the order after it was claimed. */
class OrderMailOutbox implements MailOutboxPort, MailSuppressionPort {
  /** What the last claim took. */
  claimed: Claimed | null = null;
  /** The key of that mail, for `state`. */
  claimedKey = "";
  private leaseToken = "";
  /** What to add to a time of this machine to get the database's. */
  private clockShiftMs = 0;
  /** What may not go out now, and what never may and was canceled. New since a run began. */
  held: PassedOver[] = [];
  canceled: PassedOver[] = [];
  private readonly heldUntil = new Map<string, number>();
  private readonly outbox: PostgresMailOutbox;
  private readonly suppression: PostgresMailSuppression;

  constructor(private readonly database: PlaneCDatabase, emailHmacKey: Buffer, private readonly config: EmailSendConfig) {
    this.suppression = new PostgresMailSuppression(database, emailHmacKey);
    this.outbox = new PostgresMailOutbox(database, emailHmacKey);
  }

  /** Mail is queued in the transaction that it reports on, not here. */
  enqueue(): Promise<never> {
    return Promise.reject(new Error("Queue order mail with PostgresMailOutbox"));
  }

  claim(): Promise<never> {
    return this.enqueue();
  }

  async claimNext(nowMs: number, leaseMs: number): Promise<MailClaim | null> {
    this.claimed = null;
    const now = performance.now();
    for (const [id, until] of this.heldUntil) if (until <= now) this.heldUntil.delete(id);
    const claim = await this.outbox.claimNext({
      leaseMs, maxSkips: MAX_HELD, maxCancels: MAX_HELD, excludeIds: [...this.heldUntil.keys()],
      onSkipped: (mailId, reason) => {
        if (permanentClaimRefusals.has(reason)) return void this.canceled.push({ mailId, reason });
        this.heldUntil.set(mailId, now + (reason === MAIL_BUSY ? MINUTE : HELD_FOR_MS));
        this.held.push({ mailId, reason });
      },
    });
    if (!claim) return null;
    const { row, previousUncertainSinceAt } = claim;
    this.claimed = { mailId: row.id, template: row.templateName, orderId: row.orderId };
    this.claimedKey = row.idempotencyKey;
    this.leaseToken = row.leaseToken;
    // The first is what the database will compare an uncertain attempt with, so not even a microsecond later.
    const claimedAtMs = (previousUncertainSinceAt === null && row.uncertainSinceAt ? row.uncertainSinceAt : row.updatedAt).getTime();
    this.clockShiftMs = claimedAtMs - nowMs;
    try {
      const { subject, html, text, tags, idempotencyKey } = await this.render(claim);
      // One event, one key. Under a second one, the provider would send the same mail again.
      if (idempotencyKey !== row.idempotencyKey) throw new NotRendered("wrong_key");
      return {
        mail: validateMail({ to: row.recipientEmail, subject, html, text, tags, template: row.templateName, idempotencyKey: row.idempotencyKey }),
        leaseToken: row.leaseToken, attempt: row.attempts, enqueuedAtMs: row.createdAt.getTime(), claimedAtMs,
        uncertainSinceMs: previousUncertainSinceAt?.getTime() ?? null,
      };
    } catch (error) {
      const code = error instanceof NotRendered ? error.code
        : error instanceof EmailValidationError || error instanceof MailInvalidError ? "render_refused" : "render_failed";
      // Nothing was sent by this claim, so what was known about the ones before it stays as it was.
      const final = ["wrong_key", "parcel_gone", "refund_gone", "deletion_gone"].includes(code) || claimedAtMs - row.createdAt.getTime() > MAX_MAIL_AGE_MS;
      const settled = await this.outbox.settle({
        id: row.id, leaseToken: row.leaseToken, lastErrorCode: code, uncertainSinceAt: previousUncertainSinceAt,
        ...(final ? { outcome: "failed" } : { outcome: "pending", nextAttemptAt: new Date(claimedAtMs + (code === "render_failed" ? MINUTE : HOUR)) }),
      });
      const state = !settled && code.endsWith("_gone") ? await this.outbox.stateOf(row.idempotencyKey, nowMs) : null;
      // The order went on after the claim, and that canceled the mail.
      throw new NotRendered(state?.state === "failed" && state.code === "canceled" ? "canceled" : code);
    }
  }

  /** The mailer asks right before each request, and the claim may be over by then. */
  async whileNotSuppressed(address: string, start: () => undefined, uncertainSinceMs: number | null): Promise<boolean> {
    const uncertainSinceAt = uncertainSinceMs === null ? null : new Date(uncertainSinceMs);
    return this.claimed !== null
      && this.suppression.whileClaimed({ id: this.claimed.mailId, leaseToken: this.leaseToken, uncertainSinceAt }, address, start);
  }

  private async render({ row }: MailDeliveryClaim): Promise<RenderedEmail> {
    if (row.templateName === "card_shipped") return this.renderShipped(row.orderId, row.idempotencyKey.slice("card_shipped/".length));
    if (row.templateName === "refund_issued") return this.renderRefund(row.orderId, row.idempotencyKey.split("/")[2] ?? "");
    if (row.templateName === "deletion_request_received") {
      const data = row.orderId === null ? null : await deletionStartedOf(this.database, row.orderId);
      if (!data) throw new NotRendered("deletion_gone");
      return this.withoutNameIfRefused(data, (said) => renderEmail({ template: "deletion_request_received", data: said }, this.config));
    }
    if (row.templateName === "deletion_receipt") {
      const { orderId, deletionReceiptRevision: revision } = row;
      const data = orderId === null || revision === null ? null : await deletionReceiptOf(this.database, orderId, revision);
      if (!data) throw new NotRendered("deletion_gone");
      return this.withoutNameIfRefused(data, (said) => renderEmail({ template: "deletion_receipt", data: said }, this.config));
    }
    if (row.templateName !== "order_confirmation" || row.orderId === null) throw new NotRendered("no_template");
    const data = await orderConfirmationOf(this.database, row.orderId);
    if (!data) throw new NotRendered("order_not_paid");
    try {
      return renderEmail({ template: "order_confirmation", data }, this.config);
    } catch (error) {
      if (!(error instanceof EmailValidationError)) throw error;
      // The name and address are the buyer's own text, and the templates refuse some of it. The rest is worth sending.
      const { customerName: _name, shipTo: _address, ...rest } = data;
      return renderEmail({ template: "order_confirmation", data: rest }, this.config);
    }
  }

  private async renderShipped(orderId: string | null, parcelId: string): Promise<RenderedEmail> {
    const data = orderId === null ? null : await cardShippedOf(this.database, orderId, parcelId);
    if (!data) throw new NotRendered("parcel_gone");
    const write = (parcel: typeof data) => renderEmail({ template: "card_shipped", data: parcel }, this.config);
    try {
      return write(data);
    } catch (error) {
      if (!(error instanceof EmailValidationError)) throw error;
      const { customerName: _name, shipTo: _address, ...carrier } = data;
      try {
        return write(carrier);
      } catch (again) {
        // The carrier's text as well. That the card is on its way is still worth saying.
        if (!(again instanceof EmailValidationError)) throw again;
        return write({ orderId: data.orderId, parcelId: data.parcelId, shippedAt: data.shippedAt });
      }
    }
  }

  private async renderRefund(orderId: string | null, refundId: string): Promise<RenderedEmail> {
    const data = orderId === null ? null : await refundIssuedOf(this.database, orderId, refundId);
    if (!data) throw new NotRendered("refund_gone");
    return this.withoutNameIfRefused(data, (said) => renderEmail({ template: "refund_issued", data: said }, this.config));
  }

  /** The name is the buyer's own text, and the templates refuse some of it. */
  private withoutNameIfRefused<T extends { customerName?: string | undefined }>(data: T, write: (data: T) => RenderedEmail): RenderedEmail {
    try {
      return write(data);
    } catch (error) {
      if (!(error instanceof EmailValidationError) || data.customerName === undefined) throw error;
      const { customerName: _name, ...rest } = data;
      return write(rest as T);
    }
  }

  async settle(_key: string, leaseToken: string, outcome: MailOutcome): Promise<boolean> {
    const id = this.claimed?.mailId;
    if (!id) return false;
    if (outcome.state === "sent") {
      const { providerId: providerMessageId } = outcome;
      return await this.outbox.settle({ id, leaseToken, outcome: "sent", providerMessageId }) === true ||
        // Erasing the buyer or the order cancels mail that is on its way. That it went out is still worth knowing.
        this.outbox.acknowledgeLate({ id, providerMessageId, sentAt: new Date() });
    }
    const uncertainSinceAt = outcome.uncertainSinceMs === null ? null : new Date(outcome.uncertainSinceMs);
    if (outcome.state === "failed") {
      return await this.outbox.settle({ id, leaseToken, outcome: "failed", lastErrorCode: outcome.code, uncertainSinceAt }) === true;
    }
    if (outcome.state === "suppressed") return await this.outbox.settle({ id, leaseToken, outcome: "suppressed", uncertainSinceAt }) === true;
    return await this.outbox.settle({
      id, leaseToken, outcome: "pending", lastErrorCode: outcome.code, nextAttemptAt: new Date(outcome.retryAtMs + this.clockShiftMs), uncertainSinceAt,
    }) === true;
  }

  state(key: string, nowMs: number): Promise<MailOutboxState | null> {
    return this.outbox.stateOf(key, nowMs);
  }
}

interface MailJobOptions {
  forMs: number;
  /** For tests. */
  fetch?: typeof fetch;
  rateLimiter?: MailRateLimiterPort;
  sleep?: (ms: number) => Promise<void>;
}

const some = (name: string, entries: readonly JobFacts[]): JobFacts =>
  entries.length === 0 ? {} : { [name]: entries.slice(0, IDS_IN_A_LINE), [`${name}Count`]: entries.length };

/**
 * Sends what is due. A mail that has to wait ends the run as a failure, because the next ones would most likely meet the
 * same outage. It has its own time for another try, so the next run begins with the mail after it.
 *
 * With nothing else to send, a run finds the outbox empty until then. That says nothing about the outage, so those runs
 * count as failures too, until a mail was sent or none of those that wait for it is left. One that is on hold by now
 * waits for something else.
 */
export function mailJob(database: PlaneCDatabase, emailHmacKey: Buffer, work: MailWork, { forMs, ...transport }: MailJobOptions): Job {
  const outbox = new OrderMailOutbox(database, emailHmacKey, sendConfigOf(work));
  const mailer = new ResendMailer({
    ...transport, apiKey: work.apiKey, replyTo: work.replyTo, fromDomain: SENDING_DOMAIN, fromLocalPart: SENDER, fromName: BRAND,
    outbox, suppression: outbox, log: (event) => void events.push(event),
  });
  let events: MailLogEvent[] = [];
  const waiting = new Map<string, { key: string; facts: JobFacts }>();
  return {
    name: "mail-send", everyMs: 5 * SECOND, overdueAfterMs: 15 * MINUTE,
    async run(signal) {
      const until = performance.now() + forMs;
      outbox.held = [];
      outbox.canceled = [];
      const notSent: JobFacts[] = [];
      const leaseLost: JobFacts[] = [];
      const notStored: JobFacts[] = [];
      const counts: Record<string, number> = {};
      const count = (name: string) => (counts[name] = (counts[name] ?? 0) + 1);
      let waits = false;
      while (!waits && !signal.aborted && performance.now() < until) {
        events = [];
        try {
          const [result] = await mailer.dispatchDue(1);
          if (!result) break;
          for (const { status } of events) if (status === "retrying") count("retried");
          const last = events.at(-1);
          const mailId = outbox.claimed?.mailId ?? "";
          waiting.delete(mailId);
          const httpStatus = last?.httpStatus === undefined ? {} : { httpStatus: last.httpStatus };
          if (result.status === "failed" && result.code === "canceled") {
            outbox.canceled.push({ mailId, reason: "erased_or_ineligible" });
          } else if (last?.code === "lease_lost") {
            // What is stored now is another worker's result, so that one reports it.
            leaseLost.push({ ...outbox.claimed, stored: result.status, ...httpStatus });
          } else if (result.status === "deferred") {
            waits = true;
            notSent.push({ ...outbox.claimed, failure: result.code, ...httpStatus });
            waiting.set(mailId, { key: outbox.claimedKey, facts: { failure: result.code, ...httpStatus } });
          } else if (result.status === "failed") {
            notSent.push({ ...outbox.claimed, failure: result.code, final: true, ...httpStatus });
          } else {
            count(result.status);
            if (result.status === "sent") waiting.clear();
          }
        } catch (error) {
          if (outbox.claimed && isRetryableTransactionError(error)) {
            // Somebody had the buyer or the order all through the retries. The lease runs out, and then the mail is tried
            // again under the same key. The one after it need not wait for that.
            notStored.push({ ...outbox.claimed });
            continue;
          }
          if (!(error instanceof NotRendered)) throw error;
          const mailId = outbox.claimed?.mailId ?? "";
          waiting.delete(mailId);
          if (error.code === "canceled") outbox.canceled.push({ mailId, reason: "erased_or_ineligible" });
          else notSent.push({ ...outbox.claimed, failure: error.code });
        }
      }
      const facts = { ...counts, ...some("held", outbox.held), ...some("canceled", outbox.canceled), ...some("leaseLost", leaseLost), ...some("notStored", notStored), ...some("notSent", notSent) };
      for (const { mailId, reason } of outbox.held) if (reason !== MAIL_BUSY) waiting.delete(mailId);
      if (notSent.length > 0) throw new JobFailure({ failure: "mail_not_sent", ...facts });
      for (const [mailId, { key, facts: outage }] of waiting) {
        if ((await outbox.state(key, Date.now()))?.state === "pending") throw new JobFailure({ failure: "mail_outage", outage, ...facts });
        waiting.delete(mailId);
      }
      return Object.keys(facts).length > 0 ? facts : null;
    },
  };
}

const EXPIRED_AT_ONCE = 500;

/** Mail that nobody could send in time says nothing useful any more, and its row holds an address. */
export function staleMailJob(database: PlaneCDatabase, emailHmacKey: Buffer, forMs: number): Job {
  const outbox = new PostgresMailOutbox(database, emailHmacKey);
  return {
    name: "mail-expire", everyMs: HOUR, overdueAfterMs: 3 * HOUR,
    async run(signal) {
      const until = performance.now() + forMs;
      const ids: string[] = [];
      for (let found = EXPIRED_AT_ONCE; found === EXPIRED_AT_ONCE && !signal.aborted && performance.now() < until;) {
        // A day more than the mailer gives it, so that the mailer's own reason comes first.
        const batch = await outbox.cancelOlderThan(MAX_MAIL_AGE_MS + 24 * HOUR, EXPIRED_AT_ONCE);
        found = batch.length;
        ids.push(...batch);
      }
      return ids.length === 0 ? null : some("expired", ids.map((mailId) => ({ mailId })));
    },
  };
}
