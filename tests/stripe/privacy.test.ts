import { describe, expect, it, vi } from "vitest";
import {
  CheckoutError,
  CheckoutService,
  DrainIncompleteError,
  FakeStripeApi,
  type StripeApi,
  PortError,
  REVIEW_REASONS,
  StripeApiError,
  StripeSignatureError,
  StripeWebhookIntake,
  UnexpectedEventShapeError,
  type CheckoutErrorCode,
  type CommandResult,
  type FailureCode,
  type InboxEvent,
  type IntakeFailure,
  type OrderCommands,
  type Restriction,
  type StripeApiErrorKind,
  type StripeSignatureErrorCode,
  type WebhookInbox,
} from "../../src/stripe/index.js";
import {
  charge,
  CHECKOUT_CONFIG,
  harness,
  order,
  ORDER_ID,
  PAYMENT_ID,
  session,
  signatureHeader,
  stripeEvent,
  WEBHOOK_CONFIG,
  type Harness,
  type HarnessOptions,
} from "./support.js";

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
const broken = (method: keyof WebhookInbox, fail: () => Promise<never> = fails): HarnessOptions["wrapInbox"] =>
  (inbox) => Object.assign(Object.create(inbox) as WebhookInbox, { [method]: fail });

const withMarker = (error: Error): Error => Object.assign(error, { cause: { row: MARKER }, note: MARKER });

/**
 * Our own error classes, thrown by an adapter. They are exported, so it can. The type checker stops
 * most of these, but nothing does at run time.
 */
const unreadable = (error: Error, field: string): Error =>
  Object.defineProperty(error, field, {
    get: () => {
      throw new Error(MARKER);
    },
  });
const forged: [string, () => unknown, FailureCode][] = [
  ["an unreadable port error", () => unreadable(new PortError("call_timeout"), "code"), "port_failed"],
  ["an unreadable Stripe error", () => unreadable(new StripeApiError("rejected"), "kind"), "stripe_unavailable"],
  ["an unreadable checkout error", () => unreadable(new CheckoutError("session_mismatch"), "code"), "port_failed"],
  [
    "something that throws when its class is asked for",
    () =>
      new Proxy(
        {},
        {
          getPrototypeOf: () => {
            throw new Error(MARKER);
          },
        },
      ),
    "port_failed",
  ],
  ["a plain error", leaky, "port_failed"],
  ["a string", () => MARKER, "port_failed"],
  ["nothing", () => undefined, "port_failed"],
  ["a shape error", () => withMarker(new UnexpectedEventShapeError(MARKER, MARKER, [MARKER])), "port_failed"],
  [
    "a signature error",
    () => withMarker(new StripeSignatureError(MARKER as StripeSignatureErrorCode, MARKER)),
    "port_failed",
  ],
  ["a checkout error", () => withMarker(new CheckoutError("order_not_found", MARKER)), "port_failed"],
  ["a port error with a code of its own", () => withMarker(new PortError(MARKER as FailureCode)), "port_failed"],
  ["a port error with a code that is no text", () => new PortError({ row: MARKER } as never), "port_failed"],
  ["a port error with a known code", () => withMarker(new PortError("call_timeout")), "call_timeout"],
  ["a Stripe error", () => withMarker(new StripeApiError("rejected")), "stripe_rejected"],
];

