import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { createConsoleUser, createEnrollmentInvite } from "../../src/auth/index.js";
import { PostgresArtworkReviews } from "../../src/db/index.js";
import { qaDecisionId } from "../../src/qa/types.js";
import { bootstrap, Browser } from "../auth/support.js";
import { insert, sha256, startDeletion, uid } from "../db/fixtures.js";
import { describeWithDatabase } from "../db/support.js";
import { openServer, post, seedReview } from "./support.js";

describeWithDatabase("artwork that waits for a person", (t) => {
  let http: Awaited<ReturnType<typeof openServer>>;
  let owner: Browser;
  let operator: Browser;
  const q = async (text: string, ...values: unknown[]) => (await t.sql.query(text, values)).rows;
  const ask = async (who: Browser, path: string, body: unknown) => {
    const reply = await http.send(`/api/staff/artwork/reviews${path}`, { ...post(body), headers: who.request("POST", "/session").headers });
    return { status: reply.status, body: await reply.json() };
  };
  const list = async (who = owner, body: unknown = {}) => (await ask(who, "", body)).body.reviews as Record<string, unknown>[];
  const claim = (id: string, who = owner) => ask(who, "/claim", { id });
  const resolve = (id: string, resolution: string, who = owner) => ask(who, "/resolve", { id, resolution });
  const rowOf = async (id: string) => (await q("select status, resolution, claimed_by, resolved_by from qa_exceptions where exception_id = $1", id))[0];
  const events = async (id: string) => (await q("select kind from qa_review_events where exception_id = $1 order by sequence", id)).map(({ kind }) => kind);
  const audits = (orderId: string) => q("select action, actor_role, target_type, details from audit_log where target_id = $1 and action like 'artwork.%' order by id", orderId);
  const seed = (over?: Parameters<typeof seedReview>[2]) => seedReview(t.sql, http.deps.database, over);
  /** One more card in the order of this one. */
  const addCard = async (like: string, status = "active") => {
    const [card] = await q("select * from card_entitlements where copy_id = $1", like);
    const copyId = uid("copy");
    await insert(t.sql, "card_entitlements", { ...card, copy_id: copyId, status, secret_hmac_hex: sha256(copyId) });
    return copyId;
  };
  const asOwner = async (...statements: string[]) => {
    await q("set session_replication_role = replica");
    try {
      for (const statement of statements) await q(statement);
    } finally {
      await q("set session_replication_role = origin");
    }
  };

  beforeAll(async () => {
    http = await openServer(t);
    owner = new Browser(http.browser);
    expect((await owner.enroll(await bootstrap(t))).status).toBe(200);
    expect((await owner.signIn()).status).toBe(200);
    const principal = await owner.principal(http.deps.auth);
    const userId = await createConsoleUser(http.deps.database, principal, { name: "Operator", email: "operator@example.test", role: "operator" });
    operator = new Browser(http.browser);
    expect((await operator.enroll(await createEnrollmentInvite(http.deps.database, principal, userId))).status).toBe(200);
    expect((await operator.signIn()).status).toBe(200);
  });
  beforeEach(async () => { await q("delete from qa_decisions"); });
  afterAll(async () => { await http?.close(); });

  it("shows what waits and why, hands it to one person with a link to the file, and takes their answer once", async () => {
    const { id, orderId, copyId, sha256: file } = await seed({ reasonCodes: ["image_blurry", "qr_unreadable"] });
    const waiting = {
      id, orderId, copyId, sku: expect.any(String), revision: 1, filename: `${file}.png`, mayApprove: true, claim: null,
      waitingSince: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/),
      reasons: [
        { code: "image_blurry", label: "Image looks blurry", hint: expect.any(String) },
        { code: "qr_unreadable", label: "QR code cannot be read", hint: expect.stringContaining("Scan the QR") },
      ],
    };
    expect(await list()).toEqual([waiting]);
    expect(await resolve(id, "approve")).toEqual({ status: 409, body: { error: "not_claimed_by_reviewer" } });

    const from = Date.now();
    const { status, body } = await claim(id, operator);
    expect(status).toBe(200);
    expect(body.review).toEqual({ ...waiting, claim: { mine: true, until: expect.any(String) } });
    expect(Date.parse(body.review.claim.until) - from).toBeGreaterThan(14 * 60_000);
    expect(body.link).toMatchObject({ method: "GET", expiresAtMs: expect.any(Number) });
    // The name under which the worker stored it.
    expect(new URL(body.link.url).pathname).toBe(`/test-media/orders/${orderId}/${file}.png`);
    expect(body.link.expiresAtMs - from).toBeLessThanOrEqual(301_000);
    expect(await q("select 1 from external_copies where order_id = $1", orderId)).toEqual([]);

    expect(await list(owner)).toEqual([{ ...waiting, claim: { mine: false, until: body.review.claim.until } }]);
    expect(await list(operator)).toEqual([body.review]);
    expect(await claim(id)).toEqual({ status: 409, body: { error: "already_claimed" } });
    expect(await resolve(id, "approve")).toEqual({ status: 409, body: { error: "not_claimed_by_reviewer" } });
    expect((await claim(id, operator)).status).toBe(200); // the time starts anew

    expect(await resolve(id, "approve", operator)).toEqual({ status: 200, body: { result: "resolved" } });
    expect(await resolve(id, "approve", operator)).toEqual({ status: 200, body: { result: "already" } });
    for (const again of [resolve(id, "reject", operator), resolve(id, "approve"), claim(id)]) {
      expect(await again).toEqual({ status: 409, body: { error: "already_resolved" } });
    }
    expect(await list()).toEqual([]);
    expect(await rowOf(id)).toMatchObject({ status: "resolved", resolution: "approve" });
    expect(await events(id)).toEqual(["queued", "claimed", "claim_extended", "resolved"]);
    const entry = { actor_role: "operator", target_type: "order" };
    const claimed = { ...entry, action: "artwork.review_claim", details: { copy_id: copyId } };
    expect(await audits(orderId)).toEqual([claimed, claimed, { ...entry, action: "artwork.review_resolve", details: { copy_id: copyId, decision: "approve" } }]);
    // The audit log stays when the order is deleted, and the review does not.
    expect(await q("select 1 from audit_log a where strpos(a::text, $1) > 0 or strpos(a::text, $2) > 0", id, file)).toEqual([]);
  });

  it("never lets anybody approve what may only be refused", async () => {
    const { id } = await seed({ reasonCodes: ["asset_hash_mismatch"] });
    expect(await list()).toMatchObject([{ id, mayApprove: false }]);
    await claim(id);
    expect(await resolve(id, "approve")).toEqual({ status: 409, body: { error: "approval_not_allowed" } });
    expect(await rowOf(id)).toMatchObject({ status: "claimed" });
    expect(await resolve(id, "reject")).toEqual({ status: 200, body: { result: "resolved" } });
  });

  it("gives it to somebody else once the time is over", async () => {
    const { id } = await seed();
    await claim(id, operator);
    await asOwner(`update qa_exceptions set created_at = created_at - interval '1 hour', claimed_at = claimed_at - interval '1 hour', claim_expires_at = claim_expires_at - interval '1 hour'`);
    expect(await list()).toMatchObject([{ id, claim: null }]);
    expect(await resolve(id, "approve", operator)).toEqual({ status: 409, body: { error: "not_claimed_by_reviewer" } });
    expect((await claim(id)).status).toBe(200);
    expect(await events(id)).toEqual(["queued", "claimed", "claim_taken_over"]);
  });

  it("has one winner when two people claim at once", async () => {
    const { id, orderId } = await seed();
    const answers = await Promise.all([claim(id), claim(id, operator)]);
    // The loser can also meet a lock of the other one, and may ask again.
    expect(answers.filter(({ status }) => status === 200)).toHaveLength(1);
    expect(answers.every(({ status }) => [200, 409, 503].includes(status))).toBe(true);
    expect(await audits(orderId)).toHaveLength(1);
  });

  it("leaves out a drawing that a later one replaced", async () => {
    const { id, orderId, draw } = await seed();
    await claim(id);
    const later = await draw(2, sha256(uid("file")));
    expect(await list()).toMatchObject([{ id: later, revision: 2 }]);
    for (const answer of [claim(id), resolve(id, "approve")]) expect(await answer).toEqual({ status: 404, body: { error: "not_found" } });
    expect(await rowOf(id)).toMatchObject({ status: "claimed" });
    expect(await list(owner, { orderId })).toHaveLength(1);
  });

  it("neither shows nor opens artwork of an order that is not going to print", async () => {
    const held = await seed();
    await held.hold();
    const withdrawn = await seed();
    await q("update card_entitlements set status = 'withdrawn' where copy_id = $1", withdrawn.copyId);
    const canceled = await seed();
    await q("update orders set status = 'canceled' where id = $1", canceled.orderId);
    const edition = await seed();
    await q("update edition_pointers set status = 'withdrawn' where edition_id = (select edition_id from card_entitlements where copy_id = $1)", edition.copyId);
    // Another card of the same order is off, and nothing of an order is printed without the rest.
    const sibling = await seed();
    await asOwner(`update order_items set quantity = 2 where order_id = '${sibling.orderId}'`);
    await addCard(sibling.copyId, "withdrawn");
    const early = await seed();
    await asOwner(`update order_items set quantity = 2 where order_id = '${early.orderId}'`);
    await addCard(early.copyId, "pending_durable");
    expect(await list()).toEqual([]);
    for (const { id, orderId } of [held, withdrawn, canceled, edition, sibling, early]) {
      expect(await claim(id)).toEqual({ status: 403, body: { error: "media_refused" } });
      expect(await rowOf(id)).toMatchObject({ status: "open" });
      expect(await events(id)).toEqual(["queued"]);
      expect(await audits(orderId)).toEqual([]);
    }
    // Already with the printer, so there is nothing left to decide.
    const shipped = await seed();
    expect(await list()).toMatchObject([{ id: shipped.id }]);
    await asOwner(`update orders set status = 'shipped' where id = '${shipped.orderId}'`);
    expect(await list()).toEqual([]);
    expect((await claim(shipped.id)).status).toBe(404);
    expect(await rowOf(shipped.id)).toMatchObject({ status: "open" });
    // The file goes with the order.
    const deleted = await seed();
    await claim(deleted.id);
    await startDeletion(t.sql, deleted.orderId);
    for (const answer of [claim(deleted.id), resolve(deleted.id, "approve")]) expect((await answer).status).toBe(404);
  });

  it("gives the oldest first, a page of 50 at a time, or those of one order", async () => {
    const first = await seed();
    const second = await seed();
    await asOwner(`update qa_exceptions set created_at = '2027-01-01' where exception_id = '${second.id}'`);
    expect((await list()).map(({ id }) => id)).toEqual([second.id, first.id]);
    expect((await list(owner, { after: second.id })).map(({ id }) => id)).toEqual([first.id]);
    expect((await list(owner, { orderId: first.orderId })).map(({ id }) => id)).toEqual([first.id]);
    expect(await list(owner, { after: first.id })).toEqual([]);

    const model = (await q("select d.*, a.recipe from qa_decisions d join print_artworks a on a.content_sha256 = d.asset_sha256 where d.order_id = $1", first.orderId))[0];
    const { orderId } = first;
    await asOwner(`update order_items set quantity = 52 where order_id = '${orderId}'`);
    for (let n = 0; n < 51; n++) {
      const copyId = await addCard(first.copyId);
      const key = { orderId, orderGeneration: 1, assetSha256: sha256(copyId) };
      await insert(t.sql, "print_artworks", { copy_id: copyId, revision: 1, order_id: orderId, order_generation: 1, content_sha256: key.assetSha256, placement: "{}", recipe: model.recipe });
      await q(`insert into qa_decisions select (jsonb_populate_record(d, jsonb_build_object('decision_id', $1::text, 'asset_sha256', $2::text))).* from qa_decisions d where d.decision_id = $3`,
        qaDecisionId(key), key.assetSha256, model.decision_id);
      await q("insert into qa_exceptions (exception_id, decision_id) values ('qax_' || $1::text, $1)", qaDecisionId(key));
    }
    const page = await list();
    expect(page).toHaveLength(50);
    const rest = await list(owner, { after: page.at(-1)!["id"] });
    expect(new Set([...page, ...rest].map(({ id }) => id)).size).toBe(53);
  }, 30_000);

  it("changes nothing when the audit entry cannot be written", async () => {
    const { id, orderId } = await seed();
    const failing = async (running: () => Promise<{ status: number }>) => {
      await q("alter table audit_log add constraint no_more check (false) not valid");
      vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        expect((await running()).status).toBe(500);
      } finally {
        vi.restoreAllMocks();
        await q("alter table audit_log drop constraint no_more");
      }
    };
    await failing(() => claim(id));
    expect(await rowOf(id)).toMatchObject({ status: "open" });
    await claim(id);
    await failing(() => resolve(id, "approve"));
    expect(await rowOf(id)).toMatchObject({ status: "claimed" });
    expect(await audits(orderId)).toHaveLength(1);
  });

  it("does not claim a drawing that was replaced, or an order that was printed, before the order was locked", async () => {
    const reviews = new PostgresArtworkReviews(http.deps.database);
    const after = vi.fn();
    for (const change of [
      (one: Awaited<ReturnType<typeof seed>>) => insert(t.sql, "print_artworks", {
        copy_id: one.copyId, revision: 2, order_id: one.orderId, order_generation: 1, content_sha256: sha256(uid("file")), placement: "{}", recipe: sha256("new"),
      }),
      (one: Awaited<ReturnType<typeof seed>>) => asOwner(`update orders set status = 'printing' where id = '${one.orderId}'`),
    ]) {
      const one = await seed();
      const before = async () => { await change(one); return "link"; };
      expect(await reviews.claim(one.id, "reviewer", { authorize: async () => {}, before, after })).toBeNull();
      expect(await rowOf(one.id)).toMatchObject({ status: "open" });
    }
    expect(after).not.toHaveBeenCalled();
  });

  it("neither tells nor changes anything when access ended after the request came in", async () => {
    const { id } = await seed();
    const reviews = new PostgresArtworkReviews(http.deps.database);
    const reviewer = (await owner.principal(http.deps.auth)).userId;
    const authorize = async () => { throw new Error("signed out"); };
    const after = vi.fn();
    await expect(reviews.list(reviewer, {}, authorize)).rejects.toThrow("signed out");
    await expect(reviews.claim(id, reviewer, { authorize, before: async () => "link", after })).rejects.toThrow("signed out");
    expect(await rowOf(id)).toMatchObject({ status: "open" });
    expect((await claim(id)).status).toBe(200);
    await expect(reviews.resolve(id, reviewer, "approve", { authorize, after })).rejects.toThrow("signed out");
    expect(await rowOf(id)).toMatchObject({ status: "claimed" });
    expect(after).not.toHaveBeenCalled();
  });

  it("wants a fresh sign-in and takes no other input", async () => {
    const { id } = await seed();
    for (const [path, body] of [
      ["", { after: "x" }], ["", { limit: 1 }], ["", { orderId: "a b" }], ["/claim", {}], ["/claim", { id: "qax_1" }], ["/claim", { id, now: true }],
      ["/resolve", { id }], ["/resolve", { id, resolution: "request_reupload" }], ["/resolve", { id, resolution: "approve", reviewer: "x" }],
    ] as const) expect((await ask(owner, path, body)).status).toBe(400);
    expect((await claim(`qax_qad_${"0".repeat(32)}`)).status).toBe(404);
    expect((await resolve(`qax_qad_${"0".repeat(32)}`, "approve")).status).toBe(404);

    await q("update auth_sessions set created_at = now() - interval '16 minutes'");
    for (const answer of [ask(owner, "", {}), claim(id), resolve(id, "approve")]) expect((await answer).status).toBe(401);
    expect(await rowOf(id)).toMatchObject({ status: "open" });
  });
});
