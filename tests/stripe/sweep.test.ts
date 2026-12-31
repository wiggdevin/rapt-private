import { describe, expect, it } from "vitest";
import {
  buildListEventsRequest,
  HANDLED_EVENT_TYPES,
  parseEventPage,
  StripeApiError,
  StripeEventSweep,
  SweepIncompleteError,
  toInboxEvent,
  WrongStripeModeError,
  type HandledEventType,
  type ListEventsRequest,
  type StripeEventPage,
  type StripeEventsApi,
  type SweepOptions,
  type SweepPosition,
  type WebhookInbox,
} from "../../src/stripe/index.js";
import {
  BUYER_EMAIL,
  charge,
  CHARGE_ID,
  dispute,
  harness,
  observe,
  ORDER_ID,
  PAYMENT_ID,
  refund,
  session,
  START_SECONDS,
  stripeEvent,
  type Harness,
  type HarnessOptions,
  type StripeEventJson,
} from "./support.js";

const DAY = 86_400;

/** Lists events as Stripe documents it: newest first, filtered, and in pages. */
class FakeStripeEvents implements StripeEventsApi {
  readonly requests: ListEventsRequest[] = [];
  private readonly sent: StripeEventJson[] = [];
  /** Runs before each page, with the number of the page. */
  before: (page: number) => Promise<void> | void = () => undefined;

  add(...events: StripeEventJson[]): void {
    this.sent.unshift(...events.toReversed());
  }
  async listEvents(request: ListEventsRequest): Promise<StripeEventPage> {
    this.requests.push(request);
    await this.before(this.requests.length);
    const wanted = this.sent.filter(
      ({ type, created }) => (request.types as readonly string[]).includes(type) && created >= request.createdFrom,
    );
    const from = request.startingAfter === null ? 0 : wanted.findIndex(({ id }) => id === request.startingAfter) + 1;
    const body = {
      object: "list",
      data: wanted.slice(from, from + request.limit),
      has_more: wanted.length > from + request.limit,
    };
    // Through the real parser, as an adapter would.
    return parseEventPage(JSON.parse(JSON.stringify(body)));
  }
}

function setup(options: HarnessOptions & { sweep?: SweepOptions; livemode?: boolean } = {}) {
  const h = harness(options);
  const stripe = new FakeStripeEvents();
  const inbox = options.wrapInbox?.(h.inbox) ?? h.inbox;
  const newSweep = (sweep = options.sweep) =>
    new StripeEventSweep({ livemode: options.livemode ?? false, inbox, stripe, clock: h.clock, options: sweep });
  return { h, stripe, sweep: newSweep(), newSweep };
}

const paid = (overrides: Record<string, unknown> = {}) =>
  stripeEvent("checkout.session.completed", session(overrides));
const refunded = (overrides: Record<string, unknown> = {}) => stripeEvent("charge.refunded", charge(overrides));
const otherPayment = (index: number) =>
  paid({ id: `cs_other_${index}`, payment_intent: `pi_other_${index}`, metadata: { order_id: `ord_other_${index}` } });

async function pay(h: Harness, stripe?: FakeStripeEvents): Promise<StripeEventJson> {
  const event = paid();
  stripe?.add(event);
  await h.deliver(event);
  await h.processor.drain();
  expect(await h.playable()).toBe(true);
  return event;
}

async function incomplete(run: Promise<unknown>): Promise<SweepIncompleteError> {
  const error: unknown = await run.then(
    () => null,
    (reason: unknown) => reason,
  );
  if (!(error instanceof SweepIncompleteError)) throw new Error(`the run should not have finished: ${String(error)}`);
  return error;
}

