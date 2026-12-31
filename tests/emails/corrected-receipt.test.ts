/**
 * The corrected deletion receipt: what turns it on, what it says, and why it can
 * never be mistaken for the receipt it replaces.
 */
import { describe, expect, it } from "vitest";
import { EmailValidationError, renderEmail, toDeletionReceiptInput } from "../../src/emails/index.js";
import type { DeletionReceiptInput, EmailSendConfig, RenderedEmail } from "../../src/emails/index.js";
import { TEST_CONFIG, finalReceiptFixture, provisionalReceiptFixture } from "./fixtures.js";

const ON: EmailSendConfig = { ...TEST_CONFIG, allowCorrectedReceipts: true };

/** Revision 3 was FINAL. A copy turned up, revision 4 is open and revision 6 is FINAL again. */
const reopened: DeletionReceiptInput = {
  ...provisionalReceiptFixture,
  refund: undefined,
  revision: 4,
  correctsRevision: 3,
};
const finalAgain: DeletionReceiptInput = { ...finalReceiptFixture, revision: 6, correctsRevision: 3 };

const render = (data: object, config: EmailSendConfig = ON): RenderedEmail =>
  renderEmail({ template: "deletion_receipt", data: data as DeletionReceiptInput }, config);

function refusedPaths(attempt: () => unknown): string[] {
  try {
    attempt();
  } catch (error) {
    expect(error).toBeInstanceOf(EmailValidationError);
    return [...new Set((error as EmailValidationError).issues.map((issue) => issue.path))];
  }
  throw new Error("expected an EmailValidationError");
}

describe("corrected receipts are off by default", () => {
  it.each([
    ["no setting", TEST_CONFIG],
    ["false", { ...TEST_CONFIG, allowCorrectedReceipts: false }],
    ["undefined", { ...TEST_CONFIG, allowCorrectedReceipts: undefined }],
  ] as Array<[string, EmailSendConfig]>)("refuses to render a correction with %s", (_name, config) => {
    for (const data of [reopened, finalAgain]) {
      expect(refusedPaths(() => render(data, config))).toEqual(["correctsRevision"]);
    }
  });

  it("says why, naming the setting and no value", () => {
    expect(() => render(finalAgain, TEST_CONFIG)).toThrow(
      "Invalid deletion_receipt data: correctsRevision corrected receipts are off: the send config does not set allowCorrectedReceipts",
    );
  });

  it.each(["true", 1, null])("takes only a boolean, not %j", (value) => {
    const config = { ...TEST_CONFIG, allowCorrectedReceipts: value } as unknown as EmailSendConfig;
    expect(refusedPaths(() => render(finalAgain, config))).toEqual(["allowCorrectedReceipts"]);
  });

  it("changes nothing else when it is turned on", () => {
    for (const data of [provisionalReceiptFixture, finalReceiptFixture]) {
      expect(render(data, ON)).toEqual(render(data, TEST_CONFIG));
    }
  });
});

describe("a revision number that corrects nothing", () => {
  it("adds one row and leaves the subject, the key and the wording alone", () => {
    const plain = render(finalReceiptFixture, TEST_CONFIG);
    const numbered = render({ ...finalReceiptFixture, revision: 3 }, TEST_CONFIG);
    expect(numbered.subject).toBe(plain.subject);
    expect(numbered.idempotencyKey).toBe(plain.idempotencyKey);
    expect(numbered.text.split("\n").filter((line) => !plain.text.split("\n").includes(line))).toEqual([
      "Receipt revision: 3",
    ]);
  });
});

