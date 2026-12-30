# Edge manifest v2

The public player reads this manifest from the CDN to decide whether a card may play. It never needs a secret and
never needs the Plane C database. Code: `src/edge/`. Verifier to copy into the player: `src/edge/verifier.ts`.

Two rules decide every trade-off here:

1. Withdrawal always wins.
2. If something cannot be proven, the answer is "temporarily unavailable". It is never "active" and never "withdrawn".

## Objects

| Key | What | Changes |
|---|---|---|
| `v2/head.json` | Signed pointer: generation, ledger position, times, SHA-256 of every shard | Every publish and every heartbeat |
| `v2/shards/<sha256>.json` | Editions, withdrawn editions, keyed hashes of withdrawn copies and deleted orders | Never. New content gets a new key |
| `v2/jwks.json` | Public keys, for operators and for the player build | On key rotation |

A scan is **two GETs**: the head, then the one shard of that edition. More happen in two rare cases:

- The CDN returned a head that is expired or older than one this device has already seen. One more GET adds `?fresh=…`,
  which is a different cache key and so reaches the bucket.
- Another scan on the same device accepted a newer head while this one was waiting. The check then runs once more, so a
  slow scan cannot answer from before a withdrawal.

### Head

A flattened JWS (RFC 7515, 7.2.2) with the members `payload`, `protected` and `signature`. The signature covers the
exact bytes, so there is no canonical JSON to get wrong. The protected header is
`{"alg":"Ed25519","kid":"…","typ":"rapt-edge-head+jws"}`.

| Payload field | Meaning |
|---|---|
| `v` | `2` |
| `generation` | Goes up by one on every write. A client refuses a lower one than it has seen |
| `ledger_epoch`, `ledger_seq` | The ledger position this content reflects |
| `issued_at`, `expires_at` | Valid for 600 s. The verifier refuses more than 900 s, even if signed |
| `max_stale_s` | 60. How long a client may reuse a head it verified before it fetches again. Never extends `expires_at` |
| `shard_bits`, `shards` | The shard of an edition is the first `shard_bits` bits of SHA-256(`edition_id`) |

### Shard

`editions` maps an edition id to its design, bundle hash, bundle URL, minimum shell version, `generic_public`,
`publication_rev` and `release_epoch`. `withdrawn_editions` lists tombstones. `withdrawn_refs` maps an edition id to
keyed hashes. Shards have no signature of their own, because the signed head pins their exact bytes.

### What is never in it

No card code, QR secret, copy id, order id or personal data. A withdrawn copy or a deleted order appears only as a
**ref**: 96 bits of HMAC-SHA256 under a key derived (HKDF) from `EDGE_MANIFEST_SIGNING_KEY`. A plain hash would not do,
because order numbers can be guessed and hashed. The publisher also drops any edition whose bundle URL has a query,
a fragment or credentials.

The number of withdrawn copies of an edition is visible to anyone who reads the shard.

## Signature scheme

Ed25519. The old HMAC scheme (`src/edge/manifest.ts`) still works, but a player that can verify an HMAC can also forge
one, so v1 must never be verified in a browser.

**Keys are pinned in the player build**, as a map from `kid` to public key. The player must not load `jwks.json` at run
time: whoever could replace the head in the bucket could replace the key set too.

To rotate a key:

1. Create the new key and a new `kid`. Ship a player that pins both public keys.
2. When that player has reached people, switch `EDGE_MANIFEST_ED25519_PRIVATE_KEY` and `EDGE_MANIFEST_KID`. Pass the old
   public key as `previousKeys`.
3. Remove `previousKeys` only after a publish with the new key returned `published`. Before that the head may still carry
   the old signature, and the publisher would stop with `pointer_untrusted`.
4. Ship a player without the old key.

If a key leaks, do step 4 as soon as possible: until then the thief's heads are accepted. Rollback memory written under
a key that is no longer pinned is ignored, so a thief cannot lock devices out with a huge generation.

Create a key without writing it to disk, and store the output directly as the secret:

```sh
openssl genpkey -algorithm ed25519 -outform DER | base64
```

## Cache rules

| Object | `Cache-Control` | Why |
|---|---|---|
| Head | `public, max-age=0, s-maxage=30, must-revalidate` | The edge may answer for 30 s. Browsers always ask. No `stale-while-revalidate` and no `stale-if-error`: both would serve an old head after a withdrawal |
| Shard | `public, max-age=31536000, immutable` | The key is the hash of the content, so a copy can never be out of date |
| JWKS | `public, max-age=300, must-revalidate` | Not used at run time |

Correctness does not depend on these headers. A cache that ignores them can only serve a head that is still signed and
still expires. The headers decide how fast a withdrawal normally arrives.

Cloudflare settings needed on the hostname in `EDGE_PUBLIC_BASE_URL`:

