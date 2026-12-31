/**
 * The rules of the second batch, one by one: what each email must say, what it
 * must never say, and what its input cannot carry.
 */
import { describe, expect, it } from "vitest";
import {
  EmailValidationError,
  cardDeliveredSchema,
  deletionRequestReceivedSchema,
  isScanLink,
  namesStoreHost,
  orderCancelledSchema,
  playbackTurnedOffSchema,
  printDelayedSchema,
  refundIssuedSchema,
  renderEmail,
} from "../../src/emails/index.js";
import type { EmailRequest, EmailSendConfig, RenderedEmail } from "../../src/emails/index.js";
import {
  TEST_CONFIG,
  cardDeliveredFixture,
  deletionRequestFixture,
  giftReceivedFixture,
  orderCancelledFixture,
  playbackTurnedOffFixture,
  printDelayedFixture,
  refundIssuedFixture,
} from "./fixtures.js";

const render = (request: EmailRequest, config: EmailSendConfig = TEST_CONFIG): RenderedEmail =>
  renderEmail(request, config);

const refund = (patch: object = {}) =>
  render({ template: "refund_issued", data: { ...refundIssuedFixture, ...patch } as never });
const cancelled = (patch: object = {}) =>
  render({ template: "order_cancelled", data: { ...orderCancelledFixture, ...patch } as never });
const delayed = (patch: object = {}) =>
  render({ template: "print_delayed", data: { ...printDelayedFixture, ...patch } as never });
const delivered = (patch: object = {}, config?: EmailSendConfig) =>
  render({ template: "card_delivered", data: { ...cardDeliveredFixture, ...patch } as never }, config);
const deletionRequest = (patch: object = {}) =>
  render({ template: "deletion_request_received", data: { ...deletionRequestFixture, ...patch } as never });
const turnedOff = (patch: object = {}, config?: EmailSendConfig) =>
  render({ template: "playback_turned_off", data: { ...playbackTurnedOffFixture, ...patch } as never }, config);

const hrefs = (html: string): string[] => [...html.matchAll(/href="([^"]*)"/g)].map((m) => m[1] ?? "");

/** Everything a reader can see, plus the link targets. */
const everything = (email: RenderedEmail): string => `${email.subject}\n${email.html}\n${email.text}`;

function refusedPaths(attempt: () => unknown): string[] {
  try {
    attempt();
  } catch (error) {
    expect(error).toBeInstanceOf(EmailValidationError);
    return (error as EmailValidationError).issues.map((issue) => issue.path);
  }
  throw new Error("expected an EmailValidationError");
}

type Template = [name: string, make: (patch?: object) => RenderedEmail, data: object];

const EVERY: Template[] = [
  ["refund_issued", refund, refundIssuedFixture],
  ["order_cancelled", cancelled, orderCancelledFixture],
  ["print_delayed", delayed, printDelayedFixture],
  ["card_delivered", delivered, cardDeliveredFixture],
  ["deletion_request_received", deletionRequest, deletionRequestFixture],
  ["playback_turned_off", turnedOff, playbackTurnedOffFixture],
];

const MONTH = /January|February|March|April|May|June|July|August|September|October|November|December/;
/** A promise about time: "5 days", "5 to 10 business days", "soon", "within". */
const TIME_PROMISE = /\b\d+\s*(?:(?:to|-|–)\s*\d+\s*)?(?:business\s+|working\s+)?(?:hours?|days?|weeks?)\b|\bshortly\b|\bsoon\b|\bwithin\b|\btomorrow\b/i;

