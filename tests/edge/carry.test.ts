import { beforeEach, describe, expect, it } from "vitest";
import {
  buildEdgeContent,
  carryRestrictions,
  edgeShardsAt,
  mergeShards,
  type EdgeContent,
  type EdgeWarnings,
  type LedgerReinstatement,
} from "../../src/edge/content.js";
import { createEdgeRefDeriver, type EdgeRefDeriver } from "../../src/edge/refs.js";
import { memoryRollbackStore, replayCard, type EdgeIdentity, type EdgeShard } from "../../src/edge/verifier.js";
import { edition, refs, snapshot, T0, type TestSnapshot } from "./ledger.js";
import { personalized, PREVIEW } from "./world.js";

const WITHDRAWN = { status: "withdrawn", scope: "edition" };
const WITHDRAWN_COPY = { status: "withdrawn", scope: "copy" };
const EDITION_OFF = { status: "unavailable", reason: "edition_unavailable" };
const UNKNOWN = { status: "unavailable", reason: "unknown_edition" };
const ACTIVE = { status: "active" };

const copy = (copyId: string, by = refs): EdgeIdentity => ({ kind: "physical_copy", copyRef: by.copyRef(copyId) });

/** A witnessed reinstatement of edition `beta`, unless told otherwise. */
const lift = (commitSeq: number, over: object = {}) =>
  ({ kind: "edition", editionId: "beta", opId: "op-1", commitSeq, witnessed: true, ...over }) as LedgerReinstatement;

/** What the next publication reads back: the bytes of all shards. */
const readBack = (content: EdgeContent): EdgeContent =>
  mergeShards(edgeShardsAt(content, 1).map(({ body }) => JSON.parse(Buffer.from(body).toString()) as EdgeShard));

/** One publication after another, without the publisher: each starts from what the last one made public. */
class Manifest {
  seq = 10;
  constructor(public content: EdgeContent) {}

  static first(over: Partial<TestSnapshot> = {}): Manifest {
    return new Manifest(readBack(buildEdgeContent({ readAtMs: T0, ...snapshot(over) }, [refs])));
  }

  /** The next ledger position, unless `over` has another. Returns the warnings. */
  next(over: Partial<TestSnapshot> = {}, keys: readonly EdgeRefDeriver[] = [refs]): EdgeWarnings {
    const ledger = { readAtMs: T0, ...snapshot({ seq: this.seq + 1, ...over }) };
    const warnings: EdgeWarnings = {};
    const at = { published: { epoch: 1, seq: this.seq }, snapshot: ledger, refs: keys };
    this.content = readBack(carryRestrictions(buildEdgeContent(ledger, keys, warnings), this.content, at, warnings));
    this.seq = ledger.seq;
    return warnings;
  }

  /** What a player answers with this manifest. */
  scan(editionId: string, identity: EdgeIdentity = PREVIEW) {
    const [only] = edgeShardsAt(this.content, 0);
    const head = {
      v: 2 as const,
      generation: 1,
      ledger_epoch: 1,
      ledger_seq: this.seq,
      issued_at: new Date(T0).toISOString(),
      expires_at: new Date(T0 + 600_000).toISOString(),
      max_stale_s: 60,
      shard_bits: 0,
      shards: [only!.sha256],
    };
    const verified = { verifiedAtMs: T0, verifiedAtElapsedMs: 0, clockOffsetMs: 0 };
    return replayCard(
      { editionId, head, digest: "d", shard: only!.shard, ...verified },
      { identity, keys: {}, rollback: memoryRollbackStore(), now: () => T0, elapsedMs: () => 0 },
    );
  }
}

