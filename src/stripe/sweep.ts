import { z } from "zod";
import type { StripeHttpRequest } from "./checkout.js";
import { STRIPE_API_VERSION } from "./config.js";
import {
  HANDLED_EVENT_TYPES,
  toInboxEvent,
  UnexpectedEventShapeError,
  type HandledEventType,
} from "./events.js";
import { callPort, failureCodeOf, readClock, StripeApiError, type FailureCode } from "./failures.js";
import { storeEvent, WrongStripeModeError } from "./intake.js";
import { systemClock, type Clock, type WebhookInbox } from "./ports.js";

/** Stripe's own limit for one page. */
const PAGE_SIZE = 100;
const DAY_SECONDS = 24 * 60 * 60;
/** After this many in a row, the inbox is down. It is not one bad event. */
const GIVE_UP_AFTER_FAILURES = 5;

export interface ListEventsRequest {
  types: readonly HandledEventType[];
  /** Unix seconds. Events created at this second are included. */
  createdFrom: number;
  /** The last event of the page before. Null for the newest events. */
  startingAfter: string | null;
  limit: number;
}

/** As Stripe sent them, so with the buyer's personal data. Never log or keep one. */
export type ListedEvent = { id: string } & Record<string, unknown>;

export interface StripeEventPage {
  /** Newest first. */
  events: ListedEvent[];
  hasMore: boolean;
}

/** The id goes into the report as it is, so it has to be one. The rest is checked later, one by one. */
const ListedEvents = z.array(z.object({ id: z.string().regex(/^evt_[A-Za-z0-9_]{1,250}$/) }).passthrough());
/** What the port answers. */
const AnsweredPage = z.object({ events: ListedEvents, hasMore: z.boolean() });

/** A port of its own, because it needs more access to Stripe than `StripeApi` does. */
export interface StripeEventsApi {
  /** One page of `GET /v1/events`. Fails with `StripeApiError`. */
  listEvents(request: ListEventsRequest): Promise<StripeEventPage>;
}

const SweepOptionsSchema = z
  .object({
    /** How far back to look. Stripe keeps events for 30 days. */
    lookbackDays: z.number().int().min(1).max(30).default(3),
    /** Pages of 100 events in one run. */
    maxPages: z.number().int().min(1).max(10_000).default(500),
    /** After this, a run starts on no further page or event. It only finishes the one it is at. */
    maxDurationMs: z.number().int().min(1).max(3_600_000).default(600_000),
    /** Reading one page or storing one event counts as failed if it takes longer. */
    callTimeoutMs: z.number().int().min(1).max(300_000).default(10_000),
  })
  .strict();
export type SweepOptions = z.input<typeof SweepOptionsSchema>;

/**
 * Refunds and disputes go first, and payments only once every one of those is stored. Otherwise a
 * run could mark an order paid whose refund it has not stored, and turn a refunded card on.
 */
const isPayment = (type: HandledEventType): boolean => type.startsWith("checkout.session.");
const isIn = (types: readonly HandledEventType[], type: unknown): type is HandledEventType =>
  (types as readonly unknown[]).includes(type);
const PASSES: readonly HandledEventType[][] = [
  HANDLED_EVENT_TYPES.filter((type) => !isPayment(type)),
  HANDLED_EVENT_TYPES.filter(isPayment),
];

export interface SweepReport {
  /** Events Stripe listed and this run looked at. */
  checked: number;
  /**
   * Events the inbox did not have, and has now. The card of a refund or dispute is already off, if we
   * can match its payment. Each one is a webhook that did not arrive, or that had not arrived yet.
   */
  replayed: { eventId: string; eventType: string; createdAt: number }[];
  /** Of a type we handle, but not in a shape we can read. The webhook answers 500 to the same event. */
  unreadable: { eventId: string; eventType: string | null; fields: string[] }[];
  /** The inbox failed on these. The event can be in, and its restriction not. The next run tries again. */
  notStored: { eventId: string; eventType: string; failure: FailureCode }[];
}

export type SweepFailure =
  /** Stripe or the inbox failed. */
  | FailureCode
  /** `SweepReport.unreadable` has the events. */
  | "event_unreadable"
  /** Stripe's list does not add up, so it can have left events out. See `newPageCheck`. */
  | "list_inconsistent"
  /** The run used up its pages or its time, or was told to stop, before it was through. */
  | "limit_reached";

