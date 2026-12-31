# Deletion fence

Deletes an order's media so that nothing can arrive afterwards, and gives the customer a receipt that is true. Spec §4.

- Code: [`src/deletion/fence.ts`](../../src/deletion/fence.ts), which also exports the rest of the folder.
- The database side: [`ports.ts`](../../src/deletion/ports.ts) and [store-contract.md](store-contract.md).
- The storage side: [`bucket.ts`](../../src/deletion/bucket.ts), and [`s3-bucket.ts`](../../src/deletion/s3-bucket.ts)
  for R2 and other storage with the S3 API.

It deletes files in our own storage. It tracks the copies outside our storage and does not delete those. Physical cards
are out of scope.

## What it guarantees

1. **Deletion is terminal.** One atomic step makes the order `DELETING`, raises its generation and writes the first
   receipt. From then on every new upload grant, promotion and external copy is refused. The order never reopens: a new
   purchase gets a new order id.
2. **Nothing is removed before `DELETE_ORDER` is durable.** If the ledger is down, the order is already closed and its
   media is still there. A repeat goes on from that point.
3. **It does not rely on cancelling jobs.** It asks for that and does not wait. A job that keeps running is stopped by
   the fence.
4. **Uploads are fenced.** A grant is for one key, `staging/<order>/<generation>/<attempt>`, with an expiry that storage
   enforces. Only a promotion moves a file to `orders/<order>/`. It needs an ACTIVE order at the current generation and
   the ETag of the object that was checked. If that object was replaced, storage refuses the copy.
5. **It sweeps twice,** at the start and after the horizon. The second sweep also waits for every registered promotion.
6. **Only a complete, empty listing is proof.** The answer to a delete is not.
7. **FINAL means everything is gone:** our own storage was listed empty after the horizon, and every external copy is
   confirmed. If media turns up later, a new PROVISIONAL revision contradicts it. No revision is ever changed.

This depends on three things that the fence cannot check: the store does each step atomically, the limits below are
enforced, and every bucket that can hold media is configured.

## The horizon

An upload grant limits when an upload may **start**. A slow upload can end long after the grant expired, so the second
sweep waits for the sum of five limits:

| Limit | Default | What must enforce it |
|---|---|---|
| `maxTokenLifeSeconds` | 120 | Storage, through the signed expiry |
| `maxJobRuntimeSeconds` | 900 | The job runner. It includes a copy the job started, also one that storage finishes later |
| `maxUploadTransferSeconds` | 600 | The uploader, or a proxy in front of storage |
| `clockSkewSeconds` | 30 | Time synchronisation of the store, the link minter and storage |
| `transactionDelaySeconds` | 10 | The database, through its transaction timeout |

- The defaults add up to 1,660 seconds. **They are on the safe side and not measured.** Set them for the real deployment.
- `maxGrantHorizonMs` can make the horizon longer, never shorter.
- The store counts from its own clock. It keeps the limits with each grant, so a grant from before a change still counts
  with the limits it was given.
- A repeat with longer limits extends a deletion that is waiting. Nothing shortens it.
- Whoever mints upload links must take the lifetime from `fence.limits`, the same object.

## The steps

```ts
const fence = new RaceFreeDeletionFence({ media, others: [backup] }, store, { limits, jobs });

await fence.initiateDeletion(orderId); // now
await store.closeExternalCopies({ orderId, copies }); // when every copy outside our storage is known
await fence.finalizeSweepAndIssueReceipt({ orderId }); // at horizonExpiresAtMs or later
await fence.confirmExternalDeletion({ orderId, copyId, confirmedBy, evidenceRef }); // for each copy that is gone
await fence.scanForOrphans(); // on a schedule, at least daily
```

**The fence starts no timers.** Something has to call the later steps. `horizonExpiresAtMs` is in the result of the
first one. The second sweep refuses an ACTIVE order, so a stray retry cannot start a deletion.

A crash, a lost connection or a storage error between two steps loses nothing: call the same method again.

**Once the receipt is FINAL, a repeat of these calls does not look at storage again.** `finalizeSweepAndIssueReceipt` and
`confirmExternalDeletion` answer with the receipt that exists, so that answer is no new proof. Media that arrives later is
found by `scanForOrphans`, which therefore has to run on a schedule.

The fence copies its configuration when it is made. To add a bucket or to change a limit, make a new fence.

| `DeletionNotReadyError.code` | What to do |
|---|---|
| `horizon_not_passed`, `horizon_moved` | Call again at `retryAtMs`. Without that value, call again now to get it |
| `external_copies_not_closed` | Call `closeExternalCopies`, with an empty list if there are none |
| `promotions_in_flight` | Call again soon. If the process of a promotion died, see below |
| `media_remains` | Call again. If it stays, `cause` has the first error of a delete |
| Any other code | Another call was faster or the first steps are missing. Call again |

