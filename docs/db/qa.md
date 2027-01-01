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
  also sets every time, from `rapt_qa_clock()`. What the application sends as a time only says how long the claim lasts,
  24 hours at most.
- `qa_exceptions_history` writes one event for each change, in the same transaction.

| Name in the error | When | `QaQueueError` |
|---|---|---|
| `qa_exceptions_need_exception` | The decision does not ask for a person | `not_an_exception` |
| `qa_exceptions_claimed` | Another reviewer has a live claim | `already_claimed` |
| `qa_exceptions_not_claimed` | A resolution without a live claim of the same reviewer | `not_claimed_by_reviewer` |
| `qa_exceptions_resolved` | It is decided already | `already_resolved` |
| `qa_exceptions_approval` | One of its reasons has `humanMayApprove: false` | `approval_not_allowed` |
| The foreign key to `qa_decisions` | The order was deleted in the meantime | `not_found` |
| `qa_exceptions_start_open`, `qa_exceptions_frozen`, `qa_exceptions_no_reopen` | The stores never do this | None |

The reasons that nobody may approve are listed in the trigger as well. A new one in `src/qa/reasons.ts` needs a migration.
A test goes through all reasons and fails until the two lists agree.

## Repeated and cancelled calls

- A second insert of the same file returns the first row, also when both run at once.
- `enqueue` refuses a record whose `outcome` is not `exception`. Otherwise it uses only its id: what is queued is the stored
  row, and the trigger checks the stored outcome again.
- The same resolution by the same reviewer again returns the row. Another one is refused.
- An aborted signal stops a store before its next statement or its commit, and the transaction is rolled back. A statement
  that is running ends at the statement timeout of the connection. If the commit was sent already, the next try finds the row.
- `list({ after })` goes by age, then by id. An exception that is committed later with the same or an earlier time can be
  before the last row of a page. It is not on the next pages, so start from the beginning again after the last one.

## People

`PostgresArtworkReviews` (`src/db/artwork-reviews.ts`) is the queue behind the staff routes in the [README](../../README.md). In one
transaction it checks who asks, changes the queue and writes the audit entry, so none of them happens without the others.

- It knows only the last drawing of each card. What waits about an earlier one is not shown, and gives 404.
- A claim checks with `rapt_media_check` that the order may print, before it takes the review. That is also the order in
  which a deletion locks them. A refusal leaves the review open.
- A decision is about the picture, so it is taken even if the order was refunded since the claim. Before it queues a print
  job, the worker checks again, with the order locked, that it may print.
- The link of a claim is for looking, like the one of `/api/staff/media-links/playback`, and is not listed as a copy outside our storage.
  Only a print link is, because that one is there to take the file away. A reviewer must not keep the file.
- The audit entry names the order, the card and the decision. It leaves out the id of the review, which is made from the
  hash of the file: a deletion removes the review, and the log stays. (`print_artworks` is `append_only` and keeps the hash.)
- Photos of customers (`customer_image`) are not shown yet. Nothing queues any.

## Deletion

The SHA-256 of a photo is tied to a person. When an order stops being ACTIVE, `order_fences_forget_qa` deletes its decisions
in that same transaction, and the exceptions and events go with them. A decision or claim that is being written holds the
deletion up until it commits, and is then deleted too. If that takes longer than `lock_timeout` (5 s), the deletion fails with
`55P03` and has changed nothing: call it again, as after any failure (`docs/deletion/fence.md`). The application itself may not delete these rows.

An order that is refunded, cancelled or shipped keeps them.

## Tests

`tests/qa/queue-cases.ts` has what every queue must do. It runs against the one in memory and against Postgres.
`tests/db/qa-store.test.ts` has the rest as `rapt_app`: races on two connections, raw SQL against each rule, deletion, and the
whole gate on these stores. It replaces `rapt_qa_clock()` with a clock that the test moves.
