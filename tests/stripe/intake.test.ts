import { describe, expect, it, vi } from "vitest";
import {
  HANDLED_EVENT_TYPES,
  MAX_WEBHOOK_BODY_BYTES,
  toInboxEvent,
  UnexpectedEventShapeError,
  type IntakeFailure,
  type IntakeReceipt,
} from "../../src/stripe/index.js";
import {
  BUYER_EMAIL,
  charge,
  dispute,
  harness,
  OLD_SECRET,
  OTHER_SECRET,
  refund,
  SECRET,
  session,
  signatureHeader,
  START_SECONDS,
  stripeEvent,
  webhookRequest,
} from "./support.js";

const paid = () => stripeEvent("checkout.session.completed", session());

describe("webhook intake", () => {
  it("stores the event before it acknowledges, and acts on nothing", async () => {
    const h = harness();
    const event = paid();
    expect(await h.deliver(event)).toEqual({ status: 200, code: "stored" });
    expect(h.inbox.get(event.id)).toMatchObject({ status: "waiting", attempt: 0 });
    expect(h.orders.applied).toEqual([]);
  });

  it("asks Stripe to retry when the inbox cannot store the event", async () => {
    const failures: IntakeFailure[] = [];
    const h = harness({
      handler: { onFailure: (failure) => failures.push(failure) },
      wrapInbox: (inbox) =>
        Object.assign(Object.create(inbox), { insertIfNew: () => Promise.reject(new TypeError("db password")) }),
    });
    expect(await h.deliver(paid())).toEqual({ status: 500, code: "not_stored" });
    expect(failures).toEqual([{ code: "not_stored" }]);
  });

  it("answers a duplicate delivery with success and keeps one copy", async () => {
    const h = harness();
    const event = paid();
    await h.deliver(event);
    h.clock.advance(3_600_000);
    expect(await h.deliver(event)).toEqual({ status: 200, code: "duplicate" });
    expect(h.inbox.all()).toHaveLength(1);
  });

  it("stores one copy when the same event arrives many times at once", async () => {
    const h = harness();
    const event = paid();
    const replies = await Promise.all(Array.from({ length: 20 }, () => h.deliver(event)));
    expect(replies.filter((reply) => reply.code === "stored")).toHaveLength(1);
    expect(replies.filter((reply) => reply.code === "duplicate")).toHaveLength(19);
  });

  it("reports a duplicate to onStored as a duplicate", async () => {
    const receipts: IntakeReceipt[] = [];
    const h = harness({ handler: { onStored: (receipt) => receipts.push(receipt) } });
    const event = paid();
    await h.deliver(event);
    await h.deliver(event);
    expect(receipts.map(({ eventId, outcome }) => [eventId, outcome])).toEqual([
      [event.id, "stored"],
      [event.id, "duplicate"],
    ]);
  });

  it("treats a captured request as a duplicate at first and as stale later", async () => {
    const h = harness();
    const body = JSON.stringify(paid());
    const header = signatureHeader(body);
    expect((await h.handle(webhookRequest(body, header))).status).toBe(200);
    expect(await (await h.handle(webhookRequest(body, header))).json()).toEqual({ code: "duplicate" });
    h.clock.advance(301_000);
    const replayed = await h.handle(webhookRequest(body, header));
    expect(replayed.status).toBe(400);
    expect(await replayed.json()).toEqual({ code: "timestamp_outside_tolerance" });
  });

  it("stores nothing from a forged, unsigned or altered request", async () => {
    const h = harness();
    const body = JSON.stringify(paid());
    const requests = [
      webhookRequest(body, null),
      webhookRequest(body, signatureHeader(body, OTHER_SECRET)),
      webhookRequest(body.replace("1899", "1"), signatureHeader(body)),
    ];
    for (const request of requests) expect((await h.handle(request)).status).toBe(400);
    expect(h.inbox.all()).toEqual([]);
  });

  it("accepts the previous secret only while it is configured", async () => {
    const body = JSON.stringify(paid());
    const byOldSecret = () => webhookRequest(body, signatureHeader(body, OLD_SECRET));
    const rotating = harness({ config: { signingSecret: SECRET, previousSigningSecret: OLD_SECRET, livemode: false } });
    expect((await rotating.handle(byOldSecret())).status).toBe(200);
    expect((await harness().handle(byOldSecret())).status).toBe(400);
  });

  it("refuses an event from the other mode", async () => {
    const h = harness();
    expect(await h.deliver({ ...paid(), livemode: true })).toEqual({ status: 400, code: "wrong_mode" });
    const live = harness({ config: { signingSecret: SECRET, livemode: true } });
    expect(await live.deliver(paid())).toEqual({ status: 400, code: "wrong_mode" });
    expect(live.inbox.all()).toEqual([]);
  });

  it("acknowledges a type it does not know and never processes it", async () => {
    const h = harness();
    const event = stripeEvent("customer.created", { id: "cus_1", email: BUYER_EMAIL });
    expect(await h.deliver(event)).toEqual({ status: 200, code: "ignored" });
    expect(await h.deliver(event)).toEqual({ status: 200, code: "duplicate" });
    expect(await h.processor.drain()).toMatchObject({ processed: 0, needsReview: [], retried: 0 });
    expect(h.inbox.get(event.id)).toMatchObject({ status: "ignored", attempt: 0 });
    expect(h.orders.applied).toEqual([]);
  });

  it("makes Stripe retry a type it handles but cannot read, and names only the fields", async () => {
    const failures: IntakeFailure[] = [];
    const h = harness({ handler: { onFailure: (failure) => failures.push(failure) } });
    const event = stripeEvent("checkout.session.completed", session({ amount_total: BUYER_EMAIL }));
    expect(await h.deliver(event)).toEqual({ status: 500, code: "unexpected_event_shape" });
    expect(failures).toEqual([
      {
        code: "unexpected_event_shape",
        eventId: event.id,
        eventType: "checkout.session.completed",
        fields: ["data.object.amount_total"],
      },
    ]);
    // Once the code can read it, the retry is accepted.
    expect(h.inbox.all()).toEqual([]);
  });

  it("accepts another API version and says so", async () => {
    const receipts: IntakeReceipt[] = [];
    const h = harness({ handler: { onStored: (receipt) => receipts.push(receipt) } });
    await h.deliver(paid());
    await h.deliver({ ...paid(), api_version: "2024-06-20" });
    expect(receipts.map((receipt) => receipt.apiVersionMatches)).toEqual([true, false]);
  });

  it("does not let processing delay or fail the reply", async () => {
    const failures: IntakeFailure[] = [];
    const onFailure = (failure: IntakeFailure) => failures.push(failure);
    const never = harness({ handler: { onStored: () => new Promise(() => undefined) } });
    expect((await never.deliver(paid())).status).toBe(200);
    const rejects = harness({ handler: { onFailure, onStored: () => Promise.reject(new RangeError()) } });
    expect((await rejects.deliver(paid())).status).toBe(200);
    const throws = harness({
      handler: {
        onFailure,
        onStored: () => {
          throw new RangeError();
        },
      },
    });
    expect((await throws.deliver(paid())).status).toBe(200);
    await vi.waitFor(() => expect(failures).toHaveLength(2));
    expect(failures[0]).toEqual({ code: "processing_not_started" });
  });

  it("answers normally when the failure logger throws or rejects", async () => {
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    const throwing = () => {
      throw new Error("logger down");
    };
    for (const onFailure of [throwing, async () => throwing()]) {
      const h = harness({ handler: { onFailure } });
      expect((await h.handle(webhookRequest("{}", null))).status).toBe(400);
    }
    // Node reports an unhandled rejection after the microtask queue has drained.
    await new Promise((resolve) => setImmediate(resolve));
    process.off("unhandledRejection", unhandled);
    expect(unhandled).not.toHaveBeenCalled();
  });

  /** A signed request whose body arrives as the given chunks, then ends or breaks. */
  function streamed(chunks: Uint8Array[], header: string | null, breaks = false): Request {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk);
        if (breaks) controller.error(new Error("connection lost"));
        else controller.close();
      },
    });
    const headers: Record<string, string> = header === null ? {} : { "stripe-signature": header };
    const init: RequestInit & { duplex: "half" } = { method: "POST", body, headers, duplex: "half" };
    return new Request("https://raptcards.com/api/stripe/webhook", init);
  }

  it("reads a body of many kilobytes that arrives in pieces", async () => {
    const h = harness();
    const bytes = Buffer.from(JSON.stringify(stripeEvent("charge.refunded", charge({ note: "x".repeat(200_000) }))));
    const chunks = [bytes.subarray(0, 7), bytes.subarray(7, 90_000), bytes.subarray(90_000)];
    expect((await h.handle(streamed(chunks, signatureHeader(bytes)))).status).toBe(200);
    expect(h.inbox.all()).toHaveLength(1);
  });

  it("does not report a lost event when an unproven request breaks off", async () => {
    const failures: IntakeFailure[] = [];
    const h = harness({ handler: { onFailure: (failure) => failures.push(failure) } });
    const response = await h.handle(streamed([Buffer.from("{")], null, true));
    expect(response.status).toBe(400);
    expect(failures).toEqual([{ code: "body_unreadable" }]);
  });

  it("refuses other methods and oversized bodies", async () => {
    const h = harness();
    const get = await h.handle(new Request("https://raptcards.com/api/stripe/webhook"));
    expect(get.status).toBe(405);
    expect(get.headers.get("allow")).toBe("POST");
    const huge = "x".repeat(MAX_WEBHOOK_BODY_BYTES + 1);
    expect((await h.handle(webhookRequest(huge, signatureHeader(huge)))).status).toBe(413);
  });

  it("refuses a weak or missing signing secret at start-up without printing it", () => {
    for (const signingSecret of ["", "hunter2", "sk_not_a_signing_secret"]) {
      try {
        harness({ config: { signingSecret, livemode: false } });
        expect.unreachable();
      } catch (error) {
        expect(String(error)).toContain("signingSecret");
        if (signingSecret) expect(String(error)).not.toContain(signingSecret);
      }
    }
    const config = { signingSecret: SECRET, previousSigningSecret: "hunter2", livemode: false };
    expect(() => harness({ config })).toThrow(/previousSigningSecret/);
  });
});

