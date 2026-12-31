import { randomBytes } from "node:crypto";
import { consumeInvite } from "../../src/auth/enrollment.js";
import type { ConsoleRole, EnrollmentInvite, HumanPrincipal } from "../../src/auth/index.js";
import { insert, passkeyRow, seedPasskey, seedUser, uid } from "../db/fixtures.js";
import type { TestDatabase } from "../db/support.js";

/** Exercise the same two commits as registration, without a browser. */
export async function enroll(test: TestDatabase, { userId, token }: EnrollmentInvite): Promise<string> {
  const credential = uid("cred");
  if (!(await consumeInvite(test.database.db, token, userId, credential))) throw new Error("Invite refused");
  const key = passkeyRow(userId, credential);
  await insert(test.sql, "auth_passkeys", key);
  return key.id as string;
}

export async function signIn(test: TestDatabase, role: ConsoleRole = "owner", invite?: EnrollmentInvite): Promise<HumanPrincipal> {
  const userId = invite?.userId ?? await seedUser(test.sql, role);
  const passkeyId = invite ? await enroll(test, invite) : (await seedPasskey(test.sql, userId)).id;
  const sessionId = uid("ses");
  const signedInAt = new Date();
  await insert(test.sql, "auth_sessions", {
    id: sessionId, token: randomBytes(32).toString("hex"), user_id: userId,
    passkey_id: passkeyId, expires_at: new Date(Date.now() + 3_600_000),
  });
  return { kind: "human", role, userId, sessionId, signedInAt };
}
