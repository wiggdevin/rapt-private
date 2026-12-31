import { describe, expect, it } from "vitest";
import {
  assertTimestampMs,
  deadlineAfter,
  DEFAULT_DELETION_HORIZON_LIMITS,
  effectiveHorizonMs,
  grantSettledAtMs,
  MAX_DELETION_LIMITS_SUM_SECONDS,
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
    const limits = { ...DEFAULT_DELETION_HORIZON_LIMITS, maxJobRuntimeSeconds: half };
    expect(() => minimumDeletionHorizonMs(limits)).not.toThrow();
    expect(() => minimumDeletionHorizonMs({ ...limits, maxUploadTransferSeconds: half })).toThrow(
      "The sum of the deletion limits",
    );
  });

  it("allows a sum of one year for a new grant, and can still read a stored one with more", () => {
    expect(MAX_DELETION_LIMITS_SUM_SECONDS).toBe(31_536_000);
    // The other four add up to 760 seconds.
    expect(minimumDeletionHorizonMs(resolveHorizonLimits({ maxJobRuntimeSeconds: 31_535_240 }))).toBe(31_536_000_000);
    expect(() => resolveHorizonLimits({ maxJobRuntimeSeconds: 31_535_241 })).toThrow("above one year");
    const limits = { ...DEFAULT_DELETION_HORIZON_LIMITS, maxJobRuntimeSeconds: 31_535_241 };
    expect(grantSettledAtMs(0, { expiresAtMs: 0, limits })).toBe(31_536_001_000);
  });

  describe("every function that takes limits", () => {
    const functions = {
      resolveHorizonLimits: (limits: DeletionHorizonLimits) => minimumDeletionHorizonMs(resolveHorizonLimits(limits)),
      minimumDeletionHorizonMs: (limits: DeletionHorizonLimits) => minimumDeletionHorizonMs(limits),
      effectiveHorizonMs: (limits: DeletionHorizonLimits) => effectiveHorizonMs(limits),
    };
    class OneHourLinks {
      maxJobRuntimeSeconds = 900;
      maxUploadTransferSeconds = 600;
      clockSkewSeconds = 30;
      transactionDelaySeconds = 10;
      get maxTokenLifeSeconds() {
        return 3_600;
      }
    }
    const hidden = { value: 3_600, enumerable: false };
    const withName = (name: string, limits: object) => Object.defineProperty(limits, name, { value: 1, enumerable: false });

    describe.each(Object.entries(functions))("%s", (_, minimumOf) => {
      it.each([
        ["a getter of a class", new OneHourLinks()],
        ["a value that is not enumerable", Object.defineProperty({ ...DEFAULT_DELETION_HORIZON_LIMITS }, "maxTokenLifeSeconds", hidden)],
        ["an inherited value", Object.create({ ...DEFAULT_DELETION_HORIZON_LIMITS, maxTokenLifeSeconds: 3_600 })],
      ])("counts %s", (_kind, limits: DeletionHorizonLimits) => {
        expect(minimumOf(limits)).toBe(5_140_000);
      });

      it("reads every limit once, so a value cannot change after the check", () => {
        const reads: PropertyKey[] = [];
        const limits = new Proxy({ ...DEFAULT_DELETION_HORIZON_LIMITS }, {
          get: (target, name) => {
            reads.push(name);
            return Reflect.get(target, name);
          },
        });
        expect(minimumOf(limits)).toBe(1_660_000);
        expect(reads.sort()).toEqual([...NAMES].sort());
      });

      it("counts a value that the object gives but does not admit to having, and reads it once", () => {
        const plain = { ...DEFAULT_DELETION_HORIZON_LIMITS, maxTokenLifeSeconds: 3_600 };
        const reads: PropertyKey[] = [];
        const hiding = new Proxy(plain, {
          has: (target, name) => name !== "maxTokenLifeSeconds" && Reflect.has(target, name),
          get: (target, name) => {
            reads.push(name);
            return Reflect.get(target, name);
          },
        });
        expect(minimumOf(hiding)).toBe(minimumOf(plain));
        expect(reads.sort()).toEqual([...NAMES].sort());
      });

      it.each([
        ["misspelled", { ...DEFAULT_DELETION_HORIZON_LIMITS, maxJobRuntimeSecond: 1_800 }],
        ["misspelled and not enumerable", withName("maxJobRuntimeSecond", { ...DEFAULT_DELETION_HORIZON_LIMITS })],
        ["misspelled and inherited", Object.create(withName("maxJobRuntimeSecond", { ...DEFAULT_DELETION_HORIZON_LIMITS }))],
        ["also a name of every object", withName("toString", { ...DEFAULT_DELETION_HORIZON_LIMITS })],
      ])("refuses a name that is %s", (_kind, limits: DeletionHorizonLimits) => {
        expect(() => minimumOf(limits)).toThrow("Unknown deletion limit");
      });
    });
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

  it("is compared with the minimum of the limits it is given with, not with the default minimum", () => {
    const longer = resolveHorizonLimits({ maxJobRuntimeSeconds: 1_800 });
    const shorter = resolveHorizonLimits({ maxJobRuntimeSeconds: 0 });
    expect(effectiveHorizonMs(longer, 1_660_001)).toBe(2_560_000);
    expect(effectiveHorizonMs(shorter, 800_000)).toBe(800_000);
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
