# Sign-in and approvals

The console is for people. They sign in with a passkey; there is no password. Agents have a user row
only so they can be named as the proposer of an approval.

Needs `BETTER_AUTH_SECRET`, `BETTER_AUTH_URL`, `PASSKEY_RP_ID` and `PASSKEY_RP_NAME`.
`authConfigFromEnv()` throws and names whatever is missing.

```ts
const database = createPooledDatabase();
const auth = createPlaneCAuth(database, authConfigFromEnv(), { clientAddress });
// auth.handler serves /api/auth/*
export const listOrders = auth.guard.protect(["owner", "operator"], async (request, person) => { ... });
```

`clientAddress(request)` must return the address set by your own proxy. Sign-in then allows 20
attempts a minute per client (an IPv6 /64 counts as one client). Without it, all strangers share 120
a minute, which one of them could use up and so block sign-in. A valid invite and a signed-in person
have their own limit of 20 a minute per route, which strangers cannot use up.

## Every endpoint

Wrap it in `guard.protect(roles, handler)`, or call `guard.requireRole` / `guard.requireHuman` first.
The guard refuses requests with an `Authorization` or `X-Api-Key` header, cross-site requests, agents,
disabled accounts and roles not listed. It reads the role from the database each time. Refusals are
audited, up to 60 a minute per person and 60 for all strangers together, because the log cannot be
pruned.

The person passed to your handler is a snapshot for that request. Functions that manage users check
the session again and throw `AccessDeniedError` if it has ended; `protect` answers and audits that too.
If you call `requireRole` yourself, handle it yourself.

Then run the agent drill in its test:

```ts
import { runAgentDenialDrill } from "../../src/auth/testing.js";
await runAgentDenialDrill({ database, createHandler: (guard) => ordersHandler({ database, guard }), createRequest });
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
- `revokePasskey` and `disableUser` also end the person's sessions and withdraw the approvals they
  signed that have not been spent. They also cancel the invites that person issued, so create a
  replacement invite after revoking, not before. Sessions last 12 hours.
  A request from one of those sessions that is already past the guard may still finish, except that it
  can no longer manage users or approve a publication.
- The last passkey of an enabled owner cannot be removed.
- **Enrol two owner passkeys.** There is no other way back in.

## Publication approval

1. `proposePublication` stores the nine fields and a nonce.
2. An owner who is not the proposer opens `/approvals/options`. The WebAuthn challenge is the SHA-256
   of the fields, nonce, rollback targets, proposer, approver and expiry.
3. `/approvals/approve` checks the passkey signature and stores it with the public key.
4. Any owner can take it back with `/approvals/withdraw` or `withdrawApproval` until it is spent.
5. The publisher calls `consumeApproval(tx, { approvalId, envelope, consumedBy })` in the
   transaction that moves the pointer. A second use, another envelope, an expired or withdrawn
   approval, or an approver who has lost access throws `ApprovalError`. The caller audits that refusal, since its own transaction rolls back.

Run `pruneExpiredAuthRows(database)` about once an hour.
