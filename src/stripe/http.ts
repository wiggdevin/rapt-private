import { z } from "zod";
import { buildBuyerRequest, parseBuyer } from "./buyer.js";
import {
  buildCheckoutSessionRequest,
  buildPaymentIntentRequest,
  CheckoutError,
  parseCheckoutSessionResponse,
  parsePaymentIntentCharge,
  type StripeHttpRequest,
} from "./checkout.js";
import type { CheckoutConfig } from "./config.js";
import { StripeIdSchema } from "./events.js";
import { StripeApiError, type StripeApiErrorKind } from "./failures.js";
import type { StripeApi } from "./ports.js";
import { buildListEventsRequest, parseEventPage, type StripeEventsApi } from "./sweep.js";

export interface StripeHttpOptions extends Pick<CheckoutConfig, "livemode"> {
  apiKey: string;
  /** Includes reading the response. Keep below the processor or sweep's call timeout. */
  timeoutMs?: number;
  fetch?: typeof fetch;
}

const MiB = 1024 * 1024;
const ErrorReply = z.object({ error: z.object({ type: z.string() }) });

function prepare(build: () => StripeHttpRequest): StripeHttpRequest {
  try {
    const { url, method, headers, body } = build();
    if (new URL(url).origin === "https://api.stripe.com") return { url, method, headers, body };
  } catch {
    // The original error may contain the request.
  }
  throw new Error("Cannot build Stripe request");
}

/** Only a definite refusal can tell checkout that it is safe to open another order. */
function clientFailure(status: number, json: unknown): StripeApiErrorKind {
  const { error: { type } } = ErrorReply.parse(json);
  if (type === "idempotency_error") return "idempotency_mismatch";
  if ([400, 402, 404].includes(status) && (type === "invalid_request_error" || type === "card_error")) {
    return "rejected";
  }
  return "unavailable";
}

type Failure = StripeApiErrorKind | "session_mismatch";

/** A byte limit on the decoded stream, independent of compression and Content-Length. */
async function readJson(response: Response, maxBytes: number, signal: AbortSignal, until: number): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    let bytes = Buffer.alloc(16 * 1024);
    let used = 0;
    for (;;) {
      if (performance.now() >= until) throw new Error();
      const { done, value } = await reader.read();
      if (done) break;
      if (!(value instanceof Uint8Array) || value.byteLength > maxBytes - used) throw new Error();
      if (used + value.byteLength > bytes.length) {
        const larger = Buffer.alloc(Math.min(maxBytes, Math.max(2 * bytes.length, used + value.byteLength)));
        bytes.copy(larger, 0, 0, used);
        bytes = larger;
      }
      bytes.set(value, used);
      used += value.byteLength;
    }
    signal.throwIfAborted();
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, used)));
  } catch {
    cancel();
    throw new Error();
  } finally {
    signal.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
}

/** Keep the key in the closure. Neither port exposes a method for sending an arbitrary request. */
function transport(options: StripeHttpOptions, events: boolean) {
  const { apiKey, livemode, timeoutMs = 8_000, fetch: send = globalThis.fetch } = options;
  const key = typeof apiKey === "string" && /^(sk|rk)_(test|live)_[A-Za-z0-9]+$/.exec(apiKey);
  if (!key || typeof livemode !== "boolean" || key[2] !== (livemode ? "live" : "test") ||
      (events && key[1] !== "rk") || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 300_000) {
    throw new Error("Invalid Stripe client configuration");
  }

  return async function call<T>(build: () => StripeHttpRequest, parse: (body: unknown) => T): Promise<T> {
    const { url, method, headers, body } = prepare(build);
    const controller = new AbortController();
    const { signal } = controller;
    const until = performance.now() + timeoutMs;
    let requestId: string | null = null;

    async function exchange(): Promise<{ value: T } | { kind: Failure }> {
      const requestHeaders: Record<string, string> = { ...headers, Authorization: `Bearer ${apiKey}` };
      const init: RequestInit & { duplex?: "half" } = {
        method, body: null, signal, redirect: "error", credentials: "omit", cache: "no-store", headers: requestHeaders,
      };
      if (body !== null) {
        // A one-shot body prevents Node's fetch from replaying the POST after HTTP 421.
        const bytes = Buffer.from(body);
        requestHeaders["Content-Length"] = String(bytes.length);
        init.duplex = "half";
        init.body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(bytes);
            controller.close();
          },
        });
      }
      const response = await send(url, init);
      const { status } = response;
      if (!signal.aborted && !response.redirected) requestId = response.headers.get("request-id");
      // No error type can make a refusal of the key or an uncertain outcome definitive.
      const clientError = status >= 400 && status < 500 && ![401, 403, 409, 429].includes(status);
      if (signal.aborted || response.redirected || (method === "POST" && status === 421) ||
          (status !== 200 && !clientError)) {
        void response.body?.cancel().catch(() => {});
        throw new Error();
      }
      const json = await readJson(response, events ? 8 * MiB : MiB, signal, until);
      if (clientError) return { kind: clientFailure(status, json) };
      try {
        return { value: parse(json) };
      } catch (error) {
        if (parse === parseCheckoutSessionResponse && error instanceof CheckoutError && error.code === "session_mismatch") {
          return { kind: "session_mismatch" };
        }
        return { kind: "unavailable" };
      }
    }

    // Also stop waiting for a transport or stream that ignores cancellation.
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error());
        controller.abort();
      }, timeoutMs);
    });
    let kind: Failure = "unavailable";
    try {
      const result = await Promise.race([exchange(), deadline]);
      if (performance.now() < until) {
        if ("value" in result) return result.value;
        kind = result.kind;
      }
    } catch {
      // Never forward an exception from fetch, a reader or a parser, even another StripeApiError.
    } finally {
      clearTimeout(timer);
    }
    if (kind === "session_mismatch") throw new CheckoutError("session_mismatch");
    throw new StripeApiError(kind, requestId);
  };
}

export function createStripeApi(options: StripeHttpOptions): StripeApi {
  const call = transport(options, false);
  return {
    createCheckoutSession: (params, key) =>
      call(() => buildCheckoutSessionRequest(params, key), parseCheckoutSessionResponse),
    getChargeId: id => call(() => buildPaymentIntentRequest(StripeIdSchema.parse(id)), parsePaymentIntentCharge),
    getBuyer: id => call(() => buildBuyerRequest(StripeIdSchema.parse(id)), body => parseBuyer(body, id)),
  };
}

/** Supply a separate restricted key with read access to events and their resources. */
export function createStripeEventsApi(options: StripeHttpOptions): StripeEventsApi {
  const call = transport(options, true);
  return { listEvents: request => call(() => buildListEventsRequest(request), parseEventPage) };
}
