/**
 * The mail code takes exactly the recipients that checkout takes. The rule and
 * its examples are in `docs/stripe/recipient-addresses.md`.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  EmailValidationError,
  isRecipientAddress,
  renderEmail,
  toResendRequest,
} from "../../src/emails/index.js";
import { TEST_CONFIG, orderConfirmationFixture } from "./fixtures.js";
import { forAll } from "./property/harness.js";

const email = renderEmail({ template: "order_confirmation", data: orderConfirmationFixture }, TEST_CONFIG);
const send = (to: string) => toResendRequest(email, to).payload.to;

describe("recipient addresses", () => {
  it.each([
    "buyer@example.com",
    "d'arcy+cards@mail.example.co.uk",
    "a/b@example.org",
    "a&b@example.org",
    "a=b@example.org",
    "buyer@example.xn--p1ai",
    "buyer@xn--bcher-kva.example",
    "!#$%&'*+/=?^_`{|}~-@example.org",
  ])("sends to %j as it is", (to) => {
    expect(send(to)).toEqual([to]);
  });

  it.each([
    // What the buyer typed. Checkout converts these before it saves them; the mail code converts nothing.
    " Buyer@Example.COM ",
    "Buyer@example.com",
    "buyer@example.\u0440\u0444",
    "buyer@b\u00fccher.example",
    "\u212aim@example.com",
    // Refused outright.
    "j\u00f6rg@example.org",
    ".buyer@example.org",
    "buyer.@example.org",
    "a..b@example.org",
    '"a b"@example.org',
    "a b@example.org",
    "buyer.example.com",
    "buyer@localhost",
    "buyer@example.org.",
    "buyer@example.c",
    "buyer@192.0.2.1",
    "buyer@[192.0.2.1]",
    "buyer@-example.org",
    "buyer@example-.org",
    "buyer@exa_mple.org",
    "Buyer <buyer@example.org>",
    "a@example.org,b@example.org",
    "a@b@example.org",
    "buyer@example.org\n",
    "",
  ])("refuses %j and does not repeat it", (to) => {
    let thrown: unknown;
    try {
      send(to);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(EmailValidationError);
    expect((thrown as EmailValidationError).message).toBe(
      "Invalid recipient address: (root) is not an accepted email address",
    );
  });

  it("holds each part to its length", () => {
    const address = (local: number, label: number) => `${"a".repeat(local)}@${"b".repeat(label)}.com`;
    expect(isRecipientAddress(address(64, 63))).toBe(true);
    expect(isRecipientAddress(address(65, 63))).toBe(false);
    expect(isRecipientAddress(address(64, 64))).toBe(false);
    const whole = (tail: number) => `${"a".repeat(64)}@${"b".repeat(63)}.${"c".repeat(63)}.${"d".repeat(tail)}.com`;
    expect(whole(57)).toHaveLength(254);
    expect(isRecipientAddress(whole(57))).toBe(true);
    expect(isRecipientAddress(whole(58))).toBe(false);
  });

  it("holds a punycode ending to its shape and length", () => {
    const takes = (ending: string): boolean => isRecipientAddress(`buyer@example.${ending}`);
    for (const ending of ["xn--a", "xn--a-b", "xn--p1ai", `xn--${"a".repeat(59)}`]) expect(takes(ending), ending).toBe(true);
    const refused = ["xn--", "xn--a-", "xn---", "xn-a", `xn--${"a".repeat(60)}`];
    for (const ending of refused) expect(takes(ending), ending).toBe(false);
    // An ending is not a domain on its own.
    expect(isRecipientAddress("buyer@xn--p1ai")).toBe(false);
  });

  it("leaves the configured sender and reply addresses to their own check", () => {
    const config = { ...TEST_CONFIG, replyTo: "Help.Desk@Example.com", fromAddress: "Orders@send.raptcards.com" };
    expect(() => renderEmail({ template: "order_confirmation", data: orderConfirmationFixture }, config)).not.toThrow();
  });
});

const read = (path: string): string => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");

/** The code block on the page that owns the rule. */
function documentedCode(): string {
  const code = /```ts\n([\s\S]*?)```/.exec(read("docs/stripe/recipient-addresses.md"))?.[1];
  expect(code).toBeDefined();
  return code as string;
}

/** The function as that page writes it. */
function documentedRule(): (value: string) => boolean {
  const script = documentedCode().replace("export const", "const").replace("(value: string): boolean", "(value)");
  return new Function(`${script}\nreturn isRecipientAddress;`)() as (value: string) => boolean;
}

describe("the mail code and the page checkout follows", () => {
  it("hold the same code, comments aside", () => {
    const bare = (code: string) => code.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\n\s*\n/g, "\n").trim();
    expect(bare(read("src/emails/recipient.ts"))).toBe(bare(documentedCode()));
  });

  const documented = documentedRule();
  // Mostly the pieces an address is made of, with enough of the others to break one.
  const GOOD = ["a", "0", "_", "+", "/", "&", "=", "!", "~", "'", "-", "com", "x".repeat(32)];
  const BAD = ["", ".", "..", "@", " ", "\n", '"', "(", ",", ":", "[", "\\", "<", "Z", "\u00e9", "\u212a"];
  const LABELS = ["a", "0", "example", "a-b", "xn--p1ai", "co", "com", "b".repeat(63)];
  const BAD_LABELS = ["b".repeat(64), "-a", "a-", "A", "a_b", ""];

  it("give the same answer for every generated address", () => {
    let accepted = 0;
    forAll(
      (s) => {
        const local = s.list(1, 3, () => s.pick([...GOOD, ...GOOD, ...GOOD, ...BAD])).join("");
        const domain = s.list(1, 4, () => s.pick([...LABELS, ...LABELS, ...BAD_LABELS])).join(s.pick([".", ".", ".", ".", "..", "\u3002"]));
        return `${local}${s.pick(["@", "@", "@", "@", "@", "", "@@"])}${domain}`;
      },
      (value) => {
        expect(isRecipientAddress(value)).toBe(documented(value));
        if (isRecipientAddress(value)) accepted++;
      },
      20_000,
    );
    // Both answers have to come up, or agreeing would show nothing.
    expect(accepted).toBeGreaterThan(500);
  });
});
