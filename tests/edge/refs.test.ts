import { describe, expect, it } from "vitest";
import { createEdgeRefDeriver } from "../../src/edge/refs.js";

const refs = createEdgeRefDeriver("t".repeat(32));

describe("edge refs", () => {
  it.each(["copyRef", "orderRef", "deletedCopyMark"] as const)("%s refuses an id that names nothing", (method) => {
    for (const id of ["", " ", "\t\n", " copy-1", "copy-1 ", "copy 1", "k\u00f6pie", "del\x7f", "x".repeat(257), undefined, null, 7]) {
      expect(() => refs[method](id as string)).toThrow(/^A copy or order id is blank or malformed$/);
    }
    // `!` and `~` are the first and the last character that an id may have.
    for (const id of ["!", "~"]) expect(refs[method](id)).toMatch(/^[0-9a-f]{8}\.[A-Za-z0-9_-]{16}$/);
    expect(refs[method]("x".repeat(256))).toMatch(/^[0-9a-f]{8}\.[A-Za-z0-9_-]{16}$/);
  });
});
