import { describe, expect, it } from "vitest";
import { normalizeRecipientAddress } from "../../src/emails/normalize-recipient.js";
import { buildBuyerRequest, parseBuyer } from "../../src/stripe/buyer.js";
import { StripeApiError } from "../../src/stripe/index.js";

const ID = "cs_test_1";
const address = { line1: "1 Example Street", line2: null, city: "Los Angeles", state: "CA", postal_code: "90001", country: "US" };
const reply = (customer: unknown, shipping: unknown) =>
  ({ id: ID, customer_details: customer, collected_information: { shipping_details: shipping } });

describe("the stored form of an address", () => {
  it.each([
    [" Buyer@Example.COM ", "buyer@example.com"],
    ["d'arcy+cards@mail.example.co.uk", "d'arcy+cards@mail.example.co.uk"],
    ["buyer@example.рф", "buyer@example.xn--p1ai"],
    ["buyer@bücher.example", "buyer@xn--bcher-kva.example"],
  ])("takes %s", (typed, stored) => expect(normalizeRecipientAddress(typed)).toBe(stored));

  it.each([
    "", "buyer.example.com", "jörg@example.org", "\u212Aim@example.org", "a b@example.org", '"a b"@example.org', "a..b@example.org",
    "buyer@localhost", "buyer@example.org.", "buyer@192.0.2.1", "buyer@exa_mple.org", "buyer@bü_cher.example",
    "Buyer <buyer@example.org>", "a@example.org,b@example.org", "a\0@example.org", "x@erased.invalid", "a".repeat(2000) + "@example.org",
  ])("refuses %j", (typed) => expect(normalizeRecipientAddress(typed)).toBeNull());
});

describe("the buyer of a checkout page", () => {
  it("asks for that page only", () => {
    expect(buildBuyerRequest(ID)).toMatchObject({ method: "GET", url: `https://api.stripe.com/v1/checkout/sessions/${ID}`, body: null });
  });

  it("reads the email and the address", () => {
    expect(parseBuyer(reply({ email: "Buyer@Example.test", name: " Jo " }, { name: "Sam", address }), ID)).toEqual({
      email: "buyer@example.test", name: "Jo",
      shipTo: { name: "Sam", line1: "1 Example Street", line2: null, city: "Los Angeles", state: "CA", postalCode: "90001", country: "US" },
    });
  });

  it.each([
    null, {}, { name: "Sam", address: null }, { name: " ", address }, { name: "Sam", address: { ...address, line1: " " } },
    { name: "Sam", address: { ...address, line2: "Flat\0 2" } }, { name: "Sam\nSmith", address },
    { name: "Sam", address: { ...address, country: "usa" } }, { name: "Sam", address: { ...address, city: 7 } },
  ])("takes no part of an address it cannot use: %j", (shipping) => {
    expect(parseBuyer(reply({ email: "buyer@example.test", name: null }, shipping), ID))
      .toEqual({ email: "buyer@example.test", name: null, shipTo: null });
  });

  it("keeps the address when the email is missing", () => {
    for (const customer of [null, { email: null }, { email: "no" }]) {
      expect(parseBuyer(reply(customer, { name: "Sam", address }), ID)).toMatchObject({ email: null, shipTo: { name: "Sam" } });
    }
  });

  it("tries again when Stripe answers with something else", () => {
    for (const body of [null, "text", {}, { ...reply(null, null), id: "cs_test_2" }]) {
      expect(() => parseBuyer(body, ID)).toThrow(StripeApiError);
    }
  });
});
