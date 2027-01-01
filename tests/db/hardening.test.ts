import { sql } from "drizzle-orm";
import { expect, it } from "vitest";
import { insert, seedInvite, seedPasskey, seedUser, sha256, uid } from "./fixtures.js";
import { describeWithDatabase, expectRefused } from "./support.js";

describeWithDatabase("database hardening", (t) => {
  it("pins every public rapt function to the catalog and temporary schema", async () => {
    const { rows } = await t.sql.query(`select proname, proconfig from pg_proc
      where pronamespace = 'public'::regnamespace and proname ~ '^rapt_'
        and (proconfig @> array['search_path=pg_catalog, pg_temp']) is not true`);
    expect(rows).toEqual([]);
  });

  it("withholds CREATE on the public schema from PUBLIC", async () => {
    const { rows } = await t.sql.query("select has_schema_privilege('public', 'public', 'CREATE') as allowed");
    expect(rows).toEqual([{ allowed: false }]);
  });

  it("refuses an enrolled credential even after the used invite is deleted", async () => {
    const owner = await seedUser(t.sql, "owner");
    const { credentialId } = await seedPasskey(t.sql, owner);
    const removed = await t.sql.query("delete from auth_enrollment_invites where credential_id = $1 and enrolled_at is not null", [credentialId]);
    expect(removed.rowCount).toBe(1);
    const invite = await seedInvite(t.sql, owner, { created_by: owner });
    await expectRefused(t.database.db.execute(sql`update auth_enrollment_invites
      set consumed_at = clock_timestamp(), credential_id = ${credentialId}
      where id = ${invite} and expires_at > clock_timestamp()`), "auth_enrollment_invites_credential_exists");
    const { rows } = await t.sql.query("select consumed_at, credential_id, enrolled_at from auth_enrollment_invites where id = $1", [invite]);
    expect(rows).toEqual([{ consumed_at: null, credential_id: null, enrolled_at: null }]);
  });

  it("requires strings for individual rollback targets and signature values", async () => {
    const proposer = await seedUser(t.sql, "agent");
    const owner = await seedUser(t.sql, "owner");
    const { credentialId } = await seedPasskey(t.sql, owner);
    const id = uid("apr");
    const propose = (targets: unknown[]) => insert(t.sql, "publication_approvals", {
      approval_id: id, proposer_id: proposer, edition_id: uid("edition"), release_epoch: 1, git_sha: "abcdef0",
      deployment_id: uid("deploy"), env_config_digest: sha256("env"), bundle_sha256: sha256("bundle"),
      release_rev: 1, rights_rev: 1, receipt_id: uid("receipt"), nonce: uid("nonce"),
      pre_signed_rollback_targets: JSON.stringify(targets),
    });
    await expectRefused(propose([["release"]]), "publication_approvals_rollback_targets_check");
    await propose(["release"]);
    const approve = (signature: string | string[]) => t.sql.query(`update publication_approvals
      set status = 'approved', approver_id = $2, signature = $3, envelope_digest = $4,
        expires_at = clock_timestamp() + interval '1 hour' where approval_id = $1`,
      [id, owner, JSON.stringify({ credentialId, signature }), sha256(id)]);
    await expectRefused(approve(["abc"]), "publication_approvals_signature_check");
    expect((await approve("abc")).rowCount).toBe(1);
  });
});
