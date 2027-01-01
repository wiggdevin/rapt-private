import { eq, sql } from "drizzle-orm";
import { z } from "zod";
import {
  ACTION_ROLES, FRESH_SESSION_MINUTES, type ActionName, type Handler, type PlaneCAuth, assertPrincipalCurrent,
} from "../auth/index.js";
import { json } from "../auth/principal.js";
import {
  customers, DatabaseBusyError, emailAddressHmac, newId, type PlaneCDatabase, type PlaneCTransaction,
  PostgresArtworkReviews, PostgresDeletionRequests,
  PostgresMailWebhookStore, PostgresOrderCommands, PostgresPrintStore, PostgresStorefrontOrders, PostgresWebhookInbox, safeDbError, StorefrontOrderError, writeAudit,
} from "../db/index.js";
import { addExternalCopy, readFencedOrder } from "../db/deletion-store.js";
import { HEX64, OPAQUE_ID } from "../db/schema/columns.js";
import { DEFAULT_DELETION_HORIZON_LIMITS, effectiveHorizonMs } from "../deletion/horizon.js";
import { MediaLinkRefusedError, type MediaLinkRequest, MediaLinkSigner } from "../edge/media-links.js";
import { MailWebhookError, ResendWebhookHandler } from "../mailer/webhook.js";
import { QaQueueError } from "../qa/ports.js";
import {
  CheckoutError, CheckoutService, MAX_WEBHOOK_BODY_BYTES, OrderIdSchema, PortError, StripeApiError,
  StripeSignatureError, StripeWebhookIntake, UnexpectedEventShapeError, WrongStripeModeError,
  type StripeApi,
} from "../stripe/index.js";
import type { ServerConfig } from "./config.js";

export const STAFF_ROUTES = [
  { method: "POST", path: "/api/staff/media-links/playback", action: "media.playback" },
  { method: "POST", path: "/api/staff/media-links/print", action: "media.print" },
  { method: "POST", path: "/api/staff/orders/delete", action: "orders.delete" },
  { method: "POST", path: "/api/staff/orders/copies", action: "orders.copies" },
  { method: "POST", path: "/api/staff/orders/copies/confirm", action: "orders.copy_confirm" },
  { method: "POST", path: "/api/staff/orders/findings/review", action: "orders.finding_review" },
  { method: "POST", path: "/api/staff/orders/erase", action: "orders.erase" },
  { method: "POST", path: "/api/staff/artwork/reviews", action: "artwork.reviews" },
  { method: "POST", path: "/api/staff/artwork/reviews/claim", action: "artwork.review_claim" },
  { method: "POST", path: "/api/staff/artwork/reviews/resolve", action: "artwork.review_resolve" },
  { method: "POST", path: "/api/staff/print-jobs/next", action: "print.claim" },
  { method: "POST", path: "/api/staff/print-jobs/cancel", action: "print.cancel" },
] as const satisfies readonly { method: string; path: string; action: ActionName }[];

export interface PlaneCDeps {
  database: PlaneCDatabase;
  restricting: PlaneCDatabase;
  stripe: StripeApi;
  config: ServerConfig;
  auth: PlaneCAuth;
}

const linkInput = z.strictObject({ orderId: OrderIdSchema, filename: z.string(), expiresInSeconds: z.number().int().optional() });
const id = z.string().regex(OPAQUE_ID);
/** The shop's cart takes up to 99 of a product and has each product once. */
const cartInput = z.strictObject({
  items: z.array(z.strictObject({ productId: id, quantity: z.number().int().min(1).max(99) })).min(1).max(20)
    .refine((items) => new Set(items.map(({ productId }) => productId)).size === items.length),
});
const statusInput = z.strictObject({ sessionId: z.string().regex(/^cs_[A-Za-z0-9_]{1,250}$/) });
/** What `crypto.randomUUID()` gives. Nothing shorter: who knows the key can open the checkout page. */
const IDEMPOTENCY_KEY = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const MAX_STOREFRONT_BODY_BYTES = 16 * 1024;
/** `confirm` is what the answer without it gave. */
const deleteInput = z.strictObject({ orderId: OrderIdSchema, confirm: z.string().regex(HEX64).optional() });
const copiesInput = z.strictObject({ orderId: OrderIdSchema });
/** A reference to the proof, such as a ticket or a message id. Never the proof itself: that may name people. */
const confirmCopyInput = z.strictObject({ orderId: OrderIdSchema, copyId: id, evidenceRef: id.max(120) });
/** `finding` is the id that the list of copies gave. */
const reviewInput = z.strictObject({ orderId: OrderIdSchema, finding: z.number().int().positive().max(2 ** 31 - 1), evidenceRef: id.max(120) });
const eraseInput = z.strictObject({ customerId: id });
const reviewId = z.string().regex(/^qax_qad_[0-9a-f]{32}$/);
/** `after` is the id of the last one on the page before. */
const reviewsInput = z.strictObject({ orderId: OrderIdSchema.optional(), after: reviewId.optional() });
const claimReviewInput = z.strictObject({ id: reviewId });
const resolveReviewInput = z.strictObject({ id: reviewId, resolution: z.enum(["approve", "reject"]) });
const cancelInput = z.strictObject({ id });

