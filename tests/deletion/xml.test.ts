import { describe, expect, it } from "vitest";
import { escapeXml, parseXml, textOf } from "../../src/deletion/xml.js";

describe("parseXml", () => {
  it("reads elements, attributes, text and entities, and trims nothing", () => {
    const source = '<?xml version="1.0"?>\n<a xmlns="x"><b> &lt;&#65;&#x1f600;&amp;lt; </b><c/><b>2</b></a>\n';
    expect(parseXml(source)).toEqual({
      name: "a",
      text: "",
      children: [
        { name: "b", text: " <A\u{1f600}&lt; ", children: [] },
        { name: "c", text: "", children: [] },
        { name: "b", text: "2", children: [] },
      ],
    });
  });

  it.each([
    ["nothing", ""],
    ["an element that is not closed", "<a><b></b>"],
    ["an element closed by another name", "<a><b></c></a>"],
    ["a closing tag too many", "<a></a></a>"],
    ["two roots", "<a/><b/>"],
    ["text before the root", "x<a/>"],
    ["text after the root", "<a/>x"],
    ["a tag that breaks off", "<a/><b"],
    ["a comment", "<a><!-- x --></a>"],
    ["a CDATA section", "<a><![CDATA[x]]></a>"],
    ["a document type", '<!DOCTYPE a [<!ENTITY b "c">]><a>&b;</a>'],
    ["an entity it does not know", "<a>&nbsp;</a>"],
    ["a bare ampersand", "<a>b & c</a>"],
    ["a character that does not exist", "<a>&#x110000;</a>"],
    ["an invalid reference in an attribute", '<a xmlns="&#xD800;"/>'],
    ["half of a surrogate pair", "<a>&#xD83D;</a>"],
    ["both halves of a pair, one by one", "<a>&#55357;&#56832;</a>"],
    ["a control character", "<a>&#1;</a>"],
    ["a null character", "<a>&#x0;</a>"],
    ["U+FFFE", "<a>&#xFFFE;</a>"],
    ["U+FFFF", "<a>&#65535;</a>"],
    ["a control character that is not escaped", "<a>\u0001</a>"],
  ])("refuses %s", (_, source) => {
    expect(() => parseXml(source)).toThrow();
  });
});

it("reads every character that XML allows as a reference", () => {
  const source = "<a>&#9;&#10;&#13;&#x20;&#xD7FF;&#xE000;&#xFFFD;&#x10000;&#x10FFFF;</a>";
  expect(parseXml(source).text).toBe("\t\n\r \ud7ff\ue000\ufffd\u{10000}\u{10ffff}");
});

describe("textOf", () => {
  it("wants exactly one child with a text", () => {
    expect(textOf(parseXml("<a><b>1</b><c>2</c></a>"), "b")).toBe("1");
    for (const source of ["<a/>", "<a><b/></a>", "<a><b>1</b><b>1</b></a>", "<a><b>1<c/></b></a>"]) {
      expect(() => textOf(parseXml(source), "b")).toThrow();
    }
  });
});

describe("escapeXml", () => {
  it("refuses unpaired surrogates before encoding a key", () => {
    expect(() => escapeXml("\ud800")).toThrow();
  });

  it("writes text that is read back unchanged", () => {
    const text = " a&b<c>\"'\r\n\t\u0085é\u{1f600} ";
    expect(escapeXml(text)).not.toMatch(/[<>"'\r\n\t\u0085]/);
    expect(parseXml(`<a>${escapeXml(text)}</a>`).text).toBe(text);
  });
});
