import { domainToASCII } from "node:url";
import { isRecipientAddress } from "./recipient.js";

/**
 * From what the buyer typed to the stored form, or null if we refuse it. The steps and their order are in
 * `docs/stripe/recipient-addresses.md`. Use it once, where an address comes in. Nothing is repaired.
 */
export function normalizeRecipientAddress(typed: string): string | null {
  const address = typed.length <= 1_000 ? typed.trim() : "";
  const at = address.lastIndexOf("@");
  if (at < 0) return null;
  const local = address.slice(0, at);
  let domain = address.slice(at + 1);
  // Before lower-casing, which turns a few foreign letters into plain ones.
  if (!/^[!-~]*$/.test(local)) return null;
  if (/[^\x00-\x7f]/.test(domain)) {
    if (/[^A-Za-z0-9.\-\u0080-\u{10ffff}]/u.test(domain)) return null;
    domain = domainToASCII(domain);
  }
  const stored = `${local}@${domain}`.toLowerCase();
  // The database keeps this domain for customers that were erased.
  return isRecipientAddress(stored) && !stored.endsWith("@erased.invalid") ? stored : null;
}
