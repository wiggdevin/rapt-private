# Media grants, copies and Mode B jobs

[Migration 0011](../../drizzle/0011_media.sql) uses `rapt_own_table` for row security
and grants `rapt_app` SELECT and INSERT on all three tables. There is no table-wide
UPDATE, DELETE or TRUNCATE grant.

| Table | Class | UPDATE columns |
| --- | --- | --- |
| `staging_upload_grants` | `append_only` | None |
| `registered_media_copies` | `keep_rows` | `deleted_at` once |
| `mode_b_jobs` | `keep_rows` | `status`, `ai_vendor_job_id`, `priority`, `available_at`, `lease_owner`, `lease_expires_at`, `run_count`, `last_error_code` |

## Upload and promotion

First call `issueSingleKeyStagingGrant` through the [deletion fence](../deletion/fence.md).
The store records the expiry and runtime limits in `staging_grants` for the deletion
horizon. Record the exact `staging/<order>/<generation>/<attempt>` key, line and byte
limit in `staging_upload_grants` before handing out a link. Use the store's expiry or
earlier, at most one hour from issuance. The upload row alone never authorizes a link.
Keep both histories append-only so the horizon and the key binding survive retries.

Use short READ COMMITTED transactions. Grants, job creation, progress, renewals and
final-key registration require the current ACTIVE generation, `rapt_orders_may_play_or_print`
and no lost dispute or full refund. Before minting, a line may have no pointer or card.
Each existing pointer and card for the line must be active. Cards bound only to the
order apply throughout it. A promotion has no line ID, so it checks the whole order.
Fences without an `orders` row retain the original deletion rules.

The guard locks the order, fence, editions and cards in that order with NOWAIT and
probes the [payment locks used for printing](print.md). The first check releases
its probe locks. Leave the second check deferred until commit. Retry the transaction
on SQLSTATE `40001`. Wait for commit before external work and recheck before handoff.

The existing `media_promotions` primary key is `(order_id, promotion_id)`.
`PostgresDeletionStore.releasePromotion` inserts a release-only row or sets
`released_at` only if still null. Repeating a release preserves the first timestamp
and never frees the ID for reuse. Release remains available even during deletion.

## Job lifecycle

Start `queued` at zero runs with no vendor job ID. Claim with a live lease and
increment `run_count` by one. Workers must include both `lease_owner` and `run_count`
in their `WHERE` clause when updating a leased job, because the trigger verifies
the stored owner rather than caller identity. Only the same worker may renew a live
lease without shortening it or changing the count. After expiry even that worker must
claim again. Leaving `running` clears both lease fields. A running job may return to
the queue or enter QA. QA can move between `qa_flagged` and `qa_passed`. Only a pass
permits promotion. The vendor job ID is write-once.

Register the external copy (`external_copies` and `registered_media_copies`) before
calling the AI vendor. If a hold or deletion lands after the vendor accepts a job
but before `ai_vendor_job_id` is recorded on `mode_b_jobs`, stopping transitions
freeze that column; record the vendor identifier in the external-copy evidence and
deletion-incident tracking rather than mutating the stopped job row.

Stopping remains possible after restriction or deletion. A `failed` job can requeue
only after another eligibility check. PostgreSQL stamps `completed_at` on promotion,
cancellation or stale rejection. Those three states freeze the entire row.

## Deletion and retention

Keep non-PII operational metadata indefinitely, including after `DELETED`. Use opaque
IDs, machine codes, digests and storage keys only. Never store media bytes, signed
URLs, customer filenames or vendor payloads here. The deletion fence purges the
bytes from object storage and verifies the swept prefixes. The last clean sweep marks
every internal copy of the order as deleted. Mark each one that goes earlier once. A reference can recur only after its previous row is marked deleted.

For each external copy, register a unique `external_copy_id` in the existing
[deletion store](deletion-store.md) first. The link must match the order and kind.
Setting `deleted_at` stamps the deletion time (never before `registered_at`) and
requires that exact `external_copies` row's `confirmed_at`.
Late discoveries still go through the store's receipt correction process.
