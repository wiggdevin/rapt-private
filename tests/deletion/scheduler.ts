/**
 * Runs concurrent operations in every possible order of their port calls.
 *
 * Each operation reaches the ports through its own gate. A gated call waits until the scheduler picks its operation,
 * and then runs to the next gated call. The scheduler replays the scenario once for each different sequence of picks.
 * No timers: an operation is either waiting at a gate or finished.
 */
export type Gate = <T extends object>(target: T, methods?: ReadonlyArray<keyof T>) => T;

export interface Scenario {
  operations: ReadonlyArray<(gate: Gate) => Promise<unknown>>;
  /** `trace` lists the gated calls in the order they ran, as `<operation index>:<method>`. */
  verify(outcome: { results: PromiseSettledResult<unknown>[]; trace: string[] }): Promise<void>;
}

export async function everyInterleaving(setUp: () => Promise<Scenario>): Promise<number> {
  let picks: number[] | null = [];
  let runs = 0;
  while (picks) {
    const { taken, choices, trace, failure } = await runOnce(setUp, picks);
    runs += 1;
    if (failure) throw new Error(`Broken in the order ${trace.join(" ")}`, { cause: failure.error });
    picks = nextPicks(taken, choices);
  }
  return runs;
}

function nextPicks(taken: number[], choices: number[]): number[] | null {
  for (let i = taken.length - 1; i >= 0; i--) {
    if (taken[i]! + 1 < choices[i]!) return [...taken.slice(0, i), taken[i]! + 1];
  }
  return null;
}

async function runOnce(setUp: () => Promise<Scenario>, picks: number[]) {
  const scenario = await setUp();
  const trace: string[] = [];
  const operations = scenario.operations.map((start, index) => new GatedOperation(start, index, trace));
  // One after the other, so the way to the first gate is deterministic too.
  for (const operation of operations) await operation.begin();

  const taken: number[] = [];
  const choices: number[] = [];
  for (;;) {
    const waiting = operations.filter((operation) => operation.isWaiting);
    if (waiting.length === 0) break;
    const pick = picks[taken.length] ?? 0;
    taken.push(pick);
    choices.push(waiting.length);
    await waiting[pick]!.step();
  }
  const results = await Promise.allSettled(operations.map((operation) => operation.result));
  try {
    await scenario.verify({ results, trace });
    return { taken, choices, trace };
  } catch (error) {
    return { taken, choices, trace, failure: { error } };
  }
}

class GatedOperation {
  result: Promise<unknown> = Promise.resolve();
  private proceed: (() => void) | null = null;
  private pause: () => void = () => {};

  constructor(
    private readonly start: (gate: Gate) => Promise<unknown>,
    private readonly index: number,
    private readonly trace: string[],
  ) {}

  get isWaiting(): boolean {
    return this.proceed !== null;
  }

  begin(): Promise<void> {
    const paused = this.nextPause();
    this.result = this.start(this.gate);
    this.result.then(
      () => this.pause(),
      () => this.pause(),
    );
    return paused;
  }

  step(): Promise<void> {
    const proceed = this.proceed!;
    this.proceed = null;
    const paused = this.nextPause();
    proceed();
    return paused;
  }

  private nextPause(): Promise<void> {
    return new Promise((resolve) => (this.pause = resolve));
  }

  private readonly gate: Gate = (target, methods) =>
    new Proxy(target, {
      get: (_, property) => {
        const value: unknown = Reflect.get(target, property);
        if (typeof value !== "function") return value;
        if (methods && !methods.includes(property as keyof typeof target)) return value.bind(target);
        return async (...args: unknown[]) => {
          await new Promise<void>((resolve) => {
            this.proceed = resolve;
            this.pause();
          });
          this.trace.push(`${this.index}:${String(property)}`);
          return value.apply(target, args);
        };
      },
    });
}
