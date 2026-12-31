import { expect, it } from "vitest";
import { insert, pay, seedOrder, seedPasskey, seedUser, sha256, startDeletion, uid, type Row } from "./fixtures.js";
import { describeWithDatabase, expectRefused, twoConnections } from "./support.js";

describeWithDatabase("editions, cards and publication approvals", (t) => {
  const q = (text: string, values: unknown[] = []) => t.sql.query(text, values);
  const asApp = async (work: () => Promise<unknown>) => {
    await q("set role rapt_app");
    try {
      await work();
    } finally {
      await q("reset role");
    }
  };
  const transaction = async (work: () => Promise<void>) => {
    await q("begin");
    try {
      await work();
    } finally {
      await q("rollback");
    }
  };
  const edition = (edition_id = uid("edition")) => ({
    edition_id, design_id: uid("design"), bundle_sha256: sha256(edition_id),
    bundle_url: "https://cdn.example.test/bundle", min_shell_version: "1.0.0",
  });
  const batch = async (edition_id = uid("edition")) => {
    const batch_id = uid("batch");
    const key_id = uid("key");
    await insert(t.sql, "edition_pointers", edition(edition_id));
    await insert(t.sql, "card_batches", { id: batch_id, edition_id, key_id, quantity: 20 });
    return (extra: Row = {}) => ({
      copy_id: uid("copy"), batch_id, key_id, edition_id, secret_hmac_hex: sha256(uid("hmac")), ...extra,
    });
  };
  const reinstate = (subject_kind: string, subject_id: string, decided_by: string, extra: Row = {}) =>
    insert(t.sql, "reinstatements", { id: uid("rst"), subject_kind, subject_id, decided_by, decision_ref: "review:123", ...extra });

  it("freezes the design and only changes the bundle hash with a forward publication revision", async () => {
    const row = edition();
    await insert(t.sql, "edition_pointers", row);
    const update = (change: string) => q(`update edition_pointers set ${change} where edition_id = $1`, [row.edition_id]);
    await asApp(() => update("publication_rev = 3, rights_rev = 4, release_epoch = 5, bundle_sha256 = repeat('b', 64)"));
    for (const change of ["publication_rev = 2", "rights_rev = 3", "release_epoch = 4", "bundle_sha256 = repeat('a', 64)"]) {
      await expectRefused(update(change), "edition_pointers_monotonic");
    }
    await expectRefused(update("design_id = 'other', publication_rev = 4"), "edition_pointers_frozen");
    await expectRefused(update("bundle_url = 'https://cdn.example.test/b?user=example'"), "edition_pointers_url_check");
    await expectRefused(insert(t.sql, "edition_pointers", edition("free text")), "edition_pointers_id_check");
  });

  for (const [kind, table] of [["edition", "edition_pointers"], ["copy", "card_entitlements"]] as const) {
    it(`requires a newer decision in this transaction for a restricted ${kind}, including a repeated restriction`, async () => {
      const owner = await seedUser(t.sql, "owner");
      const id = uid(kind);
      const row = kind === "edition" ? edition(id) : (await batch())({ copy_id: id });
      await insert(t.sql, table, { ...row, status: "pending_durable" });
      const status = (next: string) => q(`update ${table} set status = $2 where ${kind}_id = $1`, [id, next]);
      const activate = () => status("active");
      const decision = () => reinstate(kind, id, owner, { transaction_id: "0", created_at: "1970-01-01" });
      await activate(); // First publication of a never-active row.
      await status("withdrawn");
      await decision();
      await expectRefused(activate(), "reinstatement_required");
      await expectRefused(status("pending_durable"), "reinstatement_required");
      await transaction(async () => {
        await decision();
        await status("withdrawn"); // A second explicit restriction supersedes the earlier decision.
        await expectRefused(activate(), "reinstatement_required");
      });
      await transaction(async () => {
        await reinstate(kind, uid(kind), owner);
        await expectRefused(activate(), "reinstatement_required");
      });
      await asApp(() => transaction(async () => {
        await decision();
        await activate();
        await status("pending_durable");
        await expectRefused(activate(), "reinstatement_required");
      }));
    });
  }

  it("takes only enabled owner decisions with machine references", async () => {
    const id = uid("edition");
    await insert(t.sql, "edition_pointers", { ...edition(id), status: "withdrawn", restricted_at: null });
    await expectRefused(q("update edition_pointers set status = 'active', restricted_at = null where edition_id = $1", [id]), "reinstatement_required");
    const owner = await seedUser(t.sql, "owner");
    await expectRefused(reinstate("edition", id, owner, { decision_ref: "free text" }), "reinstatements_decision_ref_check");
    await q("update auth_users set disabled_at = now() where id = $1", [owner]);
    for (const user of [owner, await seedUser(t.sql, "operator"), await seedUser(t.sql, "agent")]) {
      await expectRefused(reinstate("edition", id, user), "reinstatements_current_owner");
    }
  });

  it("binds a unique keyed digest to one batch, edition, order line and generation", async () => {
    const order = await seedOrder(t.sql, { lines: 1 });
    const { rows: [item] } = await q("select id, edition_id from order_items where order_id = $1", [order]);
    const card = await batch(item.edition_id);
    const link = { order_id: order, order_generation: 1, order_item_id: item.id, status: "pending_durable" };
    const store = (row: Row) => insert(t.sql, "card_entitlements", row);
    await expectRefused(store(card({ secret_hmac_hex: "invalid" })), "card_entitlements_hmac_check");
    await expectRefused(store(card({ key_id: "other" })), "card_entitlements_batch_fk");
    await expectRefused(store((await batch())(link)), "card_entitlements_item_fk");
    await expectRefused(store(card({ ...link, order_id: await seedOrder(t.sql) })), "card_entitlements_item_fk");
    await expectRefused(store(card({ ...link, order_generation: 2 })), "order_not_active");
    const row = card(link);
    await store(row);
    await expectRefused(store({ ...row, copy_id: uid("copy") }), "card_entitlements_hmac_idx");
    for (const change of ["order_id = null", "order_item_id = null", "order_generation = 2", "secret_hmac_hex = repeat('f', 64)"]) {
      await expectRefused(q(`update card_entitlements set ${change} where copy_id = $1`, [row.copy_id]), "card_entitlements_frozen");
    }
    await startDeletion(t.sql, order);
    await expectRefused(store(card(link)), "order_not_active");
  });

  it("checks payment and both restriction tables on activation and attaching media, never on withdrawal", async () => {
    const card = await batch();
    for (const stop of ["unpaid", "canceled", "pending_restrictions", "payment_restrictions", "deleted", "none"]) {
      const order = await seedOrder(t.sql, { lines: 1 });
      const link = { order_id: order, order_generation: 1 };
      const row = card({ ...link, status: "pending_durable" });
      await insert(t.sql, "card_entitlements", row);
      const prefix = `orders/${order}/line/`;
      const activate = () => q("update card_entitlements set status = 'active' where copy_id = $1", [row.copy_id]);
      const media = (value: string | null) => q("update card_entitlements set personalized_media_prefix = $2 where copy_id = $1", [row.copy_id, value]);
      if (stop !== "unpaid") {
        const { intent } = await pay(t.sql, order);
        if (stop === "canceled") await q("update orders set status = 'canceled' where id = $1", [order]);
        if (stop === "deleted") await startDeletion(t.sql, order);
        if (stop.endsWith("_restrictions")) await insert(t.sql, stop, { event_id: uid("evt"), stripe_payment_intent_id: intent, hold: "refund" });
      }
      await asApp(async () => {
        if (stop === "none") {
          await activate();
          await expectRefused(media(`orders/${order}/../other/`), "card_entitlements_media_prefix_check");
          await media(prefix);
          await q("update orders set status = 'canceled' where id = $1", [order]);
          await media(null);
          await q("update card_entitlements set status = 'withdrawn' where copy_id = $1", [row.copy_id]);
        } else {
          const rule = stop === "deleted" ? "order_not_active" : "card_entitlements_order_ineligible";
          await expectRefused(insert(t.sql, "card_entitlements", card(link)), rule);
          await expectRefused(activate(), rule);
          await expectRefused(media(prefix), rule);
        }
      });
    }
  });

  const proposal = async () => {
    const agent = await seedUser(t.sql, "agent");
    const owner = await seedUser(t.sql, "owner");
    const key = await seedPasskey(t.sql, owner);
    const envelope = {
      approval_id: uid("apr"), edition_id: uid("edition"), release_epoch: 1, git_sha: "abcdef0", deployment_id: uid("deploy"),
      env_config_digest: sha256("env"), bundle_sha256: sha256("bundle"), release_rev: 4, rights_rev: 2, receipt_id: uid("receipt"), nonce: uid("nonce"),
    };
    const id = envelope.approval_id;
    const proposed = { ...envelope, pre_signed_rollback_targets: "[]", proposer_id: agent };
    await asApp(() => insert(t.sql, "publication_approvals", proposed));
    const approve = (user = owner, signature: Row = { credentialId: key.credentialId, publicKey: "x" }, ttl = "1 hour") =>
      q(`update publication_approvals set status = 'approved', approver_id = $2, signature = $3, envelope_digest = $4,
         expires_at = clock_timestamp() + $5::interval where approval_id = $1`, [id, user, JSON.stringify(signature), sha256(id), ttl]);
    const spent = { ...envelope, consumed_by: "publisher" };
    const consume = (extra: Row = {}) => insert(t.sql, "consumed_approvals", { ...spent, ...extra });
    return { id, agent, owner, key, proposed, spent, approve, consume };
  };
  const revoke = "update publication_approvals set status = 'revoked', revoked_by = $2 where approval_id = $1";
  const approved = async () => {
    const a = await proposal();
    await asApp(() => a.approve());
    return a;
  };

  it("freezes proposals and requires separate human decision makers, including for denial and revocation", async () => {
    const a = await proposal();
    const agent = await seedUser(t.sql, "agent");
    const propose = (extra: Row) => insert(t.sql, "publication_approvals", { ...a.proposed, approval_id: uid("apr"), nonce: uid("nonce"), ...extra });
    await expectRefused(propose({ status: "approved" }), "publication_approvals_start_proposed");
    await expectRefused(propose({ pre_signed_rollback_targets: '["free text"]' }), "publication_approvals_rollback_targets_check");
    await expectRefused(propose({ nonce: a.spent.nonce }), "publication_approvals_nonce_idx");
    await expectRefused(q("update publication_approvals set git_sha = 'eeeeeee' where approval_id = $1", [a.id]), "publication_approvals_envelope_frozen");
    const deny = (user: string) => q("update publication_approvals set status = 'denied', approver_id = $2 where approval_id = $1", [a.id, user]);
    await expectRefused(deny(agent), "publication_approvals_human_approver_fk");
    await asApp(() => deny(a.owner));
    await expectRefused(a.approve(), "publication_approvals_final");
    const b = await approved();
    await expectRefused(q(revoke, [b.id, agent]), "publication_approvals_human_revoker_fk");
    await expectRefused(q(revoke.replace("set ", "set expires_at = now(), "), [b.id, b.owner]), "publication_approvals_envelope_frozen");
    await asApp(() => q(revoke, [b.id, b.owner]));
    await expectRefused(b.consume(), "consumed_approvals_must_be_approved");
    await expectRefused(b.approve(), "publication_approvals_final");
    const own = uid("apr");
    await propose({ approval_id: own, proposer_id: a.owner });
    await expectRefused(q("update publication_approvals set status = 'denied', approver_id = $2 where approval_id = $1", [own, a.owner]), "publication_approvals_separation_check");
  });

  it("checks the owner's passkey at both decisions and never rewinds the counter or an approval", async () => {
    const a = await proposal();
    const credentialId = a.key.credentialId;
    await expectRefused(a.approve(a.agent), "publication_approvals_current_owner");
    const operator = await seedUser(t.sql, "operator");
    const operatorKey = await seedPasskey(t.sql, operator);
    await expectRefused(a.approve(operator, { credentialId: operatorKey.credentialId }), "publication_approvals_current_owner");
    await transaction(async () => {
      await q("update auth_users set disabled_at = now() where id = $1", [a.owner]);
      await expectRefused(a.approve(), "publication_approvals_current_owner");
    });
    await expectRefused(a.approve(await seedUser(t.sql, "owner")), "publication_approvals_current_owner");
    await expectRefused(a.approve(a.owner, { credentialId, publicKey: "other" }), "publication_approvals_current_owner");
    await expectRefused(a.approve(a.owner, { credentialId, note: "free text" }), "publication_approvals_signature_check");
    await expectRefused(a.approve(a.owner, undefined, "5 hours"), "publication_approvals_expiry_check");
    await expectRefused(a.approve(a.owner, undefined, "-1 second"), "publication_approvals_expiry_check");
    await asApp(async () => {
      const counter = (n: number) => q("update auth_passkeys set counter = $2 where id = $1 returning counter::int", [a.key.id, n]);
      await counter(5);
      await a.approve();
      expect((await counter(2)).rows).toEqual([{ counter: 5 }]);
      await expectRefused(q("update publication_approvals set expires_at = now() where approval_id = $1", [a.id]), "publication_approvals_final");
    });
    for (const change of ["disable", "demote", "remove"]) {
      await transaction(async () => {
        if (change === "remove") await q("delete from auth_passkeys where id = $1", [a.key.id]);
        else await q(`update auth_users set ${change === "disable" ? "disabled_at = now()" : "role = 'operator'"} where id = $1`, [a.owner]);
        await expectRefused(a.consume(), "consumed_approvals_approver_current");
      });
    }
  });

  it("spends the exact approval once, before expiry, with the database clock", async () => {
    const a = await proposal();
    await expectRefused(a.consume(), "consumed_approvals_must_be_approved");
    await a.approve();
    for (const [field, value] of Object.entries(a.spent)) {
      if (field === "approval_id" || field === "consumed_by") continue;
      await expectRefused(a.consume({ [field]: typeof value === "number" ? 99 : "other" }), "consumed_approvals_envelope_fk");
    }
    await expectRefused(a.consume({ consumed_by: "free text" }), "consumed_approvals_actor_check");
    await asApp(() => a.consume());
    await expect(a.consume()).rejects.toMatchObject({ code: "23505" });
    await expectRefused(q(revoke, [a.id, a.owner]), "publication_approvals_consumed");
    const late = await proposal();
    await late.approve(late.owner, undefined, "100 milliseconds");
    await q("select pg_sleep(0.12)");
    await expectRefused(late.consume({ consumed_at: "2001-01-01" }), "consumed_approvals_not_expired");
  });

  it("lets access removal lock the approval while consumption waits for the user or passkey", async () => {
    for (const action of ["disable", "revoke", "recover"]) {
      const a = await approved();
      const actor = await seedUser(t.sql, "owner");
      await twoConnections(t, async (restrict, spend, waits) => {
        if (action === "disable") await restrict.query("update auth_users set disabled_at = now() where id = $1", [a.owner]);
        if (action === "recover") await restrict.query("select id from auth_users where id = $1 for no key update", [a.owner]);
        // Also exercise a passkey-only lock, even though Auth normally locks the user first.
        if (action === "revoke") await restrict.query("delete from auth_passkeys where id = $1", [a.key.id]);
        const refused = expectRefused(insert(spend, "consumed_approvals", a.spent), "consumed_approvals_approver_current");
        await waits(spend);
        if (action !== "revoke") await restrict.query("delete from auth_passkeys where user_id = $1", [a.owner]);
        expect((await restrict.query(revoke, [a.id, actor])).rowCount).toBe(1);
        await restrict.query("commit");
        await refused;
      });
      expect((await q("select from consumed_approvals where approval_id = $1", [a.id])).rowCount).toBe(0);
    }
  });

  it("rechecks a racing withdrawal under lock and protects a consumption that got there first", async () => {
    const a = await approved();
    await twoConnections(t, async (withdraw, spend, waits) => {
      await withdraw.query(revoke, [a.id, a.owner]);
      const refused = expectRefused(insert(spend, "consumed_approvals", a.spent), "consumed_approvals_must_be_approved");
      await waits(spend);
      await withdraw.query("commit");
      await refused;
    });
    const b = await approved();
    await twoConnections(t, async (spend, withdraw, waits) => {
      await insert(spend, "consumed_approvals", b.spent);
      const refused = expectRefused(withdraw.query(revoke, [b.id, b.owner]), "publication_approvals_consumed");
      await waits(withdraw);
      await spend.query("commit");
      await refused;
    });
  });

  it("still disables the owner if consumption finished before the user lock", async () => {
    const a = await approved();
    const actor = await seedUser(t.sql, "owner");
    await twoConnections(t, async (spend, restrict, waits) => {
      await insert(spend, "consumed_approvals", a.spent);
      const disabling = restrict.query("update auth_users set disabled_at = now() where id = $1", [a.owner]);
      await waits(restrict);
      await spend.query("commit");
      await disabling;
      await restrict.query("delete from auth_passkeys where user_id = $1", [a.owner]);
      // Auth must skip spent approvals in a fresh statement after locking the user.
      const withdrawn = await restrict.query(`${revoke} and not exists
        (select 1 from consumed_approvals where approval_id = $1)`, [a.id, actor]);
      expect(withdrawn.rowCount).toBe(0);
      await restrict.query("commit");
    });
    expect((await q("select from auth_users where id = $1 and disabled_at is not null", [a.owner])).rowCount).toBe(1);
  });

  it("grants only the listed columns and enforces append-only and no-delete even for the owner", async () => {
    const a = await approved();
    const row = (await batch())();
    await insert(t.sql, "card_entitlements", row);
    await reinstate("copy", row.copy_id, a.owner);
    await a.consume();
    const grants: Record<string, string[]> = {
      edition_pointers: ["bundle_sha256", "bundle_url", "min_shell_version", "generic_public", "status", "publication_rev", "rights_rev", "release_epoch"],
      card_entitlements: ["status", "personalized_media_prefix"],
      publication_approvals: ["status", "approver_id", "envelope_digest", "signature", "expires_at", "revoked_by"],
      card_batches: [], reinstatements: [], consumed_approvals: [],
    };
    for (const [table, columns] of Object.entries(grants)) {
      const { rows } = await q(`select column_name from information_schema.column_privileges
        where table_schema = 'public' and table_name = $1 and grantee = 'rapt_app' and privilege_type = 'UPDATE' order by 1`, [table]);
      expect(rows.map(r => r.column_name), table).toEqual(columns.sort());
      const rule = columns.length ? "no_delete" : "append_only";
      for (const change of [`delete from ${table}`, `truncate ${table} cascade`]) {
        await expectRefused(q(change), rule);
        await asApp(() => expect(q(change)).rejects.toMatchObject({ code: "42501" }));
      }
    }
    for (const [table, column] of Object.entries({
      card_batches: "quantity", consumed_approvals: "consumed_by", reinstatements: "decision_ref",
      edition_pointers: "design_id", card_entitlements: "key_id", publication_approvals: "nonce",
    })) {
      const statement = `update ${table} set ${column} = ${column}`;
      if (!grants[table]!.length) await expectRefused(q(statement), "append_only");
      await asApp(() => expect(q(statement)).rejects.toMatchObject({ code: "42501" }));
    }
  });
});