describe("every email of the second batch", () => {
  it.each(EVERY)("%s gives no time promise, scan link or drawn graphic", (_name, make) => {
    const email = make();
    // Only the visible text: the HTML carries style values with digits.
    expect(email.subject + email.text).not.toMatch(TIME_PROMISE);
    expect(everything(email)).not.toMatch(/raptcards\.com\/+(c|e|watch)(\/|\b)/i);
    expect(email.html).not.toMatch(/<(svg|img|script|style|iframe|canvas)\b/i);
    for (const href of hrefs(email.html)) expect(isScanLink(href)).toBe(false);
  });

  it.each(EVERY)("%s names no seller but the configured brand", (template, _make, data) => {
    const email = renderEmail({ template, data } as EmailRequest, { ...TEST_CONFIG, brandName: "Example Studio" });
    // The footer's site address and the help link are the only places the store's name may remain.
    const sender = email.from.split("<")[0] as string;
    const words = `${email.subject}\n${email.text}\n${sender}`.replace(/https:\/\/raptcards\.com\S*/g, "");
    expect(words).toContain("Example Studio");
    expect(words).not.toMatch(/rapt/i);
    expect(namesStoreHost(words)).toBe(false);
  });

  it.each(EVERY)("%s needs reply-to and the help address in the send config", (template, _make, data) => {
    for (const key of ["replyTo", "helpUrl", "fromAddress"] as const) {
      const config = { ...TEST_CONFIG, [key]: undefined } as unknown as EmailSendConfig;
      expect(refusedPaths(() => renderEmail({ template, data } as EmailRequest, config))).toEqual([key]);
    }
  });

  it.each(EVERY)("%s takes no link, code or free-form message", (_name, make) => {
    for (const key of ["url", "link", "scanUrl", "cardUrl", "trackingUrl", "helpUrl", "code", "message", "reason", "note"]) {
      expect(refusedPaths(() => make({ [key]: "https://raptcards.com/help" }))).toEqual([""]);
    }
  });

  it.each(EVERY)("%s refuses an order id that is not a plain identifier", (_name, make) => {
    for (const orderId of ["raptcards.com", "ord 1001"]) {
      expect(refusedPaths(() => make({ orderId }))).toEqual(["orderId"]);
    }
  });

  it.each(EVERY)("%s holds the customer name to the free-text rules", (_name, make) => {
    for (const customerName of ["a".repeat(121), "Sam\nBcc: someone"]) {
      expect(refusedPaths(() => make({ customerName }))).toEqual(["customerName"]);
    }
  });

  it.each(EVERY)("%s carries the order id in its key and tags", (template, make) => {
    const email = make({ orderId: "ord_test_2002" });
    expect(`${email.idempotencyKey}/`).toContain(`${template}/ord_test_2002/`);
    expect(email.tags).toEqual([
      { name: "template", value: template },
      { name: "order_id", value: "ord_test_2002" },
    ]);
  });

  it("exports a schema for each, under its own name", () => {
    const schemas = [
      refundIssuedSchema,
      orderCancelledSchema,
      printDelayedSchema,
      cardDeliveredSchema,
      deletionRequestReceivedSchema,
      playbackTurnedOffSchema,
    ];
    for (const [index, [, , data]] of EVERY.entries()) {
      expect(schemas[index]?.safeParse(data).success).toBe(true);
    }
  });
});

