import { z } from "zod";

export const VisionQaInputSchema = z.object({
  orderId: z.string().min(1),
  faceVisibilityScore: z.number().min(0).max(1),
  cropAlignmentScore: z.number().min(0).max(1),
  qrReadabilityScore: z.number().min(0).max(1),
  safetyPass: z.boolean(),
  printDpi: z.number().int().positive(),
});
export type VisionQaInput = z.infer<typeof VisionQaInputSchema>;

export interface VisionQaDecision {
  decision: "auto_approved" | "escalate_human_exception" | "auto_rejected";
  compositeScore: number;
  reasons: string[];
}

/**
 * @deprecated Never decide what to print with this. It trusts scores the caller made up and looks at
 * no pixels. `QaGateService` is the only entry point: `evaluate()` to judge an asset and
 * `disposition()` right before printing it. See docs/qa/README.md.
 *
 * 1,000+ Customers/Day Automated Vision QA Gate (Amends Dec 29 manual-every-card rule).
 * - Clean ~95% auto-approve immediately into Prodigi print submission.
 * - Safety violations auto-reject (triggers buyer re-upload).
 * - Borderline ~2-5% escalate to the team exception queue in Rapt Studio PWA.
 */
export function evaluateAutomatedQaGate(input: VisionQaInput): VisionQaDecision {
  const parsed = VisionQaInputSchema.parse(input);
  const reasons: string[] = [];

  if (!parsed.safetyPass) {
    return {
      decision: "auto_rejected",
      compositeScore: 0,
      reasons: ["safety_policy_violation"],
    };
  }
  if (parsed.printDpi < 300) {
    reasons.push(`dpi_below_300:${parsed.printDpi}`);
  }
  if (parsed.qrReadabilityScore < 0.95) {
    reasons.push(`low_qr_readability:${parsed.qrReadabilityScore}`);
  }
  if (parsed.faceVisibilityScore < 0.85) {
    reasons.push(`low_face_visibility:${parsed.faceVisibilityScore}`);
  }
  if (parsed.cropAlignmentScore < 0.85) {
    reasons.push(`low_crop_alignment:${parsed.cropAlignmentScore}`);
  }

  const compositeScore = Math.round(
    ((parsed.faceVisibilityScore + parsed.cropAlignmentScore + parsed.qrReadabilityScore) / 3) * 100,
  );

  if (reasons.length === 0 && compositeScore >= 90) {
    return { decision: "auto_approved", compositeScore, reasons: [] };
  }
  if (reasons.length === 0) {
    reasons.push(`composite_score_below_90:${compositeScore}`);
  }
  return { decision: "escalate_human_exception", compositeScore, reasons };
}