describe("a refund or dispute whose webhook never arrived", () => {
  it.each([
    ["refund.created", refund({ status: "pending" })],
    ["refund.updated", refund()],
    ["refund.failed", refund({ status: "failed" })],
    ["charge.refunded", charge({ amount_refunded: 1, refunded: false })],
    ["charge.refunded", charge({ payment_intent: null })],
    ["charge.dispute.created", dispute()],
    ["charge.dispute.created", dispute({ payment_intent: null, status: "warning_needs_response" })],
    ["charge.dispute.closed", dispute({ status: "won" })],
  ])("takes the card off before the run ends: %s", async (type, object) => {
    const { h, stripe, sweep } = setup();
    await pay(h, stripe);
    const missed = stripeEvent(type, object);
    stripe.add(missed);
    expect(await h.playable()).toBe(true);

    expect(await sweep.run()).toEqual({
      checked: 2,
      replayed: [{ eventId: missed.id, eventType: type, createdAt: START_SECONDS }],
      unreadable: [],
      notStored: [],
      next: null,
    });
    // Nothing has been processed yet.
    expect(h.inbox.get(missed.id)?.status).toBe("waiting");
    expect(await h.playable()).toBe(false);

    await h.processor.drain();
    expect(h.kinds()).toContain("withdraw_playback");
    expect(h.restrictions.holdsOn({ paymentIntentId: PAYMENT_ID, chargeId: CHARGE_ID }, "permanent")).toHaveLength(1);
    expect(await h.playable()).toBe(false);
  });

  it("is in place before its payment, if both were missed", async () => {
    let everPlayable = false;
    const { h, stripe, sweep } = setup({
      wrapInbox: (inbox) => observe(inbox, async () => void (everPlayable ||= await h.playable())),
      wrapOrders: (orders) => observe(orders, async () => void (everPlayable ||= await h.playable())),
    });
    stripe.add(paid(), refunded());
    // The worst case: a drain after every event that is stored.
    const insert = h.inbox.insertIfNew.bind(h.inbox);
    h.inbox.insertIfNew = async (event, pending) => {
      const stored = await insert(event, pending);
      await h.processor.drain();
      return stored;
    };
    expect((await sweep.run()).replayed.map(({ eventType }) => eventType)).toEqual([
      "charge.refunded",
      "checkout.session.completed",
    ]);
    expect(h.orders.orderStatus(ORDER_ID)).toBe("paid");
    expect(everPlayable).toBe(false);
  });
});

describe("what the inbox already has", () => {
  it("is left alone, and nothing is reported", async () => {
    const { h, stripe, sweep } = setup();
    await pay(h, stripe);
    const event = refunded();
    stripe.add(event);
    await h.deliver(event);
    await h.processor.drain();
    const before = h.inbox.all();
    expect(await sweep.run()).toMatchObject({ checked: 2, replayed: [], next: null });
    expect(h.inbox.all()).toEqual(before);
    expect(await h.processor.drain()).toMatchObject({ processed: 0 });
    expect(h.kinds()).toEqual(["mark_paid", "withdraw_playback", "record_refund_total"]);
  });

  it("is replayed once by any number of runs, one after the other or together", async () => {
    const { h, stripe, sweep, newSweep } = setup();
    stripe.add(paid(), refunded(), stripeEvent("charge.dispute.created", dispute()));
    const together = await Promise.all([sweep.run(), newSweep().run(), sweep.run()]);
    expect(together.flatMap(({ replayed }) => replayed)).toHaveLength(3);
    expect((await sweep.run()).replayed).toEqual([]);
    expect(h.inbox.all()).toHaveLength(3);
    await h.processor.drain();
    expect((await sweep.run()).replayed).toEqual([]);
    expect(h.kinds().filter((kind) => kind === "mark_paid")).toHaveLength(1);
  });

  it("includes an event whose webhook comes in after all", async () => {
    const { h, stripe, sweep } = setup();
    const late = refunded();
    stripe.add(late);
    await sweep.run();
    expect(await h.deliver(late)).toEqual({ status: 200, code: "duplicate" });
    expect(h.inbox.all()).toHaveLength(1);
  });
});

describe("a missed payment", () => {
  it("marks its order paid", async () => {
    const { h, stripe, sweep } = setup();
    stripe.add(paid());
    expect((await sweep.run()).replayed).toHaveLength(1);
    await h.processor.drain();
    expect(await h.playable()).toBe(true);
  });
});

