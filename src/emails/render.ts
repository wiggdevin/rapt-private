import { z } from "zod/v3";
import { singleLine } from "./escape.js";
import { renderLayoutHtml, renderLayoutText } from "./layout.js";
import { isRecipientAddress } from "./recipient.js";
import { isScanLink, namesStoreHost } from "./scan-link.js";
import type { LayoutInput } from "./layout.js";
import {
  DEFAULT_TRACKING_HOSTS,
  ENCODED_WORD,
  ENCODED_WORD_MESSAGE,
  cardDeliveredSchema,
  cardShippedSchema,
  deletionReceiptSchema,
  deletionRequestReceivedSchema,
  giftReceivedSchema,
  helpPageUrl,
  isoTimestamp,
  operatorText,
  orderCancelledSchema,
  orderConfirmationSchema,
  playbackTurnedOffSchema,
  printDelayedSchema,
  raptSiteUrl,
  refundIssuedSchema,
  showsSomething,
} from "./schemas.js";
import type {
  CardDeliveredInput,
  CardShippedInput,
  DeletionReceiptInput,
  DeletionRequestReceivedInput,
  GiftReceivedInput,
  OrderCancelledInput,
  OrderConfirmationInput,
  PlaybackTurnedOffInput,
  PrintDelayedInput,
  RefundIssuedInput,
} from "./schemas.js";
import { cardDelivered } from "./templates/card-delivered.js";
import { cardShipped } from "./templates/card-shipped.js";
import { deletionReceipt } from "./templates/deletion-receipt.js";
import { deletionRequestReceived } from "./templates/deletion-request-received.js";
import { giftReceived } from "./templates/gift-received.js";
import { orderCancelled } from "./templates/order-cancelled.js";
import { orderConfirmation } from "./templates/order-confirmation.js";
import { playbackTurnedOff } from "./templates/playback-turned-off.js";
import { printDelayed } from "./templates/print-delayed.js";
import { refundIssued } from "./templates/refund-issued.js";
import type { TemplateContent, TemplateContext } from "./templates/types.js";

/** The verified sending domain. Every From address must be on it. */
export const SENDING_DOMAIN = "send.raptcards.com";

/** Longest subject we send. Longer ones fall back to the template's fixed short subject. */
export const MAX_SUBJECT_LENGTH = 78;

/**
 * The send configuration, supplied by the caller at deploy time.
 * No address or help page is written into the templates.
 */
export interface EmailSendConfig {
  /** Mailbox on the verified sending domain. */
  fromAddress: string;
  /**
   * A monitored mailbox that receives replies. The sending domain cannot receive
   * mail, so an address on it is refused. Also printed in the footer.
   */
  replyTo: string;
  /** The scan help page the gift email links to. https, on a Rapt host. */
  helpUrl: string;
  /** Shown in the header, the subject and the From display name. */
  brandName?: string;
  /** Linked in the footer. Must be on a Rapt host. */
  siteUrl?: string;
  /** Optional extra footer line, for example a postal address. */
  footerLine?: string;
  /**
   * Hosts a tracking link may use, matched exactly. Replaces the built-in list of
   * carrier hosts when given. A link on any other host is left out of the email.
   */
  trackingHosts?: readonly string[];
  /**
   * Lets a corrected deletion receipt (one with `correctsRevision`) be rendered.
   * Off unless set to `true`: whether customers are emailed a correction is the
   * owner's decision.
   */
  allowCorrectedReceipts?: boolean;
}

const DEFAULT_BRAND_NAME = "Rapt Cards";
const DEFAULT_SITE_URL = "https://raptcards.com";

/** One entry per template: the request a caller passes to `renderEmail`. */
export type EmailRequest =
  | { template: "order_confirmation"; data: OrderConfirmationInput }
  | { template: "card_shipped"; data: CardShippedInput }
  | { template: "gift_received"; data: GiftReceivedInput }
  | { template: "deletion_receipt"; data: DeletionReceiptInput }
  | { template: "refund_issued"; data: RefundIssuedInput }
  | { template: "order_cancelled"; data: OrderCancelledInput }
  | { template: "print_delayed"; data: PrintDelayedInput }
  | { template: "card_delivered"; data: CardDeliveredInput }
  | { template: "deletion_request_received"; data: DeletionRequestReceivedInput }
  | { template: "playback_turned_off"; data: PlaybackTurnedOffInput };

export type EmailTemplateName = EmailRequest["template"];

