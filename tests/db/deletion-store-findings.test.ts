import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { violatesConstraint } from "../../src/db/errors.js";
import { PostgresDeletionStore } from "../../src/db/deletion-store.js";
import { DEFAULT_DELETION_HORIZON_LIMITS, grantSettledAtMs } from "../../src/deletion/horizon.js";
import type { DurableDeletionStore, SweepKind } from "../../src/deletion/ports.js";
import { openHarness, TestLedger, type Harness } from "./deletion-fixture.js";
import { describeWithDatabase } from "./support.js";

vi.setConfig({ testTimeout: 60_000 });

/** Three ways to a wrong FINAL that the conformance kit does not try. */
describeWithDatabase("what is found late, or while the clock goes back", (t) => {
  let harness: Harness;
  beforeAll(async () => void (harness = await openHarness(t, (database, append) => new PostgresDeletionStore(database, append))));
  afterAll(() => harness?.close());

  const HORIZON_MS = 3_000;
  const copy = (copyId: string) => ({ copyId, kind: "print_vendor" as const });
  const stepsOf = (store: DurableDeletionStore, orderId: string) => {
    const begin = async (kind: SweepKind) => {
      const begun = await store.beginSweep({ orderId, kind });
      if (!begun.ok) throw new Error(begun.reason);
      return begun.ticket.seq;
    };
    const record = (seq: number, leftovers = 0) => store.recordSweep({ orderId, seq, leftovers });
    return { begin, record, sweep: async (kind: SweepKind) => record(await begin(kind)) };
  };
  /** DELETING with every step done but the second sweep, and with two first sweeps that are still running. */
  const ready = async (store: DurableDeletionStore, orderId: string, copies: string[] = []) => {
    const steps = stepsOf(store, orderId);
    await store.beginDeletion({ orderId, horizonMs: HORIZON_MS });
    await store.recordDurableDeleteOrder(orderId, 2);
    await store.markDurableDeleteRecorded(orderId);
    const late = [await steps.begin("first"), await steps.begin("first")] as const;
    expect(await steps.sweep("first")).toMatchObject({ ok: true });
    await store.closeExternalCopies({ orderId, copies: copies.map(copy) });
    return { ...steps, late };
  };
  const outdated = { ok: false, reason: "older_than_a_finding" };

  it("takes a second finding in the same correction, and lets it outdate the sweep that began between them", async () => {
    const { store, clock } = await harness.open();
    const orderId = "twice";
    await store.createActiveOrder(orderId);
    const { begin, record, sweep, late } = await ready(store, orderId);
    await clock.advance(HORIZON_MS);
    expect(await sweep("second")).toMatchObject({ ok: true, receipt: { status: "FINAL", revision: 2 } });

    const found: unknown[] = [];
    const tickets: number[] = [];
    for (const [index, seq] of late.entries()) {
      await clock.advance(1);
      const leftovers = index + 1;
      found.push({ contradictsRevision: 2, detectedAtMs: clock.nowMs(), externalCopyIds: [], leftovers });
      expect(await record(seq, leftovers)).toMatchObject({
        ok: true,
        receipt: { status: "PROVISIONAL", correctsRevision: 2, internalPrefixEmptyVerifiedAt: null },
      });
      expect(await store.listIncidents(orderId)).toEqual(found);
      tickets.push(await begin("second"));
    }
    expect(await record(tickets[0]!)).toEqual(outdated);
    expect(await store.getReceipt(orderId)).toMatchObject({ status: "PROVISIONAL", internalPrefixEmptyVerifiedAt: null });
    // The one that began after both proves it.
    expect(await record(tickets[1]!)).toMatchObject({ ok: true, receipt: { status: "FINAL", correctsRevision: 2 } });
  });

  it("takes a finding after the last confirmation, while the receipt waits for its next clean sweep", async () => {
    const { store, clock } = await harness.open();
    const orderId = "confirmed";
    await store.createActiveOrder(orderId);
    const { begin, record, sweep, late } = await ready(store, orderId, ["confirmed-1"]);
    await clock.advance(HORIZON_MS);
    const verified = { status: "PROVISIONAL", internalPrefixEmptyVerifiedAt: new Date(clock.nowMs()).toISOString() };
    expect(await sweep("second")).toMatchObject({ ok: true, receipt: verified });
    await store.confirmExternalCopy({ orderId, copyId: "confirmed-1", confirmedBy: "v", evidenceRef: "e" });
    expect(await store.getReceipt(orderId)).toMatchObject({ ...verified, externalCopies: { print_vendor: "confirmed" } });
    expect(await store.getOrder(orderId)).toMatchObject({ deletionState: "DELETED" });

    const ticket = await begin("second");
    await clock.advance(1);
    const withdrawn = { status: "PROVISIONAL", internalPrefixEmptyVerifiedAt: null };
    expect(await record(late[0], 3)).toMatchObject({ ok: true, receipt: withdrawn });
    expect(await store.listIncidents(orderId)).toEqual([]);
    expect(await record(ticket)).toEqual(outdated);
    expect(await store.getReceipt(orderId)).toMatchObject(withdrawn);
    expect(await sweep("second")).toMatchObject({ ok: true, receipt: { status: "FINAL" } });
  });

  it("refuses a clean result while the clock is behind the horizon of a grant, however short the requested one was", async () => {
    const { store, clock } = await harness.open();
    const orderId = "back";
    await store.createActiveOrder(orderId);
    const startedAtMs = clock.nowMs();
    expect(await store.authorizeStagingGrant({ orderId, limits: DEFAULT_DELETION_HORIZON_LIMITS })).toMatchObject({ ok: true });
    const { begin, record, sweep } = await ready(store, orderId);
    const { horizonExpiresAtMs } = (await store.getOrder(orderId))!;
    expect(horizonExpiresAtMs).toBeGreaterThan(startedAtMs + HORIZON_MS + 10);
    await clock.advance(horizonExpiresAtMs! - startedAtMs);
    const tickets = [await begin("second"), await begin("second")] as const;
    await clock.advance(-10);
    expect(await record(tickets[0])).toEqual({ ok: false, reason: "horizon_not_passed" });
    await clock.advance(9);
    expect(await record(tickets[1])).toEqual({ ok: false, reason: "horizon_not_passed" });
    expect(await store.getOrder(orderId)).toMatchObject({ deletionState: "DELETING" });
    expect(await store.listReceiptRevisions(orderId)).toMatchObject([{ status: "PROVISIONAL", horizonSatisfied: false }]);
    await clock.advance(1);
    expect(await sweep("second")).toMatchObject({ ok: true, receipt: { status: "FINAL" } });
  });

  /** Runs each call with the clock moved by this much before one of its statements, for every statement in turn. */
  const whileClockMoves = async (
    by: number,
    check: (orderId: string, call: () => Promise<unknown>, move: (watched: () => Promise<void>) => Promise<boolean>) => Promise<void>,
  ) => {
    const { store, clock, overlap } = await harness.open();
    const calls: Record<string, (orderId: string) => Promise<() => Promise<unknown>>> = {
      start: async (orderId) => () => store.beginDeletion({ orderId, horizonMs: HORIZON_MS }),
      begin: async (orderId) => {
        await ready(store, orderId);
        await clock.advance(HORIZON_MS);
        return () => store.beginSweep({ orderId, kind: "second" });
      },
      finding: async (orderId) => {
        const { late } = await ready(store, orderId);
        return () => store.recordSweep({ orderId, seq: late[0], leftovers: 1 });
      },
      confirm: async (orderId) => {
        await ready(store, orderId, [`${orderId}-c`]);
        return () => store.confirmExternalCopy({ orderId, copyId: `${orderId}-c`, confirmedBy: "v", evidenceRef: "e" });
      },
      incident: async (orderId) => {
        const { sweep, late } = await ready(store, orderId);
        await clock.advance(HORIZON_MS);
        await sweep("second");
        return () => store.recordSweep({ orderId, seq: late[0], leftovers: 1 });
      },
      clean: async (orderId) => {
        const { begin } = await ready(store, orderId);
        await clock.advance(HORIZON_MS);
        const seq = await begin("second");
        await clock.advance(1);
        return () => store.recordSweep({ orderId, seq, leftovers: 0 });
      },
    };
    for (const [name, prepare] of Object.entries(calls)) {
      for (let point = 1, isReached = true; isReached; point++) {
        const orderId = `${name}${by < 0 ? "-back" : "-on"}-${point}`;
        await store.createActiveOrder(orderId);
        const call = await prepare(orderId);
        await clock.advance(10);
        await check(orderId, call, async (watched) => (isReached = await overlap(watched, () => clock.advance(by), point)));
      }
    }
  };
  const stored = async (orderId: string) => {
    const tables = ["order_fences", "external_copies", "deletion_sweeps", "deletion_incidents", "deletion_receipt_revisions"];
    return Promise.all(tables.map(async (table) => (await t.sql.query(`select * from ${table} where order_id = $1`, [orderId])).rows));
  };

  it("stores nothing if the clock goes back between its read and a write, and succeeds when the call is repeated", async () => {
    const refused = new Set<string>();
    await whileClockMoves(-1, async (orderId, call, move) => {
      const before = await stored(orderId);
      let failure: unknown;
      await move(() => call().then(() => {}, (error: unknown) => void (failure = error)));
      if (failure === undefined) return;
      expect(violatesConstraint(failure, "deletion_time"), `${orderId}: ${String(failure)}`).toBe(true);
      expect(await stored(orderId)).toEqual(before);
      await call();
      expect(await stored(orderId)).not.toEqual(before);
      refused.add(orderId.split("-")[0]!);
    });
    expect([...refused]).toEqual(["start", "begin", "finding", "confirm", "incident", "clean"]);
  });

  it("starts a deletion at the time of its write, with a horizon and a first revision that fit", async () => {
    const { store } = await harness.open();
    let moved = 0;
    await whileClockMoves(7, async (orderId, call, move) => {
      let answer: unknown;
      await move(async () => void (answer = await call()));
      if (!orderId.startsWith("start")) return;
      const order = (await store.getOrder(orderId))!;
      expect(answer).toEqual(order);
      expect(order.horizonExpiresAtMs).toBe(order.deletionStartedAtMs! + HORIZON_MS);
      expect(await store.listReceiptRevisions(orderId)).toMatchObject([{ revision: 1, issuedAt: new Date(order.deletionStartedAtMs!).toISOString() }]);
      moved++;
    });
    expect(moved).toBeGreaterThan(3);
  });

  it("waits for every grant from the start that was stored, whether the expiry of the grant or the start decides", async () => {
    const { store, clock, overlap } = await harness.open();
    const seen = { expiry: 0, start: 0 };
    for (const [decides, back] of [["expiry", -4_000], ["start", 0]] as const) {
      for (let point = 1, isReached = true; isReached; point++) {
        const orderId = `${decides}-${point}`;
        await store.createActiveOrder(orderId);
        await store.authorizeStagingGrant({ orderId, limits: DEFAULT_DELETION_HORIZON_LIMITS });
        const [grant] = await store.listStagingGrants(orderId);
        await clock.advance(back);
        const readAtMs = clock.nowMs();
        let answer: unknown;
        isReached = await overlap(async () => void (answer = await store.beginDeletion({ orderId, horizonMs: HORIZON_MS })), () => clock.advance(17), point);
        const order = (await store.getOrder(orderId))!;
        const horizonExpiresAtMs = grantSettledAtMs(order.deletionStartedAtMs!, grant!);
        expect(order).toMatchObject({ deletionState: "DELETING", orderGeneration: 2, horizonExpiresAtMs });
        expect(answer).toEqual(order);
        expect(await store.listReceiptRevisions(orderId)).toMatchObject([{ revision: 1, issuedAt: new Date(order.deletionStartedAtMs!).toISOString() }]);
        if (order.deletionStartedAtMs! > readAtMs && isReached) seen[decides]++;
        // A repeat keeps both, and the second sweep can begin at that moment and not before.
        const { begin } = await ready(store, orderId);
        expect(await store.getOrder(orderId)).toMatchObject({ deletionStartedAtMs: order.deletionStartedAtMs, horizonExpiresAtMs });
        await clock.advance(horizonExpiresAtMs - 1 - clock.nowMs());
        await expect(begin("second")).rejects.toThrow("horizon_not_passed");
        await clock.advance(1);
        await begin("second");
      }
    }
    expect(Math.min(seen.expiry, seen.start)).toBeGreaterThan(1);
  });

  it("changes nothing when a release is repeated after the clock moved", async () => {
    const { store, clock } = await harness.open();
    const orderId = "released";
    await store.createActiveOrder(orderId);
    await store.registerPromotion({ orderId, generation: 1, promotionId: "used", finalKey: `orders/${orderId}/a.png` });
    const rows = async () =>
      (await t.sql.query("select promotion_id, released_at, final_key, xmin::text, ctid::text from media_promotions where order_id = $1 order by 1", [orderId])).rows;
    // The second one was never registered.
    for (const id of ["used", "unused"]) await store.releasePromotion(orderId, id);
    const before = await rows();
    expect(before).toMatchObject(["unused", "used"].map((promotion_id) => ({ promotion_id, released_at: new Date(clock.nowMs()) })));
    for (const ms of [1_000, -2_000]) {
      await clock.advance(ms);
      for (const id of ["used", "unused"]) await store.releasePromotion(orderId, id);
      expect(await rows()).toEqual(before);
    }
  });

  it("writes the order again only when a repeated start moves the horizon", async () => {
    const { store, clock } = await harness.open();
    const orderId = "again";
    await store.createActiveOrder(orderId);
    const started = await store.beginDeletion({ orderId, horizonMs: HORIZON_MS });
    const version = async () => (await t.sql.query("select xmin::text, ctid::text from order_fences where order_id = $1", [orderId])).rows[0];
    const before = await version();
    await clock.advance(500);
    for (const horizonMs of [HORIZON_MS, HORIZON_MS - 1]) {
      expect(await store.beginDeletion({ orderId, horizonMs })).toEqual(started);
      expect(await version()).toEqual(before);
    }
    const horizonExpiresAtMs = started.horizonExpiresAtMs! + 1;
    expect(await store.beginDeletion({ orderId, horizonMs: HORIZON_MS + 1 })).toEqual({ ...started, horizonExpiresAtMs });
    expect(await version()).not.toEqual(before);
    expect(await store.getOrder(orderId)).toMatchObject({ horizonExpiresAtMs });
  });
});

