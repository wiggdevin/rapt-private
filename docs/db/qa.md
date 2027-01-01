# The print quality check on Postgres

`src/db/qa-store.ts` has the three stores that the [gate](../qa/README.md) asks for: `PostgresQaDecisionStore`,
`PostgresExceptionQueue` and `PostgresQaOrderState`. Migration `0018_qa_stores` has their tables.

| Table | Holds | The application may |
|---|---|---|
| `qa_decisions` | What the gate measured and decided about one file, once per order, generation and SHA-256 | insert |
| `qa_exceptions` | A decision that waits for a person, and what that person decided | insert, set the claim and the resolution |
| `qa_review_events` | Who queued, claimed, took over and decided, in order | nothing: a trigger writes it |

## Rules in the database

The gate prints what these rows allow, so a mistake in the application must not be able to release a card.

- `qa_decisions_active_order` refuses a decision with `order_not_active` unless its order is ACTIVE. It locks the order's fence.
- `qa_decisions_fixed` refuses every change of a decision.
- `qa_exceptions_guard` decides about claims and resolutions while the row is locked, so two reviewers cannot both win. It
  also sets every time, from `rapt_qa_clock()`. What the application sends as a time only says how long the claim lasts, a
  day at most.
- `qa_exceptions_history` writes one event for each change, in the same transaction.

| Name in the error | When | `QaQueueError` |
|---|---|---|
| `qa_exceptions_need_exception` | The decision does not ask for a person | `not_an_exception` |
| `qa_exceptions_claimed` | Another reviewer has a live claim | `already_claimed` |
| `qa_exceptions_not_claimed` | A resolution without a live claim of the same reviewer | `not_claimed_by_reviewer` |
| `qa_exceptions_resolved` | It is decided already | `already_resolved` |
| `qa_exceptions_approval` | One of its reasons has `humanMayApprove: false` | `approval_not_allowed` |
| `qa_exceptions_start_open`, `qa_exceptions_frozen`, `qa_exceptions_no_reopen` | The stores never do this | None |

The reasons that nobody may approve are listed in the trigger as well. A new one in `src/qa/reasons.ts` needs a migration.
A test goes through all reasons and fails until the two lists agree.

## Repeated and cancelled calls

- A second insert of the same file returns the first row, also when both run at once.
- `enqueue` takes the id of a decision only. What is queued, and its outcome, is the stored row.
- The same resolution by the same reviewer again returns the row. Another one is refused.
- An aborted signal stops a store before its next statement. One that is running ends at the statement timeout of the
  database connection. If it did commit, the next try finds the row.

## Deletion

The SHA-256 of a photo is tied to a person. When an order stops being ACTIVE, `order_fences_forget_qa` deletes its decisions
in that same transaction, and the exceptions and events go with them. A decision or claim that is being written holds the
deletion up until it commits, and is then deleted too. The application itself may not delete these rows.

An order that is refunded, cancelled or shipped keeps them.

## Tests

`tests/qa/queue-cases.ts` has what every queue must do. It runs against the one in memory and against Postgres.
`tests/db/qa-store.test.ts` has the rest as `rapt_app`: races on two connections, raw SQL against each rule, deletion, and the
whole gate on these stores. It replaces `rapt_qa_clock()` with a clock that the test moves.
