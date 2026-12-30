import type { QaConfig } from "./config.js";
import { QA_REASONS, type QaReasonCode } from "./reasons.js";
import type { QaFinding, QaMeasurements, QaOutcome } from "./types.js";

export interface QaRuling {
  outcome: QaOutcome;
  reasonCodes: QaReasonCode[];
  findings: QaFinding[];
}

/**
 * Collects findings. Comparisons are written as "not proven good", so NaN, null or a missing value
 * can only ever add a finding, never slip past one.
 */
class Findings {
  readonly list: QaFinding[] = [];

  add(code: QaReasonCode, field: string, measured: number | string | null, threshold: number | string | null = null): void {
    this.list.push({ code, field, measured, threshold });
  }

  private present(field: string, value: number | null | undefined): value is number {
    if (typeof value === "number" && Number.isFinite(value)) return true;
    this.add("measurement_missing", field, null);
    return false;
  }

  atLeast(code: QaReasonCode, field: string, value: number | null | undefined, min: number): void {
    if (this.present(field, value) && !(value >= min)) this.add(code, field, value, min);
  }

  atMost(code: QaReasonCode, field: string, value: number | null | undefined, max: number): void {
    if (this.present(field, value) && !(value <= max)) this.add(code, field, value, max);
  }

  /** Two bands: past `hard` rejects, otherwise past `soft` is an exception. */
  atLeastBanded(soft: QaReasonCode, hard: QaReasonCode, field: string, value: number | null | undefined, softMin: number, hardMin: number): void {
    if (!this.present(field, value)) return;
    if (!(value >= hardMin)) this.add(hard, field, value, hardMin);
    else if (!(value >= softMin)) this.add(soft, field, value, softMin);
  }

  get rejected(): boolean {
    return this.list.some((f) => QA_REASONS[f.code].disposition === "reject");
  }

  ruling(): QaRuling {
    const reasonCodes = [...new Set(this.list.map((f) => f.code))];
    const outcome = this.rejected ? "reject" : reasonCodes.length > 0 ? "exception" : "auto_approve";
    return { outcome, reasonCodes, findings: this.list };
  }
}

function checkFileAndPixels(m: QaMeasurements, config: QaConfig, out: Findings): void {
  const t = config.thresholds[m.assetKind];
  const p = m.pixels;
  if (!p || !m.file.format) {
    out.add("measurement_missing", "pixels", null);
    return;
  }
  if (!(p.dominantColorFraction !== null && p.dominantColorFraction <= t.rejectAboveDominantColorFraction)) {
    if (p.dominantColorFraction === null) out.add("measurement_missing", "dominantColorFraction", null);
    else out.add("image_blank", "dominantColorFraction", p.dominantColorFraction, t.rejectAboveDominantColorFraction);
  } else {
    out.atMost("nearly_single_color", "dominantColorFraction", p.dominantColorFraction, t.maxDominantColorFraction);
  }
  out.atLeast("image_blank", "lumaStdDev", p.lumaStdDev, t.rejectBelowLumaStdDev);

  if (m.assetKind === "print_composite") {
    out.atLeastBanded("dpi_below_minimum", "dpi_far_below_minimum", "effectiveDpi", p.effectiveDpi, t.minDpi, t.rejectBelowDpi);
    out.atMost("aspect_ratio_mismatch", "aspectDeviation", p.aspectDeviation, t.maxAspectDeviation);
    out.atMost("flat_band_at_edge", "flatBandIn", p.flatBandIn, t.maxFlatBandIn);
    out.atLeast("safe_zone_empty", "safeZoneContentFraction", p.safeZoneContentFraction, t.minSafeZoneContentFraction);
    if (m.file.exifOrientation !== null && m.file.exifOrientation !== 1) {
      out.add("exif_orientation_ambiguous", "exifOrientation", m.file.exifOrientation, 1);
    }
    if (m.qrDeclared) {
      if (m.qrReadabilityScore === null) out.add("qr_unverified", "qrReadabilityScore", null, t.minQrReadability);
      else out.atLeast("qr_low_readability", "qrReadabilityScore", m.qrReadabilityScore, t.minQrReadability);
    }
  } else {
    out.atLeastBanded("image_low_resolution", "image_too_small", "shortSidePx", p.shortSidePx, t.minShortSidePx, t.rejectBelowShortSidePx);
  }

  out.atMost("transparent_pixels", "transparentFraction", p.transparentFraction, t.maxTransparentFraction);
  out.atLeast("image_blurry", "laplacianVariance", p.laplacianVariance, t.minLaplacianVariance);
  out.atLeast("too_dark", "meanLuma", p.meanLuma, t.minMeanLuma);
  out.atMost("too_bright", "meanLuma", p.meanLuma, t.maxMeanLuma);
  out.atMost("shadows_clipped", "shadowClipFraction", p.shadowClipFraction, t.maxShadowClipFraction);
  out.atMost("highlights_clipped", "highlightClipFraction", p.highlightClipFraction, t.maxHighlightClipFraction);
}

