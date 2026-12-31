# Sign-in and approvals

The console is for people. They sign in with a passkey; there is no password. Agents have a user row
only so they can be named as the proposer of an approval.

Needs `BETTER_AUTH_SECRET`, `BETTER_AUTH_URL`, `PASSKEY_RP_ID` and `PASSKEY_RP_NAME`.
`authConfigFromEnv()` throws and names whatever is missing. `AUTH_SESSION_IDLE_MINUTES` is optional:
5 to 60, default 30.

```ts
const database = createPooledDatabase();
const auth = createPlaneCAuth(database, authConfigFromEnv(), { clientAddress });
// auth.handler serves /api/auth/*
export const listOrders = auth.guard.protect("orders.list", async (request, person) => { ... });
```

`clientAddress(request)` must return the address set by your own proxy. Sign-in then allows 20
attempts a minute per client (an IPv6 /64 counts as one client). Without it, all strangers share 120
a minute, which one of them could use up and so block sign-in. A valid invite and a signed-in person
have their own limit of 20 a minute per route, which strangers cannot use up.

## Every endpoint

1. Add the action and the roles that may take it to `ACTION_ROLES` in `src/auth/actions.ts`. `orders.list`
   above is an example of a name a later slice adds. A name that is not in the table does not compile,
   and is refused at run time.
2. Wrap the handler in `guard.protect(action, handler)`, or call `guard.requireRole(request, action)`
   first and answer its `AccessDeniedError` yourself.

| Action | Roles |
|---|---|
| `auth.session`, `auth.sign_out`, `publication.deny` | owner, operator |
| `auth.create_user`, `auth.create_invite`, `auth.disable_user`, `auth.revoke_passkey` | owner |
| `publication.approve`, `publication.withdraw` | owner |

The guard refuses requests with an `Authorization`, `Proxy-Authorization` or `X-Api-Key` header,
cross-site requests, agents, disabled accounts and roles not listed. It reads the role from the
database each time.

Refusals are audited under the action name. The log cannot be pruned, so each person, and strangers for
each reason, get at most 60 rows a minute. When more were refused, one `access.refusals_suppressed` row
says how many. It is written at the next refusal of that kind or by `pruneExpiredAuthRows`. A decision on
a proposal that is refused later, such as one already decided or a failed step-up, is always recorded. The
limit of 20 requests a minute per route covers those.

## Actions that matter

The person passed to your handler is a snapshot of the moment the request arrived. Their session, role
or account can end while the request runs. An action that changes something important therefore checks
again, first thing in its own transaction:

```ts
await database.withTransaction(async (tx) => {
  await assertPrincipalCurrent(tx, person, ["owner"]);
  // the change, and its audit row
});
```

| The action | Call |
|---|---|
| Widens access or spends money: adding a user, an agent identity or an invite; later, refunds beyond policy, reinstatements and restorations | `assertPrincipalCurrent(tx, person, roles)`. Signed in at most 15 minutes ago; `{ maxSessionMinutes }` sets 1 to 60 |
| Restricts: withdraw, deny, cancel, disable, revoke, delete | `assertPrincipalCurrent(tx, person, roles, { maxSessionMinutes: null })`. Any current session. Never ask for more, so that stopping something is never made harder |
| Publishes | The signed approval below |

It throws `AccessDeniedError`, which `protect` answers and audits. `reauthentication_required` means:
sign in again and repeat the request.

**What this guarantees.** The check locks the user row and the session row until your transaction ends.
If the sign-out, removal, role change or disabling committed first, your transaction is refused. If your
transaction got there first, the other one waits for it and takes effect right after. Every operation in
`src/auth` that manages people or decides on a publication does this. Signing out does not need it, because it
only takes access away. A handler that relies on the snapshot
alone has no such guarantee: it can still finish after the person's access has ended.

Then run the agent drill in its test:

```ts
import { runAgentDenialDrill } from "../../src/auth/testing.js";
await runAgentDenialDrill({ database, action: "orders.list", createHandler: (guard) => ordersHandler({ database, guard }), createRequest });
```

## Routes under `/api/auth`

