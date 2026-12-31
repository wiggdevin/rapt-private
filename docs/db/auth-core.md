# Staff sign-in core

The core uses the existing [sign-in tables](sign-in-tables.md). Better Auth and
`@better-auth/passkey` are pinned to 1.7.32 and `@simplewebauthn/server` to 13.3.3.
Keep the library router private. Mount the [allowlisted HTTP handler and console guard](auth.md).

## First owner and recovery

1. Use a direct connection as the owner of the sign-in tables. Call
   `bootstrapFirstOwner(database, { name, email })` once. Deliver the returned
   token privately to that owner. It lasts 30 minutes. Never log it.
2. If the first invite expires or registration fails before a passkey is stored,
   repeat that same call with the original email (trimmed and lowercased).
   Give the owner the replacement token and discard the old one. No row edits
   are needed. The insert trigger cancels all previous open or spent invites.
3. A different enabled owner blocks setup. A disabled address cannot receive
   an invite. A passkey, a successful enrollment audit entry or a recovery entry
   closes setup for that owner even after keys and invites are removed.
4. For lost access, the owner runs `createOwnerRecoveryInvite()` locally and
   keeps the token. Pass only its digest to the database operator, who calls
   `recoverOwner` with the owner ID or email, digest and reason code. This ends
   sessions, removes passkeys, cancels unfinished invites in both directions,
   withdraws unspent approvals and issues a replacement. Repeat recovery if that invite expires.

Bootstrap, recovery, disabling a user and revoking a passkey share a transaction
advisory lock. Registration spends an invite by writing `consumed_at` and the
verified `credential_id` together. The passkey insert trigger sets `enrolled_at`
and writes the enrollment audit entry in the same transaction.

## Sessions

Better Auth stores the **raw session token** in `auth_sessions.token` and looks
it up by equality. Treat it as a secret. Invite tokens and verification identifiers
are hashed. A session references the signing passkey and expires after 12 hours
without refresh.

Call `assertPrincipalCurrent` in the transaction making the change. It checks
the user and session under row locks at read time. Time limits are evaluated
then, with no recheck at commit. Pass the same `idleMinutes` to the reader,
management operations, principal checks and pruning (5–60, default 30).
The idle cutoff itself is expired. Adding access also requires a recent sign-in
(1–60 minutes, default 15). Restrictions waive only that freshness check.
