/**
 * The corrected deletion receipt: what turns it on, what it says, and why it can
 * never be mistaken for the receipt it replaces.
 */
import { describe, expect, it } from "vitest";
import { EmailValidationError, renderEmail, toDeletionReceiptInput } from "../../src/emails/index.js";
import type { DeletionReceiptInput, EmailSendConfig, RenderedEmail } from "../../src/emails/index.js";
import { TEST_CONFIG, finalReceiptFixture, provisionalReceiptFixture } from "./fixtures.js";

const ON: EmailSendConfig = { ...TEST_CONFIG, allowCorrectedReceipts: true };

/**
 * Revision 3 was FINAL on January 22. A copy turned up, revision 4 is open, and
 * after a new check of our storage revision 6 is FINAL again.
 */
const reopened: DeletionReceiptInput = {
  ...provisionalReceiptFixture,
  refund: undefined,
  issuedAt: "2027-02-03T10:00:00.000Z",
  revision: 4,
  correctsRevision: 3,
  correctionOpenedAt: "2027-02-03T10:00:00.000Z",
};
const finalAgain: DeletionReceiptInput = {
  ...finalReceiptFixture,
  internalPrefixEmptyVerifiedAt: "2027-02-04T09:00:00.000Z",
  issuedAt: "2027-02-05T11:30:00.000Z",
  finalizedAt: "2027-02-05T11:30:00.000Z",
  revision: 6,
  correctsRevision: 3,
  correctionOpenedAt: "2027-02-03T10:00:00.000Z",
};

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
    // Nobody may have been asked to delete the found copy yet.
    expect(email.text).toContain("Print partner: Not yet confirmed deleted");
    expect(email.text).not.toMatch(/deletion requested/i);
    expect(email.text).toContain("Revision issued: February 3, 2027 at 10:00 UTC");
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
    expect(email.text).toContain("Our storage verified empty: February 4, 2027 at 09:00 UTC");
    expect(email.text).toContain("Revision issued: February 5, 2027 at 11:30 UTC");
    expect(email.text).not.toContain("Receipt issued:");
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

  it("is one key for one correction and status, whichever revision is sent", () => {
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

  const shapes: Array<[string, DeletionReceiptInput]> = [
    ["provisional", reopened],
    ["final", finalAgain],
  ];

  it.each(shapes)("a %s correction needs its revision, and an earlier one that it corrects", (_name, data) => {
    expect(refusedPaths(() => render({ ...data, revision: undefined }))).toEqual(["revision"]);
    for (const correctsRevision of [data.revision as number, (data.revision as number) + 1]) {
      expect(refusedPaths(() => render({ ...data, correctsRevision }))).toEqual(["correctsRevision"]);
    }
  });

  it("puts a provisional revision between a final one and the final that corrects it", () => {
    expect(refusedPaths(() => render({ ...finalAgain, revision: 4 }))).toEqual(["correctsRevision"]);
    expect(render({ ...finalAgain, revision: 5 }).text).toContain("Receipt revision: 5");
    expect(render({ ...reopened, revision: 4 }).text).toContain("Receipt revision: 4");
  });

  it.each(shapes)("a %s correction carries no refund, which the earlier receipt stated", (_name, data) => {
    const refund = { amountCents: 3114, paidCents: 3114, currency: "USD" };
    expect(refusedPaths(() => render({ ...data, refund }))).toEqual(["refund"]);
  });

  it("is held to the other receipt rules", () => {
    expect(refusedPaths(() => render({ ...finalAgain, externalCopies: reopened.externalCopies }))).toEqual(["status"]);
    expect(refusedPaths(() => render({ ...reopened, horizonSatisfied: false }))).toEqual(["horizonSatisfied"]);
  });

  it("can be added to a fence record by the caller", () => {
    const { refund: _refund, ...record } = finalReceiptFixture;
    const found = { correctsRevision: 3, correctionOpenedAt: "2027-01-21T09:00:00.000Z" };
    const verifiedAgain = { ...record, internalPrefixEmptyVerifiedAt: "2027-01-21T10:00:00.000Z" };
    const later = { ...verifiedAgain, issuedAt: "2027-01-21T10:00:00.000Z" };
    const input = toDeletionReceiptInput(later, { revision: 6, ...found });
    expect(render(input).idempotencyKey).toBe("deletion_receipt/del-ord_test_1001-g2/final/corrects-3");
    expect(refusedPaths(() => toDeletionReceiptInput(later, found))).toEqual(["revision"]);
  });
});

