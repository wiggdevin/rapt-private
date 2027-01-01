import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHealthServer } from "../../src/worker/index.js";
import { describeError } from "../../src/worker/jobs.js";
import { JobFailure, JobRunner, type Job, type JobFacts } from "../../src/worker/runner.js";

const SECOND = 1_000;
const MINUTE = 60 * SECOND;

describe("job runner", () => {
  beforeEach(() => void vi.useFakeTimers({ now: new Date("2027-01-20T12:00:00Z") }));
  afterEach(() => void vi.useRealTimers());

  const job = (name: string, run: Job["run"], everyMs = 5 * SECOND): Job => ({ name, everyMs, overdueAfterMs: 2 * MINUTE, run });
  function open(...jobs: Job[]) {
    const lines: JobFacts[] = [];
    const runner = new JobRunner(jobs, (line) => lines.push(line), describeError);
    runner.start();
    return { runner, lines };
  }
  const never = () => new Promise<null>(() => undefined);

  it("runs every job at once and then from start to start, and logs only what happened", async () => {
    const starts: number[] = [];
    const t0 = Date.now();
    const { runner, lines } = open(job("a", async () => {
      starts.push(Date.now() - t0);
      await vi.advanceTimersByTimeAsync(0);
      return starts.length === 2 ? { processed: 1 } : null;
    }));
    await vi.advanceTimersByTimeAsync(11 * SECOND);
    expect(starts).toEqual([0, 5 * SECOND, 10 * SECOND]);
    expect(lines).toEqual([{ job: "a", ok: true, processed: 1 }]);
    expect(await runner.stop(1)).toBe(true);
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(starts).toHaveLength(3);
  });

  it("never overlaps a job with itself, and follows a slow run at once", async () => {
    let [running, most] = [0, 0];
    const starts: number[] = [];
    const t0 = Date.now();
    open(job("slow", async () => {
      starts.push(Date.now() - t0);
      most = Math.max(most, ++running);
      await new Promise((resolve) => setTimeout(resolve, 12 * SECOND));
      running -= 1;
      return null;
    }));
    await vi.advanceTimersByTimeAsync(30 * SECOND);
    expect(most).toBe(1);
    // A timer of 0 ms takes one.
    expect(starts).toEqual([0, 12 * SECOND + 1, 24 * SECOND + 2]);
  });

  it("keeps the other jobs going beside one that hangs and one that fails, and says which are overdue", async () => {
    let good = 0;
    const { runner } = open(
      job("hangs", never), job("good", async () => { good += 1; return null; }),
      job("fails", () => { throw new Error("buyer@example.test"); }),
    );
    expect(runner.health().ok).toBe(true);
    await vi.advanceTimersByTimeAsync(2 * MINUTE + SECOND);
    expect(good).toBe(25);
    expect(runner.health()).toMatchObject({ ok: false, jobs: {
      hangs: { overdue: true, running: true, lastSuccessAt: null }, good: { overdue: false, running: false, failuresInARow: 0 },
      fails: { overdue: true, lastSuccessAt: null },
    } });
  });

  it("tries a failed job again later and later, and returns to its rhythm after a good run", async () => {
    const t0 = Date.now();
    const starts: number[] = [];
    const { lines } = open(job("hourly", async () => {
      starts.push((Date.now() - t0) / MINUTE);
      if (starts.length <= 3) throw new JobFailure({ failure: "stripe_unavailable" });
      return null;
    }, 60 * MINUTE));
    await vi.advanceTimersByTimeAsync(70 * MINUTE);
    expect(starts).toEqual([0, 1, 3, 7, 67]);
    expect(lines.map(({ failuresInARow }) => failuresInARow)).toEqual([1, 2, 3]);
    expect(lines[0]).toEqual({ job: "hourly", ok: false, failuresInARow: 1, stopping: false, failure: "stripe_unavailable" });
  });

  it("waits after a failed run that took longer than its rhythm", async () => {
    const starts: number[] = [];
    const t0 = Date.now();
    open(job("slow", async () => {
      starts.push((Date.now() - t0) / SECOND);
      await new Promise((resolve) => setTimeout(resolve, 12 * SECOND));
      throw new Error();
    }));
    await vi.advanceTimersByTimeAsync(60 * SECOND);
    expect(starts).toEqual([0, 17, 39]);
  });

  it("never waits longer than a minute for a job that runs every few seconds", async () => {
    const starts: number[] = [];
    open(job("quick", async () => { starts.push(Date.now()); throw new Error(); }));
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    const gaps = starts.slice(1).map((at, index) => (at - starts[index]!) / SECOND);
    expect(gaps.slice(0, 6)).toEqual([5, 10, 20, 40, 60, 60]);
  });

  it("logs no message of an unknown error, and goes on if the log fails", async () => {
    const { lines } = open(job("a", async () => { throw new Error("buyer@example.test"); }));
    await vi.advanceTimersByTimeAsync(0);
    expect(lines).toEqual([{ job: "a", ok: false, failuresInARow: 1, stopping: false, failure: "port_failed" }]);
    let runs = 0;
    new JobRunner([job("b", async () => { runs += 1; return { n: 1 }; })], () => { throw new Error(); }, describeError).start();
    await vi.advanceTimersByTimeAsync(6 * SECOND);
    expect(runs).toBe(2);
  });

  it("goes by a clock that nobody can set", async () => {
    let good = 0;
    let fine = true;
    const { runner } = open(job("a", async () => { if (!fine) throw new Error(); good += 1; return null; }));
    await vi.advanceTimersByTimeAsync(SECOND);
    vi.setSystemTime(new Date("2027-01-19T12:00:00Z"));
    await vi.advanceTimersByTimeAsync(5 * SECOND);
    expect(good).toBe(2);
    fine = false;
    vi.setSystemTime(new Date("2027-01-18T12:00:00Z"));
    await vi.advanceTimersByTimeAsync(2 * MINUTE + 10 * SECOND);
    expect(runner.health()).toMatchObject({ ok: false, jobs: { a: { overdue: true, lastSuccessAt: "2027-01-19T12:00:04.000Z" } } });
    fine = true;
    vi.setSystemTime(new Date("2027-02-20T12:00:00Z"));
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(runner.health().ok).toBe(true);
  });

  it("starts nothing after it was told to stop, and waits for a job that stops it itself", async () => {
    let runs = 0;
    const early = new JobRunner([job("a", async () => { runs += 1; return null; })], () => undefined, describeError);
    expect(await early.stop(SECOND)).toBe(true);
    expect(() => early.start()).toThrow("already stopped");
    let stopped: Promise<boolean> | undefined;
    const own: JobRunner = new JobRunner([
      job("stops", () => { stopped = own.stop(SECOND); return never(); }), job("after", async () => { runs += 1; return null; }),
    ], () => undefined, describeError);
    own.start();
    await vi.advanceTimersByTimeAsync(SECOND);
    expect(await stopped).toBe(false);
    expect(runs).toBe(0);
  });

  it("tells running jobs to stop, waits for them, and gives up after the grace period", async () => {
    const { runner } = open(job("polite", (signal) => new Promise((resolve) => signal.addEventListener("abort", () => resolve(null)))));
    expect(await runner.stop(SECOND)).toBe(true);
    expect(runner.health().ok).toBe(false);
    const stuck = open(job("hangs", never)).runner.stop(SECOND);
    await vi.advanceTimersByTimeAsync(SECOND);
    expect(await stuck).toBe(false);
  });
});

it("answers the health of the jobs and nothing else", async () => {
  let ok = true;
  const server = createHealthServer({ health: () => ({ ok, jobs: {} }) });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const { port } = server.address() as { port: number };
    const ask = async (path: string, method = "GET") => (await fetch(`http://127.0.0.1:${port}${path}`, { method })).status;
    expect(await ask("/health")).toBe(200);
    ok = false;
    expect(await ask("/health")).toBe(503);
    expect([await ask("/"), await ask("/health", "POST")]).toEqual([404, 404]);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
