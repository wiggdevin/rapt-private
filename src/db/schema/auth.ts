import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  foreignKey,
  index,
  integer,
  pgTable,
  text,
  unique,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { createdAtColumn, hex64, oneOf, opaqueId, tstz, usableTimes } from "./columns.js";

/**
 * Tables for better-auth and its passkey plugin. Written only by src/auth.
 *
 * `principal_kind` is derived from `role`. Sessions, passkeys and invites reference
 * (user_id, 'human'), so Postgres itself refuses to give an `agent` user any way to sign in.
 */
export const authUsers = pgTable(
  "auth_users",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    email: text("email").notNull(),
    emailVerified: boolean("email_verified").notNull().default(false),
    image: text("image"),
    role: text("role").notNull(), // owner | operator | agent
    principalKind: text("principal_kind")
      .notNull()
      .generatedAlwaysAs(sql`case when role = 'agent' then 'agent' else 'human' end`),
    disabledAt: tstz("disabled_at"),
    createdAt: createdAtColumn(),
    updatedAt: tstz("updated_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("auth_users_email_idx").on(t.email),
    unique("auth_users_id_kind_key").on(t.id, t.principalKind),
    check("auth_users_role_check", oneOf("role", ["owner", "operator", "agent"])),
    check("auth_users_email_lowercase_check", sql`email = lower(email)`),
    check("auth_users_id_check", opaqueId("id")),
    check("auth_users_times_check", usableTimes("disabled_at", "created_at", "updated_at")),
  ],
);

export const authPasskeys = pgTable(
  "auth_passkeys",
  {
    id: text("id").primaryKey(),
    name: text("name"),
    publicKey: text("public_key").notNull(),
    userId: text("user_id").notNull(),
    userKind: text("user_kind").notNull().default("human"),
    credentialID: text("credential_id").notNull(),
    counter: bigint("counter", { mode: "number" }).notNull(),
    deviceType: text("device_type").notNull(),
    backedUp: boolean("backed_up").notNull(),
    transports: text("transports"),
    aaguid: text("aaguid"),
    createdAt: createdAtColumn(),
  },
  (t) => [
    uniqueIndex("auth_passkeys_credential_idx").on(t.credentialID),
    index("auth_passkeys_user_idx").on(t.userId),
    unique("auth_passkeys_id_user_key").on(t.id, t.userId),
    check("auth_passkeys_human_only_check", sql`user_kind = 'human'`),
    check("auth_passkeys_id_check", opaqueId("id")),
    check("auth_passkeys_key_check", sql`credential_id <> '' and public_key <> '' and counter >= 0`),
    check("auth_passkeys_times_check", usableTimes("created_at")),
    foreignKey({
      name: "auth_passkeys_human_user_fk",
      columns: [t.userId, t.userKind],
      foreignColumns: [authUsers.id, authUsers.principalKind],
    }).onDelete("cascade"),
  ],
);

export const authSessions = pgTable(
  "auth_sessions",
  {
    id: text("id").primaryKey(),
    token: text("token").notNull(),
    userId: text("user_id").notNull(),
    userKind: text("user_kind").notNull().default("human"),
    /** The passkey that signed in. Removing it removes the session, even one being created now. */
    passkeyId: text("passkey_id").notNull(),
    expiresAt: tstz("expires_at").notNull(),
    ipAddress: text("ip_address"),
    userAgent: text("user_agent"),
    /** Written at most once a minute. A session unused for too long is refused and removed. */
    lastSeenAt: tstz("last_seen_at").notNull().defaultNow(),
    createdAt: createdAtColumn(),
    updatedAt: tstz("updated_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("auth_sessions_token_idx").on(t.token),
    index("auth_sessions_user_idx").on(t.userId),
    index("auth_sessions_passkey_idx").on(t.passkeyId),
    foreignKey({
      name: "auth_sessions_passkey_fk",
      columns: [t.passkeyId, t.userId],
      foreignColumns: [authPasskeys.id, authPasskeys.userId],
    }).onDelete("cascade"),
    index("auth_sessions_expires_idx").on(t.expiresAt),
    check("auth_sessions_human_only_check", sql`user_kind = 'human'`),
    check("auth_sessions_times_check", usableTimes("expires_at", "last_seen_at", "created_at", "updated_at")),
    foreignKey({
      name: "auth_sessions_human_user_fk",
      columns: [t.userId, t.userKind],
      foreignColumns: [authUsers.id, authUsers.principalKind],
    }).onDelete("cascade"),
  ],
);

/** Required by better-auth core. Plane C has no password or social accounts, so it stays empty. */
export const authAccounts = pgTable(
  "auth_accounts",
  {
    id: text("id").primaryKey(),
    accountId: text("account_id").notNull(),
    providerId: text("provider_id").notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => authUsers.id, { onDelete: "cascade" }),
    accessToken: text("access_token"),
    refreshToken: text("refresh_token"),
    idToken: text("id_token"),
    accessTokenExpiresAt: tstz("access_token_expires_at"),
    refreshTokenExpiresAt: tstz("refresh_token_expires_at"),
    scope: text("scope"),
    password: text("password"),
    createdAt: createdAtColumn(),
    updatedAt: tstz("updated_at").notNull().defaultNow(),
  },
  (t) => [
    index("auth_accounts_user_idx").on(t.userId),
    uniqueIndex("auth_accounts_provider_idx").on(t.providerId, t.accountId),
    check("auth_accounts_no_password_check", sql`password is null and provider_id <> 'credential'`),
    check("auth_accounts_times_check", usableTimes("access_token_expires_at", "refresh_token_expires_at", "created_at", "updated_at")),
  ],
);

