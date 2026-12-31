# Signed media URLs

`MediaUrlMinter` (`src/edge/presign.ts`) gives a browser or a worker short access to one object in the private media
bucket. The bucket credentials never leave Plane C. Signing is AWS Signature Version 4 in the query string, checked
against the vectors AWS publishes (`tests/edge/vectors/sigv4.json`).

| Method | Allows | Lifetime |
|---|---|---|
| `mintUpload` | One PUT to exactly `staging/<order>/<generation>/<attempt>` | 120 s at most to **start** (`UPLOAD_GRANT_MAX_SECONDS`) |
| `mintRead` | GET of exactly `orders/<order>/<filename>` | 300 s at most |

Both ask the order port first. Anything but an ACTIVE order is refused, and an upload also needs the current generation.
`DurableDeletionStore` already fits the port.

## Threat cases

| Threat | Answer |
|---|---|
| The URL is changed to another key, bucket or method | The signature covers them: 403 |
| The lifetime is edited | Signed: 403 |
| Another content type or a larger file | `content-type` and the exact `content-length` are signed headers |
| The URL is used twice, or by someone else after the upload | `if-none-match: *` is signed, so an existing object gives 412 |
| Multipart parameters are added | Every query parameter is signed: 403 |
| An upload lands after its URL expired, or after deletion began | Never promoted, and swept. See "Deletion" |
| The fence is configured to wait too short a time | No upload URL is made: `deletion_horizon_too_short` |
| Path tricks in ids or filenames | Strict alphabets. A filename cannot contain `/` or start with `.` |
| A URL leaks into a log | It works until it expires, so never log one. Refusals carry only a code |

R2 has no form uploads, so S3's `content-length-range` does not exist there. The caller declares the exact length, the
minter compares it with the limit for that type, and the signature binds it.

## Deletion

**A signed URL limits when an upload starts, not when it ends.** The store checks the signature and the expiry when the
request arrives. An upload that began at 119 s can finish minutes later, after a sweep that looked too early.

So a deletion waits for a horizon that counts everything, from the moment the order left ACTIVE:

```ts
const maxGrantHorizonMs = 1000 * deletionHorizonSeconds({
  maxJobRuntimeSeconds, // the longest job that may still write
  maxUploadTransferSeconds, // the longest one upload may take
  clockSkewSeconds,
}); // = 120 + the three of them
```

**The minter refuses to make an upload URL when the fence does not wait that long.** It takes the horizon that the fence
really runs with, and compares:

```ts
deletion: {
  fenceHorizonMs, // the `maxGrantHorizonMs` that the fence was given
  limits, // the same three as above
  transactionDelaySeconds, // the longest time between the fence's start time and the commit of DELETING
}
// Refused with `deletion_horizon_too_short` unless
// fenceHorizonMs >= 1000 * (120 + the three limits + transactionDelaySeconds)
```

`transactionDelaySeconds` is needed because the fence reads its start time before it commits DELETING. A grant can be
minted in between. It must be above zero, and it is only true if a statement or transaction timeout enforces it. Reading
is not affected. The fence's own default of five minutes leaves only 180 s for the three limits and the delay together.
With more than that, **every upload is refused** until the fence is configured.

The first two have no default, because this module cannot know them. **They are only true if something enforces them**:
a timeout on the job, and a limit on the transfer. R2's documentation states no limit for how long an accepted upload may
run, so the horizon is a promise about our clients, and the orphan scan below is what catches a broken one.

The order of events (architecture, section 4):

