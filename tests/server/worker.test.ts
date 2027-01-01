import { expect, it } from "vitest";
import { clientAddressFromHeader, ServerConfigError, serverConfigFromEnv } from "../../src/server/config.js";
import { runDrainLoop } from "../../src/server/worker.js";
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

it("drains repeatedly, survives errors, and stops cleanly on abort", async () => {
  const controller = new AbortController();
  let calls = 0;
  const reports: number[] = [];
  const errors: string[] = [];
  await runDrainLoop({
    intervalMs: 10,
    signal: controller.signal,
    drain: async () => {
      calls++;
      if (calls === 1) throw new Error("transient");
      if (calls === 2) controller.abort();
      return { processed: 1, retried: 0, leaseLost: 0, needsReview: [], stuck: [] };
    },
    onReport: (r) => reports.push(r.processed),
    onError: (e) => errors.push(e instanceof Error ? e.message : "unknown"),
  });
  expect(calls).toBe(2);
  expect(errors).toEqual(["transient"]);
  expect(reports).toEqual([1]);
});