describe("what a failing adapter says stays with the adapter", () => {
  it.each([
    ["the commands port", { wrapOrders: () => ({ apply: fails }) }, "port_failed"],
    ["the Stripe port", { wrapStripe: (stripe: StripeApi) => ({ getBuyer: (id: string) => stripe.getBuyer(id), getChargeId: fails }) }, "port_failed"],
    [
      "the Stripe port, with a kind of its own",
      { wrapStripe: (stripe: StripeApi) => ({ getBuyer: (id: string) => stripe.getBuyer(id), getChargeId: () => Promise.reject(new StripeApiError(MARKER as StripeApiErrorKind)) }) },
      "stripe_unavailable",
    ],
    [
      "the Stripe port, which refuses",
      { wrapStripe: (stripe: StripeApi) => ({ getBuyer: (id: string) => stripe.getBuyer(id), getChargeId: () => Promise.reject(new StripeApiError("rejected")) }) },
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

  it.each(forged)("turns %s from the commands port into a known code", async (_, thrown, failure) => {
    const h = harness({
      wrapOrders: () => ({ apply: () => Promise.reject(thrown()) }),
      processor: { stuckAfterAttempts: 1 },
    });
    const event = refunded();
    await h.deliver(event);
    const report = await h.processor.drain();
    expect(report.stuck).toEqual([{ eventId: event.id, attempt: 1, failure }]);
    expect(h.inbox.get(event.id)?.note).toBe(failure);
    expect(dump(report) + dump(h.inbox.all())).not.toContain(MARKER);
  });

  it.each(forged)("turns %s from the inbox into a known code, wherever it surfaces", async (_, thrown, failure) => {
    const claims = harness({ wrapInbox: broken("claim", () => Promise.reject(thrown())) });
    const stopped: unknown = await claims.processor.drain().catch((reason: unknown) => reason);
    expect(stopped).toMatchObject({ name: "DrainIncompleteError", failure });
    expect(dump(stopped)).not.toContain(MARKER);

    for (const method of ["insertIfNew", "ensurePending"] as const) {
      const failures: IntakeFailure[] = [];
      const wrapInbox = broken(method, () => Promise.reject(thrown()));
      const h = harness({ wrapInbox, handler: { onFailure: (reported) => failures.push(reported) } });
      expect(await h.deliver(refunded())).toEqual({ status: 500, code: "not_stored" });
      expect(failures).toEqual([{ code: "not_stored" }]);

      const body = JSON.stringify(refunded());
      const inbox = wrapInbox?.(h.inbox) ?? h.inbox;
      const intake = new StripeWebhookIntake({ config: WEBHOOK_CONFIG, inbox, clock: h.clock });
      const received = intake.receive(Buffer.from(body), signatureHeader(body));
      const direct: unknown = await received.catch((reason: unknown) => reason);
      expect(direct).toBeInstanceOf(PortError);
      expect(direct).toMatchObject({ code: failure, message: `A port failed: ${failure}` });
      expect((direct as Error).cause).toBeUndefined();
      expect(dump(direct)).not.toContain(MARKER);
    }
  });

  it.each(["getCheckoutOrder", "saveCheckoutRequest", "saveCheckoutSession"] as const)(
    "turns everything %s can throw at checkout into a known code",
    async (method) => {
      for (const [, thrown, failure] of forged) {
        const h = harness({ checkedOut: false });
        const orders = Object.assign(Object.create(h.orders) as OrderCommands, {
          [method]: () => Promise.reject(thrown()),
        });
        const checkout = new CheckoutService({ config: CHECKOUT_CONFIG, orders, stripe: h.stripe, clock: h.clock });
        const error: unknown = await checkout.start(ORDER_ID).catch((reason: unknown) => reason);
        expect(error).toBeInstanceOf(PortError);
        expect(error).toMatchObject({ code: failure });
        expect((error as Error).cause).toBeUndefined();
        expect(dump(error)).not.toContain(MARKER);
        // The store works again. There is one page, and it is found.
        const page = await new CheckoutService({ config: CHECKOUT_CONFIG, ...h, clock: h.clock }).start(ORDER_ID);
        expect(h.stripe.sessions.map(({ id }) => id)).toEqual([page.sessionId]);
      }
    },
  );

  it("turns everything Stripe's adapter can throw at checkout into one of our own errors", async () => {
    const start = async (thrown: unknown): Promise<unknown> => {
      const h = harness({ checkedOut: false });
      const stripe = { createCheckoutSession: () => Promise.reject(thrown) };
      const checkout = new CheckoutService({ config: CHECKOUT_CONFIG, orders: h.orders, stripe, clock: h.clock });
      return checkout.start(ORDER_ID).catch((reason: unknown) => reason);
    };
    for (const [name, thrown] of forged) {
      const error = await start(thrown());
      const kind = name === "a Stripe error" ? "rejected" : "unavailable";
      expect(error).toMatchObject({ name: "StripeApiError", kind });
      expect((error as Error).cause).toBeUndefined();
      expect(dump(error)).not.toContain(MARKER);
    }
    // What `parseCheckoutSessionResponse` throws, and the same thing with more in it.
    const mismatch = await start(withMarker(new CheckoutError("session_mismatch", MARKER)));
    expect(mismatch).toMatchObject({ code: "session_mismatch", message: "session_mismatch: unexpected session shape" });
    expect((mismatch as Error).cause).toBeUndefined();
    expect(dump(mismatch)).not.toContain(MARKER);
    const unknown = await start(new CheckoutError(MARKER as CheckoutErrorCode));
    expect(unknown).toMatchObject({ name: "StripeApiError", kind: "unavailable" });
  });

  /** An order that no page was opened for yet. */
  const newBuyer = (): Harness => harness({ checkedOut: false });

  /** Starts checkout with some methods replaced, and gives back what it failed with, if it did. */
  const startWith = (h: Harness, orders: object, stripe: object = {}): Promise<unknown> =>
    new CheckoutService({
      config: CHECKOUT_CONFIG,
      orders: Object.assign(Object.create(h.orders) as OrderCommands, orders),
      stripe: Object.assign(Object.create(h.stripe) as FakeStripeApi, stripe),
      clock: h.clock,
    })
      .start(ORDER_ID)
      .then(
        () => null,
        (reason: unknown) => reason,
      );

  /** Every answer that checkout reads: how to get a good one, and which method to replace to return it. */
  interface Answer {
    name: string;
    good: (h: Harness) => Promise<object | null>;
    replace: (answer: unknown) => [orders: object, stripe?: object];
  }
  const answers: Answer[] = [
    {
      name: "order",
      good: (h) => h.orders.getCheckoutOrder(ORDER_ID),
      replace: (answer) => [{ getCheckoutOrder: async () => answer }],
    },
    {
      name: "order with an open page",
      good: async (h) => {
        await startWith(h, {});
        return h.orders.getCheckoutOrder(ORDER_ID);
      },
      replace: (answer) => [{ getCheckoutOrder: async () => answer }],
    },
    {
      name: "saved request",
      good: async (h) => {
        await startWith(h, { saveCheckoutSession: fails });
        return (await h.orders.getCheckoutOrder(ORDER_ID))?.checkout ?? null;
      },
      replace: (answer) => [{ saveCheckoutRequest: async () => answer }],
    },
    {
      name: "session",
      good: async (h) => {
        await startWith(h, {});
        return h.stripe.sessions[0] ?? null;
      },
      replace: (answer) => [{}, { createCheckoutSession: async () => answer }],
    },
  ];

  /** One copy for each value in it, however deep, in which only that value cannot be read. */
  function* trapped(answer: object, trap: () => never, path = ""): Generator<[path: string, copy: object]> {
    const copy = (): object => (Array.isArray(answer) ? [...(answer as unknown[])] : { ...answer });
    for (const [key, value] of Object.entries(answer) as [string, unknown][]) {
      yield [`${path}${key}`, Object.defineProperty(copy(), key, { get: trap, enumerable: true })];
      if (typeof value !== "object" || value === null || value instanceof Date) continue;
      for (const [deeper, inner] of trapped(value, trap, `${path}${key}.`)) {
        yield [deeper, Object.assign(copy(), { [key]: inner })];
      }
    }
  }

  it.each(forged)("turns %s, thrown while checkout reads an answer, into our own error", async (_, make, code) => {
    const read = new Set<string>();
    for (const { name, good: goodAnswer, replace } of answers) {
      const good = await goodAnswer(newBuyer());
      if (!good) throw new Error(`no ${name}`);
      expect(await startWith(newBuyer(), ...replace(good))).toBeNull();

      let thrown: unknown;
      const trap = (): never => {
        throw (thrown = make());
      };
      for (const [path, answer] of trapped(good, trap)) {
        const h = newBuyer();
        const error = await startWith(h, ...replace(answer));
        read.add(`${name}: ${path}`);
        expect(error).not.toBe(thrown);
        if (name === "session") {
          const kind = code === "stripe_rejected" ? "rejected" : "unavailable";
          expect(error).toMatchObject({ name: "StripeApiError", kind });
          expect(error).toBeInstanceOf(StripeApiError);
        } else {
          expect(error).toMatchObject({ name: "PortError", code });
          expect(error).toBeInstanceOf(PortError);
        }
        expect((error as Error).cause).toBeUndefined();
        expect(dump(error)).not.toContain(MARKER);
        // The answer is readable again, and there is still only one page.
        expect(await startWith(h, {})).toBeNull();
        expect(h.stripe.sessions).toHaveLength(1);
      }
    }
    for (const path of [
      "order: lines.0.unitAmount.amountMinor",
      "order: createdAt",
      "order: checkout",
      "order with an open page: checkout.session.total.currency",
      "saved request: request",
      "saved request: request.lines.0.description",
      "session: total",
      "session: url",
    ]) {
      expect([...read]).toContain(path);
    }
  });

  it("turns an answer of the wrong type at checkout into a known code", async () => {
    const createdAt = Object.defineProperty(new Date(), "getTime", { value: () => fails });
    const stored = await newBuyer().orders.getCheckoutOrder(ORDER_ID);
    for (const orders of [
      { getCheckoutOrder: async () => ({ ...stored, createdAt: MARKER }) },
      { getCheckoutOrder: async () => ({ ...stored, createdAt: new Date(Number.NaN) }) },
      { getCheckoutOrder: async () => ({ ...stored, createdAt }) },
      { getCheckoutOrder: async () => ({ ...stored, payable: MARKER }) },
      { getCheckoutOrder: async () => MARKER },
      { saveCheckoutRequest: async () => undefined },
      { saveCheckoutRequest: async () => ({ request: { orderId: MARKER }, session: null }) },
      // Not a yes, so the session is not known to be this order's.
      { saveCheckoutSession: async () => undefined },
      { saveCheckoutSession: async () => MARKER },
    ]) {
      const error = await startWith(newBuyer(), orders);
      expect(error).toMatchObject({ name: "PortError", code: "port_failed" });
      expect(dump(error)).not.toContain(MARKER);
    }
    for (const answer of [undefined, MARKER, { id: MARKER }]) {
      const error = await startWith(newBuyer(), {}, { createCheckoutSession: async () => answer });
      // Stripe may have opened a page all the same.
      expect(error).toMatchObject({ name: "StripeApiError", kind: "unavailable" });
      expect(dump(error)).not.toContain(MARKER);
    }
  });

  /** Delivers a refund to such a store, by webhook and by `receive()`. Neither may accept it or say why. */
  async function expectRefusal(wrapInbox: (inbox: WebhookInbox) => WebhookInbox): Promise<void> {
    const failures: IntakeFailure[] = [];
    const h = harness({ wrapInbox, handler: { onFailure: (reported) => failures.push(reported) } });
    expect(await h.deliver(refunded())).toEqual({ status: 500, code: "not_stored" });
    expect(failures).toEqual([{ code: "not_stored" }]);
    const body = JSON.stringify(refunded());
    const intake = new StripeWebhookIntake({ config: WEBHOOK_CONFIG, inbox: wrapInbox(h.inbox), clock: h.clock });
    const received = intake.receive(Buffer.from(body), signatureHeader(body));
    const error: unknown = await received.catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(PortError);
    expect(dump(error)).not.toContain(MARKER);
  }
  const replacing = (methods: object) => (inbox: WebhookInbox) =>
    Object.assign(Object.create(inbox) as WebhookInbox, methods);

  it.each(forged)("turns %s, thrown when the store's answer is awaited again, into our own error", async (_, make) => {
    /** Awaiting something reads its `then`. This one looks like a plain value at first, and throws later. */
    const late = (reads: number): object =>
      Object.defineProperty({}, "then", {
        get: () => {
          if (reads-- <= 0) throw make();
          return undefined;
        },
      });
    for (const reads of [0, 1, 2, 3]) {
      await expectRefusal(replacing({ insertIfNew: async () => late(reads) }));
      const h = harness({ wrapInbox: replacing({ ensurePending: async () => late(reads) }) });
      const reply = await h.deliver(refunded());
      // It has nothing to say, so once it has resolved nobody looks at what it gave.
      expect(reply).toEqual(reads === 0 ? { status: 500, code: "not_stored" } : { status: 200, code: "stored" });
    }
  });

  it("does not acknowledge an event if the store gives an answer of the wrong type", async () => {
    for (const answer of [undefined, null, false, 7, MARKER, "stored", {}, { row: MARKER }]) {
      const answers = async () => answer;
      await expectRefusal(replacing({ insertIfNew: answers }));
      await expectRefusal(replacing({ insertIfNew: answers, ensurePending: answers }));
    }
  });

  it("but the card is off by then, if the store did keep the event", async () => {
    let wrong = false;
    const h = harness({
      wrapInbox: (inbox) =>
        replacing({
          insertIfNew: async (event: Parameters<WebhookInbox["insertIfNew"]>[0]) => {
            const stored = await inbox.insertIfNew(event, null);
            return wrong ? undefined : stored;
          },
        })(inbox),
    });
    await h.deliver(paid());
    await h.processor.drain();
    expect(await h.playable()).toBe(true);
    wrong = true;
    expect(await h.deliver(refunded())).toEqual({ status: 500, code: "not_stored" });
    expect(await h.playable()).toBe(false);
  });

  it("lets no adapter change what is read after it was called", async () => {
    /** Calls the real method, and then makes every field of what it was given throw. */
    const spoiling = <Args extends unknown[], Result>(target: object, method: (...args: Args) => Promise<Result>) =>
      async (...args: Args): Promise<Result> => {
        const result = await method.apply(target, args);
        for (const given of args) {
          if (typeof given !== "object" || given === null) continue;
          for (const key of Object.keys(given)) {
            Object.defineProperty(given, key, {
              get: () => {
                throw withMarker(new PortError("call_timeout"));
              },
            });
          }
        }
        return result;
      };
    const h = newBuyer();
    const { saveCheckoutRequest, saveCheckoutSession } = h.orders;
    const orders = {
      saveCheckoutRequest: spoiling(h.orders, saveCheckoutRequest),
      saveCheckoutSession: spoiling(h.orders, saveCheckoutSession),
    };
    const stripe = { createCheckoutSession: spoiling(h.stripe, h.stripe.createCheckoutSession) };
    expect(await startWith(h, orders, stripe)).toBeNull();

    const webhook = harness({
      wrapInbox: (inbox) =>
        replacing({
          insertIfNew: spoiling(inbox, (event: InboxEvent, hold: Restriction | null) => inbox.insertIfNew(event, hold)),
        })(inbox),
    });
    expect(await webhook.deliver(refunded())).toEqual({ status: 200, code: "stored" });
    // An earlier release ignored this one, so the hold has to come from the delivery.
    const event = stripeEvent("charge.refunded", charge({ id: "ch_200", payment_intent: "pi_200" }));
    const { id: eventId, type, created: createdAt } = event;
    const base = { eventId, type, createdAt, livemode: false, apiVersion: "pinned" as const };
    await webhook.inbox.insertIfNew({ ...base, handled: false }, null);
    expect(await webhook.deliver(event)).toEqual({ status: 200, code: "duplicate" });
    for (const paymentIntentId of [PAYMENT_ID, "pi_200"]) {
      expect(webhook.restrictions.holdsOn({ paymentIntentId, chargeId: null })).toEqual(["refund"]);
    }
  });

  it("says nothing of a clock that fails", async () => {
    for (const [, thrown, failure] of forged) {
      const h = harness();
      const clock = {
        now: () => {
          throw thrown();
        },
      };
      const intake = new StripeWebhookIntake({ config: WEBHOOK_CONFIG, inbox: h.inbox, clock });
      const checkout = new CheckoutService({ config: CHECKOUT_CONFIG, orders: h.orders, stripe: h.stripe, clock });
      for (const work of [intake.receive(Buffer.from("{}"), null), checkout.start(ORDER_ID)]) {
        const error: unknown = await work.catch((reason: unknown) => reason);
        expect(error).toMatchObject({ name: "PortError", code: failure });
        expect(dump(error)).not.toContain(MARKER);
      }
    }
  });

  it("refuses a clock that does not give a time", async () => {
    const strange = {
      valueOf: () => {
        throw withMarker(new PortError("call_timeout"));
      },
    };
    for (const time of [Number.NaN, MARKER, undefined, strange]) {
      const h = harness();
      const clock = { now: () => ({ getTime: () => time }) as Date };
      const intake = new StripeWebhookIntake({ config: WEBHOOK_CONFIG, inbox: h.inbox, clock });
      const checkout = new CheckoutService({ config: CHECKOUT_CONFIG, orders: h.orders, stripe: h.stripe, clock });
      for (const work of [intake.receive(Buffer.from("{}"), null), checkout.start(ORDER_ID)]) {
        const error: unknown = await work.catch((reason: unknown) => reason);
        expect(error).toMatchObject({ name: "PortError", code: "port_failed" });
        expect(dump(error)).not.toContain(MARKER);
      }
      expect(h.stripe.sessions).toEqual([]);
    }
  });

  it.each(forged)("turns %s, thrown while the processor reads an answer, into a known code", async (_, make, code) => {
    const trap = (): never => {
      throw make();
    };
    const unreadableIn = (key: string, rest: object = {}) =>
      Object.defineProperty({ ...rest }, key, { get: trap, enumerable: true });
    const applied = { outcome: "applied" };
    for (const answer of [unreadableIn("outcome"), unreadableIn("review", applied)]) {
      const h = harness({
        wrapOrders: () => ({ apply: async () => answer as CommandResult }),
        processor: { stuckAfterAttempts: 1 },
      });
      const event = paid();
      await h.deliver(event);
      const report = await h.processor.drain();
      expect(report.stuck).toEqual([{ eventId: event.id, attempt: 1, failure: code }]);
      expect(dump(report) + dump(h.inbox.all())).not.toContain(MARKER);
    }
    for (const batch of [unreadableIn("length"), [unreadableIn("event")], [unreadableIn("attempt")]]) {
      const h = harness({ wrapInbox: broken("claim", (async () => batch) as () => Promise<never>) });
      const stopped: unknown = await h.processor.drain().catch((reason: unknown) => reason);
      expect(stopped).toMatchObject({ name: "DrainIncompleteError", failure: code });
      expect(dump(stopped)).not.toContain(MARKER);
    }
  });

  it("keeps a reason that is not on the list out of the inbox", async () => {
    const answers = [
      { outcome: "rejected", reason: MARKER },
      { outcome: "rejected" },
      { outcome: "applied", review: MARKER },
      { outcome: "duplicate", review: MARKER },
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
    const h = harness({ checkedOut: false });
    const checkout = new CheckoutService({
      config: CHECKOUT_CONFIG,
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
      successUrl: CHECKOUT_CONFIG.successUrl,
      cancelUrl: CHECKOUT_CONFIG.cancelUrl,
      shippingCountries: ["US"],
      expiresAt: order().createdAt.getTime() / 1000 + 3600,
    });
    const first = await stripe.createCheckoutSession(request(`Card for ${MARKER}`), "key");
    expect(await stripe.createCheckoutSession(request(`Card for ${MARKER}`), "key")).toEqual(first);
    await expect(stripe.createCheckoutSession(request("Card"), "key")).rejects.toMatchObject({
      kind: "idempotency_mismatch",
    });
    const kept = Object.values(stripe).map((field: unknown) => (field instanceof Map ? [...field.entries()] : field));
    expect(JSON.stringify(kept)).toContain("cs_test_fake1");
    expect(JSON.stringify(kept)).not.toContain(MARKER);
  });
});
