/** `text` is what stands directly in the element, with nothing trimmed: a key may begin or end with a space. */
export interface XmlElement {
  name: string;
  text: string;
  children: XmlElement[];
}

const DECLARATION = /^\s*(?:<\?xml[^<>]*\?>)?\s*/;
const TOKEN =
  /<\/([A-Za-z][\w.-]*)\s*>|<([A-Za-z][\w.-]*)((?:\s+[A-Za-z][\w:.-]*="[^"<]*")*)\s*(\/?)>|([^<]+)/y;
/** Everything that XML 1.0 does not allow, not even as a reference. Half of a surrogate pair is one of them. */
const NOT_ALLOWED = /[^\t\n\r\u0020-\ud7ff\ue000-\ufffd\u{10000}-\u{10ffff}]/u;
const IDENTIFIERS = new Set([
  "Key", "Prefix", "StartAfter", "VersionId", "UploadId", "DeleteMarkerVersionId", "ContinuationToken", "NextContinuationToken",
  "KeyMarker", "NextKeyMarker", "VersionIdMarker", "NextVersionIdMarker", "UploadIdMarker", "NextUploadIdMarker",
]);
const NAMED: Readonly<Record<string, string>> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

/**
 * Reads the replies of the S3 API: elements, text and entities. Everything else is an error, and so is a reply that
 * breaks off, because a listing that was read in part must never look like a complete one.
 */
export function parseXml(source: string): XmlElement {
  const top: XmlElement = { name: "", text: "", children: [] };
  const open = [top];
  TOKEN.lastIndex = DECLARATION.exec(source)?.[0].length ?? 0;
  while (TOKEN.lastIndex < source.length) {
    const [token, closed, opened, attributes, isEmpty, text] = TOKEN.exec(source) ?? [];
    const current = open.at(-1);
    if (!token || !current) throw new Error("Malformed XML");
    if (text !== undefined) {
      if (current === top && text.trim() !== "") throw new Error("Malformed XML");
      // A raw CR would be folded to LF by XML. A numeric reference preserves the exact key or id.
      if (text.includes("\r") && IDENTIFIERS.has(current.name)) throw new Error("Ambiguous XML value");
      current.text += decode(text);
    } else if (opened !== undefined) {
      if (attributes) decode(attributes);
      const element: XmlElement = { name: opened, text: "", children: [] };
      current.children.push(element);
      if (!isEmpty) open.push(element);
    } else {
      if (current === top || current.name !== closed) throw new Error("Malformed XML");
      open.pop();
    }
  }
  const [root, ...others] = top.children;
  if (!root || others.length > 0 || open.length > 1) throw new Error("Malformed XML");
  return root;
}

export function childrenOf(element: XmlElement, name: string): XmlElement[] {
  return element.children.filter((child) => child.name === name);
}

/** The text of the one child with this name. None, two of them, or an empty one is an error. */
export function textOf(element: XmlElement, name: string): string {
  const [child, ...others] = childrenOf(element, name);
  if (!child || others.length > 0 || child.children.length > 0 || child.text === "") {
    throw new Error(`Expected one ${name} with a text`);
  }
  return child.text;
}

/** Control characters too: a parser would change a bare carriage return into a line feed, and so name another key. */
export function escapeXml(text: string): string {
  return allowed(text).replace(/[&<>"'\u0000-\u001f\u007f-\u009f]/g, (c) => `&#${c.charCodeAt(0)};`);
}

function decode(text: string): string {
  return allowed(text).replace(/&(?:#(\d{1,7})|#x([0-9A-Fa-f]{1,6})|([a-z]{1,4}));|&/g, (_, decimal, hex, name) => {
    // Each one alone: two references to half a pair would otherwise become one valid character.
    if (decimal || hex) return allowed(String.fromCodePoint(decimal ? Number(decimal) : parseInt(hex, 16)));
    const character = NAMED[name];
    if (character === undefined) throw new Error("Malformed XML");
    return character;
  });
}

function allowed(text: string): string {
  if (NOT_ALLOWED.test(text)) throw new Error("Malformed XML");
  return text;
}