- A custom domain on the edge bucket. `r2.dev` is rate-limited and not meant for production.
- A Cache Rule for `/v2/*`: **eligible for cache**, edge TTL "use the origin's cache-control". Cloudflare does not cache
  JSON by default. Do not set a fixed edge TTL: it would override `s-maxage`.
- Browser Cache TTL: "Respect Existing Headers". Otherwise Cloudflare may raise `max-age=0`.
- Keep the query string in the cache key, or `?fresh=` stops working. Always Online off.
- CORS on the bucket: `GET` from the player's origins.
- No lifecycle rule on `v2/`. A shard can stay current for months.

## How long a withdrawal takes

| Step | Normal worst case |
|---|---|
| Ledger commit to publish | Seconds if the API calls `publish()`, otherwise the 60 s heartbeat |
| Edge cache | 30 s (allow 60 s with tiered cache, because each tier may hold its own copy) |
| A device that verified just before | 60 s (`max_stale_s`) |
| **Total** | **about 150 s, or 180 s with tiered cache** |

**Hard limit: 600 s** after the last head that still allowed the card was read from the ledger. It holds when the
publisher is dead, the bucket is unreachable or a CDN keeps an old copy forever, because `expires_at` is signed.

Two honest exceptions:

- A device whose clock is slow sees `expires_at` late by the same amount. It refuses a head that is issued more than
  120 s after its own time. So a clock that is 10 minutes slow refuses a fresh head, but accepts one that is 8 minutes
  old or more, if a cache serves it and the device has no newer memory.
- An animation that is already playing is not interrupted. The player decides again on the next play.

The other direction only costs playback: a phone whose clock is more than about 9 minutes **fast** sees every head as
expired, so every card shows "temporarily unavailable".

The price of the hard limit: **if the publisher stops for 10 minutes, every card shows "temporarily unavailable".**
Alert when no publish has succeeded for 3 minutes.

## Publishing

`EdgeManifestPublisher.publish()`, on each attempt:

1. GET the head through the S3 API, never the CDN, and check its signature.
2. Read one ledger snapshot, after the head. Refuse if its epoch or sequence is lower than the head's.
3. Build the shards. PUT the new ones with `If-None-Match: *`. A 412 means those exact bytes exist already.
4. Sign the head with generation + 1 and PUT it with `If-Match: <etag from step 1>`.
5. On 412, 429, 5xx or a lost reply: wait with jitter, then start again at step 1.

Step 4 is why two publishers cannot move the head backwards. The loser gets 412, and it reads the ledger again before
it retries, so it cannot repeat its old view. If the reply to its own successful PUT was lost, it recognises its head by
digest.

After the head is out, it offers up to 8 of the unchanged shards again with `If-None-Match: *`, in turn. That puts back a
shard someone deleted, within one heartbeat for up to 8 shards and within 32 minutes for 256. A storage error here never
fails the publish.

At an **unchanged** ledger position, content may only become more restrictive. That lets a withdrawal go out while it is
still `pending_durable`, and it stops a stray database edit from granting playback. `generic_public` may go from true to false, never back. Held-back
grants are counted.

| Refusal (`EdgePublishRefusedError.code`) | Meaning | What to do |
|---|---|---|
| `ledger_behind_pointer` | The database is older than what is public | Read from the primary. After a restore, raise the ledger epoch and keep the sequence at or above the head's |
| `pointer_missing` | No head object | First launch or lost object: `bootstrap({ generation })` |
| `pointer_exists` | `bootstrap` was called although a head exists | Call `publish()` |
| `pointer_untrusted` | The head's signature does not verify | Someone or something else wrote it. Investigate before deleting it |
| `signer_untrusted` | Our own key is missing from `trustedKeys` | Fix the configuration |

After a lost head, bootstrap with a generation **above any that was ever published**. Devices refuse lower ones.

`warnings` in the result are counts. Alert on all of them:

| Warning | Meaning |
|---|---|
| `active_edition_rejected`, `withdrawn_edition_id_rejected`, `withdrawn_ref_rejected` | A row is malformed and was left out. For the last two, **a withdrawal is not published**: fix the row at once |
| `grant_held_back` | A grant changed without a new ledger sequence |
| `tombstone_kept` | A withdrawal disappeared from the ledger without a new sequence. It stays published. When the sequence did move, the ledger is believed and there is no warning |
| `published_shard_unreadable` | A current shard is gone or altered |
| `published_shard_restored` | A current shard was gone and is back. Find out who deleted it |
| `shard_over_target` | A shard is above 24 KB: slower, still correct |
| `shard_refused_by_players` | A shard is too large or malformed. Its cards show "temporarily unavailable" |

## One manifest or shards

