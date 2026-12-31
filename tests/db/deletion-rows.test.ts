import { expect, it } from "vitest";
import { copyOf, deleteOrderOf, grantOf, incidentOf, orderOf, promotionOf, receiptOf, receiptRow, sweepOf } from "../../src/db/deletion-rows.js";
import { DEFAULT_DELETION_HORIZON_LIMITS, MAX_DELETION_LIMITS_SUM_SECONDS } from "../../src/deletion/horizon.js";
import { describeWithDatabase } from "./support.js";

const at = (day: number) => new Date(Date.UTC(2027, 0, day));
/** What Drizzle makes of the time `infinity`. */
const NEVER = new Date(NaN);

const active: Parameters<typeof orderOf>[0] = {
  orderId: "o1",
  deletionState: "ACTIVE",
  orderGeneration: 1,
  deletionStartedAt: null,
  horizonExpiresAt: null,
  externalCopiesClosedAt: null,
  durableDeleteRecordedAt: null,
  firstSweepDoneAt: null,
  outdatedUpToSeq: 0,
  deletedInTransaction: null,
};
const deleting = { ...active, deletionState: "DELETING" as const, orderGeneration: 2, deletionStartedAt: at(1), horizonExpiresAt: at(2) };
const grant: Parameters<typeof grantOf>[0] = { id: 1, orderId: "o1", orderGeneration: 1, expiresAt: at(1), limits: DEFAULT_DELETION_HORIZON_LIMITS };
const promotion: Parameters<typeof promotionOf>[0] = { orderId: "o1", promotionId: "p1", orderGeneration: 1, finalKey: "orders/o1/a.png", registeredAt: at(1), releasedAt: null };
const released = { ...promotion, orderGeneration: null, finalKey: null, registeredAt: null, releasedAt: at(1) };
const open: Parameters<typeof copyOf>[0] = { copyId: "c1", orderId: "o1", kind: "ai_vendor", registeredAt: at(1), confirmedAt: null, confirmedBy: null, evidenceRef: null };
const confirmed = { ...open, confirmedAt: at(2), confirmedBy: "v", evidenceRef: "e" };
const running: Parameters<typeof sweepOf>[0] = { orderId: "o1", seq: 1, kind: "first", horizonExpiresAt: at(2), beganAt: at(1), recordedAt: null, leftovers: null, refusal: null, confirmedCopies: null };
const clean = { ...running, recordedAt: at(3), leftovers: 0, confirmedCopies: 0 };
const deleteOrder: Parameters<typeof deleteOrderOf>[0] = { orderId: "o1", orderGeneration: 2, ledgerSeq: 7, headHash: "a".repeat(64), recordedAt: at(1) };
const incident: Parameters<typeof incidentOf>[0] = { id: 1, orderId: "o1", contradictsRevision: 2, detectedAt: at(5), externalCopyIds: ["c1"], leftovers: 0 };
const first: Parameters<typeof receiptOf>[0] = {
  orderId: "o1",
  revision: 1,
  receiptId: "del-o1-g2",
  orderGeneration: 2,
  status: "PROVISIONAL",
  internalPrefixEmptyVerifiedAt: null,
  horizonSatisfied: false,
  aiVendor: "outstanding",
  downloadedPrintComposite: "not_applicable",
  printVendor: "not_applicable",
  issuedAt: at(1),
  finalizedAt: null,
  correctsRevision: null,
  correctionOpenedAt: null,
};
const final = { ...first, revision: 4, status: "FINAL" as const, internalPrefixEmptyVerifiedAt: at(3), horizonSatisfied: true, aiVendor: "confirmed" as const, issuedAt: at(3), finalizedAt: at(3) };
const corrected = { ...final, correctsRevision: 2, correctionOpenedAt: at(2) };

