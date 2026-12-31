# Sign-in tables

`drizzle/0003_sign_in_tables.sql` adds seven tables: `auth_users`, `auth_passkeys`, `auth_sessions`,
`auth_enrollment_invites`, `auth_verifications`, `auth_rate_limits` and `auth_accounts` (always empty;
the sign-in library asks for it). The code that uses them is a later slice. `auth_users` is of class
`keep_rows`, the others are `deletable`. The application cannot change a person's `id` or `created_at`.

## A passkey belongs to one invite

An invite is **open**, then **spent** (`consumed_at` and `credential_id`), then **used** (`enrolled_at`).
It can be **cancelled** (`cancelled_at`) until it is used. Cancelled and used are final.

| The database does | So |
|---|---|
| Cancels all other unfinished invites of a person when a new one is stored, spent ones too | An enrolment that began before a recovery cannot finish after it, even when the recovery invite is used or deleted |
| Sets `created_at` of an invite from its own clock | No invite lasts longer than 24 hours |
| Refuses a passkey without an invite for that person, spent on that credential, not cancelled, used or expired | A session or a second registration cannot add a passkey |
| Marks the invite used and writes the audit row `auth.enroll_passkey`, with the invite id | The three are stored together or not at all |
| Refuses `enrolled_at` while the passkey is missing, after the invite expired, and on a second invite for the same person and credential | One passkey uses one invite. A credential that was removed cannot be enrolled again while its used invite is kept |
| Takes an invite that nobody issued (`created_by` empty) only from a role with the rights of the table's owner | The first owner and a recovery are the operator's work; the application cannot start either |
| Refuses such an invite while the person has a passkey | Recovery has to remove the lost passkeys first |
| Refuses any other invite unless its creator is an enabled owner with a passkey | The application cannot name just anybody, such as the invited person |
| Refuses invites and passkeys for a disabled person | |
| Fixes a passkey's id, person, credential, public key, `device_type`, `backed_up` and `created_at`, and never lowers its counter | `name`, `transports` and `aaguid` can change |

People are locked and checked before the insert. What is written to other rows comes after it, so an insert
that ends in `ON CONFLICT` changes no invite and writes no audit row. The invite of a passkey is checked in the
statement that uses it, so also after the insert: without one, the insert is undone. An insert that stores no
passkey asks for no invite.

Storing an invite or a passkey locks the person's row, so the two run one after the other. An invite locks its
creator's row too. Both inserts need `READ COMMITTED` and are refused with `read_committed_required` otherwise.
Updates have no such rule.

## What the database cannot know

The application manages roles and may disable people. The database cannot tell a right change from a wrong
one: that check belongs to the sign-in code. It does leave a trace. Every new person, the first
owner too, and every change of `role` or `disabled_at` writes an audit row in the same transaction:

| Column | Value |
|---|---|
| `action` | `auth.add_user`, `auth.change_role` or `auth.change_access` |
| `actor_kind`, `actor_id` | `system`, `database`: it does not know the person, and names none |
| `target_type`, `target_id` | `user` and the person's id |
| `details` | `from_status` and `to_status`: the two roles, or `enabled` and `disabled`. A new person has only `to_status`, their role |

The time in `disabled_at` is not in the row, nor that a new person was added disabled. The code writes its own audit row with the person who made the change.

The database also believes the application about who the creator of an invite is. The code has to take that
from the session.

The invite holds the credential id because `@better-auth/passkey` 1.7.32 inserts a fixed list of columns.
Its `registration.afterVerification` hook gets the credential id before the passkey is stored.

## For the sign-in code

- Spend an invite in one update that sets `consumed_at` and `credential_id`.
  Commit that before the passkey is stored, or lock the person first. Otherwise it can deadlock with a new
  invite for the same person (1).
- Compute `expires_at` in SQL, or stay a little under 24 hours. The limit counts from the database's clock.
- Cancel with `cancelled_at = now() where cancelled_at is null and enrolled_at is null`. That reaches spent
  invites as well.
- Storing an invite cancels the older ones by itself, and locks both people. If the code locks people before
  that, use `for no key update`; `for share` can deadlock with the trigger (2). Lock both, creator and invited,
  in one statement: `select … where id in (…) order by id for no key update`. Otherwise lock neither: with only
  one of them locked, two owners who invite each other can deadlock (3).
- Two recoveries at the same time can deadlock when the two owners had invited each other (4).
- In cases 1 to 4 PostgreSQL ends one of the two transactions with `40P01`. Nothing of it is stored, and
  the whole transaction can be repeated. The repeat meets the rules above as they are by then: an enrolment
  that lost to a new invite is refused, and so is a recovery invite when the enrolment won.
- Recovery locks the person's row, deletes the passkeys, cancels the invites that person issued, then stores
  the new invite, in one transaction. Disabling a person needs the same lock and cancels theirs too. With the
  lock first, an invite they were just issuing is either cancelled or refused.
- **First owner.** This runs as the owner of the tables, over `DATABASE_DIRECT_URL`, never in the application.
  The first owner row closes the set-up. A lapsed first invite may be replaced only while the audit log has no
  `auth.enroll_passkey` row for that owner. The database does not check these two.
- **Sessions outlive a change of role and the disabling of a person.** The code has to end them, or check the
  person at every request.
- Deleting a used invite leaves its passkey. Revoking access means deleting the passkey, which ends its sessions.
- These tables do not enforce idle time, the length of a session or the last owner. The code has to.

## Settings of the sign-in library

Read from the source of `better-auth` and `@better-auth/passkey` 1.7.32, not run against these tables. No
version is pinned in `package.json` yet; the sign-in PR does that. These tables need:

- the names of the tables and columns mapped to the library's models;
- `role` as an additional field of the user, not accepted from a request;
- `passkey_id` as an additional field of the session. The library creates a session without it, so a hook has
  to set it;
- `verification.storeIdentifier` set to hash identifiers;
- a rate-limit store of its own: `auth_rate_limits` is not the library's model;
- ids in the form the tables take: a letter or a digit first, then letters, digits, `-` and `_`, up to 128
  characters in all. The library's default ids fit.

Open for the sign-in PR: the library stores `auth_sessions.token` as it is, not as a digest. That PR has to
decide whether this stays.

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
