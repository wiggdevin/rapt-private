/**
 * Which recipient addresses we send to. Checkout owns this rule and takes or
 * refuses a buyer's address by it, so the two must not drift apart, or somebody
 * pays and never hears from us. It is written down in
 * `docs/stripe/recipient-addresses.md`: change it there first.
 */
const ATOM = "[a-z0-9!#$%&'*+/=?^_`{|}~-]+";
const LABEL = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
const MAILBOX = new RegExp(
  `^${ATOM}(?:\\.${ATOM})*@(?:${LABEL}\\.)+(?:[a-z]{2,63}|xn--[a-z0-9-]{0,58}[a-z0-9])$`,
);

/**
 * True for an address in the stored form. Nothing is trimmed, lower-cased or
 * repaired here. The lengths are checked first, so a huge input costs nothing.
 */
export const isRecipientAddress = (value: string): boolean =>
  value.length <= 254 && value.indexOf("@") <= 64 && MAILBOX.test(value);
