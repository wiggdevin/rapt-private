import type { EmailBlock } from "../blocks.js";

/** What a template returns. The renderer turns this into HTML, text and send metadata. */
export interface TemplateContent {
  subject: string;
  preheader: string;
  blocks: EmailBlock[];
  /** One line explaining why the recipient got this email. */
  reason: string;
  /**
   * Stable per logical email, so a retried job can never send the same email twice.
   * Contains ids only, never an address or a name. Null when the input carries
   * no id to build one from.
   */
  idempotencyKey: string | null;
  /** Order id for the provider tag, when the email belongs to one order. */
  orderId?: string;
}

export interface TemplateContext {
  brandName: string;
}

export const greeting = (name: string | undefined): string => (name ? `Hi ${name},` : "Hi,");
