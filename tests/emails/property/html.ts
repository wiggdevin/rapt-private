/**
 * A strict reader for the HTML the renderer writes, so the HTML body can be
 * compared with the text body without trusting the code that made either.
 * Anything it does not understand is an error, which is what catches a value
 * that managed to add markup of its own.
 */

export interface Element {
  tag: string;
  attrs: Record<string, string>;
  children: Array<Element | string>;
}

const ALLOWED_TAGS = new Set(["html", "head", "meta", "title", "body", "div", "table", "tr", "td", "th", "h1", "p", "a", "ol", "li"]);

const ENTITIES: Record<string, string> = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'" };

/** Undoes the renderer's escaping. A bare `&`, `<`, `>` or an unknown entity means something was not escaped. */
function unescape(raw: string): string {
  if (/[<>]/.test(raw) || /&(?!(amp|lt|gt|quot|#39);)/.test(raw)) {
    throw new Error(`Unescaped character in HTML: ${JSON.stringify(raw)}`);
  }
  return raw.replace(/&(?:amp|lt|gt|quot|#39);/g, (entity) => ENTITIES[entity] as string);
}

const TOKEN = /<!DOCTYPE html>|<\/([a-z0-9]+)>|<([a-z0-9]+)((?:\s+[a-z-]+="[^"<>]*")*)\s*>|([^<]+)/y;
const ATTRIBUTE = /([a-z-]+)="([^"]*)"/g;

export function parseHtml(html: string): Element {
  const root: Element = { tag: "#root", attrs: {}, children: [] };
  const stack: Element[] = [root];
  TOKEN.lastIndex = 0;
  let at = 0;
  while (at < html.length) {
    TOKEN.lastIndex = at;
    const match = TOKEN.exec(html);
    if (!match) throw new Error(`Unreadable HTML at ${at}: ${JSON.stringify(html.slice(at, at + 60))}`);
    at = TOKEN.lastIndex;
    const [, closing, opening, attributes, text] = match;
    const parent = stack[stack.length - 1] as Element;
    if (closing !== undefined) {
      if (parent.tag !== closing) throw new Error(`</${closing}> closes <${parent.tag}>`);
      stack.pop();
    } else if (opening !== undefined) {
      if (!ALLOWED_TAGS.has(opening)) throw new Error(`Unexpected <${opening}>`);
      const attrs: Record<string, string> = {};
      for (const [, name, value] of (attributes ?? "").matchAll(ATTRIBUTE)) attrs[name as string] = unescape(value as string);
      if (Object.keys(attrs).some((name) => name.startsWith("on") || name === "src")) {
        throw new Error(`Unexpected attribute on <${opening}>`);
      }
      const element: Element = { tag: opening, attrs, children: [] };
      parent.children.push(element);
      if (opening !== "meta") stack.push(element);
    } else if (text !== undefined) {
      parent.children.push(unescape(text));
    }
  }
  if (stack.length !== 1) throw new Error(`Unclosed <${(stack[stack.length - 1] as Element).tag}>`);
  return root;
}

export function elements(node: Element, tag?: string): Element[] {
  return node.children.filter((child): child is Element => typeof child !== "string" && (!tag || child.tag === tag));
}

export function descendants(node: Element, tag: string): Element[] {
  return elements(node).flatMap((child) => (child.tag === tag ? [child] : descendants(child, tag)));
}

export function textOf(node: Element): string {
  return node.children.map((child) => (typeof child === "string" ? child : textOf(child))).join("");
}

export type Block =
  | { type: "heading" | "paragraph"; text: string }
  | { type: "link"; label: string; href: string }
  | { type: "details"; rows: Array<[string, string]> }
  | { type: "steps"; items: string[] };

export interface ReadEmail {
  title: string;
  preheader: string;
  brand: string;
  blocks: Block[];
  footer: string[];
  hrefs: string[];
}

const only = <T>(items: T[], what: string): T => {
  if (items.length !== 1) throw new Error(`Expected one ${what}, found ${items.length}`);
  return items[0] as T;
};

/** Text that sits between elements would be shown to the reader but never compared, so it must be blank. */
function assertNoLooseText(node: Element): void {
  if (["title", "div", "h1", "p", "a", "li", "th", "td"].includes(node.tag) && elements(node).length === 0) return;
  for (const child of node.children) {
    if (typeof child === "string") {
      if (child.trim() !== "") throw new Error(`Loose text in <${node.tag}>: ${JSON.stringify(child)}`);
    } else assertNoLooseText(child);
  }
}

function readLink(anchor: Element): Block {
  return { type: "link", label: textOf(anchor), href: anchor.attrs.href as string };
}

function readBlock(node: Element): Block {
  switch (node.tag) {
    case "h1":
      return { type: "heading", text: textOf(node) };
    case "p":
      return elements(node).length === 0
        ? { type: "paragraph", text: textOf(node) }
        : readLink(only(elements(node, "a"), "link in a paragraph"));
    case "ol":
      return { type: "steps", items: elements(node, "li").map(textOf) };
    case "table": {
      const anchors = descendants(node, "a");
      if (anchors.length > 0) return readLink(only(anchors, "button link"));
      return {
        type: "details",
        rows: elements(node, "tr").map((row) => [
          textOf(only(elements(row, "th"), "label")),
          textOf(only(elements(row, "td"), "value")),
        ]),
      };
    }
    default:
      throw new Error(`Unexpected block <${node.tag}>`);
  }
}

export function readEmail(html: string): ReadEmail {
  const root = parseHtml(html);
  assertNoLooseText(root);
  const document = only(elements(root, "html"), "<html>");
  const head = only(elements(document, "head"), "<head>");
  const body = only(elements(document, "body"), "<body>");
  const outer = only(elements(body, "table"), "outer table");
  const inner = only(elements(only(elements(only(elements(outer, "tr"), "row"), "td"), "cell"), "table"), "inner table");
  const [brandRow, cardRow, footerRow, ...extra] = elements(inner, "tr");
  if (!brandRow || !cardRow || !footerRow || extra.length > 0) throw new Error("Expected three rows");
  const cell = (row: Element) => only(elements(row, "td"), "cell");
  return {
    title: textOf(only(elements(head, "title"), "<title>")),
    preheader: textOf(only(elements(body, "div"), "preheader")),
    brand: textOf(cell(brandRow)),
    blocks: elements(cell(cardRow)).map(readBlock),
    footer: elements(cell(footerRow), "p").map(textOf),
    hrefs: descendants(root, "a").map((anchor) => anchor.attrs.href as string),
  };
}

/** The text body that says exactly what this HTML says. */
export function asText(email: ReadEmail): string {
  const blocks = email.blocks.map((block) => {
    switch (block.type) {
      case "heading":
        return block.text.toUpperCase();
      case "paragraph":
        return block.text;
      case "link":
        return `${block.label}: ${block.href}`;
      case "details":
        return block.rows.map(([label, value]) => `${label}: ${value}`).join("\n");
      case "steps":
        return block.items.map((item, i) => `${i + 1}. ${item}`).join("\n");
    }
  });
  return `${email.brand}\n\n${blocks.join("\n\n")}\n\n--\n${email.footer.join("\n")}\n`;
}