describe("refund issued", () => {
  it("says the refund is on its way and that playback is off", () => {
    const email = refund();
    expect(email.subject).toBe("Your refund for order ord_test_1001 is on its way");
    expect(email.text).toContain(
      "We issued a refund of $12.00 to your original payment method. When it shows on your statement depends on your bank.",
    );
    expect(email.text).toContain(
      "Playback for this order is now turned off, so scanning a printed card from it no longer starts the show. Every refund turns playback off, including a partial one.",
    );
    expect(email.text).not.toMatch(/business day|\bdays\b/i);
    expect(hrefs(email.html)).toEqual([]);
  });

  it("says playback is off for a full refund and a partial one alike", () => {
    for (const amountCents of [1, 3114]) {
      expect(refund({ refund: { amountCents, paidCents: 3114, currency: "USD" } }).text).toContain(
        "Playback for this order is now turned off",
      );
    }
  });

  it("shows this refund's own amount, so a second one is not added to the first", () => {
    const second = refund({ refundId: "refund_test_0002", refund: { amountCents: 500, paidCents: 3114, currency: "USD" } });
    expect(second.text).toContain("We issued a refund of $5.00 ");
    expect(second.text).toContain("Refund amount: $5.00");
  });

  it.each([
    ["amex", "American Express"],
    ["cartes_bancaires", "Cartes Bancaires"],
    ["diners", "Diners Club"],
    ["discover", "Discover"],
    ["eftpos_au", "eftpos"],
    ["jcb", "JCB"],
    ["mastercard", "Mastercard"],
    ["unionpay", "UnionPay"],
    ["visa", "Visa"],
  ])("names a %s card by its brand and last four digits", (brand, name) => {
    const email = refund({ refund: { ...refundIssuedFixture.refund, destination: { brand, last4: "0042" } } });
    expect(email.text).toContain(`We issued a refund of $12.00 to your ${name} card ending 0042.`);
  });

  it("says the original payment method when no card is given", () => {
    const email = refund({ refund: { ...refundIssuedFixture.refund, destination: undefined } });
    expect(email.text).toContain("We issued a refund of $12.00 to your original payment method.");
  });

  it.each([
    "Visa ending 4242",
    "Visa. Funds arrive in 2 days",
    "raptcards.com/c/TESTCODE",
    "d".repeat(81),
  ])("takes no free text as a destination: %s", (destination) => {
    expect(refusedPaths(() => refund({ refund: { ...refundIssuedFixture.refund, destination } }))).toEqual([
      "refund.destination",
    ]);
  });

  it.each([
    ["an unlisted brand", { brand: "link", last4: "4242" }, "refund.destination.brand"],
    ["the provider's unknown brand", { brand: "unknown", last4: "4242" }, "refund.destination.brand"],
    ["a brand in words", { brand: "Visa. Funds arrive in 2 days", last4: "4242" }, "refund.destination.brand"],
    ["no brand", { last4: "4242" }, "refund.destination.brand"],
    ["three digits", { brand: "visa", last4: "424" }, "refund.destination.last4"],
    ["five digits", { brand: "visa", last4: "42424" }, "refund.destination.last4"],
    ["a letter", { brand: "visa", last4: "424a" }, "refund.destination.last4"],
    ["digits from another script", { brand: "visa", last4: "\u0664242" }, "refund.destination.last4"],
    ["a number", { brand: "visa", last4: 4242 }, "refund.destination.last4"],
    ["no digits", { brand: "visa" }, "refund.destination.last4"],
    ["an extra field", { brand: "visa", last4: "4242", note: "soon" }, "refund.destination"],
  ])("refuses a destination with %s", (_name, destination, path) => {
    expect(refusedPaths(() => refund({ refund: { ...refundIssuedFixture.refund, destination } }))).toEqual([path]);
  });

  it("accepts a refund id of 64 characters and refuses one of 65", () => {
    expect(() => refund({ refundId: "r".repeat(64) })).not.toThrow();
    expect(refusedPaths(() => refund({ refundId: "r".repeat(65) }))).toEqual(["refundId"]);
  });

  it("keys each refund of an order separately", () => {
    expect(refund().idempotencyKey).toBe("refund_issued/ord_test_1001/refund_test_0001");
    expect(refund({ refundId: "refund_test_0002" }).idempotencyKey).not.toBe(refund().idempotencyKey);
    expect(refund().text).not.toContain("refund_test_0001");
  });

  it("requires the refund and its id", () => {
    expect(refusedPaths(() => refund({ refund: undefined }))).toEqual(["refund"]);
    expect(refusedPaths(() => refund({ refundId: undefined }))).toEqual(["refundId"]);
    expect(refusedPaths(() => refund({ refundId: "two words" }))).toEqual(["refundId"]);
    expect(refusedPaths(() => refund({ refund: { ...refundIssuedFixture.refund, note: "x" } }))).toEqual(["refund"]);
  });

  it.each([0, -1, 3115, 1.5])("refuses a refund of %s on a payment of 3114", (amountCents) => {
    expect(refusedPaths(() => refund({ refund: { amountCents, paidCents: 3114, currency: "USD" } }))).toEqual([
      "refund.amountCents",
    ]);
  });

  it.each(["CAD", "EUR", "GBP"])("refuses %s", (currency) => {
    expect(refusedPaths(() => refund({ refund: { ...refundIssuedFixture.refund, currency } }))).toEqual([
      "refund.currency",
    ]);
  });
});

