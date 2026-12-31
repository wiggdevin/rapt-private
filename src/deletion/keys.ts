export function stagingKeyFor(orderId: string, generation: number, attempt: number): string {
  return `staging/${orderId}/${generation}/${attempt}`;
}
export function finalPrefixFor(orderId: string): string {
  return `orders/${orderId}/`;
}
export function stagingPrefixFor(orderId: string): string {
  return `staging/${orderId}/`;
}
/** Anything temporary a job stores must live here, or no sweep will find it. */
export function temporaryPrefixFor(orderId: string): string {
  return `tmp/${orderId}/`;
}

/** Every place an order's media may be. */
export const MEDIA_ROOTS = ["orders/", "staging/", "tmp/"] as const;

export function mediaPrefixesFor(orderId: string): string[] {
  return [finalPrefixFor(orderId), stagingPrefixFor(orderId), temporaryPrefixFor(orderId)];
}

/** A slash in an id would put one order's files inside the prefix that another order's deletion sweeps. */
export function assertFencedOrderId(orderId: string): void {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(orderId)) throw new Error("Invalid order id");
}

export function isStagingKeyOf(key: string, orderId: string, generation: number): boolean {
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
