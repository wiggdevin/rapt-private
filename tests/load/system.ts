/**
 * The system the workload drives. Signature checks, the QA gate and the scan
 * decision are the real code in src. The inbox, the queue workers and the
 * publisher are reference stand-ins for adapters that are not on main yet.
 */
import { evaluateGenericScan, signEdgeManifest, type SignedEdgeManifest } from "../../src/edge/manifest.js";
import { evaluateAutomatedQaGate, type VisionQaInput } from "../../src/qa/gate.js";
import { verifyStripeWebhookSignature, type VerifiedStripeEvent } from "../../src/stripe/webhooks.js";
import type { SimulatedClock } from "./clock.js";
import type {
  Claim,
  Decide,
  EdgeUnderTest,
  EmailKind,
  InboxEvent,
  Job,
  LoadDatabase,
  Mailer,
  PrintVendor,
  WebhookEndpoint,
  WebhookSource,
  WebhookType,
} from "./ports.js";

export type Secrets = Record<WebhookSource, string>;

export function toInboxEvent(verified: VerifiedStripeEvent): InboxEvent {
  const object = verified.data.object;
  return {
    eventId: verified.id,
    type: verified.type as WebhookType,
    orderId: String(object.order_id),
    paid: object.payment_status === "paid",
  };
}

/** Verify, store if new, acknowledge. Nothing is applied while the provider waits. */
export function referenceEndpoint(db: LoadDatabase, clock: SimulatedClock, secrets: Secrets): WebhookEndpoint {
  return {
    async deliver(source, rawBody, signatureHeader) {
      let verified: VerifiedStripeEvent;
      try {
        verified = verifyStripeWebhookSignature(
          rawBody,
          signatureHeader,
          secrets[source],
          Math.floor(clock.now() / 1000),
        );
      } catch {
        return { status: 400 };
      }
      await db.storeEvent(toInboxEvent(verified));
      return { status: 200 };
    },
  };
}

const email = (orderId: string, kind: EmailKind): Job => ({ queue: "email", orderId, kind });

/** What one webhook changes. Safe whatever order the events arrive in. */
export function decideEvent(event: InboxEvent): Decide {
  return (order) => {
    switch (event.type) {
      case "checkout.session.completed":
      case "checkout.session.async_payment_succeeded":
        if (!event.paid || order.status !== "awaiting_payment") return {};
        return {
          status: "paid",
          jobs: [
            email(order.orderId, "confirmation"),
            { queue: order.personalised ? "prepare" : "print", orderId: order.orderId },
          ],
        };
      case "charge.refunded":
        if (order.status === "refunded") return {};
        return { status: "refunded", jobs: [email(order.orderId, "refunded")] };
      case "print.shipped":
        // "paid" too: the callback can beat the commit that records the submission.
        if (order.status !== "paid" && order.status !== "printing") return {};
        return { status: "shipped", jobs: [email(order.orderId, "shipped")] };
    }
  };
}

export interface JobDeps {
  db: LoadDatabase;
  vendor: PrintVendor;
  mailer: Mailer;
  qaInput(orderId: string): VisionQaInput;
  reviewerApproves(orderId: string): boolean;
  /** Has to be the same on every attempt, or a retry prints or mails twice. */
  idempotencyKey(claim: Claim<Job>): string;
}

export const stableIdempotencyKey = ({ item }: Claim<Job>): string =>
  `${item.queue}/${item.kind ?? "card"}/${item.orderId}`;

export function referenceJobWork(deps: JobDeps): (claim: Claim<Job>) => Promise<void> {
  const { db } = deps;
  return async (claim) => {
    const { queue, orderId, kind } = claim.item;
    if (queue === "email") {
      await deps.mailer.send(deps.idempotencyKey(claim), orderId, kind ?? "confirmation");
      await db.completeJob(claim, () => ({}));
      return;
    }
    const order = await db.getOrder(orderId);
    if (!order) throw new Error(`no order ${orderId}`);
    if (order.status === "refunded") {
      await db.completeJob(claim, () => ({}));
      return;
    }
    const approved: Job = { queue: "print", orderId };
    if (queue === "print") {
      await deps.vendor.submit(deps.idempotencyKey(claim), orderId);
      await db.completeJob(claim, (row) => (row.status === "paid" ? { status: "printing" } : {}));
      return;
    }
    let next: ReturnType<Decide> = { jobs: [approved] };
    if (queue === "prepare") {
      const { decision } = evaluateAutomatedQaGate(deps.qaInput(orderId));
      if (decision === "escalate_human_exception") next = { jobs: [{ queue: "review", orderId }] };
      if (decision === "auto_rejected") next = { status: "needs_new_upload" };
    } else if (!deps.reviewerApproves(orderId)) {
      next = { status: "needs_new_upload" };
    }
    await db.completeJob(claim, (row) => (row.status === "refunded" ? {} : next));
  };
}

export interface EdgeDeps {
  /** For the publisher. The scan half must not touch it; negative controls do, on purpose. */
  db: LoadDatabase;
  clock: SimulatedClock;
  cacheMs: number;
}

const SIGNING_KEY = "simulated-signing-key";

/**
 * The manifest format on main: one signed document. The publisher reads the
 * database on a timer. A scan reads the cached document and runs the real
 * decision code.
 */
export function referenceEdge({ db, clock, cacheMs }: EdgeDeps): EdgeUnderTest {
  let published: SignedEdgeManifest | null = null;
  let cached: { at: number; manifest: SignedEdgeManifest } | null = null;
  let originReads = 0;
  return {
    async publish() {
      const { seq, editions } = await db.readCatalogue();
      const at = new Date(clock.now()).toISOString();
      published = signEdgeManifest(
        {
          manifest_version: 1,
          ledger_seq: seq,
          release_epoch: 1,
          generated_at: at,
          signature_kid: "simulated",
          tombstoned_bundles: [],
          tombstoned_editions: editions.filter((e) => e.withdrawn).map((e) => e.editionId),
          editions: Object.fromEntries(
            editions.map((e) => [
              e.editionId,
              {
                edition_id: e.editionId,
                design_id: e.editionId,
                bundle_sha256: "0".repeat(64),
                bundle_url: `https://cdn.example.com/bundles/${e.editionId}/`,
                min_shell_version: "1.0.0",
                generic_public: true,
                status: e.withdrawn ? ("withdrawn" as const) : ("active" as const),
                publication_rev: seq,
                release_epoch: 1,
                updated_at: at,
              },
            ]),
          ),
        },
        SIGNING_KEY,
      );
    },
    async scan(editionId) {
      if (!cached || clock.now() - cached.at >= cacheMs) {
        originReads += 1;
        if (published) cached = { at: clock.now(), manifest: published };
      }
      if (!cached) return { allowed: false, reason: "no_manifest" };
      const { allowed, reason } = evaluateGenericScan(cached.manifest, editionId, SIGNING_KEY, {
        now: new Date(clock.now()),
      });
      return { allowed, reason };
    },
    originReads: () => originReads,
  };
}