it("reads every kind of row that the tables take", () => {
  expect(orderOf(active, 1)).toEqual({ orderId: "o1", deletionState: "ACTIVE", orderGeneration: 1, inFlightPromotions: 1, durableDeleteRecorded: false });
  expect(orderOf({ ...deleting, externalCopiesClosedAt: at(1), durableDeleteRecordedAt: at(1), firstSweepDoneAt: at(1), outdatedUpToSeq: 3 }, 0)).toEqual({
    orderId: "o1",
    deletionState: "DELETING",
    orderGeneration: 2,
    inFlightPromotions: 0,
    durableDeleteRecorded: true,
    deletionStartedAtMs: at(1).getTime(),
    horizonExpiresAtMs: at(2).getTime(),
    firstSweepDoneAtMs: at(1).getTime(),
  });
  expect(grantOf(grant)).toEqual({ generation: 1, expiresAtMs: at(1).getTime(), limits: DEFAULT_DELETION_HORIZON_LIMITS });
  expect(promotionOf(promotion)).toEqual({ promotionId: "p1", finalKey: "orders/o1/a.png", registeredAtMs: at(1).getTime() });
  expect(promotionOf(released)).toBeNull();
  expect(copyOf(open)).toEqual({ copyId: "c1", kind: "ai_vendor", registeredAtMs: at(1).getTime() });
  expect(copyOf(confirmed)).toMatchObject({ confirmation: { confirmedBy: "v", evidenceRef: "e", recordedAtMs: at(2).getTime() } });
  expect(deleteOrderOf(deleteOrder)).toEqual({ ledgerSeq: 7, headHash: "a".repeat(64) });
  expect(sweepOf(running)).not.toHaveProperty("result");
  expect(sweepOf(clean)).toMatchObject({ result: { leftovers: 0, recordedAtMs: at(3).getTime() } });
  expect(sweepOf({ ...clean, refusal: "horizon_moved" })).toMatchObject({ result: { refusal: "horizon_moved" } });
  expect(sweepOf({ ...clean, leftovers: 2 })).toMatchObject({ result: { leftovers: 2 } });
  expect(incidentOf(incident)).toEqual({ contradictsRevision: 2, detectedAtMs: at(5).getTime(), externalCopyIds: ["c1"], leftovers: 0 });
  expect(incidentOf({ ...incident, externalCopyIds: [], leftovers: 1 })).toMatchObject({ leftovers: 1 });
  for (const row of [first, final, corrected]) expect(receiptRow(receiptOf(row))).toEqual(row);
});

