# Sign-in tables

`drizzle/0001_sign_in_tables.sql` adds seven tables: `auth_users`, `auth_passkeys`, `auth_sessions`,
`auth_enrollment_invites`, `auth_verifications`, `auth_rate_limits` and `auth_accounts` (always empty;
the sign-in library asks for it). The code that uses them is a later slice. All are of class `deletable`.

## A passkey belongs to one invite

An invite is **open**, then **spent** (`consumed_at` and `credential_id`), then **used** (`enrolled_at`).
It can be **cancelled** (`cancelled_at`) until it is used. Cancelled and used are final.

| The database does | So |
|---|---|
| Cancels all other unfinished invites of a person when a new one is stored, spent ones too | An enrolment that began before a recovery cannot finish after it, even when the recovery invite is used or deleted |
| Refuses a passkey without an invite for that person, spent on that credential, not cancelled, used or expired | A session or a second registration cannot add a passkey |
| Marks the invite used and writes the audit row `auth.enroll_passkey`, with the invite id | The three are stored together or not at all |
| Refuses an invite that nobody issued (`created_by` empty) while the person has a passkey | Recovery has to remove the lost passkeys first |
| Refuses invites and passkeys for a disabled person | |
| Fixes the person, credential and public key of a passkey, and never lowers its counter | |

Both triggers lock the person's row, so an invite and an enrolment for one person run one after the
other. They need `READ COMMITTED`.

The invite holds the credential id because `@better-auth/passkey` 1.7.32 inserts a fixed list of columns.
Its `registration.afterVerification` hook gets the credential id before the passkey is stored.

## For the sign-in code

- Spend an invite in one update that sets `consumed_at` and `credential_id`.
- Cancel with `cancelled_at = now() where cancelled_at is null and enrolled_at is null`. That reaches spent
  invites as well.
- Storing an invite cancels the older ones by itself. If the code locks the person first, use
  `for no key update`; `for share` can deadlock with the trigger.
- Recovery deletes the passkeys, then stores the invite, in one transaction.
- **First owner.** The first owner row closes the set-up. A lapsed first invite may be replaced only while
  the audit log has no `auth.enroll_passkey` row for that owner. The database does not check this: the
  application role can store an invite that nobody issued for a person without a passkey.
- These tables do not enforce idle time, the length of a session or the last owner. The code has to.

## Personal data

Nothing deletes these rows by itself. The clean-up job is a later slice.

| Table | Holds | Keep until |
|---|---|---|
| `auth_users` | Staff name and email | Kept; the audit log refers to the person |
| `auth_passkeys` | Public key, device label | Revoked |
| `auth_sessions` | Session times; columns for a network address and browser | Ended or expired |
| `auth_enrollment_invites` | Digest of the invite, credential id | Expired |
| `auth_verifications` | Challenge; staff id, name and email while enrolling | 5 minutes |
| `auth_rate_limits` | Digest of a network address, ids of staff and agents | The window ends |
