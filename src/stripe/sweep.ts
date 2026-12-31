import { z } from "zod";
import type { StripeHttpRequest } from "./checkout.js";
import { STRIPE_API_VERSION } from "./config.js";
import {
  HANDLED_EVENT_TYPES,
  toInboxEvent,
  UnexpectedEventShapeError,
  type HandledEventType,
} from "./events.js";
import { CodedFailure, failureCodeOf, StripeApiError, type FailureCode } from "./failures.js";
import { WrongStripeModeError } from "./intake.js";
import { systemClock, type Clock, type WebhookInbox } from "./ports.js";
import { restrictionOf } from "./restrictions.js";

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
    /** A run starts nothing new after this. It can overrun by the call it is waiting for. */
    maxDurationMs: z.number().int().min(1).max(3_600_000).default(600_000),
    /** A call to Stripe or the inbox that takes longer counts as failed. */
    callTimeoutMs: z.number().int().min(1).max(300_000).default(10_000),
  })
  .strict();
export type SweepOptions = z.input<typeof SweepOptionsSchema>;

/**
 * Refunds and disputes go first, and payments only once every one of those is stored. Otherwise a
 * run could mark an order paid whose refund it has not stored, and turn a refunded card on.
 */
const isPayment = (type: HandledEventType): boolean => type.startsWith("checkout.session.");
const PASSES: readonly HandledEventType[][] = [
  HANDLED_EVENT_TYPES.filter((type) => !isPayment(type)),
  HANDLED_EVENT_TYPES.filter(isPayment),
];

export interface SweepReport {
  /** Events Stripe listed and this run looked at. */
  checked: number;
  /**
   * Events the inbox did not have, and has now. If it is a refund or dispute, the card is already
   * off. Each one is a webhook that did not arrive, or that had not arrived yet.
   */
  replayed: { eventId: string; eventType: string; createdAt: number }[];
  /** Of a type we handle, but not in a shape we can read. The webhook answers 500 to the same event. */
  unreadable: { eventId: string; eventType: string | null; fields: string[] }[];
  /** The inbox did not take these. The next run tries them again. */
  notStored: { eventId: string; eventType: string; failure: FailureCode }[];
}

export type SweepFailure =
  /** Stripe or the inbox failed. */
  | FailureCode
  /** `SweepReport.unreadable` has the events. */
  | "event_unreadable"
  /** The run used up its pages or its time, so it has not looked at the oldest events. */
  | "limit_reached";

/**
 * Not every event of the period is in the inbox. `report` covers what was done, and `failures` says
 * what went wrong, each once and in the order it came up.
 */
export class SweepIncompleteError extends Error {
  override readonly name = "SweepIncompleteError";
  constructor(
    readonly report: SweepReport,
    readonly failures: readonly SweepFailure[],
  ) {
    super(`Stripe event sweep did not finish: ${failures.join(", ")}`);
  }
}

async function withTimeout<T>(work: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new CodedFailure("call_timeout")), timeoutMs);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** One run on its way. */
interface Run {
  createdFrom: number;
  endMs: number;
  pagesLeft: number;
  report: SweepReport;
  failures: Set<SweepFailure>;
}

/**
 * Finds webhooks that never arrived. It lists what Stripe has sent lately and stores every event
 * the inbox does not have, just as the webhook would have done. So a missed refund or dispute takes
 * its card off here, before this run ends. The next drain does the rest.
 *
 * It asks the inbox nothing but `insertIfNew`, which leaves an event it knows alone. Runs may
 * overlap each other, the webhook and any drain.
 */
export class StripeEventSweep {
  private readonly livemode: boolean;
  private readonly inbox: Pick<WebhookInbox, "insertIfNew">;
  private readonly stripe: StripeEventsApi;
  private readonly clock: Clock;
  private readonly options: z.output<typeof SweepOptionsSchema>;

  constructor(deps: {
    /** True in production. Nothing from the other mode is stored. */
    livemode: boolean;
    inbox: Pick<WebhookInbox, "insertIfNew">;
    stripe: StripeEventsApi;
    clock?: Clock;
    options?: SweepOptions;
  }) {
    this.livemode = deps.livemode;
    this.inbox = deps.inbox;
    this.stripe = deps.stripe;
    this.clock = deps.clock ?? systemClock;
    this.options = SweepOptionsSchema.parse(deps.options ?? {});
  }

  /**
   * One run over the whole period, newest events first. It returns only if every event Stripe
   * listed is in the inbox, and throws `SweepIncompleteError` if not. The next run starts over, so
   * there is nothing to remember in between. Throws `WrongStripeModeError` if the API key is for
   * the other mode.
   */
  async run(): Promise<SweepReport> {
    const { lookbackDays, maxPages, maxDurationMs } = this.options;
    const startMs = this.clock.now().getTime();
    const run: Run = {
      createdFrom: Math.floor(startMs / 1000) - lookbackDays * DAY_SECONDS,
      endMs: startMs + maxDurationMs,
      pagesLeft: maxPages,
      report: { checked: 0, replayed: [], unreadable: [], notStored: [] },
      failures: new Set(),
    };
    for (const types of PASSES) {
      await this.pass(types, run);
      if (run.failures.size > 0) throw new SweepIncompleteError(run.report, [...run.failures]);
    }
    return run.report;
  }

  private async pass(types: HandledEventType[], run: Run): Promise<void> {
    const { createdFrom, failures } = run;
    const outOfTime = (): boolean => this.clock.now().getTime() >= run.endMs;
    let startingAfter: string | null = null;
    let failuresInARow = 0;
    let hasMore = true;
    while (hasMore) {
      if (run.pagesLeft === 0 || outOfTime()) {
        failures.add("limit_reached");
        return;
      }
      run.pagesLeft -= 1;
      let page: StripeEventPage;
      try {
        page = await this.call(this.stripe.listEvents({ types, createdFrom, startingAfter, limit: PAGE_SIZE }));
        // There would be nothing to go on from.
        if (page.hasMore && page.events.length === 0) throw new StripeApiError("unavailable");
      } catch (error) {
        failures.add(failureCodeOf(error));
        return;
      }
      for (const listed of page.events) {
        if (outOfTime()) {
          failures.add("limit_reached");
          return;
        }
        failuresInARow = (await this.replay(listed, run)) ? 0 : failuresInARow + 1;
        if (failuresInARow >= GIVE_UP_AFTER_FAILURES) return;
        startingAfter = listed.id;
      }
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
    // Not a type we asked for.
    if (!event.handled) return true;

    const { eventId, type: eventType, createdAt } = event;
    try {
      const stored = await this.call(this.inbox.insertIfNew(event, restrictionOf(event)));
      if (stored === "inserted") report.replayed.push({ eventId, eventType, createdAt });
      return true;
    } catch (error) {
      const failure = failureCodeOf(error);
      report.notStored.push({ eventId, eventType, failure });
      failures.add(failure);
      return false;
    }
  }

  private call<T>(work: Promise<T>): Promise<T> {
    return withTimeout(work, this.options.callTimeoutMs);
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
  .object({
    data: z.array(z.object({ id: z.string().regex(/^evt_[A-Za-z0-9_]{1,250}$/) }).passthrough()),
    has_more: z.boolean(),
  })
  .transform((page): StripeEventPage => ({ events: page.data, hasMore: page.has_more }));

/** Reads Stripe's reply to `buildListEventsRequest`. The events are checked one by one later. */
export function parseEventPage(body: unknown): StripeEventPage {
  const page = EventPageSchema.safeParse(body);
  if (!page.success) throw new StripeApiError("unavailable");
  return page.data;
}
