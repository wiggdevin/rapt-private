import { createHmac, randomBytes } from "node:crypto";
import { afterEach, beforeEach, expect, it } from "vitest";
import { PostgresDeletionStore } from "../../src/db/deletion-store.js";
import { TestLedger } from "./deletion-fixture.js";
import { insert, recipientRow, seedCustomer, seedOrder, seedUser, uid, type Client, type Row } from "./fixtures.js";
import { describeWithDatabase, expectRefused, twoConnections } from "./support.js";

const key = randomBytes(32);
const address = () => {
  const email = `${uid("address")}@example.test`;
  return { email, email_hmac_hex: createHmac("sha256", key).update(email).digest("hex") };
};
const contact = (fields: Row = {}) => ({ id: uid("contact"), kind: "other", display_name: "Example", company: "Sample", ...fields });
const mail = (order: string, to: ReturnType<typeof address>, fields: Row = {}) => ({
  id: uid("mail"), order_id: order, order_generation: 1, template_name: "order_cancelled", idempotency_key: uid("event"),
  recipient_email: to.email, recipient_email_hmac: to.email_hmac_hex, template_refs: { order_id: order }, ...fields,
});
const interaction = (contactId: string, orderId: string | null = null) => ({
  id: uid("interaction"), contact_id: contactId, order_id: orderId, channel: "support",
  direction: "inbound", summary: "Personal text", occurred_at: new Date(),
});
const erase = (client: Client, id: string, digest: string | null) =>
  client.query("select rapt_erase_customer($1, $2)", [id, digest]);

