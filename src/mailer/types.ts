import { createHash } from "node:crypto";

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
  tags?: ReadonlyArray<{ name: string; value: string }>;
}

/** A message that passed validation: normalised address, non-null key. */
export interface QueuedMail {
  to: string;
  subject: string;
  html: string;
  text: string;
  template: string;
  idempotencyKey: string;
  tags: ReadonlyArray<{ name: string; value: string }>;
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

/** One bare address, lower-cased. Returns null for lists, display names, control characters and anything odd. */
export function normalizeMailAddress(value: string): string | null {
  const address = value.trim().toLowerCase();
  return address.length <= 254 && /^[^\s@<>()",;:\\[\]\p{Cc}]{1,64}@[a-z0-9-]+(\.[a-z0-9-]+)+$/u.test(address)
    ? address
    : null;
}

export function validateMail(message: MailMessage): QueuedMail {
  const to = typeof message.to === "string" ? normalizeMailAddress(message.to) : null;
  if (!to) throw new MailInvalidError("to");
  if (!message.subject?.trim() || message.subject.length > 500 || /\p{Cc}/u.test(message.subject)) {
    throw new MailInvalidError("subject");
  }
  if (!message.html?.trim() || !message.text?.trim()) throw new MailInvalidError("body");
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(message.template)) throw new MailInvalidError("template");
  const key = message.idempotencyKey;
  // Resend accepts 1-256 characters. Printable ASCII only, because it travels in a header.
  if (typeof key !== "string" || !/^[\x21-\x7e]{1,256}$/.test(key)) throw new MailInvalidError("idempotencyKey");

  const tags = [
    ...(message.tags ?? []).filter((t) => t.name !== "template").map(({ name, value }) => ({ name, value })),
    { name: "template", value: message.template },
  ];
  const tagText = /^[A-Za-z0-9_-]{1,256}$/;
  if (
    new Set(tags.map((t) => t.name)).size !== tags.length ||
    !tags.every((t) => tagText.test(t.name) && tagText.test(t.value))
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
