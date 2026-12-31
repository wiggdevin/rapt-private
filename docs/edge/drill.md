# Edge drill

A script that publishes a small manifest to the edge bucket and then scans each of its cards over the public address, as a
phone would that has never scanned before. It uses the real publisher, bucket client and verifier.

```sh
npm ci --ignore-scripts
npm run build
node dist/drills/edge.js < request.json
```

It needs `CLOUDFLARE_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET_EDGE` and `EDGE_PUBLIC_BASE_URL`
in its environment. It makes its own signing key and reference key for each run and forgets them afterwards.

## Request, on stdin

```json
{
  "prefix": "drills/123-1/providers/drill-10/",
  "generation": 7,
  "ledger": { "epoch": 2, "seq": 41 },
  "cards": [
    {
      "copy_id": "copy-1", "edition_id": "alpha", "state": "allowed",
      "design_id": "design-alpha", "bundle_sha256": "<64 hex digits>", "bundle_url": "https://cdn.example.com/r/alpha/",
      "min_shell_version": "1.0.0", "publication_rev": 1, "release_epoch": 1
    },
    {
      "copy_id": "copy-2", "edition_id": "beta", "state": "withdrawn_edition",
      "design_id": "design-beta", "bundle_sha256": "<64 hex digits>", "bundle_url": "https://cdn.example.com/r/beta/",
      "min_shell_version": "1.0.0", "publication_rev": 1, "release_epoch": 1
    }
  ]
}
```

- `prefix` starts with `drills/`, has at least one more folder and ends with `/`. **It must be new for every run.** A run
  that finds a head there stops. The manifest that players read is at `v2/`, so a drill cannot reach it.
- `state` is `allowed`, `withdrawn_edition` or `withdrawn_copy`. It is what the ledger says, and it gets published. It is
  not compared with what the scan finds: that is for the caller to do.
- 1 to 100 cards, and each `copy_id` once. Cards of one edition must agree about the edition. No other fields.

## Answer, on stdout

One line of JSON. Here it has line breaks:

```json
{
  "requests": 8,
  "result": {
    "warnings": {},
    "cards": [
      {
        "copy_id": "copy-1", "edition_id": "alpha", "allowed": true, "reason": "active", "detail": null,
        "bundle_sha256": "<64 hex digits>", "generation": 7, "ledger": { "epoch": 2, "seq": 41 }, "requests": 2
      },
      {
        "copy_id": "copy-2", "edition_id": "beta", "allowed": false, "reason": "withdrawn_edition", "detail": null,
        "bundle_sha256": null, "generation": 7, "ledger": { "epoch": 2, "seq": 41 }, "requests": 2
      }
    ]
  }
}
```

- `requests` counts what was sent to the bucket and to the public address, with retries and requests that failed. A
  redirect is not followed. The one in a card counts that scan only.
- `reason` is `active`, `withdrawn_edition`, `withdrawn_copy` or `unavailable`. For `unavailable`, `detail` has the
  verifier's own reason, such as `network` or `expired`.
- `generation` and `ledger` come from the head that this scan verified. Both are null when the head or the shard did not
  verify.
- `warnings` has the publisher's counts, for example `active_edition_rejected` when a field of an edition is malformed.

**Exit code 0 means that the drill ran, not that it passed.** The caller checks at least that `warnings` is empty, that an
allowed card is allowed with the right hash, that a withdrawn one has its own reason and not `unavailable`, and that both
show the generation and the ledger position of the request.

After an error the exit code is 1, stdout is empty, and stderr has one line without any value from the request or the
environment. Objects may have been written by then, and the number of requests is lost.

## What it leaves, and what it does not show

- One head and one or more shards stay under the prefix, also after an error. The caller deletes them.
- The ledger rows are the caller's word. The script does not read a database.
- It checks the signed pointer to a card's content. It does not fetch the content at `bundle_url`.
- It runs the verifier in Node, not in a browser.
- It has no time limit of its own. A bucket that does not answer can take over a minute.
