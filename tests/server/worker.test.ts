import { setTimeout as sleep } from "node:timers/promises";
import { expect, it } from "vitest";
import { clientAddressFromHeader, ServerConfigError, serverConfigFromEnv } from "../../src/server/config.js";
import { formatDrainError, runDrainLoop, runWorkerLoops } from "../../src/server/worker.js";
import { DrainIncompleteError, StripeInboxProcessor, type ClaimedEvent, type WebhookInbox } from "../../src/stripe/index.js";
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

const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
};

it("keeps polling restricting lane while all full-drain slots are occupied on standard work", async () => {
  const controller = new AbortController();
  const releaseStandard = deferred();
  const bothOccupied = deferred();
  const restrictionSeen = deferred();
  let standardHeld = 0;
  let restrictionArrived = false;
  let restrictionPollsAfterArrival = 0;

  const inbox = {
    claim: async ({ lane }: { lane: string }) => {
      if (lane === "restricting" && restrictionArrived) {
        restrictionPollsAfterArrival++;
        restrictionSeen.resolve();
      }
      if (lane === "standard") {
        if (++standardHeld === 2) bothOccupied.resolve();
        await releaseStandard.promise;
      }
      return [];
    },
  } as unknown as WebhookInbox;
  const processor = new StripeInboxProcessor({ inbox, orders: { apply: async () => ({ outcome: "applied" }) }, stripe: { getChargeId: async () => "ch_test", getBuyer: async () => ({ email: "buyer@example.test", name: "Buyer", shipTo: null }) } });

  const loop = runWorkerLoops({
    intervalMs: 15,
    maxInFlight: 2,
    signal: controller.signal,
    drain: (signal) => processor.drain({ signal }),
    drainRestricting: (signal) => processor.drainRestricting({ signal }),
  });

  await bothOccupied.promise;
  restrictionArrived = true;
  await restrictionSeen.promise;
  expect(restrictionPollsAfterArrival).toBeGreaterThanOrEqual(1);
  controller.abort();
  releaseStandard.resolve();
  await loop;
});

it("stops claiming further batches immediately when aborted mid-batch and formats incomplete drains", async () => {
  const controller = new AbortController();
  let claims = 0;
  const inbox = {
    claim: async ({ lane }: { lane: string }): Promise<ClaimedEvent[]> => {
      if (lane !== "standard") return [];
      claims++;
      controller.abort();
      return [{
        lane: "standard",
        attempt: 1,
        leaseToken: "tok",
        event: {
          eventId: "evt_1", type: "checkout.session.completed", livemode: false,
          handled: true, lane: "standard", facts: { kind: "checkout_completed", orderId: "ord_1", sessionId: "cs_1", paymentIntentId: "pi_1", amountTotalCents: 900, currency: "usd", customerEmail: null, customerName: null },
        },
      } as unknown as ClaimedEvent];
    },
    complete: async () => true,
    release: async () => true,
  } as unknown as WebhookInbox;
  const processor = new StripeInboxProcessor({
    inbox,
    orders: { apply: async () => ({ outcome: "applied" }) },
    stripe: { getChargeId: async () => "ch_test", getBuyer: async () => ({ email: "buyer@example.test", name: "Buyer", shipTo: null }) },
  });
  await processor.drain({ signal: controller.signal });
  expect(claims).toBe(1);

  const started = performance.now();
  const sleepAbort = new AbortController();
  const waitLoop = runDrainLoop({
    intervalMs: 60_000,
    signal: sleepAbort.signal,
    drain: async () => ({ processed: 0, retried: 0, leaseLost: 0, needsReview: [], stuck: [] }),
    onError: () => { throw new Error("observer failure"); },
  });
  await sleep(15);
  sleepAbort.abort();
  await waitLoop;
  expect(performance.now() - started).toBeLessThan(1_000);

  expect(formatDrainError(new DrainIncompleteError(
    { processed: 2, retried: 1, leaseLost: 0, needsReview: [], stuck: [] },
    "port_failed",
  ))).toEqual({
    event: "stripe_drain_incomplete",
    code: "port_failed",
    processed: 2,
    retried: 1,
    leaseLost: 0,
    needsReview: 0,
    stuck: 0,
  });
});