describe("what a run asks Stripe for", () => {
  it("covers every type we handle, refunds and disputes first", async () => {
    const { stripe, sweep } = setup();
    await sweep.run();
    const asked = stripe.requests.map(({ types }) => types);
    expect(asked).toHaveLength(2);
    expect(asked.flat().sort()).toEqual([...HANDLED_EVENT_TYPES].sort());
    // Stripe takes no more than 20 in one request.
    expect(asked.every(({ length }) => length <= 20)).toBe(true);
    const objects: Record<string, Record<string, unknown>> = { checkout: session(), charge: charge(), refund: refund() };
    const laneOf = (type: HandledEventType) => {
      const object = type.startsWith("charge.dispute") ? dispute() : objects[type.split(".")[0] ?? ""];
      const event = toInboxEvent(stripeEvent(type, object ?? {}));
      return event.handled ? event.lane : null;
    };
    expect(asked.map((types) => [...new Set(types.map(laneOf))])).toEqual([["restricting"], ["standard"]]);
  });

  it.each([
    [undefined, 3],
    [{ lookbackDays: 1 }, 1],
    [{ lookbackDays: 30 }, 30],
  ])("goes back as far as %o says", async (options, days) => {
    const { stripe, sweep } = setup({ sweep: options });
    const at = (created: number) => stripeEvent("charge.refunded", charge(), { created });
    const [tooOld, oldest] = [at(START_SECONDS - days * DAY - 1), at(START_SECONDS - days * DAY)];
    stripe.add(tooOld, oldest);
    expect((await sweep.run()).replayed.map(({ eventId }) => eventId)).toEqual([oldest.id]);
    expect(stripe.requests[0]).toMatchObject({ createdFrom: START_SECONDS - days * DAY, startingAfter: null, limit: 100 });
  });

  it("is sent as Stripe documents it", () => {
    const request = { types: ["refund.created", "charge.refunded"], createdFrom: START_SECONDS, limit: 100 } as const;
    const first = buildListEventsRequest({ ...request, startingAfter: null });
    expect(first).toMatchObject({ method: "GET", body: null, headers: { "Stripe-Version": "2025-03-31.basil" } });
    const url = new URL(first.url);
    expect(url.origin + url.pathname).toBe("https://api.stripe.com/v1/events");
    expect([...url.searchParams]).toEqual([
      ["limit", "100"],
      ["created[gte]", String(START_SECONDS)],
      ["types[]", "refund.created"],
      ["types[]", "charge.refunded"],
    ]);
    const second = new URL(buildListEventsRequest({ ...request, startingAfter: "evt_9" }).url);
    expect(second.searchParams.get("starting_after")).toBe("evt_9");
  });

  it("is read back page by page, and refused if it is not a page of events", () => {
    const event = refunded();
    expect(parseEventPage({ object: "list", data: [event], has_more: true })).toEqual({ events: [event], hasMore: true });
    const broken = [null, {}, { data: [event] }, { data: {}, has_more: false }, { data: [{ id: "ch_1" }], has_more: false }];
    for (const body of broken) expect(() => parseEventPage(body)).toThrow(StripeApiError);
  });
});

describe("the limits of one run", () => {
  const manyRefunds = (count: number) =>
    Array.from({ length: count }, (_, index) => refunded({ id: `ch_${index}`, payment_intent: `pi_${index}` }));

  it("looks at every page once, even while new events come in", async () => {
    const { stripe, sweep, h } = setup();
    const events = manyRefunds(250);
    stripe.add(...events);
    stripe.before = (page) => {
      if (page <= 3) stripe.add(refunded({ id: `ch_new_${page}`, payment_intent: `pi_new_${page}` }));
    };
    const report = await sweep.run();
    // The first of the new ones was there before the first page.
    expect(report).toMatchObject({ checked: 251, next: null });
    expect(new Set(report.replayed.map(({ eventId }) => eventId)).size).toBe(251);
    expect(h.inbox.all()).toHaveLength(251);
    expect((await sweep.run()).replayed).toHaveLength(2);
  });

  it("stops after its pages and goes on from there", async () => {
    const { stripe, newSweep, h } = setup();
    stripe.add(...manyRefunds(250), ...Array.from({ length: 130 }, (_, index) => otherPayment(index)));
    const sweep = newSweep({ maxPages: 2 });
    const runs: number[] = [];
    let next: SweepPosition | null = null;
    do {
      const report = await sweep.run(next);
      runs.push(report.replayed.length);
      // It survives being stored.
      next = JSON.parse(JSON.stringify(report.next)) as SweepPosition | null;
    } while (next);
    expect(runs).toEqual([200, 150, 30]);
    expect(h.inbox.all()).toHaveLength(380);
  });

  it("stops at its page limit even if Stripe always has more", async () => {
    const { stripe, h, newSweep } = setup();
    let page = 0;
    stripe.listEvents = async () => {
      page += 1;
      return { events: [refunded({ id: `ch_${page}`, payment_intent: `pi_${page}` })] as never, hasMore: true };
    };
    expect(await newSweep({ maxPages: 7 }).run()).toMatchObject({ checked: 7 });
    expect(h.inbox.all()).toHaveLength(7);
  });

  it("does not let a flood of payments keep it from a refund", async () => {
    const { stripe, newSweep, h } = setup();
    await pay(h, stripe);
    const missed = refunded();
    stripe.add(missed, ...Array.from({ length: 300 }, (_, index) => otherPayment(index)));
    const report = await newSweep({ maxPages: 1 }).run();
    expect(report.replayed.map(({ eventId }) => eventId)).toEqual([missed.id]);
    expect(report.next).toEqual({ lane: "standard", after: null });
    expect(await h.playable()).toBe(false);
  });

  it("stops when its time is up, in the middle of a page if need be", async () => {
    const { stripe, h, newSweep } = setup({
      wrapInbox: (inbox) => observe(inbox, async () => h.clock.advance(1_000)),
    });
    const events = manyRefunds(8);
    stripe.add(...events);
    const sweep = newSweep({ maxDurationMs: 3_000 });
    const first = await sweep.run();
    expect(first).toMatchObject({ checked: 3, next: { lane: "restricting", after: events[5]?.id } });
    const second = await sweep.run(first.next);
    expect(second.checked).toBe(3);
    const third = await sweep.run(second.next);
    expect(third).toMatchObject({ checked: 2, next: null });
    expect(h.inbox.all()).toHaveLength(8);
  });

  it("gets at least one event further, however little time it has", async () => {
    const { stripe, h, newSweep } = setup();
    stripe.add(...manyRefunds(3), otherPayment(1));
    stripe.before = () => h.clock.advance(60_000);
    const sweep = newSweep({ maxDurationMs: 1 });
    let next: SweepPosition | null = null;
    let runs = 0;
    do {
      ({ next } = await sweep.run(next));
      runs += 1;
    } while (next && runs < 20);
    expect(h.inbox.all()).toHaveLength(4);
    expect(runs).toBeLessThan(20);
  });

  it.each([
    ["lookbackDays", { lookbackDays: 0 }],
    ["lookbackDays", { lookbackDays: 31 }],
    ["lookbackDays", { lookbackDays: 1.5 }],
    ["maxPages", { maxPages: 0 }],
    ["maxPages", { maxPages: Number.POSITIVE_INFINITY }],
    ["maxDurationMs", { maxDurationMs: 0 }],
    ["callTimeoutMs", { callTimeoutMs: Number.NaN }],
    ["pages", { pages: 3 } as SweepOptions],
  ])("cannot be switched off with %s", (name, options) => {
    const { newSweep } = setup();
    expect(() => newSweep(options)).toThrow(new RegExp(name));
  });
});