/**
 * The run did not finish, so events of the period can be missing in the inbox. `report` covers what was
 * done, and `failures` says what went wrong, each once and in the order it came up.
 */
export class SweepIncompleteError extends Error {
  override readonly name = "SweepIncompleteError";
  constructor(
    readonly report: SweepReport,
    readonly failures: readonly SweepFailure[],
    /**
     * Where this run began to look, in Unix seconds. The next run has to get it as `from`. Its own
     * period starts later, and nobody would look at what lies between.
     */
    readonly nextFrom: number,
  ) {
    super(`Stripe event sweep did not finish: ${failures.join(", ")}`);
  }
}

/**
 * Looks at the pages of one pass in turn, and says for each if it can follow the ones before. Every
 * event has to be of a type we asked for, come once, and be no newer than the one before it. Only the
 * first page may be empty, and then there is no other.
 */
function newPageCheck(types: readonly HandledEventType[]): (page: StripeEventPage) => boolean {
  const seen = new Set<string>();
  let oldest = Number.POSITIVE_INFINITY;
  return ({ events, hasMore }) => {
    let addsUp = events.length > 0 || (seen.size === 0 && !hasMore);
    for (const { id, type, created } of events) {
      const isNext = typeof created === "number" && created <= oldest;
      if (!isNext || seen.has(id) || !isIn(types, type)) addsUp = false;
      seen.add(id);
      if (isNext) oldest = created;
    }
    return addsUp;
  };
}

type SweepInbox = Pick<WebhookInbox, "insertIfNew" | "ensurePending">;

/** One run on its way. */
interface Run {
  createdFrom: number;
  endMs: number;
  signal: AbortSignal | undefined;
  pagesLeft: number;
  report: SweepReport;
  failures: Set<SweepFailure>;
}

/**
 * Finds webhooks that never arrived. It lists what Stripe has sent lately and stores every event
 * with `storeEvent`, just as the webhook would have done. To an event the inbox knows, that only
 * adds a restriction that is missing. So a missed refund or dispute takes its card off as soon as
 * it is stored, if we can match its payment. A drain does the rest.
 *
 * Runs may overlap each other, the webhook and any drain.
 */
export class StripeEventSweep {
  private readonly livemode: boolean;
  private readonly inbox: SweepInbox;
  private readonly restrictingInbox: SweepInbox;
  private readonly stripe: StripeEventsApi;
  private readonly clock: Clock;
  private readonly options: z.output<typeof SweepOptionsSchema>;

  constructor(deps: {
    /** True in production. Nothing from the other mode is stored. */
    livemode: boolean;
    inbox: SweepInbox;
    /** For refunds and disputes, with a pool of its own, so that they do not wait behind payments. */
    restrictingInbox?: SweepInbox;
    stripe: StripeEventsApi;
    clock?: Clock;
    options?: SweepOptions;
  }) {
    this.livemode = deps.livemode;
    this.inbox = deps.inbox;
    this.restrictingInbox = deps.restrictingInbox ?? deps.inbox;
    this.stripe = deps.stripe;
    this.clock = deps.clock ?? systemClock;
    this.options = SweepOptionsSchema.parse(deps.options ?? {});
  }

  /**
   * One run over the whole period. It returns only if every event Stripe listed is in the inbox, and
   * throws `SweepIncompleteError` if not. The next run starts over, and needs the `nextFrom` of that
   * error as `from`. Throws `WrongStripeModeError` at an event from the other mode, and `PortError`
   * if the clock fails at the start. After `signal` fires it only finishes the page or event it is at, and
   * fails with `limit_reached`.
   */
  async run({ from, signal }: { from?: number | null; signal?: AbortSignal } = {}): Promise<SweepReport> {
    const { lookbackDays, maxPages, maxDurationMs } = this.options;
    const startMs = await readClock(this.clock);
    const start = Math.floor(startMs / 1000);
    const createdFrom = start - lookbackDays * DAY_SECONDS;
    const run: Run = {
      // No later than now, or a time in milliseconds would change nothing, and nobody would notice.
      createdFrom: Math.min(z.number().int().min(0).max(start).nullish().parse(from) ?? createdFrom, createdFrom),
      endMs: startMs + maxDurationMs,
      signal,
      pagesLeft: maxPages,
      report: { checked: 0, replayed: [], unreadable: [], notStored: [] },
      failures: new Set(),
    };
    for (const types of PASSES) {
      try {
        await this.pass(types, run);
      } catch (error) {
        if (error instanceof WrongStripeModeError) throw error;
        run.failures.add(failureCodeOf(error));
      }
      if (run.failures.size > 0) throw new SweepIncompleteError(run.report, [...run.failures], run.createdFrom);
    }
    return run.report;
  }

