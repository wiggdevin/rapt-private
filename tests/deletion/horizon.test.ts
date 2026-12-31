import { describe, expect, it } from "vitest";
import {
  assertTimestampMs,
  deadlineAfter,
  DEFAULT_DELETION_HORIZON_LIMITS,
  effectiveHorizonMs,
  MAX_TIMESTAMP_MS,
  minimumDeletionHorizonMs,
  resolveHorizonLimits,
  type DeletionHorizonLimits,
} from "../../src/deletion/horizon.js";

const NAMES = [
  "maxTokenLifeSeconds",
  "maxJobRuntimeSeconds",
  "maxUploadTransferSeconds",
  "clockSkewSeconds",
  "transactionDelaySeconds",
] as const satisfies ReadonlyArray<keyof DeletionHorizonLimits>;

const UNUSABLE = [NaN, Infinity, -Infinity, -1, 0.5, Number.MAX_SAFE_INTEGER, Number.MAX_VALUE, "60", null, undefined];

describe("deletion limits", () => {
  it("has exactly these defaults, 1,660 seconds together", () => {
    // Literal numbers on purpose. Compared with the constant itself, a changed default would pass.
    expect(DEFAULT_DELETION_HORIZON_LIMITS).toEqual({
      maxTokenLifeSeconds: 120,
      maxJobRuntimeSeconds: 900,
      maxUploadTransferSeconds: 600,
      clockSkewSeconds: 30,
      transactionDelaySeconds: 10,
    });
    expect(resolveHorizonLimits()).toEqual(DEFAULT_DELETION_HORIZON_LIMITS);
    expect(minimumDeletionHorizonMs(resolveHorizonLimits())).toBe(1_660_000);
    expect(effectiveHorizonMs(resolveHorizonLimits())).toBe(1_660_000);
  });

  it("adds up all five limits", () => {
    const limits = resolveHorizonLimits({
      maxTokenLifeSeconds: 1,
      maxJobRuntimeSeconds: 20,
      maxUploadTransferSeconds: 300,
      clockSkewSeconds: 4_000,
      transactionDelaySeconds: 50_000,
    });
    expect(minimumDeletionHorizonMs(limits)).toBe(54_321_000);
  });

  it("keeps the default of every limit that is not given", () => {
    expect(resolveHorizonLimits({ maxJobRuntimeSeconds: 60 })).toEqual({
      ...DEFAULT_DELETION_HORIZON_LIMITS,
      maxJobRuntimeSeconds: 60,
    });
  });

  it("cannot be changed after it was checked, neither the defaults nor a resolved object", () => {
    const given = { maxJobRuntimeSeconds: 60 };
    const resolved = resolveHorizonLimits(given);
    given.maxJobRuntimeSeconds = 1;
    expect(resolved.maxJobRuntimeSeconds).toBe(60);
    expect(() => Object.assign(resolved, { maxJobRuntimeSeconds: 1 })).toThrow(TypeError);
    expect(() => Object.assign(DEFAULT_DELETION_HORIZON_LIMITS, { maxJobRuntimeSeconds: 1 })).toThrow(TypeError);
  });

  describe.each(NAMES)("%s", (name) => {
    it.each(UNUSABLE)("refuses %s", (value) => {
      const limits = { [name]: value } as Partial<DeletionHorizonLimits>;
      expect(() => resolveHorizonLimits(limits)).toThrow();
      expect(() => effectiveHorizonMs({ ...DEFAULT_DELETION_HORIZON_LIMITS, ...limits })).toThrow();
    });

    const mayBeZero = name === "maxJobRuntimeSeconds" || name === "clockSkewSeconds";
    it(mayBeZero ? "may be zero" : "refuses zero", () => {
      const resolve = () => resolveHorizonLimits({ [name]: 0 });
      if (mayBeZero) expect(resolve()[name]).toBe(0);
      else expect(resolve).toThrow(`${name} must be a whole number of seconds, at least 1`);
    });
  });

  it("refuses limits that are fine one by one but too large together", () => {
    const half = Math.ceil(MAX_TIMESTAMP_MS / 2000);
    expect(() => resolveHorizonLimits({ maxJobRuntimeSeconds: half })).not.toThrow();
    expect(() => resolveHorizonLimits({ maxJobRuntimeSeconds: half, maxUploadTransferSeconds: half })).toThrow(
      "The sum of the deletion limits",
    );
  });

  it("refuses a limit it does not know, so a misspelled one is not silently ignored", () => {
    const misspelled = { maxJobRuntimeSecond: 1_800 } as Partial<DeletionHorizonLimits>;
    expect(() => resolveHorizonLimits(misspelled)).toThrow("Unknown deletion limit maxJobRuntimeSecond");
  });
});

describe("a configured horizon", () => {
  const limits = resolveHorizonLimits();

  it.each([
    [1, 1_660_000],
    [1_659_999, 1_660_000],
    [1_660_000, 1_660_000],
    [1_660_001, 1_660_001],
  ])("of %i ms gives %i ms: it can only lengthen the minimum", (configuredMs, expected) => {
    expect(effectiveHorizonMs(limits, configuredMs)).toBe(expected);
  });

  it.each([0, ...UNUSABLE.filter((value) => value !== undefined)])("of %s is refused", (configuredMs) => {
    expect(() => effectiveHorizonMs(limits, configuredMs as number)).toThrow("The configured horizon");
  });
});

describe("timestamps and deadlines", () => {
  const start = Date.UTC(2027, 0, 20);

  it("adds a duration to a start time", () => {
    expect(deadlineAfter(start, 1_660_000)).toBe(start + 1_660_000);
    expect(deadlineAfter(0, 0)).toBe(0);
  });

  it("ends with the last date that has a plain ISO form", () => {
    expect(new Date(MAX_TIMESTAMP_MS).toISOString()).toBe("9999-12-31T23:59:59.999Z");
    expect(new Date(MAX_TIMESTAMP_MS + 1).toISOString()).toBe("+010000-01-01T00:00:00.000Z");
    expect(assertTimestampMs(MAX_TIMESTAMP_MS, "now")).toBe(MAX_TIMESTAMP_MS);
    expect(() => assertTimestampMs(MAX_TIMESTAMP_MS + 1, "now")).toThrow("now is not a usable timestamp");
    expect(deadlineAfter(MAX_TIMESTAMP_MS - 1, 1)).toBe(MAX_TIMESTAMP_MS);
    expect(() => deadlineAfter(MAX_TIMESTAMP_MS, 1)).toThrow("The deadline");
  });

  it.each(UNUSABLE)("refuses %s as a start time and as a duration", (value) => {
    expect(() => assertTimestampMs(value as number, "now")).toThrow("now is not a usable timestamp");
    expect(() => deadlineAfter(value as number, 1)).toThrow("The start time");
    expect(() => deadlineAfter(start, value as number)).toThrow("The duration");
  });

  it("refuses the time of an invalid date", () => {
    expect(() => deadlineAfter(new Date("not a date").getTime(), 1_000)).toThrow("The start time");
  });
});
