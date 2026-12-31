/** Anything else is refused: a slash in an id would put one order's files inside the prefix that another order's deletion sweeps. */
export function assertFencedOrderId(orderId: string): void {
  if (!isFencedOrderId(orderId)) throw new Error("Invalid order id");
}

export function isFencedOrderId(orderId: unknown): boolean {
  return typeof orderId === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(orderId);
}

export function stagingKeyFor(orderId: string, generation: number, attempt: number): string {
  if (!isPositiveInteger(generation)) throw new Error("Invalid order generation");
  if (!isPositiveInteger(attempt)) throw new Error("Invalid upload attempt");
  return `${stagingPrefixFor(orderId)}${generation}/${attempt}`;
}

export function finalPrefixFor(orderId: string): string {
  return prefixIn("orders/", orderId);
}

export function stagingPrefixFor(orderId: string): string {
  return prefixIn("staging/", orderId);
}

/** Anything temporary a job stores must live here, or no sweep will find it. */
export function temporaryPrefixFor(orderId: string): string {
  return prefixIn("tmp/", orderId);
}

/** Every place an order's media may be. Frozen: another root could make one order's sweep reach another order. */
export const MEDIA_ROOTS = Object.freeze(["orders/", "staging/", "tmp/"] as const);

export function mediaPrefixesFor(orderId: string): string[] {
  return MEDIA_ROOTS.map((root) => prefixIn(root, orderId));
}

/** True for exactly the keys that `stagingKeyFor` builds for this order and generation. */
export function isStagingKeyOf(key: string, orderId: string, generation: number): boolean {
  if (!isPositiveInteger(generation)) return false;
  const prefix = `${stagingPrefixFor(orderId)}${generation}/`;
  const attempt = key.slice(prefix.length);
  return key.startsWith(prefix) && /^[1-9]\d*$/.test(attempt) && isPositiveInteger(Number(attempt));
}

export function isFinalFilename(name: string): boolean {
  return typeof name === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(name);
}

/** True for exactly the keys a promotion of this order may write: its final prefix and one plain filename. */
export function isFinalKeyOf(key: unknown, orderId: string): key is string {
  const prefix = finalPrefixFor(orderId);
  return typeof key === "string" && key.startsWith(prefix) && isFinalFilename(key.slice(prefix.length));
}

/**
 * One exact ETag in visible ASCII, so that a header can carry it. `*` or a list would let `x-amz-copy-source-if-match`
 * accept bytes that nobody verified.
 */
export function isExactEtag(etag: unknown): etag is string {
  return typeof etag === "string" && /^("?)[!#-)+\x2d-~]+\1$/.test(etag);
}

function prefixIn(root: (typeof MEDIA_ROOTS)[number], orderId: string): string {
  assertFencedOrderId(orderId);
  return `${root}${orderId}/`;
}

function isPositiveInteger(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0;
}
