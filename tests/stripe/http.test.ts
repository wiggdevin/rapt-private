import { once } from "node:events";
import { createServer } from "node:http";
import { inspect } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as buyerRequests from "../../src/stripe/buyer.js";
import * as checkoutRequests from "../../src/stripe/checkout.js";
import * as sweepRequests from "../../src/stripe/sweep.js";
import {
  buildCheckoutSessionRequest,
  buildListEventsRequest,
  buildPaymentIntentRequest,
  CHECKOUT_WINDOW_SECONDS,
  CheckoutError,
  CheckoutService,
  StripeEventSweep,
  InMemoryOrderCommands,
  InMemoryRestrictions,
  ManualClock,
  checkoutIdempotencyKey,
  createStripeApi,
  createStripeEventsApi,
  StripeApiError,
  type CreateCheckoutSessionParams,
  type ListEventsRequest,
  type StripeApiErrorKind,
  type StripeHttpRequest,
} from "../../src/stripe/index.js";
import {
  BUYER_EMAIL, CHARGE_ID, CHECKOUT_CONFIG, harness, order, ORDER_ID, PAYMENT_ID, session, START, START_SECONDS, stripeEvent, TOTAL,
} from "./support.js";

const key = (kind: string, mode: string) => [kind, mode, "x".repeat(28)].join("_");
const apiKey = key("sk", "test");
const readKey = key("rk", "test");
const config = { apiKey, livemode: CHECKOUT_CONFIG.livemode };
const page = {
  types: ["charge.refunded", "charge.dispute.created"], limit: 100, startingAfter: "evt_123", createdFrom: START_SECONDS,
} satisfies ListEventsRequest;
const params: CreateCheckoutSessionParams = {
  orderId: ORDER_ID, currency: "USD", successUrl: CHECKOUT_CONFIG.successUrl, cancelUrl: CHECKOUT_CONFIG.cancelUrl, shippingCountries: ["US"],
  expiresAt: START_SECONDS + 7200, lines: [{ description: "Card & shipping", quantity: 1, unitAmountMinor: TOTAL.amountMinor }],
};
const idempotencyKey = checkoutIdempotencyKey(ORDER_ID);
const url = "https://checkout.stripe.com/c/pay/cs_test_100";
const reply = session({ url, expires_at: params.expiresAt, livemode: false });
const message = "provider detail";
const detail = [apiKey, readKey, BUYER_EMAIL, url, message].join(" ");
const requestId = "req_Test123";
const headers = { "Request-Id": requestId };

function checkPrivate(value: unknown) {
  const text = [String(value), JSON.stringify(value), inspect(value, { showHidden: true, depth: null })].join(" ");
  for (const marker of [apiKey, readKey, BUYER_EMAIL, url, message]) expect(text.includes(marker)).toBe(false);
}

async function failed(work: Promise<unknown>, kind: StripeApiErrorKind = "unavailable", id?: string) {
  const error = await work.catch((reason: unknown) => reason);
  expect(error).toBeInstanceOf(StripeApiError);
  if (!(error instanceof StripeApiError)) throw new Error();
  checkPrivate(error);
  expect(error.kind).toBe(kind);
  expect(error.requestId).toBe(id);
  expect(error.cause).toBeUndefined();
}

