# Deletion fence

Deletes an order's media so that nothing can arrive afterwards, and gives the customer a receipt that is true. Spec §4.
Code: `src/deletion/`, imported through `src/deletion/fence.ts`. The database side is in
[store-contract.md](store-contract.md).

It deletes files in our storage: rendered media, uploads and temporary files. It tracks three copies outside our storage.
Physical cards are out of scope.

## What it guarantees

1. **Deletion is terminal.** One atomic store step makes the order `DELETING`, raises its generation, requests
   `DELETE_ORDER` and creates the receipt. From then on every new upload grant, promotion and print authorisation is
   refused. The order never reopens: a new purchase gets a new order id. Calling it again changes nothing.
2. **It does not rely on cancelling jobs.** Cancellation is requested and not waited for. A job that keeps running is
   stopped by the fence.
3. **Uploads are fenced.** A grant is for one key, `staging/<order>/<generation>/<attempt>`, with an expiry that storage
   enforces. Only a promotion moves a file to `orders/<order>/`. It needs an ACTIVE order at the current generation,
   checked in the step that registers the copy, and the ETag of the object that was verified. If that object was
   replaced, storage refuses the copy. The deletion waits until every registered copy is released.
4. **It waits long enough.** See the horizon below.
5. **It sweeps twice.** At the start, and again after the horizon. Each sweep covers objects, versions, multipart uploads
   and temporary files, then lists them again. An orphan scan stands behind both.
6. **FINAL means everything is gone**, and it never goes back.
7. **Confirmations cannot overwrite each other.** Each changes only its own copy. Whichever comes last makes the receipt
   FINAL.
8. **A print that was authorised is on the receipt.** Checking the order and marking `print_vendor` as `outstanding` is
   one step.

This depends on the store doing each step atomically, and on the limits below being enforced.

## The horizon

An upload grant limits when an upload may **start**. A slow upload can finish long after the grant expired, so the second
sweep has to wait for the slowest one:

```
horizon = maxTokenLifeSeconds + maxJobRuntimeSeconds + maxUploadTransferSeconds + transactionDelayAllowanceSeconds
```

| Input | Default | What must enforce it |
|---|---|---|
| `maxTokenLifeSeconds` | 120 | Storage, through the signed expiry |
| `maxJobRuntimeSeconds` | 900 | The job runner. Includes a promotion the job started, even one that storage finishes after the reply was lost |
| `maxUploadTransferSeconds` | 600 | The uploader, or a proxy in front of storage |
| `transactionDelayAllowanceSeconds` | 30 | Your measurement: the longest time between reading an order as ACTIVE and the `DELETING` commit, plus the clock difference between the parties |

- The defaults add up to 1650 s. **They are safe guesses, not measurements.** Set all four for the real deployment.
- It counts from the time the store recorded for the `DELETING` transition, not from when somebody called the fence.
- `maxGrantHorizonMs` can make it longer. A value below the sum is raised to the sum.
- If the limits are raised while a deletion is waiting, the next call extends that deletion too. It is never shortened.
- `fence.deletionHorizonSeconds` and `fence.deletionHorizonMs` are what this fence really waits. Give the seconds to
  whoever mints upload grants, so that it can refuse to mint when the horizon is too short for its limits.

## The steps

```ts
const fence = new RaceFreeDeletionFence(bucket, store, { limits, jobs });

await fence.initiateDeletion(orderId);              // now
await fence.finalizeSweepAndIssueReceipt({ orderId }); // at horizonExpiresAtMs or later
await fence.confirmExternalDeletion(orderId, "ai_vendor"); // whenever a vendor confirms
await fence.scanForOrphans();                       // on a schedule, at least daily
```

**The fence starts no timers.** Something has to call the second step and the scan. Read `horizonExpiresAtMs` from the
result of the first step.

The second step refuses an ACTIVE order, so a stray retry cannot start a deletion.

A crash or a storage error between two steps loses nothing. Call the same method again.

| `finalizeSweepAndIssueReceipt` throws `DeletionNotReadyError` | What to do |
|---|---|
| `horizon` | Call again at `retryAtMs` |
| `draining` | A copy is still registered. Call again soon. If its process died, see below |
| `dirty` | Something was still listed after deleting. Call again, and look into it if it stays |

**A promotion whose process died** keeps the deletion waiting for ever. That is on purpose: nobody else can know that the
copy will not land. `store.listRegisteredCopies` shows when it was registered. Once the job runtime limit has passed and
the process is gone, call `fence.releaseAbandonedCopy(orderId, copyId)`.

**A copy whose reply was lost** is released right away, although storage may still finish it. Only the job runtime limit
covers that case, and the orphan scan finds it if the limit was wrong.

**The orphan scan** removes media that turned up for a `DELETED` order. Every id in `cleaned` is an alert: one of the
limits above did not hold. `unknownOrders` are only reported, never deleted. The receipt stays as it is.

Temporary files must be stored under `temporaryPrefixFor(orderId)` (`tmp/<order>/`). No sweep finds them anywhere else.

## Before media leaves our storage

Ask first, every time, and send nothing without `authorized: true`:

```ts
const { authorized } = await fence.authorizePrint({ orderId, generation });
// The same for "ai_vendor" and "downloaded_print_composite":
await fence.authorizeExternalCopy({ orderId, generation, copy: "ai_vendor" });
```

An authorisation that came just before the deletion still counts. The print may go out, and the receipt says
`print_vendor: outstanding` until the vendor confirms.

## Receipt states

Each external copy is `not_applicable`, `outstanding` or `confirmed`. `confirmed` never goes back.

| Situation | `status` | `horizonSatisfied` | `internalPrefixEmptyVerifiedAt` | May be emailed |
|---|---|---|---|---|
| Deletion began, first sweep not clean yet | PROVISIONAL | false | null | no |
| First sweep clean, waiting for the horizon | PROVISIONAL | false | time of the sweep | no |
| Second sweep clean, a copy outstanding | PROVISIONAL | true | time of the sweep | **yes** |
| Media turned up again before FINAL | PROVISIONAL | unchanged | null | no |
| Everything confirmed, last check not done | PROVISIONAL | true | time of the sweep | no |
| Second sweep clean, nothing outstanding | FINAL | true | time of the sweep | **yes** |

A sweep counts as the second one only if, **when it began**, the horizon had passed, no copy was registered and
`DELETE_ORDER` was durable. A file that it finds and removes is fine. What must be empty is the listing afterwards.

`isSendableDeletionReceipt(receipt)` is the last column. Check it before passing a receipt to `toDeletionReceiptInput`:
the email refuses the others.

The order becomes `DELETED` when our own storage was proven empty after the horizon, even while a vendor is still
outstanding.