/** The rule that a row breaks, and how to read that row. `as never` stands for what the column types already exclude. */
const DAMAGED: Array<[rule: string, what: string, read: () => unknown]> = [
  ["order_fences_id_check", "an order id with a slash", () => orderOf({ ...deleting, orderId: "o/1" }, 0)],
  ["order_fences_state_check", "an unknown state", () => orderOf({ ...deleting, deletionState: "GONE" as never }, 0)],
  ["order_fences_started_check", "a deletion without a start", () => orderOf({ ...deleting, deletionStartedAt: null }, 0)],
  ["order_fences_started_check", "a deletion without a horizon", () => orderOf({ ...deleting, horizonExpiresAt: null }, 0)],
  ["order_fences_started_check", "an ACTIVE order with a horizon", () => orderOf({ ...active, horizonExpiresAt: at(2) }, 0)],
  ["order_fences_closed_check", "an ACTIVE order with a closed list", () => orderOf({ ...active, externalCopiesClosedAt: at(1) }, 0)],
  ["order_fences_progress_check", "an ACTIVE order with a DELETE_ORDER", () => orderOf({ ...active, durableDeleteRecordedAt: at(1) }, 0)],
  ["order_fences_progress_check", "an ACTIVE order with a first sweep", () => orderOf({ ...active, firstSweepDoneAt: at(1) }, 0)],
  ["order_fences_progress_check", "an ACTIVE order with outdated sweeps", () => orderOf({ ...active, outdatedUpToSeq: 1 }, 0)],
  ["order_fences_progress_check", "an ACTIVE order that some transaction made DELETED", () => orderOf({ ...active, deletedInTransaction: "7" }, 0)],
  ["order_fences_horizon_check", "a horizon before the start", () => orderOf({ ...deleting, deletionStartedAt: at(3) }, 0)],
  ["staging_grants_limits_check", "limits that no deletion could wait for", () => grantOf({ ...grant, limits: { ...grant.limits, maxJobRuntimeSeconds: MAX_DELETION_LIMITS_SUM_SECONDS } })],
  ["staging_grants_limits_check", "a limit that is missing", () => grantOf({ ...grant, limits: { ...grant.limits, clockSkewSeconds: undefined as never } })],
  ["staging_grants_expires_check", "an expiry in the last year there is", () => grantOf({ ...grant, expiresAt: new Date(Date.UTC(9999, 0, 1)) })],
  ["media_promotions_id_check", "free text for a promotion id", () => promotionOf({ ...promotion, promotionId: "p 1" })],
  ["media_promotions_registered_check", "a final key without a registration time", () => promotionOf({ ...promotion, registeredAt: null })],
  ["media_promotions_registered_check", "a registration without a final key", () => promotionOf({ ...promotion, finalKey: null })],
  ["media_promotions_registered_check", "a registration without a generation", () => promotionOf({ ...promotion, orderGeneration: null })],
  ["media_promotions_registered_check", "neither a registration nor a release", () => promotionOf({ ...released, releasedAt: null })],
  ["media_promotions_key_check", "a final key of another order", () => promotionOf({ ...promotion, finalKey: "orders/o2/a.png" })],
  ["external_copies_id_check", "free text for a copy id", () => copyOf({ ...open, copyId: "c 1" })],
  ["external_copies_confirmed_by_check", "free text for who confirmed", () => copyOf({ ...confirmed, confirmedBy: "a b" })],
  ["external_copies_evidence_check", "free text for the evidence", () => copyOf({ ...confirmed, evidenceRef: "a b" })],
  ["external_copies_kind_check", "an unknown kind of copy", () => copyOf({ ...open, kind: "fax" as never })],
  ["external_copies_confirmed_check", "a confirmation without who", () => copyOf({ ...confirmed, confirmedBy: null })],
  ["external_copies_confirmed_check", "a confirmation without evidence", () => copyOf({ ...confirmed, evidenceRef: null })],
  ["external_copies_confirmed_check", "a confirmation without a time", () => copyOf({ ...confirmed, confirmedAt: null })],
  ["delete_orders_id_check", "a DELETE_ORDER for no order id", () => deleteOrderOf({ ...deleteOrder, orderId: "" })],
  ["delete_orders_numbers_check", "a ledger number below one", () => deleteOrderOf({ ...deleteOrder, ledgerSeq: 0 })],
  ["delete_orders_numbers_check", "a generation below one", () => deleteOrderOf({ ...deleteOrder, orderGeneration: 0 })],
  ["delete_orders_hash_check", "a hash that is not one", () => deleteOrderOf({ ...deleteOrder, headHash: "a".repeat(63) })],
  ["deletion_sweeps_kind_check", "an unknown kind of sweep", () => sweepOf({ ...running, kind: "third" as never })],
  ["deletion_sweeps_result_check", "a result without a count", () => sweepOf({ ...clean, leftovers: null })],
  ["deletion_sweeps_result_check", "a result without a time", () => sweepOf({ ...clean, recordedAt: null })],
  ["deletion_sweeps_result_check", "a result without the confirmed copies", () => sweepOf({ ...clean, confirmedCopies: null })],
  ["deletion_sweeps_result_check", "a count below zero", () => sweepOf({ ...clean, leftovers: -1 })],
  ["deletion_sweeps_refusal_check", "a refusal without a result", () => sweepOf({ ...running, refusal: "horizon_moved" })],
  ["deletion_sweeps_refusal_check", "a refused finding", () => sweepOf({ ...clean, leftovers: 1, refusal: "horizon_moved" })],
  ["deletion_sweeps_refusal_check", "an unknown refusal", () => sweepOf({ ...clean, refusal: "bored" as never })],
  ["deletion_incidents_finding_check", "an incident without a finding", () => incidentOf({ ...incident, externalCopyIds: [] })],
  ["deletion_incidents_finding_check", "an incident with a copy that has no id", () => incidentOf({ ...incident, externalCopyIds: ["c1", null as never] })],
  ["deletion_incidents_finding_check", "an incident with an empty copy id", () => incidentOf({ ...incident, externalCopyIds: ["c1", ""] })],
  ["deletion_incidents_finding_check", "an incident with a count below zero", () => incidentOf({ ...incident, leftovers: -1 })],
  ["deletion_receipt_revisions_receipt_id_check", "free text for a receipt id", () => receiptOf({ ...first, receiptId: "a b" })],
  ["deletion_receipt_revisions_status_check", "an unknown status", () => receiptOf({ ...first, status: "DRAFT" as never })],
  ["deletion_receipt_revisions_ai_vendor_check", "an unknown state of the first kind", () => receiptOf({ ...first, aiVendor: "lost" as never })],
  ["deletion_receipt_revisions_downloaded_print_composite_check", "an unknown state of the second kind", () => receiptOf({ ...first, downloadedPrintComposite: "lost" as never })],
  ["deletion_receipt_revisions_print_vendor_check", "an unknown state of the third kind", () => receiptOf({ ...first, printVendor: "lost" as never })],
  ["deletion_receipt_revisions_verified_check", "a verification before the horizon", () => receiptOf({ ...first, internalPrefixEmptyVerifiedAt: at(1) })],
  ["deletion_receipt_revisions_final_check", "FINAL without its time", () => receiptOf({ ...final, finalizedAt: null })],
  ["deletion_receipt_revisions_final_check", "PROVISIONAL with the time of FINAL", () => receiptOf({ ...first, finalizedAt: at(3) })],
  ["deletion_receipt_revisions_final_check", "FINAL without a verification", () => receiptOf({ ...final, internalPrefixEmptyVerifiedAt: null })],
  ["deletion_receipt_revisions_final_check", "FINAL without the horizon", () => receiptOf({ ...final, internalPrefixEmptyVerifiedAt: null, horizonSatisfied: false })],
  ["deletion_receipt_revisions_final_check", "FINAL with a copy left", () => receiptOf({ ...final, printVendor: "outstanding" })],
  ["deletion_receipt_revisions_finalized_check", "FINAL before it was issued", () => receiptOf({ ...final, finalizedAt: at(2) })],
  ["deletion_receipt_revisions_correction_check", "a correction without its opening", () => receiptOf({ ...corrected, correctionOpenedAt: null })],
  ["deletion_receipt_revisions_correction_check", "an opened correction of nothing", () => receiptOf({ ...corrected, correctsRevision: null })],
  ["deletion_receipt_revisions_correction_check", "a correction of itself", () => receiptOf({ ...corrected, correctsRevision: 4 })],
];

