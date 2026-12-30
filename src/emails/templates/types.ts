import type { EmailBlock } from "../blocks.js";

/** What a template returns. The renderer turns this into HTML, text and send metadata. */
export interface TemplateContent {
  subject: string;
  /**
   * Used instead of `subject` when that one is too long for a subject line.
   * Must contain no caller-supplied text, so its length is fixed.
   */
  fallbackSubject: string;
  preheader: string;
  blocks: EmailBlock[];
  /** One line explaining why the recipient got this email. */
  reason: string;
  /** One line saying what kind of message this is, worded for this recipient. */
  kind: string;
  /**
   * Stable per logical email, so a retried job can never send the same email twice.
   * Contains ids only, never an address or a name.
   */
  idempotencyKey: string;
  /** Order id for the provider tag, when the email belongs to one order. */
  orderId?: string;
}

export interface TemplateContext {
  brandName: string;
  /** Scan help page from the send config, already validated. */
  helpUrl: string;
}

export const ORDER_MESSAGE_KIND = "This is a service message about your order, not marketing.";

export const greeting = (name: string | undefined): string => (name ? `Hi ${name},` : "Hi,");