**A promotion whose process died** holds the second sweep back until somebody releases it. That is on purpose: nobody
else can know that its copy will not land. `store.listPromotions` shows when it was registered. Once
`maxJobRuntimeSeconds` have passed since then and the process is gone, call `store.releasePromotion`.

**A promotion whose answer was lost** is released right away, although storage may still finish the copy. Only
`maxJobRuntimeSeconds` covers that case.

## Buckets

`media` is the bucket for uploads and finished files. `others` lists every other bucket that can hold media of an order,
such as a backup. **A bucket that is missing there is never swept, and the receipt will be wrong.** Media is found only
under `orders/<order>/`, `staging/<order>/` and `tmp/<order>/`, so temporary files belong under
`temporaryPrefixFor(orderId)`.

A bucket has to list everything that still holds bytes: objects, unfinished multipart uploads and, where the bucket keeps
them, old versions and delete markers. The listing ends without an error only if every page of every kind was read. A
kind that the provider cannot list is an error, not an empty answer. `removeMedia` gets all of an order's media at once,
tries every item, and throws at the end if one could not be removed. Two listings that disagree prove nothing, and an
empty one does not win.

### `S3MediaBucket`

```ts
const media = new S3MediaBucket({ host: `${accountId}.r2.cloudflarestorage.com`, region: "auto", bucket, credentials });
```

- **R2 keeps no versions** and cannot list them. There it lists objects and unfinished multipart uploads.
- **Every other host** is asked for versions, delete markers and unfinished multipart uploads. A host that refuses one of
  these requests cannot be swept, and the deletion stays unfinished.
- **The key needs** permission to list objects and uploads, to delete, to abort uploads, and to copy in the media bucket.
  Where versions are kept, also to list and delete versions.
- **A lock wins.** An object that a retention rule protects stays, and the receipt stays PROVISIONAL. Sweep again when the
  lock has ended.
- **It never repeats a request.** An error ends the step, and a repeat of the step goes on. Its errors hold the operation,
  the status and a known error code, never a key.
- **An unclear listing is an error, never an empty one.** A page is refused when it has an element that the S3 API does not
  describe there, contradicts the request or itself, is not UTF-8, or names a key outside the prefix. It may leave out
  what only repeats the request, such as `Prefix` or `KeyCount`. Fields of an entry that we do not know are ignored.
- **A key with a character that XML 1.0 does not allow** makes every listing of its folder fail. Our own keys have none.
  Remove such an object by hand.
- **It copies its options.** To use other credentials or another bucket, make a new one.
- **It was tested against a server written from the documentation, not against real storage.**

## Media that turns up later

After the second sweep, media can only come back if one of the limits did not hold. `scanForOrphans` looks for it in every
bucket. While the receipt of a `DELETED` order is still PROVISIONAL, a repeated second sweep and a confirmation look too,
and throw `OrphanedMediaError`. After FINAL only the scan looks. The finding is recorded first and the media removed
after that.

| Result of the scan | Meaning |
|---|---|
| `cleaned` | Media of a `DELETED` order, recorded and removed. Find out which limit did not hold |
| `failed` | It could not be recorded or not be removed. Scan again |
| `unclear` | The first listing had media and the second had none. Nothing was recorded. Scan again |
| `unknownOrders` | Folders without an order in the store. Never deleted here |

The receipt is then PROVISIONAL again. Neither the scan nor a later confirmation makes it FINAL. That takes a new
`finalizeSweepAndIssueReceipt`, called after the cause is known.

## Receipts

| Situation | `status` | `horizonSatisfied` | `internalPrefixEmptyVerifiedAt` | May be emailed |
|---|---|---|---|---|
| Before a clean second sweep | PROVISIONAL | false | null | no |
| Second sweep clean, a copy outstanding | PROVISIONAL | true | time of the sweep | **yes** |
| Second sweep clean, nothing outstanding | FINAL | true | time of the sweep | **yes** |
| Media turned up again | PROVISIONAL | true | null | no |

The order becomes `DELETED` when our own storage was proven empty, also while an external copy is still outstanding.
Check `isSendableDeletionReceipt(receipt)` before `toDeletionReceiptInput`: the email refuses the others.

## Known limits

- **A copy abandoned at the storage provider.** After a lost answer or a dead process, nothing proves that storage will
  not still finish the copy. The fence relies on `maxJobRuntimeSeconds` for that, and does not ask storage.
- **Listings that lag behind.** The fence believes a complete listing. If storage answers with an old state, only the
  orphan scan finds the rest.
- **A clock that jumps while a process runs.** `clockSkewSeconds` covers a steady difference between clocks, not a jump
  during a deletion.
