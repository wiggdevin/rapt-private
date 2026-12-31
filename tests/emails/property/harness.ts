/**
 * A small property-testing harness with seeded generation and shrinking, so the
 * suite needs no new dependency.
 *
 * A generator draws whole numbers from a `Source`. Every number is recorded, so
 * a failing case can be replayed and made smaller by editing the record. Write
 * generators so that drawing 0 gives the simplest value.
 *
 * Runs are deterministic. To explore further:
 *   RAPT_PROPERTY_SEED=7 RAPT_PROPERTY_SCALE=10 npx vitest run tests/emails/property
 */

export class Source {
  readonly trace: number[] = [];

  constructor(private readonly draw: (max: number, index: number) => number) {}

  /** A whole number from 0 to `max`, both included. */
  int(max: number): number {
    const value = this.draw(max, this.trace.length);
    this.trace.push(value);
    return value;
  }

  between(min: number, max: number): number {
    return min + this.int(max - min);
  }

  bool(): boolean {
    return this.int(1) === 1;
  }

  /** True about one time in `n`. */
  rarely(n: number): boolean {
    return this.int(n - 1) === n - 1;
  }

  pick<T>(items: readonly T[]): T {
    return items[this.int(items.length - 1)] as T;
  }

  optional<T>(make: () => T): T | undefined {
    return this.bool() ? make() : undefined;
  }

  /** Between `min` and `max` values. Each extra one has its own "go on" draw, so shrinking can drop it. */
  list<T>(min: number, max: number, make: () => T): T[] {
    const out: T[] = [];
    while (out.length < max && (out.length < min || this.int(3) > 0)) out.push(make());
    return out;
  }

  /** A string built from whole pieces. */
  string(pieces: readonly string[], min: number, max: number): string {
    return this.list(min, max, () => this.pick(pieces)).join("");
  }
}

export type Gen<T> = (source: Source) => T;

const DEFAULT_SEED = 20261231;
const SHRINK_BUDGET = 3000;

function envInteger(name: string): number | undefined {
  const value = Number(process.env[name]);
  return Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

/** Multiplies every property's case count. */
export const SCALE = envInteger("RAPT_PROPERTY_SCALE") ?? 1;

/** Options for a `describe` that holds properties: more cases need more time. */
export const SUITE = { timeout: 60_000 * SCALE };

/** mulberry32: a tiny seeded generator. Not for anything but tests. */
function prng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** JSON with every non-printing or non-ASCII character spelled out, so nothing hides in a report. */
export function show(value: unknown): string {
  return String(JSON.stringify(value)).replace(
    /[^\x20-\x7e]/gu,
    (ch) => `\\u{${(ch.codePointAt(0) ?? 0).toString(16)}}`,
  );
}

interface Failure<T> {
  value: T;
  trace: number[];
  error: Error;
}

function attempt<T>(gen: Gen<T>, property: (value: T) => void, source: Source): Failure<T> | null {
  const value = gen(source);
  try {
    property(value);
    return null;
  } catch (error) {
    return { value, trace: [...source.trace], error: error instanceof Error ? error : new Error(String(error)) };
  }
}

/** Shorter is smaller, then lower at the first difference. This order makes shrinking terminate. */
function smaller(a: readonly number[], b: readonly number[]): boolean {
  if (a.length !== b.length) return a.length < b.length;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return (a[i] as number) < (b[i] as number);
  return false;
}

function shrink<T>(gen: Gen<T>, property: (value: T) => void, first: Failure<T>): Failure<T> {
  let best = first;
  let budget = SHRINK_BUDGET;
  const tryTrace = (trace: readonly number[]): boolean => {
    if (budget-- <= 0) return false;
    const failure = attempt(gen, property, new Source((max, i) => Math.min(trace[i] ?? 0, max)));
    if (failure === null || !smaller(failure.trace, best.trace)) return false;
    best = failure;
    return true;
  };

  let improved = true;
  while (improved && budget > 0) {
    improved = false;
    for (const size of [32, 16, 8, 4, 2, 1]) {
      for (let start = best.trace.length - size; start >= 0; start--) {
        const trace = best.trace;
        if (tryTrace([...trace.slice(0, start), ...trace.slice(start + size)])) improved = true;
      }
    }
    // Then lower each draw as far as it will go, by halving the gap.
    for (let i = 0; i < best.trace.length; i++) {
      let low = 0;
      let high = best.trace[i] ?? 0;
      while (low < high && i < best.trace.length && budget > 0) {
        const middle = Math.floor((low + high) / 2);
        const trace = [...best.trace];
        trace[i] = middle;
        if (tryTrace(trace)) {
          improved = true;
          high = middle;
        } else low = middle + 1;
      }
    }
  }
  return best;
}

/** Runs `property` over generated values. It fails by throwing, and the smallest failing value is reported. */
export function forAll<T>(gen: Gen<T>, property: (value: T) => void, runs = 1000): void {
  const seed = envInteger("RAPT_PROPERTY_SEED") ?? DEFAULT_SEED;
  const total = runs * SCALE;
  const random = prng(seed);
  for (let run = 0; run < total; run++) {
    const failure = attempt(gen, property, new Source((max) => Math.floor(random() * (max + 1))));
    if (failure === null) continue;
    const smallest = shrink(gen, property, failure);
    throw new Error(
      `Property failed (seed ${seed}, run ${run}).\n` +
        `Smallest failing value: ${show(smallest.value)}\n${smallest.error.message}`,
    );
  }
}
