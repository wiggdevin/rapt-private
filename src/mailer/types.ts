import { createHash } from "node:crypto";
import { isRecipientAddress } from "../emails/recipient.js";

export interface MailTag {
  name: string;
  value: string;
}

/**
 * One rendered email to one person. The output of the templates in `src/emails` plus `to` fits this shape; extra
 * members such as `from` are ignored, because the sender comes from configuration only.
 */
export interface MailMessage {
  to: string;
  subject: string;
  html: string;
  text: string;
  /** Template id, for example `order_confirmation`. It is logged, so it must not contain anything personal. */
  template: string;
  /** One value per real-world event, for example `order_confirmation/<order>`. `null` is refused at run time. */
  idempotencyKey: string | null;
  tags?: readonly MailTag[];
}

/** A message that passed validation: address in the stored form, non-null key. */
export interface QueuedMail {
  to: string;
  subject: string;
  html: string;
  text: string;
  template: string;
  idempotencyKey: string;
  tags: readonly MailTag[];
}

export type MailResult =
  | { status: "sent"; providerId: string }
  /** This idempotency key was sent before. Nothing went out now. */
  | { status: "already_sent"; providerId: string }
  /** The address hard-bounced or complained earlier. Final. */
  | { status: "suppressed" }
  /** Final. The code is a provider error name or one of ours, never free text. */
  | { status: "failed"; code: string }
  /** Kept in the outbox. `dispatchDue` tries again at or after `retryAtMs`. */
  | { status: "deferred"; code: string; retryAtMs: number }
  /** Another worker holds this message right now. */
  | { status: "in_progress" };

/** The only thing the mailer ever logs. It has no field for an address, a name, a subject or a body. */
export interface MailLogEvent {
  event: "mail";
  template: string;
  /** Short hash of the idempotency key, for matching log lines to an outbox row. */
  key: string;
  status: MailResult["status"] | "retrying";
  code?: string;
  httpStatus?: number;
}

export type MailLogSink = (event: MailLogEvent) => void;

export type MailInvalidField = "to" | "subject" | "body" | "template" | "idempotencyKey" | "tags";

/** A bug in the caller. The message names the field and never its value. */
export class MailInvalidError extends Error {
  constructor(readonly field: MailInvalidField) {
    super(`Email message refused: invalid ${field}`);
    this.name = "MailInvalidError";
  }
}

/**
 * The address as it is when it has the form that checkout stores, else null. The rule is the one the templates use, see
 * `docs/stripe/recipient-addresses.md`. Nothing is trimmed, lower-cased or repaired. Anything but a string is refused
 * first, because a pattern would read the array `["pat@example.com"]` as that address.
 */
export function normalizeMailAddress(value: unknown): string | null {
  return typeof value === "string" && isRecipientAddress(value) ? value : null;
}

/** A string with more than white space. */
export const isFilled = (value: unknown): value is string => typeof value === "string" && value.trim() !== "";
const matches = (pattern: RegExp, value: unknown): value is string => typeof value === "string" && pattern.test(value);

export function validateMail(message: MailMessage): QueuedMail {
  const to = normalizeMailAddress(message.to);
  if (!to) throw new MailInvalidError("to");
  if (!isFilled(message.subject) || message.subject.length > 500 || /\p{Cc}/u.test(message.subject)) {
    throw new MailInvalidError("subject");
  }
  if (!isFilled(message.html) || !isFilled(message.text)) throw new MailInvalidError("body");
  if (!matches(/^[A-Za-z0-9_-]{1,64}$/, message.template)) throw new MailInvalidError("template");
  const key = message.idempotencyKey;
  // Resend accepts 1-256 characters. Printable ASCII only, because it travels in a header.
  if (!matches(/^[\x21-\x7e]{1,256}$/, key)) throw new MailInvalidError("idempotencyKey");

  const given: unknown = message.tags ?? [];
  if (!Array.isArray(given) || !given.every((t) => typeof t === "object" && t !== null)) throw new MailInvalidError("tags");
  const tags = [
    ...(given as MailTag[]).filter((t) => t.name !== "template").map(({ name, value }) => ({ name, value })),
    { name: "template", value: message.template },
  ];
  const tagText = /^[A-Za-z0-9_-]{1,256}$/;
  if (
    new Set(tags.map((t) => t.name)).size !== tags.length ||
    !tags.every((t) => matches(tagText, t.name) && matches(tagText, t.value))
  ) {
    throw new MailInvalidError("tags");
  }
  return {
    to,
    subject: message.subject,
    html: message.html,
    text: message.text,
    template: message.template,
    idempotencyKey: key,
    tags,
  };
}

/** Same key with another digest means two different emails claim to be one event. */
export function mailDigest(mail: QueuedMail): string {
  const { to, subject, html, text, template, tags } = mail;
  return createHash("sha256").update(JSON.stringify([to, subject, html, text, template, tags])).digest("hex");
}