describe("corrected receipt wording", () => {
  it.each([
    ["provisional", reopened],
    ["final", finalAgain],
  ] as const)("renders stable HTML and text when %s", async (name, data) => {
    const email = render(data);
    await expect(email.html).toMatchFileSnapshot(`./__snapshots__/deletion-receipt-corrected-${name}.html`);
    await expect(email.text).toMatchFileSnapshot(`./__snapshots__/deletion-receipt-corrected-${name}.txt`);
  });

  it("says it replaces the earlier final receipt, and why", () => {
    for (const data of [reopened, finalAgain]) {
      const email = render(data);
      expect(email.html).toContain("Correction to your deletion receipt");
      expect(email.text).toContain("CORRECTION TO YOUR DELETION RECEIPT");
      expect(email.text).toContain(
        "This replaces the final receipt issued earlier for this order (revision 3). After that receipt, we learned of a copy that it did not account for.",
      );
      expect(email.text).toContain("Replaces final revision: 3");
      expect(email.text).not.toMatch(/Your digital files are deleted|Your deletion is in progress|refund/i);
    }
  });

  it("does not call an open correction final or beyond restoring", () => {
    const email = render(reopened);
    expect(email.subject).toBe("Corrected deletion receipt for order ord_test_1001 (provisional)");
    expect(email.text).toContain("Receipt revision: 4");
    expect(email.text).toContain("Receipt status: Provisional");
    expect(email.text).toContain(
      "Deletion is not yet confirmed for: Print partner. We will send a corrected final receipt once every digital copy listed below is confirmed.",
    );
    expect(email.text).not.toMatch(/cannot restore|This is your|is accounted for/);
    expect(email.text).toContain("No action is needed from you.");
  });

  it("calls the new final receipt a corrected one", () => {
    const email = render(finalAgain);
    expect(email.subject).toBe("Corrected deletion receipt for order ord_test_1001 (final)");
    expect(email.text).toContain("Receipt revision: 6");
    expect(email.text).toContain("every digital copy listed below is accounted for. This is your corrected final receipt.");
    expect(email.text).toContain("we cannot restore the media.");
    expect(email.text).not.toContain("No action is needed from you.");
  });

  it("falls back to a short subject that still says it is a correction", () => {
    const email = render({ ...finalAgain, orderId: "o".repeat(64) });
    expect(email.subject).toBe("Corrected deletion receipt (final)");
  });
});

describe("corrected receipt idempotency keys", () => {
  const key = (data: object): string => render(data).idempotencyKey;

  it("never reuses the key of the receipt it replaces", () => {
    expect(key(finalAgain)).toBe("deletion_receipt/del-ord_test_1001-g2/final/corrects-3");
    expect(key(reopened)).toBe("deletion_receipt/del-ord_test_1001-g2/provisional/corrects-3");
    expect(key(finalAgain)).not.toBe(render(finalReceiptFixture).idempotencyKey);
    expect(key(reopened)).not.toBe(render(provisionalReceiptFixture).idempotencyKey);
  });

  it("is one key for one correction, whichever of its revisions is sent", () => {
    expect(key({ ...reopened, revision: 5 })).toBe(key(reopened));
    expect(key({ ...finalAgain, revision: 9 })).toBe(key(finalAgain));
  });

  it("is a new key when a later final receipt is corrected in turn", () => {
    expect(key({ ...finalAgain, revision: 8, correctsRevision: 6 })).not.toBe(key(finalAgain));
  });
});

describe("corrected receipt input", () => {
  it.each([0, -1, 1.5, "3", Number.MAX_SAFE_INTEGER + 1])("takes only a positive whole number, not %j", (value) => {
    expect(refusedPaths(() => render({ ...finalAgain, revision: value }))).toContain("revision");
    expect(refusedPaths(() => render({ ...finalAgain, correctsRevision: value }))).toContain("correctsRevision");
  });

  it("needs the revision it is, and an earlier one that it corrects", () => {
    expect(refusedPaths(() => render({ ...finalAgain, revision: undefined }))).toEqual(["revision"]);
    for (const correctsRevision of [6, 7]) {
      expect(refusedPaths(() => render({ ...finalAgain, correctsRevision }))).toEqual(["correctsRevision"]);
    }
  });

  it("carries no refund, which the earlier receipt already stated", () => {
    const refund = { amountCents: 3114, paidCents: 3114, currency: "USD" };
    expect(refusedPaths(() => render({ ...finalAgain, refund }))).toEqual(["refund"]);
  });

  it("is held to the other receipt rules", () => {
    expect(refusedPaths(() => render({ ...finalAgain, externalCopies: reopened.externalCopies }))).toEqual(["status"]);
    expect(refusedPaths(() => render({ ...reopened, horizonSatisfied: false }))).toEqual(["horizonSatisfied"]);
  });

  it("can be added to a fence record by the caller", () => {
    const { refund: _refund, ...record } = finalReceiptFixture;
    const input = toDeletionReceiptInput(
      { ...record, horizonSatisfied: true },
      { revision: 6, correctsRevision: 3 },
    );
    expect(render(input).idempotencyKey).toBe("deletion_receipt/del-ord_test_1001-g2/final/corrects-3");
    expect(refusedPaths(() => toDeletionReceiptInput(record, { correctsRevision: 3 }))).toEqual(["revision"]);
  });
});
