export type JobFacts = Readonly<Record<string, unknown>>;

export interface Job {
  readonly name: string;
  /** From the start of one good run to the start of the next. A run that takes longer is followed at once. */
  readonly everyMs: number;
  /** Without a good run for this long, the job is overdue and the worker is unhealthy. */
  readonly overdueAfterMs: number;
  /**
   * Stops early when the signal fires. What it returns is logged, null if nothing happened. It throws
   * if the run was not good: a `JobFailure` with what may be logged, or anything else.
   */
  run(signal: AbortSignal): Promise<JobFacts | null>;
}

/** A run that was not good, with facts that are safe to log: ids, counts and fixed codes. */
export class JobFailure extends Error {
  override readonly name = "JobFailure";
  constructor(readonly facts: JobFacts) {
    super("The job did not finish");
  }
}

export interface JobHealth {
  overdue: boolean;
  running: boolean;
  /** Null until the first good run since the worker started. */
  lastSuccessAt: string | null;
  failuresInARow: number;
}

export type WorkerLog = (line: JobFacts) => void;

const FIRST_RETRY_MS = 60_000;

/** Starts soon after the first failure, then half as often each time, down to the job's own rhythm. */
function waitMs(everyMs: number, failuresInARow: number): number {
  if (failuresInARow === 0) return everyMs;
  const first = Math.min(everyMs, FIRST_RETRY_MS);
  return Math.min(first * 2 ** Math.min(failuresInARow - 1, 20), Math.max(everyMs, FIRST_RETRY_MS));
}

interface State {
  job: Job;
  timer: NodeJS.Timeout | undefined;
  running: Promise<void> | null;
  /** On the steady clock. */
  lastSuccessMs: number | null;
  lastSuccessAt: string | null;
  failuresInARow: number;
}

/** Milliseconds on a clock that nobody can set. The other one is only for what people read. */
const steadyMs = (): number => performance.now();

/**
 * Runs each job on its own clock. A job never overlaps itself, and one that fails or hangs does not
 * hold up the others.
 */
export class JobRunner {
  private readonly states: State[];
  private readonly stopping = new AbortController();
  private startedMs: number | null = null;

  constructor(
    jobs: readonly Job[],
    private readonly log: WorkerLog,
    /** Turns what a job threw into facts that are safe to log. */
    private readonly describeError: (error: unknown) => JobFacts,
  ) {
    if (new Set(jobs.map(({ name }) => name)).size !== jobs.length) throw new Error("Two jobs have the same name");
    this.states = jobs.map((job) => ({ job, timer: undefined, running: null, lastSuccessMs: null, lastSuccessAt: null, failuresInARow: 0 }));
  }

  /** Every job runs at once, then in its own rhythm. */
  start(): void {
    if (this.startedMs !== null) throw new Error("The worker was already started");
    if (this.stopping.signal.aborted) throw new Error("The worker was already stopped");
    this.startedMs = steadyMs();
    for (const state of this.states) this.begin(state);
  }

  /** Starts nothing more and waits for what is running. False if something still ran after the grace period. */
  async stop(graceMs: number): Promise<boolean> {
    this.stopping.abort();
    for (const { timer } of this.states) clearTimeout(timer);
    const running = Promise.all(this.states.map((state) => state.running));
    let timer: NodeJS.Timeout | undefined;
    const tooLong = new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), graceMs);
    });
    try {
      return await Promise.race([running.then(() => true), tooLong]);
    } finally {
      clearTimeout(timer);
    }
  }

  health(): { ok: boolean; jobs: Record<string, JobHealth> } {
    const now = steadyMs();
    const jobs = this.states.map(({ job, running, lastSuccessMs, lastSuccessAt, failuresInARow }): [string, JobHealth] => [job.name, {
      overdue: now - (lastSuccessMs ?? this.startedMs ?? now) > job.overdueAfterMs,
      running: running !== null,
      lastSuccessAt,
      failuresInARow,
    }]);
    const ok = this.startedMs !== null && !this.stopping.signal.aborted && jobs.every(([, { overdue }]) => !overdue);
    return { ok, jobs: Object.fromEntries(jobs) };
  }

  private begin(state: State): void {
    if (this.stopping.signal.aborted) return;
    const startedMs = steadyMs();
    // Before the job begins, because it may stop the worker itself, and that has to wait for it.
    let ended = (): void => undefined;
    state.running = new Promise((resolve) => (ended = resolve));
    void this.runOnce(state).then(() => {
      state.running = null;
      ended();
      if (this.stopping.signal.aborted) return;
      // After a failure from its end, or a run that fails slowly would be followed by the next without a pause.
      const from = state.failuresInARow === 0 ? startedMs : steadyMs();
      const next = from + waitMs(state.job.everyMs, state.failuresInARow);
      state.timer = setTimeout(() => this.begin(state), Math.max(0, next - steadyMs()));
    });
  }

  /** Never throws, or one job could end the process. */
  private async runOnce(state: State): Promise<void> {
    const { job } = state;
    const { signal } = this.stopping;
    try {
      const facts = await job.run(signal);
      state.failuresInARow = 0;
      state.lastSuccessMs = steadyMs();
      state.lastSuccessAt = new Date().toISOString();
      if (facts) this.write({ job: job.name, ok: true, ...facts });
    } catch (error) {
      state.failuresInARow += 1;
      const facts = error instanceof JobFailure ? error.facts : this.describeError(error);
      this.write({ job: job.name, ok: false, failuresInARow: state.failuresInARow, stopping: signal.aborted, ...facts });
    }
  }

  private write(line: JobFacts): void {
    try {
      this.log(line);
    } catch {
      // Work goes on without its log.
    }
  }
}