describe("order canceled", () => {
  it("says nothing was charged, with no refund wording", () => {
    const email = cancelled({ payment: "not_charged" });
    expect(email.subject).toBe("Your Rapt Cards order ord_test_1001 is canceled");
    expect(email.text).toContain("Your order was canceled before your card was printed.");
    expect(email.text).toContain("You were not charged for this order.");
    expect(email.text).not.toMatch(/return|refund|statement|bank/i);
  });

  it("says the charge is being returned, with no claim that nothing was charged", () => {
    const email = cancelled({ payment: "being_returned" });
    expect(email.text).toContain("We are returning your payment. When it shows on your statement depends on your bank.");
    expect(email.text).not.toMatch(/not charged|nothing was charged/i);
  });

  it("shows no amount, so none can be wrong", () => {
    for (const payment of ["not_charged", "being_returned"]) {
      expect(cancelled({ payment }).text).not.toContain("$");
    }
  });

  it.each([undefined, "refunded", "Your order was canceled because of fraud", ""])(
    "takes only the two variants, not %j",
    (payment) => {
      expect(refusedPaths(() => cancelled({ payment }))).toEqual(["payment"]);
    },
  );

  it("keys each variant, so a late payment can still be corrected", () => {
    expect(cancelled({ payment: "not_charged" }).idempotencyKey).toBe("order_cancelled/ord_test_1001/not_charged");
    expect(cancelled({ payment: "being_returned" }).idempotencyKey).toBe(
      "order_cancelled/ord_test_1001/being_returned",
    );
  });
});

describe("print delayed", () => {
  it("says what is happening, that there is nothing to do, and no date", () => {
    const email = delayed();
    expect(email.text).toContain("Your card needs to be printed again or checked by hand before it can ship.");
    expect(email.text).toContain("You do not need to do anything.");
    expect(email.text).not.toMatch(/email you again|when your card ships|we will (?:email|let you know|write)/i);
    // The shipping email can go out without a tracking link, so none is promised.
    expect(email.text).not.toMatch(/tracking/i);
    expect(email.text).not.toMatch(MONTH);
    expect(email.text).not.toContain("$");
    expect(hrefs(email.html)).toEqual([]);
  });

  it("has no field for a date", () => {
    for (const key of ["estimatedDelivery", "newShipDate", "delayedUntil", "deliveredAt"]) {
      expect(refusedPaths(() => delayed({ [key]: "2027-02-01T00:00:00Z" }))).toEqual([""]);
    }
  });
});

