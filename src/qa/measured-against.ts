import type { QaConfig, QaPrintArea } from "./config.js";
import type { QaMeasurements } from "./types.js";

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
