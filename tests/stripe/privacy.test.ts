import { describe, expect, it, vi } from "vitest";
import {
  CheckoutService,
  DrainIncompleteError,
  FakeStripeApi,
  REVIEW_REASONS,
  StripeApiError,
  type CommandResult,
  type IntakeFailure,
  type StripeApiErrorKind,
  type WebhookInbox,
} from "../../src/stripe/index.js";
import { charge, harness, order, ORDER_ID, session, stripeEvent, type HarnessOptions } from "./support.js";

/** Stands for anything personal an adapter could put in an error. */
const MARKER = "jane.doe@example.com";

/** An error as leaky as a database driver can make it. */
function leaky(): Error {
  const error = new Error(`duplicate key: ${MARKER}`, { cause: { row: MARKER } });
  error.name = MARKER;
  return Object.assign(error, { detail: MARKER });
}
const fails = () => Promise.reject(leaky());

/** Everything an error or report says, own fields that are not enumerable included. */
const dump = (value: unknown): string =>
  JSON.stringify(value, (_, entry: unknown) => {
    if (!(entry instanceof Error)) return entry;
    return Object.fromEntries(Object.getOwnPropertyNames(entry).map((key) => [key, Reflect.get(entry, key)]));
  });

const paid = () => stripeEvent("checkout.session.completed", session());
const refunded = () => stripeEvent("charge.refunded", charge());

/** One failure per method of the inbox. */
const broken = (method: keyof WebhookInbox): HarnessOptions["wrapInbox"] =>
  (inbox) => Object.assign(Object.create(inbox) as WebhookInbox, { [method]: fails });

describe("what a failing adapter says stays with the adapter", () => {
  it.each([
    ["the commands port", { wrapOrders: () => ({ apply: fails }) }, "port_failed"],
    ["the Stripe port", { wrapStripe: () => ({ getChargeId: fails }) }, "port_failed"],
    [
      "the Stripe port, with a kind of its own",
      { wrapStripe: () => ({ getChargeId: () => Promise.reject(new StripeApiError(MARKER as StripeApiErrorKind)) }) },
      "stripe_unavailable",
    ],
    [
      "the Stripe port, which refuses",
      { wrapStripe: () => ({ getChargeId: () => Promise.reject(new StripeApiError("rejected")) }) },
      "stripe_rejected",
    ],
  ] satisfies [string, HarnessOptions, string][])(
    "keeps the inbox and the report clean when %s fails",
    async (_, options, failure) => {
      const h = harness({ ...options, processor: { stuckAfterAttempts: 1 } });
      const event = paid();
      await h.deliver(event);
      const report = await h.processor.drain();
      expect(report.stuck).toEqual([{ eventId: event.id, attempt: 1, failure }]);
      expect(h.inbox.get(event.id)?.note).toBe(failure);
      expect(dump(report) + dump(h.inbox.all())).not.toContain(MARKER);
    },
  );

  it.each(["claim", "moveToAccounting", "complete", "release"] as const)(
    "keeps the drain error clean when the inbox fails to %s",
    async (method) => {
      const h = harness({
        wrapInbox: broken(method),
        ...(method === "release" && { wrapOrders: () => ({ apply: fails }) }),
      });
      await h.deliver(refunded());
      const error: unknown = await h.processor.drain().catch((reason: unknown) => reason);
      expect(error).toBeInstanceOf(DrainIncompleteError);
      expect(error).toMatchObject({ failure: "port_failed" });
      expect((error as Error).cause).toBeUndefined();
      expect(dump(error)).not.toContain(MARKER);
    },
  );

  it("keeps the failure callback clean when the inbox or the processor fails", async () => {
    const failures: IntakeFailure[] = [];
    const onFailure = (failure: IntakeFailure) => failures.push(failure);
    const h = harness({ wrapInbox: broken("insertIfNew"), handler: { onFailure } });
    await h.deliver(paid());
    await harness({ handler: { onFailure, onStored: fails } }).deliver(paid());
    await vi.waitFor(() => expect(failures).toEqual([{ code: "not_stored" }, { code: "processing_not_started" }]));
  });

  it("keeps a reason that is not on the list out of the inbox", async () => {
    const answers = [
      { outcome: "rejected", reason: MARKER },
      { outcome: "applied", review: MARKER },
    ] as unknown as CommandResult[];
    for (const answer of answers) {
      const h = harness({ wrapOrders: () => ({ apply: async () => answer }) });
      const event = paid();
      await h.deliver(event);
      const report = await h.processor.drain();
      expect(report.needsReview).toEqual([{ eventId: event.id, reason: "unrecognized_refusal", hold: null }]);
      expect(dump(report) + dump(h.inbox.all())).not.toContain(MARKER);
    }
    expect(new Set(REVIEW_REASONS).size).toBe(REVIEW_REASONS.length);
  });

  it("keeps checkout errors clean", async () => {
    const h = harness();
    const checkout = new CheckoutService({
      config: { successUrl: "https://raptcards.com/thanks", cancelUrl: "https://raptcards.com/cart", livemode: false },
      orders: h.orders,
      stripe: { createCheckoutSession: fails },
      clock: h.clock,
    });
    const error: unknown = await checkout.start(ORDER_ID).catch((reason: unknown) => reason);
    // An error we cannot classify means we do not know whether Stripe opened a page.
    expect(error).toMatchObject({ name: "StripeApiError", kind: "unavailable" });
    expect(dump(error)).not.toContain(MARKER);
  });
});

describe("what is stored from an event or a request", () => {
  it("keeps the API version as one of three words", async () => {
    const h = harness();
    for (const [version, indicator] of [
      ["2025-03-31.basil", "pinned"],
      ["2024-06-20", "other"],
      [MARKER, "other"],
      [{ note: MARKER }, "other"],
      ["x".repeat(500), "other"],
      [null, "missing"],
      [undefined, "missing"],
    ] as const) {
      const event = stripeEvent("charge.refunded", charge(), { api_version: version as string });
      expect((await h.deliver(event)).status).toBe(200);
      expect(h.inbox.get(event.id)?.event.apiVersion).toBe(indicator);
    }
    expect(dump(h.inbox.all())).not.toContain(MARKER);
  });

  it("keeps no request in the fake Stripe, and still tells two requests apart", async () => {
    const h = harness();
    const stripe = new FakeStripeApi(h.clock);
    const request = (description: string) => ({
      orderId: ORDER_ID,
      currency: "USD" as const,
      lines: [{ description, unitAmountMinor: 1899, quantity: 1 }],
      successUrl: "https://raptcards.com/thanks",
      cancelUrl: "https://raptcards.com/cart",
      expiresAt: order().createdAt.getTime() / 1000 + 3600,
    });
    const first = await stripe.createCheckoutSession(request(`Card for ${MARKER}`), "key");
    expect(await stripe.createCheckoutSession(request(`Card for ${MARKER}`), "key")).toEqual(first);
    await expect(stripe.createCheckoutSession(request("Card"), "key")).rejects.toMatchObject({
      kind: "idempotency_mismatch",
    });
    const kept = Object.values(stripe).map((field: unknown) => (field instanceof Map ? [...field.entries()] : field));
    expect(JSON.stringify(kept)).toContain("cs_fake_1");
    expect(JSON.stringify(kept)).not.toContain(MARKER);
  });
});
