import { setTimeout as sleep } from "node:timers/promises";
import { expect, it } from "vitest";
import { clientAddressFromHeader, ServerConfigError, serverConfigFromEnv } from "../../src/server/config.js";
import { formatDrainError, runDrainLoop } from "../../src/server/worker.js";
import { DrainIncompleteError } from "../../src/stripe/index.js";
import { environment } from "./support.js";

it("parses trusted proxy headers and drain interval safely", () => {
  const env = environment();
  expect(serverConfigFromEnv(env).trustedProxyHeader).toBeUndefined();
  expect(serverConfigFromEnv(env).drainIntervalMs).toBe(2000);
  expect(serverConfigFromEnv({ ...env, TRUSTED_PROXY_HEADER: "X-Forwarded-For", STRIPE_DRAIN_INTERVAL_MS: "500" }))
    .toMatchObject({ trustedProxyHeader: "x-forwarded-for", drainIntervalMs: 500 });
  expect(() => serverConfigFromEnv({ ...env, TRUSTED_PROXY_HEADER: "x-real-ip" })).toThrow(ServerConfigError);
  expect(() => serverConfigFromEnv({ ...env, STRIPE_DRAIN_INTERVAL_MS: "50" })).toThrow(ServerConfigError);
  expect(() => serverConfigFromEnv({ ...env, RESEND_WEBHOOK_SECRET: "bad" })).toThrow(ServerConfigError);
  expect(() => serverConfigFromEnv({ ...env, R2_BUCKET_MEDIA: "" })).toThrow(ServerConfigError);

  expect(clientAddressFromHeader(undefined)).toBeUndefined();
  const xff = clientAddressFromHeader("x-forwarded-for")!;
  expect(xff(new Request("https://example.test", { headers: { "x-forwarded-for": "1.2.3.4, 198.51.100.7" } }))).toBe("198.51.100.7");
  expect(xff(new Request("https://example.test"))).toBeNull();
  const cf = clientAddressFromHeader("cf-connecting-ip")!;
  expect(cf(new Request("https://example.test", { headers: { "cf-connecting-ip": "198.51.100.8" } }))).toBe("198.51.100.8");
  expect(cf(new Request("https://example.test", { headers: { "cf-connecting-ip": "1.2.3.4, 5.6.7.8" } }))).toBeNull();
});

it("overlaps bounded drains while a prior drain is busy and stops promptly on abort", async () => {
  const controller = new AbortController();
  let inFlight = 0;
  let peak = 0;
  let calls = 0;
  const reports: number[] = [];
  const errors: Record<string, unknown>[] = [];
  const loop = runDrainLoop({
    intervalMs: 15,
    maxInFlight: 2,
    signal: controller.signal,
    drain: async () => {
      calls++;
      inFlight++;
      peak = Math.max(peak, inFlight);
      try {
        if (calls === 1) {
          await sleep(60);
          throw new DrainIncompleteError(
            { processed: 2, retried: 1, leaseLost: 0, needsReview: [], stuck: [] },
            "port_failed",
          );
        }
        await sleep(10);
        return { processed: 1, retried: 0, leaseLost: 0, needsReview: [], stuck: [] };
      } finally {
        inFlight--;
      }
    },
    onReport: (r) => reports.push(r.processed),
    onError: (e) => errors.push(formatDrainError(e)),
  });
  await sleep(80);
  controller.abort();
  await loop;
  expect(peak).toBe(2);
  expect(reports.length).toBeGreaterThanOrEqual(1);
  expect(errors).toEqual([{
    event: "stripe_drain_incomplete",
    code: "port_failed",
    processed: 2,
    retried: 1,
    leaseLost: 0,
    needsReview: 0,
    stuck: 0,
  }]);
});