describe("card delivered", () => {
  it("reports the delivery and how to scan", () => {
    const email = delivered();
    expect(email.text).toContain("The carrier reports that your order was delivered.");
    expect(email.text).toContain("Delivered on: January 16, 2027");
    expect(email.text).toContain("1. Lay the card flat somewhere with good light.");
    expect(email.text).toContain("5. Hold your phone over the card and watch the show.");
  });

  it("gives the same scan steps and code warning as the gift email", () => {
    const gift = render({ template: "gift_received", data: giftReceivedFixture });
    const steps = (text: string) => text.split("\n").filter((line) => /^\d\. /.test(line));
    expect(steps(delivered().text)).toEqual(steps(gift.text));
    expect(delivered().text).toContain("so share the card, not a picture of the code.");
    expect(gift.text).toContain("so share the card, not a picture of the code.");
  });

  it("links only to the help page from the send config", () => {
    expect(hrefs(delivered().html)).toEqual(["https://raptcards.com/help"]);
    expect(hrefs(delivered({}, { ...TEST_CONFIG, helpUrl: "https://www.raptcards.com/help/" }).html)).toEqual([
      "https://www.raptcards.com/help/",
    ]);
  });

  it("does not assume the reader holds the package, which may have gone straight to someone else", () => {
    const email = delivered();
    expect(email.text).toContain("Here is how to bring the card to life.");
    expect(email.text).toContain("If the package has not arrived, reply to this email.");
    expect(email.text).not.toMatch(/your package|you received|has arrived\./i);
  });

  it("refuses a delivery time that is not a timestamp, even one Date can read", () => {
    expect([...new Set(refusedPaths(() => delivered({ deliveredAt: "January 16, 2027" })))]).toEqual(["deliveredAt"]);
  });

  it("works with no delivery time and no name", () => {
    const email = delivered({ deliveredAt: undefined, customerName: undefined });
    expect(email.text).toContain("Hi,");
    expect(email.text).not.toContain("Delivered on");
    expect(email.text).not.toMatch(MONTH);
  });

  it("is the dated message without its date line, in both parts, when no time is given", () => {
    const dated = delivered();
    const undated = delivered({ deliveredAt: undefined });
    const line = "Delivered on: January 16, 2027\n";
    expect(dated.text.split(line)).toHaveLength(2);
    expect(undated.text).toBe(dated.text.replace(line, ""));
    const row = /<tr>(?:(?!<tr>).)*?Delivered on.*?<\/tr>/s;
    expect(dated.html).toMatch(row);
    expect(undated.html.replace(/\s+/g, "")).toBe(dated.html.replace(row, "").replace(/\s+/g, ""));
    // Everything else, the subject, the key and the tags included, is the same.
    expect({ ...undated, html: "", text: "" }).toEqual({ ...dated, html: "", text: "" });
    const longId = "o".repeat(64);
    expect(delivered({ orderId: longId, deliveredAt: undefined }).subject).toBe(delivered({ orderId: longId }).subject);
  });

  it("says in the subject and the heading that this is the carrier's report", () => {
    const email = delivered();
    expect(email.subject).toBe("The carrier reports delivery: order ord_test_1001");
    expect(email.html).toContain(">The carrier reports delivery</");
    expect(`${email.subject}\n${email.html}\n${email.text}`).not.toMatch(/(?:card|order [\w-]+) (?:was|has been) delivered\./i);
    const longest = "o".repeat(42);
    expect(delivered({ orderId: longest }).subject).toBe(`The carrier reports delivery: order ${longest}`);
    expect(delivered({ orderId: `${longest}o` }).subject).toBe("The carrier reports delivery");
  });
});