/** Short-lived WebAuthn challenges. */
export const authVerifications = pgTable(
  "auth_verifications",
  {
    id: text("id").primaryKey(),
    identifier: text("identifier").notNull(),
    value: text("value").notNull(),
    expiresAt: tstz("expires_at").notNull(),
    createdAt: createdAtColumn(),
    updatedAt: tstz("updated_at").notNull().defaultNow(),
  },
  (t) => [
    index("auth_verifications_identifier_idx").on(t.identifier),
    index("auth_verifications_expires_idx").on(t.expiresAt),
    check("auth_verifications_times_check", usableTimes("expires_at", "created_at", "updated_at")),
  ],
);

/** Fixed-window counters used by src/auth/rate-limit.ts. The key holds a keyed hash, never an IP. */
export const authRateLimits = pgTable(
  "auth_rate_limits",
  {
    key: text("key").primaryKey(),
    count: integer("count").notNull(),
    windowEndsAt: tstz("window_ends_at").notNull(),
  },
  (t) => [
    index("auth_rate_limits_window_idx").on(t.windowEndsAt),
    check("auth_rate_limits_count_check", sql`count >= 1`),
    check("auth_rate_limits_times_check", usableTimes("window_ends_at")),
  ],
);

/**
 * Single-use permission to register one passkey. Only a digest of the token is stored.
 *
 * open -> spent (`consumed_at` with `credential_id`) -> used (`enrolled_at`, set by the trigger that
 * lets the passkey in). `cancelled_at` ends an open or a spent one for good. Storing a new invite
 * cancels the person's others (trigger), so a passkey that was still being enrolled is refused.
 */
export const authEnrollmentInvites = pgTable(
  "auth_enrollment_invites",
  {
    id: text("id").primaryKey(),
    tokenSha256: text("token_sha256").notNull(),
    userId: text("user_id").notNull(),
    userKind: text("user_kind").notNull().default("human"),
    /** An enabled owner with a passkey. Null for the first owner and for a recovery, which the application role cannot store. */
    createdBy: text("created_by").references(() => authUsers.id),
    createdAt: createdAtColumn(),
    expiresAt: tstz("expires_at").notNull(),
    consumedAt: tstz("consumed_at"),
    /** The credential the invite was spent on. Only a passkey with this `credential_id` is let in. */
    credentialID: text("credential_id"),
    cancelledAt: tstz("cancelled_at"),
    enrolledAt: tstz("enrolled_at"),
  },
  (t) => [
    uniqueIndex("auth_enrollment_invites_token_idx").on(t.tokenSha256),
    index("auth_enrollment_invites_user_idx").on(t.userId),
    uniqueIndex("auth_enrollment_invites_enrolled_idx").on(t.userId, t.credentialID).where(sql`enrolled_at is not null`),
    check("auth_enrollment_invites_token_check", hex64("token_sha256")),
    check(
      "auth_enrollment_invites_expiry_check",
      sql`expires_at > created_at and expires_at <= created_at + interval '24 hours'`,
    ),
    check("auth_enrollment_invites_spent_check", sql`(consumed_at is null) = (credential_id is null)`),
    check("auth_enrollment_invites_enrolled_check", sql`enrolled_at is null or (consumed_at is not null and cancelled_at is null)`),
    check("auth_enrollment_invites_human_only_check", sql`user_kind = 'human'`),
    check("auth_enrollment_invites_id_check", opaqueId("id")),
    check("auth_enrollment_invites_credential_check", sql`credential_id <> ''`),
    check("auth_enrollment_invites_times_check", usableTimes("created_at", "expires_at", "consumed_at", "cancelled_at", "enrolled_at")),
    foreignKey({
      name: "auth_enrollment_invites_human_user_fk",
      columns: [t.userId, t.userKind],
      foreignColumns: [authUsers.id, authUsers.principalKind],
    }).onDelete("cascade"),
  ],
);