export const EMAIL_TEMPLATE_NAMES: readonly EmailTemplateName[] = [
  "order_confirmation",
  "card_shipped",
  "gift_received",
  "deletion_receipt",
  "refund_issued",
  "order_cancelled",
  "print_delayed",
  "card_delivered",
  "deletion_request_received",
  "playback_turned_off",
];

export interface RenderedEmail {
  template: EmailTemplateName;
  /** `Brand <mailbox@send.raptcards.com>` */
  from: string;
  replyTo: string;
  subject: string;
  html: string;
  text: string;
  /** Provider tags. Ids and template names only, never an address or a name. */
  tags: Array<{ name: string; value: string }>;
  /** Pass as the `Idempotency-Key` header so a retried job cannot send twice. */
  idempotencyKey: string;
}

export interface EmailValidationIssue {
  /** Field path made of schema field names and array indexes only. */
  path: string;
  /** The validator's issue code, for example `invalid_type` or `custom`. */
  code: string;
  message: string;
}

/**
 * Describes an issue without the rejected value. Zod's own messages quote
 * what they received (enum values, unknown key names), and these errors end
 * up in worker logs, so the message is rebuilt from the issue code alone.
 * `custom` messages are fixed strings written in this module.
 */
function describeIssue(issue: z.ZodIssue): string {
  switch (issue.code) {
    case z.ZodIssueCode.custom:
      return issue.message;
    case z.ZodIssueCode.unrecognized_keys:
      return `has ${issue.keys.length} unrecognized key(s)`;
    case z.ZodIssueCode.invalid_type:
      return issue.received === "undefined" ? "is required" : `must be of type ${issue.expected}`;
    case z.ZodIssueCode.too_small:
      return "is too small or too short";
    case z.ZodIssueCode.too_big:
      return "is too big or too long";
    case z.ZodIssueCode.invalid_string:
      return "is not in the expected format";
    case z.ZodIssueCode.invalid_enum_value:
    case z.ZodIssueCode.invalid_literal:
      return "is not an allowed value";
    default:
      return `is invalid (${issue.code})`;
  }
}

/**
 * Thrown when template data, send config or a recipient fails validation.
 * Neither `message` nor `issues` ever contains a rejected value or an unknown key name.
 */
export class EmailValidationError extends Error {
  readonly issues: readonly EmailValidationIssue[];
  constructor(what: string, error: z.ZodError) {
    const issues = error.issues.map((issue) => ({
      path: issue.path.join("."),
      code: issue.code,
      message: describeIssue(issue),
    }));
    super(`Invalid ${what}: ${issues.map((i) => `${i.path || "(root)"} ${i.message}`).join("; ")}`);
    this.name = "EmailValidationError";
    this.issues = issues;
  }
}

/** For the addresses in the send config, which are ours. */
const mailbox = z.string().max(254).email();

/** Checkout's rule, so that whoever could pay can be written to. */
const recipientAddress = z.string().refine(isRecipientAddress, { message: "is not an accepted email address" });

/** True for the sending domain and anything under it. */
const onSendingDomain = (address: string): boolean => {
  const domain = address.slice(address.lastIndexOf("@") + 1).toLowerCase();
  return domain === SENDING_DOMAIN || domain.endsWith(`.${SENDING_DOMAIN}`);
};

const hostname = z
  .string()
  .max(253)
  .regex(/^(?:[a-z0-9-]+\.)+[a-z0-9-]+$/i)
  .transform((value) => value.toLowerCase());

const configSchema = z
  .object({
    fromAddress: mailbox.refine((value) => value.toLowerCase().endsWith(`@${SENDING_DOMAIN}`), {
      message: `must be a mailbox on ${SENDING_DOMAIN}`,
    }),
    replyTo: mailbox.refine((value) => !onSendingDomain(value), {
      message: `must not be on ${SENDING_DOMAIN}, which cannot receive mail`,
    }),
    helpUrl: helpPageUrl,
    brandName: operatorText(60).default(DEFAULT_BRAND_NAME),
    siteUrl: raptSiteUrl.default(DEFAULT_SITE_URL),
    footerLine: operatorText(200).optional(),
    trackingHosts: z
      .array(hostname)
      .min(1)
      .max(50)
      .default([...DEFAULT_TRACKING_HOSTS]),
    allowCorrectedReceipts: z.boolean().default(false),
  })
  .strict();

function parse<S extends z.ZodTypeAny>(schema: S, value: unknown, what: string): z.output<S> {
  const result = schema.safeParse(value);
  if (!result.success) throw new EmailValidationError(what, result.error);
  return result.data as z.output<S>;
}

/** Throws for a send configuration that no mail could be rendered with. */
export function assertSendConfig(sendConfig: EmailSendConfig): void {
  parse(configSchema, sendConfig, "send config");
}