it.each(DAMAGED)("%s: refuses %s", (rule, _, read) => {
  expect(read).toThrow(`A stored row breaks ${rule}`);
});

it("refuses a time that is not one, in every column", () => {
  const rows: Array<[object, (row: never) => unknown]> = [
    [{ ...deleting, externalCopiesClosedAt: at(1), durableDeleteRecordedAt: at(1), firstSweepDoneAt: at(1) }, (row) => orderOf(row, 0)],
    [grant, grantOf],
    [{ ...promotion, releasedAt: at(2) }, promotionOf],
    [confirmed, copyOf],
    [deleteOrder, deleteOrderOf],
    [clean, sweepOf],
    [incident, incidentOf],
    [corrected, receiptOf],
  ];
  let times = 0;
  for (const [row, read] of rows) {
    for (const [column, value] of Object.entries(row)) {
      if (!(value instanceof Date)) continue;
      times++;
      expect(() => read({ ...row, [column]: NEVER } as never), column).toThrow("A stored time is not a usable timestamp");
    }
  }
  expect(times).toBe(19);
});

it("refuses the limits of a grant that no deletion could wait for", () => {
  const { clockSkewSeconds: _, ...four } = DEFAULT_DELETION_HORIZON_LIMITS;
  for (const limits of [four, { ...four, clockSkewSeconds: "30" }, { ...DEFAULT_DELETION_HORIZON_LIMITS, spare: 1 }, null]) {
    expect(() => grantOf({ ...grant, limits: limits as never })).toThrow();
  }
});

describeWithDatabase("the rules that the store checks again", (t) => {
  it("have these names in the database", async () => {
    const { rows } = await t.sql.query("select conname from pg_constraint where contype = 'c'");
    expect(rows.map(({ conname }) => conname)).toEqual(expect.arrayContaining(DAMAGED.map(([rule]) => rule)));
  });
});
