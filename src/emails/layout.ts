import type { EmailBlock } from "./blocks.js";
import { escapeHtml } from "./escape.js";

export interface LayoutInput {
  /** Document <title>; normally the subject. */
  title: string;
  /** Inbox preview line shown after the subject. */
  preheader: string;
  brandName: string;
  blocks: readonly EmailBlock[];
  /** Plain-text footer lines (why the recipient got this mail, company line). */
  footerLines: readonly string[];
}

const FONT = "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";
const INK = "#16161a";
const MUTED = "#5f6068";
const RULE = "#e4e4e8";
const PAGE = "#f4f4f6";
const ACCENT = "#16161a";

function blockToHtml(block: EmailBlock): string {
  switch (block.type) {
    case "heading":
      return `<h1 style="margin:0 0 16px;font-family:${FONT};font-size:24px;line-height:32px;font-weight:700;color:${INK};">${escapeHtml(block.text)}</h1>`;
    case "paragraph":
      return `<p style="margin:0 0 16px;font-family:${FONT};font-size:16px;line-height:24px;color:${INK};">${escapeHtml(block.text)}</p>`;
    case "note":
      return `<p style="margin:0 0 16px;font-family:${FONT};font-size:14px;line-height:21px;color:${MUTED};">${escapeHtml(block.text)}</p>`;
    case "details": {
      const rows = block.rows
        .map(
          ([label, value]) =>
            `<tr><th align="left" valign="top" scope="row" style="padding:8px 16px 8px 0;border-bottom:1px solid ${RULE};font-family:${FONT};font-size:14px;line-height:21px;font-weight:400;color:${MUTED};">${escapeHtml(label)}</th>` +
            `<td align="right" valign="top" style="padding:8px 0;border-bottom:1px solid ${RULE};font-family:${FONT};font-size:14px;line-height:21px;font-weight:600;color:${INK};">${escapeHtml(value)}</td></tr>`,
        )
        .join("");
      return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 24px;border-top:1px solid ${RULE};">${rows}</table>`;
    }
    case "steps": {
      const items = block.items
        .map(
          (item) =>
            `<li style="margin:0 0 8px;font-family:${FONT};font-size:16px;line-height:24px;color:${INK};">${escapeHtml(item)}</li>`,
        )
        .join("");
      return `<ol style="margin:0 0 16px;padding:0 0 0 24px;">${items}</ol>`;
    }
    case "button":
      return (
        `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:8px 0 24px;"><tr>` +
        `<td align="center" bgcolor="${ACCENT}" style="border-radius:6px;">` +
        `<a href="${escapeHtml(block.href)}" target="_blank" rel="noopener noreferrer" style="display:inline-block;padding:12px 24px;font-family:${FONT};font-size:16px;line-height:24px;font-weight:600;color:#ffffff;text-decoration:none;">${escapeHtml(block.label)}</a>` +
        `</td></tr></table>`
      );
    case "link":
      return `<p style="margin:0 0 16px;font-family:${FONT};font-size:14px;line-height:21px;color:${MUTED};"><a href="${escapeHtml(block.href)}" target="_blank" rel="noopener noreferrer" style="color:${INK};text-decoration:underline;">${escapeHtml(block.label)}</a></p>`;
  }
}

function blockToText(block: EmailBlock): string {
  switch (block.type) {
    case "heading":
      return block.text.toUpperCase();
    case "paragraph":
    case "note":
      return block.text;
    case "details":
      return block.rows.map(([label, value]) => `${label}: ${value}`).join("\n");
    case "steps":
      return block.items.map((item, i) => `${i + 1}. ${item}`).join("\n");
    case "button":
    case "link":
      return `${block.label}: ${block.href}`;
  }
}

/**
 * Table-based, inline-styled HTML that renders in Gmail, Apple Mail and Outlook.
 * Text only: no images, no SVG, no remote assets, no tracking pixels, no scripts.
 */
export function renderLayoutHtml(input: LayoutInput): string {
  const body = input.blocks.map(blockToHtml).join("\n");
  const footer = input.footerLines
    .map(
      (line) =>
        `<p style="margin:0 0 8px;font-family:${FONT};font-size:12px;line-height:18px;color:${MUTED};">${escapeHtml(line)}</p>`,
    )
    .join("\n");
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light">
<meta name="supported-color-schemes" content="light">
<title>${escapeHtml(input.title)}</title>
</head>
<body style="margin:0;padding:0;background-color:${PAGE};">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent;">${escapeHtml(input.preheader)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:${PAGE};">
<tr><td align="center" style="padding:24px 12px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:560px;">
<tr><td style="padding:0 8px 16px;font-family:${FONT};font-size:18px;line-height:24px;font-weight:700;letter-spacing:0.5px;color:${INK};">${escapeHtml(input.brandName)}</td></tr>
<tr><td style="padding:32px 24px 16px;background-color:#ffffff;border:1px solid ${RULE};border-radius:8px;">
${body}
</td></tr>
<tr><td style="padding:16px 8px 0;">
${footer}
</td></tr>
</table>
</td></tr>
</table>
</body>
</html>
`;
}

export function renderLayoutText(input: LayoutInput): string {
  const body = input.blocks.map(blockToText).join("\n\n");
  return `${input.brandName}\n\n${body}\n\n--\n${input.footerLines.join("\n")}\n`;
}
