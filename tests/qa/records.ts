import { syntheticQaCalibrationSet } from "../../src/qa/synthetic.js";
import type { QaMeasurements } from "../../src/qa/types.js";

/** A clean record for either kind: one face, everything comfortably inside the limits. */
export function goodMeasurements(assetKind: QaMeasurements["assetKind"] = "print_composite"): QaMeasurements {
  const record = syntheticQaCalibrationSet().findLast((r) => r.label === "good" && r.measurements.assetKind === assetKind)!;
  return structuredClone(record.measurements);
}