describeWithDatabase("CRM, erasure and content", (t) => {
  const q = (sql: string, params: unknown[] = []) => t.sql.query(sql, params);
  beforeEach(async () => void await q("set role rapt_app"));
  afterEach(async () => void await q("reset role"));

  const canceled = async (ids: string[]) => {
    const { rows } = await q(`select status, recipient_email, recipient_email_hmac, template_refs, lease_token, lease_expires_at
      from email_outbox where id = any($1)`, [ids]);
    expect(rows).toEqual(ids.map(() => ({
      status: "canceled", recipient_email: null, recipient_email_hmac: null, template_refs: {}, lease_token: null, lease_expires_at: null,
    })));
  };
  const claim = (client: Client, id: string) => client.query(`update email_outbox set status = 'sending',
    attempts = attempts + 1, lease_token = $2, lease_expires_at = clock_timestamp() + interval '1 minute' where id = $1`, [id, uid("lease")]);

  it.each(["linked contact", "address contact", "order mail", "address mail", "claim"])(
    "serializes %s against customer erasure in both orders", async (kind) => {
      const to = address();
      const buyer = await seedCustomer(t.sql, { email: to.email });
      const linked = kind === "linked contact" || kind === "order mail";
      const order = linked ? await seedOrder(t.sql, { customer_id: buyer }) : await seedOrder(t.sql);
      const envelope = mail(order, linked ? address() : to);
      if (kind === "claim") await insert(t.sql, "email_outbox", envelope);
      const person = contact(linked ? { customer_id: buyer } : to);
      const write = (client: Client) => {
        if (kind.endsWith("contact")) return insert(client, "crm_contacts", person);
        if (kind === "claim") return claim(client, envelope.id);
        return insert(client, "email_outbox", envelope);
      };
      const remove = (client: Client) => erase(client, buyer, to.email_hmac_hex);
      await twoConnections(t, async (writer, eraser) => {
        await write(writer);
        await expect(remove(eraser)).rejects.toMatchObject({ code: "40001" });
        await writer.query("commit");
      });
      await remove(t.sql);
      if (kind.endsWith("contact")) {
        expect((await q("select erased_at, email, display_name from crm_contacts where id = $1", [person.id])).rows)
          .toEqual([{ erased_at: expect.any(Date), email: null, display_name: null }]);
      } else await canceled([envelope.id]);

      // A separate customer and digest so no previous tombstone can mask a missing lock.
      const next = address();
      const other = await seedCustomer(t.sql, { email: next.email });
      const otherOrder = linked ? await seedOrder(t.sql, { customer_id: other }) : order;
      if (kind === "claim") {
        const queued = mail(otherOrder, next);
        await insert(t.sql, "email_outbox", queued);
        await q("reset role");
        try {
          await twoConnections(t, async (worker, eraser, waits) => {
            await erase(eraser, other, next.email_hmac_hex);
            const refused = expectRefused(claim(worker, queued.id), "email_outbox_terminal");
            await waits(worker);
            await eraser.query("commit");
            await refused;
          });
        } finally {
          await q("set role rapt_app");
        }
        await canceled([queued.id]);
        return;
      }
      const late = (client: Client) => kind.endsWith("contact")
        ? insert(client, "crm_contacts", contact(linked ? { customer_id: other } : next))
        : insert(client, "email_outbox", mail(otherOrder, linked ? address() : next));
      await twoConnections(t, async (writer, eraser) => {
        await erase(eraser, other, next.email_hmac_hex);
        await expect(late(writer)).rejects.toMatchObject({ code: "40001" });
        await eraser.query("commit");
      });
      await expectRefused(late(t.sql), linked ? "customer_erased" : "email_erased");
    },
  );

  it.each(["mail", "interaction"])("keeps an order without a customer that way until %s for it has committed", async (kind) => {
    const make = async () => {
      const order = uid("ord");
      await insert(t.sql, "order_fences", { order_id: order });
      await insert(t.sql, "orders", { id: order });
      return { order, buyer: await seedCustomer(t.sql) };
    };
    const person = contact();
    await insert(t.sql, "crm_contacts", person);
    const write = (client: Client, order: string) => kind === "mail"
      ? insert(client, "email_outbox", mail(order, address())) : insert(client, "crm_interactions", interaction(person.id, order));
    const link = (client: Client, { order, buyer }: { order: string; buyer: string }) =>
      client.query("update orders set customer_id = $2 where id = $1", [order, buyer]);

    const first = await make();
    await q("reset role"); // rapt_app does not see what another connection waits for.
    try {
      await twoConnections(t, async (writer, payer, waits) => {
        await write(writer, first.order);
        const linked = link(payer, first);
        await waits(payer);
        await writer.query("commit");
        await linked;
        await payer.query("commit");
      });
    } finally {
      await q("set role rapt_app");
    }
    // So the erasure finds what was written.
    await erase(t.sql, first.buyer, address().email_hmac_hex);
    const left = kind === "mail" ? "select 1 from email_outbox where order_id = $1 and status <> 'canceled'"
      : "select 1 from crm_interactions where order_id = $1 and summary <> '[erased]'";
    expect((await q(left, [first.order])).rows).toEqual([]);

    const second = await make();
    await twoConnections(t, async (payer, writer) => {
      await link(payer, second);
      await expect(write(writer, second.order)).rejects.toMatchObject({ code: "40001" });
      await payer.query("commit");
    });
    await erase(t.sql, second.buyer, address().email_hmac_hex);
    await expectRefused(write(t.sql, second.order), "customer_erased");
    await expectRefused(write(t.sql, uid("none")), kind === "mail" ? "email_outbox_generation_check" : "crm_interactions_order");
  });

  it("erases the customer, linked and address contacts, their private text and all matching deliveries", async () => {
    const to = address();
    const buyer = await seedCustomer(t.sql, { email: to.email, name: "Example", stripe_customer_id: uid("cus") });
    const order = await seedOrder(t.sql, { customer_id: buyer });
    const other = await seedOrder(t.sql);
    for (const id of [order, other]) await insert(t.sql, "order_recipients", recipientRow(id));
    const linked = contact({ customer_id: buyer });
    const standalone = contact(to);
    const unrelated = contact();
    const tag = uid("tag");
    await insert(t.sql, "crm_tags", { id: tag, name: uid("tag") });
    for (const row of [linked, standalone, unrelated]) {
      await insert(t.sql, "crm_contacts", row);
      await insert(t.sql, "crm_notes", { id: uid("note"), contact_id: row.id, body: to.email });
      await insert(t.sql, "crm_contact_tags", { tag_id: tag, contact_id: row.id });
      await insert(t.sql, "crm_interactions", interaction(row.id, row === unrelated ? order : null));
    }
    const affected = [
      mail(order, address(), { customer_id: buyer }), mail(order, address(), { template_name: "deletion_request_received" }),
      mail(other, to),
    ];
    const untouched = mail(other, address());
    for (const row of [...affected, untouched]) await insert(t.sql, "email_outbox", row);
    await claim(t.sql, affected[2]!.id);
    await expectRefused(q("update crm_contacts set customer_id = null where id = $1", [linked.id]), "write_once");
    await expectRefused(q("update crm_interactions set order_id = null where contact_id = $1", [unrelated.id]), "write_once");
    await expect(q("update crm_interactions set contact_id = $1", [unrelated.id])).rejects.toMatchObject({ code: "42501" });
    await q("reset role");
    await expectRefused(q("update crm_interactions set contact_id = $1 where contact_id = $2", [unrelated.id, linked.id]), "write_once");
    await q("set role rapt_app");
    await erase(t.sql, buyer, to.email_hmac_hex);
    await erase(t.sql, buyer, to.email_hmac_hex);
    await canceled(affected.map((row) => row.id));
    expect((await q("select status from email_outbox where id = $1", [untouched.id])).rows).toEqual([{ status: "pending" }]);
    expect((await q("select order_id from order_recipients where order_id in ($1,$2)", [order, other])).rows).toEqual([{ order_id: other }]);
    await expectRefused(insert(t.sql, "order_recipients", recipientRow(order)), "customer_erased");
    expect((await q("select email, name, stripe_customer_id, erased_at from customers where id = $1", [buyer])).rows)
      .toEqual([{ email: expect.stringMatching(/^erased-[a-f0-9]+@erased[.]invalid$/), name: null, stripe_customer_id: null, erased_at: expect.any(Date) }]);
    expect((await q("select * from erased_email_hashes where email_hmac_hex = $1", [to.email_hmac_hex])).rows)
      .toEqual([{ email_hmac_hex: to.email_hmac_hex, erased_at: expect.any(Date) }]);
    const contacts = [linked.id, standalone.id, unrelated.id];
    for (const table of ["crm_notes", "crm_contact_tags"]) {
      expect((await q(`select contact_id from ${table} where contact_id = any($1)`, [contacts])).rows).toEqual([{ contact_id: unrelated.id }]);
    }
    expect((await q("select summary from crm_interactions where contact_id = any($1)", [contacts])).rows)
      .toEqual(contacts.map(() => ({ summary: "[erased]" })));
    for (const id of [linked.id, standalone.id]) {
      expect((await q("select display_name, company, email, email_hmac_hex, erased_at from crm_contacts where id = $1", [id])).rows)
        .toEqual([{ display_name: null, company: null, email: null, email_hmac_hex: null, erased_at: expect.any(Date) }]);
      for (const change of ["display_name = 'x'", "company = 'x'", "email = 'x@example.test'", "email_hmac_hex = repeat('a',64)", "erased_at = null"]) {
        await expectRefused(q(`update crm_contacts set ${change} where id = $1`, [id]), "crm_contacts_erased_check");
      }
      await expectRefused(insert(t.sql, "crm_notes", { id: uid("note"), contact_id: id, body: "late" }), "crm_contact_erased");
      await expectRefused(insert(t.sql, "crm_contact_tags", { tag_id: tag, contact_id: id }), "crm_contact_erased");
      await expectRefused(insert(t.sql, "crm_interactions", interaction(id)), "crm_contact_erased");
    }
    await expectRefused(insert(t.sql, "crm_interactions", interaction(unrelated.id, order)), "customer_erased");
    await expectRefused(q("update crm_interactions set summary = 'late' where contact_id = $1", [unrelated.id]), "crm_interactions_erased");
    await expectRefused(q("update customers set name = 'late' where id = $1", [buyer]), "customers_erased_check");
    await expect(q("update customers set erased_at = null")).rejects.toMatchObject({ code: "42501" });
    await q("reset role");
    for (const value of ["null", "clock_timestamp() + interval '1 day'"]) {
      await expectRefused(q(`update customers set erased_at = ${value} where id = $1`, [buyer]), "customers_erased_check");
    }
    await expectRefused(q("delete from erased_email_hashes"), "append_only");
  });

  it("rolls back a mismatched address fence and preserves case-sensitive customer keys", async () => {
    const to = address();
    const other = address();
    const id = uid("buyer");
    await seedCustomer(t.sql, { id, email: to.email });
    await seedCustomer(t.sql, { id: id.toUpperCase(), email: other.email });
    await insert(t.sql, "crm_contacts", contact(to));
    await expectRefused(erase(t.sql, id, other.email_hmac_hex), "customer_erasure_digest");
    expect((await q("select 1 from erased_email_hashes where email_hmac_hex = $1", [other.email_hmac_hex])).rowCount).toBe(0);
    await erase(t.sql, id, to.email_hmac_hex);
    await erase(t.sql, id.toUpperCase(), other.email_hmac_hex);
    expect((await q("select distinct email from customers where lower(id) = $1 and erased_at is not null", [id])).rowCount).toBe(2);
  });

  it("erases an address alone and rejects stale contact edits, invalid digests and stale snapshots", async () => {
    const to = address();
    const row = contact(to);
    const order = await seedOrder(t.sql);
    const queued = mail(order, to);
    await insert(t.sql, "email_outbox", queued);
    await insert(t.sql, "crm_contacts", row);
    await q("update crm_contacts set erased_at = now() where id = $1", [row.id]);
    await canceled([queued.id]);
    await expectRefused(insert(t.sql, "email_outbox", mail(order, to)), "email_erased");
    const blank = contact();
    await insert(t.sql, "crm_contacts", blank);
    await expectRefused(q("update crm_contacts set email = $2, email_hmac_hex = $3 where id = $1", [blank.id, to.email, to.email_hmac_hex]), "email_erased");
    await expectRefused(insert(t.sql, "crm_contacts", contact({ email: to.email })), "crm_contacts_address_check");
    // Changing a non-null standalone contact address is refused.
    const liveAddr = address();
    const standalone = contact(liveAddr);
    await insert(t.sql, "crm_contacts", standalone);
    const otherAddr = address();
    await expectRefused(q("update crm_contacts set email = $2, email_hmac_hex = $3 where id = $1", [standalone.id, otherAddr.email, otherAddr.email_hmac_hex]), "crm_contacts_address_frozen");
    // Live customer with matching address blocks standalone contact erasure.
    const matched = await seedCustomer(t.sql, { email: liveAddr.email });
    await expectRefused(q("update crm_contacts set erased_at = now() where id = $1", [standalone.id]), "crm_contacts_use_customer_erasure");
    // Live email_outbox row with different digest blocks customer erasure.
    const liveOrder = await seedOrder(t.sql, { customer_id: matched });
    await insert(t.sql, "email_outbox", mail(liveOrder, { email: liveAddr.email, email_hmac_hex: otherAddr.email_hmac_hex }));
    await expectRefused(erase(t.sql, matched, liveAddr.email_hmac_hex), "customer_erasure_digest");
    // INSERT with erasure markers and malformed direct UPDATE markers are refused.
    await expectRefused(insert(t.sql, "customers", { id: uid("bad"), email: `!erase-customer:${"0".repeat(64)}` }), "customers_erased_check");
    await expectRefused(q("update customers set email = '!erase-customer:bad' where id = $1", [matched]), "erased_email_hashes_hmac_check");
    // Inserting an [erased] interaction on an already-erased contact is refused.
    await expectRefused(insert(t.sql, "crm_interactions", { ...interaction(row.id), summary: "[erased]" }), "crm_contact_erased");
    const id = await seedCustomer(t.sql);
    for (const digest of [null, "bad", "A".repeat(64)]) await expectRefused(erase(t.sql, id, digest), "erased_email_hashes_hmac_check");
    await q("begin isolation level repeatable read");
    try {
      await expectRefused(erase(t.sql, id, address().email_hmac_hex), "read_committed_required");
    } finally {
      await q("rollback");
    }
  });

  it("uses NOWAIT on crm_notes, crm_contact_tags, crm_interactions and order_recipients during erasure", async () => {
    const to = address();
    const buyer = await seedCustomer(t.sql, { email: to.email });
    const order = await seedOrder(t.sql, { customer_id: buyer });
    const author = await seedUser(t.sql, "operator");
    const person = contact({ customer_id: buyer });
    await insert(t.sql, "crm_contacts", person);
    const noteId = uid("note");
    await insert(t.sql, "crm_notes", { id: noteId, contact_id: person.id, author_id: author, body: "note" });
    await insert(t.sql, "order_recipients", recipientRow(order));
    const tagId = uid("tag");
    await insert(t.sql, "crm_tags", { id: tagId, name: uid("tag") });
    await insert(t.sql, "crm_contact_tags", { contact_id: person.id, tag_id: tagId });
    const inter = interaction(person.id, order);
    await insert(t.sql, "crm_interactions", inter);

    // Each held child/recipient lock makes erasure fail immediately with 40001 instead of blocking/deadlocking.
    for (const lockSql of [
      () => ["select 1 from crm_contacts where id = $1 for share", [person.id]] as const,
      () => ["select 1 from crm_notes where id = $1 for update", [noteId]] as const,
      () => ["select 1 from crm_interactions where id = $1 for update", [inter.id]] as const,
      () => ["select 1 from order_recipients where order_id = $1 for update", [order]] as const,
    ]) {
      const [sql, params] = lockSql();
      await twoConnections(t, async (writer, eraser) => {
        await writer.query(sql, [...params]);
        await expect(erase(eraser, buyer, to.email_hmac_hex)).rejects.toMatchObject({ code: "40001" });
        await writer.query("rollback");
      });
    }
    // Erasure itself then succeeds cleanly and clears everything.
    await erase(t.sql, buyer, to.email_hmac_hex);
    expect((await q("select 1 from crm_notes where id = $1", [noteId])).rowCount).toBe(0);
    expect((await q("select 1 from crm_contact_tags where contact_id = $1", [person.id])).rowCount).toBe(0);
    expect((await q("select summary from crm_interactions where id = $1", [inter.id])).rows).toEqual([{ summary: "[erased]" }]);
    expect((await q("select 1 from order_recipients where order_id = $1", [order])).rowCount).toBe(0);
  });

  it("no-op update on erased customer refuses instead of bumping updated_at", async () => {
    const to = address();
    const buyer = await seedCustomer(t.sql, { email: to.email });
    await erase(t.sql, buyer, to.email_hmac_hex);
    await expectRefused(q("update customers set email = email where id = $1", [buyer]), "customers_erased_check");
  });

  it("keeps only deletion notices through the two sweeps and cancels even receipts on erasure", async () => {
    const store = new PostgresDeletionStore(t.database, new TestLedger().append());
    const to = address();
    const buyer = await seedCustomer(t.sql, { email: to.email });
    const orderId = await seedOrder(t.sql, { customer_id: buyer });
    await insert(t.sql, "order_recipients", recipientRow(orderId));
    const lifecycle = mail(orderId, to);
    const request = mail(orderId, to, { template_name: "deletion_request_received" });
    await insert(t.sql, "email_outbox", lifecycle);
    await claim(t.sql, lifecycle.id);
    await insert(t.sql, "email_outbox", request);
    await store.beginDeletion({ orderId, horizonMs: 1 });
    await canceled([lifecycle.id]);
    expect((await q("select status from email_outbox where id = $1", [request.id])).rows).toEqual([{ status: "pending" }]);
    const current = mail(orderId, to, { template_name: "deletion_request_received", order_generation: 2 });
    await insert(t.sql, "email_outbox", current);
    await claim(t.sql, current.id);
    await store.recordDurableDeleteOrder(orderId, 2);
    await store.markDurableDeleteRecorded(orderId);
    const sweep = async (kind: "first" | "second") => {
      const begun = await store.beginSweep({ orderId, kind });
      if (!begun.ok) throw new Error(begun.reason);
      const result = await store.recordSweep({ orderId, seq: begun.ticket.seq, leftovers: 0 });
      if (!result.ok) throw new Error(result.reason);
      return result.receipt;
    };
    await sweep("first");
    await store.closeExternalCopies({ orderId, copies: [] });
    const recipients = () => q("select 1 from order_recipients where order_id = $1", [orderId]);
    expect((await recipients()).rowCount).toBe(1);
    const proof = await sweep("second");
    expect((await recipients()).rowCount).toBe(0);
    await canceled([request.id, current.id]);
    const receipt = mail(orderId, to, {
      template_name: "deletion_receipt", order_generation: 2,
      deletion_receipt_id: proof.receiptId, deletion_receipt_revision: proof.revision,
    });
    await insert(t.sql, "email_outbox", receipt);
    await claim(t.sql, receipt.id);
    await erase(t.sql, buyer, to.email_hmac_hex);
    await canceled([receipt.id]);
  });

  it("requires an independent human decision on exactly the revision published", async () => {
    const [author, human, agent] = [await seedUser(t.sql, "owner"), await seedUser(t.sql, "operator"), await seedUser(t.sql, "agent")];
    const item = uid("item");
    await insert(t.sql, "content_items", { id: item, title: "Campaign" });
    const revision = (id: string, asset_url = "https://cdn.example.test/image") =>
      insert(t.sql, "content_revisions", { id, item_id: item, author_id: author, body: "Draft", asset_url });
    const [first, second] = [uid("rev"), uid("rev")];
    await revision(first);
    await revision(second);
    for (const url of ["javascript:bad", "https://example.test@other.test/", "https://example.test/a b"]) {
      await expectRefused(revision(uid("rev"), url), "content_revisions_url_check");
    }
    const review = (fields: Row) => insert(t.sql, "content_approvals", {
      id: uid("review"), revision_id: first, author_id: author, reviewer_id: human, decision: "approved", ...fields,
    });
    await expectRefused(review({ reviewer_id: author }), "content_approvals_human_check");
    await expectRefused(review({ reviewer_id: author, author_id: human }), "content_approvals_author_fk");
    await expectRefused(review({ reviewer_id: agent }), "content_approvals_reviewer_fk");
    await expectRefused(review({ reviewer_id: agent, reviewer_kind: "agent" }), "content_approvals_human_check");
    const disabled = await seedUser(t.sql, "operator");
    await q("reset role");
    await q("update auth_users set disabled_at = now() where id = $1", [disabled]);
    await q("set role rapt_app");
    await expectRefused(review({ reviewer_id: disabled }), "content_approvals_enabled_reviewer");
    const post = (revision_id: string, status: string) => ({
      id: uid("post"), revision_id, status, channel: "social",
      scheduled_at: status === "scheduled" ? new Date() : null, published_at: status === "published" ? new Date() : null,
    });
    const draft = post(first, "draft");
    await insert(t.sql, "content_posts", draft);
    const schedule = () => q("update content_posts set status = 'scheduled', scheduled_at = now() where id = $1", [draft.id]);
    await expectRefused(schedule(), "content_posts_approved");
    await review({});
    await schedule();
    await review({ revision_id: second, decision: "rejected" });
    for (const status of ["scheduled", "publishing", "published"]) {
      await expectRefused(insert(t.sql, "content_posts", post(second, status)), "content_posts_approved");
      await insert(t.sql, "content_posts", post(first, status));
    }
    const published = post(first, "published");
    await insert(t.sql, "content_posts", { ...published, post_url: "https://www.youtube.com/watch?v=abc123&t=5" });
    await insert(t.sql, "content_posts", { ...post(first, "published"), post_url: "https://www.tiktok.com/@raptcards/video/1" });
    await expectRefused(q("update content_posts set status = 'draft', published_at = null where id = $1", [published.id]), "content_posts_terminal");
    await expectRefused(insert(t.sql, "content_posts", { ...post(first, "published"), post_url: "http://example.test" }), "content_posts_url_check");
    await q("reset role");
    await expectRefused(q("update content_posts set revision_id = $1 where id = $2", [second, draft.id]), "content_posts_approved");
    for (const table of ["content_revisions", "content_approvals"]) {
      for (const change of [`update ${table} set id = id`, `delete from ${table}`, `truncate ${table} cascade`]) {
        await expectRefused(q(change), "append_only");
      }
    }
  });

  it("grants only the intended update columns", async () => {
    const { rows } = await q(`select table_name as name, string_agg(column_name, ',' order by column_name) as cols
      from information_schema.column_privileges where table_schema = 'public' and grantee = 'rapt_app' and privilege_type = 'UPDATE'
        and table_name ~ '^(crm_|content_|erased_email_hashes)' group by 1 order by 1`);
    expect(rows).toEqual([
      { name: "content_items", cols: "title" },
      { name: "content_posts", cols: "post_url,published_at,scheduled_at,status" },
      { name: "crm_contacts", cols: "company,customer_id,display_name,email,email_hmac_hex,erased_at,kind,owner_id" },
      { name: "crm_interactions", cols: "order_id,summary" },
      { name: "crm_notes", cols: "body" },
      { name: "crm_tags", cols: "name" },
    ]);
  });
});
