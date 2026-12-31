# Edge manifest v2

The public player reads this manifest from the CDN to decide whether a card may play. It never needs a secret and
never needs the Plane C database. Code: `src/edge/`. Verifier to copy into the player: `src/edge/verifier.ts`.

Three rules decide every trade-off here:

1. Withdrawal always wins.
2. If something cannot be proven, the answer is "temporarily unavailable". It is never "active" and never "withdrawn".
3. Generic cards play from the CDN alone. Only personalised media asks a live service.

## Objects

| Key | What | Changes |
|---|---|---|
| `v2/head.json` | Signed pointer: generation, ledger position, times, SHA-256 of every shard | Every publish and every heartbeat |
| `v2/shards/<sha256>.json` | Editions, what is withdrawn or turned off, keyed hashes of withdrawn copies and deleted orders | Never. New content gets a new key |
| `v2/jwks.json` | Public keys, for operators and for the player build | On key rotation |

A scan is **two GETs**: the head, then the one shard of that edition. More happen in three rare cases:

- The CDN returned a head that has expired, or one older than this device has already seen. One more GET adds
  `?fresh=…`, which is a different cache key. That asks for a fresh copy. It does not prove that the bucket answered: a
  second retry within ten seconds can have the same key.
- The bytes of a shard do not match the head. One more GET, in the same way.
- Another scan on the same device accepted a newer head while this one was waiting. The check then runs once more, so a
  slow scan cannot answer from before a withdrawal.

### Head

A flattened JWS (RFC 7515, 7.2.2) with **exactly three members**: `payload`, `protected` and `signature`. Any other
member, such as JWS's unsigned `header` or its `signatures` list, makes the head `malformed`. The signature covers the
exact bytes, so there is no canonical JSON to get wrong. The protected header is
`{"alg":"ES256","kid":"…","typ":"rapt-edge-head+jws"}`.

| Payload field | Meaning |
|---|---|
| `v` | `2` |
| `generation` | Goes up by one on every write |
| `ledger_epoch`, `ledger_seq` | The ledger position this content reflects. A client refuses a head in which this or the generation is lower than it has seen |
| `issued_at`, `expires_at` | Valid for 600 s. The verifier refuses a longer life, even if signed |
| `max_stale_s` | 60. How long a client may reuse a head it verified before it fetches again. The verifier never allows more than 60, and it never extends `expires_at` |
| `shard_bits`, `shards` | The shard of an edition is the first `shard_bits` bits of SHA-256(`edition_id`) |

### Shard

| Member | Meaning |
|---|---|
| `editions` | Edition id to design, bundle hash, bundle URL, minimum shell version, `generic_public`, `publication_rev` and `release_epoch` |
| `withdrawn_editions` | Withdrawn for good reason: the player says so |
| `unavailable_editions` | A restriction for this edition exists but could not be read. "Temporarily unavailable" until someone repairs it |
| `withdrawn_refs` | Ref key id, then edition id, to keyed hashes of withdrawn copies and deleted orders |
| `unresolved_refs` | For the publisher only, and left out when empty. Same layout. Restrictions that a change of ref key left without a name under the new key. Their editions are in `unavailable_editions` too |
| `unreadable_rows` | For the publisher only, and left out when empty. Editions with a copy or order row that could not be read. They are in `unavailable_editions` too |

Shards have no signature of their own, because the signed head pins their exact bytes.

### What is never in it

No card code, QR secret, copy id, order id or personal data. A withdrawn copy or a deleted order appears only as a
**ref**: 96 bits of HMAC-SHA256 under a key derived (HKDF) from `EDGE_MANIFEST_SIGNING_KEY`. A plain hash would not do,
because order numbers can be guessed and hashed. The publisher also drops any edition whose bundle URL has a query,
a fragment or credentials.

A deleted order adds the hash of the order, and two hashes for each of its copies: the copy itself, and a mark that says
"never lift this one". The number of these hashes per edition is visible to anyone who reads the shard.

## Signature scheme

ES256: ECDSA on P-256 with SHA-256 (RFC 7518, 3.4). The signature is the raw 64 bytes `r || s`, not DER. There is one
algorithm and no fallback library. Every other `alg`, `none`, another `typ` and any `crit` are refused.

### Why ES256 and not Ed25519

A browser without the algorithm cannot verify anything, so every card on it would be "temporarily unavailable".