Decision: shards, starting with one. Measured by `tests/edge/content.test.ts`, before compression:

| Content | Shards | Head | Largest shard |
|---|---|---|---|
| 5 editions | 1 | 556 B | 1.7 KB |
| 5,000 editions and 5,000 withdrawn copies | 128 | 11.9 KB | 20.0 KB |
| 5 editions, one with 2,500 withdrawn copies | 4 | 0.8 KB | 47.9 KB |

A single file for the second row would be over 1.5 MB on every scan. Shards split when one passes 24 KB, up to 256, and
never merge back, so the layout cannot flap. One edition cannot be split, so an edition with thousands of withdrawn
copies makes a larger shard and raises `shard_over_target`. It stays correct. Above about 20,000 withdrawn copies of one
edition, change the format.

A heartbeat writes the head and offers up to 8 shards again: at most 9 PUTs a minute, or about 390,000 a month.

## Threat cases

| Threat | Answer |
|---|---|
| Attacker forges a manifest | Ed25519 with pinned keys. `alg: none`, other algorithms, another `typ` and unknown `crit` are refused |
| Attacker replays an old signed head | `expires_at`, and generation memory on the device |
| CDN serves a stale head after a withdrawal | Same, plus one retry that bypasses the cache |
| Attacker or fault swaps a shard | The head pins its hash |
| Two publishers race | Compare-and-swap on the head, fresh ledger read on every attempt |
| Publisher reads a lagging replica or a restored backup | Refused: `ledger_behind_pointer` |
| Bad row in the database | Only that row is dropped, so it cannot block somebody else's withdrawal |
| Someone enumerates orders from the manifest | Refs are keyed, not plain hashes |
| Device without Ed25519 in WebCrypto | `crypto_unavailable`, shown as "temporarily unavailable", unless a fallback is passed |

Someone who controls the device or the player's origin can always skip the check. This manifest protects against stale
and forged data, not against a modified player.

## Player team: what to do

1. Copy `src/edge/verifier.ts` unchanged. It has no imports. Run `tests/edge/vectors/edge-manifest-v2.json` against it.
2. Pin the public keys in the build.
3. Create the rollback store **once** per page, then check each scan:

```ts
const rollback = storageRollbackStore(localStorage);

const { verdict, card } = await checkCard({
  baseUrl: EDGE_PUBLIC_BASE_URL,
  editionId,
  keys: PINNED_KEYS,
  rollback,
  copyRefs, // only if a live copy check returned them for this card
});
```

| `verdict.status` | Do |
|---|---|
| `active` | Check the bundle against `bundle_sha256`, then play |
| `withdrawn` | Say the card was withdrawn |
| `copy_check_required` | Ask the Plane C copy check. If it cannot answer, "temporarily unavailable" |
| `unavailable` | "Temporarily unavailable", with a retry. Do not show `reason` to people |

4. To play again without a fetch, call `decideCard(card, { nowMs: Date.now(), copyRefs })`. On `stale` or `expired`,
   call `checkCard` again.
5. Ed25519 in WebCrypto needs Safari 17, Chrome 137 or Firefox 129. Decide what older devices get: "temporarily
   unavailable", or a small audited Ed25519 library passed as `ed25519Verify`.

Accessing `localStorage` can throw when storage is blocked. Leave `rollback` out in that case.

## API team: what to do

1. Implement `LedgerReadPort.readSnapshot()` in **one** REPEATABLE READ transaction on the **primary**. List as active
   only rows whose grant is durable. List as withdrawn also `pending_durable` ones.
2. Raise the ledger sequence with every change that grants something. A grant without a new sequence is held back.
3. Call `publish()` after each commit that changes entitlement, and from a job every 60 s.
4. The live copy check returns `[refs.copyRef(copyId), refs.orderRef(orderId)]` next to its answer, from
   `createEdgeRefDeriver(EDGE_MANIFEST_SIGNING_KEY)`. A player cannot compute refs. Return them only after the check
   passed, and never put them in a URL.
5. A changed `EDGE_MANIFEST_SIGNING_KEY` changes all refs. Players then get `copy_check_required` once and recover.
6. Before launch: run `bootstrap({ generation: 1 })` once and `publishEdgeJwks` once.

Variables for the publisher: `CLOUDFLARE_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET_EDGE`,
`EDGE_MANIFEST_ED25519_PRIVATE_KEY`, `EDGE_MANIFEST_KID`, `EDGE_MANIFEST_SIGNING_KEY` (32 characters or more).
`EDGE_PUBLIC_BASE_URL` is for the player and for smoke checks only.

## Not tested against the real service

- Cloudflare's caching of the head on the real hostname, including tiered cache.
- The verifier on real phones. It runs in Node 22 (CI) and Node 24.
- Latency at the edge. The 200 ms p95 target is not measured.
