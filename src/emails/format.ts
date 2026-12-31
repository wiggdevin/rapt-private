const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
] as const;

/**
 * Formats an integer amount in the currency's minor unit (cents for USD).
 * Locale is fixed to en-US so output is identical on every machine.
 */
export function formatMoney(amountMinor: number, currency: string): string {
  if (!Number.isSafeInteger(amountMinor)) {
    throw new RangeError("Amount must be a whole number of minor units");
  }
  // Past this, dividing into major units can lose a cent.
  if (Math.abs(amountMinor) > 1_000_000_000_000) throw new RangeError("Amount is out of range");
  // Intl quotes a bad code in its own error, so check the shape and throw a fixed message.
  if (!/^[A-Za-z]{3}$/.test(currency)) throw new RangeError("Invalid currency code");
  const formatter = new Intl.NumberFormat("en-US", { style: "currency", currency: currency.toUpperCase() });
  const digits = formatter.resolvedOptions().maximumFractionDigits ?? 2;
  return formatter.format(amountMinor / 10 ** digits);
}

function parseIso(iso: string): Date {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) throw new RangeError("Invalid ISO timestamp");
  return date;
}

/** "January 10, 2027" in UTC. Built by hand so it never depends on the host's ICU data. */
export function formatDate(iso: string): string {
  const d = parseIso(iso);
  return `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}, ${d.getUTCFullYear()}`;
}

/** "January 10, 2027 at 12:05 UTC". */
export function formatDateTime(iso: string): string {
  const d = parseIso(iso);
  const hh = String(d.getUTCHours()).padStart(2, "0");
  const mm = String(d.getUTCMinutes()).padStart(2, "0");
  return `${formatDate(iso)} at ${hh}:${mm} UTC`;
}