| Route | Use |
|---|---|
| `GET /passkey/generate-register-options`, `POST /passkey/verify-registration` | Enrol, with the invite in `x-enrollment-token` |
| `GET /passkey/generate-authenticate-options`, `POST /passkey/verify-authentication` | Sign in |
| `GET /session`, `POST /sign-out` | Current person, sign out |
| `POST /approvals/options`, `POST /approvals/approve` | Step-up approval, owners only |
| `POST /approvals/deny` | Refuse a proposal |
| `POST /approvals/withdraw` | Take back an approval that has not been spent, owners only |

Everything else is 404, including the rest of better-auth.

## People

- First owner: `bootstrapFirstOwner(database, { name, email })` returns an invite. It stops working
  once an owner has a passkey.
- Everyone else, and every extra passkey: an owner calls `createConsoleUser` and
  `createEnrollmentInvite`. An invite works once, for 30 minutes. A session alone cannot add a passkey.
- `revokePasskey` and `disableUser` also end the person's sessions and withdraw unspent approvals: those
  signed with that passkey, or all the person signed. They also cancel the invites that person issued, so
  create a replacement invite after revoking, not before.
- Nobody can be invited while disabled.
- The last passkey among all enabled owners cannot be removed. One owner can remove another's only
  passkey. If the last one is lost or stolen, use the recovery below.
- **Enrol two owner passkeys**, so that losing one is not an emergency.

A session lasts 12 hours at most and ends after about 30 minutes without a request, up to a minute early. It belongs to the passkey
that opened it. Over https the cookie is `__Host-rapt.session_token`: `Secure`, `HttpOnly`,
`SameSite=Strict`, with no domain, so a sibling subdomain cannot set it. Signing out deletes the session
row itself and answers 500 if that fails.

## When an owner has lost every passkey

There is no route for this, and it refuses to run as the application role.

1. The owner runs `createOwnerRecoveryInvite()` on their own machine and keeps `token`. They pass on
   only `tokenSha256`, over a channel where the operator can tell that it is really them.
2. An operator connects directly as the database owner and calls
   `recoverOwner(database, { ownerEmail, inviteTokenSha256, reason })`. `reason` is a code such as
   `lost_device:INC-12`, and goes into the audit log.
3. In one transaction that removes the owner's passkeys, ends their sessions, cancels invites to and
   from them, withdraws their unspent approvals and stores the invite. A passkey still being enrolled with an
   older invite is refused. It works for an enabled owner only.
4. The owner enrols a new passkey with `token` within 30 minutes. It works once. After that, repeat from
   step 1 with a new token.

`tests/auth/recovery.test.ts` rehearses this. The protected workflow that runs step 2 is a separate change.

## Publication approval

1. `proposePublication` stores the nine fields and a nonce.
2. An owner who is not the proposer opens `/approvals/options`. The WebAuthn challenge is the SHA-256
   of the fields, nonce, rollback targets, proposer, approver and expiry.
3. `/approvals/approve` checks the passkey signature and stores it with the public key.
   Steps 2 and 3 need a session and an owner account that are current when they commit.
4. Any owner can take it back with `/approvals/withdraw` or `withdrawApproval` until it is spent, and any
   person but the proposer can refuse a proposal. Both need a current session, however old. Postgres
   accepts only a person as the one who approved, refused or withdrew.
5. The publisher calls `consumeApproval(tx, { approvalId, envelope, consumedBy })` in the
   transaction that moves the pointer. A second use, another envelope, an expired or withdrawn
   approval, or an approver who has lost access throws `ApprovalError`. The caller audits that refusal, since its own transaction rolls back.

## Clean-up

`pruneExpiredAuthRows(database, config.sessionIdleMinutes)` deletes ended sessions, challenges, invites
and counters. Without the second value it uses 30 minutes, which would cut a longer setting short.
**Nothing here runs it.** It needs a scheduler, about once an hour, which the server-entry slice wires up.
Expired rows are refused with or without it.

Enrolment keeps the person's id, name and email in `auth_verifications` with the challenge. It is good
for 5 minutes and deleted when used, or else by the next clean-up. The passkey and its audit row are stored
together or not at all. If storing fails, the invite is spent, so issue another.

## Decisions

- **An invite is bound to a person and carries no role.** The owner sets the role on the user row, and it
  is read from there.
- **Sign-in attempts have no limit per person.** A passkey has no secret that can be guessed, and a limit
  would let a stranger lock somebody out. The limits per client and for all clients together apply.
- **There is no operation that changes a role.** When one is added, it must end that person's sessions and
  withdraw their unspent approvals in the same transaction.