| First version | Ed25519 | WebCrypto itself | ES256 |
|---|---|---|---|
| Safari and iOS | 17.0 | 11 without a prefix | 11 ([WebKit](https://webkit.org/blog/7790/update-on-web-cryptography/)) |
| Chrome | 137 | 37 | 37 at the earliest. We found no source for ECDSA on its own |
| Edge | 137 | 12 | 79. Edge 12 to 18 had no ECDSA |
| Firefox | 129 | 34 | 36 ([release notes](https://developer.mozilla.org/en-US/docs/Mozilla/Firefox/Releases/36)) |
| Global share | 90.26 % ([caniuse](https://caniuse.com/mdn-api_subtlecrypto_verify_ed25519)) | 97.53 % ([caniuse](https://caniuse.com/cryptography)) | No separate figure found. At most the share of WebCrypto |

Where no other source is named, the versions are from the
[MDN compatibility data](https://raw.githubusercontent.com/mdn/browser-compat-data/main/api/SubtleCrypto.json), read in
December 2026. The table is about the signature only. The verifier and the player also need newer things, such as
`fetch` and `AbortController`, so the oldest browser that can play a card is newer than these.

What ES256 costs, and what we do about it:

- **Signatures are malleable.** For every valid `(r, s)`, `(r, n - s)` is valid too, and anyone can compute it. So the
  signature is never an id, a cache key or a dedup key. A head is named by generation, ledger position and the SHA-256
  of its payload. A test makes the twin and checks that nothing changes.
- **Signing needs a fresh random number each time.** A repeated one reveals the private key. Node (OpenSSL) makes it;
  this code never does. Do not sign heads with other software.
- **The key set has two numbers**, `x` and `y`. Pin both.

The old HMAC scheme (`src/edge/manifest.ts`) still works, but a player that can verify an HMAC can also forge one, so v1
must never be verified in a browser.

### Keys

**Keys are pinned in the player build**, as a map from `kid` to public key. The player must not load `jwks.json` at run
time: whoever could replace the head in the bucket could replace the key set too.

To rotate a key:

1. Create the new key and a new `kid`. Ship a player that pins both public keys.
2. When that player has reached people, switch `EDGE_MANIFEST_ES256_PRIVATE_KEY` and `EDGE_MANIFEST_KID`. Pass the old
   public key as `previousKeys`.
3. Remove `previousKeys` only after a publish with the new key returned `published`. Before that the head may still carry
   the old signature, and the publisher would stop with `pointer_untrusted`.
4. Ship a player without the old key.

If a key leaks, do step 4 as soon as possible: until then the thief's heads are accepted. The rollback memory has one mark
for each key, and only those of pinned keys count. So a thief can lock devices out with a huge generation or ledger
position, but only until that build arrives.

Create a key without writing it to disk, and store the output directly as the secret. It must be PKCS#8 on one line, or
PEM:

```sh
openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-256 -outform DER | openssl pkcs8 -topk8 -nocrypt -inform DER -outform DER | base64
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
- CORS on the bucket: `GET` from the player's origins, and **`Date` in `ExposeHeaders`**. A browser hides `Date` from
  other origins unless it is exposed ([MDN](https://developer.mozilla.org/en-US/docs/Glossary/CORS-safelisted_response_header)).
  Purge the hostname's cache after a CORS change ([Cloudflare](https://developers.cloudflare.com/r2/buckets/cors/)).
- No lifecycle rule on `v2/`. A shard can stay current for months.

## How long a withdrawal takes

### When everything works

| Step | Worst case |
|---|---|
| Wait for the next heartbeat | 60 s. A few seconds if `publishNow()` succeeds |
| Publication: from the start of the run until the new head is stored | **15 s, the budget.** Not a limit that the code enforces |
| Edge cache | 30 s. With tiered cache 60 s, because each tier may hold its own copy |
| A device that verified just before | 60 s |
| **Total: 60 + publication + cache + 60** | **165 s, or 195 s with tiered cache** |

The total holds only under these conditions:

- **Publication stays within its budget**, `EDGE_PUBLICATION_BUDGET_MS`. Every run measures it (`publicationMs` in the
  result). A slower run still publishes, and it alerts with `publish_over_budget`. For that withdrawal, put the measured
  time in the formula. A bucket that does not answer costs 10 s for each try, so a run can take over a minute.
- **A heartbeat starts every 60 s, counted from start to start**, and it succeeds. A scheduler that waits 60 s after the
  end of the last run, or that starts late, adds that time.
- The edge respects `s-maxage`.

A request that is on its way adds its own seconds. Outside these conditions only the hard limit below is a promise.

A device that scans any card and gets the new head drops everything it knew from older heads at once. That is also true
when its clock is so wrong that it refuses the new head itself.

The 60 s are measured on the device's clock and on a timer that clock corrections do not move. The larger one counts.
Both start in the moment the head's response arrives, before its body is read and before anything is stored.

### The hard limit

**600 s, plus clock errors.** It holds when the publisher is dead, the bucket is unreachable, or a cache keeps an old
copy forever, because `expires_at` is signed. It counts from the ledger read behind the last head that still allowed the
card. That read came before the commit, so the limit also holds from the commit.

| Clock error | Adds |
|---|---|
| The device is slow, and it can read the response's `Date` | Nothing worth counting: `Date` has whole seconds |
| The device is slow by E, and `Date` is hidden, or a cache kept the old `Date` | E. A phone 120 s slow can play until **720 s** |
| The publisher **and** the database are fast by E | E |

There is no upper bound for E in the second row. A phone that is very slow refuses a fresh head, because `issued_at` is
more than 120 s ahead of it, and remembers it. But it accepts an old one if a cache still serves it and the phone has
not received a newer head.

So between the ledger commit and these limits, **a withdrawn card can still play on a device that has not seen the new
head**. That time is bounded. It is not zero. Making it zero needs a live check on every scan, which only personalised
media has.

Two more facts:

- An animation that is already playing is not interrupted. The player decides again on the next play.
- A phone whose clock is **fast** by more than about 9 minutes sees every head as expired: "temporarily unavailable".

The price of the hard limit: **if the publisher stops for 10 minutes, every card shows "temporarily unavailable".** That
is what the monitor is for.

## Identity

The player must say what the person is holding. There is no default. Pass a plain object: the check copies its own
members, so a member that is a getter of a class is lost, and the answer is `unavailable`.

| `identity` | Active when |
|---|---|
| `{ kind: "public_preview" }` | The edition is generic and not withdrawn. For previews that are not tied to a card |
| `{ kind: "physical_copy", copyRef }` | Also: this copy is not withdrawn, and its order is not deleted |
| `{ kind: "personalized", entitlement }` | The live check says entitled, **and** neither its copy nor its order is withdrawn in the manifest |

**A known withdrawal comes first.** An edition that is withdrawn answers `withdrawn` whatever the identity is, also when
it is missing. A withdrawn ref in the answer of the live check needs more: the answer must first have the status
`entitled`, name this edition and come from a ledger position at least as new as the manifest's. Then one withdrawn ref
is enough for `withdrawn`, also when the other ref is missing. In every other case, anything missing, incomplete or
malformed is `unavailable`. It is never `active`. If a copy cannot be identified, do not fall back
to `public_preview`: a withdrawn copy would play.

`copyRef` is `<ref key id>.<hash>`, an opaque value that the caller supplies. Nothing in the player derives it.

**Whatever derives a printed card's reference must stay valid for as long as the card exists.** So the derivation is
either unkeyed over a high-entropy card value, or it uses a key that is retained for the card's lifetime. Which one is
not decided here; it comes with the API that hands the reference out. The refs in this manifest are keyed with
`EDGE_MANIFEST_SIGNING_KEY`. If printed cards use them, that key must stay in `previousRefs` as long as those cards exist.

The live check for personalised media is `EdgeEntitlementPort.check({ editionId, signal })`. It must read the ledger's
primary and return the copy ref, the order ref and the ledger position it read. An answer from an older position than
the manifest's is refused. No answer within 4 s is `unavailable`. The manifest is checked first and again afterwards, so
a withdrawal in either place wins.

## Publishing

`publish()` is the 60 s heartbeat. `publishNow({ epoch, seq })` publishes a commit at once: when it resolves, the public
head contains that position. **When it rejects, the commit may not be public**: a write can succeed although its reply
was lost. Try again, and leave the heartbeat running as the backstop. For a restriction that is blocking but not yet durable, pass the current position.

On each attempt:

1. GET the head through the S3 API, never the CDN, and check its signature.
2. Read one ledger snapshot, after the head. **Only a fresh read is signed**: from the primary, at most 10 s away from
   this server's clock, and not behind the head in epoch or sequence.
3. Build the shards. Read every published shard that would change, and carry its restrictions over.
4. PUT the new shards with `If-None-Match: *`. On a 412, read the object back and replace it if the bytes are wrong. Ask
   for the size of every shard that is used again, with a HEAD, and upload it if it is gone or has another size. **If any
   of this cannot be completed, the head does not move.**
5. Sign the head with generation + 1 and PUT it with `If-Match: <etag from step 1>`.
6. On 412, 429, 5xx or a lost reply: wait with jitter, then start again at step 1.

Step 5 is why two publishers cannot move the head backwards. The loser gets 412, and it reads the ledger again before
it retries, so it cannot repeat its old view. If the reply to its own successful PUT was lost, it recognises its head by
the digest of the payload.

To try this against a real bucket, under a prefix of its own: [drill.md](drill.md).

After the head is out, **every shard it names is read back and its digest checked**: the ones just written, the old ones,
and also when nothing had to be published. This finds altered bytes of the right size. A lost, cut or altered shard is
replaced and reported. A storage error here never fails the publish, but it is reported too, and the other shards are
still checked. After eight errors it stops and counts the rest as unverified. The cost is one GET per shard and
heartbeat: one a minute now, at most 256.

### Restrictions stay

What is restricted in one generation stays restricted in the next. A row that disappeared, or that turned unreadable,
lifts nothing. Only a reinstatement in the snapshot does, and only when all of this is true:

- it is `witnessed`, and names an operation;
- its `commitSeq` is above the published sequence and not above the snapshot's. `commitSeq` is the sequence at which the
  reinstatement became final, **not** one that was reserved before the witness confirmed. Otherwise another commit can be
  published in between, and the reinstatement comes too late for good;
- it names exactly that edition, or exactly that copy. For rows that could not be read, see below;
- the same snapshot does not restrict it again.

**A deleted order is never lifted**, and neither are its copies. Reinstating an edition lifts only what was said about the
edition itself. Its withdrawn copies, its deleted orders, its unresolved restrictions and its unreadable rows stay.

Two cases that surprise people: a pending restriction that was aborted, and a bad row that was repaired, both need a
witnessed reinstatement as well. The publisher cannot tell them from a row that got lost.

At an **unchanged** ledger position, content may only become more restrictive. That lets a withdrawal go out while it is
still `pending_durable`, and it stops a stray database edit from granting playback. `generic_public` may go from true to
false, never back.

### Rows that cannot be read

| Row | Result |
|---|---|
| A bad grant, or two grants for one edition | That edition is left out |
| A bad restriction that names its edition | The edition goes to `unavailable_editions`. Everything else is published |
| A bad restriction that does not name its edition | **Nothing is published**, because it could be about any card. All cards stop when the head expires |

A blank id is always a bad row. When rows contradict each other, the most restrictive one wins.

A bad **copy or order** row leaves a second trace, `unreadable_rows`, because nobody knows which card it was about.
Reinstating the edition does not lift it, also not when the row is gone. To turn the edition on again:

1. Repair the row, so that it names the copy or the order.
2. Issue a witnessed `{ kind: "rows_repaired", editionId, … }`. It says that **every** such row of the edition is repaired.
   The publisher cannot check that against a row that is gone, so a person must.
3. Issue a witnessed reinstatement of the edition, in the same snapshot or later. Earlier ones are rejected.

### Refusals

`EdgePublishRefusedError.code`. Nothing was published, and the old head runs out.

| Code | Meaning | What to do |
|---|---|---|
| `ledger_unavailable` | The read failed or had no usable position | Repair the database. Its own error is not passed on, because it can quote a row |
| `ledger_not_fresh` | A replica, a cached answer, or clocks more than 10 s apart | Read from the primary. Check the clocks |
| `ledger_behind_pointer` | The database is older than what is public | After a restore, raise the epoch and keep the sequence **at or above** the head's. The sequence must never go back, not even in a new epoch |
| `ledger_behind_commit` | `publishNow` read a ledger without that commit | Read from the primary, then try again |
| `restriction_unreadable` | See above | Repair the row at once |
| `published_shard_unreadable` | A shard that must change is gone or damaged, so nobody knows what was restricted in it | See below |
| `ref_key_unknown` | There is no ref key at all, or the published refs were made with one we do not have | Set the key. Pass the old one in `previousRefs` |
| `shard_too_large` | A shard is too large (above 4 MiB, which players refuse) and cannot be split further. It stops **every** publication, also of withdrawals elsewhere | At once: see "One manifest or shards" |
| `pointer_missing` | No head object | First launch or lost object: `bootstrap({ generation })` |
| `pointer_exists` | `bootstrap` was called although a head exists | Call `publish()` |
| `pointer_untrusted` | The head's signature does not verify | Something else wrote it. Investigate before deleting it |
| `signer_untrusted` | Our own key is missing from `trustedKeys` | Fix the configuration |

After `published_shard_unreadable`: check that the ledger lists every restriction, because the carried ones are lost with
the shard. Then delete the head and call `bootstrap` with a higher generation. The same goes for a lost head. Devices
refuse a generation that is not above any they have seen.

### Alerts

`alert({ code, count })` is a required option. It gets every refusal, `publish_failed` and every warning below, as counts
without ids. It must reach a person. The same warnings are in the result.

| Warning | Meaning |
|---|---|
| `restriction_malformed` | A restriction could not be read. Its edition is **off** until the row is repaired and reinstated |
| `restriction_kept` | A published restriction is no longer in the ledger, and nothing reinstated it. It stays |
| `restriction_unmatched` | A restriction has no name under the current ref key, so its edition is off. Counted in **every** run until it is resolved: see "Changing the ref key" |
| `reinstatement_rejected` | A reinstatement has no witness, a bad id or a future sequence. Or it is not newer than what is published, while its card is still off: issue a new one. Or its edition has an unresolved restriction or an unreadable row: resolve that first |
| `active_edition_rejected` | A grant is malformed or doubled |
| `grant_held_back` | A grant changed without a new ledger sequence |
| `publish_over_budget` | It took more than 15 s to get the head out, so a withdrawal can take longer than the 165 s or 195 s above. If it repeats, look at the bucket and the database |
| `published_shard_restored` | A shard was gone or altered and is right again. Find out why |
| `published_shard_unverified` | Shards could not be read back |
| `shard_over_target` | A shard is above 24 KB: slower, still correct |
| `shard_refused_by_players` | A shard does not pass the player's own check. Its cards are "temporarily unavailable". Size is not a cause: that is the refusal `shard_too_large` |

### Changing the ref key

`EDGE_MANIFEST_SIGNING_KEY` makes the refs. To change it, set the new key and pass the old one in `previousRefs`. Shards
then carry hashes for both, and refs of either key work. Take the old key away only when no player holds a ref made with
it. After that, old refs give `identity_outdated`.

A hash cannot be translated from one key to another. The publisher can only make the new one from the ledger row. If the
row of a published restriction is gone when the new key arrives, the restriction is **unresolved**: a card with a ref of
the new key would not be recognised. So its edition is turned off, and it stays off in every later generation. The alert
is `restriction_unmatched`. To resolve it:

1. Put the withdrawn copy or the deleted order back into the ledger's answer. Or, for a copy that may play again, issue a
   witnessed reinstatement of that copy. A deleted order can only be resolved with its row and the rows of its copies.
2. Issue a witnessed reinstatement of the edition, in the same snapshot or later. Earlier ones are rejected.

This needs the key that made the old hash. If it is no longer in `previousRefs`, add it again first.

## Monitoring

Alerts from the publisher do not help when the publisher is dead. So something else must look at what is public:

```ts
const health = await checkEdgeHealth({ store, trustedKeys });
if (health.status === "alert") page(health.problems);
```

1. Run it every **60 s**, on a **different scheduler** than the publisher's, and with its own read-only credentials.
2. It alerts when the head has expired or is older than **180 s**, which is three missed heartbeats. With one check a minute the alert
   comes at most 240 s after the last head. That leaves 360 s before cards stop.
3. It also alerts when the head or any shard is missing, altered or signed by an unknown key, when the clock is wrong,
   and when the store does not answer. It checks every shard, also after one of them could not be read.
4. Send a ping to a dead man's switch after every check, whatever the result. That covers the monitor itself.
5. Record `head.ageSeconds`, `head.generation` and `head.ledgerSeq`. An age that grows is the first sign of trouble.

It reads the bucket, not the CDN. A check of the CDN copy from outside would be a useful second one.

## One manifest or shards

Decision: shards, starting with one. Measured by `tests/edge/content.test.ts`, before compression:

| Content | Shards | Head | Largest shard |
|---|---|---|---|
| 5 editions | 1 | 553 B | 1.8 KB |
| 5,000 editions and 5,000 withdrawn copies | 128 | 11.9 KB | 20.0 KB |
| 5 editions, one with 2,500 withdrawn copies | 4 | 0.8 KB | 48.0 KB |

A single file for the second row would be over 1.5 MB on every scan. Shards split when one passes 24 KB, up to 256, and
never merge back, so the layout cannot flap.

One edition cannot be split. A withdrawn copy adds 19 bytes, and a deleted order 19 plus 38 for each copy. So 2,500
withdrawn copies of one edition make a shard of 48 KB: `shard_over_target`, slower, still correct. Change the format
at about 20,000 withdrawn copies in one edition.

The hard limit is 4 MiB (`EDGE_MAX_SHARD_BYTES`, the same constant in builder and player), about 220,000 withdrawn
copies, or half of that while `previousRefs` holds one old key. They are usually of one edition, but two editions can
share a shard even at 256 shards, and then they count together. A shard that is too large and cannot be split further is
not built: the publication is refused with `shard_too_large` and the old head stays until it expires. Then **every**
card is "temporarily unavailable", so act within 10 minutes. Withdrawing the edition does not help on its own, because
its copies are still listed. Withdraw the edition **and** leave the copies that are not public yet out of the ledger's answer. The
edition's withdrawal covers them. Do not reinstate it before the format has changed and those copies are listed again.
This includes the copies of deleted orders: after a reinstatement, a copy whose hash was not published has no protection,
even when the hash of its order is listed. Restore the copy list of every deleted order first.

A heartbeat is one PUT and one GET of the head, and one HEAD and one GET of every shard. A publication also reads each
shard that changes and writes its successor.

## Threat cases

| Threat | Answer |
|---|---|
| Attacker forges a manifest | ES256 with pinned keys. `alg: none`, other algorithms, another `typ`, any `crit` and any extra envelope member are refused |
| Someone changes the signature into its valid twin | The head keeps its name, so nothing changes |
| Attacker replays an old signed head | `expires_at`, and the device remembers the highest generation and ledger position it has seen |
| CDN serves a stale head after a withdrawal | Same, plus one retry under a different cache key |
| Attacker or fault swaps a shard | The head pins its hash. The next heartbeat repairs it |
| Two publishers race | Compare-and-swap on the head, fresh ledger read on every attempt |
| Publisher reads a lagging replica, a cached answer or a restored backup | Nothing is signed, and the old head runs out |
| A restriction is unreadable or disappears | Its edition stays off, or nothing is published |
| A copy cannot be identified | "Temporarily unavailable" |
| Someone enumerates orders from the manifest | Refs are keyed, not plain hashes |
| Device without WebCrypto | `crypto_unavailable`, shown as "temporarily unavailable" |

Someone who controls the device or the player's origin can always skip the check. This manifest protects against stale
and forged data, not against a modified player.

## Player team: what to do

1. Copy `src/edge/verifier.ts` unchanged. It has no imports. Run `tests/edge/vectors/edge-manifest-v2.json` against it,
   with `now` from the vector and `elapsedMs: () => 0`: one case is a millisecond before expiry. A `seen` in a vector is
   one mark: call `rollback.save([seen])` first.
2. Pin the public keys in the build.
3. Create the rollback store **once** per page, then check each scan:

```ts
const rollback = indexedDbRollbackStore(() => indexedDB, () => localStorage);

const { verdict, card } = await checkCard({
  baseUrl: EDGE_PUBLIC_BASE_URL,
  editionId,
  identity: { kind: "physical_copy", copyRef },
  keys: PINNED_KEYS, // { [kid]: { x, y } }
  rollback,
});
```

If you pass a `fetch` of your own, it must follow its `signal`, also while the body is read. Otherwise a check can wait
forever.

| `verdict.status` | Do |
|---|---|
| `active` | See step 4 |
| `withdrawn` | Say the card was withdrawn |
| `unavailable` | "Temporarily unavailable", with a retry. Do not show `reason` to people |

4. On `active`, in this order:
   - Compare `edition.min_shell_version` with the player's own version. The verifier does not. If the player is too old,
     ask for an update.
   - Load the bundle and check it against `bundle_sha256`.
   - **Right before every play, the first one too**, call `replayCard(card, { identity, keys: PINNED_KEYS, rollback })`
     with the **same** store. A verdict is only true at the moment it is given, and a slow download can take longer than
     the manifest lives. It makes no request, except the live check for personalised media.
     It does not check the signature again, so pass on the `card` that `checkCard` returned, unchanged.
   - If it answers `unavailable`, because the card is 60 s old, has expired, or a newer head was seen, call `checkCard`
     again. If that is `active` with the same `bundle_sha256`, play at once.
5. Never cache a verdict yourself. If you cache a head, name it by generation, ledger sequence and `card.digest`, never by
   its signature.

The verifier also keeps the mark of each store in memory, for when storage is blocked or full. Every mark it
loads raises that copy, so what another tab saw counts even if storage fails later. It lasts as long as the page and
belongs to the store object, which is why the store is created once.

`indexedDbRollbackStore` keeps the marks in a database of its own, `rapt.edge.marks.v3`. Each load and each save reads,
merges and writes in one `readwrite` transaction, and the browser runs those one at a time for all tabs.

| What happens | What the player gets |
|---|---|
| There is no IndexedDB, or it does not open within a second | An answer. Only the memory of the page protects it, and older marks in `localStorage` |
| It opens, but the marks cannot be read, also not on a new connection | `unavailable`, reason `storage`. Nothing is written. A stored mark may be higher than what the page knows |
| The marks were read, but the write fails | An answer. The page keeps the marks in memory and tries again with the next load or save |
| It was read before, but closes and does not open again | An answer. The highest marks that the page has read or saved still count |

In the first case a page cannot tell a first visit from a later one whose marks are out of reach. Then an old copy of the
head can be accepted once more, but only until it expires.

If you write a store of your own:

- `load()` returns a list with one mark for each signing key, empty on a first visit.
- **`save(marks)` must never lower or drop a stored mark**, also not one of a key that this build does not pin. Other tabs
  save to the same place, in any order, and may run an older build. Read what is stored, take `mergeSeen(stored, marks)`,
  and write that, as one step. In IndexedDB that is one `readwrite` transaction.
- A store that throws makes the verdict `unavailable`. `load` and `save` must settle: there is no time limit around them.

## API team: what to do

1. Implement `LedgerReadPort.readSnapshot(published)` in **one** REPEATABLE READ transaction on the **primary**:
   - `readAtMs` is the database's own time inside that transaction, and `primary` is `NOT pg_is_in_recovery()`. Never fill
     in either from the application.
   - Active: only rows whose grant is durable. Withdrawn: also `pending_durable` ones.
   - Return bad rows as they are. A row that the adapter leaves out is a restriction nobody hears about.
   - `reinstatements`: every one with a `commitSeq` above `published.seq`. Returning older ones as well does no harm, and
     it is how `reinstatement_rejected` can report one that came too late. `witnessed` is true only for a dual-witnessed
     commit. Raise the sequence when the witness confirms, and use that number as `commitSeq`.
   - `deletedOrders`: orders in **DELETING** as well as DELETED. `DELETING` can last for hours.
   - `deletedOrders[].copyIds`: all copies of that order. An empty list means it had none. The hash of the order does not
     cover a copy that is missing here.
2. Raise the ledger sequence with every change that grants something. A grant without a new sequence is held back.
3. Call `publishNow(position)` after each commit that changes entitlement, and `publish()` from a job every 60 s.
4. Implement the live entitlement check for personalised media. It answers
   `{ status: "entitled", editionId, copyRef: refs.copyRef(copyId), orderRef: refs.orderRef(orderId), ledgerEpoch, ledgerSeq }`,
   `{ status: "withdrawn" }` or `{ status: "not_entitled" }`, from the primary. `refs` is
   `createEdgeRefDeriver(EDGE_MANIFEST_SIGNING_KEY)`. Its helpers throw for a blank id: answer an error then, never
   `entitled`.
5. Wire `alert` to something that wakes a person, and set up the monitor above.
6. Before launch: run `bootstrap({ generation: 1 })` once and `publishEdgeJwks` once.

Variables for the publisher: `CLOUDFLARE_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET_EDGE`,
`EDGE_MANIFEST_ES256_PRIVATE_KEY`, `EDGE_MANIFEST_KID`, `EDGE_MANIFEST_SIGNING_KEY` (32 characters or more).
`EDGE_PUBLIC_BASE_URL` is for the player and for smoke checks only.

## Migration notes

For code written against the first version of this module.

**Keys and variables**

| Before | Now |
|---|---|
| `EDGE_MANIFEST_ED25519_PRIVATE_KEY` | `EDGE_MANIFEST_ES256_PRIVATE_KEY`, PKCS#8 on P-256 |
| Pinned key: one string. JWK `OKP`, `Ed25519` | `{ x, y }`. JWK `EC`, `P-256`, `alg: "ES256"` |

**Player** (`verifier.ts`; copy the whole file again)

| Before | Now |
|---|---|
| Ed25519 helper, and a callback to replace it | `webCryptoEs256Verify`. `openEdgeHead(bytes, keys)` has no callback |
| `checkCard({ copyRefs, … })` | `identity`, `keys` and `rollback` are required. `copyRefs` is gone |
| `decideCard`, synchronous | `await replayCard(card, { identity, keys, rollback })` |
| Status `copy_check_required` | Gone. New `unavailable` reasons: `identity_required`, `identity_outdated`, `entitlement_unavailable`, `entitlement_refused`, `edition_unavailable`, `storage` |
| `VerifiedEdgeCard` | Also `digest`, `verifiedAtElapsedMs`, `clockOffsetMs`. Do not replay a card that an older version stored |
| `EdgeSeenHead` | Also `ledgerEpoch`, `ledgerSeq`. `verifyEdgeHead` requires `seen`, which may be null |
| `storageRollbackStore(localStorage)` | `indexedDbRollbackStore(() => indexedDB, () => localStorage)`. New: `memoryRollbackStore()` |
| Marks in `localStorage`, under `rapt.edge.seen.v2` | Taken over when they are higher, one mark or a list, on every load. That key is never written again, so older builds go on with it and cannot change the new marks. A mark without a ledger position belongs to an Ed25519 key and is ignored |
| `EdgeRollbackStore`: `load()` returns one mark, `save(seen)` | `load()` returns a list, `save(marks)` never lowers or drops one. New: `mergeSeen` |
| `verifyEdgeShard(bytes, sha256)` | A third, optional argument: the byte limit. The default is `EDGE_MAX_SHARD_BYTES` |
| Head with extra envelope members | `malformed` |
| A head could live for 900 s | 600 s, `EDGE_MAX_LIFETIME_S`. A verified card is reused for at most 60 s, `EDGE_MAX_REUSE_S` |

**Shard format.** `withdrawn_refs` is keyed by ref key id and then edition, and `ref_kid` is gone. New:
`unavailable_editions`, and the optional `unresolved_refs` and `unreadable_rows`.

**Publisher and API**

| Before | Now |
|---|---|
| `createEdgePublisherFromEnv(env, ledger, …)` | `createEdgePublisherFromEnv(env, { ledger, alert, … })`. `alert` is required |
| `readSnapshot()` | `readSnapshot(published)`. The snapshot needs `readAtMs`, `primary`, `reinstatements` and `deletedOrders[].copyIds` |
| `LedgerReinstatement` | Also `{ kind: "rows_repaired", editionId, … }`: every unreadable copy or order row of that edition is repaired. It does not reinstate the edition |
| `clampToRestriction` | `carryRestrictions`. New: `edgeShardsAt`, and in `EdgeContent` `unresolvedRefs` and `unreadableRows` |
| Refusal types in `publisher.ts` | In `refusal.ts`. The package index exports both |
| Result of a publish | Also `publicationMs`. New option `elapsedMs`, new constant `EDGE_PUBLICATION_BUDGET_MS`, new warning `publish_over_budget` |
| `EdgeRefDeriver` | Also `deletedCopyMark`. All three helpers **throw** for a blank or malformed id. New: `isLedgerId` |

**Media URLs** ([signed-urls.md](signed-urls.md))

| Before | Now |
|---|---|
| `MAX_UPLOAD_GRANT_SECONDS` | `UPLOAD_GRANT_MAX_SECONDS` |
| `new MediaUrlMinter({ … })` | `deletion` is required: `{ fenceHorizonMs, limits, transactionDelaySeconds }` |
| `createMediaUrlMinterFromEnv(env, orders, maxUploadBytes)` | A fourth argument, `deletion` |
| Refusals of `mintUpload` | Also `deletion_horizon_too_short` |
| Your own object store adapter | `ObjectInfoPort.head(key)` returns size, type, `etag` and last-modified time, or null |

## Not tested against the real service

- Cloudflare's caching of the head on the real hostname, including tiered cache, and whether a cached reply keeps its old
  `Date`. If it does, `Date` helps a slow phone less.
- That browsers can read `Date` through the bucket's CORS policy.
- The verifier on real phones. It runs in Node 22 (CI) and Node 24.
- `indexedDbRollbackStore` in Safari or on a phone. Its tests use a stand-in for IndexedDB. In desktop Chrome it was tried
  once by hand: four pages that saved at the same time ended with the highest mark.
- Latency at the edge. The 200 ms p95 target is not measured.