function checkRegions(m: QaMeasurements, config: QaConfig, out: Findings): void {
  const t = config.thresholds[m.assetKind];
  if (!m.regions) {
    out.add("measurement_missing", "regions", null);
    return;
  }
  if (m.regions.count === 0) return;
  out.atLeast("region_blurry", "regions.minLaplacianVariance", m.regions.minLaplacianVariance, t.minRegionLaplacianVariance);
  if (m.assetKind === "print_composite") {
    out.atLeast("critical_content_outside_safe_zone", "regions.minSafeMarginIn", m.regions.minSafeMarginIn, t.minSafeMarginIn);
  }
}

const VISION_FAILURES = {
  skipped: "model_unavailable",
  unavailable: "model_unavailable",
  timeout: "model_timeout",
  error: "model_error",
  invalid_response: "model_invalid_response",
} as const;

function checkVision(m: QaMeasurements, config: QaConfig, out: Findings): void {
  const t = config.thresholds[m.assetKind];
  const v = m.vision;
  if (v.status !== "ok") {
    out.add(VISION_FAILURES[v.status], "vision.status", v.status, "ok");
    return;
  }
  if (v.safetyVerdict === "unsafe") {
    const sure = v.safetyConfidence !== null && v.safetyConfidence >= t.minModelConfidence;
    out.add(sure ? "policy_unsafe_content" : "policy_uncertain", "vision.safetyConfidence", v.safetyConfidence, t.minModelConfidence);
  } else if (v.safetyVerdict === "safe") {
    out.atLeast("model_low_confidence", "vision.safetyConfidence", v.safetyConfidence, t.minModelConfidence);
  } else {
    out.add("policy_uncertain", "vision.safetyVerdict", v.safetyVerdict, "safe");
  }

  if (m.expectedFaces) {
    out.atLeast("model_low_confidence", "vision.faceConfidence", v.faceConfidence, t.minModelConfidence);
    out.atLeast("face_count_mismatch", "vision.faceCount", v.faceCount, m.expectedFaces.min);
    if (v.faceCount !== null) out.atMost("face_count_mismatch", "vision.faceCount", v.faceCount, m.expectedFaces.max);
    if (v.faceCount !== 0) {
      out.atLeast("face_too_small", "vision.minFaceShortSideFraction", v.minFaceShortSideFraction, t.minFaceShortSideFraction);
    }
  } else if (m.assetKind === "customer_image") {
    out.add("measurement_missing", "expectedFaces", null);
  }

  if (m.assetKind === "print_composite") {
    out.atLeast("model_low_confidence", "vision.textLegibilityConfidence", v.textLegibilityConfidence, t.minModelConfidence);
    out.atLeast("text_illegible", "vision.textLegibility", v.textLegibility, t.minTextLegibility);
    out.atLeast("model_low_confidence", "vision.trackabilityConfidence", v.trackabilityConfidence, t.minModelConfidence);
    out.atLeast("ar_trackability_low", "vision.trackability", v.trackability, t.minTrackability);
  }
}

/** True when the pixels alone already reject, so the image need not be sent to a model at all. */
export function qaRejectedBeforeVision(m: QaMeasurements, config: QaConfig): boolean {
  const out = new Findings();
  if (m.file.fault) return true;
  checkFileAndPixels(m, config, out);
  return out.rejected;
}

/** Pure: the same measurements and config always give the same ruling. Calibration uses this too. */
export function decideQa(m: QaMeasurements, config: QaConfig): QaRuling {
  const out = new Findings();
  if (m.file.fault) {
    out.add(m.file.fault, "file", null);
    return out.ruling();
  }
  checkFileAndPixels(m, config, out);
  if (out.rejected) return out.ruling();
  checkRegions(m, config, out);
  checkVision(m, config, out);
  return out.ruling();
}
