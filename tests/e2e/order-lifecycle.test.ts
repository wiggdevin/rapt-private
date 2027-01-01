import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  cardEntitlements, crmContacts, emailAddressHmac, type MailEnqueue, PostgresDeletionStore, PostgresMailOutbox,
  PostgresMailSuppression, PostgresMediaStore, PostgresOrderCommands, PostgresPrintStore,
} from "../../src/db/index.js";
import { InMemoryMediaBucket, RaceFreeDeletionFence } from "../../src/deletion/fence.js";
import { MEDIA_LINK_MIN_SECONDS, type MediaLink } from "../../src/edge/media-links.js";
import { createStripeProcessor } from "../../src/worker/jobs.js";
import { bootstrap, Browser } from "../auth/support.js";
import { replaceClock, TestLedger } from "../db/deletion-fixture.js";
import { insert, seedCustomer, seedSku, sha256, uid } from "../db/fixtures.js";
import { describeWithDatabase, expectRefused } from "../db/support.js";
import { openServer, post, shop, signedBounce, signedStripe } from "../server/support.js";
import { stripeEvent } from "../stripe/support.js";

describeWithDatabase("one order through Plane C", (t) => {
  let http: Awaited<ReturnType<typeof openServer>>;
  beforeAll(async () => { http = await openServer(t); });
  afterAll(async () => { await http?.close(); });

  it("pays, fulfills, restricts, deletes and erases using local providers", async () => {
    const { deps, queries, send } = http;
    const { database, config, stripe } = deps;
    const rows = async (statement: string, ...values: unknown[]) => (await t.sql.query(statement, values)).rows;
    const owner = new Browser(http.browser);
    expect((await owner.enroll(await bootstrap(t))).status).toBe(200);
    expect((await owner.signIn()).status).toBe(200);
    const staff = (path: string, body?: unknown) => {
      const init = body === undefined ? {} : post(body);
      const headers = owner.request(body === undefined ? "GET" : "POST", "/session").headers;
      return send("/api/staff/" + path, { ...init, headers });
    };

    const email = "buyer@example.test";
    const gift = "gift@example.test";
    const digest = emailAddressHmac(email, config.emailHmacKey);
    const customerId = await seedCustomer(t.sql, { email, name: "Buyer" });
    await database.db.insert(crmContacts).values([
      { id: uid("contact"), kind: "customer", customerId, displayName: "Buyer" },
      { id: uid("contact"), kind: "other", email, emailHmacHex: digest, displayName: "Buyer" },
    ]);
    const { sku, editionId } = await seedSku(t.sql);
    const [batchId, keyId, copyId] = [uid("batch"), uid("key"), uid("copy")];
    await insert(t.sql, "edition_pointers", {
      edition_id: editionId, design_id: uid("design"), bundle_sha256: sha256(editionId),
      bundle_url: "https://cdn.example.test/art", min_shell_version: "1",
    });
    await insert(t.sql, "card_batches", { id: batchId, edition_id: editionId, key_id: keyId, quantity: 1 });
    const cartKey = randomUUID();
    const checkout = () => send("/checkout-sessions", shop({ items: [{ productId: sku, quantity: 1 }] }, cartKey));
    const page = await checkout();
    expect(page.status).toBe(200);
    const { id: sessionId } = await page.json();
    expect((await (await checkout()).json()).id).toBe(sessionId);
    expect(stripe.sessions).toHaveLength(1);
    const status = async () => (await send("/order-status", shop({ sessionId }))).json();
    const items = [{ productId: sku, quantity: 1 }];
    expect(await status()).toEqual({ stage: "pending", items });
    const [made] = await rows("select o.id, i.id as item from orders o join order_items i on i.order_id = o.id");
    const { id: orderId, item: orderItemId } = made!;
    const order = { orderId, orderGeneration: 1 };

    const processor = createStripeProcessor(deps);
    const deliver = async (event: ReturnType<typeof stripeEvent>) => {
      const result = await send("/webhooks/stripe", signedStripe(config, event));
      expect(result.status).toBe(200);
      return (await result.json()).outcome;
    };
    const intent = uid("pi");
    const charge = uid("ch");
    stripe.setCharge(intent, charge);
    const paid = stripeEvent("checkout.session.completed", {
      object: "checkout.session", id: sessionId, mode: "payment", status: "complete", payment_status: "paid",
      payment_intent: intent, amount_total: 900, currency: "usd", metadata: { order_id: orderId },
    });
    expect(await deliver(paid)).toBe("stored");
    expect(await deliver(paid)).toBe("duplicate");
    // Only a paid Checkout session can pay the order. A second report of the intent grants nothing.
    expect(await deliver(stripeEvent("payment_intent.succeeded", {
      object: "payment_intent", id: intent, latest_charge: charge, amount_received: 900,
    }))).toBe("ignored");
    expect(queries.restricting).toBe(0);
    expect(await processor.drain()).toMatchObject({ processed: 1, retried: 0, needsReview: [] });
    expect(await status()).toEqual({ stage: "paid", items });
    // The customer who was there before, and the address from Stripe's page.
    expect(await rows("select customer_id from orders where id=$1", orderId)).toEqual([{ customer_id: customerId }]);
    expect(await rows("select 1 from order_recipients where order_id=$1", orderId)).toHaveLength(1);
    const commands = new PostgresOrderCommands(database, config.emailHmacKey);
    expect(await commands.mayPlayOrPrint(orderId)).toBe(true);
    // Mint through the real entitlement guard after payment has committed.
    await database.db.insert(cardEntitlements).values({
      ...order, orderItemId, editionId, batchId, keyId, copyId, secretHmacHex: sha256(copyId),
    });
    expect(await rows("select status from card_entitlements where copy_id=$1", copyId)).toEqual([{ status: "active" }]);

    const queue = new PostgresMailOutbox(database, config.emailHmacKey);
    const suppression = new PostgresMailSuppression(database, config.emailHmacKey);
    const mail = (templateName: MailEnqueue["templateName"], fields: Partial<MailEnqueue> = {}): MailEnqueue => ({
      ...order, id: uid("mail"), idempotencyKey: uid("key"), recipientEmail: email, customerId,
      templateName, templateRefs: { order_id: orderId }, ...fields,
    });
    const mailState = async (id: string) => (await rows(
      "select status, recipient_email is null and recipient_email_hmac is null as cleared from email_outbox where id=$1", id,
    ))[0];
    const deliveries = new Map<string, string>();
    const resend = async (key: string) => {
      if (!deliveries.has(key)) deliveries.set(key, randomUUID());
      return deliveries.get(key)!;
    };
    const sendMail = async (entry: MailEnqueue) => {
      expect(await queue.enqueue(entry)).toBe("created");
      const claim = await queue.claim({ id: entry.id, nowMs: Date.now() + 1000, leaseMs: 120_000 });
      if (!claim) throw new Error("Missing mail claim");
      const { id, leaseToken, recipientEmail, idempotencyKey } = claim.row;
      let pending: Promise<string> | undefined;
      expect(await suppression.whileNotSuppressed(recipientEmail, () => { pending = resend(idempotencyKey); })).toBe(true);
      const providerMessageId = await pending;
      if (!providerMessageId) throw new Error("Mail did not start");
      expect(await queue.settle({ id, leaseToken, outcome: "sent", providerMessageId })).toBe(true);
      expect(await mailState(id)).toEqual({ status: "sent", cleared: true });
      return providerMessageId;
    };
    // The gift recipient can bounce independently of the buyer who later receives deletion notices.
    const message = await sendMail(mail("gift_received", { orderItemId, recipientEmail: gift }));

    const advance = await replaceClock(t);
    await advance(new Date());
    const ledger = new TestLedger();
    const store = new PostgresDeletionStore(database, ledger.append());
    const bucket = new InMemoryMediaBucket();
    const fence = new RaceFreeDeletionFence({ media: bucket, others: [] }, store, { maxGrantHorizonMs: config.maxGrantHorizonMs });
    expect(fence.deletionHorizonMs).toBeGreaterThanOrEqual(172_840_000);
    const media = new PostgresMediaStore(database);
    const grant = await fence.issueSingleKeyStagingGrant(orderId, 1);
    expect(grant.key).toBe(`staging/${orderId}/1/1`);
    await media.recordUploadGrant({
      ...order, id: uid("grant"), orderItemId, attempt: 1, objectKey: grant.key,
      maxBytes: 4096, expiresAt: new Date(grant.expiresAtMs),
    });
    const { etag } = await bucket.putObject(grant.key, "test artwork", grant.expiresAtMs);
    const jobId = uid("job");
    await media.enqueueModeBJob({ ...order, id: jobId, attempt: 1, stagingKey: grant.key });
    const render = await media.claimNextModeBJob({ leaseOwner: "worker", leaseMs: 60_000 });
    if (!render || render.id !== jobId) throw new Error("Missing media claim");
    expect(await media.transitionModeBJob({ ...render, status: "qa_passed" })).toBe(true);
    const filename = "print.png";
    expect(await fence.promoteStagingToFinal({
      orderId, jobGeneration: grant.generation, stagingKey: grant.key, verifiedEtag: etag, finalFilename: filename,
    })).toEqual({ promoted: true });
    expect(await rows("select released_at is not null as released from media_promotions where order_id=$1", orderId))
      .toEqual([{ released: true }]);
    expect(await media.transitionModeBJob({ id: jobId, status: "promoted" })).toBe(true);

    const print = new PostgresPrintStore(database);
    const makeJob = () => ({
      ...order, id: uid("print"), vendor: "cardly", idempotencyKey: uid("submit"),
      fulfillmentMode: "ship_to_buyer_blank_envelope", items: [{ orderItemId, copyId, artworkSha256: sha256("test artwork") }],
    });
    const job = makeJob();
    await print.enqueuePrintJob(job);
    const next = async () => (await staff("print-jobs/next", {})).json();
    const { job: lease } = await next();
    expect(lease).toMatchObject({ id: job.id, attempts: 1, vendor: "cardly" });
    const link = (use: string, expiresInSeconds?: number) => staff("media-links/" + use, { orderId, filename, expiresInSeconds });
    expect((await link("playback")).status).toBe(200);
    expect((await link("print", 136_799)).status).toBe(400);
    const signed = await link("print", MEDIA_LINK_MIN_SECONDS.print);
    expect(signed.status).toBe(200);
    const artwork: MediaLink = await signed.json();
    const printer = async ({ url, expiresAtMs }: MediaLink) => {
      const asset = new URL(url);
      expect(asset.pathname).toBe(`/test-media/orders/${orderId}/${filename}`);
      expect(Number(asset.searchParams.get("X-Amz-Expires"))).toBe(136_800);
      expect(expiresAtMs - Date.now()).toBeGreaterThan(24 * 3600_000);
      expect(await bucket.headObject(`orders/${orderId}/${filename}`)).toMatchObject({ etag });
      return uid("vendor");
    };
    const copy = { kind: "print_vendor" as const, copyId: uid("external") };
    expect(await store.authorizeExternalCopy({ orderId, generation: 1, ...copy })).toEqual({ ok: true });
    expect(await print.markSubmitting(lease)).toBe(true);
    const vendorOrderId = await printer(artwork);
    expect(await print.recordPrintSubmitted({ ...lease, vendorOrderId })).toBe(true);
    expect(await print.recordPrintOutcome({ id: job.id, vendorOrderId, status: "shipped" })).toBe(true);
    const reprint = makeJob();
    await print.enqueuePrintJob(reprint);
    const waiting = mail("card_shipped");
    expect(await queue.enqueue(waiting)).toBe("created");

    const refund = stripeEvent("charge.refunded", {
      id: charge, object: "charge", payment_intent: intent, amount: 900, amount_refunded: 900, refunded: true, currency: "usd",
    });
    const before = { ...queries };
    expect(await deliver(refund)).toBe("stored");
    expect(queries.main).toBe(before.main);
    expect(queries.restricting).toBeGreaterThan(before.restricting);
    expect(await commands.mayPlayOrPrint(orderId)).toBe(false);
    expect((await link("playback")).status).toBe(403);
    expect(await processor.drain()).toMatchObject({ processed: 1, retried: 0, needsReview: [] });
    expect(await rows("select hold from payment_restrictions where event_id=$1", refund.id)).toEqual([{ hold: "refund" }]);
    expect(await rows("select fully_refunded from refund_totals where event_id=$1", refund.id)).toEqual([{ fully_refunded: true }]);
    expect(await rows("select 1 from pending_restrictions where event_id=$1", refund.id)).toEqual([]);
    for (const use of ["playback", "print"]) expect((await link(use)).status).toBe(403);
    await expectRefused(queue.enqueue(mail("order_confirmation")), "media_order_ineligible");
    await expectRefused(queue.claim({ id: waiting.id, nowMs: Date.now() + 1000, leaseMs: 60_000 }), "media_order_ineligible");
    expect(await next()).toEqual({ job: null, skipped: [{ id: reprint.id, constraint: "print_jobs_order_ineligible" }] });
    expect(await (await staff("print-jobs/cancel", { id: reprint.id })).json()).toEqual({
      canceled: true, previousStatus: "queued", vendorCancellationNeeded: false,
    });
    const printAudit = await rows(
      "select action, outcome, target_id from audit_log where target_type = 'print_job' and action in ('print.claim', 'print.cancel') order by id",
    );
    expect(printAudit).toEqual([
      { action: "print.claim", outcome: "allowed", target_id: job.id },
      { action: "print.cancel", outcome: "allowed", target_id: reprint.id },
    ]);

    const bounce = signedBounce(config, gift, message);
    for (const expected of ["handled", "duplicate"]) {
      const reply = await send("/webhooks/resend", bounce);
      expect(reply.status).toBe(200);
      expect(await reply.json()).toEqual({ status: expected });
    }
    expect(await rows("select type from email_events where provider_message_id=$1", message)).toEqual([{ type: "bounced" }]);
    expect(await rows("select reason from email_suppressions where email_hmac_hex=$1", emailAddressHmac(gift, config.emailHmacKey)))
      .toEqual([{ reason: "hard_bounce" }]);
    expect(await suppression.whileNotSuppressed(gift, () => { throw new Error("Suppressed mail started"); })).toBe(false);

    const request = mail("deletion_request_received");
    expect(await queue.enqueue(request)).toBe("created");
    const deleting = await store.beginDeletion({ orderId, horizonMs: fence.deletionHorizonMs });
    expect(deleting.deletionState).toBe("DELETING");
    expect(await mailState(waiting.id)).toEqual({ status: "canceled", cleared: true });
    expect((await mailState(request.id)).status).toBe("pending");
    // Resume from the committed fence. The real orchestrator records DELETE_ORDER and sweeps the bucket.
    expect((await fence.initiateDeletion(orderId)).durableDeleteRecorded).toBe(true);
    expect(ledger.generationsOf(orderId)).toEqual([[2], [2]]);
    expect(await bucket.keys()).toEqual([]);
    expect((await store.getReceipt(orderId))?.status).toBe("PROVISIONAL");
    await store.closeExternalCopies({ orderId, copies: [copy] });
    expect(await rows("select 1 from order_recipients where order_id=$1", orderId)).toHaveLength(1);
    await expect(fence.finalizeSweepAndIssueReceipt({ orderId })).rejects.toMatchObject({ code: "horizon_not_passed" });
    await advance(new Date(deleting.horizonExpiresAtMs!));
    const provisional = await fence.finalizeSweepAndIssueReceipt({ orderId });
    expect(provisional).toMatchObject({ status: "PROVISIONAL", horizonSatisfied: true, externalCopies: { print_vendor: "outstanding", downloaded_print_composite: "outstanding" } });
    expect((await store.getOrder(orderId))?.deletionState).toBe("DELETED");
    expect(await mailState(request.id)).toEqual({ status: "canceled", cleared: true });
    expect(await rows("select 1 from order_recipients where order_id=$1", orderId)).toEqual([]);
    const confirm = (copyId: string) => fence.confirmExternalDeletion({
      orderId, copyId, confirmedBy: "prodigi", evidenceRef: uid("confirmation"),
    });
    // The print link and the print job that staff took count as copies of their own.
    const others = await rows("select copy_id from external_copies where order_id=$1 and copy_id <> $2", orderId, copy.copyId);
    expect(others).toHaveLength(2);
    for (const { copy_id } of others) expect(await confirm(copy_id)).toMatchObject({ status: "PROVISIONAL" });
    const proof = await confirm(copy.copyId);
    if (proof?.status !== "FINAL") throw new Error("Missing final receipt");
    const receipt = () => mail("deletion_receipt", {
      orderGeneration: proof.orderGeneration, deletionReceiptId: proof.receiptId, deletionReceiptRevision: proof.revision,
    });
    await sendMail(receipt());
    const pending = receipt();
    expect(await queue.enqueue(pending)).toBe("created");
    expect((await staff("orders/erase", { customerId })).status).toBe(200);
    expect(await mailState(pending.id)).toEqual({ status: "canceled", cleared: true });
    expect(await rows("select 1 from customers where id=$1 and erased_at is not null and email<>$2 and name is null", customerId, email))
      .toHaveLength(1);
    expect(await rows("select 1 from crm_contacts where erased_at is not null and display_name is null and email is null")).toHaveLength(2);
    expect(await rows("select 1 from erased_email_hashes where email_hmac_hex=$1", digest)).toHaveLength(1);
    await expectRefused(database.db.insert(crmContacts).values({
      id: uid("contact"), kind: "other", email, emailHmacHex: digest,
    }), "email_erased");
    expect(await queue.enqueue(receipt())).toBe("erased");
  }, 60_000);
});
