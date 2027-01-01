# Staff sign-in and publication approvals

Staff sign in with passkeys. An agent can propose a publication but cannot hold a
session or make a decision. See the [sign-in tables](sign-in-tables.md) and
[approval lock order](cards.md#approval-lock-order).

Set `BETTER_AUTH_SECRET`, `BETTER_AUTH_URL`, `PASSKEY_RP_ID` and `PASSKEY_RP_NAME`.
`authConfigFromEnv()` reports missing or invalid settings without printing their values.
`AUTH_SESSION_IDLE_MINUTES` accepts whole minutes from 5 to 60 and defaults to 30.

```ts
const database = createPooledDatabase();
const config = authConfigFromEnv();
const auth = createPlaneCAuth(database, config, { clientAddress });
const idleMinutes = config.sessionIdleMinutes;
```

Mount only `auth.handler` at `/api/auth/*`. The rest of Better Auth stays private.
Use the application connection for all HTTP traffic.

| Route under `/api/auth` | Purpose |
|---|---|
| `GET /passkey/generate-register-options`, `POST /passkey/verify-registration` | Enrol with the invite in `x-enrollment-token` |
| `GET /passkey/generate-authenticate-options`, `POST /passkey/verify-authentication` | Sign in |
| `GET /session`, `POST /sign-out` | Read the current identity or sign out |
| `POST /approvals/options`, `POST /approvals/approve` | Sign an approval with a fresh passkey assertion |
| `POST /approvals/deny`, `POST /approvals/withdraw` | Deny a proposal or revoke an unused approval |

Every other method and path returns 404. Supply `clientAddress(request)` only from a
trusted proxy; the server does so with [`TRUSTED_PROXY_HEADER`](../../README.md#plane-c-http-server). Each sign-in route permits 20 attempts per client per minute, grouping
IPv6 clients by /64, with a backstop of 6,000 per minute. Missing addresses and
addresses that normalize to an empty string share a limit of 120 per minute per route.
Enrolment with a valid invite and signed-in approval requests each have a separate
limit of 20 per person per route per minute.

## Protecting endpoints

Register every new action in `ACTION_ROLES` in `src/auth/actions.ts`. Wrap its handler
in `auth.guard.protect(action, handler)` or call `auth.guard.requireRole(request, action)`
and handle `AccessDeniedError`. Unknown actions fail closed.

| Action | Roles |
|---|---|
| `auth.session`, `auth.sign_out`, `publication.deny` | owner, operator |
| `auth.create_user`, `auth.create_invite`, `auth.disable_user`, `auth.revoke_passkey` | owner |
| `publication.approve`, `publication.withdraw` | owner |

The guard rejects machine credential headers, cross-site fetches, writes without
the console origin, disabled accounts, agents and unauthorized roles. The optional
`maxSessionAgeSeconds` must be finite and nonnegative.

The guard checks current access when it reads the rows. Its locks end before the
handler runs. Repeat the check inside the transaction that performs a sensitive
change, before writing anything.

```ts
await database.withTransaction(async (tx) => {
  await assertPrincipalCurrent(tx, person, ["owner"], { idleMinutes });
  // Perform the authorized change and write its audit record here.
});
```

`assertPrincipalCurrent` locks the user `FOR SHARE` and the session `FOR KEY SHARE`.
Sign-out requests `FOR UPDATE` on the session because it will delete it.
A conflicting account change or session deletion either wins first and is visible
to the check, or waits for this transaction. Expiry, idle time and sign-in age are
evaluated at read time. The clock can pass a cutoff before commit. These locks
allow activity timestamps to advance.

- Adding access requires a sign-in within 15 minutes by default. Pass
  `maxSessionMinutes` from 1 to 60 to change that limit.
- Restrictions accept any current session with `maxSessionMinutes: null`.
  Publication approval has its own passkey step-up.
- Pass the configured `idleMinutes` to people-management helpers and transactional
  checks even for restrictions. The HTTP layer supplies it to the guard, sign-out
  and approval operations. Direct calls to `denyPublication` and `withdrawApproval`
  take `{ idleMinutes }` as their fourth argument.

Run `runAgentDenialDrill` from `src/auth/testing.ts` against a disposable database.
Pass a table-owner connection for drill fixtures and use the application connection
in the handler under test. The drill checks a permitted human control and verifies
the agent refusal in the audit log. It removes drill invites, passkeys, sessions
and personal refusal counters. Disabled user rows, audit history, shared anonymous
counters and the handler's own effects can remain. Discard the database afterward.

## Bootstrap, enrolment and recovery

Use a direct table-owner connection for `bootstrapFirstOwner` and `recoverOwner`.
Neither has an HTTP route. PostgreSQL reserves invites without a creator for the
owner of the invites table. Recovery also verifies ownership of `auth_users`.
The application role cannot issue these invites.

- Bootstrap may create the first owner when no owner is enabled. It can reissue
  the initial invite for the same normalized address before enrolment or recovery.
  Another enabled owner, a disabled address or an existing different role blocks it.
  An existing passkey or recorded enrolment or recovery closes bootstrap for that
  owner even if credentials or invites are later removed.
- An enabled owner uses `createConsoleUser` and `createEnrollmentInvite` for staff
  and additional passkeys. A new invite cancels earlier unfinished invites, including
  spent invites awaiting key storage. The helper refuses to replace a live,
  unspent, uncancelled system invite. This check is in the application under the
  target user lock. It does not change the database role's raw SQL grants.
- A single-use invite lasts 30 minutes. Registration strips session cookies and
  ignores `createSession`. Spending the invite precedes storing the passkey. If
  storage fails, issue another invite. The key and enrolment audit commit together.
- `disableUser` ends sessions, removes passkeys and cancels unfinished invites in
  both directions. `revokePasskey` removes one key, ends all that person's sessions
  and cancels invites they issued. Neither operation may remove the last passkey
  among enabled owners. Enrol two owner passkeys where possible.

For an enabled owner who has lost every passkey, use the following procedure.

1. The owner runs `createOwnerRecoveryInvite()` locally, keeps `token` private and
   supplies only `tokenSha256` through a channel that verifies their identity.
2. A database operator calls `recoverOwner(direct, { ownerId, inviteTokenSha256, reason })`.
   An owner email can replace the ID. Use a machine reason code such as `lost_device`.
3. Recovery can remove the last owner key. One transaction ends sessions, removes
   keys, cancels unfinished invites to and from the owner, withdraws unused approvals,
   stores the new invite and audits the counts. It cannot recover a disabled owner.
4. The owner enrols using the retained token within 30 minutes, then signs in.
   Repeat recovery with a new digest if necessary. A protected workflow to run
   recovery is outside this module.

## Publication approvals and concurrent restrictions

1. A trusted caller supplies the proposer ID to `proposePublication`. It checks the
   enabled identity and stores nine envelope fields, rollback targets and a nonce.
2. A different owner starts a five-minute ceremony bound to their session. The
   challenge covers the approval ID, envelope, rollback targets, nonce, proposer,
   approver and expiry. The expiry is four hours from the start of the ceremony.
3. Finishing spends the ceremony even on a failed attempt. It checks the current
   owner and session, verifies the assertion with user verification required, updates
   the passkey counter and saves signature evidence. A human other than the proposer
   may deny an open proposal. Any owner may withdraw an unspent approval.
4. Call `consumeApproval(tx, { approvalId, envelope, consumedBy })` inside the
   authorized publication transaction. The database locks the enabled owner, signing
   key and approval in that order. Leave the initial approval read unlocked.
   Consumption requires the exact envelope and can succeed once. The caller records
   a refusal outside any rolled-back transaction. Durable publication and witness
   requirements still apply.

Use READ COMMITTED. The triggers in `0009_cards.sql` stamp decision and revocation
times. **Omit `decided_at` and `revoked_at` from all application updates.** The
application has no UPDATE grant on those columns.

Disable and passkey revocation take the people advisory lock, then lock actor and
target in ID order `FOR NO KEY UPDATE` before checking the actor. Invite creation
uses the same row order. Recovery locks the owner before removing access. After
removing keys, issue a fresh update matching only `approved` rows for that signer
with no matching `consumed_approvals` row. Revoking one key scopes the update to
its credential. A winning consumption stays spent and cannot roll back removal.
Never lock proposed rows during withdrawal. An approval decision can already hold
a proposal while waiting for the owner or key.

## Sessions, audit and cleanup

Sessions last at most 12 hours and belong to the signing passkey. Activity is
recorded at most once per minute. HTTPS uses the host-only, secure, HttpOnly,
SameSite=Strict `__Host-rapt.session_token` cookie. Sign-in withholds the cookie if
the audit write fails. **Sign-out is an exception.** It deletes and verifies removal
of the session before clearing cookies. A deletion failure returns 500. Once the
session is gone, a failed sign-out audit logs a generic error and leaves sign-out
successful.

Guard refusals are recorded under the action, capped at 60 rows per minute per
person or per anonymous reason. Excess refusals produce an
`access.refusals_suppressed` summary when the window rolls over or is pruned.
Approval decision refusals have separate audit records and HTTP rate limits.

The [worker](../../README.md#worker) runs `pruneExpiredAuthRows(database, sessionIdleMinutes)`
hourly to remove expired and idle sessions, challenges, invites and counters. Expired entries are refused even before cleanup. Registration challenges
may contain the person's ID, name and email until used or pruned.
