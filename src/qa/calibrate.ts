/**
 * Calibration report. After `npm run build`:
 *   node dist/qa/calibrate.js                  bundled synthetic set
 *   node dist/qa/calibrate.js records.jsonl    your own labelled records, one JSON object per line
 * Reads measured values only, never images. Exits 1 if the shipped thresholds miss the target.
 */
import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  QaCalibrationRecordSchema,
  evaluateQaCalibration,
  sweepEachQaThreshold,
  type QaCalibrationRecord,
  type QaCalibrationReport,
} from "./calibration.js";
import { QA_DEFAULT_CONFIG } from "./config.js";
import { syntheticQaCalibrationSet } from "./synthetic.js";
import { QA_ASSET_KINDS } from "./types.js";

export const QA_TARGET_AUTO_APPROVE_RATE = 0.95;

/** Errors name the line and field only, so a stray value in the file is never echoed. */
export function parseQaCalibrationJsonl(text: string): QaCalibrationRecord[] {
  return text.split("\n").flatMap((line, index) => {
    if (line.trim() === "") return [];
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      throw new Error(`line ${index + 1}: not valid JSON`);
    }
    const parsed = QaCalibrationRecordSchema.safeParse(value);
    if (!parsed.success) throw new Error(`line ${index + 1}: invalid ${parsed.error.issues.map((i) => i.path.join(".") || "record").join(", ")}`);
    return [parsed.data];
  });
}

export function meetsQaTarget(report: QaCalibrationReport): boolean {
  return report.bad > 0 && report.falseApproved === 0 && report.autoApproveRate >= QA_TARGET_AUTO_APPROVE_RATE;
}

const percent = (value: number): string => `${(value * 100).toFixed(2)}%`;

export function formatQaCalibration(records: readonly QaCalibrationRecord[]): string {
  const report = evaluateQaCalibration(records, QA_DEFAULT_CONFIG);
  const lines = [
    `config            ${report.configVersion}`,
    `records           ${report.records} (${report.good} good, ${report.bad} bad)`,
    `auto-approve      ${percent(report.autoApproveRate)}`,
    `false approves    ${report.falseApproved} of ${report.bad} (${percent(report.falseApproveRate)}; true rate could be up to ${percent(report.falseApproveUpperBound95)})`,
    `missed defects    ${report.falseApprovedDefects.join(", ") || "none"}`,
    `target            ${meetsQaTarget(report) ? "met" : "NOT met"}`,
  ];
  for (const assetKind of QA_ASSET_KINDS) {
    if (!records.some((r) => r.measurements.assetKind === assetKind)) continue;
    lines.push("", `${assetKind}: one threshold at a time, tighter to looser`);
    for (const point of sweepEachQaThreshold(records, QA_DEFAULT_CONFIG, assetKind)) {
      const [name, value] = Object.entries(point.thresholds)[0]!;
      const shipped = QA_DEFAULT_CONFIG.thresholds[assetKind][name as keyof typeof point.thresholds] === value;
      lines.push(
        `${shipped ? "*" : " "} ${name.padEnd(28)} ${String(value).padStart(8)}  auto-approve ${percent(point.report.autoApproveRate).padStart(7)}  false approves ${point.report.falseApproved}`,
      );
    }
  }
  return lines.join("\n");
}

function main(path: string | undefined): void {
  const records = path === undefined ? syntheticQaCalibrationSet() : parseQaCalibrationJsonl(readFileSync(path, "utf8"));
  console.log(path === undefined ? "Bundled SYNTHETIC set: checks the wiring, not real print quality.\n" : "Labelled records from file.\n");
  console.log(formatQaCalibration(records));
  if (!meetsQaTarget(evaluateQaCalibration(records, QA_DEFAULT_CONFIG))) process.exitCode = 1;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv[2]);
