# Signed media URLs

`MediaUrlMinter` (`src/edge/presign.ts`) gives a browser or a worker short access to one object in the private media
bucket. The bucket credentials never leave Plane C. Signing is AWS Signature Version 4 in the query string, checked
against the vectors AWS publishes (`tests/edge/vectors/sigv4.json`).

| Method | Allows | Lifetime |
|---|---|---|
| `mintUpload` | One PUT to exactly `staging/<order>/<generation>/<attempt>` | 120 s at most |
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
| An upload lands after deletion began | See "Deletion fence" |
| Path tricks in ids or filenames | Strict alphabets. A filename cannot contain `/` or start with `.` |
| A URL leaks into a log | It works until it expires, so never log one. Refusals carry only a code |

R2 has no form uploads, so S3's `content-length-range` does not exist there. The caller declares the exact length, the
minter compares it with the limit for that type, and the signature binds it.

## Deletion fence

The grant's clock starts **before** the order is read. If a deletion starts after that read, the grant still ends at
most 120 s after the deletion began.

An upload that started just before the end can finish later. **Nothing in the URL limits how long an upload takes**: R2
checks the expiry when the request arrives. The fence's horizon should satisfy:

`maxGrantHorizonMs >= 120 s + the longest upload + clock skew`

The default horizon is 300 s, which leaves 180 s for the upload. A slower one could land after the fence's sweep, and a
photo would stay in the bucket after the deletion receipt. **Fence owner: raise the horizon if large files on slow phones
are allowed, and sweep `staging/<order>/` once more a day later.** A lifecycle rule that expires `staging/` after one day
is a good second net. `issueSingleKeyStagingGrant` in the fence reports its own, longer expiry. Use the `expiresAtMs`
from this minter for the client.

## API team: what to do

1. Check that the signed-in person owns the order **before** calling the minter. It only knows the order's state.
2. Configure `maxUploadBytes` for each content type you accept. An unlisted type is refused.
3. Send the client `url`, `method` and `headers`. It must send those headers exactly and a body of exactly
   `contentLength` bytes. Browsers set `content-length` themselves.
4. On a retry with other bytes, use a new `attempt`.
5. Treat the upload as untrusted. Before promotion, HEAD the staging object, compare size and type, then decode it.
   A signed content type does not prove what the bytes are.
6. When promoting, store `Cache-Control: private, no-store` on the object.
7. CORS on the media bucket: `PUT` and `GET` from your origins, allowed headers `content-type` and `if-none-match`. An
   expired URL answers without CORS headers, so a browser sees a network error. Check `expiresAtMs` first.

Signed URLs work only on `<account>.r2.cloudflarestorage.com`, not on a custom domain.

Variables: `CLOUDFLARE_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET_MEDIA`.

## Not tested against the real service

R2 itself has not been called. In staging, check that it answers 403 when a signed `content-length` or `content-type`
does not match, and 412 for the second PUT. Until then, step 5 is what enforces the size.