class BadRequest extends Error {}
export class BodyTooLarge extends Error {}

export async function readBounded(source: AsyncIterable<Uint8Array>, maxBytes = MAX_WEBHOOK_BODY_BYTES): Promise<Buffer> {
  let bytes = Buffer.alloc(8192);
  let size = 0;
  for await (const chunk of source) {
    if (chunk.byteLength > maxBytes - size) throw new BodyTooLarge();
    if (size + chunk.byteLength > bytes.length) {
      const next = Buffer.alloc(Math.min(maxBytes, Math.max(bytes.length * 2, size + chunk.byteLength)));
      bytes.copy(next);
      bytes = next;
    }
    bytes.set(chunk, size);
    size += chunk.byteLength;
  }
  return bytes.subarray(0, size);
}

async function raw(request: Request, maxBytes?: number) {
  if (!request.body) throw new BadRequest();
  return readBounded(request.body as unknown as AsyncIterable<Uint8Array>, maxBytes);
}

function decode(bytes: Uint8Array) {
  try {
    // Keep any BOM in the signed bytes. Invalid UTF-8 must never become replacement characters.
    return new TextDecoder("utf8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new BadRequest();
  }
}

async function input<T>(request: Request, schema: z.ZodType<T>, maxBytes?: number): Promise<T> {
  if (request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") throw new BadRequest();
  const text = decode(await raw(request, maxBytes));
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new BadRequest();
  }
  const result = schema.safeParse(value);
  if (!result.success) throw new BadRequest();
  return result.data;
}

const notFound = () => json({ error: "not_found" }, 404);
const unavailable = () => json({ error: "unavailable" }, 503);

function failure(error: unknown, route: string): Response {
  if (error instanceof BodyTooLarge) return json({ error: "body_too_large" }, 413);
  if (error instanceof BadRequest || error instanceof StripeSignatureError || error instanceof WrongStripeModeError ||
      error instanceof MailWebhookError) return json({ error: "bad_request" }, 400);
  if (error instanceof UnexpectedEventShapeError) {
    console.error(JSON.stringify({ event: "plane_c_error", route, code: "unexpected_event_shape" }));
    return json({ error: "unexpected_event_shape" }, 500);
  }
  if (error instanceof StripeApiError || error instanceof PortError || error instanceof DatabaseBusyError) return unavailable();
  if (error instanceof StorefrontOrderError) return json({ error: error.code }, error.code === "idempotency_key_reused" ? 422 : 409);
  if (error instanceof CheckoutError) {
    if (error.code === "order_not_found") return notFound();
    if (error.code === "order_not_payable" || error.code === "checkout_window_closed") return json({ error: error.code }, 409);
  }
  if (error instanceof MediaLinkRefusedError) {
    if (error.code === "order_not_found") return notFound();
    return json({ error: error.code }, error.code === "order_not_active" ? 403 : 400);
  }
  // The other codes cannot come from a request, so they are faults of ours.
  if (error instanceof QaQueueError) {
    if (error.code === "not_found") return notFound();
    if (["already_claimed", "not_claimed_by_reviewer", "already_resolved", "approval_not_allowed"].includes(error.code)) return json({ error: error.code }, 409);
  }
  const { constraint, sqlState } = safeDbError(error);
  if (["order_not_active", "media_order_ineligible", "media_edition_restricted", "media_card_ineligible"].includes(constraint ?? "")) {
    return json({ error: "media_refused" }, 403);
  }
  if (sqlState === "40001" || sqlState === "55P03") return unavailable();
  // Includes MailWebhookStoreError. Log only safe metadata, never payloads, headers, or messages.
  console.error(JSON.stringify({
    event: "plane_c_error", route, error: error instanceof Error ? error.name : "unknown", sqlState, constraint,
  }));
  return json({ error: "internal" }, 500);
}

/** A link to a file of an order that may be played or printed. Null if there is no such order. */
async function signMedia(tx: PlaneCTransaction, media: ServerConfig["media"], link: MediaLinkRequest) {
  const getOrder = (orderId: string) => readFencedOrder(tx, orderId);
  const order = await getOrder(link.orderId);
  if (!order) return null;
  // Locks the current ACTIVE generation, payment and card dependencies through commit.
  await tx.execute(sql`select rapt_media_check(${link.orderId}, ${order.orderGeneration}, null)`);
  return new MediaLinkSigner({ ...media, orders: { getOrder } }).sign(link);
}

function staffHandler({ database, auth, config }: PlaneCDeps, action: typeof STAFF_ROUTES[number]["action"]): Handler {
  const fresh = action !== "print.cancel";
  const horizonMs = effectiveHorizonMs(DEFAULT_DELETION_HORIZON_LIMITS, config.maxGrantHorizonMs);
  return auth.guard.protect(action, async (request, person) => {
    const authorize = (tx: PlaneCTransaction) => assertPrincipalCurrent(tx, person, ACTION_ROLES[action], {
      idleMinutes: config.auth.sessionIdleMinutes, maxSessionMinutes: fresh ? FRESH_SESSION_MINUTES : null,
    });
    const actor = { id: person.userId, kind: person.kind, role: person.role };
    switch (action) {
      case "media.playback":
      case "media.print": {
        const link = await input(request, linkInput);
        const use = action === "media.print" ? "print" : "playback";
        return database.withTransaction(async (tx) => {
          await authorize(tx);
          const signed = await signMedia(tx, config.media, { ...link, use });
          if (!signed) return notFound();
          // Whoever has a print link can keep the file, and storage does not say whether they do. So each link counts as a
          // copy that somebody has to confirm, and a deletion says so until then.
          const copyId = use === "print" ? newId("sheet") : undefined;
          if (copyId) await addExternalCopy(tx, link.orderId, { copyId, kind: "downloaded_print_composite" });
          await writeAudit(tx, { action, actor, outcome: "allowed", target: { type: "order", id: link.orderId } });
          return json({ ...signed, ...(copyId && { copyId }) });
        });
      }
      case "orders.delete": {
        const { orderId, confirm } = await input(request, deleteInput);
        const answer = await new PostgresDeletionRequests(database, horizonMs).request(orderId, confirm, {
          authorize, onStart: (tx) => writeAudit(tx, { action, actor, outcome: "allowed", target: { type: "order", id: orderId } }),
        });
        if (!answer) return notFound();
        return json(answer, answer.result === "changed" ? 409 : 200);
      }
      case "orders.copies": {
        const { orderId } = await input(request, copiesInput);
        const copies = await new PostgresDeletionRequests(database, horizonMs).copies(orderId, authorize);
        return copies ? json(copies) : notFound();
      }
      case "orders.copy_confirm": {
        const copy = await input(request, confirmCopyInput);
        const answer = await new PostgresDeletionRequests(database, horizonMs).confirmCopy({ ...copy, confirmedBy: person.userId }, {
          authorize, onConfirm: (tx) => writeAudit(tx, { action, actor, outcome: "allowed", target: { type: "order", id: copy.orderId }, details: { copy_id: copy.copyId } }),
        });
        if (!answer) return notFound();
        return answer.result === "deletion_not_finished" ? json({ error: answer.result }, 409) : json(answer);
      }
      case "orders.finding_review": {
        const review = await input(request, reviewInput);
        const answer = await new PostgresDeletionRequests(database, horizonMs).reviewFinding({ ...review, reviewedBy: person.userId }, {
          authorize, onReview: (tx) => writeAudit(tx, { action, actor, outcome: "allowed", target: { type: "order", id: review.orderId } }),
        });
        if (!answer) return notFound();
        return answer.result === "no_finding" ? json({ error: answer.result }, 409) : json(answer);
      }
      case "orders.erase": {
        const { customerId } = await input(request, eraseInput);
        // withTransaction retries 40001, rechecking the principal and hashing the locked address each time.
        return database.withTransaction(async (tx) => {
          await authorize(tx);
          const [buyer] = await tx.select({ email: customers.email, erasedAt: customers.erasedAt })
            .from(customers).where(eq(customers.id, customerId)).for("update");
          if (!buyer) return notFound();
          if (!buyer.erasedAt) {
            const digest = emailAddressHmac(buyer.email, config.emailHmacKey);
            await tx.execute(sql`select rapt_erase_customer(${customerId}, ${digest})`);
            await writeAudit(tx, { action, actor, outcome: "allowed", target: { type: "customer", id: customerId } });
          }
          return json({ ok: true });
        });
      }
      case "artwork.reviews":
        return json({ reviews: await new PostgresArtworkReviews(database).list(person.userId, await input(request, reviewsInput), authorize) });
      case "artwork.review_claim": {
        const review = await input(request, claimReviewInput);
        const claimed = await new PostgresArtworkReviews(database).claim(review.id, person.userId, {
          authorize,
          // First, because a deletion locks the order before its reviews.
          before: (tx, { orderId, filename }) => signMedia(tx, config.media, { orderId, filename, use: "playback" }),
          after: (tx, { orderId, copyId }) => writeAudit(tx, {
            action, actor, outcome: "allowed", target: { type: "order", id: orderId }, details: { copy_id: copyId },
          }),
        });
        return claimed ? json(claimed) : notFound();
      }
      case "artwork.review_resolve": {
        const { id, resolution } = await input(request, resolveReviewInput);
        const result = await new PostgresArtworkReviews(database).resolve(id, person.userId, resolution, {
          authorize,
          // Without the id of the review: it is made from the hash of the file. A deletion removes the review, and the log stays.
          after: (tx, { orderId, copyId }) => writeAudit(tx, {
            action, actor, outcome: "allowed", target: { type: "order", id: orderId }, details: { copy_id: copyId, decision: resolution },
          }),
        });
        return result ? json({ result }) : notFound();
      }
      case "print.claim": {
        const skipped: { id: string; constraint: string }[] = [];
        const store = new PostgresPrintStore(database, authorize);
        let job;
        try {
          job = await store.claimNextPrintJob({
            leaseOwner: person.userId, leaseMs: 300_000, notFor: "prodigi", // The worker sends those.
            onSkipped: (id, constraint) => skipped.push({ id, constraint }),
            onClaimed: (tx, row) => writeAudit(tx, { action, actor, outcome: "allowed", target: { type: "print_job", id: row.id } }),
          });
        } catch (error) {
          // At the scan limit the store reports the last skip, then throws that eligibility refusal.
          const last = skipped.at(-1);
          if (!last || safeDbError(error).constraint !== last.constraint) throw error;
          return json({ error: "scan_limit", skipped }, 503);
        }
        return json({ skipped, job: job && {
          id: job.id, orderId: job.orderId, vendor: job.vendor, attempts: job.attempts,
          leaseOwner: job.leaseOwner, leaseExpiresAt: job.leaseExpiresAt,
        } });
      }
      case "print.cancel": {
        const job = await input(request, cancelInput);
        let previousStatus: string | undefined;
        const canceled = await new PostgresPrintStore(database, authorize).cancelPrintJob({
          ...job,
          onCanceled: (tx, jobId, status) => {
            previousStatus = status;
            return writeAudit(tx, {
              action, actor, outcome: "allowed", target: { type: "print_job", id: jobId },
            });
          },
        });
        const vendorCancellationNeeded = canceled && previousStatus !== undefined &&
          ["submitting", "accepted", "in_production", "shipped"].includes(previousStatus);
        return json({ canceled, ...(canceled && previousStatus ? { previousStatus, vendorCancellationNeeded } : {}) });
      }
    }
  }, fresh ? { maxSessionAgeSeconds: FRESH_SESSION_MINUTES * 60 } : {});
}

/** Answers the shop's pages, which are on another origin. Errors carry the headers too, or the page could not read them. */
async function fromStorefront(request: Request, route: string, run: Handler, origins: readonly string[]): Promise<Response> {
  const origin = request.headers.get("origin");
  let response: Response;
  if (!origin || !origins.includes(origin)) response = json({ error: "origin_not_allowed" }, 403);
  else {
    if (request.method === "OPTIONS") {
      response = new Response(null, { status: 204, headers: {
        "access-control-allow-methods": "POST", "access-control-allow-headers": "content-type, idempotency-key",
        "access-control-max-age": "600",
      } });
    } else if (request.method !== "POST") response = json({ error: "method_not_allowed" }, 405, { allow: "POST, OPTIONS" });
    else response = await run(request).catch((error: unknown) => failure(error, route));
    response.headers.set("access-control-allow-origin", origin);
  }
  response.headers.append("vary", "Origin");
  return response;
}

export function createPlaneCHandler(deps: PlaneCDeps): Handler {
  const { database, restricting, auth, config, stripe } = deps;
  if (database === restricting) throw new Error("Stripe restrictions need a dedicated pool");
  const checkout = new CheckoutService({ config: config.checkout, orders: new PostgresOrderCommands(database, config.emailHmacKey), stripe });
  const intake = new StripeWebhookIntake({
    config: config.webhook, inbox: new PostgresWebhookInbox(database), restrictingInbox: new PostgresWebhookInbox(restricting),
  });
  const resend = new ResendWebhookHandler({
    secret: config.resendSecret, store: new PostgresMailWebhookStore(database, config.emailHmacKey),
  });
  const routes = new Map<string, { method: string; run: Handler }>();
  const route = (method: string, path: string, run: Handler) => routes.set(path, { method, run });
  route("GET", "/healthz", async () => {
    const ok = await database.health().then((result) => result.ok, () => false);
    return json({ ok }, ok ? 200 : 503);
  });
  route("POST", "/webhooks/stripe", async (request) => {
    const { outcome } = await intake.receive(await raw(request), request.headers.get("stripe-signature"));
    return json({ outcome });
  });
  route("POST", "/webhooks/resend", async (request) => {
    const id = request.headers.get("svix-id");
    const timestamp = request.headers.get("svix-timestamp");
    const signature = request.headers.get("svix-signature");
    // Web Headers fold repeated fields with ", ". Rotation uses space-separated version,signature pairs.
    if (id?.includes(",") || timestamp?.includes(",") || !signature ||
        !signature.split(" ").every((part) => /^v\d+,[A-Za-z0-9+/]+={0,2}$/.test(part))) throw new BadRequest();
    const { status } = await resend.handle(decode(await raw(request)), { id, timestamp, signature });
    return json({ status });
  });
  const shop = new PostgresStorefrontOrders(database);
  // Open to everybody, and the only two that a page of another origin may call.
  const storefront = new Map<string, Handler>([
    ["/checkout-sessions", async (request) => {
      const key = request.headers.get("idempotency-key");
      if (!key || !IDEMPOTENCY_KEY.test(key)) throw new BadRequest();
      const { items } = await input(request, cartInput, MAX_STOREFRONT_BODY_BYTES);
      const { orderId, paidOn } = await shop.place(key, items);
      if (paidOn) return json(paidOn);
      try {
        const { sessionId, url } = await checkout.start(orderId);
        return json({ id: sessionId, url });
      } catch (error) {
        // Paid since the line above, perhaps. Then the buyer gets the page of their paid order.
        if (!(error instanceof CheckoutError) || error.code !== "order_not_payable") throw error;
        const now = await shop.place(key, items);
        if (!now.paidOn) throw error;
        return json(now.paidOn);
      }
    }],
    ["/order-status", async (request) => {
      const { sessionId } = await input(request, statusInput, MAX_STOREFRONT_BODY_BYTES);
      const status = await shop.status(sessionId);
      return status ? json(status) : notFound();
    }],
  ]);
  for (const { method, path, action } of STAFF_ROUTES) route(method, path, staffHandler(deps, action));

  return async (request) => {
    let routePath = "/";
    try {
      const { pathname } = new URL(request.url);
      routePath = pathname;
      if (pathname.startsWith("/api/auth/")) return await auth.handler(request);
      const open = storefront.get(pathname);
      if (open) return await fromStorefront(request, pathname, open, config.storefrontOrigins);
      const match = routes.get(pathname);
      if (!match) return notFound();
      if (request.method !== match.method) return json({ error: "method_not_allowed" }, 405, { allow: match.method });
      return await match.run(request);
    } catch (error) {
      return failure(error, routePath);
    }
  };
}
