/**
 * Every machine-readable reason the QA gate can give. The team console renders its table from this
 * record, so docs/qa/README.md and the console never drift from the code.
 */
export type QaDisposition = "reject" | "exception";

export interface QaReasonDefinition {
  /** What the code does to the outcome. Any reject wins over any exception. */
  disposition: QaDisposition;
  /** Whether a human reviewer may approve an exception that carries this code. */
  humanMayApprove: boolean;
  label: string;
  reviewerHint: string;
}

const reject = (label: string, reviewerHint: string): QaReasonDefinition => ({
  disposition: "reject",
  humanMayApprove: false,
  label,
  reviewerHint,
});
const exception = (label: string, reviewerHint: string): QaReasonDefinition => ({
  disposition: "exception",
  humanMayApprove: true,
  label,
  reviewerHint,
});

export const QA_REASONS = {
  // File and decode
  file_too_large: reject("File too large", "Over the byte limit for this asset kind. Needs a smaller file."),
  unsupported_format: reject("Unsupported format", "Only PNG and JPEG are accepted (HEIC, WebP, PDF and SVG are not)."),
  unsupported_encoding: reject(
    "Unsupported encoding",
    "Interlaced or animated PNG, CMYK or 12-bit JPEG, or too many JPEG scans. Export again as a plain RGB file.",
  ),
  too_many_pixels: reject("Too many pixels", "Header declares more pixels than the limit. It was never decoded."),
  file_truncated: reject("File is cut off", "The file ends before the image does. Upload or render it again."),
  decode_failed: reject("Cannot be decoded", "The file is corrupt or empty."),
  asset_hash_mismatch: {
    disposition: "exception",
    humanMayApprove: false,
    label: "Stored bytes are not the expected asset",
    reviewerHint: "The bytes read do not match the SHA-256 on the order. Never approve; render or upload again.",
  },
  decode_timeout: exception("Decoding took too long", "The gate could not measure this image. Check it by eye."),
  decode_resource_limit: exception("Decoding needed too much memory", "The gate could not measure this image. Check it by eye."),
  measurement_missing: exception("A check could not be measured", "At least one required check has no value. Check it by eye."),
  measurement_invalid: exception(
    "Measured values contradict each other",
    "A value is impossible or two values disagree. Check it by eye and report it: this is a bug.",
  ),

  // Print geometry
  dpi_far_below_minimum: reject("Resolution far too low", "Will print visibly pixelated."),
  dpi_below_minimum: exception("Resolution below print minimum", "Judge whether the softness is acceptable in print."),
  image_too_small: reject("Photo far too small", "Ask for the original photo, not a thumbnail or screenshot."),
  image_low_resolution: exception("Photo resolution is low", "Judge whether the photo holds up at card size."),
  aspect_ratio_mismatch: exception("Wrong shape for the print area", "Would be cropped or stretched. Often a missing bleed or swapped orientation."),
  exif_orientation_ambiguous: exception("Rotation flag set", "The printer may ignore the EXIF rotation and print it sideways."),
  transparent_pixels: exception("Transparent pixels", "Transparent areas print as bare paper."),
  flat_band_at_edge: exception("Solid band along an edge", "Looks like a letterbox bar, an unprinted strip or a half-finished render."),
  safe_zone_empty: exception("Almost nothing inside the safe zone", "The artwork may be offset or shrunk."),
  critical_content_outside_safe_zone: exception("Face, text or QR near the cut line", "May be trimmed off or fall on the fold."),

  // Pixels
  image_blank: reject("Blank or single colour", "The render failed or an empty image was uploaded."),
  nearly_single_color: exception("Nearly a single colour", "Check that the artwork really rendered."),
  image_blurry: exception("Image looks blurry", "Compare with the source photo or design."),
  region_blurry: exception("A face, text or QR area is blurry", "Zoom in on the face, text and QR areas."),
  too_dark: exception("Too dark", "Uncoated paper prints darker than a screen shows."),
  too_bright: exception("Too bright", "Pale detail may vanish on paper."),
  shadows_clipped: exception("Shadows are solid black", "Check for lost detail in dark areas."),
  highlights_clipped: exception("Highlights are blown out", "Check for lost detail in light areas."),
  qr_unverified: exception("QR code was not scanned", "Scan the QR on the proof before approving."),
  qr_count_mismatch: exception("Wrong number of QR codes", "Compare the QR codes on the card with what this product should carry."),
  qr_unreadable: exception("QR code cannot be read", "Scan the QR on the proof with a phone. Approve only if it opens the right card."),
  qr_verifier_error: exception("QR check failed", "Scan the QR on the proof before approving."),
  qr_mismatch: reject("QR code belongs to something else", "The code opens the wrong card. Never print it; render again."),

  // Vision model
  model_unavailable: exception("No vision model result", "Do the full visual check: safety, faces, text and AR target."),
  model_timeout: exception("Vision model timed out", "Do the full visual check: safety, faces, text and AR target."),
  model_error: exception("Vision model failed", "Do the full visual check: safety, faces, text and AR target."),
  model_invalid_response: exception("Vision model gave an unusable answer", "Do the full visual check: safety, faces, text and AR target."),
  model_low_confidence: exception("Vision model was not sure", "Check the areas the measured values point at."),
  policy_unsafe_content: reject("Breaks the content policy", "The model is confident the image is not allowed."),
  policy_uncertain: exception("Possible content policy problem", "Decide against the content policy."),
  face_count_mismatch: exception("Unexpected number of faces", "Someone may be missing or cropped out, or a stranger may be in frame."),
  face_too_small: exception("A face is too small", "Judge whether the person is recognisable at card size."),
  text_illegible: exception("Text may be unreadable", "Read every line on the card."),
  ar_trackability_low: exception("AR may not lock on", "Test the proof with the AR player."),

  // Approval policy
  approval_not_qualified: exception(
    "Automatic approval is not switched on",
    "Every check passed, but the gate is not yet qualified to approve this alone. Do the full visual check.",
  ),
} as const satisfies Record<string, QaReasonDefinition>;

export type QaReasonCode = keyof typeof QA_REASONS;
export const QA_REASON_CODES = Object.keys(QA_REASONS) as [QaReasonCode, ...QaReasonCode[]];