describe("deletion request received", () => {
  it("records the request without calling anything finished that is not", () => {
    const email = deletionRequest();
    expect(email.subject).toBe("Deletion request received for order ord_test_1001");
    expect(email.text).toContain("We recorded a request to delete the photos and personalized media for this order.");
    expect(email.text).toContain("Request recorded: January 20, 2027 at 16:00 UTC");
    expect(email.text).toContain(
      "Deletion has started. We have not yet verified that our storage for this order is empty.",
    );
    expect(email.text).toContain("Our storage: Not yet verified empty");
    expect(email.text).not.toMatch(/have been deleted|is complete|cannot restore/i);
  });

  it("states what was verified, and when, once our storage was found empty", () => {
    const email = deletionRequest({ internalPrefixEmptyVerifiedAt: "2027-01-20T16:00:05.000Z" });
    expect(email.text).toContain("Our storage for this order was verified empty on January 20, 2027 at 16:00 UTC.");
    expect(email.text).toContain("Our storage verified empty: January 20, 2027 at 16:00 UTC");
    // No further check is promised: the inputs cannot show that one is still to come.
    expect(email.text).not.toMatch(/again|not yet verified/i);
  });

  it("names what is still outstanding and why", () => {
    const email = deletionRequest();
    expect(email.text).toContain(
      "Deletion is not yet confirmed for: AI image provider and Print partner. Copies outside our storage have to be confirmed separately.",
    );
    expect(email.text).toContain("AI image provider: Not yet confirmed deleted");
    expect(email.text).toContain("Downloaded print file: No copy was held");
    // Nobody may have been asked yet, so it does not say anyone was.
    expect(email.text).not.toMatch(/deletion requested, awaiting|we have asked/i);
  });

  it("lists nothing as outstanding when no copy left our storage", () => {
    const email = deletionRequest({
      externalCopies: {
        ai_vendor: "not_applicable",
        downloaded_print_composite: "not_applicable",
        print_vendor: "not_applicable",
      },
    });
    expect(email.text).not.toContain("not yet confirmed for");
    expect(email.text).toContain("We will email you a deletion receipt.");
  });

  it("says a receipt follows, and never calls itself one", () => {
    const email = deletionRequest();
    expect(email.text).toContain(
      "We will email you a deletion receipt. It is marked provisional while any copy is still unconfirmed, and a final receipt follows once every digital copy listed above is accounted for. The receipt, not this message, is the record of what was deleted.",
    );
    expect(email.text).toContain("This deletion covers digital files only.");
    expect(email.text).toContain("Printed cards that were already made or mailed are physical objects");
    expect(email.text).not.toMatch(/this receipt|keep this email/i);
    expect(email.text).not.toMatch(/backup|cannot be recovered|all copies|every copy/i);
  });

  it("takes a fence record's null for storage that is not yet verified", () => {
    for (const value of [null, undefined]) {
      expect(deletionRequest({ internalPrefixEmptyVerifiedAt: value }).text).toContain("Not yet verified empty");
    }
  });

  it("accepts a verification in the same instant as the request", () => {
    const at = deletionRequestFixture.requestedAt;
    expect(deletionRequest({ internalPrefixEmptyVerifiedAt: at }).text).toContain("was verified empty on");
  });

  it("refuses times that are not timestamps, and a copy the email has no row for", () => {
    // Date can read this, so only the timestamp rule stops it. A path can repeat.
    for (const key of ["requestedAt", "internalPrefixEmptyVerifiedAt"]) {
      expect([...new Set(refusedPaths(() => deletionRequest({ [key]: "January 20, 2027 20:00 UTC" })))]).toEqual([key]);
    }
    expect(
      refusedPaths(() =>
        deletionRequest({ externalCopies: { ...deletionRequestFixture.externalCopies, mail_house: "outstanding" } }),
      ),
    ).toEqual(["externalCopies"]);
  });

  it("refuses a verification from before the request, and a missing request time or copy list", () => {
    expect(
      refusedPaths(() => deletionRequest({ internalPrefixEmptyVerifiedAt: "2027-01-20T15:59:59.999Z" })),
    ).toEqual(["internalPrefixEmptyVerifiedAt"]);
    expect(refusedPaths(() => deletionRequest({ requestedAt: undefined }))).toEqual(["requestedAt"]);
    expect(refusedPaths(() => deletionRequest({ externalCopies: undefined }))).toEqual(["externalCopies"]);
  });
});

describe("playback turned off", () => {
  it("is neutral and gives no cause", () => {
    const email = turnedOff();
    expect(email.subject).toBe("Playback is turned off for a card from order ord_test_1001");
    // One card of several may be the only one withdrawn.
    expect(email.text).toContain(
      "Playback is turned off for one or more cards from this order. A card that is turned off does not start the show when scanned.",
    );
    expect(email.subject + email.text).not.toMatch(
      /dispute|chargeback|charge|fraud|bank|stripe|refund|withdr|violat|abuse|unauthori[sz]ed|suspicious|because of|due to/i,
    );
  });

  it("has exactly one link, the help page", () => {
    expect(hrefs(turnedOff().html)).toEqual(["https://raptcards.com/help"]);
  });

  it.each(["reason", "disputeReason", "reasonCode", "hold", "kind"])("has no %s field", (key) => {
    expect(refusedPaths(() => turnedOff({ [key]: "fraudulent" }))).toEqual([""]);
  });

  it("takes only a plain identifier as the notification id", () => {
    expect(refusedPaths(() => turnedOff({ notificationId: "two words" }))).toEqual(["notificationId"]);
  });

  it("keys each turn-off separately, so a second one is sent", () => {
    expect(turnedOff().idempotencyKey).toBe("playback_turned_off/ord_test_1001/off_test_0001");
    expect(turnedOff({ notificationId: "off_test_0002" }).idempotencyKey).not.toBe(turnedOff().idempotencyKey);
    expect(turnedOff().text).not.toContain("off_test_0001");
    expect(refusedPaths(() => turnedOff({ notificationId: undefined }))).toEqual(["notificationId"]);
  });
});