function correctionsAreOff(): EmailValidationError {
  const issue: z.ZodIssue = {
    code: z.ZodIssueCode.custom,
    path: ["correctsRevision"],
    message: "corrected receipts are off: the send config does not set allowCorrectedReceipts",
  };
  return new EmailValidationError("deletion_receipt data", new z.ZodError([issue]));
}

/** A known carrier's host, on the default port. */
function isCarrierLink(trackingUrl: string, allowed: readonly string[]): boolean {
  const url = new URL(trackingUrl);
  return url.port === "" && allowed.includes(url.hostname);
}

function buildContent(
  request: EmailRequest,
  ctx: TemplateContext,
  config: z.output<typeof configSchema>,
): TemplateContent {
  switch (request.template) {
    case "order_confirmation":
      return orderConfirmation(parse(orderConfirmationSchema, request.data, "order_confirmation data"), ctx);
    case "card_shipped": {
      const { trackingUrl, ...data } = parse(cardShippedSchema, request.data, "card_shipped data");
      // A link elsewhere is left out, and the customer still hears that the card shipped.
      const usable = trackingUrl !== undefined && isCarrierLink(trackingUrl, config.trackingHosts);
      return cardShipped(usable ? { ...data, trackingUrl } : data, ctx);
    }
    case "gift_received":
      return giftReceived(parse(giftReceivedSchema, request.data, "gift_received data"), ctx);
    case "deletion_receipt": {
      const data = parse(deletionReceiptSchema, request.data, "deletion_receipt data");
      if (data.correctsRevision !== undefined && !config.allowCorrectedReceipts) throw correctionsAreOff();
      return deletionReceipt(data, ctx);
    }
    case "refund_issued":
      return refundIssued(parse(refundIssuedSchema, request.data, "refund_issued data"), ctx);
    case "order_cancelled":
      return orderCancelled(parse(orderCancelledSchema, request.data, "order_cancelled data"), ctx);
    case "print_delayed":
      return printDelayed(parse(printDelayedSchema, request.data, "print_delayed data"), ctx);
    case "card_delivered":
      return cardDelivered(parse(cardDeliveredSchema, request.data, "card_delivered data"), ctx);
    case "deletion_request_received":
      return deletionRequestReceived(
        parse(deletionRequestReceivedSchema, request.data, "deletion_request_received data"),
        ctx,
      );
    case "playback_turned_off":
      return playbackTurnedOff(parse(playbackTurnedOffSchema, request.data, "playback_turned_off data"), ctx);
    default: {
      const unknown: never = request;
      void unknown;
      // The template name is caller input, so it is not echoed.
      throw new Error("Unknown email template");
    }
  }
}

/**
 * The last gate, over what actually leaves: input checks cannot see what
 * joining or cleaning up values might produce. The From name is free text by
 * now, so it may not name the store's address either, and removing punctuation
 * from it must not have formed an encoded mail header word.
 */
function assertNoScanLink(parts: Record<string, readonly string[]>, displayName: string): void {
  const issues: z.ZodIssue[] = Object.entries(parts)
    .filter(([, values]) => values.some(isScanLink))
    .map(([part]) => ({
      code: z.ZodIssueCode.custom,
      path: ["output", part],
      message: "must not contain a card scan link",
    }));
  if (!isScanLink(displayName) && namesStoreHost(displayName)) {
    issues[issues.length] = {
      code: z.ZodIssueCode.custom,
      path: ["output", "from"],
      message: "must not name the store's web address",
    };
  }
  if (ENCODED_WORD.test(displayName)) {
    issues[issues.length] = { code: z.ZodIssueCode.custom, path: ["output", "from"], message: ENCODED_WORD_MESSAGE };
  }
  if (issues.length > 0) throw new EmailValidationError("rendered email", new z.ZodError(issues));
}

/** What a fence hands back. Declared here so this module does not import the fence. */
export interface FenceReceiptRecord {
  receiptId: string;
  orderId: string;
  orderGeneration: number;
  status: "PROVISIONAL" | "FINAL";
  internalPrefixEmptyVerifiedAt: string;
  horizonSatisfied: boolean;
  externalCopies: DeletionReceiptInput["externalCopies"];
  issuedAt: string;
  finalizedAt?: string;
  revision?: number;
  correctsRevision?: number;
  correctionOpenedAt?: string;
}

/** What says which revision a receipt is. An extra may add these, never change them. */
const REVISION_FIELDS = ["revision", "correctsRevision", "correctionOpenedAt"] as const;