  /** Throws if Stripe fails, and stops early if its list does not add up, the inbox is down or a limit is reached. */
  private async pass(types: HandledEventType[], run: Run): Promise<void> {
    const { createdFrom, failures } = run;
    const outOfTime = async (): Promise<boolean> =>
      run.signal?.aborted === true || (await readClock(this.clock)) >= run.endMs;
    const canFollow = newPageCheck(types);
    let startingAfter: string | null = null;
    let failuresInARow = 0;
    let hasMore = true;
    while (hasMore) {
      if (run.pagesLeft === 0 || (await outOfTime())) {
        failures.add("limit_reached");
        return;
      }
      run.pagesLeft -= 1;
      const request: ListEventsRequest = { types: [...types], createdFrom, startingAfter, limit: PAGE_SIZE };
      // The clone reads every field here, where what the adapter throws turns into a code.
      const page: StripeEventPage = await this.call(async () =>
        AnsweredPage.parse(structuredClone(await this.stripe.listEvents(request))),
      );
      const addsUp = canFollow(page);
      if (!addsUp) failures.add("list_inconsistent");
      // Taking a card off is right whatever else is missing. Turning one on is not.
      const events = addsUp ? page.events : page.events.filter(({ type }) => isIn(HANDLED_EVENT_TYPES, type) && !isPayment(type));
      for (const listed of events) {
        if (await outOfTime()) {
          failures.add("limit_reached");
          return;
        }
        failuresInARow = (await this.replay(listed, run)) ? 0 : failuresInARow + 1;
        if (failuresInARow >= GIVE_UP_AFTER_FAILURES) return;
        startingAfter = listed.id;
      }
      if (!addsUp) return;
      hasMore = page.hasMore;
    }
  }

  /** Returns false if the inbox failed. */
  private async replay(listed: ListedEvent, { report, failures }: Run): Promise<boolean> {
    report.checked += 1;
    let event;
    try {
      event = toInboxEvent(listed);
    } catch (error) {
      if (!(error instanceof UnexpectedEventShapeError)) throw error;
      report.unreadable.push({ eventId: listed.id, eventType: error.eventType, fields: error.fields });
      failures.add("event_unreadable");
      return true;
    }
    if (event.livemode !== this.livemode) throw new WrongStripeModeError();
    // Cannot be, because only types we handle get here.
    if (!event.handled) return true;

    const { eventId, type: eventType, createdAt } = event;
    try {
      // The whole first pass, or an accounting event that cannot be stored would hold up the refunds after it.
      const inbox = event.facts.kind === "checkout_session" ? this.inbox : this.restrictingInbox;
      const stored = await this.call(() => storeEvent(inbox, event));
      if (stored === "inserted") report.replayed.push({ eventId, eventType, createdAt });
      return true;
    } catch (error) {
      const failure = failureCodeOf(error);
      report.notStored.push({ eventId, eventType, failure });
      failures.add(failure);
      return false;
    }
  }

  private call<T>(work: () => Promise<T>): Promise<T> {
    return callPort(work, this.options.callTimeoutMs);
  }
}

/** The exact HTTP request behind `StripeEventsApi.listEvents`, without the `Authorization` header. */
export function buildListEventsRequest(request: ListEventsRequest): StripeHttpRequest {
  const query = new URLSearchParams({ limit: String(request.limit), "created[gte]": String(request.createdFrom) });
  for (const type of request.types) query.append("types[]", type);
  if (request.startingAfter !== null) query.set("starting_after", request.startingAfter);
  return {
    method: "GET",
    url: `https://api.stripe.com/v1/events?${query}`,
    headers: { "Stripe-Version": STRIPE_API_VERSION },
    body: null,
  };
}

const EventPageSchema = z
  .object({ data: ListedEvents, has_more: z.boolean() })
  .transform((page): StripeEventPage => ({ events: page.data, hasMore: page.has_more }));

/** Reads Stripe's reply to `buildListEventsRequest`. The events are checked one by one later. */
export function parseEventPage(body: unknown): StripeEventPage {
  const page = EventPageSchema.safeParse(body);
  if (!page.success) throw new StripeApiError("unavailable");
  return page.data;
}