describe("when something fails", () => {
  /** Fails for the events that `down` picks. */
  const failingInbox =
    (down: (eventId: string) => boolean, fail = (): Promise<never> => Promise.reject(new Error(BUYER_EMAIL))) =>
    (inbox: WebhookInbox): WebhookInbox =>
      Object.assign(Object.create(inbox) as WebhookInbox, {
        insertIfNew: (...args: Parameters<WebhookInbox["insertIfNew"]>) =>
          down(args[0].eventId) ? fail() : inbox.insertIfNew(...args),
      });

  it("stores the rest when the inbox refuses one event, says so, and tries that one again", async () => {
    let broken = "";
    const { h, stripe, sweep } = setup({ wrapInbox: failingInbox((id) => id === broken) });
    const events = [refunded(), refunded(), refunded()] as const;
    stripe.add(...events);
    broken = events[1].id;
    const error = await incomplete(sweep.run());
    expect(error.failure).toBe("port_failed");
    expect(error.report).toMatchObject({
      checked: 3,
      notStored: [{ eventId: broken, eventType: "charge.refunded", failure: "port_failed" }],
      next: null,
    });
    expect(error.report.replayed.map(({ eventId }) => eventId)).toEqual([events[2].id, events[0].id]);
    broken = "";
    expect((await sweep.run()).replayed.map(({ eventId }) => eventId)).toEqual([events[1].id]);
    expect(h.inbox.all()).toHaveLength(3);
  });

  it("gives up when the inbox is down, and goes on from the last event that was stored", async () => {
    let down = false;
    let stored = 0;
    const { h, stripe, sweep } = setup({ wrapInbox: failingInbox(() => down && ++stored > 0) });
    const events = Array.from({ length: 20 }, () => refunded());
    stripe.add(...events);
    stripe.before = () => {
      down = true;
    };
    const first = await incomplete(sweep.run());
    expect(first.report.notStored).toHaveLength(5);
    expect(first.report).toMatchObject({ checked: 5, next: { lane: "restricting", after: null } });

    // This time it goes down after two events.
    down = false;
    stripe.before = () => undefined;
    const insert = h.inbox.insertIfNew.bind(h.inbox);
    let calls = 0;
    h.inbox.insertIfNew = async (...args) => {
      calls += 1;
      if (calls > 2 && calls <= 7) throw new Error();
      return insert(...args);
    };
    const second = await incomplete(sweep.run());
    expect(second.report.replayed).toHaveLength(2);
    expect(second.report.next).toEqual({ lane: "restricting", after: events[18]?.id });
    expect((await sweep.run(second.report.next)).replayed).toHaveLength(18);
  });

  it("does not take scattered failures for an inbox that is down", async () => {
    let calls = 0;
    const { stripe, sweep } = setup({ wrapInbox: failingInbox(() => ++calls % 5 !== 0) });
    stripe.add(...Array.from({ length: 20 }, () => refunded()));
    const { report } = await incomplete(sweep.run());
    expect(report).toMatchObject({ checked: 20, next: null });
    expect(report.notStored).toHaveLength(16);
  });

  it.each([
    ["the first page", 1, 0, null],
    ["a later page", 2, 100, "last"],
  ] as const)("keeps what it has when Stripe fails on %s, and goes on from there", async (_, page, stored, after) => {
    const { h, stripe, sweep } = setup();
    const events = Array.from({ length: 150 }, (_, index) => refunded({ id: `ch_${index}` }));
    stripe.add(...events);
    let down = true;
    stripe.before = (number) => {
      if (down && number === page) throw new StripeApiError("unavailable");
    };
    const { failure, report } = await incomplete(sweep.run());
    expect(failure).toBe("stripe_unavailable");
    expect(h.inbox.all()).toHaveLength(stored);
    expect(report.next).toEqual({ lane: "restricting", after: after && events[50]?.id });
    down = false;
    expect((await sweep.run(report.next)).replayed).toHaveLength(150 - stored);
  });

  it("does not wait forever for Stripe or for the inbox", async () => {
    const never = () => new Promise<never>(() => undefined);
    const hungStripe = setup({ sweep: { callTimeoutMs: 10 } });
    hungStripe.stripe.before = never;
    expect((await incomplete(hungStripe.sweep.run())).failure).toBe("call_timeout");

    const hungInbox = setup({ sweep: { callTimeoutMs: 10 }, wrapInbox: failingInbox(() => true, never) });
    hungInbox.stripe.add(refunded());
    const { report } = await incomplete(hungInbox.sweep.run());
    expect(report.notStored).toMatchObject([{ failure: "call_timeout" }]);
  });

  it("stops at a page that is empty but says there is more", async () => {
    const { stripe, sweep } = setup();
    stripe.listEvents = async () => ({ events: [], hasMore: true });
    expect((await incomplete(sweep.run())).failure).toBe("stripe_unavailable");
  });

  it("reports an event it cannot read, by field and never by value, and goes on", async () => {
    const { h, stripe, sweep } = setup();
    const unreadable = refunded({ id: 7, payment_intent: { email: BUYER_EMAIL } });
    const nextOne = refunded();
    stripe.add(nextOne, unreadable);
    const report = await sweep.run();
    expect(report.unreadable).toEqual([
      {
        eventId: unreadable.id,
        eventType: "charge.refunded",
        fields: ["data.object.payment_intent", "data.object.id"],
      },
    ]);
    expect(report.replayed.map(({ eventId }) => eventId)).toEqual([nextOne.id]);
    expect(h.inbox.all()).toHaveLength(1);
  });

  it("stores nothing with a key for the other mode", async () => {
    const { h, stripe, sweep } = setup({ livemode: true });
    stripe.add(refunded(), paid());
    await expect(sweep.run()).rejects.toThrow(WrongStripeModeError);
    expect(h.inbox.all()).toEqual([]);
  });

  it("skips a type it did not ask for", async () => {
    const { h, stripe, sweep } = setup();
    stripe.listEvents = async ({ types }) => ({
      events: types.includes("refund.created") ? [stripeEvent("customer.created", { id: "cus_1" }) as never] : [],
      hasMore: false,
    });
    expect(await sweep.run()).toMatchObject({ checked: 1, replayed: [] });
    expect(h.inbox.all()).toEqual([]);
  });

  it("puts no personal data in the report, the error or the inbox", async () => {
    let failing = "";
    const { h, stripe, sweep } = setup({ wrapInbox: failingInbox((id) => id === failing) });
    const events = [paid(), refunded(), refunded({ id: { email: BUYER_EMAIL }, payment_intent: 1 }), refunded()] as const;
    stripe.add(...events);
    expect(JSON.stringify(events)).toContain(BUYER_EMAIL);
    failing = events[3].id;
    const error = await incomplete(sweep.run());
    expect(error.report.notStored).toHaveLength(1);
    expect(error.report.unreadable).toHaveLength(1);
    expect(error.cause).toBeUndefined();
    const said = Object.getOwnPropertyNames(error).map((key) => JSON.stringify(Reflect.get(error, key)));
    expect(said.join() + JSON.stringify(h.inbox.all())).not.toContain(BUYER_EMAIL);
  });
});