/** The same value, or the same instant written another way. */
const agrees = (a: unknown, b: unknown): boolean => {
  if (a === b) return true;
  // Both must be timestamps the schema takes: Date.parse drops what is past a millisecond.
  const first = isoTimestamp.safeParse(a);
  const second = isoTimestamp.safeParse(b);
  return first.success && second.success && Date.parse(first.data) === Date.parse(second.data);
};

/**
 * Checked conversion of a fence record into the renderer's input type.
 * An extra that is undefined leaves what the record says.
 * Throws `EmailValidationError` if the record is not sendable, or if an extra
 * disagrees with the record about which revision this is.
 */
export function toDeletionReceiptInput(
  record: FenceReceiptRecord,
  extras: Pick<
    DeletionReceiptInput,
    "customerName" | "refund" | "revision" | "correctsRevision" | "correctionOpenedAt"
  > = {},
): DeletionReceiptInput {
  const added = extras ?? {};
  const changed = REVISION_FIELDS.filter(
    (field) => record[field] !== undefined && added[field] !== undefined && !agrees(record[field], added[field]),
  );
  if (changed.length > 0) {
    const issues = changed.map((field) => ({
      code: z.ZodIssueCode.custom,
      path: [field],
      message: "disagrees with the record",
    }));
    throw new EmailValidationError("deletion_receipt data", new z.ZodError(issues));
  }
  const given = Object.fromEntries(Object.entries(added).filter(([, value]) => value !== undefined));
  return parse(deletionReceiptSchema, { ...record, ...given }, "deletion_receipt data");
}

/**
 * Renders one transactional email to HTML and plain text.
 *
 * Pure and synchronous: no network, no clock, no randomness, no environment
 * access. The same input always gives byte-identical output, so it is safe to
 * call from a queue worker and to snapshot in tests.
 */
export function renderEmail(request: EmailRequest, sendConfig: EmailSendConfig): RenderedEmail {
  const config = parse(configSchema, sendConfig, "send config");
  const brandName = singleLine(config.brandName);
  const content = buildContent(request, { brandName, helpUrl: config.helpUrl }, config);

  const fullSubject = singleLine(content.subject);
  const subject = fullSubject.length <= MAX_SUBJECT_LENGTH ? fullSubject : content.fallbackSubject;

  const footerLines = [content.reason, content.kind];
  footerLines.push(`Questions? Email ${config.replyTo}.`);
  if (config.footerLine) footerLines.push(singleLine(config.footerLine));
  footerLines.push(`${brandName} · ${config.siteUrl}`);

  const layout: LayoutInput = {
    title: subject,
    preheader: singleLine(content.preheader),
    brandName,
    blocks: content.blocks,
    footerLines,
  };

  const cleaned = brandName.replace(/[<>"\\,;:@]/g, "").trim();
  // Removing punctuation can leave only characters that draw nothing.
  const displayName = showsSomething(cleaned) ? cleaned : DEFAULT_BRAND_NAME;
  const text = renderLayoutText(layout);
  assertNoScanLink(
    {
      subject: [subject],
      from: [displayName],
      preheader: [layout.preheader],
      text: [text],
      href: content.blocks.flatMap((block) => ("href" in block ? [block.href] : [])),
    },
    displayName,
  );

  const tags: RenderedEmail["tags"] = [{ name: "template", value: request.template }];
  if (content.orderId) tags.push({ name: "order_id", value: content.orderId });

  return {
    template: request.template,
    from: `${displayName} <${config.fromAddress}>`,
    replyTo: config.replyTo,
    subject,
    html: renderLayoutHtml(layout),
    text,
    tags,
    idempotencyKey: content.idempotencyKey,
  };
}

/** Body for `POST https://api.resend.com/emails`. */
export interface ResendEmailPayload {
  from: string;
  to: string[];
  subject: string;
  html: string;
  text: string;
  reply_to: string;
  tags: Array<{ name: string; value: string }>;
}

/**
 * Builds the Resend request body and headers for a rendered email.
 * It does not send anything and does not hold an API key: the caller adds the
 * `Authorization` header from its own secret store and performs the request.
 */
export function toResendRequest(
  email: RenderedEmail,
  to: string,
): { payload: ResendEmailPayload; headers: Record<string, string> } {
  const recipient = parse(recipientAddress, to, "recipient address");
  const payload: ResendEmailPayload = {
    from: email.from,
    to: [recipient],
    subject: email.subject,
    html: email.html,
    text: email.text,
    reply_to: email.replyTo,
    tags: email.tags,
  };
  return {
    payload,
    headers: { "Content-Type": "application/json", "Idempotency-Key": email.idempotencyKey },
  };
}