async function checkRequest([address, init]: Parameters<typeof fetch>, request: StripeHttpRequest, expectedKey: string) {
  expect(address).toBe(request.url);
  expect(new URL(String(address)).origin).toBe("https://api.stripe.com");
  expect(init?.method).toBe(request.method);
  expect(init?.redirect).toBe("error");
  expect(init?.signal).toBeInstanceOf(AbortSignal);
  const sent = new Headers(init?.headers);
  expect(sent.get("authorization") === `Bearer ${expectedKey}`).toBe(true);
  sent.delete("authorization");
  if (request.body === null) {
    expect(init?.body).toBeNull();
  } else {
    expect(init?.body).toBeInstanceOf(ReadableStream);
    expect(await new Response(init?.body).text()).toBe(request.body);
    expect(sent.get("content-length")).toBe(String(Buffer.byteLength(request.body)));
    sent.delete("content-length");
  }
  expect([...sent]).toEqual([...new Headers(request.headers)]);
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function checkoutWith(send: typeof fetch) {
  const clock = new ManualClock(START);
  const orders = new InMemoryOrderCommands(new InMemoryRestrictions());
  orders.addOrder(order());
  const stripe = createStripeApi({ ...config, fetch: send });
  return { clock, orders, checkout: new CheckoutService({ clock, orders, config: CHECKOUT_CONFIG, stripe }) };
}

describe("Stripe HTTP clients", () => {
  it("keeps the two ports separate and uses the existing wire contracts", async () => {
    const send = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json(reply))
      .mockResolvedValueOnce(Response.json({ latest_charge: CHARGE_ID }))
      .mockResolvedValueOnce(Response.json({ data: [{ id: "evt_a", created: START_SECONDS }], has_more: true }));
    const stripe = createStripeApi({ ...config, fetch: send });
    const events = createStripeEventsApi({ ...config, apiKey: readKey, fetch: send });
    expect(Object.keys(stripe).sort()).toEqual(["createCheckoutSession", "getBuyer", "getChargeId"]);
    expect(Object.keys(events)).toEqual(["listEvents"]);
    expect(await stripe.createCheckoutSession(params, idempotencyKey)).toEqual({
      id: reply.id, url, total: TOTAL, expiresAt: params.expiresAt, livemode: false,
    });
    expect(await stripe.getChargeId(PAYMENT_ID)).toBe(CHARGE_ID);
    expect(await events.listEvents(page)).toEqual({ events: [{ id: "evt_a", created: START_SECONDS }], hasMore: true });
    await checkRequest(send.mock.calls[0]!, buildCheckoutSessionRequest(params, idempotencyKey), apiKey);
    await checkRequest(send.mock.calls[1]!, buildPaymentIntentRequest(PAYMENT_ID), apiKey);
    await checkRequest(send.mock.calls[2]!, buildListEventsRequest(page), readKey);
    checkPrivate(stripe);
    checkPrivate(events);
  });

  it("reads the buyer of one session, and keeps what the buyer typed out of an error", async () => {
    const id = "cs_test_100";
    const person = { id, customer_details: { email: BUYER_EMAIL.toUpperCase(), name: detail } };
    const send = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json(person))
      .mockResolvedValueOnce(Response.json({ ...person, id: "cs_test_200" }, { headers }));
    const stripe = createStripeApi({ ...config, fetch: send });
    expect(await stripe.getBuyer(id)).toMatchObject({ email: BUYER_EMAIL, shipTo: null });
    await checkRequest(send.mock.calls[0]!, buyerRequests.buildBuyerRequest(id), apiKey);
    await failed(stripe.getBuyer(id), "unavailable", requestId);
    await expect(stripe.getBuyer("../refunds")).rejects.toThrow("Cannot build Stripe request");
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("sends one complete checkout POST on loopback even when the server returns 421", async () => {
    const expected = Buffer.from(buildCheckoutSessionRequest(params, idempotencyKey).body!);
    let requests = 0;
    const chunks: Buffer[] = [];
    const server = createServer((req, res) => {
      requests++;
      req.on("data", chunk => chunks.push(chunk));
      req.on("end", () => res.writeHead(421).end(JSON.stringify({ error: { type: "idempotency_error" } })));
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error();
      const local = `http://127.0.0.1:${address.port}/`;
      const stripe = createStripeApi({ ...config, fetch: (_, init) => fetch(local, init) });
      const first = once(server, "request");
      await failed(stripe.createCheckoutSession(params, idempotencyKey));
      // A replay can reach the server after fetch has already rejected.
      await new Promise(resolve => setTimeout(resolve, 50));
      expect(requests).toBe(1);
      const [req] = await first;
      expect(req.method).toBe("POST");
      expect(req.headers["idempotency-key"]).toBe(idempotencyKey);
      expect(req.headers["content-length"]).toBe(String(expected.length));
      expect(req.headers["transfer-encoding"]).toBeUndefined();
      expect(Buffer.concat(chunks)).toEqual(expected);
    } finally {
      const closed = once(server, "close");
      server.close();
      server.closeAllConnections();
      await closed;
    }
  });

  it("repeats only at the caller's request, under the same key after a lost reply", async () => {
    const send = vi.fn<typeof fetch>().mockRejectedValueOnce(new Error(detail)).mockResolvedValueOnce(Response.json(reply));
    const stripe = createStripeApi({ ...config, fetch: send });
    await failed(stripe.createCheckoutSession(params, idempotencyKey));
    expect(send).toHaveBeenCalledTimes(1);
    expect((await stripe.createCheckoutSession(params, idempotencyKey)).id).toBe(reply.id);
    expect(send).toHaveBeenCalledTimes(2);
    for (const call of send.mock.calls) await checkRequest(call, buildCheckoutSessionRequest(params, idempotencyKey), apiKey);
  });

  it("can recover a session after the window for new sessions closes", async () => {
    const send = vi.fn<typeof fetch>()
      .mockRejectedValueOnce(new Error(detail))
      .mockResolvedValueOnce(Response.json({ url }))
      .mockResolvedValueOnce(Response.json({ ...reply, expires_at: START_SECONDS + CHECKOUT_WINDOW_SECONDS }));
    const { checkout, clock, orders } = checkoutWith(send);
    await failed(checkout.start(ORDER_ID));
    clock.advance((CHECKOUT_WINDOW_SECONDS - 60) * 1000);
    await expect(checkout.start(ORDER_ID)).rejects.toMatchObject({ name: "CheckoutError", code: "session_mismatch" });
    expect((await checkout.start(ORDER_ID)).sessionId).toBe(reply.id);
    expect(send).toHaveBeenCalledTimes(3);
    const saved = (await orders.getCheckoutOrder(ORDER_ID))!.checkout!;
    for (const call of send.mock.calls) await checkRequest(call, buildCheckoutSessionRequest(saved.request, idempotencyKey), apiKey);
  });

  it("closes the window only for a definite refusal after a lost response", async () => {
    const send = vi.fn<typeof fetch>()
      .mockRejectedValueOnce(new Error(detail))
      .mockResolvedValueOnce(Response.json({ error: { type: "api_error" } }, { status: 400 }))
      .mockResolvedValueOnce(Response.json({ error: { type: "invalid_request_error" } }, { status: 400 }));
    const { checkout, clock } = checkoutWith(send);
    await failed(checkout.start(ORDER_ID));
    clock.advance((CHECKOUT_WINDOW_SECONDS - 60) * 1000);
    await failed(checkout.start(ORDER_ID));
    await expect(checkout.start(ORDER_ID)).rejects.toMatchObject({ name: "CheckoutError", code: "checkout_window_closed" });
  });

  it("refuses invalid settings before sending anything", () => {
    const send = vi.fn<typeof fetch>();
    for (const make of [createStripeApi, createStripeEventsApi]) {
      for (const invalid of [
        { apiKey: key("pk", "test") }, { apiKey: key("rk", "live") }, { apiKey: readKey + "\n" },
        { apiKey: "" }, { livemode: true }, { livemode: "false" as never },
        { timeoutMs: 0 }, { timeoutMs: Infinity }, { timeoutMs: 1.5 }, { timeoutMs: 300_001 },
      ]) {
        expect(() => make({ ...config, apiKey: readKey, fetch: send, ...invalid })).toThrow(/^Invalid Stripe client configuration$/);
      }
    }
    expect(() => createStripeEventsApi({ ...config, fetch: send })).toThrow(/^Invalid Stripe client configuration$/);
    expect(() => createStripeApi({ ...config, apiKey: key("sk", "live"), fetch: send })).toThrow();
    expect(send).not.toHaveBeenCalled();
  });

  it.each(["test", "live"])("accepts matching restricted keys in %s mode", async mode => {
    const send = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ latest_charge: CHARGE_ID }))
      .mockResolvedValueOnce(Response.json({ data: [], has_more: false }));
    const options = { livemode: mode === "live", apiKey: key("rk", mode), fetch: send };
    expect(await createStripeApi(options).getChargeId(PAYMENT_ID)).toBe(CHARGE_ID);
    expect(await createStripeEventsApi({ ...options, apiKey: options.apiKey + "a" }).listEvents(page))
      .toEqual({ events: [], hasMore: false });
  });

  it.each([401, 403, 409, 429, 500, 502, 503, 504, 599])("uses HTTP %i before the error type", async status => {
    const send = vi.fn<typeof fetch>().mockResolvedValue(Response.json(
      { error: { type: "idempotency_error", message: detail } }, { status, headers },
    ));
    await failed(createStripeApi({ ...config, fetch: send }).createCheckoutSession(params, idempotencyKey), "unavailable", requestId);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it.each([
    [400, "idempotency_error", "idempotency_mismatch"],
    [422, "idempotency_error", "idempotency_mismatch"],
    [400, "invalid_request_error", "rejected"],
    [400, "card_error", "rejected"],
    [402, "invalid_request_error", "rejected"],
    [402, "card_error", "rejected"],
    [404, "invalid_request_error", "rejected"],
    [404, "card_error", "rejected"],
    [400, "api_error", "unavailable"],
    [400, "rate_limit_error", "unavailable"],
    [400, "another_error", "unavailable"],
    [400, "invalid_Request_error", "unavailable"],
    [400, "card_error2", "unavailable"],
    [402, "api_error", "unavailable"],
    [404, "rate_limit_error", "unavailable"],
    [408, "invalid_request_error", "unavailable"],
    [421, "invalid_request_error", "unavailable"],
    [422, "card_error", "unavailable"],
    [424, "invalid_request_error", "unavailable"],
    [499, "card_error", "unavailable"],
  ] as const)("maps HTTP %i and %s to %s", async (status, type, expected) => {
    const send = async () => Response.json({ error: { type, message: detail } }, { status, headers });
    await failed(createStripeApi({ ...config, fetch: send }).createCheckoutSession(params, idempotencyKey), expected, requestId);
    await failed(createStripeEventsApi({ ...config, apiKey: readKey, fetch: send }).listEvents(page), expected, requestId);
  });

  it.each([301, 302, 303, 307, 308])("refuses redirect %i without following Location", async status => {
    const send = vi.fn<typeof fetch>().mockResolvedValue(Response.redirect("https://other.invalid/", status));
    await failed(createStripeApi({ ...config, fetch: send }).getChargeId(PAYMENT_ID));
    expect(send).toHaveBeenCalledTimes(1);
    await checkRequest(send.mock.calls[0]!, buildPaymentIntentRequest(PAYMENT_ID), apiKey);
  });

  it("keeps only a single well-formed request id from the headers", async () => {
    for (const id of [detail, "req_" + apiKey, "req_", "req_a, req_b", "req_" + "x".repeat(65), "not_a_request"]) {
      const send = async () => Response.json({ error: { type: "card_error", message: detail, request_id: requestId } },
        { status: 402, headers: { "Request-Id": id } });
      const stripe = createStripeApi({ ...config, fetch: send });
      await failed(stripe.createCheckoutSession(params, idempotencyKey), "rejected");
      checkPrivate(stripe);
    }
  });

  it.each([200, 400])("keeps the outcome unknown for an unreadable HTTP %i", async status => {
    for (const body of ["", detail,
      Buffer.concat([Buffer.from('{"error":{"type":"card_error","message":"'), Buffer.from([255]), Buffer.from('"}}')]),
      new ReadableStream({ start(controller) { controller.error(new Error(detail)); } }),
    ]) {
      const send = async () => new Response(body, { status, headers });
      await failed(createStripeApi({ ...config, fetch: send }).createCheckoutSession(params, idempotencyKey), "unavailable", requestId);
    }
  });

  it.each([null, {}, { error: { message: detail } }, { ...reply, url: detail }])(
    "distinguishes unusable session JSON from a malformed error reply (%#)", async body => {
      const send = vi.fn<typeof fetch>()
        .mockResolvedValueOnce(Response.json(body, { headers }))
        .mockResolvedValueOnce(Response.json(body, { status: 400, headers }));
      const stripe = createStripeApi({ ...config, fetch: send });
      const error = await stripe.createCheckoutSession(params, idempotencyKey).catch(reason => reason);
      expect(error).toBeInstanceOf(CheckoutError);
      expect(error).toMatchObject({ message: "session_mismatch", code: "session_mismatch" });
      expect(error.cause).toBeUndefined();
      checkPrivate(error);
      await failed(stripe.createCheckoutSession(params, idempotencyKey), "unavailable", requestId);
    });

  it("only reports a session mismatch from the checkout parser itself", async () => {
    const mismatch = new CheckoutError("session_mismatch", detail);
    const send = vi.fn<typeof fetch>().mockRejectedValueOnce(mismatch).mockImplementation(async () => Response.json(reply));
    const stripe = createStripeApi({ ...config, fetch: send });
    await failed(stripe.createCheckoutSession(params, idempotencyKey));
    vi.spyOn(checkoutRequests, "parsePaymentIntentCharge").mockImplementation(() => { throw mismatch; });
    await failed(stripe.getChargeId(PAYMENT_ID));
    vi.spyOn(checkoutRequests, "parseCheckoutSessionResponse")
      .mockImplementationOnce(() => { throw new CheckoutError("invalid_order", detail); })
      .mockImplementationOnce(() => { throw mismatch; });
    await failed(stripe.createCheckoutSession(params, idempotencyKey));
    const error = await stripe.createCheckoutSession(params, idempotencyKey).catch(reason => reason);
    expect(error).not.toBe(mismatch);
    expect(error).toBeInstanceOf(CheckoutError);
    expect(error.message).toBe("session_mismatch");
    checkPrivate(error);
  });

  it("refuses a missing charge or unusable event page and keeps errors from the transport private", async () => {
    const send = async () => Response.json({ latest_charge: null, data: [{ id: detail }], has_more: false }, { headers });
    await failed(createStripeApi({ ...config, fetch: send }).getChargeId(PAYMENT_ID), "unavailable", requestId);
    await failed(createStripeEventsApi({ ...config, apiKey: readKey, fetch: send }).listEvents(page), "unavailable", requestId);
    const forged = Object.assign(new StripeApiError("rejected", requestId), { extra: detail });
    const stripe = createStripeApi({ ...config, fetch: async () => { throw forged; } });
    await failed(stripe.createCheckoutSession(params, idempotencyKey));
  });

  it("reports a fixed local error before fetch for invalid inputs or an unexpected origin", async () => {
    const send = vi.fn<typeof fetch>();
    const stripe = createStripeApi({ ...config, fetch: send });
    vi.spyOn(sweepRequests, "buildListEventsRequest").mockReturnValue({ ...buildListEventsRequest(page), url: "https://other.invalid/" });
    const events = createStripeEventsApi({ ...config, apiKey: readKey, fetch: send });
    for (const work of [
      () => stripe.getChargeId(".."),
      () => stripe.createCheckoutSession({ ...params, get lines(): never { throw new Error(detail); } }, idempotencyKey),
      () => events.listEvents(page),
    ]) {
      const error = await work().catch(reason => reason);
      expect(error.constructor).toBe(Error);
      expect(error.message).toBe("Cannot build Stripe request");
      expect(error.cause).toBeUndefined();
      checkPrivate(error);
    }
    expect(send).not.toHaveBeenCalled();
  });

  it("classifies local request failures at checkout, in the processor and in the sweep", async () => {
    const send = vi.fn<typeof fetch>();
    const broken = (): never => { throw Object.assign(new StripeApiError("rejected"), { cause: detail }); };
    vi.spyOn(checkoutRequests, "buildCheckoutSessionRequest").mockImplementation(broken);
    vi.spyOn(checkoutRequests, "buildPaymentIntentRequest").mockImplementation(broken);
    vi.spyOn(buyerRequests, "buildBuyerRequest").mockImplementation(broken);
    vi.spyOn(sweepRequests, "buildListEventsRequest").mockImplementation(broken);
    await failed(checkoutWith(send).checkout.start(ORDER_ID));
    const h = harness({ wrapStripe: () => createStripeApi({ ...config, fetch: send }) });
    const event = stripeEvent("checkout.session.completed", session());
    await h.deliver(event);
    expect(await h.processor.drain()).toMatchObject({ processed: 0, retried: 1 });
    expect(h.inbox.get(event.id)?.note).toBe("port_failed");
    const stripe = createStripeEventsApi({ ...config, apiKey: readKey, fetch: send });
    const sweep = new StripeEventSweep({ livemode: false, clock: h.clock, inbox: h.inbox, stripe });
    await expect(sweep.run()).rejects.toMatchObject({ failures: ["port_failed"] });
    expect(send).not.toHaveBeenCalled();
  });
});

describe("Stripe response limits", () => {
  it("aborts after eight seconds by default", async () => {
    vi.useFakeTimers();
    const send = vi.fn<typeof fetch>(() => new Promise(() => {}));
    const result = failed(createStripeApi({ ...config, fetch: send }).getChargeId(PAYMENT_ID));
    const signal = send.mock.calls[0]![1]!.signal!;
    await vi.advanceTimersByTimeAsync(7_999);
    expect(signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(signal.aborted).toBe(true);
    await result;
  });

  it("clears the timer on both success and failure", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const send = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ latest_charge: CHARGE_ID }))
      .mockResolvedValueOnce(Response.json({ error: { type: "card_error" } }, { status: 402 }))
      .mockRejectedValueOnce(new Error(detail));
    const stripe = createStripeApi({ ...config, fetch: send });
    expect(await stripe.getChargeId(PAYMENT_ID)).toBe(CHARGE_ID);
    expect(vi.getTimerCount()).toBe(0);
    await failed(stripe.getChargeId(PAYMENT_ID), "rejected");
    expect(vi.getTimerCount()).toBe(0);
    await failed(stripe.getChargeId(PAYMENT_ID));
    expect(vi.getTimerCount()).toBe(0);
  });

  it("discards a redirected 200 even if the session looks valid", async () => {
    const response = Response.json(reply, { headers });
    Object.defineProperty(response, "redirected", { value: true });
    const stripe = createStripeApi({ ...config, fetch: async () => response });
    await failed(stripe.createCheckoutSession(params, idempotencyKey));
  });

  it.each([401, 503])("cancels the unread body on HTTP %i", async status => {
    const cancel = vi.fn();
    const response = new Response(new ReadableStream({ cancel }), { status, headers });
    const stripe = createStripeApi({ ...config, fetch: async () => response });
    await failed(stripe.createCheckoutSession(params, idempotencyKey), "unavailable", requestId);
    expect(cancel).toHaveBeenCalledOnce();
  });

  it.each([
    [200, reply],
    [200, { url }],
    [400, { error: { type: "invalid_request_error" } }],
  ] as const)("refuses HTTP %i ready exactly at the deadline before the timer fires (case %#)", async (status, json) => {
    let now = 0;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const response = new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(Buffer.from(JSON.stringify(json)));
      },
      pull(controller) {
        now = 100;
        controller.close();
      },
    }, { highWaterMark: 0 }), { status, headers });
    const stripe = createStripeApi({ ...config, fetch: async () => response, timeoutMs: 100 });
    await failed(stripe.createCheckoutSession(params, idempotencyKey), "unavailable", requestId);
    expect(now).toBe(100);
  });

  it("stops waiting for headers, aborts the request and discards a late reply", async () => {
    vi.useFakeTimers();
    let answer!: (response: Response) => void;
    const send = vi.fn<typeof fetch>(() => new Promise(resolve => { answer = resolve; }));
    const stripe = createStripeApi({ ...config, timeoutMs: 50, fetch: send });
    const result = failed(stripe.createCheckoutSession(params, idempotencyKey));
    await vi.advanceTimersByTimeAsync(50);
    await result;
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]![1]!.signal?.aborted).toBe(true);
    const cancel = vi.fn();
    answer(new Response(new ReadableStream({ cancel })));
    await vi.advanceTimersByTimeAsync(0);
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("uses the same deadline through the last byte even if the stream ignores abort", async () => {
    vi.useFakeTimers();
    const cancel = vi.fn(() => new Promise<void>(() => {}));
    const send = vi.fn<typeof fetch>(async () => {
      await new Promise(resolve => setTimeout(resolve, 40));
      return new Response(new ReadableStream({
        start(controller) { controller.enqueue(Buffer.from(JSON.stringify(reply))); },
        cancel,
      }), { headers });
    });
    const stripe = createStripeApi({ ...config, timeoutMs: 50, fetch: send });
    const result = failed(stripe.createCheckoutSession(params, idempotencyKey), "unavailable", requestId);
    await vi.advanceTimersByTimeAsync(49);
    expect(cancel).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await result;
    expect(send.mock.calls[0]![1]!.signal?.aborted).toBe(true);
    expect(cancel).toHaveBeenCalledOnce();
  });

  it.each([200, 400])("stops at the first byte over the limit on HTTP %i", async status => {
    const cancel = vi.fn();
    const data = JSON.stringify(status === 200 ? reply : { error: { type: "invalid_request_error" } });
    const limit = 1024 * 1024;
    const exact = Buffer.from(data.padEnd(limit, " "));
    const send = async () => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(exact);
        controller.enqueue(Buffer.from(" "));
      },
      cancel,
    }), { status, headers: { ...headers, "content-length": "1" } });
    await failed(createStripeApi({ ...config, fetch: send }).createCheckoutSession(params, idempotencyKey), "unavailable", requestId);
    expect(cancel).toHaveBeenCalledOnce();
    const atLimit = createStripeApi({ ...config, fetch: async () => new Response(exact, { status, headers }) });
    const result = atLimit.createCheckoutSession(params, idempotencyKey);
    if (status === 200) expect((await result).id).toBe(reply.id);
    else await failed(result, "rejected", requestId);
  });

  it("allows larger pages only for the sweep and still bounds them", async () => {
    const send = vi.fn<typeof fetch>();
    const body = JSON.stringify({ data: [], has_more: false });
    for (const extra of [0, 1]) {
      send.mockResolvedValueOnce(new Response(body.padEnd(8 * 1024 * 1024 + extra), { headers }));
    }
    const events = createStripeEventsApi({ ...config, apiKey: readKey, fetch: send });
    expect(await events.listEvents(page)).toEqual({ events: [], hasMore: false });
    await failed(events.listEvents(page), "unavailable", requestId);
  });
});
