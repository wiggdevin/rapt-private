import pg from "pg";
import { describe, expect, it } from "vitest";
import * as schema from "../../src/db/schema.js";
import { insert, passkeyRow, type Row, seedInvite, seedPasskey, seedUser, sha256, spendInvite, uid } from "./fixtures.js";
import { describeWithDatabase, expectRefused } from "./support.js";

describeWithDatabase("sign-in tables", (t) => {
  const q = (text: string, values: unknown[] = []) => t.sql.query(text, values);
  const refuse = (rule: string, text: string, values: unknown[] = []) => expectRefused(q(text, values), rule);
  const refuseInsert = (rule: string, table: string, row: Row) => expectRefused(insert(t.sql, table, row), rule);
  const passkeysOf = async (userId: string) => (await q("select id from auth_passkeys where user_id = $1", [userId])).rows.map((r) => r.id);

  /** A second connection with a transaction of its own. */
  const other = async (work: (client: pg.Client) => Promise<void>) => {
    const client = new pg.Client(t.connection());
    await client.connect();
    try {
      await client.query("begin");
      await work(client);
    } finally {
      await client.end();
    }
  };
  const waitsForLock = async (client: pg.Client) => {
    const pid = (client as unknown as { processID: number }).processID;
    await expect.poll(async () => (await q("select wait_event_type as w from pg_stat_activity where pid = $1", [pid])).rows[0].w, { interval: 10 }).toBe("Lock");
  };

  describe("an enrolment", () => {
    it("stores the passkey its invite was spent on, once, and records which invite that was", async () => {
      const person = await seedUser(t.sql, "operator");
      const [invite, credential] = [await seedInvite(t.sql, person), uid("cred")];
      await refuseInsert("auth_passkeys_invite_required", "auth_passkeys", passkeyRow(person, credential));
      await spendInvite(t.sql, invite, credential);
      await refuseInsert("auth_passkeys_invite_required", "auth_passkeys", passkeyRow(person, uid("cred")));
      await refuseInsert("auth_passkeys_invite_required", "auth_passkeys", passkeyRow(await seedUser(t.sql, "operator"), credential));
      // As the application, whose rights have to cover what the trigger does.
      const id = uid("pk");
      await t.database.db.insert(schema.authPasskeys).values({ id, userId: person, publicKey: "x", credentialID: credential, counter: 0, deviceType: "singleDevice", backedUp: false });
      const audit = await q("select action, actor_id, actor_role, outcome, details from audit_log where target_type = 'passkey' and target_id = $1", [id]);
      expect(audit.rows).toEqual([{ action: "auth.enroll_passkey", actor_id: person, actor_role: "operator", outcome: "allowed", details: { invite_id: invite } }]);
      // Removing it does not open the way back.
      await q("delete from auth_passkeys where user_id = $1", [person]);
      await refuseInsert("auth_passkeys_invite_required", "auth_passkeys", passkeyRow(person, credential));
    });

    it("leaves neither a passkey nor a used invite when the audit row cannot be written", async () => {
      const person = await seedUser(t.sql, "owner");
      const [invite, credential] = [await seedInvite(t.sql, person), uid("cred")];
      await spendInvite(t.sql, invite, credential);
      await q("alter table audit_log add constraint no_enrolment check (action <> 'auth.enroll_passkey') not valid");
      try {
        await refuseInsert("no_enrolment", "auth_passkeys", passkeyRow(person, credential));
      } finally {
        await q("alter table audit_log drop constraint no_enrolment");
      }
      expect((await q("select enrolled_at from auth_enrollment_invites where id = $1", [invite])).rows).toEqual([{ enrolled_at: null }]);
      expect(await passkeysOf(person)).toEqual([]);
    });

    // What becomes of the recovery's own invite must not matter to the older enrolment.
    const endings: Array<[string, (invite: string, person: string) => Promise<unknown>]> = [
      ["open", async () => {}],
      ["used", async (invite, person) => {
        const credential = uid("cred");
        await spendInvite(t.sql, invite, credential);
        await insert(t.sql, "auth_passkeys", passkeyRow(person, credential));
      }],
      ["deleted", (invite) => q("delete from auth_enrollment_invites where id = $1", [invite])],
    ];
    it.each(endings)("that began before a recovery is refused after it, with the recovery invite %s", async (_name, end) => {
      const owner = await seedUser(t.sql, "owner");
      await seedPasskey(t.sql, owner);
      const [old, credential] = [await seedInvite(t.sql, owner, { created_by: owner }), uid("cred")];
      await spendInvite(t.sql, old, credential);
      await q("delete from auth_passkeys where user_id = $1", [owner]);
      await end(await seedInvite(t.sql, owner), owner);
      const before = await passkeysOf(owner);
      await refuseInsert("auth_passkeys_invite_required", "auth_passkeys", passkeyRow(owner, credential));
      await q("delete from auth_enrollment_invites where id = $1", [old]);
      await refuseInsert("auth_passkeys_invite_required", "auth_passkeys", passkeyRow(owner, credential));
      expect(await passkeysOf(owner)).toEqual(before);
    });

    it("waits for a recovery that is committing, and is then refused", async () => {
      const owner = await seedUser(t.sql, "owner");
      const credential = uid("cred");
      await spendInvite(t.sql, await seedInvite(t.sql, owner), credential);
      await other(async (recovery) => {
        await seedInvite(recovery, owner);
        const late = new pg.Client(t.connection());
        await late.connect();
        try {
          const stored = expectRefused(insert(late, "auth_passkeys", passkeyRow(owner, credential)), "auth_passkeys_invite_required");
          await waitsForLock(late);
          await recovery.query("commit");
          await stored;
        } finally {
          await late.end();
        }
      });
      expect(await passkeysOf(owner)).toEqual([]);
    });

    it("that commits first stops a recovery that did not see its passkey", async () => {
      const owner = await seedUser(t.sql, "owner");
      const credential = uid("cred");
      await spendInvite(t.sql, await seedInvite(t.sql, owner), credential);
      await other(async (enrolment) => {
        await insert(enrolment, "auth_passkeys", passkeyRow(owner, credential));
        const recovery = new pg.Client(t.connection());
        await recovery.connect();
        try {
          const stored = expectRefused(seedInvite(recovery, owner), "auth_enrollment_invites_no_passkeys");
          await waitsForLock(recovery);
          await enrolment.query("commit");
          await stored;
        } finally {
          await recovery.end();
        }
      });
    });

    it("needs an enabled person, an invite that has not expired, and read committed", async () => {
      const person = await seedUser(t.sql, "operator");
      const credential = uid("cred");
      const times = { created_at: new Date(Date.now() - 60_000), expires_at: new Date(Date.now() - 1_000) };
      await spendInvite(t.sql, await seedInvite(t.sql, person, times), credential);
      await refuseInsert("auth_passkeys_invite_required", "auth_passkeys", passkeyRow(person, credential));
      await spendInvite(t.sql, await seedInvite(t.sql, person), credential);
      for (const write of [() => seedInvite(t.sql, person), () => insert(t.sql, "auth_passkeys", passkeyRow(person, credential))]) {
        await q("begin isolation level repeatable read");
        await expectRefused(write(), "read_committed_required");
        await q("rollback");
      }
      await q("update auth_users set disabled_at = now() where id = $1", [person]);
      await refuseInsert("auth_passkeys_enabled_user", "auth_passkeys", passkeyRow(person, credential));
      await expectRefused(seedInvite(t.sql, person), "auth_enrollment_invites_enabled_user");
    });
  });

  it("takes an invite from an enabled owner with a passkey, and one that nobody issued only from the owner of the table", async () => {
    const [owner, operator, person] = [await seedUser(t.sql, "owner"), await seedUser(t.sql, "operator"), await seedUser(t.sql, "operator")];
    await seedPasskey(t.sql, operator);
    const byApp = (createdBy: string | null) => {
      const id = uid("inv");
      return t.database.db.insert(schema.authEnrollmentInvites).values({ id, tokenSha256: sha256(id), userId: person, createdBy, expiresAt: new Date(Date.now() + 60_000) });
    };
    await expectRefused(byApp(null), "auth_enrollment_invites_operator_only");
    // The invited person, an operator with a passkey, an owner without one.
    for (const creator of [person, operator, owner]) await expectRefused(byApp(creator), "auth_enrollment_invites_creator");
    await seedPasskey(t.sql, owner);
    await byApp(owner);
    await q("update auth_users set disabled_at = now() where id = $1", [owner]);
    await expectRefused(byApp(owner), "auth_enrollment_invites_creator");
    // On a managed host the operator owns the tables and is no superuser.
    const role = uid("operator");
    await q("begin");
    try {
      await q(`create role ${role} in role rapt_app`);
      await q(`grant usage, create on schema public to ${role}`);
      await q("savepoint member");
      await q(`set local role ${role}`);
      await expectRefused(seedInvite(t.sql, person), "auth_enrollment_invites_operator_only");
      await q("rollback to member");
      for (const table of ["auth_users", "auth_passkeys", "auth_enrollment_invites"]) await q(`alter table ${table} owner to ${role}`);
      await q(`set local role ${role}`);
      await seedInvite(t.sql, person);
    } finally {
      await q("rollback");
    }
  });

  it("refuses an invite whose creator is losing access at that moment", async () => {
    const [owner, person] = [await seedUser(t.sql, "owner"), await seedUser(t.sql, "operator")];
    await seedPasskey(t.sql, owner);
    await other(async (recovery) => {
      await recovery.query("select 1 from auth_users where id = $1 for no key update", [owner]);
      await recovery.query("delete from auth_passkeys where user_id = $1", [owner]);
      const late = new pg.Client(t.connection());
      await late.connect();
      try {
        const stored = expectRefused(seedInvite(late, person, { created_by: owner }), "auth_enrollment_invites_creator");
        await waitsForLock(late);
        await recovery.query("commit");
        await stored;
      } finally {
        await late.end();
      }
    });
  });

  it("keeps an invite to its person and time, and never takes back that it was spent, cancelled or used", async () => {
    const [person, somebody] = [await seedUser(t.sql, "operator"), await seedUser(t.sql, "operator")];
    const set = (id: string, change: string): [string, unknown[]] => [`update auth_enrollment_invites set ${change} where id = $1`, [id]];
    for (const wrong of ["consumed_at", "cancelled_at", "enrolled_at"]) {
      await expectRefused(seedInvite(t.sql, person, { [wrong]: new Date() }), "auth_enrollment_invites_start_open");
    }
    const day = 86_400_000;
    await expectRefused(seedInvite(t.sql, person, { expires_at: new Date(Date.now() + day + 60_000) }), "auth_enrollment_invites_expiry_check");
    const first = await seedInvite(t.sql, person);
    for (const change of [`user_id = '${somebody}'`, "expires_at = expires_at + interval '1 minute'", `token_sha256 = '${sha256("x")}'`, `created_by = '${somebody}'`]) {
      await refuse("auth_enrollment_invites_frozen", ...set(first, change));
    }
    await refuse("auth_enrollment_invites_spent_check", ...set(first, "consumed_at = now()"));
    await refuse("auth_enrollment_invites_enrolled_check", ...set(first, "enrolled_at = now()"));
    await spendInvite(t.sql, first, "c1");
    for (const change of ["credential_id = 'c2'", "consumed_at = null, credential_id = null"]) await refuse("auth_enrollment_invites_final", ...set(first, change));
    // The next invite cancels it for good; another person's stays as it is.
    const theirs = await seedInvite(t.sql, somebody);
    await seedInvite(t.sql, person);
    const { rows } = await q("select id, cancelled_at is not null as cancelled from auth_enrollment_invites where id = any ($1)", [[first, theirs]]);
    expect(new Map(rows.map((r) => [r.id, r.cancelled]))).toEqual(new Map([[first, true], [theirs, false]]));
    await refuse("auth_enrollment_invites_final", ...set(first, "cancelled_at = null"));
    // A used one is not cancelled by the next.
    const { credentialId } = await seedPasskey(t.sql, somebody);
    const owner = await seedUser(t.sql, "owner");
    await seedPasskey(t.sql, owner);
    await seedInvite(t.sql, somebody, { created_by: owner });
    const used = await q("select id, cancelled_at from auth_enrollment_invites where credential_id = $1", [credentialId]);
    expect(used.rows).toEqual([{ id: expect.any(String), cancelled_at: null }]);
    await refuse("auth_enrollment_invites_final", ...set(used.rows[0].id, "enrolled_at = null"));
  });

  it("keeps a passkey what it is, and its counter from going back", async () => {
    const person = await seedUser(t.sql, "operator");
    const { id } = await seedPasskey(t.sql, person);
    for (const change of ["credential_id = 'other'", "public_key = 'other'", `user_id = '${await seedUser(t.sql, "owner")}'`]) {
      await refuse("auth_passkeys_frozen", `update auth_passkeys set ${change} where id = $1`, [id]);
    }
    for (const counter of [10, 3]) await q("update auth_passkeys set counter = $2, name = 'blue key' where id = $1", [id, counter]);
    expect((await q("select counter::int, name from auth_passkeys where id = $1", [id])).rows).toEqual([{ counter: 10, name: "blue key" }]);
  });

  it("gives an agent no session, passkey or invite, and ends a session with its passkey", async () => {
    const [agent, human] = [await seedUser(t.sql, "agent"), await seedUser(t.sql, "operator")];
    const key = await seedPasskey(t.sql, human);
    const session = { id: uid("s"), token: uid("t"), user_id: human, passkey_id: key.id, expires_at: new Date(Date.now() + 60_000) };
    await expectRefused(seedInvite(t.sql, agent), "auth_enrollment_invites_human_user_fk");
    await expectRefused(seedInvite(t.sql, agent, { user_kind: "agent" }), "auth_enrollment_invites_human_only_check");
    await refuseInsert("auth_passkeys_invite_required", "auth_passkeys", passkeyRow(agent, uid("cred")));
    await refuseInsert("auth_sessions_human_only_check", "auth_sessions", { ...session, user_id: agent, user_kind: "agent" });
    // A session needs a passkey of the same person.
    await refuseInsert("auth_sessions_passkey_fk", "auth_sessions", { ...session, user_id: await seedUser(t.sql, "operator") });
    // The tables refuse an agent by themselves too, without the rules above.
    await q("begin");
    await q("alter table auth_passkeys disable trigger auth_passkeys_guard");
    await refuseInsert("auth_passkeys_human_user_fk", "auth_passkeys", passkeyRow(agent, uid("cred")));
    await q("rollback");
    await insert(t.sql, "auth_sessions", session);
    // Somebody who can sign in cannot be turned into an agent.
    await expect(q("update auth_users set role = 'agent' where id = $1", [human])).rejects.toMatchObject({ code: "23503" });
    await q("delete from auth_passkeys where id = $1", [key.id]);
    expect((await q("select 1 from auth_sessions where user_id = $1", [human])).rowCount).toBe(0);
    await refuseInsert("auth_accounts_no_password_check", "auth_accounts", { id: uid("a"), account_id: human, provider_id: "credential", user_id: human, password: "x" });
  });
});
