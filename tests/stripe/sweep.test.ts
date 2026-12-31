import { inspect } from "node:util";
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
  type SweepFailure,
  type SweepOptions,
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
    const after = wanted.findIndex(({ id }) => id === request.startingAfter);
    // Stripe answers with an error too, if it does not know the id.
    if (request.startingAfter !== null && after === -1) throw new StripeApiError("rejected");
    const from = after + 1;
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
/** Neither the charge nor its payment can be read. */
const UNREADABLE = { id: 7, payment_intent: { email: BUYER_EMAIL } };
const otherPayment = (index: number) =>
  paid({ id: `cs_other_${index}`, payment_intent: `pi_other_${index}`, metadata: { order_id: `ord_other_${index}` } });

const manyRefunds = (count: number) =>
  Array.from({ length: count }, (_, index) => refunded({ id: `ch_${index}`, payment_intent: `pi_${index}` }));

/** Fails for the events that `down` picks. */
const failingInbox =
  (down: (eventId: string) => boolean, fail = (): Promise<never> => Promise.reject(new Error(BUYER_EMAIL))) =>
  (inbox: WebhookInbox): WebhookInbox =>
    Object.assign(Object.create(inbox) as WebhookInbox, {
      insertIfNew: (...args: Parameters<WebhookInbox["insertIfNew"]>) =>
        down(args[0].eventId) ? fail() : inbox.insertIfNew(...args),
    });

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
  // Every type we handle, so one that is added later has to pass as well.
  const everyType = HANDLED_EVENT_TYPES.filter((type) => !type.startsWith("checkout.")).map(
    (type): [string, Record<string, unknown>] => {
      if (type.startsWith("charge.dispute.")) return [type, dispute()];
      return [type, type.startsWith("refund.") ? refund() : charge()];
    },
  );

  it.each([
    ...everyType,
    ["refund.created", refund({ status: "pending" })],
    ["refund.failed", refund({ status: "failed" })],
    ["charge.refunded", charge({ amount_refunded: 1, refunded: false })],
    ["charge.refunded", charge({ payment_intent: null })],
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
    expect(await sweep.run()).toMatchObject({ checked: 2, replayed: [] });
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

describe("a refund whose restriction was lost", () => {
  it("has its card off again, though the inbox knows the event", async () => {
    const { h, stripe, sweep } = setup();
    await pay(h, stripe);
    const event = refunded();
    stripe.add(event);
    await h.deliver(event);
    h.restrictions.dropPending(event.id);
    expect(await h.playable()).toBe(true);
    expect((await sweep.run()).replayed).toEqual([]);
    expect(await h.playable()).toBe(false);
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

  it.each<[string, SweepFailure, (refund: StripeEventJson) => Parameters<typeof setup>[0]]>([
    ["the inbox does not take", "port_failed", ({ id }) => ({ wrapInbox: failingInbox((eventId) => eventId === id) })],
    ["no page is left for", "limit_reached", () => ({ sweep: { maxPages: 1 } })],
    ["we cannot read", "event_unreadable", (refund) => {
      Object.assign(refund.data.object, UNREADABLE);
      return {};
    }],
  ])("waits while there is a refund that %s, so its card stays off", async (_, failure, options) => {
    const missed = refunded();
    const { h, stripe, sweep, newSweep } = setup(options(missed));
    stripe.add(paid(), missed, ...manyRefunds(failure === "limit_reached" ? 100 : 1));
    const error = await incomplete(sweep.run());
    expect(error.failures).toEqual([failure]);
    expect(error.report.replayed.map(({ eventType }) => eventType)).not.toContain("checkout.session.completed");
    await h.processor.drain();
    expect(await h.playable()).toBe(false);
    expect(h.orders.orderStatus(ORDER_ID)).toBe("pending_payment");

    if (failure !== "limit_reached") return;
    // With room for the refund, the payment goes in behind it.
    await newSweep({ maxPages: 3 }).run();
    await h.processor.drain();
    expect(h.orders.orderStatus(ORDER_ID)).toBe("paid");
    expect(await h.playable()).toBe(false);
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
    const withId = (id: unknown) => ({ data: [{ ...event, id }], has_more: false });
    const broken = [null, {}, { data: [event] }, { data: {}, has_more: false }, withId("ch_1"), withId(`evt_${BUYER_EMAIL}`)];
    // Whatever that was, the events are still unknown, so asking again is right.
    for (const body of broken) expect(() => parseEventPage(body)).toThrow(new StripeApiError("unavailable"));
  });
});

describe("the limits of one run", () => {
  it("are far above a busy week, and still there, if nobody sets them", async () => {
    const { stripe, sweep, h } = setup();
    let page = 0;
    stripe.listEvents = async () => {
      page += 1;
      return { events: [refunded({ id: `ch_${page}`, payment_intent: `pi_${page}` }) as never], hasMore: true };
    };
    expect((await incomplete(sweep.run())).failures).toEqual(["limit_reached"]);
    expect(page).toBe(500);

    stripe.listEvents = async () => {
      h.clock.advance(60_000);
      return { events: [refunded() as never], hasMore: true };
    };
    expect((await incomplete(sweep.run())).report.checked).toBe(9);
  });

  it("looks at every page once, even while new events come in", async () => {
    const { stripe, sweep, h } = setup();
    stripe.add(...manyRefunds(250), ...Array.from({ length: 130 }, (_, index) => otherPayment(index)));
    stripe.before = (page) => {
      if (page <= 5) stripe.add(refunded({ id: `ch_new_${page}`, payment_intent: `pi_new_${page}` }));
    };
    const report = await sweep.run();
    // The first of the new ones was there before the first page.
    expect(report.checked).toBe(381);
    expect(new Set(report.replayed.map(({ eventId }) => eventId)).size).toBe(381);
    expect(h.inbox.all()).toHaveLength(381);
    expect(stripe.requests.map(({ startingAfter }) => startingAfter === null)).toEqual([true, false, false, true, false]);
    expect((await sweep.run()).replayed).toHaveLength(4);
  });

  it("end a run that has used up its pages, and it says so", async () => {
    const { stripe, h, newSweep } = setup();
    const events = manyRefunds(250);
    stripe.add(...events);
    const error = await incomplete(newSweep({ maxPages: 2 }).run());
    expect(error.failures).toEqual(["limit_reached"]);
    expect(error.report).toMatchObject({ checked: 200, unreadable: [], notStored: [] });
    // It got the newest ones.
    expect(h.inbox.all().map(({ event }) => event.eventId)).toEqual(events.toReversed().slice(0, 200).map(({ id }) => id));
  });

  it("do not let a flood of payments keep it from a refund", async () => {
    const { stripe, newSweep, h } = setup();
    await pay(h, stripe);
    const missed = refunded();
    stripe.add(missed, ...Array.from({ length: 300 }, (_, index) => otherPayment(index)));
    const { failures, report } = await incomplete(newSweep({ maxPages: 1 }).run());
    expect(failures).toEqual(["limit_reached"]);
    expect(report.replayed.map(({ eventId }) => eventId)).toEqual([missed.id]);
    expect(await h.playable()).toBe(false);
  });

  it("end a run whose time is up, in the middle of a page if need be", async () => {
    const { stripe, h, newSweep } = setup({
      wrapInbox: (inbox) =>
        observe(inbox, async (method) => void (method === "insertIfNew" && h.clock.advance(1_000))),
    });
    stripe.add(...manyRefunds(8));
    const error = await incomplete(newSweep({ maxDurationMs: 3_000 }).run());
    expect(error.failures).toEqual(["limit_reached"]);
    expect(error.report.checked).toBe(3);
    expect(h.inbox.all()).toHaveLength(3);
    expect((await newSweep({ maxDurationMs: 60_000 }).run()).replayed).toHaveLength(5);
  });

  it.each([
    ["lookbackDays", { lookbackDays: 0 }],
    ["lookbackDays", { lookbackDays: 31 }],
    ["lookbackDays", { lookbackDays: 1.5 }],
    ["maxPages", { maxPages: 0 }],
    ["maxPages", { maxPages: 10_001 }],
    ["maxPages", { maxPages: Number.POSITIVE_INFINITY }],
    ["maxDurationMs", { maxDurationMs: 0 }],
    ["maxDurationMs", { maxDurationMs: 3_600_001 }],
    ["callTimeoutMs", { callTimeoutMs: 0 }],
    ["callTimeoutMs", { callTimeoutMs: 300_001 }],
    ["callTimeoutMs", { callTimeoutMs: Number.NaN }],
    ["pages", { pages: 3 } as SweepOptions],
  ])("cannot be switched off with %s", (name, options) => {
    const { newSweep } = setup();
    expect(() => newSweep(options)).toThrow(new RegExp(name));
  });
});

describe("when something fails", () => {
  it("stores the rest when the inbox refuses one event, says so, and the next run tries that one again", async () => {
    let broken = "";
    const { h, stripe, sweep } = setup({ wrapInbox: failingInbox((id) => id === broken) });
    // The one that fails is the last of its page.
    const events = manyRefunds(150);
    stripe.add(...events);
    broken = events[50]?.id ?? "";
    const error = await incomplete(sweep.run());
    expect(error.failures).toEqual(["port_failed"]);
    expect(error.report).toMatchObject({
      checked: 150,
      notStored: [{ eventId: broken, eventType: "charge.refunded", failure: "port_failed" }],
    });
    expect(error.report.replayed).toHaveLength(149);
    expect(stripe.requests[1]?.startingAfter).toBe(broken);
    broken = "";
    expect((await sweep.run()).replayed.map(({ eventId }) => eventId)).toEqual([events[50]?.id]);
    expect(h.inbox.all()).toHaveLength(150);
  });

  it("gives up when the inbox is down", async () => {
    const { stripe, sweep } = setup({ wrapInbox: failingInbox(() => true) });
    stripe.add(...manyRefunds(20));
    const { report, failures } = await incomplete(sweep.run());
    expect(report).toMatchObject({ checked: 5, replayed: [] });
    expect(report.notStored).toHaveLength(5);
    expect(failures).toEqual(["port_failed"]);
  });

  it("asks Stripe for no further page once the inbox is down", async () => {
    const { stripe, sweep } = setup({ wrapInbox: failingInbox(() => true) });
    stripe.add(...manyRefunds(250));
    const { report } = await incomplete(sweep.run());
    expect(report.checked).toBe(5);
    expect(stripe.requests).toHaveLength(1);
  });

  it("does not take scattered failures for an inbox that is down", async () => {
    let calls = 0;
    const { stripe, sweep } = setup({ wrapInbox: failingInbox(() => ++calls % 5 !== 0) });
    stripe.add(...manyRefunds(20));
    const { report } = await incomplete(sweep.run());
    expect(report.checked).toBe(20);
    expect(report.notStored).toHaveLength(16);
  });

  it.each([
    ["the first page", 1, 0],
    ["a later page", 2, 100],
  ])("keeps what it has when Stripe fails on %s", async (_, page, stored) => {
    const { h, stripe, sweep } = setup();
    stripe.add(...manyRefunds(150), paid());
    let down = true;
    stripe.before = (number) => {
      if (down && number === page) throw new StripeApiError("unavailable");
    };
    expect((await incomplete(sweep.run())).failures).toEqual(["stripe_unavailable"]);
    expect(h.inbox.all()).toHaveLength(stored);
    down = false;
    expect((await sweep.run()).replayed).toHaveLength(151 - stored);
  });

  it("names everything that went wrong, once each and in order", async () => {
    let calls = 0;
    const inbox = failingInbox(
      () => ++calls <= 3,
      () => (calls === 1 ? new Promise(() => undefined) : Promise.reject(new Error(BUYER_EMAIL))),
    );
    const { stripe, sweep } = setup({ wrapInbox: inbox, sweep: { callTimeoutMs: 10 } });
    stripe.add(...manyRefunds(98), refunded(UNREADABLE), ...manyRefunds(3));
    stripe.before = (page) => {
      if (page === 2) throw new StripeApiError("rejected");
    };
    const error = await incomplete(sweep.run());
    expect(error.failures).toEqual(["call_timeout", "port_failed", "event_unreadable", "stripe_rejected"]);
    expect(error.message).toBe(
      "Stripe event sweep did not finish: call_timeout, port_failed, event_unreadable, stripe_rejected",
    );
  });

  it("does not wait forever for Stripe or for the inbox", async () => {
    const never = () => new Promise<never>(() => undefined);
    const hungStripe = setup({ sweep: { callTimeoutMs: 10 } });
    hungStripe.stripe.before = never;
    expect((await incomplete(hungStripe.sweep.run())).failures).toEqual(["call_timeout"]);

    const hungInbox = setup({ sweep: { callTimeoutMs: 10 }, wrapInbox: failingInbox(() => true, never) });
    hungInbox.stripe.add(refunded());
    const { report } = await incomplete(hungInbox.sweep.run());
    expect(report.notStored).toMatchObject([{ failure: "call_timeout" }]);
  });

  it("tells nothing of what a broken adapter answers", async () => {
    const forged = (): never => {
      throw Object.assign(new WrongStripeModeError(), { detail: BUYER_EMAIL, cause: BUYER_EMAIL });
    };
    const trapped = (answer: object, key: string) =>
      Object.defineProperty({ ...answer }, key, { get: forged, enumerable: true });
    const event = refunded();
    const page = { events: [event], hasMore: false };
    for (const answer of [
      trapped(page, "events"),
      trapped(page, "hasMore"),
      { ...page, events: [trapped(event, "id")] },
      { ...page, events: [trapped(event, "livemode")] },
      // The report would name both of these as unreadable, by their ids.
      { ...page, events: [{ id: BUYER_EMAIL }] },
      { ...page, events: [{ id: { email: BUYER_EMAIL } }] },
      { ...page, events: [{ ...event, data: trapped(event.data, "object") }] },
      { ...page, events: [{ ...event, data: { object: trapped(event.data.object, "payment_intent") } }] },
      { ...page, events: BUYER_EMAIL },
      { ...page, hasMore: BUYER_EMAIL },
      BUYER_EMAIL,
      undefined,
    ]) {
      const { h, stripe, sweep } = setup();
      stripe.listEvents = async () => answer as StripeEventPage;
      const error = await incomplete(sweep.run());
      expect(error.failures).toEqual(["port_failed"]);
      expect(error.cause).toBeUndefined();
      expect(inspect(error, { depth: null })).not.toContain(BUYER_EMAIL);
      expect(h.inbox.all()).toEqual([]);
    }
  });

  it("reads a clock that fails as a failure of its own, before it asks for anything", async () => {
    for (const now of [
      () => new Date(Number.NaN),
      () => {
        throw new Error(BUYER_EMAIL);
      },
    ]) {
      const { h, stripe } = setup();
      const sweep = new StripeEventSweep({ livemode: false, inbox: h.inbox, stripe, clock: { now } });
      const error: unknown = await sweep.run().catch((reason: unknown) => reason);
      expect(error).toMatchObject({ name: "PortError", code: "port_failed" });
      expect(inspect(error, { depth: null })).not.toContain(BUYER_EMAIL);
      expect(stripe.requests).toEqual([]);
    }
    // Later on, there is a report to give.
    const { h, stripe } = setup();
    stripe.add(refunded());
    let reads = 0;
    const now = () => (++reads > 2 ? new Date(Number.NaN) : h.clock.now());
    const error = await incomplete(new StripeEventSweep({ livemode: false, inbox: h.inbox, stripe, clock: { now } }).run());
    expect(error.failures).toEqual(["port_failed"]);
  });

  it("lets no adapter change what the next run asks for", async () => {
    const { stripe, newSweep } = setup();
    const list = stripe.listEvents.bind(stripe);
    const asked: string[][] = [];
    stripe.listEvents = async (request) => {
      asked.push([...request.types]);
      const page = await list(request);
      (request.types as string[]).length = 0;
      return page;
    };
    await newSweep().run();
    await newSweep().run();
    expect(asked.slice(2)).toEqual(asked.slice(0, 2));
    expect(asked.flat()).toHaveLength(2 * HANDLED_EVENT_TYPES.length);
  });

  it("stops at a page that is empty but says there is more", async () => {
    const { stripe, sweep } = setup();
    stripe.listEvents = async () => ({ events: [], hasMore: true });
    expect((await incomplete(sweep.run())).failures).toEqual(["stripe_unavailable"]);
  });

  it("reports an event it cannot read, by field and never by value, and goes on", async () => {
    const { h, stripe, sweep } = setup();
    const unreadable = Array.from({ length: 6 }, () => refunded(UNREADABLE));
    const nextOne = refunded();
    stripe.add(nextOne, ...unreadable);
    const { report, failures } = await incomplete(sweep.run());
    expect(failures).toEqual(["event_unreadable"]);
    expect(report.unreadable).toHaveLength(6);
    expect(report.unreadable[5]).toEqual({
      eventId: unreadable[0]?.id,
      eventType: "charge.refunded",
      fields: ["data.object.payment_intent", "data.object.id"],
    });
    expect(report.replayed.map(({ eventId }) => eventId)).toEqual([nextOne.id]);
    expect(h.inbox.all()).toHaveLength(1);
  });

  it.each([true, false])("stores nothing with a key for the other mode, if livemode is %s", async (livemode) => {
    const { h, stripe, sweep } = setup({ livemode });
    stripe.add(...[refunded(), paid()].map((event) => ({ ...event, livemode: !livemode })));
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