describe("converting a fence record that says which revision it is", () => {
  const { refund: _refund, customerName: _name, ...base } = reopened;
  const record = { ...base, horizonSatisfied: true as boolean };
  const KEY = "deletion_receipt/del-ord_test_1001-g2/provisional/corrects-3";
  const NONE = {
    revision: undefined,
    correctsRevision: undefined,
    correctionOpenedAt: undefined,
    refund: undefined,
    customerName: undefined,
  };

  it.each([
    ["no extras", undefined],
    ["extras that are undefined", NONE],
    ["extras that agree", { revision: 4, correctsRevision: 3, correctionOpenedAt: "2027-02-03T10:00:00.000Z" }],
  ])("keeps the correction with %s, from conversion to the email", (_name, extras) => {
    const input = toDeletionReceiptInput(record, extras);
    expect(input).toMatchObject({
      revision: 4,
      correctsRevision: 3,
      correctionOpenedAt: "2027-02-03T10:00:00.000Z",
    });
    expect(render(input).idempotencyKey).toBe(KEY);
    expect(render(input).subject).toBe("Corrected deletion receipt for order ord_test_1001 (provisional)");
    expect(refusedPaths(() => render(input, TEST_CONFIG))).toEqual(["correctsRevision"]);
  });

  it.each([
    ["revision", { revision: 5 }],
    ["correctsRevision", { correctsRevision: 2 }],
    ["correctionOpenedAt", { correctionOpenedAt: "2027-02-02T10:00:00.000Z" }],
  ])("refuses an extra %s that disagrees with the record", (field, extras) => {
    expect(() => toDeletionReceiptInput(record, extras)).toThrow(
      `Invalid deletion_receipt data: ${field} disagrees with the record`,
    );
  });

  it("takes the extras' correction over a record field that is there but undefined", () => {
    const empty = { ...record, correctsRevision: undefined, correctionOpenedAt: undefined };
    const input = toDeletionReceiptInput(empty, {
      correctsRevision: 3,
      correctionOpenedAt: "2027-02-03T10:00:00.000Z",
    });
    expect(render(input).idempotencyKey).toBe(KEY);
  });

  it("accepts the same instant written another way", () => {
    for (const correctionOpenedAt of ["2027-02-03T10:00:00Z", "2027-02-03T11:00:00+01:00"]) {
      expect(render(toDeletionReceiptInput(record, { correctionOpenedAt })).idempotencyKey).toBe(KEY);
    }
  });

  it("does not take an instant for the same when either spelling is finer than a millisecond", () => {
    const exact = "2027-02-03T10:00:00.000Z";
    const finer = "2027-02-03T10:00:00.000500Z";
    const { refund: _paid, ...final } = finalReceiptFixture;
    // Verified, issued and finalized half a millisecond before the correction opened.
    const late = {
      ...final,
      revision: 4,
      correctsRevision: 2,
      correctionOpenedAt: finer,
      internalPrefixEmptyVerifiedAt: exact,
      issuedAt: exact,
      finalizedAt: exact,
      horizonSatisfied: true as boolean,
    };
    expect(refusedPaths(() => toDeletionReceiptInput(late))).toEqual(["correctionOpenedAt"]);
    const disagrees = "Invalid deletion_receipt data: correctionOpenedAt disagrees with the record";
    expect(() => toDeletionReceiptInput(late, { correctionOpenedAt: exact })).toThrow(disagrees);
    expect(() => toDeletionReceiptInput(record, { correctionOpenedAt: "2027-02-03T10:00:00.000500Z" })).toThrow(
      disagrees,
    );
  });

  it("converts with no extras object, and refuses a null extra instead of dropping it", () => {
    expect(render(toDeletionReceiptInput(record, null as never)).idempotencyKey).toBe(KEY);
    expect(refusedPaths(() => toDeletionReceiptInput(record, { refund: null as never }))).toEqual(["refund"]);
  });

  it("keeps a customer name and a refund the record already has when the extras are undefined", () => {
    const named = { ...provisionalReceiptFixture, horizonSatisfied: true as boolean };
    const input = toDeletionReceiptInput(named, { customerName: undefined, refund: undefined });
    expect(input.customerName).toBe(provisionalReceiptFixture.customerName);
    expect(input.refund).toEqual(provisionalReceiptFixture.refund);
  });
});

