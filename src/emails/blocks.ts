/**
 * Content blocks. Every template is a list of blocks, and the HTML and the
 * plain-text bodies are both rendered from that one list, so they cannot drift.
 * Blocks carry plain text only: nothing here accepts raw HTML.
 */
export type EmailBlock =
  | { type: "heading"; text: string }
  | { type: "paragraph"; text: string }
  | { type: "note"; text: string }
  | { type: "details"; rows: ReadonlyArray<readonly [label: string, value: string]> }
  | { type: "steps"; items: readonly string[] }
  | { type: "button"; label: string; href: string }
  | { type: "link"; label: string; href: string };

export const heading = (text: string): EmailBlock => ({ type: "heading", text });
export const paragraph = (text: string): EmailBlock => ({ type: "paragraph", text });
export const note = (text: string): EmailBlock => ({ type: "note", text });
export const details = (rows: ReadonlyArray<readonly [string, string]>): EmailBlock => ({ type: "details", rows });
export const steps = (items: readonly string[]): EmailBlock => ({ type: "steps", items });
export const button = (label: string, href: string): EmailBlock => ({ type: "button", label, href });
export const link = (label: string, href: string): EmailBlock => ({ type: "link", label, href });
