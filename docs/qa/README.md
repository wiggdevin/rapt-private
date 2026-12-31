# Automated Vision QA Gate

The gate looks at every print composite and every customer photo and returns one of three outcomes:

| Outcome | Meaning | What happens next |
|---|---|---|
| `auto_approve` | Every required check was measured and passed, and the approval policy allows it | May go to print |
| `exception` | Something is off, unsure, could not be measured, or may not be approved without a person | Row in the exception queue, a person decides |
| `reject` | The file is unusable or clearly not allowed | Composite: render again. Customer photo: ask for a new upload |

A wrong approve mails a bad card, so anything the gate cannot prove good goes to a person. That
includes a missing value, `NaN`, values that contradict each other, and any failure of the vision
model or the QR check.

> **Automatic approval is off.** With the shipped policy every asset that is not rejected goes to the
> exception queue. The 95 percent auto-approve goal cannot be reached before the steps in
> [Switching on automatic approval](#switching-on-automatic-approval) are done.

> **No vision vendor is approved, and the thresholds and print template are provisional.** See
> [What remains unverified](#what-remains-unverified).

## Using it

`QaGateService` is the only entry point for fulfilment: `evaluate()` judges an asset and
`disposition()` answers, right before printing, whether it may be printed. The older `evaluateAutomatedQaGate` in
`src/qa/gate.ts` is deprecated. It must not release anything to print, because it never looks at the
pixels and trusts the QR score it is given.

```ts
import { PixelQrVerifier, QaGateService } from "./qa/index.js";

const gate = new QaGateService({
  media, mediaOrigins: ["https://media.example.com"],
  vision: null,
  qr: { payloads, verifier: new PixelQrVerifier() },
  decisions, exceptions, logger,
});
await gate.evaluate({
  orderId, orderGeneration, assetSha256,
  assetKind: "print_composite",
  sku: "GLOBAL-GRE-MOH-7X5-BLA", printArea: "front", orientation: "portrait",
  personalized: true, expectedFaces: { min: 2, max: 2 },
  criticalRegions: [
    { kind: "text", box: { x: 0.2, y: 0.8, width: 0.6, height: 0.1 } },
    { kind: "qr", box: { x: 0.7, y: 0.1, width: 0.2, height: 0.14 } },
  ],
});

// Later, in the job that sends the order to the printer:
const mayPrint = (await gate.disposition({ orderId, orderGeneration, assetSha256 })) === "printable";
```

- Print only on `printable`, only the bytes with that exact SHA-256, and only while the order is still
  `ACTIVE` at that generation. The gate does not check the order state.
- Ask `disposition()` again for every print job. Never keep its answer, and never read `outcome` from
  the stored row: the policy may have changed since.
- A personalised order has two assets, the customer photo and the composite. Evaluate both; both must
  be `printable`.
- A customer photo, or a composite with `personalized: true`, needs `expectedFaces` of at least one.
- `criticalRegions` must list every face, text, QR and logo box the compositor placed. A region left
  out is a region nobody checks. Only QR codes are protected against that: the product configuration
  says how many there must be.
- Make one service per process and share it. Several services also work, and share one memory budget.

| `disposition()` | Meaning |
|---|---|
| `printable` | Approved by the gate under today's policy, or by a person |
| `awaiting_review` | In the exception queue |
| `needs_reupload`, `blocked` | A person or the gate said no |
| `needs_reevaluation` | An approval the policy no longer covers, or stored rows that contradict each other |
| `not_evaluated` | No decision for this key |

| `QaGateError` code | Retry | What happened |
|---|---|---|
| `busy` | yes | No memory for another image in time. Nothing was read or stored |
| `media_unavailable` | yes | Storage could not be read. Nothing was stored |
| `persistence_failed` | yes | A store call failed or took too long. **A decision may already be stored** |
| `media_origin_refused` | no | The media adapter returned a URL outside `mediaOrigins` |
| `idempotency_conflict` | no | Same key, other inputs |
| `invalid_input`, `unknown_print_area` | no | A bug in the caller |

After `persistence_failed` always retry with the same input. The decision is stored first and queued
second, so a failure in between leaves a decision without its queue row. The retry finds the decision
and adds the row. A write that lands after its timeout is found the same way and never made twice.
Alert when retries run out: such an order may be missing from the exception queue.

### Idempotency

A decision is unique on (`orderId`, `orderGeneration`, `assetSha256`). A replay returns the stored
decision, unchanged and with its original thresholds and versions, and puts the exception row back if
a crash lost it. Calling again with the same key but other inputs (another asset kind, SKU or region
list) throws `idempotency_conflict`, so a photo's approval can never pass for a composite's.

A new configuration does not re-judge old decisions, but an old approval counts only while the policy
accepts its versions. After that both `evaluate()` and `disposition()` answer `needs_reevaluation`.
**Alert on that answer: it is not in the exception queue.** The way out is to evaluate the asset under
a new `orderGeneration`, which judges it from scratch and keeps the old row as history.

The expected QR payload is not part of the key, because no trace of it may be stored. If an order gets
another card code, raise its `orderGeneration`, or the old approval stays valid for the old image.

### Storage

| Table | Columns | Constraint |
|---|---|---|
| `qa_decisions` | `decision_id` pk, `order_id`, `order_generation`, `asset_sha256`, `asset_kind`, `input_fingerprint`, `outcome`, `reason_codes` jsonb, `findings` jsonb, `measurements` jsonb, `thresholds` jsonb, `config_version`, `decision_version` int, `vision_adapter_id`, `vision_adapter_version`, `vision_model_id`, `vision_model_version`, `qr_verifier_id`, `decided_at` | unique (`order_id`, `order_generation`, `asset_sha256`) |
| `qa_exceptions` | `exception_id` pk, `decision_id` fk, `status`, `claimed_by`, `claimed_at`, `claim_expires_at`, `resolution`, `resolved_by`, `resolved_at`, `created_at` | unique (`decision_id`) |
| `qa_review_events` | `exception_id` fk, `sequence`, `kind`, `reviewer_id`, `previous_reviewer_id`, `resolution`, `at` | pk (`exception_id`, `sequence`) |

These are `QaDecisionRecord`, `QaExceptionRecord` and `QaReviewEvent`. The rules for an adapter:

- `claim` and `resolve` must each be a single conditional `UPDATE`, so two reviewers can never both win.
- Every change of an exception writes its event in the same transaction. Events are only ever added,
  so a reviewer whose claim ran out stays visible.
- `resolve` must refuse to approve a decision with a reason code whose `humanMayApprove` is false. The
  gate checks this again before it answers `printable`.
- Every call the service makes gets an `AbortSignal` and a limit of 10 seconds. Cancel the statement
  when the signal aborts.
- The SHA-256 of a customer photo is tied to a person: delete all three kinds of row with the order.

## Switching on automatic approval

`approvalPolicy` is off by default. An approval needs all of the following, both when it is made and
again when `disposition()` is asked:

| Policy field | What it lists |
|---|---|
| `enabled` | `true` |
| `approvedVisionModels` | Exact sets of adapter id, adapter version, model id and model version |
| `approvedQrVerifiers` | Exact verifier ids, such as `qr-0.7.2-pixel-v1` |
| `acceptedConfigVersions` | Full versions from `qaConfigVersion(config)`, hash included |
| `acceptedDecisionVersions` | Versions of the rules (`QA_DECISION_VERSION`) |

The print area must also have `vendorVerified: true`. Take an entry out to stop every approval that
rests on it. An approval by a person does not depend on the policy.

Before anyone sets `enabled: true`:

1. Confirm the print template with the printer, then set `vendorVerified`.
2. Approve a vision vendor, including its deletion and no-training terms.
3. Meet the [release qualification](#release-qualification) with that exact model and configuration.

## The checks

Pixels are measured locally with `pngjs` and `jpeg-js` (pure JavaScript). Metadata such as an embedded
DPI value is ignored, because only pixels over inches decide how a print looks.

| Check | How | Applies to |
|---|---|---|
| Format and decodability | Magic bytes, a full walk over the file structure, then a strict decode | both |
| Size limits and bombs | Byte limit while streaming; pixel limit from the header before any decoder runs | both |
| Effective DPI | Pixels over the print size with bleed, worse axis | composite |
| Resolution | Shorter side in pixels | photo |
| Aspect ratio | Relative difference from the print size with bleed | composite |
| Bleed | Depth of a flat band that runs along an edge and ends in a straight line; any transparent pixel | composite (transparency: both) |
| Safe zone | Share of tiles inside it that hold detail; distance of critical boxes and faces to the safe line | composite |
| Blur | Variance of the Laplacian at print scale, for the whole image and for the inside of each critical box and face | both |
| Exposure and clipping | Mean luma, share of near-black and near-white pixels | both |
| Blank or one colour | Share of pixels near the most common colour, spread of luma | both |
| QR | Reads every declared code back from the finished pixels and compares it with the order | composite |
| Policy, faces | `VisionModelPort` | both (faces when `expectedFaces` is given) |
| Text legibility, AR trackability | `VisionModelPort` | composite |

An image rejected on its pixels or its QR code is never sent to the model.

Blur is measured after scaling to the reference size with a cubic B-spline, so the score hardly depends
on the size of the file. One small step is left: with the finest detail, a file one pixel larger than
the reference scored up to 16 percent lower than one of exactly that size. The spline softens a little
at every scale. Scores are therefore
lower than those of an unfiltered Laplacian, and the same limits are stricter. A box sample counts only
if nothing outside the box can influence it. A box with fewer than 64 such samples is "not measured"
and goes to a person.

### QR codes

The product configuration sets how many codes a print area carries (`qrCodes`). The compositor
declares where they are, and `QrPayloadPort` returns what each must say, in the same order as the `qr`
boxes. The card passes only if these counts match and every code is verified.

| Result | Reason code | Outcome |
|---|---|---|
| Decodes to the expected payload | none | passes |
| Cannot be read, too small, low contrast or no quiet zone | `qr_unreadable` | exception |
| Decodes to something else | `qr_mismatch` | reject, nobody can approve it |
| Verifier or payload lookup fails, hangs or answers nonsense | `qr_verifier_error` | exception |
| Wrong number of boxes or payloads | `qr_count_mismatch` | exception |
| No verifier configured (`qr: null`) | `qr_unverified` | exception |

A payload is a key to the card. The gate holds it in memory for the comparison, which takes constant
time, and stores the result only: no payload, no hash of one, no error text from the verifier.

`PixelQrVerifier` uses the pure-JavaScript package `qr` 0.7.2 (MIT or Apache-2.0, no dependencies, no
install scripts). That decoder is more forgiving than a phone, so the verifier also requires dark on
light, a clear margin of two modules, and modules of at least 0.013 in. The number of codes per face
(1) and the module size are provisional.

### Limits per image

| Limit | Composite | Customer photo |
|---|---|---|
| File size | 40 MB | 25 MB |
| Pixels | 16 MP | 25 MP |

Decoding runs in a worker thread with an empty environment and is terminated after 15 seconds. The
decoders are found with `require.resolve`, so keep `jpeg-js` and `pngjs` in `node_modules` if the
service is ever bundled.

### Memory

A worker's heap limit does not cover pixel buffers, so memory is bounded by one admission control that
all services in the process share. Before an image is opened it reserves what the largest allowed file
could need: `3 x bytes + 40 x pixels + 64 MB`, or 1139 MB for a customer photo and 824 MB for a
composite. The reservation shrinks once the real size is known and again after decoding.

- The default budget is half of the memory the process may use (the container limit if there is one).
  At most 32 orders wait, for up to 60 seconds. After that the call fails with `busy`.
- A service refuses to start if one image does not fit, so a process needs about 2.3 GB, or a lower
  `limits` setting. Change the budget with `configureSharedQaAdmission` before making the first service.
- The budget is an estimate, not a hard wall. Eight 24.5 MP JPEGs sent at once to three services added
  2404 MB at a budget of 2400 MB, and 1362 MB at 1200 MB, because freed buffers wait for the garbage
  collector. Keep a quarter of the budget free on top.
- `maxConcurrentDecodes` (2) limits the CPU load of one service.

### Adapters

A vision model, QR verifier or store must not block the event loop. A blocked loop stalls every order
in the process and stops timers from firing. The gate also checks the elapsed time itself, so a late
answer never counts, but it cannot interrupt synchronous work. Run local inference in a worker thread
or another process, and stop when the `AbortSignal` fires. `PixelQrVerifier` does run on the event loop,
because its work is short: at most 25 ms for the largest crop on a Mac Studio, noise included.

## Reason codes

The console should read labels and hints from `QA_REASONS` in `src/qa/reasons.ts`. A test keeps this
table equal to it. Any reject wins over any exception. "No" in the last column means the queue refuses
a human approve.

<!-- reason-table:start -->
| Code | Outcome | Label | Hint for the reviewer | Human may approve |
|---|---|---|---|---|
| `file_too_large` | reject | File too large | Over the byte limit for this asset kind. Needs a smaller file. | n/a |
| `unsupported_format` | reject | Unsupported format | Only PNG and JPEG are accepted (HEIC, WebP, PDF and SVG are not). | n/a |
| `unsupported_encoding` | reject | Unsupported encoding | Interlaced or animated PNG, CMYK or 12-bit JPEG, or too many JPEG scans. Export again as a plain RGB file. | n/a |
| `too_many_pixels` | reject | Too many pixels | Header declares more pixels than the limit. It was never decoded. | n/a |
| `file_truncated` | reject | File is cut off | The file ends before the image does. Upload or render it again. | n/a |
| `decode_failed` | reject | Cannot be decoded | The file is corrupt or empty. | n/a |
| `asset_hash_mismatch` | exception | Stored bytes are not the expected asset | The bytes read do not match the SHA-256 on the order. Never approve; render or upload again. | **no** |
| `decode_timeout` | exception | Decoding took too long | The gate could not measure this image. Check it by eye. | yes |
| `decode_resource_limit` | exception | Decoding needed too much memory | The gate could not measure this image. Check it by eye. | yes |
| `measurement_missing` | exception | A check could not be measured | At least one required check has no value. Check it by eye. | yes |
| `measurement_invalid` | exception | Measured values contradict each other | A value is impossible or two values disagree. Check it by eye and report it: this is a bug. | yes |
| `dpi_far_below_minimum` | reject | Resolution far too low | Will print visibly pixelated. | n/a |
| `dpi_below_minimum` | exception | Resolution below print minimum | Judge whether the softness is acceptable in print. | yes |
| `image_too_small` | reject | Photo far too small | Ask for the original photo, not a thumbnail or screenshot. | n/a |
| `image_low_resolution` | exception | Photo resolution is low | Judge whether the photo holds up at card size. | yes |
| `aspect_ratio_mismatch` | exception | Wrong shape for the print area | Would be cropped or stretched. Often a missing bleed or swapped orientation. | yes |
| `exif_orientation_ambiguous` | exception | Rotation flag set | The printer may ignore the EXIF rotation and print it sideways. | yes |
| `transparent_pixels` | exception | Transparent pixels | Transparent areas print as bare paper. | yes |
| `flat_band_at_edge` | exception | Solid band along an edge | Looks like a letterbox bar, an unprinted strip or a half-finished render. | yes |
| `safe_zone_empty` | exception | Almost nothing inside the safe zone | The artwork may be offset or shrunk. | yes |
| `critical_content_outside_safe_zone` | exception | Face, text or QR near the cut line | May be trimmed off or fall on the fold. | yes |
| `image_blank` | reject | Blank or single colour | The render failed or an empty image was uploaded. | n/a |
| `nearly_single_color` | exception | Nearly a single colour | Check that the artwork really rendered. | yes |
| `image_blurry` | exception | Image looks blurry | Compare with the source photo or design. | yes |
| `region_blurry` | exception | A face, text or QR area is blurry | Zoom in on the face, text and QR areas. | yes |
| `too_dark` | exception | Too dark | Uncoated paper prints darker than a screen shows. | yes |
| `too_bright` | exception | Too bright | Pale detail may vanish on paper. | yes |
| `shadows_clipped` | exception | Shadows are solid black | Check for lost detail in dark areas. | yes |
| `highlights_clipped` | exception | Highlights are blown out | Check for lost detail in light areas. | yes |
| `qr_unverified` | exception | QR code was not scanned | Scan the QR on the proof before approving. | yes |
| `qr_count_mismatch` | exception | Wrong number of QR codes | Compare the QR codes on the card with what this product should carry. | yes |
| `qr_unreadable` | exception | QR code cannot be read | Scan the QR on the proof with a phone. Approve only if it opens the right card. | yes |
| `qr_verifier_error` | exception | QR check failed | Scan the QR on the proof before approving. | yes |
| `qr_mismatch` | reject | QR code belongs to something else | The code opens the wrong card. Never print it; render again. | n/a |
| `model_unavailable` | exception | No vision model result | Do the full visual check: safety, faces, text and AR target. | yes |
| `model_timeout` | exception | Vision model timed out | Do the full visual check: safety, faces, text and AR target. | yes |
| `model_error` | exception | Vision model failed | Do the full visual check: safety, faces, text and AR target. | yes |
| `model_invalid_response` | exception | Vision model gave an unusable answer | Do the full visual check: safety, faces, text and AR target. | yes |
| `model_low_confidence` | exception | Vision model was not sure | Check the areas the measured values point at. | yes |
| `policy_unsafe_content` | reject | Breaks the content policy | The model is confident the image is not allowed. | n/a |
| `policy_uncertain` | exception | Possible content policy problem | Decide against the content policy. | yes |
| `face_count_mismatch` | exception | Unexpected number of faces | Someone may be missing or cropped out, or a stranger may be in frame. | yes |
| `face_too_small` | exception | A face is too small | Judge whether the person is recognisable at card size. | yes |
| `text_illegible` | exception | Text may be unreadable | Read every line on the card. | yes |
| `ar_trackability_low` | exception | AR may not lock on | Test the proof with the AR player. | yes |
| `approval_not_qualified` | exception | Automatic approval is not switched on | Every check passed, but the gate is not yet qualified to approve this alone. Do the full visual check. | yes |
<!-- reason-table:end -->

## Thresholds and recalibration

All numbers live in `QA_DEFAULT_CONFIG` in `src/qa/config.ts`, per asset kind. The version stored with
each decision is the label plus a hash of the whole config, so an edit always shows.

```sh
npm run build
node dist/qa/calibrate.js                 # bundled synthetic set
node dist/qa/calibrate.js records.jsonl   # your own labelled records
```

The report gives the auto-approve rate over all records, the false-approve rate over the bad ones, and
a sweep of each threshold from tighter to looser (`*` marks the shipped value). For combinations use
`sweepQaThresholds`. The report judges the checks alone and ignores the approval policy.

It keeps two things apart:

- **Regression** runs on synthetic records. At least 95 percent approved with no false approve shows
  that the rules still work as designed. It says nothing about real cards.
- **Release evidence** counts only records with `"source": "physical_proof"`, each distinct one once,
  and compares the upper 95 percent confidence bound of the false-approve rate with 1 percent.

### Release qualification

A bound under 1 percent is necessary, not sufficient. For each asset kind:

1. Print proofs and have people label each **printed card** `good` or `bad`, without seeing the
   gate's answer.
2. Collect about 300 independent bad examples with no miss. No misses in 59 still allows a true rate
   of almost 5 percent. Twenty prints of one bad file are one example, which the report can only see if
   their measurements are identical.
3. Choose the thresholds on one part and judge them on a part that was held back. Once the held-out
   part has influenced a threshold it is used up.
4. Use defects in realistic kinds and proportions, not only ones made to sit just past a limit.
5. Scan the QR code on every proof with phones and compare the result with the gate's.
6. Repeat all of it when the model, printer, paper or configuration changes.

Records are JSON lines: `{"source":"physical_proof","label":"bad","defect":"soft_photo","measurements":{…}}`,
where `measurements` is copied from the stored decision. It holds numbers only. Keep the file out of
this public repository. The command stops at a record that contradicts itself. After changing
thresholds, change the `label` in `config.ts` too, and run the tests.

## Privacy

- Image bytes stay in memory. The gate never writes them to disk, a log, a decision or the queue.
- QR payloads are never logged, stored or hashed into a record. See [QR codes](#qr-codes).
- A signed URL is followed only to an origin listed in `mediaOrigins`, over https and without
  redirects. Streaming from the storage adapter needs no origins at all (`[]`).
- Log events have a fixed set of fields and no free text. Library, storage and network errors become
  codes, because their text can contain a signed URL.
- Ids must match `[A-Za-z0-9_-]{1,64}`, which keeps email addresses out of records and logs.
- Model answers are parsed strictly. Unknown fields such as captions make the answer invalid.
- A customer photo leaves this service only through `VisionModelPort`. The vendor choice needs a
  deletion and no-training commitment, tracked as `ai_vendor` in the deletion receipt.

## What remains unverified

- **Thresholds.** They were chosen on synthetic numbers and generated test patterns. The
  regression test shows the wiring is right, not that real cards are judged well. No physical proof has
  been judged yet, so there is no release evidence.
- **Print template.** 7x5 in and 300 dpi come from the print decision. The 1/8 in bleed and safe inset
  are common trade values, not taken from Prodigi. Whether Prodigi wants one file per panel or a full
  spread, and in which orientation, is also open. The print area is marked `vendorVerified: false`.
- **Vision model.** No vendor, so no measured accuracy, latency or cost. The 0.9 confidence limit
  assumes a model whose confidence means something.
- **QR codes.** The check reads pixels, not a printed card: ink spread, paper texture and glare are
  untested, and so is any phone. A code that is not declared goes unnoticed if the declared ones are
  right. A mirrored code is accepted, as the QR standard expects of readers, but not every phone app reads one.
- **Stores.** Only the in-memory stores exist. Transactions, cancelled statements and two processes
  racing on Postgres are untested.
- **Known blind spots.** Strong noise can hide blur. An upscaled photo passes the DPI check and is
  caught only if it looks blurry. A slightly rotated image with thin wedges at the edges, a soft-edged
  bar, colour profiles and out-of-gamut colours are not detected.
- **Known false alarms.** A design with a printed solid frame, or a flat sky that ends in a straight
  horizon, is flagged as `flat_band_at_edge`. A mostly plain design may be flagged as
  `nearly_single_color` or `highlights_clipped`.
- **HEIC.** iPhone originals in HEIC are refused. The upload page must convert them to JPEG first.
