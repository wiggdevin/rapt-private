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
> exception queue. The 95 percent auto-approve goal cannot be reached before every item of
> [Before automatic approval may be turned on](#before-automatic-approval-may-be-turned-on) is closed
> and the steps in [Switching on automatic approval](#switching-on-automatic-approval) are done.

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
  decisions, exceptions, orderState, logger,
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
const mayPrint =
  (await gate.disposition({ orderId, orderGeneration, assetSha256, assetKind: "print_composite" })) === "printable";
```

- Print only on `printable`, and only the bytes with that exact SHA-256.
- `assetKind` is what you are about to use the asset as. A decision made for the other kind is never
  `printable`. A request with a missing or unknown field is refused with `invalid_input`.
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
| `needs_reevaluation` | An approval the policy no longer covers, any result measured against another print area or blur reference, a decision for another asset kind, or stored rows that are incomplete or contradict each other |
| `not_evaluated` | No decision for this key |
| `order_not_current` | The order is unknown, deleting, deleted or at another generation |

| `QaGateError` code | Retry | What happened |
|---|---|---|
| `busy` | yes | No memory for another image in time. Nothing was read or stored |
| `media_unavailable` | yes | Storage could not be read. Nothing was stored |
| `persistence_failed` | yes | A store or order-state call failed or took too long. **A decision may already be stored** |
| `order_not_current` | no | The order is unknown, deleting, deleted or at another generation. No decision was stored by this call |
| `media_origin_refused` | no | The media adapter returned a URL outside `mediaOrigins` |
| `idempotency_conflict` | no | Same key, other inputs |
| `invalid_input`, `unknown_print_area` | no | A bug in the caller |

After `persistence_failed` always retry with the same input. The decision is stored first and queued
second, so a failure in between leaves a decision without its queue row. The retry finds the decision
and adds the row. A write that lands after its timeout is found the same way and never made twice.
Alert when retries run out: such an order may be missing from the exception queue.

### Order state

`orderState` is a `QaOrderStatePort`: `read(orderId)` returns `{ state, generation }`, or `null` for an
unknown order. It must be a live read of the order row, never a cache or a lagging replica. The gate asks
it before it opens the image, right before it stores a decision, and last of all in `disposition()`. Only
`ACTIVE` at the generation of the request passes. So a deletion that starts while the model is still
working leaves no decision behind.

**This check is not atomic with the print submission.** A deletion can start after `disposition()` has
answered, or between the last read and the insert. The gate narrows that window and cannot close it. The
atomic authorization to print belongs to the fulfilment boundary, and is built together with the deletion
fence in a later slice. Until then `printable` alone does not make it safe to submit an order that may be
deleted at the same moment.

### Idempotency

A decision is unique on (`orderId`, `orderGeneration`, `assetSha256`). A replay returns the stored
decision, unchanged and with its original thresholds and versions, and puts the exception row back if
a crash lost it. Calling again with the same key but other inputs (another asset kind, SKU or region
list) throws `idempotency_conflict`, so a photo's approval can never pass for a composite's.

A new configuration does not re-judge old decisions, but an old result may stop counting. Both `evaluate()`
and `disposition()` then answer `needs_reevaluation`:

- An **automatic approval** counts only while the gate still runs the setup that made it and the evidence covers it.
- **Every** result, also a rejection or a decision by a person, counts only for what it was measured against:
  the settings of its print area for a composite, `blurReferenceLongSidePx` for a photo. So review and print
  what is waiting before you change either. Setting `vendorVerified` changes the print area too.

**Alert on that answer: it adds nothing to the exception queue.** An exception that is already there stays
there and can still be reviewed, but approving it does not make the asset printable while the setting
differs. The way out is to render the file again: other bytes have another SHA-256 and are judged from
scratch, and the old row stays as history. A customer photo cannot be rendered again, so it needs a new
upload. The same bytes cannot be judged twice in one order. Do not use `orderGeneration` for this, because
it changes only when a deletion starts.

The expected QR payload is not part of the key, because no trace of it may be stored. If an order gets
another card code, render the composite again and stop using the old file. Its old approval stays valid
for the old bytes.

### Storage

| Table | Columns | Constraint |
|---|---|---|
| `qa_decisions` | `decision_id` pk, `order_id`, `order_generation`, `asset_sha256`, `asset_kind`, `input_fingerprint`, `outcome`, `reason_codes` jsonb, `findings` jsonb, `measurements` jsonb, `thresholds` jsonb, `config_version`, `decision_version` int, `vision_adapter_id`, `vision_adapter_version`, `vision_model_id`, `vision_model_version`, `qr_verifier_id`, `decided_at` | unique (`order_id`, `order_generation`, `asset_sha256`) |
| `qa_exceptions` | `exception_id` pk, `decision_id` fk, `status`, `claimed_by`, `claimed_at`, `claim_expires_at`, `resolution`, `resolved_by`, `resolved_at`, `created_at` | unique (`decision_id`) |
| `qa_review_events` | `exception_id` fk, `sequence`, `kind`, `reviewer_id`, `previous_reviewer_id`, `resolution`, `at` | pk (`exception_id`, `sequence`) |

These are `QaDecisionRecord`, `QaExceptionRecord` and `QaReviewEvent`. The stores on Postgres are in
[`src/db/qa-store.ts`](../../src/db/qa-store.ts), and [docs/db/qa.md](../db/qa.md) says how they keep these rules:

- `claim` and `resolve` must each be a single conditional `UPDATE`, so two reviewers can never both win.
- Every change of an exception writes its event in the same transaction. Events are only ever added,
  so a reviewer whose claim ran out stays visible.
- Store times as UTC in the form `2026-01-31T12:00:00.000Z` when a record is read back (`toISOString()`), and
  take them all from one clock, best the one of the database.
- The gate reads the whole exception row strictly before it trusts an approval. It needs a valid
  `resolvedAt`, a reviewer id, and a claim by that same reviewer which had not run out. A missing or extra
  field makes the answer `needs_reevaluation`.
- `resolve` must refuse to approve a decision with a reason code whose `humanMayApprove` is false. The
  gate checks this again before it answers `printable`.
- Every call the service makes gets an `AbortSignal` and a limit of 10 seconds. Start nothing once the
  signal is aborted, and let no statement run for longer than that.
- The SHA-256 of a customer photo is tied to a person: delete all three kinds of row with the order.

### Migration note for the database-backed stores

`measurements` says what an asset was measured against. A store must keep these fields exactly as the gate
wrote them. On every `disposition()` and every replay the gate compares them with the current configuration:

| Field in `measurements` | Set for | Compare with |
|---|---|---|
| `print.sku`, `print.printArea` | composite | The entry of that name in `products`. It must still exist |
| `print.trimWidthIn`, `print.trimHeightIn`, `print.bleedIn`, `print.safeInsetIn`, `print.minQrModuleIn` | composite | The setting of the same name in that entry |
| `print.requiredDpi`, `print.rejectBelowDpi`, `print.vendorVerified` | composite | The same |
| `qr.requiredCount` | composite | `qrCodes` in that entry |
| `blurReferenceLongSidePx` | photo | The setting of the same name in the configuration |
| `blurReferenceLongSidePx` | composite | Must be `null` |

All of these are in the `measurements` jsonb. The comparison is exact, so a store that rounds a value gets
`needs_reevaluation` for every row it returns. `real` rounds 0.013: if you copy a size into a column of its
own, use `numeric` or `double precision`.

What the gate does when any of these values differs, whether the configuration changed or the stored row did:

| Stored row | `disposition()` | `evaluate()` again |
|---|---|---|
| Automatic approval | `needs_reevaluation` | `needs_reevaluation` |
| Exception that waits, or that a person decided | `needs_reevaluation` | `needs_reevaluation` |
| Rejection by the gate | `needs_reevaluation` | `needs_reevaluation` |
| Any of these, SKU or print area no longer in `products` | `needs_reevaluation` | throws `unknown_print_area` |

Calibration compares the same values and refuses the record. Only `vendorVerified` may differ there.

What the gate still does **not** detect:

- **Another print area with the same settings** in a stored `print.sku` or `print.printArea`.
- **Any other stored value that was changed so that the row still agrees with itself**, such as a measurement
  or a threshold (see the checklist below), `decided_at`, or the `config_version` or model name of an
  exception or a rejection. The values in the first table are always compared. `disposition()` also compares an
  exception with the copy of the decision in its queue row, and answers `needs_reevaluation` when they differ.
  A replay by `evaluate()` does not: it returns `exception` and keeps the queue row as it is.
- **A `decision_version` that was changed to another valid one** (a positive whole number) on an exception or
  a rejection. The gate cannot work out the ruling of another rules version again, so such a row may also
  hold measurements that contradict its result.
- **A changed `input_fingerprint`**, in `disposition()`. It does not get the original input, so it has
  nothing to compare with. `evaluate()` does, and throws `idempotency_conflict`.
- **A changed queue row that is still valid**, such as a `resolution` that went from `reject` to `approve`.
  The gate does not compare it with the review events.
- **Any other change of the configuration, the rules, the model or the QR verifier** after an exception or a
  rejection was stored. On purpose, these results still count. So an exception that waits while a threshold
  changes can still be approved, without a new measurement. An automatic approval does not survive
  another configuration (`config_version` holds a hash of all of it), rules version, model adapter or QR
  verifier.
- **Another model behind an unchanged adapter name and version**, for an automatic approval too. A replay does
  not call the model. It compares the adapter, and asks whether the evidence still covers the stored model. So
  give the adapter a new version when its model changes, or take the evidence for the old model out.
- **Another expected QR payload** for the order. See [Idempotency](#idempotency).

A row in an older shape, without one of these fields, does not validate and answers `needs_reevaluation`.
Never fill a missing field from today's configuration: that would claim a measurement nobody made. Make
calibration records again by running the original files through the gate. For an order, the same bytes cannot
be judged twice, so see [Idempotency](#idempotency) for the way out.

## Before automatic approval may be turned on

Each item below is a known way to get a **false approval** once automatic approval is on. None of them can
print a card by itself while it is off, because a person looks at every asset. All of them must be closed
first. This is a written gate: the code cannot tell whether an item is closed.

<!-- approval-checklist:start -->
Checklist revision: 1

- [ ] **Mirrored QR code.** Mirror a composite left to right and declare the box where the code now is: it verifies, although not every phone app reads it.
- [ ] **Undeclared QR code.** Put a second code, with the same or another payload, elsewhere on the composite and declare only the first: it verifies.
- [ ] **One code counted twice.** Declare the same box twice on a product with `qrCodes: 2` and return the same payload twice: one printed code satisfies both.
- [ ] **Quiet zone only sampled.** Draw a code with 8-pixel modules and only 14 clear pixels before a dark border, instead of 16: it verifies, because only two rings of points are looked at.
- [ ] **Empty front.** Use a smooth grey gradient of 2175 x 1575 pixels with one valid code on 1.85 percent of it: it is approved on the detail of the code alone.
- [ ] **Repeated face boxes.** Let the model return the same face box twice for `expectedFaces: { min: 2, max: 2 }`: the count is satisfied.
- [ ] **Stored thresholds are trusted.** In a stored approval set the measured sharpness to 1 and its threshold to 0 and keep the `configVersion`: it stays printable, because it is not compared with a trusted snapshot of that version. Belongs with the database-backed stores.
- [ ] **QR decoding has no deadline.** Put a limit of 1 ms on the verifier: it comes back after about 28 ms, because decoding blocks the event loop and cannot be cut off.
- [ ] **Blur limits are not calibrated.** Score the same fine grain at the reference size and one pixel larger: it passes at one and fails at the other. Recalibrate on physical proofs with the current filter.
<!-- approval-checklist:end -->

Whoever changes this list raises the revision here and `QA_APPROVAL_CHECKLIST_REVISION` in
`src/qa/evidence.ts`. Evidence that names an older revision is refused from then on, so proofs gathered
before an item was closed cannot enable approval afterwards. Raise `QA_DECISION_VERSION` as well when
closing an item changes what the gate measures or decides.

## Switching on automatic approval

`approvalPolicy` is `{ enabled, evidence }` and off by default. A policy with `enabled: true` and no valid
evidence is refused when the service is made. Each evidence record covers exactly one combination:

| Bound to | Meaning |
|---|---|
| `assetKind` | Evidence for photos never releases a composite |
| `configVersion` | Full version from `qaConfigVersion(config)`, hash included |
| `decisionVersion` | Version of the rules (`QA_DECISION_VERSION`) |
| `visionAdapterId`, `visionAdapterVersion`, `visionModelId`, `visionModelVersion` | The exact model |
| `qrVerifierId` | The exact verifier, such as `qr-0.7.2-pixel-v1` |
| `checklistRevision` | The list above, as it was when the proofs were judged |

The binding is checked when an approval is made, when it is replayed and when `disposition()` is asked. A
stored approval answers `needs_reevaluation` when today's evidence does not cover it, or when the service
now runs another configuration, rules version, model adapter or QR verifier than the one that made it, even
if evidence for the old one is still listed. So print or re-render approved orders before you change any of
these, and give the job that asks `disposition()` the same setup as the one that evaluates. Take a record out
to stop every approval that rests on it. A composite also needs `vendorVerified: true` on its print area. An
approval by a person does not depend on the policy.

To switch it on, for each asset kind:

1. Close every item of the checklist above.
2. Confirm the print template with the printer, then set `vendorVerified`. That withdraws every stored result
   of this print area, so review and print what is waiting first.
3. Approve a vision vendor, including its deletion and no-training terms.
4. Meet the [release qualification](#release-qualification) with that exact model and configuration.
5. Make the evidence from the records of the held-out proofs. This throws if a record was measured by
   anything else, or if the bound is not met:

```ts
const evidence = qaApprovalEvidence(records, config, "print_composite", {
  approvedBy: "reviewer-id", approvedAt: new Date().toISOString(),
  checklistRevision: 1, // the revision you checked, typed by hand on purpose
});
const approvalPolicy = { enabled: true, evidence: [evidence] };
```

The evidence record is a statement by a person, not a proof. It holds the counts, and the gate works the
bound out again from them, but it cannot see the prints and cannot notice a record somebody typed by hand.
`recordsSha256` lets an auditor compare it with the calibration records, so keep those.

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

Blur is measured after scaling down to the reference size with a cubic B-spline. The spline also runs at 1:1,
for a file of the reference size or smaller, so it softens every file. Scores are therefore lower than those
of an unfiltered Laplacian, and the same limits are stricter. There is still a step at the reference size. At
1:1 every output pixel sits on an input pixel; one pixel larger, most of them fall between two, and that
softens more. **The height of the step depends on the picture**: the finer the detail, the larger the step.
In one test pattern of fine grain the score fell from 43.4 to 33.7 with one more pixel, across the limit of
40. There is no known upper bound. Two tests pin this, so that a change of the filter is noticed.

A box sample counts only if nothing outside the box can influence it. A box with fewer than 64 such samples
is "not measured" and goes to a person.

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

Decoding runs in a worker thread with an empty environment and is terminated after 15 seconds. The gate
goes on, and gives memory back, only after the thread has ended. The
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
- The budget is an estimate, **not a hard cap**: freed buffers wait for the garbage collector. Eight 24.5 MP
  JPEGs sent at once to three services on a Mac Studio (Node 24, three runs each) added 1357 to 1373 MB to the
  process at a budget of 1200 MB, which is 14 percent over, and 2449 to 2608 MB at 2400 MB, up to 9 percent
  over. An independent review measured 15 percent over. On top comes the process itself, about 70 MB in that
  test. **Leave at least a quarter of the budget free above it**, and measure again in the production
  container, which has not been done. The default of half the memory leaves that room only if nothing else in
  the process needs it.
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

Records are JSON lines:

```json
{"source":"physical_proof","label":"bad","defect":"soft_photo","measuredBy":{…},"measurements":{…}}
```

`measurements` and the fields of `measuredBy` (`configVersion`, `decisionVersion`, `visionAdapterId`,
`visionAdapterVersion`, `visionModelId`, `visionModelVersion`, `qrVerifierId`) are copied from the stored
decision. A physical proof without `measuredBy` is refused. Keep the file out of this public repository.

A composite says what it was measured on: `measurements.print` holds the `sku`, the `printArea` and that
area's settings (trim size, bleed, safe inset, required and rejection DPI, smallest QR module), and
`measurements.qr.requiredCount` holds its number of QR codes.

The command stops at a record that contradicts itself, and at a composite whose own SKU and print area
are missing from the configuration or have any other setting there now. A 300 dpi record is refused once
its product asks for 600 dpi, even if another product still asks for 300. `vendorVerified` may differ,
because it changes no measurement. The thresholds may differ too, which is what a sweep needs.
A photo record holds `measurements.blurReferenceLongSidePx` instead, and is refused once that setting differs.
Evidence is stricter: every record must
name exactly the configuration being qualified. So after choosing the thresholds, run the gate again on the
held-out files with the final configuration and use those records. After changing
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
  untested, and so is any phone. The known gaps are on the
  [checklist](#before-automatic-approval-may-be-turned-on).
- **Stores.** The ones on Postgres are tested against a local server, with two connections at a time. No
  service uses them yet, and they have not run under load.
- **Known blind spots.** Strong noise can hide blur. An upscaled photo passes the DPI check and is
  caught only if it looks blurry. A slightly rotated image with thin wedges at the edges, a soft-edged
  bar, colour profiles and out-of-gamut colours are not detected.
- **Known false alarms.** A design with a printed solid frame, or a flat sky that ends in a straight
  horizon, is flagged as `flat_band_at_edge`. A mostly plain design may be flagged as
  `nearly_single_color` or `highlights_clipped`.
- **HEIC.** iPhone originals in HEIC are refused. The upload page must convert them to JPEG first.
