/**
 * Everything a deletion has to outwait, in whole seconds. Whoever mints upload links must read this same object, so
 * that a link can never live longer than the deletion assumes. Each limit is only true if something enforces it.
 */
export interface DeletionHorizonLimits {
  /** Longest life of an upload link. It limits when an upload may START, not when it ends. */
  maxTokenLifeSeconds: number;
  /** Longest a job may run, including a copy it started, even if storage finishes that copy after the job. */
  maxJobRuntimeSeconds: number;
  /** Longest one accepted upload may take. */
  maxUploadTransferSeconds: number;
  /** Largest clock difference between the store, the link minter and storage. */
  clockSkewSeconds: number;
  /** Longest time between reading an order as ACTIVE and the commit of DELETING. */
  transactionDelaySeconds: number;
}

/** On the safe side, not measured. Together 1,660 seconds. */
export const DEFAULT_DELETION_HORIZON_LIMITS: Readonly<DeletionHorizonLimits> = Object.freeze({
  maxTokenLifeSeconds: 120,
  maxJobRuntimeSeconds: 900,
  maxUploadTransferSeconds: 600,
  clockSkewSeconds: 30,
  transactionDelaySeconds: 10,
});

const LIMIT_NAMES = Object.keys(DEFAULT_DELETION_HORIZON_LIMITS) as Array<keyof DeletionHorizonLimits>;
const MAY_BE_ZERO: ReadonlySet<string> = new Set<keyof DeletionHorizonLimits>([
  "maxJobRuntimeSeconds",
  "clockSkewSeconds",
]);

/** The last millisecond of the year 9999. Later dates get a longer ISO form that the receipt email refuses. */
export const MAX_TIMESTAMP_MS = Date.UTC(9999, 11, 31, 23, 59, 59, 999);

/** One year. A deletion waits for every grant, so one with limits of centuries would mean that it never ends. */
export const MAX_DELETION_LIMITS_SUM_SECONDS = 365 * 24 * 60 * 60;

/**
 * Missing limits get their default. The result is frozen: a deletion and a link minter may share it. Every new grant goes
 * through here, and this is the only place with the upper limit: a stored grant has to stay readable if that changes.
 */
export function resolveHorizonLimits(limits: Partial<DeletionHorizonLimits> = {}): Readonly<DeletionHorizonLimits> {
  const resolved = readLimits(limits, DEFAULT_DELETION_HORIZON_LIMITS);
  if (sumMs(resolved) > MAX_DELETION_LIMITS_SUM_SECONDS * 1000) {
    throw new Error("The sum of the deletion limits is above one year");
  }
  return resolved;
}

/** The sum of all five limits. Refuses limits that are not whole, too small, or too large to add to a date. */
export function minimumDeletionHorizonMs(limits: DeletionHorizonLimits): number {
  return sumMs(readLimits(limits));
}

/** A configured horizon must be above zero. It can only lengthen the minimum: a shorter one is raised to it. */
export function effectiveHorizonMs(limits: DeletionHorizonLimits, configuredMs?: number): number {
  const minimumMs = minimumDeletionHorizonMs(limits);
  if (configuredMs === undefined) return minimumMs;
  if (configuredMs === 0) throw new Error("The configured horizon must be above zero");
  return Math.max(minimumMs, assertDurationMs(configuredMs, "The configured horizon"));
}

/** Returns the value, or throws if it is not a whole millisecond between 1970 and the end of the year 9999. */
export function assertTimestampMs(value: number, name: string): number {
  return assertWholeMs(value, `${name} is not a usable timestamp`);
}

/**
 * `startMs + durationMs`, or an error if either value or the sum is unusable. Call it before changing any state: a
 * deadline of NaN would compare as neither passed nor pending.
 */
export function deadlineAfter(startMs: number, durationMs: number): number {
  assertTimestampMs(startMs, "The start time");
  assertDurationMs(durationMs, "The duration");
  return assertTimestampMs(startMs + durationMs, "The deadline");
}

/**
 * From when on nothing that this grant allowed can still write, for a deletion that started at `startedAtMs`: the last
 * moment an upload may start, plus that grant's own limits for the job, the upload, the clocks and the transaction.
 */
export function grantSettledAtMs(
  startedAtMs: number,
  grant: { expiresAtMs: number; limits: DeletionHorizonLimits },
): number {
  const limits = readLimits(grant.limits);
  const lifeMs = limits.maxTokenLifeSeconds * 1000;
  // The expiry is the later one only if the store's clock went back after the grant.
  const lastUploadStartMs = Math.max(deadlineAfter(startedAtMs, lifeMs), grant.expiresAtMs);
  return deadlineAfter(lastUploadStartMs, sumMs(limits) - lifeMs);
}

/**
 * The only place that reads limits. It reads each one once and by name, so a getter or an inherited value counts, and
 * what was checked is what is used.
 */
function readLimits(
  given: Partial<DeletionHorizonLimits>,
  defaults?: Readonly<DeletionHorizonLimits>,
): Readonly<DeletionHorizonLimits> {
  refuseUnknownNames(given);
  const limits = { ...DEFAULT_DELETION_HORIZON_LIMITS };
  for (const name of LIMIT_NAMES) {
    const value = given[name];
    const seconds = value === undefined && defaults && !(name in given) ? defaults[name] : value;
    const smallest = MAY_BE_ZERO.has(name) ? 0 : 1;
    if (seconds === undefined || !Number.isSafeInteger(seconds) || seconds < smallest) {
      throw new Error(`${name} must be a whole number of seconds, at least ${smallest}`);
    }
    limits[name] = seconds;
  }
  return Object.freeze(limits);
}

/** A misspelled limit would otherwise fall back to its default, or be left out, without a word. */
function refuseUnknownNames(given: object): void {
  for (let owner = given; owner && owner !== Object.prototype; owner = Object.getPrototypeOf(owner)) {
    for (const name of Object.getOwnPropertyNames(owner)) {
      const isConstructor = owner !== given && name === "constructor";
      if (!isConstructor && !Object.hasOwn(DEFAULT_DELETION_HORIZON_LIMITS, name)) {
        throw new Error(`Unknown deletion limit ${name}`);
      }
    }
  }
}

function sumMs(limits: Readonly<DeletionHorizonLimits>): number {
  const seconds = LIMIT_NAMES.reduce((sum, name) => sum + limits[name], 0);
  return assertDurationMs(seconds * 1000, "The sum of the deletion limits");
}

function assertDurationMs(value: number, name: string): number {
  return assertWholeMs(value, `${name} is not a usable number of milliseconds`);
}

function assertWholeMs(value: number, message: string): number {
  if (!Number.isSafeInteger(value) || value < 0 || value > MAX_TIMESTAMP_MS) throw new Error(message);
  return value;
}
