import { z } from "zod";
import { safeHttpsUrl, singleLine } from "./escape.js";
import { renderLayoutHtml, renderLayoutText } from "./layout.js";
import type { LayoutInput } from "./layout.js";
import {
  cardShippedSchema,
  deletionReceiptSchema,
  giftReceivedSchema,
  orderConfirmationSchema,
} from "./schemas.js";
import type {
  CardShippedInput,
  DeletionReceiptInput,
  GiftReceivedInput,
  OrderConfirmationInput,
} from "./schemas.js";
import { cardShipped } from "./templates/card-shipped.js";
import { deletionReceipt } from "./templates/deletion-receipt.js";
import { giftReceived } from "./templates/gift-received.js";
import { orderConfirmation } from "./templates/order-confirmation.js";
import type { TemplateContent, TemplateContext } from "./templates/types.js";

/** The verified sending domain. Every From address must be on it. */
export const SENDING_DOMAIN = "send.raptcards.com";

export interface EmailBrandConfig {
  /** Shown in the header, the subject and the From display name. */
  brandName: string;
  /** Mailbox on the verified sending domain. */
  fromAddress: string;
  /** Where replies go. Omit to let replies go to the From address. */
  replyTo?: string;
  /** Linked in the footer. */
  siteUrl: string;
  /** Optional extra footer line, for example a postal address. */
  footerLine?: string;
}

export const DEFAULT_BRAND: Readonly<EmailBrandConfig> = Object.freeze({
  brandName: "Rapt Cards",
  fromAddress: `orders@${SENDING_DOMAIN}`,
  siteUrl: "https://raptcards.com",
});

/** One entry per template: the request a caller passes to `renderEmail`. */
export type EmailRequest =
  | { template: "order_confirmation"; data: OrderConfirmationInput }
  | { template: "card_shipped"; data: CardShippedInput }
  | { template: "gift_received"; data: GiftReceivedInput }
  | { template: "deletion_receipt"; data: DeletionReceiptInput };

export type EmailTemplateName = EmailRequest["template"];

export const EMAIL_TEMPLATE_NAMES: readonly EmailTemplateName[] = [
  "order_confirmation",
  "card_shipped",
  "gift_received",
  "deletion_receipt",
];

export interface RenderedEmail {
  template: EmailTemplateName;
  /** `Brand <mailbox@send.raptcards.com>` */
  from: string;
  replyTo?: string;
  subject: string;
  html: string;
  text: string;
  /** Provider tags. Ids and template names only, never an address or a name. */
  tags: Array<{ name: string; value: string }>;
  /** Pass as the `Idempotency-Key` header so a retried job cannot send twice. Null when the input has no id. */
  idempotencyKey: string | null;
}

/** Thrown when template data or brand config fails validation. Never includes the rejected values. */
export class EmailValidationError extends Error {
  readonly issues: ReadonlyArray<{ path: string; message: string }>;
  constructor(what: string, error: z.ZodError) {
    const issues = error.issues.map((issue) => ({ path: issue.path.join("."), message: issue.message }));
    super(`Invalid ${what}: ${issues.map((i) => `${i.path || "(root)"} ${i.message}`).join("; ")}`);
    this.name = "EmailValidationError";
    this.issues = issues;
  }
}

const mailbox = z.string().max(254).email();

const brandSchema = z
  .object({
    brandName: z.string().trim().min(1).max(60),
    fromAddress: mailbox.refine((value) => value.toLowerCase().endsWith(`@${SENDING_DOMAIN}`), {
      message: `must be a mailbox on ${SENDING_DOMAIN}`,
    }),
    replyTo: mailbox.optional(),
    siteUrl: z.string().refine((value) => safeHttpsUrl(value) !== null, { message: "must be an https URL" }),
    footerLine: z.string().trim().min(1).max(200).optional(),
  })
  .strict();

function parse<S extends z.ZodTypeAny>(schema: S, value: unknown, what: string): z.output<S> {
  const result = schema.safeParse(value);
  if (!result.success) throw new EmailValidationError(what, result.error);
  return result.data as z.output<S>;
}

function buildContent(request: EmailRequest, ctx: TemplateContext): TemplateContent {
  const what = `${request.template} data`;
  switch (request.template) {
    case "order_confirmation":
      return orderConfirmation(parse(orderConfirmationSchema, request.data, what), ctx);
    case "card_shipped":
      return cardShipped(parse(cardShippedSchema, request.data, what), ctx);
    case "gift_received":
      return giftReceived(parse(giftReceivedSchema, request.data, what), ctx);
    case "deletion_receipt":
      return deletionReceipt(parse(deletionReceiptSchema, request.data, what), ctx);
    default: {
      const unknown: never = request;
      throw new Error(`Unknown email template: ${String((unknown as { template?: unknown }).template)}`);
    }
  }
}

/**
 * Renders one transactional email to HTML and plain text.
 *
 * Pure and synchronous: no network, no clock, no randomness, no environment
 * access. The same input always gives byte-identical output, so it is safe to
 * call from a queue worker and to snapshot in tests.
 */
export function renderEmail(request: EmailRequest, brand: EmailBrandConfig = DEFAULT_BRAND): RenderedEmail {
  const config = parse(brandSchema, brand, "brand config");
  const brandName = singleLine(config.brandName);
  const content = buildContent(request, { brandName });
  const subject = singleLine(content.subject);

  const footerLines = [content.reason, "This is a service message about your order, not marketing."];
  if (config.footerLine) footerLines.push(config.footerLine);
  footerLines.push(`${brandName} · ${safeHttpsUrl(config.siteUrl) ?? config.siteUrl}`);

  const layout: LayoutInput = {
    title: subject,
    preheader: singleLine(content.preheader),
    brandName,
    blocks: content.blocks,
    footerLines,
  };

  const tags: RenderedEmail["tags"] = [{ name: "template", value: request.template }];
  if (content.orderId) tags.push({ name: "order_id", value: content.orderId });

  return {
    template: request.template,
    from: `${brandName.replace(/[<>"\\,;:@]/g, "").trim()} <${config.fromAddress}>`,
    ...(config.replyTo ? { replyTo: config.replyTo } : {}),
    subject,
    html: renderLayoutHtml(layout),
    text: renderLayoutText(layout),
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
  reply_to?: string;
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
  const recipient = parse(mailbox, to, "recipient address");
  const payload: ResendEmailPayload = {
    from: email.from,
    to: [recipient],
    subject: email.subject,
    html: email.html,
    text: email.text,
    ...(email.replyTo ? { reply_to: email.replyTo } : {}),
    tags: email.tags,
  };
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (email.idempotencyKey) headers["Idempotency-Key"] = email.idempotencyKey;
  return { payload, headers };
}
