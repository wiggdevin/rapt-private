import { describe, expect, it } from "vitest";
import {
  assertFencedOrderId,
  finalPrefixFor,
  isExactEtag,
  isFinalFilename,
  isFinalKeyOf,
  isStagingKeyOf,
  MEDIA_ROOTS,
  mediaPrefixesFor,
  stagingKeyFor,
  stagingPrefixFor,
  temporaryPrefixFor,
} from "../../src/deletion/keys.js";

const BAD_ORDER_IDS = ["", "a/b", "../a", ".", "a b", "a%b", "a%2Fb", "a\n", "é", "a".repeat(65)];

describe("order ids", () => {
  it.each(["a", "ord_1-B", "a".repeat(64)])("accepts %j", (orderId) => {
    expect(() => assertFencedOrderId(orderId)).not.toThrow();
  });

  it.each([...BAD_ORDER_IDS, null, undefined, 1, ["a"]])("refuses %j everywhere a prefix or key is built", (value) => {
    const orderId = value as string;
    const builders = [
      () => assertFencedOrderId(orderId),
      () => finalPrefixFor(orderId),
      () => stagingPrefixFor(orderId),
      () => temporaryPrefixFor(orderId),
      () => mediaPrefixesFor(orderId),
      () => stagingKeyFor(orderId, 1, 1),
    ];
    for (const build of builders) expect(build).toThrow("Invalid order id");
  });
});

describe("prefixes", () => {
  it("cover every media root, and nothing of an order whose id only starts the same", () => {
    expect(mediaPrefixesFor("ord_1")).toEqual(["orders/ord_1/", "staging/ord_1/", "tmp/ord_1/"]);
    expect(mediaPrefixesFor("ord_1")).toEqual([
      finalPrefixFor("ord_1"),
      stagingPrefixFor("ord_1"),
      temporaryPrefixFor("ord_1"),
    ]);
    expect(mediaPrefixesFor("ord_1")).toHaveLength(MEDIA_ROOTS.length);
    for (const prefix of mediaPrefixesFor("ord_1")) {
      expect(mediaPrefixesFor("ord_12").some((other) => other.startsWith(prefix))).toBe(false);
    }
  });
});

it("the media roots cannot be changed", () => {
  expect(() => Object.assign(MEDIA_ROOTS, { 0: "orders/o" })).toThrow(TypeError);
  expect(mediaPrefixesFor("1")).toEqual(["orders/1/", "staging/1/", "tmp/1/"]);
});

describe("staging keys", () => {
  it.each([1, 9, 10, 12_345, 2_147_483_648, Number.MAX_SAFE_INTEGER])("work with %i", (value) => {
    expect(isStagingKeyOf(stagingKeyFor("ord_1", 1, value), "ord_1", 1)).toBe(true);
    expect(isStagingKeyOf(stagingKeyFor("ord_1", value, 1), "ord_1", value)).toBe(true);
  });

  it("name the order, its generation and the attempt", () => {
    expect(stagingKeyFor("ord_1", 2, 3)).toBe("staging/ord_1/2/3");
    expect(isStagingKeyOf("staging/ord_1/2/3", "ord_1", 2)).toBe(true);
  });

  it.each([0, -1, 1.5, NaN, Infinity, 2 ** 53])("refuse %s as a generation or an attempt", (value) => {
    expect(() => stagingKeyFor("ord_1", value, 1)).toThrow("Invalid order generation");
    expect(() => stagingKeyFor("ord_1", 1, value)).toThrow("Invalid upload attempt");
    expect(isStagingKeyOf(`staging/ord_1/${value}/1`, "ord_1", value)).toBe(false);
  });

  it.each([
    "staging/ord_2/2/3",
    "staging/ord_1/1/3",
    "staging/ord_1/22/3",
    "staging/ord_1/2/",
    "staging/ord_1/2/0",
    "staging/ord_1/2/03",
    "staging/ord_1/2/3/4",
    "staging/ord_1/2/9007199254740992",
    `staging/ord_1/2/${"9".repeat(10_000)}`,
    "staging/ord_1/2/../../ord_2/1/1",
    "orders/ord_1/2/3",
    "x/staging/ord_1/2/3",
  ])("do not include %s for generation 2 of ord_1", (key) => {
    expect(isStagingKeyOf(key, "ord_1", 2)).toBe(false);
  });
});

describe("final filenames", () => {
  it.each(["composite.png", "a", "A-1_b.c", "a".repeat(128)])("accept %j", (name) => {
    expect(isFinalFilename(name)).toBe(true);
  });
  it.each(["", ".", "..", ".hidden", "-a", "a/b", "a b", "a\n", "a".repeat(129), null, undefined, 1, ["a"]])("refuse %j", (name) => {
    expect(isFinalFilename(name as string)).toBe(false);
  });
});

describe("final keys", () => {
  it("belong to one order", () => {
    expect(isFinalKeyOf("orders/ord_1/a.png", "ord_1")).toBe(true);
    expect(isFinalKeyOf("orders/ord_1/a.png", "ord_2")).toBe(false);
    expect(isFinalKeyOf("orders/ord_1/a/b.png", "ord_1")).toBe(false);
    expect(isFinalKeyOf(["orders/ord_1/a.png"], "ord_1")).toBe(false);
    expect(() => isFinalKeyOf("orders/a/b/c.png", "a/b")).toThrow("Invalid order id");
  });
});

describe("etags", () => {
  it.each(['"abc"', "abc", '"d41d8-2"', "!#$%&'()+-./0:;<=>?@AZ[\\]^_`az{|}~"])("accept the one exact value %j", (etag) => {
    expect(isExactEtag(etag)).toBe(true);
  });
  it.each(["", "*", '"*"', '"a", "b"', "a,b", '"a', 'a"', '""', "a b", 'W/"a"', '"a\0b"', "a\u0000b", "a\u001fb", "a\u007fb", "a\u0085b", "é", "\u{1f600}", "a\r\nb", null, undefined, 1])(
    "refuse %j",
    (etag) => {
      expect(isExactEtag(etag)).toBe(false);
    },
  );
});
