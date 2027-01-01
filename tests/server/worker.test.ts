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

it("processes restricting events even while all standard and accounting slots are blocked", async () => {
  const controller = new AbortController();
  const releaseBlocked = deferred();
  const bothStandardOccupied = deferred();
  const threeProcessed = deferred();
  let standardHeld = 0;
  let remainingRefunds = 3;
  let emptyBetweenRefunds = false;
  let moved = 0;
  let withdrawn = 0;

  const inbox = {
    claim: async ({ lane }: { lane: string }) => {
      if (lane === "standard") {
        if (++standardHeld === 2) bothStandardOccupied.resolve();
        await releaseBlocked.promise;
        return [];
      }
      if (lane === "accounting") {
        await releaseBlocked.promise;
        return [];
      }
      if (lane === "restricting" && standardHeld >= 2 && remainingRefunds > 0) {
        if (emptyBetweenRefunds) {
          emptyBetweenRefunds = false;
          return [];
        }
        emptyBetweenRefunds = true;
        const n = remainingRefunds--;
        return [{
          lane: "restricting",
          attempt: 1,
          leaseToken: `tok_${n}`,
          event: {
            eventId: `evt_ref_${n}`, type: "refund.created", livemode: false, handled: true, lane: "restricting",
            facts: { kind: "refund", paymentIntentId: "pi_test", chargeId: "ch_test", details: null },
          },
        }];
      }
      return [];
    },
    moveToAccounting: async () => {
      moved++;
      if (moved === 3) threeProcessed.resolve();
      return true;
    },
    release: async () => true,
  } as unknown as WebhookInbox;
  const processor = new StripeInboxProcessor({
    inbox,
    orders: {
      apply: async (cmd) => {
        if (cmd.kind === "withdraw_playback") withdrawn++;
        return { outcome: "applied" };
      },
    },
    stripe: { getChargeId: async () => "ch_test", getBuyer: async () => ({ email: "buyer@example.test", name: "Buyer", shipTo: null }) },
  });

  const loop = runWorkerLoops({
    intervalMs: 10,
    maxInFlight: 2,
    signal: controller.signal,
    drain: (signal) => processor.drain({ signal }),
    drainRestricting: (signal) => processor.drainRestricting({ signal }),
  });

  await bothStandardOccupied.promise;
  await threeProcessed.promise;
  expect(withdrawn).toBe(3);
  expect(moved).toBe(3);
  controller.abort();
  releaseBlocked.resolve();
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
  let observerRan = 0;
  const waitLoop = runDrainLoop({
    intervalMs: 60_000,
    signal: sleepAbort.signal,
    drain: async () => { throw new Error("boom"); },
    onError: async () => { observerRan++; throw new Error("async observer failure"); },
  });
  await sleep(15);
  sleepAbort.abort();
  await waitLoop;
  expect(observerRan).toBe(1);
  expect(performance.now() - started).toBeLessThan(1_000);

  const reportAbort = new AbortController();
  const reportLoop = runDrainLoop({
    intervalMs: 60_000,
    signal: reportAbort.signal,
    drain: async () => ({ processed: 1, retried: 0, leaseLost: 0, needsReview: [], stuck: [] }),
    onReport: () => { observerRan++; throw new Error("sync report failure"); },
  });
  await sleep(15);
  reportAbort.abort();
  await reportLoop;
  expect(observerRan).toBe(2);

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
