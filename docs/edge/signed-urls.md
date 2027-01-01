# Links to private media

`MediaLinkSigner` (`src/edge/media-links.ts`) makes a link that reads one finished file from the private media bucket. The
bucket credentials never leave Plane C. This is the only code that signs links to an order's files. The signature itself,
AWS Signature Version 4 in the query, is `presignUrl` in `src/edge/sigv4.ts`, checked against the vectors that AWS publishes.

```ts
const bucket = loadMediaBucket(process.env);
const signer = new MediaLinkSigner({ ...bucket, orders, allowedHosts });
const { url, expiresAtMs } = await signer.sign({ orderId, filename }); // for playback
// The same link again, as it was signed at an earlier time: signer.sign(request, signedAtMs)
```

| `use` | Shortest life | Longest life, also when no life is given | For |
|---|---|---|---|
| `playback`, the default | 1 s | 300 s | A player, right before it loads the file |
| `print` | 38 h | 48 h | The `artwork_url` of a print job |

Only `use: "print"` reaches the longer limit. A larger number without it is refused.

**What 48 hours mean:** whoever holds a print link can read that one artwork until the link expires or the file is deleted.
Nobody can take the link back in between.

A link reads exactly `orders/<order>/<filename>`. It cannot list, write or delete, and it cannot be changed to another
file, bucket or lifetime: the store answers 403.

`MediaLinkSigner` reads the order before it signs, and refuses any order that is not ACTIVE. It reads the order again after
signing, in case a deletion began in between. If the order store fails, it throws `The order store could not be read`,
without the store's own error: look for that one in the store's log.

Links are never in the edge manifest, which is public.

## Before you call it

1. Check that the requester may see the order. The signer only knows whether the order is ACTIVE.
2. For `print`, also call `authorizeExternalCopy` with kind `print_vendor` right before the job leaves, or the deletion
   receipt will not know about the vendor's copy. The signer does not do this. The staff route for print links adds a
   copy of its own for each link.
3. **Never put a link into a log, an error message, a receipt or an email.** Whoever has it can use it. It also shows the
   account id, the bucket name and the access key id, but not the secret.

## Print jobs

**Life.** The coordinator refuses artwork with less than 24 hours left, when it takes a job and again right before it sends
the order. So with the default life of 48 hours a job may wait one second less than 24 hours after its link was signed,
and with the shortest life of 38 hours one second less than 14. Pass `expiresAtMs` on as the expiry
of the artwork. Every retry must use the same link, and signing again gives another one.

A life below 38 hours is refused: 24 for the coordinator and 14 for its queue. With the queue's present settings, 20 retries
wait up to 11.2 hours in all, and 21 tries of 5 minutes take 1.75. If those settings grow, `MEDIA_LINK_MIN_SECONDS` must
too. A vendor that keeps answering 429 can hold a job longer than any of this.

**A signed link cannot be renewed.** The coordinator's print guide asks for access that can be extended behind the same
URL, for example when the vendor is down. This link cannot do that: a job that waits longer fails with `artwork_expiring`
and cannot go on with its link. That needs a stable address of our own that checks the order and then reads the file.
There is none yet.

**Host.** Links have the path-style form, and the entry for the coordinator's `PRINT_ASSET_ALLOWED_HOSTS` is

```text
<account>.r2.cloudflarestorage.com/<media bucket>/orders/
```

`mediaLinkScope(bucket)` returns it. It has no `https://` and no port. A host without a path matches nothing there. The
signer takes the same entries as `allowedHosts` and does not start unless one of them is exactly this scope. It does not
look for wider entries next to it, such as the whole bucket. Keep those out yourself: they would also let through uploads
that nobody has checked.

The entry covers every finished file of every order, not only print files, because both are under `orders/<order>/`. A
narrower one needs print files under a prefix of their own.

Signed links work [only on this host](https://developers.cloudflare.com/r2/api/s3/presigned-urls/), not on a custom domain.

## In a drill

`signMediaLinkUnchecked(location, request, timestampMs)` makes the same link with the same limits, but **it does not ask
whether the order is ACTIVE, and it does not look at `allowedHosts`**. So it is not for the files of real orders. Those have
no key prefix, and it throws unless `location` has a `keyPrefix` such as `drills/42/`. The entry for the coordinator is
`mediaLinkScope(location)` here too, and ends in `drills/42/orders/`. Nothing checks that it is there.

## What a deletion does to links

| Moment | A new link | A link from before |
|---|---|---|
| The order leaves ACTIVE | Refused | **Still reads the file** |
| The first sweep has removed the file | Refused | 404 |
| The link expires | Refused | 403 |

- **A link cannot be taken back.** Until the sweep removes the file, everyone who holds the link can still read it.
- **The deletion must be told to outwait print links.** Its default horizon is 1,660 seconds. That covers playback links
  (300 seconds), but not print links. Where print links are signed, configure a horizon of at least

  ```text
  (MEDIA_LINK_MAX_SECONDS.print + clockSkewSeconds + transactionDelaySeconds) * 1000
  ```

  milliseconds, with the last two as in the deletion limits of the store. With the defaults that is
  (172,800 + 30 + 10) * 1000 = 172,840,000 ms. The delay counts because a link can still be signed while the start of the
  deletion is not yet committed. If a limit grows, this must too: a configured horizon gets nothing added to it. Keep a
  longer one if there is one. The store does not know about these links, so nothing checks this. The horizon does not delay
  the first sweep, which removes the file at once.
- A download that is already running may still finish. We have not measured this.
- What was downloaded stays where it is. For print, that is the vendor's copy, which the deletion tracks on its own.
- If a file is written again under the same key before the link expires, the link reads it. The fence must prevent that,
  and the second sweep removes what slipped through.
- Withdrawing an edition does not end a link. Only the removal of the file, the expiry or the end of the R2 token does.
- Changing the secret of the R2 token should end all links at once, print links too: Cloudflare says that it is
  [invalid immediately](https://developers.cloudflare.com/r2/api/tokens/). We have not tried it with a link. So when the
  token is rotated, keep the old one until the last print link signed with it has expired or is no longer needed: up to 48
  hours, not 5 minutes.

## Settings

`CLOUDFLARE_ACCOUNT_ID`, `R2_BUCKET_MEDIA`, and `MEDIA_R2_ACCESS_KEY_ID` with `MEDIA_R2_SECRET_ACCESS_KEY`, or else the shared
`R2_ACCESS_KEY_ID` with `R2_SECRET_ACCESS_KEY`. The bucket needs a CORS rule for
`GET` from the player's origins. The bucket must not have a public hostname, or no link would be needed to read it.

## Not tested against the real service

R2 itself has not been called. To measure in staging: 200 for a fresh link, 403 after its expiry and for another method,
404 right after the file is deleted, 403 after the token is revoked, and what happens to a download that is running at that
moment.
