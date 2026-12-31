/** Anything else is refused: a slash in an id would put one order's files inside the prefix that another order's deletion sweeps. */
export function assertFencedOrderId(orderId: string): void {
  if (typeof orderId !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(orderId)) throw new Error("Invalid order id");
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

/** Every place an order's media may be. */
export const MEDIA_ROOTS = ["orders/", "staging/", "tmp/"] as const;

export function mediaPrefixesFor(orderId: string): string[] {
  return MEDIA_ROOTS.map((root) => prefixIn(root, orderId));
}

export function isStagingKeyOf(key: string, orderId: string, generation: number): boolean {
  if (!isPositiveInteger(generation)) return false;
  const prefix = `${stagingPrefixFor(orderId)}${generation}/`;
  return key.startsWith(prefix) && /^[1-9]\d*$/.test(key.slice(prefix.length));
}

export function isFinalFilename(name: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(name);
}

/** One exact ETag. `*` or a list would let `x-amz-copy-source-if-match` accept bytes that nobody verified. */
export function isExactEtag(etag: unknown): etag is string {
  return typeof etag === "string" && /^(?:"[^"*,\s]+"|[^"*,\s]+)$/.test(etag);
}

function prefixIn(root: (typeof MEDIA_ROOTS)[number], orderId: string): string {
  assertFencedOrderId(orderId);
  return `${root}${orderId}/`;
}

function isPositiveInteger(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0;
}
