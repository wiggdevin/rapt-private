import { beforeAll, beforeEach, expect, it, vi } from "vitest";
import { createCardKeys } from "../../src/cards/keys.js";
import { sql } from "drizzle-orm";
import { PostgresCardStore, PostgresCardWithdrawals } from "../../src/db/index.js";
import { paymentStands } from "../../src/db/order-steps.js";
import { cardJobs } from "../../src/worker/cards.js";
import { describeError } from "../../src/worker/jobs.js";
import { JobFailure, type Job } from "../../src/worker/runner.js";
import { insert, lineRow, pay, recipientRow, seedOrder, seedSku, seedUser, sha256, uid } from "../db/fixtures.js";
import { describeWithDatabase } from "../db/support.js";

const QUIET = new AbortController().signal;
const keys = createCardKeys(Buffer.alloc(32, 7));

describeWithDatabase("withdrawn cards in the ledger", (t) => {
  let store: PostgresCardStore;
  let entries: Map<string, { ledgerSeq: number; headHash: string }>;
  let calls: string[];
  let before: (copyId: string) => Promise<unknown> | void;
  const q = async (text: string, ...values: unknown[]) => (await t.sql.query(text, values)).rows;
  beforeAll(() => { store = new PostgresCardStore(t.database, Buffer.alloc(32, 1)); });
  let seq = 0; // of the whole file, as the rows stay
  beforeEach(() => {
    entries = new Map();
    calls = [];
    before = () => undefined;
  });

  /** As the coordinator: one entry for each card and round. */
  const withdrawals = async (copyId: string, round: number) => {
    const name = `${copyId} ${round}`;
    calls.push(name);
    await before(copyId);
    if (!entries.has(name)) entries.set(name, { ledgerSeq: ++seq, headHash: sha256(name) });
    return entries.get(name)!;
  };
  const jobs = (forMs = 60_000, append = withdrawals) => cardJobs(
    { database: t.database, store, emailHmacKey: Buffer.alloc(32, 1) }, { keys, ledger: { record: async () => {} }, withdrawals: append }, { forMs, callTimeoutMs: 200 }, describeError);
  const run = async (name = "cards-withdraw", signal = QUIET, append = withdrawals) => (jobs(60_000, append).find((job) => job.name === name) as Job).run(signal);
  const failure = async (running: Promise<unknown>) => {
    const error = await running.then(() => null, (thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(JobFailure);
    return (error as JobFailure).facts;
  };
  const copiesOf = async (id: string) => (await q("select copy_id from card_entitlements where order_id = $1 order by copy_id", id)).map((row) => row.copy_id as string);
  const kept = (id: string) => q("select w.copy_id, w.round from card_withdrawals w join card_entitlements c using (copy_id) where c.order_id = $1 order by 1, 2", id);
  const hold = (row: object) => insert(t.sql, "payment_restrictions", { event_id: uid("evt"), hold: "refund", ...row });

  async function order({ quantity = 1, on = true } = {}) {
    const id = await seedOrder(t.sql);
    const { sku, editionId } = await seedSku(t.sql);
    await insert(t.sql, "edition_pointers", {
      edition_id: editionId, design_id: uid("design"), bundle_sha256: sha256(editionId), bundle_url: "https://cdn.example.test/bundle", min_shell_version: "1.0.0",
    });
    await insert(t.sql, "order_items", await lineRow(t.sql, id, { quantity, sku, edition_id: editionId }));
    await insert(t.sql, "order_recipients", recipientRow(id));
    const payment = await pay(t.sql, id);
    await run("cards-make");
    if (on) await run("cards-switch-on");
    return { id, payment, copies: await copiesOf(id) };
  }

  it("records the cards of a restricted payment once, by its intent or its charge, and no others", async () => {
    const untouched = await order({ quantity: 2 });
    const refunded = await order({ quantity: 2 });
    const disputed = await order();
    expect(await run()).toBeNull();
    await hold({ stripe_payment_intent_id: refunded.payment.intent });
    await hold({ stripe_charge_id: disputed.payment.charge, hold: "inquiry" });
    expect(await run()).toEqual({ orders: 2, cards: 3 });
    expect(calls).toEqual([...refunded.copies, ...disputed.copies].map((copy) => `${copy} 1`));
    for (const { id, copies } of [refunded, disputed]) expect(await kept(id)).toEqual(copies.map((copy_id) => ({ copy_id, round: 1 })));
    expect(await q("select ledger_seq::int as \"ledgerSeq\", head_hash as \"headHash\" from card_withdrawals where copy_id = $1", disputed.copies[0])).toEqual([entries.get(`${disputed.copies[0]} 1`)]);
    await hold({ stripe_payment_intent_id: refunded.payment.intent }); // another event about the same payment
    expect(await run()).toBeNull();
    expect(await kept(untouched.id)).toEqual([]);
  });

  it("records cards that were never on, because their grant may be in the ledger already", async () => {
    const one = await order({ on: false });
    await hold({ stripe_payment_intent_id: one.payment.intent });
    expect(await run("cards-switch-on")).toBeNull();
    expect(await run()).toEqual({ orders: 1, cards: 1 });
  });

  it("records a card that was taken off by itself, and again in a new round after an owner brought it back", async () => {
    const { id, copies: [first, second] } = await order({ quantity: 2 });
    const status = (next: string) => q("update card_entitlements set status = $2 where copy_id = $1", first, next);
    await status("withdrawn");
    expect(await run()).toEqual({ orders: 1, cards: 1 });
    await status("withdrawn"); // the same withdrawal still
    expect(await run()).toBeNull();
    const owner = await seedUser(t.sql, "owner");
    await q("begin");
    await insert(t.sql, "reinstatements", { id: uid("rst"), subject_kind: "copy", subject_id: first, decided_by: owner, decision_ref: "review:1" });
    await status("active");
    await q("commit");
    expect(await run()).toBeNull();
    await status("pending_durable");
    expect(await run()).toEqual({ orders: 1, cards: 1 });
    expect(await kept(id)).toEqual([{ copy_id: first, round: 1 }, { copy_id: first, round: 2 }]);
    expect(calls).not.toContain(`${second} 1`);
  });

  it("records the cards of every order that may no longer play, and of no other", async () => {
    type Payment = Awaited<ReturnType<typeof order>>["payment"];
    const amount = async (id: string) => Number((await q("select amount_cents from payments where order_id = $1", id))[0]!.amount_cents);
    const byIntent = ({ intent }: Payment) => ({ stripe_payment_intent_id: intent });
    const byCharge = ({ charge }: Payment) => ({ stripe_charge_id: charge });
    const pending = (row: object) => insert(t.sql, "pending_restrictions", { event_id: uid("evt"), hold: "dispute", ...row });
    const refund = (cents: number, row: object) => insert(t.sql, "refunds", { stripe_refund_id: uid("re"), occurred_at: new Date(), amount_cents: cents, currency: "USD", status: "succeeded", ...row });
    const total = (cents: number, fully: boolean, row: object) => insert(t.sql, "refund_totals", { event_id: uid("evt"), charged_cents: 1_000_000, refunded_cents: cents, currency: "USD", fully_refunded: fully, ...row });
    const dispute = (status: string, row: object) => insert(t.sql, "disputes", { stripe_dispute_id: uid("dp"), status, amount_cents: 1, currency: "USD", reason: "fraudulent", occurred_at: new Date(), ...row });
    const status = async (id: string, next: string) => {
      await q("set session_replication_role = replica");
      try { await q("update orders set status = $2 where id = $1", id, next); } finally { await q("set session_replication_role = origin"); }
    };
    const ways: Record<string, [off: boolean, (id: string, payment: Payment, paid: number) => Promise<unknown>]> = {
      "pending by intent": [true, (_, p) => pending(byIntent(p))],
      "pending by charge": [true, (_, p) => pending(byCharge(p))],
      "lost dispute by intent": [true, (_, p) => dispute("lost", byIntent(p))],
      "lost dispute by charge": [true, (_, p) => dispute("lost", byCharge(p))],
      "won dispute": [false, (_, p) => dispute("won", byIntent(p))],
      "all refunded": [true, (_, p) => total(1, true, byIntent(p))],
      "total of refunds": [true, (_, p, paid) => total(paid, false, byCharge(p))],
      "part of the total": [false, (_, p, paid) => total(paid - 1, false, byCharge(p))],
      "two refunds": [true, async (_, p, paid) => { await refund(1, byIntent(p)); await refund(paid - 1, { ...byIntent(p), ...byCharge(p) }); }],
      "one refund of a part, by both ids": [false, (_, p, paid) => refund(paid - 1, { ...byIntent(p), ...byCharge(p) })],
      "a refund that failed": [false, (_, p, paid) => refund(paid, { ...byIntent(p), status: "failed" })],
      canceled: [true, (id) => status(id, "canceled")],
      refunded: [true, (id) => status(id, "refunded")],
      nothing: [false, async () => undefined],
    };
    const made: { name: string; off: boolean; id: string; copies: string[] }[] = [];
    for (const [name, [off, happen]] of Object.entries(ways)) {
      const { id, payment, copies } = await order();
      await happen(id, payment, await amount(id));
      made.push({ name, off, id, copies });
      const { rows: [answer] } = await t.database.db.execute<{ stands: boolean }>(sql`select ${paymentStands} as stands from orders o where o.id = ${id}`);
      expect(answer!.stands, name).toBe(!off); // the rule that keeps the cards from playing
      expect(await new PostgresCardWithdrawals(t.database).due({ only: id }), name).toEqual(off ? [id] : []);
    }
    const off = made.filter((one) => one.off);
    expect(await run()).toEqual({ orders: off.length, cards: off.length });
    expect(calls.sort()).toEqual(off.map(({ copies }) => `${copies[0]} 1`).sort());
  });

  it("goes on past a card that the ledger refuses, and takes a large order in parts", async () => {
    const large = await order({ quantity: 60 });
    const small = await order();
    for (const { payment } of [large, small]) await hold({ stripe_payment_intent_id: payment.intent });
    const refused = large.copies.slice(2, 5);
    before = (copyId) => { if (refused.includes(copyId)) throw new Error("gone"); };
    expect(await failure(run())).toMatchObject({
      failure: "orders_failed", orders: 1, cards: 1, failed: [{ orderId: large.id, failure: "port_failed", recorded: 47, failedCards: refused }],
    });
    expect(await kept(large.id)).toHaveLength(47);

    // One worker for more than one run, as it is in reality. It asks for the refused ones last.
    const [worker] = jobs().filter(({ name }) => name === "cards-withdraw");
    const again = await order({ quantity: 60 });
    await hold({ stripe_payment_intent_id: again.payment.intent });
    const bad = again.copies.slice(0, 50);
    before = (copyId) => { if (bad.includes(copyId) || refused.includes(copyId)) throw new Error("gone"); };
    await failure(worker!.run(QUIET));
    expect(await kept(again.id)).toHaveLength(0);
    await failure(worker!.run(QUIET));
    expect(await kept(again.id)).toHaveLength(10);
    before = () => undefined;
    calls = [];
    await worker!.run(QUIET);
    await worker!.run(QUIET);
    expect(await kept(again.id)).toHaveLength(60);
    expect(await kept(large.id)).toHaveLength(60);
    expect(new Set(calls).size).toBe(calls.length);
  });

  it("stops with the run, and when its time is over", async () => {
    const stopped = await order({ quantity: 3 });
    await hold({ stripe_payment_intent_id: stopped.payment.intent });
    const stop = new AbortController();
    before = () => stop.abort();
    expect(await run("cards-withdraw", stop.signal)).toEqual({ orders: 1, cards: 1 });
    // Also when it ends between the last look at a card and the call for it.
    const late = new AbortController();
    const calledBefore = calls.length;
    const look = vi.spyOn(PostgresCardWithdrawals.prototype, "isDue").mockImplementationOnce(async () => { late.abort(); return true; });
    try {
      await run("cards-withdraw", late.signal);
      expect(look).toHaveBeenCalledOnce();
    } finally {
      look.mockRestore();
    }
    expect(calls).toHaveLength(calledBefore);
    before = () => new Promise((resolve) => setTimeout(resolve, 150));
    const [short] = jobs(100).filter(({ name }) => name === "cards-withdraw");
    expect(await short!.run(QUIET)).toEqual({ orders: 1, cards: 1 });
    before = () => undefined;
    expect(await run()).toEqual({ orders: 1, cards: 1 });
  });

  it("does not withdraw a card that was brought back while the ones before it were recorded", async () => {
    const { id, copies: [first, second] } = await order({ quantity: 2 });
    for (const copy of [first, second]) await q("update card_entitlements set status = 'withdrawn' where copy_id = $1", copy);
    const owner = await seedUser(t.sql, "owner");
    before = async (copyId) => {
      if (copyId !== first) return;
      await q("begin");
      await insert(t.sql, "reinstatements", { id: uid("rst"), subject_kind: "copy", subject_id: second, decided_by: owner, decision_ref: "review:2" });
      await q("update card_entitlements set status = 'active' where copy_id = $1", second);
      await q("commit");
    };
    expect(await run()).toEqual({ orders: 1, cards: 1 });
    expect(calls).toEqual([`${first} 1`]);
    expect(await kept(id)).toEqual([{ copy_id: first, round: 1 }]);
  });

  it("lets two workers record the same cards", async () => {
    const one = await order({ quantity: 5 });
    await hold({ stripe_payment_intent_id: one.payment.intent });
    await Promise.all([run(), run()]);
    expect(await kept(one.id)).toHaveLength(5);
  });

  it("keeps no answer that is none, and none that differs from the first", async () => {
    const one = await order();
    await hold({ stripe_payment_intent_id: one.payment.intent });
    for (const answer of [{}, { ledgerSeq: 0, headHash: sha256("x") }, { ledgerSeq: 1, headHash: "x" }]) {
      expect(await failure(run("cards-withdraw", QUIET, async () => answer as never))).toMatchObject({ failedCount: 1 });
    }
    expect(await kept(one.id)).toEqual([]);
    const held = new PostgresCardWithdrawals(t.database);
    const [copy] = one.copies;
    await held.keep({ copyId: copy!, round: 1 }, { ledgerSeq: 900_001, headHash: sha256(copy!) });
    await held.keep({ copyId: copy!, round: 1 }, { ledgerSeq: 900_001, headHash: sha256(copy!) });
    await expect(held.keep({ copyId: copy!, round: 1 }, { ledgerSeq: 900_002, headHash: sha256("other") })).rejects.toThrow("another WITHDRAW_COPY entry");
    expect(await run()).toBeNull();
  });
});