describe("restrictions carried from the published manifest", () => {
  /** Published: `beta` is withdrawn, and so are copy-1 and the copy of a deleted order, both of `alpha`. */
  const restricted: Partial<TestSnapshot> = {
    withdrawnEditionIds: ["beta"],
    withdrawnCopies: [{ copyId: "copy-1", editionId: "alpha" }],
    deletedOrders: [{ orderId: "ord-7", editionId: "alpha", copyIds: ["copy-7"] }],
  };
  /** Edition beta, copy-1, and the order with its copy and that copy's mark. */
  const ALL = 5;
  const order = personalized({ copyRef: refs.copyRef("copy-2"), orderRef: refs.orderRef("ord-7") });
  let m: Manifest;
  beforeEach(() => {
    m = Manifest.first(restricted);
  });

  async function expectAllRestricted() {
    expect(await m.scan("beta")).toEqual(WITHDRAWN);
    expect(await m.scan("alpha", copy("copy-1"))).toEqual(WITHDRAWN_COPY);
    expect(await m.scan("alpha", copy("copy-7"))).toEqual(WITHDRAWN_COPY);
    expect(await m.scan("alpha", order)).toEqual(WITHDRAWN_COPY);
  }

  describe("the ledger row is gone", () => {
    it("everything stays withdrawn, in every later generation, and nothing else is", async () => {
      for (let generation = 2; generation <= 4; generation++) {
        expect(m.next()).toEqual({ restriction_kept: ALL });
        await expectAllRestricted();
        expect(await m.scan("alpha", copy("copy-2"))).toMatchObject(ACTIVE);
      }
    });

    it("also when the ledger no longer mentions the edition at all", async () => {
      expect(m.next({ activeEditions: [edition("gift")] })).toEqual({ restriction_kept: ALL });
      expect(await m.scan("beta")).toEqual(WITHDRAWN);
      expect(await m.scan("alpha")).toEqual(UNKNOWN);
      // Its copies are still known when the edition returns.
      m.next();
      await expectAllRestricted();
    });

    it("a new restriction is added to the old ones", async () => {
      const more = { withdrawnCopies: [{ copyId: "copy-3", editionId: "alpha" }] };
      expect(m.next({ withdrawnEditionIds: ["gift"], ...more })).toEqual({ restriction_kept: ALL });
      await expectAllRestricted();
      expect(await m.scan("alpha", copy("copy-3"))).toEqual(WITHDRAWN_COPY);
      expect(await m.scan("gift")).toEqual(WITHDRAWN);
    });

    it("a row that is still there is not reported as kept", async () => {
      expect(m.next(restricted)).toEqual({});
      await expectAllRestricted();
    });
  });

  describe("the edition or copy comes back as active", () => {
    it("a new grant alone lifts nothing", async () => {
      const activeEditions = [edition("alpha"), edition("beta", { publicationRev: 2, releaseEpoch: 2 })];
      expect(m.next({ activeEditions })).toEqual({ restriction_kept: ALL });
      await expectAllRestricted();
    });

    it("a newer witnessed reinstatement lifts exactly its own edition, for good", async () => {
      expect(m.next({ reinstatements: [lift(11)] })).toEqual({ restriction_kept: ALL - 1 });
      expect(await m.scan("beta")).toMatchObject(ACTIVE);
      expect(await m.scan("alpha", copy("copy-1"))).toEqual(WITHDRAWN_COPY);
      m.next();
      expect(await m.scan("beta")).toMatchObject(ACTIVE);
    });

    it("a newer witnessed reinstatement lifts exactly its own copy", async () => {
      const reinstatements = [lift(11, { kind: "copy", editionId: "alpha", copyId: "copy-1" })];
      expect(m.next({ reinstatements })).toEqual({ restriction_kept: ALL - 1 });
      expect(await m.scan("alpha", copy("copy-1"))).toMatchObject(ACTIVE);
      expect(await m.scan("alpha", copy("copy-7"))).toEqual(WITHDRAWN_COPY);
      expect(await m.scan("beta")).toEqual(WITHDRAWN);
    });

    it.each([
      ["without a witness", lift(11, { witnessed: false })],
      ["from the future", lift(12)],
      ["no newer than the published position", lift(10)],
      ["with a blank operation", lift(11, { opId: " " })],
      ["of an order", lift(11, { kind: "order" })],
    ])("a reinstatement %s lifts nothing and is reported", async (_, row) => {
      expect(m.next({ reinstatements: [row] })).toEqual({ restriction_kept: ALL, reinstatement_rejected: 1 });
      await expectAllRestricted();
    });

    it("a reinstatement of something else lifts nothing", async () => {
      const reinstatements = [lift(11, { editionId: "alpha" }), lift(11, { kind: "copy", copyId: "copy-1" })];
      expect(m.next({ reinstatements })).toEqual({ restriction_kept: ALL });
      await expectAllRestricted();
    });

    it("a restriction in the same snapshot beats the reinstatement", async () => {
      const reinstatements = [lift(11), lift(11, { kind: "copy", editionId: "alpha", copyId: "copy-1" })];
      m.next({ ...restricted, reinstatements });
      await expectAllRestricted();
    });

    it("nothing lifts a deleted order or its copies", async () => {
      const copies = ["copy-7", "ord-7"].map((copyId) => lift(11, { kind: "copy", editionId: "alpha", copyId }));
      const reinstatements = [...copies, lift(11, { editionId: "alpha" })];
      expect(m.next({ reinstatements })).toEqual({ restriction_kept: ALL });
      await expectAllRestricted();
    });

    it("an old reinstatement is reported only while something waits for it", () => {
      const old = [10, 10, 10].map((seq, i) =>
        i === 0 ? lift(seq) : lift(seq, { kind: "copy", editionId: "alpha", copyId: i === 1 ? "copy-1" : "copy-7" }),
      );
      // Not for copy-7: nothing can lift that one.
      expect(m.next({ reinstatements: old })).toEqual({ restriction_kept: ALL, reinstatement_rejected: 2 });
      expect(m.next({ ...restricted, reinstatements: old })).toEqual({});
    });
  });

  describe("an empty published manifest", () => {
    const empty = () => new Manifest(mergeShards([]));

    it("adds nothing and refuses nothing, and what the ledger restricts is restricted", async () => {
      m = empty();
      expect(m.next()).toEqual({});
      expect(await m.scan("beta")).toMatchObject(ACTIVE);
      m = empty();
      expect(m.next(restricted)).toEqual({});
      await expectAllRestricted();
      expect(await m.scan("alpha", copy("copy-2"))).toMatchObject(ACTIVE);
    });

    it("at the same ledger position it lets no grant in", async () => {
      m = empty();
      expect(m.next({ seq: 10 })).toEqual({ grant_held_back: 3 });
      expect(await m.scan("alpha")).toEqual(UNKNOWN);
    });
  });

  describe("at an unchanged ledger position", () => {
    it("a restriction goes out, and no grant grows", async () => {
      m = Manifest.first({ activeEditions: [edition("alpha"), edition("beta"), edition("gift")] });
      const same = [edition("beta"), edition("gift")];
      const activeEditions = [edition("alpha", { publicationRev: 2 }), ...same, edition("new")];
      expect(m.next({ seq: 10, activeEditions, withdrawnEditionIds: ["beta"] })).toEqual({ grant_held_back: 2 });
      expect(await m.scan("beta")).toEqual(WITHDRAWN);
      expect(await m.scan("new")).toEqual(UNKNOWN);
      expect(await m.scan("alpha")).toMatchObject({ status: "active", edition: { publication_rev: 1 } });
      expect(m.next({ activeEditions })).toEqual({ restriction_kept: 1 });
      expect(await m.scan("new")).toMatchObject(ACTIVE);
      expect(await m.scan("alpha")).toMatchObject({ status: "active", edition: { publication_rev: 2 } });
    });

    it("a new epoch is a new position, also with the same sequence", async () => {
      m = Manifest.first();
      expect(m.next({ epoch: 2, seq: 10, activeEditions: [edition("new")] })).toEqual({});
      expect(await m.scan("new")).toMatchObject(ACTIVE);
    });

    it("an edition can start to need an entitlement, and cannot stop", async () => {
      m = Manifest.first();
      const generic = (genericPublic: boolean) => ({ seq: 10, activeEditions: [edition("alpha", { genericPublic })] });
      expect(m.next(generic(false))).toEqual({});
      expect(await m.scan("alpha")).toEqual({ status: "unavailable", reason: "identity_required" });
      expect(m.next(generic(true))).toEqual({ grant_held_back: 1 });
      expect(await m.scan("alpha")).toEqual({ status: "unavailable", reason: "identity_required" });
    });
  });

  describe("a row that nobody could read", () => {
    const bad = { withdrawnCopies: [{ copyId: "copy 9", editionId: "beta" }] };
    beforeEach(() => {
      m = Manifest.first(bad);
    });

    it("keeps its edition off when it is gone, also after a reinstatement of the edition", async () => {
      expect(m.next()).toEqual({ restriction_kept: 1 });
      expect(await m.scan("beta")).toEqual(EDITION_OFF);
      expect(m.next({ reinstatements: [lift(12)] })).toEqual({ reinstatement_rejected: 1 });
      expect(await m.scan("beta")).toEqual(EDITION_OFF);
      const other = lift(13, { kind: "rows_repaired", editionId: "alpha" });
      expect(m.next({ reinstatements: [lift(13), other] })).toEqual({ reinstatement_rejected: 1 });
      expect(await m.scan("beta")).toEqual(EDITION_OFF);
      const old = lift(13, { kind: "rows_repaired" });
      expect(m.next({ reinstatements: [old] })).toEqual({ restriction_kept: 1, reinstatement_rejected: 1 });
      expect(await m.scan("beta")).toEqual(EDITION_OFF);
    });

    it("needs both: the rows repaired and the edition reinstated", async () => {
      const repaired = lift(11, { kind: "rows_repaired" });
      expect(m.next({ reinstatements: [repaired] })).toEqual({ restriction_kept: 1 });
      expect(await m.scan("beta")).toEqual(EDITION_OFF);
      expect(m.next({ reinstatements: [lift(12)] })).toEqual({});
      expect(await m.scan("beta")).toMatchObject(ACTIVE);
    });

    it("counts as repaired only when no bad row is left", async () => {
      m.next({ ...bad, reinstatements: [lift(11), lift(11, { kind: "rows_repaired" })] });
      expect(m.next({ reinstatements: [lift(12)] })).toEqual({ reinstatement_rejected: 1 });
      expect(await m.scan("beta")).toEqual(EDITION_OFF);
    });
  });

  describe("no ref key at all", () => {
    const { withdrawnCopies, deletedOrders } = restricted;
    const rows = { withdrawnCopies, deletedOrders };
    beforeEach(() => {
      m = Manifest.first();
    });

    it("refuses new restrictions instead of dropping them, over twelve manifests", async () => {
      const before = m.content;
      expect(() => m.next(rows, [])).toThrow(expect.objectContaining({ code: "ref_key_unknown" }));
      expect([m.content, m.seq]).toEqual([before, 10]);
      // The key is back. From then on the restrictions hold, also after their rows are gone.
      expect(m.next(rows)).toEqual({});
      for (let generation = 3; generation <= 12; generation++) {
        expect(m.next()).toEqual({ restriction_kept: ALL - 1 });
        expect(await m.scan("alpha", copy("copy-1"))).toEqual(WITHDRAWN_COPY);
        expect(await m.scan("alpha", copy("copy-7"))).toEqual(WITHDRAWN_COPY);
        expect(await m.scan("alpha", order)).toEqual(WITHDRAWN_COPY);
        expect(await m.scan("alpha", copy("copy-2"))).toMatchObject(ACTIVE);
      }
    });

    it("refuses at both steps, also when there is nothing to restrict", () => {
      const ledger = { readAtMs: T0, ...snapshot({ seq: 11 }) };
      const at = { published: { epoch: 1, seq: 10 }, snapshot: ledger, refs: [] };
      expect(() => buildEdgeContent(ledger, [])).toThrow("ref_key_unknown");
      expect(() => carryRestrictions(buildEdgeContent(ledger, [refs]), m.content, at)).toThrow("ref_key_unknown");
    });

    // The types forbid it, but settings can be read by plain JavaScript or through a cast.
    const REFUSED = expect.objectContaining({ name: "EdgePublishRefusedError", code: "ref_key_unknown" });
    const noList = [undefined, null];

    it.each(noList)("building refuses when the list of keys is %s", (missing) => {
      const ledger = { readAtMs: T0, ...snapshot({ seq: 11 }) };
      expect(() => buildEdgeContent(ledger, missing as unknown as EdgeRefDeriver[])).toThrow(REFUSED);
    });

    it.each(noList)("carrying over refuses when the list of keys is %s", (missing) => {
      const ledger = { readAtMs: T0, ...snapshot({ seq: 11 }) };
      const at = { published: { epoch: 1, seq: 10 }, snapshot: ledger, refs: missing as unknown as EdgeRefDeriver[] };
      expect(() => carryRestrictions(buildEdgeContent(ledger, [refs]), m.content, at)).toThrow(REFUSED);
    });
  });

  describe("a changed ref key", () => {
    const newRefs = createEdgeRefDeriver("n".repeat(40));
    const both = [newRefs, refs];
    const row = { withdrawnCopies: [{ copyId: "c", editionId: "beta" }] };
    beforeEach(() => {
      m = Manifest.first(row);
    });

    it("refuses to publish without the old key, unless nothing was published under it", () => {
      expect(() => m.next(row, [newRefs])).toThrow("ref_key_unknown");
      m = Manifest.first({ withdrawnEditionIds: ["beta"] });
      expect(m.next({}, [newRefs])).toEqual({ restriction_kept: 1 });
    });

    it("a copy whose row is there is withdrawn under both keys, and later under the new one", async () => {
      expect(m.next(row, both)).toEqual({});
      expect(await m.scan("beta", copy("c"))).toEqual(WITHDRAWN_COPY);
      expect(await m.scan("beta", copy("c", newRefs))).toEqual(WITHDRAWN_COPY);
      // The row is gone, but its new name was published in time.
      expect(m.next({}, [newRefs])).toEqual({ restriction_kept: 1 });
      expect(await m.scan("beta", copy("c", newRefs))).toEqual(WITHDRAWN_COPY);
      expect(await m.scan("beta", copy("d", newRefs))).toMatchObject(ACTIVE);
    });

    it("a copy whose row is gone turns its edition off, also when the old key is retired", async () => {
      expect(m.next({}, both)).toEqual({ restriction_kept: 1, restriction_unmatched: 1 });
      for (const keys of [both, [newRefs], [newRefs]]) {
        const { restriction_unmatched, reinstatement_rejected } = m.next({ reinstatements: [lift(m.seq + 1)] }, keys);
        expect({ restriction_unmatched, reinstatement_rejected }).toEqual({
          restriction_unmatched: 1,
          reinstatement_rejected: 1,
        });
        expect(await m.scan("beta", copy("c", newRefs))).toEqual(EDITION_OFF);
      }
      expect(await m.scan("alpha", copy("x", newRefs))).toMatchObject(ACTIVE);
    });

    it("an edition that has just been turned off is not reported as a held back grant too", async () => {
      const activeEditions = [edition("beta", { publicationRev: 2 })];
      expect(m.next({ seq: 10, activeEditions }, both)).toEqual({ restriction_kept: 1, restriction_unmatched: 1 });
      expect(await m.scan("beta")).toEqual(EDITION_OFF);
    });

    it("the row resolves it and keeps the copy withdrawn", async () => {
      m.next({}, both);
      expect(m.next({ ...row, reinstatements: [lift(12)] }, both)).toEqual({});
      expect(await m.scan("beta", copy("d", newRefs))).toMatchObject(ACTIVE);
      expect(await m.scan("beta", copy("c", newRefs))).toEqual(WITHDRAWN_COPY);
    });

    it("a reinstatement of the copy resolves it and lets the copy play", async () => {
      m.next({}, both);
      const reinstatements = [lift(12), lift(12, { kind: "copy", copyId: "c" })];
      expect(m.next({ reinstatements }, both)).toEqual({});
      expect(await m.scan("beta", copy("c", newRefs))).toMatchObject(ACTIVE);
    });
  });

  it("changes neither of its inputs", () => {
    // A copy of the same edition in both, so that the two lists have to be joined.
    const withdrawnCopies = [{ copyId: "copy-3", editionId: "alpha" }];
    const ledger = { readAtMs: T0, ...snapshot({ seq: 11, withdrawnCopies }) };
    const next = buildEdgeContent(ledger, [refs]);
    const before = structuredClone([next, m.content]);
    carryRestrictions(next, m.content, { published: { epoch: 1, seq: 10 }, snapshot: ledger, refs: [refs] });
    expect([next, m.content]).toEqual(before);
  });
});
