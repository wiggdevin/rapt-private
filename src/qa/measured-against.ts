import type { QaConfig, QaPrintArea } from "./config.js";
import type { QaDecisionRecord, QaMeasurements } from "./types.js";

/** Only products and areas that the configuration names, so "constructor" is not one. */
export function qaPrintAreaOf({ products }: QaConfig, sku: string, printArea: string): QaPrintArea | undefined {
  const product = Object.hasOwn(products, sku) ? products[sku] : undefined;
  return product && Object.hasOwn(product, printArea) ? product[printArea] : undefined;
}

/**
 * The settings of its print area that a composite was measured with and that have another value in
 * this configuration. Compared exactly, so a store that rounds a value shows up here. Null when the
 * composite names no print area of this configuration. The names come from the configuration: a
 * setting that is added there and not to the measurements counts as changed for every composite.
 */
export function qaChangedPrintSettings({ print, qr }: Pick<QaMeasurements, "print" | "qr">, config: QaConfig): string[] | null {
  const area = print ? qaPrintAreaOf(config, print.sku, print.printArea) : undefined;
  if (!area) return null;
  const measured: Record<string, unknown> = { ...print, qrCodes: qr?.requiredCount };
  return Object.entries(area).flatMap(([name, value]) => (measured[name] === value ? [] : [name]));
}

/**
 * A result means something only next to what it was measured against: the blur reference for a photo,
 * the print area for a composite. So nothing that was measured against other values is used again,
 * whatever the result was and whoever approved it. Both kinds need the exact value, because a person
 * can approve a row that contradicts itself. A missing reference is not replaced by any default.
 */
export function qaMeasuredAsConfigured({ assetKind, measurements }: Pick<QaDecisionRecord, "assetKind" | "measurements">, config: QaConfig): boolean {
  const composite = assetKind === "print_composite";
  if (measurements.blurReferenceLongSidePx !== (composite ? null : config.blurReferenceLongSidePx)) return false;
  return !composite || qaChangedPrintSettings(measurements, config)?.length === 0;
}
