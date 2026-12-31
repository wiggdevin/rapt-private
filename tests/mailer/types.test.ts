import { describe, expect, it } from "vitest";
import { isRecipientAddress } from "../../src/emails/recipient.js";
import { mailDigest, normalizeMailAddress, validateMail, type MailMessage } from "../../src/mailer/types.js";

const accepted = ["pat@example.com", "a.b+c@mail.example.co", "o'neil@example.com", "x@xn--bcher-kva.example", "1@2.io"];
const refused = [
  "",
  "Pat@example.com",
  "pat@Example.com",
  " pat@example.com",
  "pat@example.com ",
  "pat@example.com\n",
  "Pat <pat@example.com>",
  "pat@example.com,sam@example.com",
  "pat@localhost",
  "pat@example.com.",
  "pat@-example.com",
  "pat@example.123",
  "pat..x@example.com",
  ".pat@example.com",
  '"pat"@example.com',
  "\u212Aim@example.com",
  "p\u00e4t@example.com",
  "pat@b\u00fccher.example",
  "pat\u200b@example.com",
  `${"a".repeat(65)}@example.com`,
  `a@${"b".repeat(64)}.com`,
  `a@${"b.".repeat(130)}com`,
];

const message: MailMessage = {
  to: "pat@example.com",
  subject: "Your card",
  html: "<p>Hi</p>",
  text: "Hi",
  template: "order_confirmation",
  idempotencyKey: "order_confirmation/1",
};

describe("recipient address", () => {
  it.each(accepted)("takes %j as it is", (address) => {
    expect(isRecipientAddress(address)).toBe(true);
    expect(normalizeMailAddress(address)).toBe(address);
    expect(validateMail({ ...message, to: address }).to).toBe(address);
  });

  it.each(refused)("refuses %j, as the templates do", (address) => {
    expect(isRecipientAddress(address)).toBe(false);
    expect(normalizeMailAddress(address)).toBeNull();
    expect(() => validateMail({ ...message, to: address })).toThrow("Email message refused: invalid to");
  });
});

describe("message check", () => {
  it.each<[string, Record<string, unknown>]>([
    ["to", { to: ["pat@example.com"] }],
    ["subject", { subject: " " }],
    ["subject", { subject: "a\r\nBcc: sam@example.com" }],
    ["subject", { subject: "x".repeat(501) }],
    ["body", { html: "" }],
    ["body", { text: " " }],
    ["template", { template: "order confirmation" }],
    ["idempotencyKey", { idempotencyKey: null }],
    ["idempotencyKey", { idempotencyKey: "" }],
    ["idempotencyKey", { idempotencyKey: "a b" }],
    ["idempotencyKey", { idempotencyKey: "k".repeat(257) }],
    ["tags", { tags: [{ name: "kind", value: "a b" }] }],
    ["tags", { tags: [{ name: "kind", value: "a" }, { name: "kind", value: "b" }] }],
  ])("refuses a bad %s and never quotes it", (field, change) => {
    expect(() => validateMail({ ...message, ...change } as MailMessage)).toThrow(
      expect.objectContaining({ field, message: `Email message refused: invalid ${field}` }),
    );
  });

  it("keeps only the known members and sets the template tag itself", () => {
    const extra = { ...message, from: "evil@example.com", tags: [{ name: "template", value: "x" }, { name: "kind", value: "a" }] };
    expect(validateMail(extra)).toEqual({
      ...message,
      tags: [{ name: "kind", value: "a" }, { name: "template", value: "order_confirmation" }],
    });
  });

  it("gives another digest when anything the reader sees changes, but not for another key", () => {
    const digest = (change: Partial<MailMessage>) => mailDigest(validateMail({ ...message, ...change }));
    const original = digest({});
    expect(digest({ idempotencyKey: "other" })).toBe(original);
    for (const change of [{ to: "sam@example.com" }, { subject: "x" }, { html: "x" }, { text: "x" }, { template: "x" }]) {
      expect(digest(change)).not.toBe(original);
    }
  });
});
