import { passkey } from "@better-auth/passkey";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { APIError } from "better-auth/api";
import { and, eq } from "drizzle-orm";
import type { PlaneCDatabase } from "../db/client.js";
import { newId } from "../db/ids.js";
import { authAccounts, authPasskeys, authSessions, authUsers, authVerifications } from "../db/schema.js";
import { checkIdleMinutes, type AuthConfig } from "./config.js";
import { consumeInvite, findInviteUser } from "./enrollment.js";
import { useSession } from "./maintenance.js";

export const AUTH_BASE_PATH = "/api/auth";
export const ENROLLMENT_HEADER = "x-enrollment-token";
export const SESSION_HOURS = 12;

const inviteRefused = () => new APIError("FORBIDDEN", { message: "invite_invalid" });

/**
 * better-auth, set up for passkeys only. Internal: its own router exposes far more than the
 * console needs. Never mount it directly.
 */
export function createBetterAuth(database: PlaneCDatabase, config: AuthConfig) {
  const secure = config.origin.startsWith("https:");
  return betterAuth({
    appName: config.rpName,
    baseURL: config.origin,
    basePath: AUTH_BASE_PATH,
    secret: config.secret,
    trustedOrigins: [config.origin],
    telemetry: { enabled: false },
    // Library messages and their arguments can contain request data.
    logger: { level: "error", log: () => console.error("Sign-in library error") },
    database: drizzleAdapter(database.db, {
      provider: "pg",
      schema: { user: authUsers, session: authSessions, account: authAccounts, verification: authVerifications, passkey: authPasskeys },
      transaction: false,
    }),
    emailAndPassword: { enabled: false },
    verification: { storeIdentifier: "hashed" },
    user: { additionalFields: { role: { type: "string", required: true, input: false } } },
    session: {
      expiresIn: SESSION_HOURS * 3600,
      disableSessionRefresh: true,
      cookieCache: { enabled: false },
      additionalFields: { passkeyId: { type: "string", required: false, input: false, returned: false } },
    },
    // The HTTP layer must use rate-limit.ts for every exposed route.
    rateLimit: { enabled: false },
    advanced: {
      // __Host- stops a sibling subdomain from setting our cookies. better-auth's own switch would
      // prepend __Secure- instead, so the prefix is part of the name and `secure` is set below.
      cookiePrefix: secure ? "__Host-rapt" : "rapt",
      useSecureCookies: false,
      defaultCookieAttributes: { httpOnly: true, sameSite: "strict", secure, path: "/" },
      // Stated, because better-auth turns these checks off when it believes it is under test.
      disableOriginCheck: false,
      disableCSRFCheck: false,
      ipAddress: { disableIpTracking: true },
      database: { generateId: () => newId("auth") },
    },
    databaseHooks: {
      session: {
        create: {
          // Every way of getting a session passes here, whichever route asked for it. The session
          // is tied to the passkey that signed in, so removing the passkey a moment later still ends it.
          before: async (session, context) => {
            const credentialId = (context?.body as { response?: { id?: unknown } } | undefined)?.response?.id;
            if (context?.path !== "/passkey/verify-authentication" || typeof credentialId !== "string" || !credentialId) {
              throw new APIError("FORBIDDEN", { message: "account_not_allowed" });
            }
            const [found] = await database.db
              .select({ passkeyId: authPasskeys.id, kind: authUsers.principalKind, disabledAt: authUsers.disabledAt })
              .from(authPasskeys)
              .innerJoin(authUsers, eq(authUsers.id, authPasskeys.userId))
              .where(and(eq(authPasskeys.credentialID, credentialId), eq(authUsers.id, session.userId)));
            if (found?.kind !== "human" || found.disabledAt !== null) throw new APIError("FORBIDDEN", { message: "account_not_allowed" });
            return { data: { passkeyId: found.passkeyId } };
          },
        },
      },
    },
    plugins: [
      passkey({
        rpID: config.rpId,
        rpName: config.rpName,
        origin: config.origin,
        authenticatorSelection: { residentKey: "required", userVerification: "required" },
        registration: {
          // Enrolment is authorised by a single-use invite, never by a session: a stolen cookie
          // must not be able to add a passkey. The HTTP layer must strip session cookies here.
          requireSession: false,
          resolveUser: async ({ ctx }) => {
            const user = await findInviteUser(database.db, ctx.headers?.get(ENROLLMENT_HEADER) ?? "");
            if (!user) throw inviteRefused();
            return { id: user.id, name: user.email, displayName: user.name };
          },
          afterVerification: async ({ ctx, user, verification }) => {
            // Runs before the passkey is stored. If storing then fails, the invite is spent: ask for another.
            const credentialId = verification.registrationInfo?.credential.id;
            const token = ctx.headers?.get(ENROLLMENT_HEADER) ?? "";
            if (!credentialId || !(await consumeInvite(database.db, token, user.id, credentialId))) throw inviteRefused();
          },
        },
      }),
    ],
  });
}

export type BetterAuthInstance = ReturnType<typeof createBetterAuth>;

export function sessionReader(auth: BetterAuthInstance, database: PlaneCDatabase, idleMinutes: number) {
  checkIdleMinutes(idleMinutes);
  return {
    async read(headers: Headers) {
      const cookie = headers.get("cookie");
      if (!cookie) return null;
      const found = await auth.api.getSession({ headers: new Headers({ cookie }), query: { disableCookieCache: true, disableRefresh: true } });
      if (!found || !(await useSession(database, found.session.id, idleMinutes))) return null;
      return { sessionId: found.session.id, userId: found.session.userId, createdAt: found.session.createdAt };
    },
  };
}
