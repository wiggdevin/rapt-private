# Deletion drill

A script that takes one order of its own from its artwork in the media bucket to a deletion receipt that has to stay
PROVISIONAL, because the print vendor still has a copy. It uses the real fence and the real bucket client. The caller
starts it once for each operation.

```sh
npm ci --ignore-scripts
npm run build
node dist/drills/deletion.js < request.json
```

Use a supported storage runtime (Node 22.23+ on the 22 line or 24.17+ on the 24 line). The job owns a disposable
PostgreSQL database. `prepare` runs migrations, then uses the same `PostgresDeletionStore` as `begin` and `delete`.
A separate `drill_deletion_runs` table lives only in the job database. It binds each order to a digest of the account,
bucket and run folder, and to the SHA-256 of the generated artwork. Repeated calls check that binding even after a
sweep removed the file. No application migration is needed for the drill table.

## Settings

| Name | |
|---|---|
| `RAPT_ENVIRONMENT` | `staging`. Nothing else is accepted |
| `RAPT_STORE_PREFIX` | The run folder starts with `drills/`, has at least one more folder, ends with `/` |
| `CLOUDFLARE_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET_MEDIA` | The media bucket. `MEDIA_R2_ACCESS_KEY_ID` and `MEDIA_R2_SECRET_ACCESS_KEY` replace the two key settings if they are set |
| `PGHOST`, `PGPORT`, `PGDATABASE`, `PGUSER` | `127.0.0.1`, the job port (1–65535), `drills` and `postgres`. Unused by `cleanup` |

It needs no credentials of the print vendor and sends the vendor nothing.

## Requests, on stdin

Every request has `op`, `orderId` (1 to 64 letters, digits, `-` and `_`) and `generation`, which is always 1,
the generation before deletion. Only `delete` takes extra fields.

Run the operations in order. Finish every `prepare` attempt before starting `begin`.
Once `begin` commits, the script refuses `prepare`. If `prepare` fails or is interrupted,
run `cleanup` with the same settings after the process stops, even if it returned no link.

| `op` | What it does | `result` |
|---|---|---|
| `prepare` | Creates the order and puts a generated picture into the bucket, a JPEG of 1500 × 2100 pixels. Checks the listing and downloaded bytes and rechecks ACTIVE generation 1 after signing | `artworkUrl`, `artworkSha256`, `artworkExpiresAt` |
| `begin` | Commits DELETING and PROVISIONAL revision 1 together. This revision cannot be sent. The coordinator witnesses generation 2 next | `generation`: 2 |
| `delete` | See below | `ticketId`, `expectedCompletionDays`, and two proofs |
| `cleanup` | Removes the media of this order below the folder of the run | `{}` |

Here is a `delete` request with its three extra fields.

```json
{
  "op": "delete", "orderId": "drill-8", "generation": 1,
  "vendor": "prodigi", "vendorOrderId": "ord_1234567",
  "ledger": { "seq": 41, "headHash": "<64 hex digits>" }
}
```

`ledger` is the entry of `DELETE_ORDER` that the caller has written to the ledger **for generation 2** after `begin`.
It contains the sequence number and hash. The drill records the caller's word for it and does not read the ledger.

The drill signs a GET link with `signMediaLinkUnchecked` ([signed-urls.md](../edge/signed-urls.md)). It works for 48 hours from `prepare`,
for anyone who has it. The coordinator takes it only if its `PRINT_ASSET_ALLOWED_HOSTS` has an entry for the folder of
the run in the form `<account>.r2.cloudflarestorage.com/<bucket>/<RAPT_STORE_PREFIX>orders/`.

## Answer, on stdout

A successful `cleanup` can return the following single line.

```json
{ "requests": { "logA": 13, "postgres": 0 }, "result": {} }
```

`logA` counts every request to the media bucket and `postgres` counts `pg.query` calls, including migrations,
`BEGIN` and `COMMIT`. Multiple SQL statements sent together count as one call. Retries and failed calls count too.
Both counts are always present. `begin` sends nothing to the bucket and `cleanup` sends nothing to the database.

Accept stdout only with exit code 0. A failure can occur after the script writes its answer.
On exit 1 or termination by signal, discard the entire answer, including the counts.
Diagnostics omit input values, storage keys, links and provider replies. The script reports
`Out of time` at its 59-second deadline, which includes reading stdin, and `Unexpected error`
for an uncaught exception or unhandled rejection.

## Reading the listing counts

Before the job database is discarded, read only this column for the order using a bound parameter.

```sql
SELECT listing FROM drill_deletion_runs WHERE order_id = $1 AND listing IS NOT NULL
```

For each prefix, the script lists open multipart uploads before objects.
The first verified pre-sweep listing survives retries. `objects` and `uploads` count entries. `objectPages` and
`uploadPages` count successful pages across the three order prefixes, including empty pages. One artwork with no
uploads normally gives 1, 0, 3 and 3 respectively. A count above 3 for either page total means that a continuation
was followed. This records what the provider returned for the fixtures present. It does not force pagination.
The column contains no keys, IDs or tokens. The coordinator can read it separately without changing the JSON answer.

## What `delete` proves

It records the ledger entry, closes the list of external copies with the copy of the vendor in it, and sweeps the media
twice. The second sweep has to wait until every upload that was allowed before the deletion must have ended. The limits
for that are `DRILL_LIMITS`, 3 seconds in all. Every drill report must include **limits shortened for the drill, no
upload link was issued.**

- `objects_and_versions_absent`: a new client lists all media prefixes of the order and finds no object and no
  unfinished upload. R2 keeps no versions. See [the fence](fence.md) for versioned stores. Before the first sweep
  the listing must include the exact artwork object and its bytes must match the prepared digest. A retry can find
  it gone once a sweep ticket exists. A ticket shows that a sweep began. It does not say who removed
  the artwork or whether the sweep completed. Both sweeps still need accepted clean results.
  If a listed object disappears before the download, the script reports `The listed artwork is missing`.
  Different bytes at the artwork key block `delete` until `cleanup` removes them. Cleanup alone
  cannot supply the initial proof that the artwork existed.
- `receipt_provisional_while_vendor_outstanding`: the step to FINAL was tried after everything else that it needs was
  there. The closed copy list must contain exactly the requested outstanding print ticket. Receipt history must be
  nonempty and PROVISIONAL throughout. Every retry must supply the original ledger entry and vendor order.

Neither is ever `false`. Without its proof, the operation is an error.

`ticketId` names our own record of what the vendor still has to delete. It is made from the order and the vendor's order
id, so a repeat gives the same one. `expectedCompletionDays` is always 30. It is not an answer of the vendor.

## What it leaves, and what it does not show

- `cleanup` needs no database and works after any run that broke off. The database retains the order,
  receipt revisions and sweep history. Pass the original settings to `cleanup`. It checks all returned keys
  against their exact order prefixes before removal and lists again afterward. It cannot consult the database binding.
  Use a new `orderId` for each run.
- It does not show that the production limits are long enough, that a late upload is found, or that the vendor deletes
  anything. No operation makes the receipt FINAL.
- A request to the bucket ends after 10 seconds, and `delete` waits at most 20 for the horizon. The script exits after 59 seconds.
  The caller enforces 60 seconds including startup and caps stdout at 64 KiB.
