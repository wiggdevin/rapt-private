import type { MediaBucketAdapter } from "../../src/deletion/fence.js";

export const SECOND = 1000;
export const DAY = 24 * 60 * 60 * SECOND;

/** Starts at zero, so a test can be read in seconds since the start of the scenario. */
export class ManualClock {
  ms = 0;
  readonly now = (): Date => new Date(this.ms);
  advance(ms: number): void {
    this.ms += ms;
  }
  at(seconds: number): void {
    this.ms = seconds * SECOND;
  }
}

export async function allMedia(
  bucket: Pick<MediaBucketAdapter, "listPrefix" | "listVersions" | "listMultipartUploads">,
  prefix = "",
): Promise<string[]> {
  const keys = [
    ...(await bucket.listPrefix(prefix)),
    ...(await bucket.listVersions(prefix)),
    ...(await bucket.listMultipartUploads(prefix)),
  ];
  return [...new Set(keys)].sort();
}

/** Replaces some methods of a port and passes the rest through. */
export function overriding<T extends object>(target: T, overrides: Partial<T>): T {
  return new Proxy(target, {
    get(_, property) {
      const source = property in overrides ? overrides : target;
      const value: unknown = Reflect.get(source, property);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
