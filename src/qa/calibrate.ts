/**
 * Calibration report. After `npm run build`:
 *   node dist/qa/calibrate.js                  bundled synthetic set
 *   node dist/qa/calibrate.js records.jsonl    your own labelled records, one JSON object per line
 * Reads measured values only, never images. The synthetic set is a regression test and exits 1 when
 * the shipped thresholds miss its target. A file of your own exits 1 unless every asset kind in it
 * meets the release bound; synthetic records in it do not count.
 */
import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  QaCalibrationRecordSchema,
  QA_RELEASE_MAX_FALSE_APPROVE,
  evaluateQaCalibration,
  qaReleaseEvidence,
  sweepEachQaThreshold,
  type QaCalibrationRecord,
  type QaCalibrationReport,
  type QaReleaseEvidence,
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

/** For the synthetic set only. It says that the wiring still works, never that cards may ship. */
export function meetsQaRegressionTarget(report: QaCalibrationReport): boolean {
  return report.bad > 0 && report.falseApproved === 0 && report.autoApproveRate >= QA_TARGET_AUTO_APPROVE_RATE;
}

const percent = (value: number): string => `${(value * 100).toFixed(2)}%`;

/** One entry per asset kind that has records. Empty when there is nothing to judge. */
function releaseEvidence(records: readonly QaCalibrationRecord[]): QaReleaseEvidence[] {
  return QA_ASSET_KINDS.filter((kind) => records.some((r) => r.measurements.assetKind === kind)).map((kind) =>
    qaReleaseEvidence(records, QA_DEFAULT_CONFIG, kind),
  );
}

export function meetsQaReleaseBound(records: readonly QaCalibrationRecord[]): boolean {
  const evidence = releaseEvidence(records);
  return evidence.length > 0 && evidence.every((e) => e.meetsBound);
}

export function formatQaCalibration(records: readonly QaCalibrationRecord[]): string {
  const report = evaluateQaCalibration(records, QA_DEFAULT_CONFIG);
  const lines = [
    `config            ${report.configVersion}`,
    `records           ${report.records} (${report.good} good, ${report.bad} bad)`,
    `auto-approve      ${percent(report.autoApproveRate)}`,
    `false approves    ${report.falseApproved} of ${report.bad} (${percent(report.falseApproveRate)}; true rate could be up to ${percent(report.falseApproveUpperBound95)})`,
    `missed defects    ${report.falseApprovedDefects.join(", ") || "none"}`,
  ];
  if (records.every((r) => r.source === "synthetic")) {
    lines.push(`regression        ${meetsQaRegressionTarget(report) ? "passed" : "FAILED"} (synthetic records: no evidence about real cards)`);
  }
  for (const { assetKind, report: proofs, ignored, meetsBound } of releaseEvidence(records)) {
    lines.push(
      `release evidence  ${assetKind}: bound under ${percent(QA_RELEASE_MAX_FALSE_APPROVE)} ${meetsBound ? "met" : "NOT met"}, ` +
        `${proofs.falseApproved} of ${proofs.bad} distinct bad proofs approved, upper bound ${percent(proofs.falseApproveUpperBound95)}, ${ignored} records ignored`,
    );
  }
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
  const passed = path === undefined ? meetsQaRegressionTarget(evaluateQaCalibration(records, QA_DEFAULT_CONFIG)) : meetsQaReleaseBound(records);
  if (!passed) process.exitCode = 1;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv[2]);
