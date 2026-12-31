# Deletion drill

A script that takes one order of its own from its artwork in the media bucket to a deletion receipt that has to stay
PROVISIONAL, because the print vendor still has a copy. It uses the real fence and the real bucket client. The caller
starts it once for each operation.

```sh
npm ci --ignore-scripts
npm run build
node dist/drills/deletion.js < request.json
```

**There is no durable store yet, so `prepare`, `begin` and `delete` stop with that message.** The store is chosen in one
place, `openStore` in `src/drills/deletion.ts`. The drill refuses the store in memory, and any store that sent no
statement to a database: neither can show that a deletion survives the end of a process.

## Settings

| Name | |
|---|---|
| `RAPT_ENVIRONMENT` | `staging`. Nothing else is accepted |
| `RAPT_STORE_PREFIX` | The folder of the run: starts with `drills/`, has at least one more folder, ends with `/` |
| `CLOUDFLARE_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET_MEDIA` | The media bucket |
| `PGHOST`, `PGPORT`, `PGDATABASE`, `PGUSER` | For the durable store. The drill itself does not read them |

It needs no credentials of the print vendor and sends the vendor nothing.

## Requests, on stdin

Every request has `op`, `orderId` (1 to 64 letters, digits, `-` and `_`) and `generation`, which is always 1: the
generation of the order before its deletion. No other fields. All four can be repeated with the same request.

| `op` | What it does | `result` |
|---|---|---|
| `prepare` | Creates the order and puts a generated picture into the bucket, a JPEG of 1500 × 2100 pixels. Lists it and loads it through the link | `artworkUrl`, `artworkSha256`, `artworkExpiresAt` |
| `begin` | Starts the deletion, with the first receipt | `generation`: 2 |
| `delete` | See below | `ticketId`, `expectedCompletionDays`, and two proofs |
| `cleanup` | Removes the media of this order below the folder of the run | `{}` |

`delete` has three more fields:

```json
{
  "op": "delete", "orderId": "drill-8", "generation": 1,
  "vendor": "prodigi", "vendorOrderId": "ord_1234567",
  "ledger": { "seq": 41, "headHash": "<64 hex digits>" }
}
```

`ledger` is the entry of `DELETE_ORDER` that the caller has written to the ledger **for generation 2**, after `begin`:
its own sequence number and hash. The drill records the caller's word for it and does not read the ledger.

The link comes from `signMediaLink` ([signed-urls.md](../edge/signed-urls.md)). It works for 48 hours from `prepare`,
for anyone who has it. The coordinator takes it only if its `PRINT_ASSET_ALLOWED_HOSTS` has an entry for the folder of
the run: `<account>.r2.cloudflarestorage.com/<bucket>/<RAPT_STORE_PREFIX>orders/`.

## Answer, on stdout

One line of JSON:

```json
{ "requests": { "logA": 13, "postgres": 21 }, "result": {} }
```

`logA` counts every request to the media bucket and `postgres` every statement to the database, `BEGIN` and `COMMIT`
included. Retries and requests that failed count too. Both are always there. `begin` sends nothing to the bucket, and
`cleanup` nothing to the database.

After an error the exit code is 1, stdout is empty, and stderr has one line without any value from the request or the
environment. The counts are lost.

## What `delete` proves

It records the ledger entry, closes the list of external copies with the copy of the vendor in it, and sweeps the media
twice. The second sweep has to wait until every upload that was allowed before the deletion must have ended. The limits
for that are `DRILL_LIMITS`, 3 seconds in all. In every report of a drill, say: **limits shortened for the drill, no
upload link was issued.**

- `objects_and_versions_absent`: a new client lists all media prefixes of the order and finds no object and no
  unfinished upload. R2 keeps no versions; docs/deletion/fence.md says what is listed where a bucket does. Before the
  first sweep, the same listing had to find the artwork, or a wrong folder would look just as empty.
- `receipt_provisional_while_vendor_outstanding`: the step to FINAL was tried after everything else that it needs was
  there. The receipt stayed PROVISIONAL, the copy of the vendor is the only one that it names as outstanding, and no
  revision was FINAL.

Neither is ever `false`. Without its proof, the operation is an error.

`ticketId` names our own record of what the vendor still has to delete. It is made from the order and the vendor's order
id, so a repeat gives the same one. `expectedCompletionDays` is always 30. It is not an answer of the vendor.

## What it leaves, and what it does not show

- `cleanup` needs no database and works after any run that broke off. The rows of the order stay in the database:
  receipts and sweeps are only ever added. Use a new `orderId` for each run.
- It does not show that the production limits are long enough, that a late upload is found, or that the vendor deletes
  anything. No operation makes the receipt FINAL.
- A request to the bucket ends after 10 seconds, and `delete` waits at most 20 for the horizon. The script has no time
  limit of its own, so the caller needs one.