describe("where a correction can start", () => {
  const { revision: _r, correctsRevision: _c, correctionOpenedAt: _o, ...plain } = finalAgain;

  it("takes a numbered revision 1 only while it is provisional", () => {
    for (const config of [TEST_CONFIG, ON]) {
      expect(refusedPaths(() => render({ ...plain, revision: 1 }, config))).toEqual(["revision"]);
      expect(render({ ...provisionalReceiptFixture, revision: 1 }, config).text).toContain("Receipt revision: 1");
    }
    expect(render({ ...plain, revision: 2 }, TEST_CONFIG).text).toContain("Receipt revision: 2");
    expect(render(plain, TEST_CONFIG).text).not.toContain("Receipt revision");
  });

  it.each([
    ["an open one at revision 2", reopened, 2, 1],
    ["a final one replacing revision 1", finalAgain, 3, 1],
    ["one on revision 1 itself", reopened, 1, 1],
    ["one on revision 1 that names revision 2", reopened, 1, 2],
  ])("has no correction of revision 1 or on it: %s", (_name, data, revision, correctsRevision) => {
    for (const config of [TEST_CONFIG, ON]) {
      expect(refusedPaths(() => render({ ...data, revision, correctsRevision }, config))).toContain("correctsRevision");
    }
  });

  it("starts at revision 3, replacing a FINAL revision 2, and is off there too", () => {
    const first = { ...reopened, revision: 3, correctsRevision: 2 };
    const second = { ...finalAgain, revision: 4, correctsRevision: 2 };
    for (const data of [first, second]) {
      expect(refusedPaths(() => render(data, TEST_CONFIG))).toEqual(["correctsRevision"]);
      expect(render(data).text).toContain("Replaces final revision: 2");
    }
  });
});

describe("the dates of a correction", () => {
  const opened = "2027-02-03T10:00:00.000Z";
  const before = "2027-02-03T09:59:59.999Z";

  it("needs the time it was opened, and takes none on a receipt that corrects nothing", () => {
    for (const data of [reopened, finalAgain]) {
      expect(refusedPaths(() => render({ ...data, correctionOpenedAt: undefined }))).toEqual(["correctionOpenedAt"]);
      expect(refusedPaths(() => render({ ...data, correctionOpenedAt: "February 3" }))).toEqual(["correctionOpenedAt"]);
    }
    for (const data of [provisionalReceiptFixture, finalReceiptFixture]) {
      expect(refusedPaths(() => render({ ...data, correctionOpenedAt: opened }))).toEqual(["correctionOpenedAt"]);
    }
  });

  it("does not let a new FINAL rest on the verification made before the copy was found", () => {
    const old = { ...finalReceiptFixture, refund: undefined, revision: 4, correctsRevision: 2 };
    expect(refusedPaths(() => render({ ...old, correctionOpenedAt: opened }))).toEqual([
      "issuedAt",
      "internalPrefixEmptyVerifiedAt",
      "finalizedAt",
    ]);
    const redated = { ...old, issuedAt: "2027-02-05T11:30:00.000Z", finalizedAt: "2027-02-05T11:30:00.000Z" };
    expect(refusedPaths(() => render({ ...redated, correctionOpenedAt: opened }))).toEqual([
      "internalPrefixEmptyVerifiedAt",
    ]);
  });

  it("accepts a new FINAL verified, issued and finalized at the moment it was opened", () => {
    const at = { internalPrefixEmptyVerifiedAt: opened, issuedAt: opened, finalizedAt: opened };
    expect(() => render({ ...finalAgain, ...at })).not.toThrow();
    expect(refusedPaths(() => render({ ...finalAgain, ...at, internalPrefixEmptyVerifiedAt: before }))).toEqual([
      "internalPrefixEmptyVerifiedAt",
    ]);
  });

  it("keeps the earlier verification on an open correction, but not an earlier issue time", () => {
    expect(() => render(reopened)).not.toThrow();
    expect(refusedPaths(() => render({ ...reopened, issuedAt: before }))).toEqual(["issuedAt"]);
  });

  it("sees a millisecond, within the same second", () => {
    const correctionOpenedAt = "2027-02-03T10:00:00.500Z";
    expect(refusedPaths(() => render({ ...reopened, issuedAt: "2027-02-03T10:00:00.499Z", correctionOpenedAt }))).toEqual(
      ["issuedAt"],
    );
    expect(() => render({ ...reopened, issuedAt: correctionOpenedAt, correctionOpenedAt })).not.toThrow();
  });

  it("compares instants, not the way they are written", () => {
    expect(() => render({ ...reopened, correctionOpenedAt: "2027-02-03T11:00:00+01:00" })).not.toThrow();
    expect(refusedPaths(() => render({ ...reopened, correctionOpenedAt: "2027-02-03T10:00:00-01:00" }))).toEqual([
      "issuedAt",
    ]);
  });
});
