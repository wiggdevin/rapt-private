# Deletion fence

Deletes an order's media so that nothing can arrive afterwards, and gives the customer a receipt that is true. Spec §4.

- Code: [`src/deletion/fence.ts`](../../src/deletion/fence.ts), which also exports the rest of the folder.
- The database side: [`ports.ts`](../../src/deletion/ports.ts) and [store-contract.md](store-contract.md).
- The storage side: [`bucket.ts`](../../src/deletion/bucket.ts).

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
   enforces. Only a registered promotion puts a file under `orders/<order>/`, and it needs an ACTIVE order at the current
   generation. `promoteStagingToFinal` copies an upload, and needs the ETag of the object that was checked: if that object
   was replaced, storage refuses the copy. `writeFinalFile` is for files that we make ourselves, such as print artwork.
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
await store.closeExternalCopies({ orderId, copies }); // when every copy outside our storage is known. Print jobs are on the list at the latest since the start
await fence.finalizeSweepAndIssueReceipt({ orderId }); // at horizonExpiresAtMs or later
await fence.confirmExternalDeletion({ orderId, copyId, confirmedBy, evidenceRef }); // for each copy that is gone
await fence.scanForOrphans(); // on a schedule, at least daily
```

**The fence starts no timers.** [The worker](#who-calls-the-steps) calls the later steps. `horizonExpiresAtMs` is in the
result of the first one. The second sweep refuses an ACTIVE order, so a stray retry cannot start a deletion.

A crash, a lost connection or a storage error between two steps loses nothing: call the same method again. The same holds
when `PostgresDeletionStore` refuses a step with `deletion_time`, because the clock of the database went back. The one
exception is a promotion that was not released, see below.

The store decides when the deletion started and when the horizon ends. Both can be a little later than the call, so take
them from the answer and do not work them out.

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
| `clock_behind_receipt` | The clock of the store went back. Call again when it has caught up |
| Any other code | Another call was faster or the first steps are missing. Call again |

**A promotion whose process died** holds the second sweep back until somebody releases it. That is on purpose: nobody
else can know that its copy will not land. `store.listPromotions` shows when it was registered. Once
`maxJobRuntimeSeconds` have passed since then and the process is gone, call `store.releasePromotion`.

**A promotion whose release failed,** while its process is alive, has the same effect. The fence tries the release three
times with the same id and then throws `PromotionReleaseError`. It has `orderId`, `promotionId`, and in `copied` whether
the file was copied, or null if storage gave no answer. If the registration or the copy had failed before that, its error
is in `operationError`. Call `store.releasePromotion(orderId, promotionId)` when the store
answers again. There is no need to wait. Another promotion gets another id and does not release this one.

**A copy whose answer was lost** is released right away, although storage may still finish the copy. Only
`maxJobRuntimeSeconds` covers that case.

## Who calls the steps

- **Only the owner starts a deletion,** with `POST /api/staff/orders/delete` and after seeing what it ends. No refund,
  erased customer or order status does. Buyers are grouped by an address that nobody verified, and a refund can still
  fail later.
- **The worker's job `order-deletions` does the rest,** once a minute: `DELETE_ORDER` in the ledger, the first sweep, the
  closed list, the second sweep and both mails. It logs orders that wait for something other than time under `waiting`,
  and they take their turn behind the others.
- **The list of copies can be closed at once.** Print links and orders at Prodigi add their copy before they leave, and
  both need an ACTIVE order. A print job that staff took has none yet, so the start itself adds one for every job that
  anybody ever took, also if it was canceled or failed afterwards. One for Prodigi counts only if its order was sent.
- **The worker does this only after every server runs the version with the deletion lane.** An older one gives out print
  links without adding their copy. No worker of an older version may run either, also none without this lane: it does not know the key of
  a provisional receipt and gives that mail up as `wrong_key`.
- **The owner confirms copies elsewhere,** one by one, with `POST /api/staff/orders/copies/confirm`, and only once the
  order is `DELETED`. A link from before the deletion could give out the file until the first sweep, or a file that came late
  until the horizon, so an earlier proof may not cover everything. The server has no access to the bucket, so it only
  stores that. After the last one, the worker looks at our storage again and makes the receipt FINAL.
- **If that look finds media, the receipt stays PROVISIONAL** until [somebody has found out why](#media-that-turns-up-later). The
  worker asks for this after it has its ticket and found nothing, with `mayCheckAgain`, so a finding of another process at that moment counts too.
- **The buyer gets one provisional mail at most.** If another copy was confirmed before it left, the next revision is told
  instead. Corrections of a FINAL receipt are not sent.
- **The job `deletion-orphans` calls `scanForOrphans`,** once a day and at each start of the worker. It logs only numbers.

### What needs a person

The job `deletions-watch` reads the database every hour. It logs these with `"alert": true` until they are settled, so an alert on that word is enough:

| Fact | Meaning |
|---|---|
| `standingStill` | A step is over an hour late. `begin`: the first steps since the start. `end`: the second sweep since the horizon. `receipt`: the last look since the last copy was confirmed. `order-deletions` may not be running |
| `findings` | Media turned up again. `reviewed` says whether somebody found out why. If it stays true, `order-deletions` does not get on |
| `copiesOpen` | Copies elsewhere that nobody confirmed for 14 days since the start |
| `mailFailed` | A mail about a deletion that failed in the last 7 days. The buyer probably heard nothing |
| `erasedWithMedia` | The buyer was erased, and the order has or may have media, such as an upload link that was given out. The owner has to start that deletion |

`refundedWithMedia` has the refunded orders for which the same holds. It is no alert. Each list names at most 50, the oldest or
first by id, and its `…Count` says how many there are.

## Which bucket

An empty listing is the proof of a deletion, and the wrong bucket is empty too. So each bucket carries the name of one
database: a single file under `identity/`, which no sweep touches. The database has the same name in
`media_bucket_identity`, where the application can only read it, and the SHA-256 of the bucket's address.

`IdentifiedMediaBucket` compares both before every listing, removal and copy, and reads the name through the client that
does the work. Artwork for print is written only after the same check, and after the client that writes found the file too. Otherwise `WrongBucketError` stops the step:

| `code` | Meaning |
|---|---|
| `bucket_not_bound` | The database names no bucket yet |
| `wrong_bucket` | The bucket has another address, no name, another one, or more than one. Check the settings. Never copy the file over |

Bind them once per database, before the first media is stored, with the four R2 settings and the `DATABASE_DIRECT_URL` of
the database's owner:

```sh
npm run media:bind
```

It can be repeated after a failure. It refuses a bucket that has media or another name, and a database that has media
already or belongs to another bucket. A moved bucket therefore needs a decision by a person. Nobody has run it against R2 yet.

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

### S3 media buckets

Import `S3MediaBucket` from `src/deletion/s3-bucket.ts`. The constructor copies the bucket, prefix and credentials.
Set `keyPrefix` to a complete folder path when isolating a drill. The bucket adds it to requests and strips it from
the keys returned to the fence.

| Provider | Listings used by the fence |
| --- | --- |
| [Cloudflare R2](https://developers.cloudflare.com/r2/api/s3/api/) | R2 documents `ListObjectsV2` and `ListMultipartUploads`. Its S3 compatibility table does not list `ListObjectVersions`. Only R2 hosts ending in `.r2.cloudflarestorage.com` use the unversioned listing. |
| Backblaze B2 | B2 documents [current objects](https://www.backblaze.com/apidocs/s3-list-objects-v2), [versions and delete markers](https://www.backblaze.com/apidocs/s3-list-object-versions) and [unfinished uploads](https://www.backblaze.com/apidocs/s3-list-multipart-uploads). The fence uses the latter two on every non-R2 host. Current objects alone would miss older versions. |

**Evidence so far.** Tests use a local S3 fake for all four kinds. No live run of this adapter has yet verified either
R2 listing or either B2 listing, including continuation markers, access permissions and actual response shapes.

Grant list, delete and multipart abort permissions on each bucket, including version access where applicable. The
primary bucket also needs permission to copy with a source ETag condition. The adapter checks listing structure,
echoed request fields, object counts when supplied, key prefixes and repeated continuation markers. An unavailable
listing or a failed check stops the sweep. The adapter never falls back to a narrower listing.
The adapter requests quiet deletes. Each returned `Deleted` entry must match one key and version in that batch
and can acknowledge the item only once. A plain object has no version or new delete marker. The adapter tries
all batches and aborts before reporting the first error. If retention prevents deletion, retry the sweep after
retention ends. A copy may still finish after a timeout.

Use stable Node.js 22.23+ on the 22 line or 24.17+ on the 24 line. Requests use identity encoding, reject
redirects and have a 60-second default deadline including the body. Each response is limited to 16 MiB and each
listing kind to 10,000 pages. The adapter checks any declared byte length. Errors report the operation, status
and a fixed code. Keys containing characters that XML 1.0 cannot represent require separate cleanup.

## Media that turns up later

After the second sweep, media can only come back if one of the limits did not hold. `scanForOrphans` looks for it in every
bucket. While the receipt of a `DELETED` order is still PROVISIONAL, a repeated second sweep and a confirmation look too,
and throw `OrphanedMediaError`. After FINAL only the scan looks, and a sweep that was already running when another call
finished the deletion. That one throws the same error, also from `initiateDeletion`. The finding is recorded first, and
only what was recorded is removed after that. A file that arrives in the meantime under a new key stays for the next scan,
which records it. Under a listed key it can be removed without a record ([known limits](#known-limits)).

| Result of the scan | Meaning |
|---|---|
| `cleaned` | Media of a `DELETED` order, recorded and removed. Find out which limit did not hold |
| `failed` | It could not be recorded or not be removed, or more media came in the meantime. Scan again |
| `unclear` | The first listing had media and the second had none. Nothing was recorded. Scan again |
| `unknownOrders` | Folders without an order in the store, and the keys of files that are in no folder. Never deleted here |

The receipt is then PROVISIONAL again. Neither the scan nor a later confirmation makes it FINAL. That takes a new
`finalizeSweepAndIssueReceipt`, called after the cause is known. The worker calls it once the owner has sent
`POST /api/staff/orders/findings/review`. `deletion_reviews` keeps who it was and the reference to the proof. A review counts
for one finding, which is numbered by how many sweeps had left media by then: if anything more is found, somebody has to look again.

## Receipts

| Situation | `status` | `horizonSatisfied` | `internalPrefixEmptyVerifiedAt` | May be emailed |
|---|---|---|---|---|
| Before a clean second sweep | PROVISIONAL | false | null | no |
| Second sweep clean, a copy outstanding | PROVISIONAL | true | time of the sweep | **yes** |
| The last copy is confirmed, the check after it is not done | PROVISIONAL | true | time of the sweep | no |
| Second sweep clean, nothing outstanding | FINAL | true | time of the sweep | **yes** |
| Media turned up again | PROVISIONAL | true | null | no |

The order becomes `DELETED` when our own storage was proven empty, also while an external copy is still outstanding.
Check `isSendableDeletionReceipt(receipt)` before `toDeletionReceiptInput`: the email refuses the others.

## Known limits

- **A copy abandoned at the storage provider.** After a lost answer or a dead process, nothing proves that storage will
  not still finish the copy. The fence relies on `maxJobRuntimeSeconds` for that, and does not ask storage.
- **Two calls at the same moment.** A sweep reads the state of the order, or records what it found, right before it
  removes what it listed. If another call finishes the deletion between those two steps, a file that arrives in that
  moment under a listed key can be removed without a record.
- **A late file that is replaced while it is removed.** A scan records what it listed and then removes it by key. If another
  file took the same key in between, that one is removed too, and the record says nothing about it. The order has a finding
  by then, so its receipt waits for a person. But a removal that is held up for long enough can come after another scan, the review
  and a FINAL receipt, and then nobody hears of the second file. Neither R2 nor B2 documents a delete that depends on the ETag.
- **Provider page markers.** The fence follows the provider's continuation markers. A marker that skips an item
  can leave media behind even when both listings agree and the receipt reaches FINAL. The adapter cannot infer
  the boundary from the last returned item. Before the live drill, check how the provider paginates a known set
  of fixtures and record whether any items are skipped. Keep raw keys, IDs and tokens out of the report.
- **B2 batch deletes.** The [B2 Delete Objects example](https://www.backblaze.com/apidocs/s3-delete-objects)
  shows HTTP 204 alongside an XML body. Its example request omits version IDs and the reply reports new
  delete markers. The adapter supplies version IDs on B2 to remove specific versions and markers permanently.
  The actual response remains unverified. The adapter requires HTTP 200
  with a readable `DeleteResult`. A 204 fails that batch and `removeMedia` reports an error after trying the
  remaining items. The fence lists every bucket again. A complete, empty listing can still prove removal in
  the same sweep. If media remains, a later sweep can retry.
- **Listings that lag behind.** The fence believes a complete listing. If storage answers with an old state, only the
  orphan scan finds the rest.
- **A clock that jumps while a process runs.** `clockSkewSeconds` covers a steady difference between clocks, not a jump
  during a deletion.