1. Uploads land only under `staging/`. The bucket has a lifecycle rule that expires `staging/` after **one day** and
   aborts unfinished multipart uploads after one day (the default for those is seven).
   R2 usually removes objects [within 24 hours of expiration](https://developers.cloudflare.com/r2/buckets/object-lifecycles/),
   so count on two days, not one.
2. Deletion begins: the order leaves ACTIVE, no new URL is minted and no promotion passes the fence. The grant's clock
   starts **before** the order is read, so a grant that raced the deletion still ends at most 120 s after the change to
   DELETING was **committed**. The horizon should count from that commit. Today the fence counts from a little earlier, which
   is what `transactionDelaySeconds` is for.
3. **First sweep**, right away: objects, versions, multipart uploads and temporary files. The receipt is `PROVISIONAL`.
4. Wait for the horizon.
5. **Second sweep**, of the same four. The receipt becomes `FINAL` only when it finds nothing left and every external copy
   is confirmed.
6. **`sweepMediaOrphans`** runs at least daily. It removes files that arrived for a DELETED order after both sweeps, and
   returns the order ids: each one is an alert, because a limit in step 4 was wrong. Files of an order that has no record
   are only reported.

R2 has no object versions ([S3 API](https://developers.cloudflare.com/r2/api/s3/api/)), so the version sweep finds nothing
there. It stays, in case the store changes.

### For the owner of `src/deletion/fence.ts`

This module cannot change the fence. It needs:

- `maxGrantHorizonMs` of at least `1000 * (deletionHorizonSeconds(limits) + transactionDelaySeconds)`, from the same
  configuration as the minter's `deletion`. Its default of five minutes leaves 180 s for the job, the transfer, the clocks and the delay.
- A start time read **after** the change to DELETING is committed. Today it is read before, so a slow commit shortens the
  horizon by that time. Until then, `transactionDelaySeconds` must cover it.
- The first sweep at the start of the deletion, with a `PROVISIONAL` receipt. Today both sweeps run back to back after the
  horizon, so photos stay longer than they must, and nothing is recorded before that.
- A copy that is pinned to the `etag` which `verifyStagedObject` returned (`x-amz-copy-source-if-match`).
- `issueSingleKeyStagingGrant` must not make real URLs: its grant lives as long as the whole horizon.

The fence itself changes in its own piece of work. These three cases from the review fail today at the fence, and are the
**acceptance tests** for that work. Times are from the start time that the fence records.

| Case | Today | Must be |
|---|---|---|
| The fence runs with its default horizon. An upload that the store accepted in time completes at 301 s | The receipt is `FINAL` at 300 s | Not `FINAL` while an accepted upload can still complete |
| Horizon 320 s, DELETING commits after 10 s. A URL is minted at 9 s, its upload runs from 128 s to 327 s | `FINAL` at 320 s | The horizon counts from the commit, or includes the delay |
| A deletion begins while a file is in `staging/` | The file stays, there is no provisional receipt, and both sweeps run together at the end | First sweep at once, with a `PROVISIONAL` receipt. The second after the horizon |

Until then the minter's check keeps the first two from happening with URLs made here, because it mints none under such a
horizon.

## Before a promotion

`promoteStagedUpload` is the one way from `staging/` to `orders/`. It calls `verifyStagedObject`, which HEADs the object
and compares it with the grant, and then the fence, which checks ACTIVE and the generation again.

| Reason | Meaning |
|---|---|
| `missing` | Nothing was uploaded |
| `size_mismatch`, `content_type_mismatch` | Not what was granted |
| `late_upload` | The store dates the object at or after the end of the grant. Ask for a new upload |
| `wrong_order` | The grant is for another order or generation |
| `invalid_filename` | `mintRead` would refuse this final name: letters, digits, `.`, `_` and `-`, at most 128, not starting with a sign |

**An upload must therefore finish within its 120 s to be usable.** For large files on slow phones, make the files smaller
or raise `UPLOAD_GRANT_MAX_SECONDS`. The horizon follows it.

## API team: what to do

1. Check that the signed-in person owns the order **before** calling the minter. It only knows the order's state.
2. Configure `maxUploadBytes` for each content type you accept. An unlisted type is refused.
3. Send the client `url`, `method` and `headers`. It must send those headers exactly and a body of exactly
   `contentLength` bytes. Browsers set `content-length` themselves.
4. On a retry with other bytes, use a new `attempt`.
5. Keep the grant. Promote only through `promoteStagedUpload`, then decode the file: a content type does not prove what
   the bytes are.
6. When promoting, store `Cache-Control: private, no-store` on the object.
7. Set the lifecycle rules from "Deletion", and schedule `sweepMediaOrphans`.
8. Pass `deletion` from the same configuration that sets up the fence. A wrong value there cannot be seen from here.
9. CORS on the media bucket: `PUT` and `GET` from your origins, allowed headers `content-type` and `if-none-match`. An
   expired URL answers without CORS headers, so a browser sees a network error. Check `expiresAtMs` first.

Signed URLs work only on `<account>.r2.cloudflarestorage.com`, not on a custom domain.

Variables: `CLOUDFLARE_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET_MEDIA`.

## Not tested against the real service

R2 itself has not been called. To measure in staging:

- 403 when a signed `content-length` or `content-type` does not match, and 412 for the second PUT. Until then,
  `verifyStagedObject` is what enforces size and type.
- Whether an upload that began before the expiry may finish after it. This module assumes that it may.
- Whether `Last-Modified` is the start or the end of an upload. If it is the start, `late_upload` misses slow uploads. The
  fence and the horizon still protect a deletion, and the tests cover that case.
