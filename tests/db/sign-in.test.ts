import { eq, sql } from "drizzle-orm";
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
  /** Runs `work` in a transaction that is rolled back. */
  const undone = async (work: () => Promise<void>) => {
    await q("begin");
    try {
      await work();
    } finally {
      await q("rollback");
    }
  };
  /** An owner who can invite. */
  const seedInviter = async () => {
    const owner = await seedUser(t.sql, "owner");
    await seedPasskey(t.sql, owner);
    return owner;
  };
  const inviteOf = async (id: string) => (await q("select * from auth_enrollment_invites where id = $1", [id])).rows[0];
  /** Keep testing the enrolment rules for invites already spent before migration 0014. */
  const previouslySpent = async (invite: string, credential: string) => {
    await expectRefused(spendInvite(t.sql, invite, credential), "auth_enrollment_invites_credential_exists");
    await q("begin");
    try {
      await q("set local session_replication_role = replica");
      await spendInvite(t.sql, invite, credential);
      await q("commit");
    } catch (error) {
      await q("rollback");
      throw error;
    }
  };
  const auditOf = async (type: string, id: string) =>
    (await q("select action, actor_id, actor_kind, actor_role, outcome, details from audit_log where target_type = $1 and target_id = $2 order by id", [type, id])).rows;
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
      expect(await auditOf("passkey", id)).toEqual([{ action: "auth.enroll_passkey", actor_id: person, actor_kind: "human", actor_role: "operator", outcome: "allowed", details: { invite_id: invite } }]);
      expect((await inviteOf(invite)).enrolled_at).toBeInstanceOf(Date);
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

    it.each(["do nothing", "do update set name = 'other'"])("that ends in ON CONFLICT %s uses no invite and records nothing", async (action) => {
      const person = await seedUser(t.sql, "operator");
      const there = await seedPasskey(t.sql, await seedUser(t.sql, "operator"));
      const [invite, credential] = [await seedInvite(t.sql, person), uid("cred")];
      await spendInvite(t.sql, invite, credential);
      const before = await auditOf("passkey", there.id);
      await t.database.db.execute(sql`insert into auth_passkeys (id, user_id, public_key, credential_id, counter, device_type, backed_up)
        values (${there.id}, ${person}, 'x', ${credential}, 0, 'singleDevice', false) on conflict (id) ${sql.raw(action)}`);
      expect(await passkeysOf(person)).toEqual([]);
      expect((await inviteOf(invite)).enrolled_at).toBeNull();
      expect(await auditOf("passkey", there.id)).toEqual(before);
      await insert(t.sql, "auth_passkeys", passkeyRow(person, credential)); // The invite still counts.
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
      await undone(async () => {
        const invite = await seedInvite(t.sql, person);
        await spendInvite(t.sql, invite, credential);
        // It ends after the start of this transaction and before the passkey arrives.
        await q("set local session_replication_role = replica");
        await q("update auth_enrollment_invites set expires_at = clock_timestamp() where id = $1", [invite]);
        await q("set local session_replication_role = origin");
        await refuseInsert("auth_passkeys_invite_required", "auth_passkeys", passkeyRow(person, credential));
      });
      await spendInvite(t.sql, await seedInvite(t.sql, person), credential);
      for (const write of [() => seedInvite(t.sql, person), () => insert(t.sql, "auth_passkeys", passkeyRow(person, credential))]) {
        await q("begin isolation level repeatable read");
        await expectRefused(write(), "read_committed_required");
        await q("rollback");
      }
      await q("update auth_users set disabled_at = now() where id = $1", [person]);
      await refuseInsert("auth_passkeys_enabled_user", "auth_passkeys", passkeyRow(person, credential));
      await expectRefused(seedInvite(t.sql, person), "auth_enrollment_invites_enabled_user");
      await expectRefused(seedInvite(t.sql, person, { created_by: await seedInviter() }), "auth_enrollment_invites_enabled_user");
    });
  });

  it.each(["do nothing", "do update set token_sha256 = excluded.token_sha256"])("cancels no invite when a new one ends in ON CONFLICT %s", async (action) => {
    const [owner, person] = [await seedInviter(), await seedUser(t.sql, "operator")];
    const invite = await seedInvite(t.sql, person);
    await t.database.db.execute(sql`insert into auth_enrollment_invites (id, token_sha256, user_id, created_by, expires_at)
      values (${uid("i")}, (select token_sha256 from auth_enrollment_invites where id = ${invite}), ${person}, ${owner}, now() + interval '1 hour')
      on conflict (token_sha256) ${sql.raw(action)}`);
    const { rows } = await q("select id, cancelled_at from auth_enrollment_invites where user_id = $1", [person]);
    expect(rows).toEqual([{ id: invite, cancelled_at: null }]);
  });

  it("leaves one invite open when one statement stores several for a person", async () => {
    const person = await seedUser(t.sql, "operator");
    const before = await seedInvite(t.sql, person);
    await q(`insert into auth_enrollment_invites (id, token_sha256, user_id, expires_at)
      select $1 || n, repeat(n::text, 64), $1, now() + interval '1 hour' from generate_series(1, 3) n`, [person]);
    const { rows } = await q("select id from auth_enrollment_invites where user_id = $1 and cancelled_at is null", [person]);
    expect(rows).toHaveLength(1);
    expect(rows[0].id).not.toBe(before);
  });

  it("dates an invite itself, so none lasts longer than a day", async () => {
    const person = await seedUser(t.sql, "operator");
    const far = Date.UTC(3000, 0, 1);
    await expectRefused(seedInvite(t.sql, person, { created_at: new Date(far), expires_at: new Date(far + 3_600_000) }), "auth_enrollment_invites_expiry_check");
    await undone(async () => {
      for (const created_at of [new Date(far), new Date(0)]) {
        const id = await seedInvite(t.sql, person, { created_at });
        // By the clock: later than the start of this transaction.
        const { rows } = await q("select created_at > now() and created_at <= clock_timestamp() as is_now from auth_enrollment_invites where id = $1", [id]);
        expect(rows).toEqual([{ is_now: true }]);
      }
    });
  });

  it("records a new person with their role, or refuses them", async () => {
    const add = (id: string, role: "owner" | "agent") => t.database.db.insert(schema.authUsers).values({ id, name: "x", email: `${id}@example.test`, role });
    const added = (role: string) => ({ action: "auth.add_user", actor_id: "database", actor_kind: "system", actor_role: null, outcome: "allowed", details: { to_status: role } });
    const [owner, agent] = [uid("usr"), uid("usr")];
    await add(owner, "owner"); // Never enrols.
    await add(agent, "agent");
    expect(await auditOf("user", owner)).toEqual([added("owner")]);
    expect(await auditOf("user", agent)).toEqual([added("agent")]);
    // Nobody is added here, so only the change counts.
    await add(owner, "agent").onConflictDoNothing();
    expect(await auditOf("user", owner)).toEqual([added("owner")]);
    await add(owner, "agent").onConflictDoUpdate({ target: schema.authUsers.id, set: { role: "agent" } });
    expect((await auditOf("user", owner)).map((row) => row.action)).toEqual(["auth.add_user", "auth.change_role"]);
    const refused = uid("usr");
    await refuseInsert("auth_users_email_lowercase_check", "auth_users", { id: refused, name: "x", email: "X@example.test", role: "owner" });
    await q("alter table audit_log add constraint no_add check (action <> 'auth.add_user') not valid");
    try {
      await expectRefused(add(refused, "owner"), "no_add");
    } finally {
      await q("alter table audit_log drop constraint no_add");
    }
    expect((await q("select from auth_users where id = $1", [refused])).rowCount).toBe(0);
    expect(await auditOf("user", refused)).toEqual([]);
  });

  it("records every change of a role or of somebody's access, or refuses the change", async () => {
    const person = await seedUser(t.sql, "operator");
    const changes = async () => (await auditOf("user", person)).slice(1); // The first says that they were added.
    const users = schema.authUsers;
    const change = (values: Partial<typeof users.$inferInsert>) => t.database.db.update(users).set(values).where(eq(users.id, person));
    const row = (action: string, from: string, to: string) =>
      ({ action, actor_id: "database", actor_kind: "system", actor_role: null, outcome: "allowed", details: { from_status: from, to_status: to } });
    await change({ name: "Other", role: "operator", disabledAt: null });
    expect(await changes()).toEqual([]);
    await change({ role: "owner" });
    await change({ disabledAt: new Date(1_000) });
    await change({ disabledAt: new Date(2_000) });
    await change({ disabledAt: null, role: "agent" });
    const written = [
      row("auth.change_role", "operator", "owner"),
      row("auth.change_access", "enabled", "disabled"),
      row("auth.change_access", "disabled", "disabled"),
      row("auth.change_role", "owner", "agent"),
      row("auth.change_access", "disabled", "enabled"),
    ];
    expect(await changes()).toEqual(written);
    await q("alter table audit_log add constraint no_change check (action not like 'auth.change%') not valid");
    try {
      await expectRefused(change({ role: "owner" }), "no_change");
    } finally {
      await q("alter table audit_log drop constraint no_change");
    }
    expect((await q("select role from auth_users where id = $1", [person])).rows).toEqual([{ role: "agent" }]);
    // The person stays, under the same id and with the time they were added.
    const { rows } = await q(`select array_agg(attname::text order by attname) as names from pg_attribute
      where attrelid = 'auth_users'::regclass and attnum > 0 and has_column_privilege('rapt_app', attrelid, attnum, 'update')`);
    expect(rows[0].names).toEqual(["disabled_at", "email", "email_verified", "image", "name", "role", "updated_at"]);
    await refuse("no_delete", "delete from auth_users where id = $1", [person]);
    for (const denied of [`delete from auth_users where id = '${person}'`, `update auth_users set id = 'other' where id = '${person}'`]) {
      await expect(t.database.db.execute(sql.raw(denied))).rejects.toMatchObject({ sqlState: "42501" });
    }
  });

  it("takes only ids that the audit log takes", async () => {
    const person = await seedUser(t.sql, "operator");
    for (const id of ["a.b", "a@example.test", "", "_a", "x".repeat(129)]) {
      await refuseInsert("auth_users_id_check", "auth_users", { id, name: "x", email: `${uid("e")}@example.test`, role: "operator" });
      await expectRefused(seedInvite(t.sql, person, { id }), "auth_enrollment_invites_id_check");
      await refuseInsert("auth_passkeys_id_check", "auth_passkeys", { ...passkeyRow(person, uid("cred")), id });
    }
  });

  it("takes only usable keys, counters and times", async () => {
    const person = await seedUser(t.sql, "operator");
    const { id: passkey } = await seedPasskey(t.sql, person);
    for (const wrong of [{ credential_id: "" }, { public_key: "" }, { counter: -1 }]) {
      await refuseInsert("auth_passkeys_key_check", "auth_passkeys", { ...passkeyRow(person, uid("cred")), ...wrong });
    }
    const other = await seedUser(t.sql, "operator");
    const invite = await seedInvite(t.sql, other);
    await refuse("auth_enrollment_invites_credential_check", "update auth_enrollment_invites set consumed_at = now(), credential_id = '' where id = $1", [invite]);
    for (const never of ["infinity", "-infinity"]) {
      await refuse("auth_users_times_check", "update auth_users set disabled_at = $2 where id = $1", [person, never]);
      await refuseInsert("auth_passkeys_times_check", "auth_passkeys", { ...passkeyRow(person, uid("cred")), created_at: never });
      for (const change of ["cancelled_at = $2", "consumed_at = $2, credential_id = 'c'"]) {
        await refuse("auth_enrollment_invites_times_check", `update auth_enrollment_invites set ${change} where id = $1`, [invite, never]);
      }
      await refuseInsert("auth_sessions_times_check", "auth_sessions", { id: uid("s"), token: uid("t"), user_id: person, passkey_id: passkey, expires_at: never });
      await refuseInsert("auth_accounts_times_check", "auth_accounts", { id: uid("a"), account_id: "a", provider_id: "p", user_id: person, access_token_expires_at: never });
      await refuseInsert("auth_verifications_times_check", "auth_verifications", { id: uid("v"), identifier: "i", value: "v", expires_at: never });
      await refuseInsert("auth_rate_limits_times_check", "auth_rate_limits", { key: uid("k"), count: 1, window_ends_at: never });
    }
  });

  it("locks the two people of an invite in the order of their ids", async () => {
    const [low, high] = [uid("a"), uid("b")];
    // Stored the other way round, which is how a scan would find them.
    for (const id of [high, low]) await insert(t.sql, "auth_users", { id, name: id, email: `${id}@example.test`, role: "owner" });
    await seedPasskey(t.sql, high);
    await seedPasskey(t.sql, low);
    for (const [person, creator] of [[low, high], [high, low]] as const) {
      await other(async (holder) => {
        await holder.query("select from auth_users where id = $1 for no key update", [low]);
        const late = new pg.Client(t.connection());
        await late.connect();
        try {
          for (const scan of ["indexscan", "bitmapscan"]) await late.query(`set enable_${scan} = off`);
          const stored = seedInvite(late, person, { created_by: creator });
          stored.catch(() => {}); // Awaited below, unless something else fails first.
          await waitsForLock(late);
          await holder.query("select from auth_users where id = $1 for no key update nowait", [high]);
          await holder.query("rollback");
          await stored;
        } finally {
          await late.end();
        }
      });
    }
  });

  it("lets two owners invite each other when each locks both people first, in the order of their ids", async () => {
    const [one, two] = [await seedInviter(), await seedInviter()];
    const lock = (client: pg.Client) => client.query("select from auth_users where id in ($1, $2) order by id for no key update", [one, two]);
    await other(async (first) => {
      await other(async (second) => {
        await lock(first);
        const locked = lock(second);
        await waitsForLock(second);
        const invites = [await seedInvite(first, two, { created_by: one })];
        await first.query("commit");
        await locked;
        invites.push(await seedInvite(second, one, { created_by: two }));
        await second.query("commit");
        for (const id of invites) expect(await inviteOf(id)).toMatchObject({ cancelled_at: null });
      });
    });
  });

  it("marks one invite used for a credential, and none that has expired", async () => {
    const [owner, person] = [await seedInviter(), await seedUser(t.sql, "operator")];
    const { credentialId } = await seedPasskey(t.sql, person);
    const second = await seedInvite(t.sql, person, { created_by: owner });
    await previouslySpent(second, credentialId);
    const invites = schema.authEnrollmentInvites;
    await expectRefused(t.database.db.update(invites).set({ enrolledAt: new Date() }).where(eq(invites.id, second)), "auth_enrollment_invites_enrolled_idx");
    await undone(async () => {
      // Without the used invite, and expired after the start of this transaction.
      await q("delete from auth_enrollment_invites where user_id = $1 and id <> $2", [person, second]);
      await q("set local session_replication_role = replica");
      await q("update auth_enrollment_invites set expires_at = clock_timestamp() where id = $1", [second]);
      await q("set local session_replication_role = origin");
      await refuse("auth_enrollment_invites_enrolled_passkey", "update auth_enrollment_invites set enrolled_at = clock_timestamp() where id = $1", [second]);
    });
    expect((await inviteOf(second)).enrolled_at).toBeNull();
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
    // Being a member of the owner is not enough without its rights.
    const [holder, member] = [uid("holder"), uid("member")];
    await undone(async () => {
      await q(`create role ${holder}; create role ${member} noinherit in role ${holder}`);
      await q(`grant usage, create on schema public to ${holder}`);
      await q(`alter table auth_enrollment_invites owner to ${holder}`);
      await q(`grant rapt_app to ${member} with inherit true`);
      await q(`set local role ${member}`);
      await expectRefused(seedInvite(t.sql, person), "auth_enrollment_invites_operator_only");
    });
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
    for (const change of ["id = 'other'", "created_at = created_at - interval '1 minute'", `user_id = '${somebody}'`, "expires_at = expires_at + interval '1 minute'", `token_sha256 = '${sha256("x")}'`, `created_by = '${somebody}'`]) {
      await refuse("auth_enrollment_invites_frozen", ...set(first, change));
    }
    await refuse("auth_enrollment_invites_spent_check", ...set(first, "consumed_at = now()"));
    await refuse("auth_enrollment_invites_enrolled_passkey", ...set(first, "enrolled_at = now()"));
    await spendInvite(t.sql, first, "c1");
    // Not used while its passkey is missing, whatever other passkeys there are.
    await seedPasskey(t.sql, await seedUser(t.sql, "operator"));
    await refuse("auth_enrollment_invites_enrolled_passkey", ...set(first, "enrolled_at = now()"));
    for (const change of ["credential_id = 'c2'", "consumed_at = consumed_at + interval '1 second'", "consumed_at = null, credential_id = null"]) await refuse("auth_enrollment_invites_final", ...set(first, change));
    // The next invite cancels it for good; another person's stays as it is.
    const theirs = await seedInvite(t.sql, somebody);
    await seedInvite(t.sql, person);
    const { rows } = await q("select id, cancelled_at is not null as cancelled from auth_enrollment_invites where id = any ($1)", [[first, theirs]]);
    expect(new Map(rows.map((r) => [r.id, r.cancelled]))).toEqual(new Map([[first, true], [theirs, false]]));
    for (const change of ["cancelled_at = null", "cancelled_at = cancelled_at + interval '1 second'"]) await refuse("auth_enrollment_invites_final", ...set(first, change));
    const open = await seedInvite(t.sql, person);
    await q(...set(open, "cancelled_at = now()"));
    await refuse("auth_enrollment_invites_final", ...set(open, "consumed_at = now(), credential_id = 'c3'"));
    // A used one is not cancelled by the next.
    const { credentialId } = await seedPasskey(t.sql, somebody);
    const owner = await seedUser(t.sql, "owner");
    await seedPasskey(t.sql, owner);
    const next = await seedInvite(t.sql, somebody, { created_by: owner });
    const used = await q("select id, cancelled_at from auth_enrollment_invites where credential_id = $1", [credentialId]);
    expect(used.rows).toEqual([{ id: expect.any(String), cancelled_at: null }]);
    for (const change of ["enrolled_at = null", "enrolled_at = enrolled_at + interval '1 second'"]) await refuse("auth_enrollment_invites_final", ...set(used.rows[0].id, change));
    // Another person's passkey does not make an invite used, and one is not used and cancelled at once.
    const { credentialId: foreign } = await seedPasskey(t.sql, await seedUser(t.sql, "operator"));
    const third = await seedInvite(t.sql, person);
    await previouslySpent(third, foreign);
    await refuse("auth_enrollment_invites_enrolled_passkey", ...set(third, "enrolled_at = now()"));
    await previouslySpent(next, credentialId);
    await refuse("auth_enrollment_invites_enrolled_check", ...set(next, "enrolled_at = now(), cancelled_at = now()"));
    // Nor does another passkey of the same person.
    const last = await seedInvite(t.sql, somebody, { created_by: owner });
    await spendInvite(t.sql, last, "c4");
    await refuse("auth_enrollment_invites_enrolled_passkey", ...set(last, "enrolled_at = now()"));
  });

  it("keeps a passkey what it is, and its counter from going back", async () => {
    const person = await seedUser(t.sql, "operator");
    const { id } = await seedPasskey(t.sql, person);
    for (const change of ["id = 'other'", "created_at = created_at - interval '1 second'", "device_type = 'multiDevice'", "backed_up = true", "credential_id = 'other'", "public_key = 'other'", `user_id = '${await seedUser(t.sql, "owner")}'`]) {
      await refuse("auth_passkeys_frozen", `update auth_passkeys set ${change} where id = $1`, [id]);
    }
    for (const counter of [10, 3, 0]) await q("update auth_passkeys set counter = $2, name = 'blue key' where id = $1", [id, counter]);
    expect((await q("select counter::int, name from auth_passkeys where id = $1", [id])).rows).toEqual([{ counter: 10, name: "blue key" }]);
  });

  it("gives an agent no session, passkey or invite, and ends a session with its passkey", async () => {
    const [agent, human] = [await seedUser(t.sql, "agent"), await seedUser(t.sql, "operator")];
    const key = await seedPasskey(t.sql, human);
    const session = { id: uid("s"), token: uid("t"), user_id: human, passkey_id: key.id, expires_at: new Date(Date.now() + 60_000) };
    await expectRefused(seedInvite(t.sql, agent), "auth_enrollment_invites_human_user_fk");
    await expectRefused(seedInvite(t.sql, agent, { user_kind: "agent" }), "auth_enrollment_invites_human_only_check");
    await refuseInsert("auth_passkeys_human_user_fk", "auth_passkeys", passkeyRow(agent, uid("cred")));
    await refuseInsert("auth_sessions_human_only_check", "auth_sessions", { ...session, user_id: agent, user_kind: "agent" });
    // A session needs a passkey of the same person.
    await refuseInsert("auth_sessions_passkey_fk", "auth_sessions", { ...session, user_id: await seedUser(t.sql, "operator") });
    await insert(t.sql, "auth_sessions", session);
    // Somebody who can sign in cannot be turned into an agent.
    await expect(q("update auth_users set role = 'agent' where id = $1", [human])).rejects.toMatchObject({ code: "23503" });
    await q("delete from auth_passkeys where id = $1", [key.id]);
    expect((await q("select 1 from auth_sessions where user_id = $1", [human])).rowCount).toBe(0);
    await refuseInsert("auth_accounts_no_password_check", "auth_accounts", { id: uid("a"), account_id: human, provider_id: "credential", user_id: human, password: "x" });
  });
});