describe("what the inbox keeps", () => {
  it("keeps ids, amounts and states, and no personal data", async () => {
    const h = harness();
    await h.deliver(paid());
    await h.deliver(stripeEvent("charge.refunded", charge()));
    await h.deliver(stripeEvent("customer.created", { id: "cus_1", email: BUYER_EMAIL }));
    const stored = JSON.stringify(h.inbox.all());
    expect(stored).not.toContain(BUYER_EMAIL);
    expect(stored).not.toContain("Test Buyer");
  });

  it("reads each handled type", () => {
    const money = { amountMinor: 1899, currency: "USD" };
    const payment = { paymentIntentId: "pi_100", chargeId: "ch_100" };
    expect(toInboxEvent(paid())).toMatchObject({
      lane: "standard",
      createdAt: START_SECONDS,
      facts: {
        kind: "checkout_session",
        orderId: "ord_100",
        sessionStatus: "complete",
        paymentStatus: "paid",
        amount: money,
      },
    });
    expect(toInboxEvent(stripeEvent("charge.refunded", charge()))).toMatchObject({
      lane: "restricting",
      facts: {
        kind: "charge_refunded",
        ...payment,
        details: { charged: money, refundedTotal: money, fullyRefunded: true },
      },
    });
    for (const type of ["refund.created", "refund.updated", "refund.failed"]) {
      expect(toInboxEvent(stripeEvent(type, refund({ status: null })))).toMatchObject({
        lane: "restricting",
        facts: { kind: "refund", ...payment, details: { refundId: "re_100", amount: money, status: null } },
      });
    }
    expect(toInboxEvent(stripeEvent("charge.dispute.created", dispute()))).toMatchObject({
      lane: "restricting",
      facts: {
        kind: "dispute",
        ...payment,
        status: "needs_response",
        details: { disputeId: "du_100", amount: money, reason: "fraudulent" },
      },
    });
    expect(toInboxEvent(stripeEvent("charge.dispute.closed", dispute()))).toMatchObject({ lane: "restricting" });
    expect(toInboxEvent(stripeEvent("checkout.session.async_payment_succeeded", session()))).toMatchObject({
      lane: "standard",
    });
    expect([...HANDLED_EVENT_TYPES].sort()).toEqual([
      "charge.dispute.closed",
      "charge.dispute.created",
      "charge.dispute.updated",
      "charge.refunded",
      "checkout.session.async_payment_failed",
      "checkout.session.async_payment_succeeded",
      "checkout.session.completed",
      "refund.created",
      "refund.failed",
      "refund.updated",
    ]);
  });

  it.each(HANDLED_EVENT_TYPES)("reads a payment or charge that comes as a whole object by its id: %s", async (type) => {
    const of = type.startsWith("checkout.") ? session
      : type.startsWith("refund.") ? refund
      : type === "charge.refunded" ? charge : dispute;
    const plain = stripeEvent(type, of());
    for (const field of ["payment_intent", "charge"].filter((name) => name in of())) {
      const h = harness();
      const whole = { id: of()[field], billing_details: { email: BUYER_EMAIL } };
      const event = stripeEvent(type, of({ [field]: whole }), { id: plain.id });
      expect(toInboxEvent(event)).toEqual(toInboxEvent(plain));
      expect(await h.deliver(event)).toEqual({ status: 200, code: "stored" });
      expect(JSON.stringify(h.inbox.all())).not.toContain(BUYER_EMAIL);
    }
  });

  it.each([{}, { id: 7 }, 7, ""])("refuses a checkout event whose payment is %j", async (payment) => {
    const failures: IntakeFailure[] = [];
    const h = harness({ handler: { onFailure: (failure) => failures.push(failure) } });
    const event = stripeEvent("checkout.session.completed", session({ payment_intent: payment }));
    expect(await h.deliver(event)).toEqual({ status: 500, code: "unexpected_event_shape" });
    expect(failures).toMatchObject([{ eventId: event.id, fields: ["data.object.payment_intent"] }]);
    expect(h.inbox.all()).toEqual([]);
  });

  it.each([undefined, null, "charge", 7])("refuses a checkout event whose object says it is %s", async (object) => {
    const failures: IntakeFailure[] = [];
    const h = harness({ handler: { onFailure: (failure) => failures.push(failure) } });
    const event = stripeEvent("checkout.session.completed", session({ object }));
    expect(await h.deliver(event)).toEqual({ status: 500, code: "unexpected_event_shape" });
    expect(failures).toMatchObject([{ eventId: event.id, fields: ["data.object.object"] }]);
    expect(h.inbox.all()).toEqual([]);
  });

  it.each([undefined, 7, "Complete!"])("refuses a checkout event whose session status is %s", async (status) => {
    const h = harness();
    const event = stripeEvent("checkout.session.completed", session({ status }));
    expect(await h.deliver(event)).toEqual({ status: 500, code: "unexpected_event_shape" });
    expect(h.inbox.all()).toEqual([]);
  });

  it.each([18.99, -1, "1899", Number.MAX_SAFE_INTEGER + 1, null])("refuses %s as an amount", (amount) => {
    const refundEvent = toInboxEvent(stripeEvent("refund.updated", refund({ amount })));
    expect(refundEvent).toMatchObject({ facts: { chargeId: "ch_100", details: null } });
    if (amount === null) return;
    const payment = stripeEvent("checkout.session.completed", session({ amount_total: amount }));
    expect(() => toInboxEvent(payment)).toThrow(UnexpectedEventShapeError);
  });

  it("treats an order id we could not have written as no order id", () => {
    for (const metadata of [null, {}, { order_id: "" }, { order_id: "../x" }, { order_id: "a".repeat(65) }]) {
      const event = toInboxEvent(stripeEvent("checkout.session.completed", session({ metadata })));
      expect(event).toMatchObject({ facts: { orderId: null } });
    }
  });
});
