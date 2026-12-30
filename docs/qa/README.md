# Automated Vision QA Gate

The gate looks at every print composite and every customer photo and returns one of three outcomes:

| Outcome | Meaning | What happens next |
|---|---|---|
| `auto_approve` | Every required check was measured and passed | May go to print |
| `exception` | Something is off, unsure or could not be measured | Row in the exception queue, a person decides |
| `reject` | The file is unusable or clearly not allowed | Composite: render again. Customer photo: ask for a new upload |

A wrong approve mails a bad card, so anything the gate cannot prove good goes to a person. That
includes a missing value, `NaN`, and any vision-model failure.

> **No vision vendor is approved yet.** Until one is wired in (`vision: null`), every asset that is
> not rejected becomes an exception with `model_unavailable`. The 95 percent auto-approve goal cannot
> be reached in production before then.

> **The thresholds and the print template are provisional.** See [What remains unverified](#what-remains-unverified).

## Using it

```ts
import { QaGateService, qaAssetDisposition } from "./qa/index.js";

const gate = new QaGateService({ media, vision: null, decisions, exceptions, logger });
const decision = await gate.evaluate({
  orderId, orderGeneration, assetSha256,
  assetKind: "print_composite",
  sku: "GLOBAL-GRE-MOH-7X5-BLA", printArea: "front", orientation: "portrait",
  personalized: true, expectedFaces: { min: 2, max: 2 },
  criticalRegions: [{ kind: "text", box: { x: 0.2, y: 0.8, width: 0.6, height: 0.1 } }],
});
const exception = await exceptions.findByDecision(decision.decisionId);
const mayPrint = qaAssetDisposition(decision, exception) === "printable";
```

- Print only when `qaAssetDisposition` says `printable`, only the bytes with that exact SHA-256, and
  only while the order is still `ACTIVE` at that generation. The gate does not check the order state.
- A personalised order has two assets, the customer photo and the composite. Evaluate both; both must
  be `printable`.
- `criticalRegions` must list every face, text, QR and logo box the compositor placed. Pass `[]` only
  when there are none. A region left out is a region nobody checks.
- `media_unavailable` and `persistence_failed` errors have `retryable: true` and store no new outcome.
  Retry the job, and alert when retries run out: such an order is not in the exception queue.
- Every other `QaGateError` is a bug in the caller and will not go away on retry.

### Idempotency

A decision is unique on (`orderId`, `orderGeneration`, `assetSha256`). A replay returns the stored
decision with its original thresholds and config version, and puts the exception row back if a crash
lost it. Calling again with the same key but other inputs (another asset kind, SKU, region list or QR
score) throws `idempotency_conflict`, so a photo's approval can never pass for a composite's. A new
config does not re-judge old decisions; a new render has a new SHA-256 and gets a new one.

### Storage

`QaDecisionRecord` is one row of `qa_decisions`, `QaExceptionRecord` one row of `qa_exceptions`.

| Table | Columns | Constraint |
|---|---|---|
| `qa_decisions` | `decision_id` pk, `order_id`, `order_generation`, `asset_sha256`, `asset_kind`, `input_fingerprint`, `outcome`, `reason_codes` jsonb, `findings` jsonb, `measurements` jsonb, `thresholds` jsonb, `config_version`, `vision_model_id`, `vision_model_version`, `decided_at` | unique (`order_id`, `order_generation`, `asset_sha256`) |
| `qa_exceptions` | `exception_id` pk, `decision_id` fk, `status`, `claimed_by`, `claimed_at`, `claim_expires_at`, `resolution`, `resolved_by`, `resolved_at`, `created_at` | unique (`decision_id`) |

`claim` and `resolve` must each be a single conditional `UPDATE`, so two reviewers can never both win.
The SHA-256 of a customer photo is tied to a person: delete both rows with the order.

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
| Blur | Variance of the Laplacian at print scale, for the whole image and for each critical box and face | both |
| Exposure and clipping | Mean luma, share of near-black and near-white pixels | both |
| Blank or one colour | Share of pixels near the most common colour, spread of luma | both |
| QR | Takes the compositor's own scan-back score; without one a declared QR goes to a person | composite |
| Policy, faces | `VisionModelPort` | both (faces when `expectedFaces` is given) |
| Text legibility, AR trackability | `VisionModelPort` | composite |

An image rejected on its pixels is never sent to the model.

### Limits per image

| Limit | Composite | Customer photo |
|---|---|---|
| File size | 40 MB | 25 MB |
| Pixels | 16 MP | 25 MP |

Decoding runs in a worker thread with an empty environment. It is terminated after 15 seconds, and at
most 2 images decode at once per service. On a Mac Studio a print-size composite took about 0.15 s and
a 600 dpi one about 0.5 s. A 24 MP JPEG is the costly case: plan about 1 GB of free memory for each
one that decodes at the same time, and lower `maxConcurrentDecodes` to 1 on a small worker. The
decoders are found with `require.resolve`, so keep `jpeg-js` and `pngjs` in `node_modules` if the
service is ever bundled.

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
| `qr_low_readability` | exception | QR code may not scan | Scan the QR on the proof before approving. | yes |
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
`sweepQaThresholds`.

To calibrate on real cards:

1. Print proofs, good and bad, and have a person label each one `good` or `bad` by looking at the
   **printed card**, not the screen.
2. Write one JSON object per line: `{"label":"bad","defect":"soft_photo","measurements":{…}}`, where
   `measurements` is copied from the stored decision. It holds numbers only. Keep the file out of this
   public repository.
3. Read the upper bound, not just the zero. No misses in 59 bad cards still allows a true rate of
   almost 5 percent. Showing under 1 percent takes about 300 bad cards with no miss.
4. Change the thresholds and the `label` in `config.ts`, and run the tests.

## Privacy

- Image bytes stay in memory. The gate never writes them to disk, a log, a decision or the queue.
- Log events have a fixed set of fields and no free text. Library, storage and network errors become
  codes, because their text can contain a signed URL.
- Ids must match `[A-Za-z0-9_-]{1,64}`, which keeps email addresses out of records and logs.
- Model answers are parsed strictly. Unknown fields such as captions make the answer invalid.
- A customer photo leaves this service only through `VisionModelPort`. The vendor choice needs a
  deletion and no-training commitment, tracked as `ai_vendor` in the deletion receipt.

## What remains unverified

- **Thresholds.** They were chosen on synthetic numbers and generated test patterns. The 95 percent /
  zero false approves test shows the wiring is right, not that real cards are judged well. They stay
  provisional until calibrated on real proof prints.
- **Print template.** 7x5 in and 300 dpi come from the print decision. The 1/8 in bleed and safe inset
  are common trade values, not taken from Prodigi. Whether Prodigi wants one file per panel or a full
  spread, and in which orientation, is also open. The print area is marked `vendorVerified: false`.
- **Vision model.** No vendor, so no measured accuracy, latency or cost. The 0.9 confidence limit
  assumes a model whose confidence means something.
- **QR codes.** A QR the caller does not declare in `criticalRegions` is not checked. For a declared
  one the gate trusts the score the compositor reports. It does not scan the code, and does
  not check that it is the right code for this order.
- **Known blind spots.** Strong noise can hide blur. An upscaled photo passes the DPI check and is
  caught only if it looks blurry. A slightly rotated image with thin wedges at the edges, a soft-edged
  bar, colour profiles and out-of-gamut colours are not detected.
- **Known false alarms.** A design with a printed solid frame, or a flat sky that ends in a straight
  horizon, is flagged as `flat_band_at_edge`. A mostly plain design may be flagged as
  `nearly_single_color` or `highlights_clipped`.
- **HEIC.** iPhone originals in HEIC are refused. The upload page must convert them to JPEG first.