describeWithDatabase("a store on tables that have lost their rules", (t) => {
  it("stops at a damaged row, and neither guesses nor changes anything", async () => {
    const store = new PostgresDeletionStore(t.database, new TestLedger().append());
    const orderId = "damaged";
    await store.createActiveOrder(orderId);
    await store.registerPromotion({ orderId, generation: 1, promotionId: "p", finalKey: `orders/${orderId}/a.png` });
    await store.declareExternalCopies({ orderId, copies: [{ copyId: "damaged-1", kind: "ai_vendor" }] });
    for (const table of ["order_fences", "media_promotions", "external_copies"]) await t.sql.query(`alter table ${table} disable trigger user`);
    await t.sql.query("alter table media_promotions drop constraint media_promotions_registered_check");
    await t.sql.query("alter table external_copies drop constraint external_copies_confirmed_check");
    await t.sql.query("update media_promotions set registered_at = null");
    await t.sql.query("update external_copies set confirmed_at = now(), confirmed_by = 'v'");
    const refused = (rule: string) => ({ message: `A stored row breaks ${rule}` });
    for (const call of [
      () => store.listPromotions(orderId),
      () => store.registerPromotion({ orderId, generation: 1, promotionId: "p", finalKey: `orders/${orderId}/a.png` }),
    ]) {
      await expect(call()).rejects.toMatchObject(refused("media_promotions_registered_check"));
    }
    for (const call of [
      () => store.listExternalCopies(orderId),
      () => store.authorizeExternalCopy({ orderId, generation: 1, copyId: "damaged-1", kind: "ai_vendor" }),
      () => store.authorizeExternalCopy({ orderId, generation: 1, copyId: "damaged-1", kind: "print_vendor" }),
      () => store.beginDeletion({ orderId, horizonMs: 1 }),
    ]) {
      await expect(call()).rejects.toMatchObject(refused("external_copies_confirmed_check"));
    }
    expect(await store.getOrder(orderId)).toMatchObject({ deletionState: "ACTIVE", orderGeneration: 1 });

    // JavaScript would take a horizon of `infinity` for one that has passed.
    await store.createActiveOrder("endless");
    await store.beginDeletion({ orderId: "endless", horizonMs: 1 });
    await t.sql.query("alter table order_fences drop constraint order_fences_times_check");
    await t.sql.query("update order_fences set horizon_expires_at = 'infinity', external_copies_closed_at = 'infinity' where order_id = 'endless'");
    for (const call of [
      () => store.getOrder("endless"),
      () => store.beginSweep({ orderId: "endless", kind: "first" }),
      () => store.listExternalCopies("endless"),
    ]) {
      await expect(call()).rejects.toThrow("A stored time is not a usable timestamp");
    }

    // The answer of the ledger, which the step after it relies on.
    await store.createActiveOrder("answer");
    await store.beginDeletion({ orderId: "answer", horizonMs: 1 });
    await t.sql.query("alter table delete_orders drop constraint delete_orders_hash_check");
    await t.sql.query("insert into delete_orders values ('answer', 2, 1, 'none', now())");
    for (const call of [() => store.markDurableDeleteRecorded("answer"), () => store.recordDurableDeleteOrder("answer", 2)]) {
      await expect(call()).rejects.toMatchObject(refused("delete_orders_hash_check"));
    }
    expect(await store.getOrder("answer")).toMatchObject({ durableDeleteRecorded: false });
  });
});
