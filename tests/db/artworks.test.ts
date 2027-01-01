import { beforeAll, expect, it } from "vitest";
import { PostgresArtworkStore } from "../../src/db/index.js";
import { insert, seedOrder, seedPrintable, sha256, startDeletion, uid, type Row } from "./fixtures.js";
import { describeWithDatabase, expectRefused, twoConnections } from "./support.js";

describeWithDatabase("print_artworks", (t) => {
  let store: PostgresArtworkStore;
  beforeAll(() => void (store = new PostgresArtworkStore(t.database)));

  /** An order with one card, which is on unless `status` says otherwise. */
  async function card(status = "active") {
    const { job } = await seedPrintable(t.sql);
    const copyId = job.items[0]!.copyId;
    if (status !== "active") await t.sql.query("update card_entitlements set status = $2 where copy_id = $1", [copyId, status]);
    return { copyId, orderId: job.orderId };
  }
  const row = ({ copyId, orderId }: { copyId: string; orderId: string }, over: Row = {}): Row => ({
    copy_id: copyId, order_id: orderId, order_generation: 1, revision: 1, content_sha256: sha256(uid("file")), recipe: sha256("recipe"), placement: {}, ...over,
  });
  const add = (values: Row) => insert(t.sql, "print_artworks", values);

  it("takes artwork for an active card of this order and generation only", async () => {
    const one = await card();
    await add(row(one));
    for (const status of ["pending_durable", "withdrawn"]) await expectRefused(add(row(await card(status))), "print_artworks_card_ineligible");
    await expectRefused(add(row({ ...one, orderId: await seedOrder(t.sql) }, { revision: 2 })), "print_artworks_card_ineligible");
    await expectRefused(add(row(one, { revision: 2, order_generation: 2 })), "order_not_active");
  });

  it("takes none for an edition that is withdrawn, and waits for a withdrawal that is not committed", async () => {
    const edition = "(select edition_id from card_entitlements where copy_id = $1)";
    const one = await card();
    await t.sql.query(`update edition_pointers set status = 'withdrawn' where edition_id = ${edition}`, [one.copyId]);
    await expectRefused(add(row(one)), "print_artworks_edition_restricted");
    for (const [text, refusal] of [
      [`update edition_pointers set status = 'withdrawn' where edition_id = ${edition}`, "print_artworks_edition_restricted"],
      ["update card_entitlements set status = 'withdrawn' where copy_id = $1", "print_artworks_card_ineligible"],
    ] as const) {
      const next = await card();
      await twoConnections(t, async (withdrawing, drawing, waits) => {
        await withdrawing.query(text, [next.copyId]);
        const refused = expectRefused(insert(drawing, "print_artworks", row(next)), refusal);
        await waits(drawing);
        await withdrawing.query("commit");
        await refused;
      });
    }
  });

  it("takes none once the deletion of the order began, and keeps what is there unchanged", async () => {
    const one = await card();
    await add(row(one));
    await expect(t.sql.query("update print_artworks set revision = 2 where copy_id = $1", [one.copyId])).rejects.toThrow();
    await expect(t.sql.query("delete from print_artworks where copy_id = $1", [one.copyId])).rejects.toThrow();
    await startDeletion(t.sql, one.orderId);
    await expectRefused(add(row(one, { revision: 2 })), "order_not_active");
  });

  it("numbers the revisions without a gap, and keeps a file to one card", async () => {
    const one = await card();
    await expectRefused(add(row(one, { revision: 2 })), "print_artworks_revision_order");
    const first = row(one);
    await add(first);
    await expectRefused(add(row(one, { revision: 3 })), "print_artworks_revision_order");
    await expectRefused(add(row(one)), "print_artworks_copy_id_revision_pk");
    await expectRefused(add(row(await card(), { content_sha256: first["content_sha256"] })), "print_artworks_content_key");
    await expectRefused(add(row(one, { revision: 0 })), "print_artworks_revision_check");
  });

  it("sets the time itself", async () => {
    const one = await card();
    await add(row(one, { created_at: "2001-01-01" }));
    const { rows } = await t.sql.query("select created_at > now() - interval '1 minute' as ok from print_artworks where copy_id = $1", [one.copyId]);
    expect(rows).toEqual([{ ok: true }]);
  });

  it("returns the artwork of whoever was first, and the card of a file", async () => {
    const one = await card();
    const placement = { printArea: "front", orientation: "landscape" as const, criticalRegions: [{ kind: "qr" as const, box: { x: 0.1, y: 0.2, width: 1 / 3, height: 0.4 } }] };
    const mine = { ...one, orderGeneration: 1, recipe: sha256("recipe"), revision: 1, contentSha256: sha256(uid("file")), placement };
    const answers = await Promise.all([store.record(mine), store.record({ ...mine, contentSha256: sha256(uid("file")) })]);
    expect(answers[1]).toEqual(answers[0]);
    expect(answers[0]!.placement).toEqual(placement);
    const file = { orderId: one.orderId, orderGeneration: 1, contentSha256: answers[0]!.contentSha256 };
    expect(await store.cardOf(file)).toMatchObject({ copyId: one.copyId });
    for (const over of [{ orderId: "ord_other" }, { orderGeneration: 2 }, { contentSha256: sha256("other") }]) expect(await store.cardOf({ ...file, ...over })).toBeNull();
  });
});
