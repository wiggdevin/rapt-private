import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { PlaneCDatabase } from "../../src/db/client.js";
import { PostgresDeletionStore } from "../../src/db/deletion-store.js";
import type { DurableDeletionStore } from "../../src/deletion/ports.js";
import { COPY_CHECKS } from "../deletion/store-kit-copies.js";
import { ORDER_CHECKS } from "../deletion/store-kit-orders.js";
import { SWEEP_CHECKS } from "../deletion/store-kit-sweeps.js";
import { describeDeletionStore, runCheck, type StoreCheck } from "../deletion/store-kit.js";
import { openHarness, type Harness } from "./deletion-fixture.js";
import { describeWithDatabase } from "./support.js";

vi.setConfig({ testTimeout: 60_000 });

/** These need sweeps, which this store does not have yet. */
const LATER = [
  "an order starts ACTIVE at generation 1, and creating it again changes nothing, whatever its state",
  "nothing is allowed any more once the deletion has started, nor after it",
  "no upload grant is given once the deletion has started, nor after it, and the earlier ones stay as they are",
  "a copy declared after FINAL opens a correction, and a new sweep after its confirmation closes it",
];
const CHECKS: readonly StoreCheck[] = [
  ...[...ORDER_CHECKS, ...COPY_CHECKS].filter(({ name }) => !LATER.includes(name)),
  ...SWEEP_CHECKS.filter(({ name }) => name.startsWith("the first receipt is PROVISIONAL")),
];

const notYet = () => Promise.reject(new Error("This store has no sweeps yet"));
const build = (database: PlaneCDatabase): DurableDeletionStore =>
  Object.assign(new PostgresDeletionStore(database), {
    listSweeps: async () => [],
    listIncidents: async () => [],
    recordDurableDeleteOrder: notYet,
    markDurableDeleteRecorded: notYet,
    beginSweep: notYet,
    recordSweep: notYet,
  });

describeWithDatabase("the deletion store", (t) => {
  let harness: Harness;
  beforeAll(async () => void (harness = await openHarness(t, ({ database }) => build(database))));
  afterAll(() => harness?.close());

  describeDeletionStore("PostgresDeletionStore", () => harness.open(), CHECKS);
});

/** The same store on a database handle that commits every statement by itself, so that no lock outlives its statement. */
const committingEachStatement = (database: PlaneCDatabase): PlaneCDatabase =>
  Object.assign(Object.create(database) as PlaneCDatabase, {
    withTransaction: (work: (tx: PlaneCDatabase["db"]) => Promise<unknown>) => work(database.db),
  });

describeWithDatabase("the kit on two connections, given a store that commits after each statement,", (t) => {
  let harness: Harness;
  beforeAll(async () => {
    harness = await openHarness(t, ({ database }) => build(committingEachStatement(database)));
    // Otherwise the guards in the database would refuse some of what the kit has to find.
    for (const table of ["order_fences", "staging_grants", "media_promotions", "external_copies", "deletion_receipt_revisions"]) {
      await t.sql.query(`alter table ${table} disable trigger user`);
    }
  });
  afterAll(() => harness?.close());

  it.each([
    "authorizeStagingGrant during the start of a deletion: ends as if one call had come after the other",
    "beginDeletion during the last authorizations: ends as if one call had come after the other",
    "beginDeletion during the last authorizations: is seen by another connection as a whole or not at all",
    "beginDeletion during the last authorizations: is all or nothing when the connection is lost, and can be repeated",
    "registerPromotion during a whole deletion: ends as if one call had come after the other",
    "confirmExternalCopy during another confirmation: ends as if one call had come after the other",
  ])("finds that %s does not hold", async (name) => {
    const { run } = CHECKS.find((check) => check.name === name)!;
    // A crash of the harness is not a find.
    await expect(runCheck(() => harness.open(), run)).rejects.toMatchObject({ name: "AssertionError" });
  });
});

describe("what this store is not checked for yet", () => {
  it("is still in the kit", () => {
    expect([...ORDER_CHECKS, ...COPY_CHECKS].map(({ name }) => name)).toEqual(expect.arrayContaining(LATER));
  });
});
