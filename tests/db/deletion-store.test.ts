import { afterAll, beforeAll, expect, it, vi } from "vitest";
import type { PlaneCDatabase } from "../../src/db/client.js";
import { PostgresDeletionStore } from "../../src/db/deletion-store.js";
import { COPY_CHECKS } from "../deletion/store-kit-copies.js";
import { ORDER_CHECKS } from "../deletion/store-kit-orders.js";
import { SWEEP_CHECKS } from "../deletion/store-kit-sweeps.js";
import { describeDeletionStore, runCheck } from "../deletion/store-kit.js";
import { openHarness, type Harness } from "./deletion-fixture.js";
import { describeWithDatabase } from "./support.js";

vi.setConfig({ testTimeout: 60_000 });

const CHECKS = [...ORDER_CHECKS, ...COPY_CHECKS, ...SWEEP_CHECKS];

describeWithDatabase("the deletion store", (t) => {
  let harness: Harness;
  beforeAll(async () => void (harness = await openHarness(t, (database, append) => new PostgresDeletionStore(database, append))));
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
    harness = await openHarness(t, (database, append) => new PostgresDeletionStore(committingEachStatement(database), append));
    // Otherwise the guards in the database would refuse some of what the kit has to find.
    for (const table of ["order_fences", "staging_grants", "media_promotions", "external_copies", "deletion_receipt_revisions", "deletion_sweeps", "deletion_incidents"]) {
      await t.sql.query(`alter table ${table} disable trigger user`);
    }
    // This one writes a column that every result needs.
    await t.sql.query("alter table deletion_sweeps enable trigger deletion_sweeps_result");
  });
  afterAll(() => harness?.close());

  it.each([
    "authorizeStagingGrant during the start of a deletion: ends as if one call had come after the other",
    "beginDeletion during the last authorizations: ends as if one call had come after the other",
    "beginDeletion during the last authorizations: is seen by another connection as a whole or not at all",
    "beginDeletion during the last authorizations: is all or nothing when the connection is lost, and can be repeated",
    "registerPromotion during a whole deletion: ends as if one call had come after the other",
    "confirmExternalCopy during another confirmation: ends as if one call had come after the other",
    "recordSweep, clean, during the discovery of a copy: ends as if one call had come after the other",
    "recordSweep, clean, while the horizon moves: is all or nothing when the connection is lost, and can be repeated",
  ])("finds that %s does not hold", async (name) => {
    const { run } = CHECKS.find((check) => check.name === name)!;
    // A crash of the harness is not a find.
    await expect(runCheck(() => harness.open(), run)).rejects.toMatchObject({ name: "AssertionError" });
  });
});
