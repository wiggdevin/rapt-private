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

`clientAddress(request)` must return the address set by your own proxy. Without it, sign-in has only
the shared limit of 120 attempts a minute, which a stranger could use up.

## Every endpoint

Wrap it in `guard.protect(roles, handler)`, or call `guard.requireRole` / `guard.requireHuman` first.
The guard refuses requests with an `Authorization` or `X-Api-Key` header, cross-site requests, agents,
disabled accounts and roles not listed. It reads the role from the database each time. Refusals are
audited; those without an identity are capped at 60 a minute because the log cannot be pruned.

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

Everything else is 404, including the rest of better-auth.

## People

- First owner: `bootstrapFirstOwner(database, { name, email })` returns an invite. It stops working
  once an owner has a passkey.
- Everyone else, and every extra passkey: an owner calls `createConsoleUser` and
  `createEnrollmentInvite`. An invite works once, for 30 minutes. A session alone cannot add a passkey.
- `revokePasskey` and `disableUser` also end the person's sessions. Sessions last 12 hours.
- **Enrol two owner passkeys.** There is no other way back in.

## Publication approval

1. `proposePublication` stores the nine fields and a nonce.
2. An owner who is not the proposer opens `/approvals/options`. The WebAuthn challenge is the SHA-256
   of the fields, nonce, rollback targets, proposer, approver and expiry.
3. `/approvals/approve` checks the passkey signature and stores it with the public key.
4. The publisher calls `consumeApproval(tx, { approvalId, envelope, consumedBy })` in the
   transaction that moves the pointer. A second use, another envelope or an expired approval throws
   `ApprovalError`. The caller audits that refusal, since its own transaction rolls back.

Run `pruneExpiredAuthRows(database)` about once an hour.
