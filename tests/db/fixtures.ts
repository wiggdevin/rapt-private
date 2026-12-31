import { createHash, randomBytes } from "node:crypto";
import type pg from "pg";

/** Raw-SQL fixtures, so each constraint is tested against Postgres and not through a helper. */
export type Row = Record<string, unknown>;
type Client = Pick<pg.Client, "query">;

let counter = 0;
export const uid = (prefix: string): string => `${prefix}_${++counter}_${randomBytes(4).toString("hex")}`;
export const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

export async function insert(client: Client, table: string, row: Row): Promise<void> {
  const keys = Object.keys(row);
  await client.query(
    `insert into ${table} (${keys.map((k) => `"${k}"`).join(", ")}) values (${keys.map((_, i) => `$${i + 1}`).join(", ")})`,
    keys.map((k) => row[k]),
  );
}

export async function seedSku(client: Client, overrides: Row = {}): Promise<{ sku: string; editionId: string }> {
  const editionId = uid("edition");
  const sku = uid("sku");
  await insert(client, "edition_pointers", {
    edition_id: editionId,
    design_id: "design",
    bundle_sha256: sha256(editionId),
    bundle_url: "https://cdn.example.test/bundle",
    min_shell_version: "1.0.0",
  });
  await insert(client, "print_inventory", {
    sku,
    edition_id: editionId,
    vendor: "prodigi",
    unit_cost_cents: 150,
    retail_price_cents: 900,
    ...overrides,
  });
  return { sku, editionId };
}

export interface SeededOrder {
  orderId: string;
  customerId: string;
  paymentId: string;
  intentId: string;
}

/** An order that may be printed: paid, with a succeeded payment. `unpaid` leaves the payment out. */
export async function seedOrder(client: Client, overrides: Row = {}, options: { unpaid?: boolean } = {}): Promise<SeededOrder> {
  const [customerId, orderId, paymentId, intentId] = [uid("cus"), uid("ord"), uid("pay"), uid("pi")];
  await insert(client, "customers", { id: customerId, email: `${customerId.toLowerCase()}@example.test` });
  await insert(client, "orders", {
    id: orderId,
    customer_id: customerId,
    status: "paid",
    paid_at: new Date(),
    subtotal_cents: 900,
    total_cents: 900,
    ...overrides,
  });
  if (!options.unpaid) await insert(client, "payments", { id: paymentId, order_id: orderId, stripe_payment_intent_id: intentId, amount_cents: 900, status: "succeeded" });
  return { orderId, customerId, paymentId, intentId };
}

export const refundOf = (paymentId: string, amount = 900, overrides: Row = {}): Row => ({
  id: uid("ref"), payment_id: paymentId, idempotency_key: uid("k"), amount_cents: amount, ...overrides,
});

export const disputeOf = (paymentId: string, overrides: Row = {}): Row => ({
  id: uid("dis"), payment_id: paymentId, stripe_dispute_id: uid("dp"), amount_cents: 900, status: "needs_response", ...overrides,
});

/** A queued print job for one line of the order. */
export async function seedPrintJob(client: Client, orderId: string, overrides: Row = {}): Promise<{ jobId: string; itemId: string }> {
  const jobId = uid("pj");
  await insert(client, "print_jobs", { id: jobId, order_id: orderId, order_generation: 1, vendor: "prodigi", idempotency_key: uid("k"), fulfillment_mode: "direct_gift_mail", ...overrides });
  const itemId = await seedItem(client, orderId, ++lines);
  await insert(client, "print_job_items", { print_job_id: jobId, order_item_id: itemId, order_id: orderId, copies: 1 });
  return { jobId, itemId };
}
let lines = 100;

/** One claim, as a worker makes it. A negative lease is one that has already run out. */
export const claimPrintJob = (client: Client, jobId: string, leaseSeconds = 60, worker = "worker") =>
  client.query(
    "update print_jobs set status = 'submitting', attempts = attempts + 1, lease_owner = $3, lease_expires_at = now() + make_interval(secs => $2) where id = $1",
    [jobId, leaseSeconds, worker],
  );

/** A queued artwork job. Its upload grant has run out, so the order's deletion need not wait for it. */
export async function seedModeBJob(client: Client, orderId: string, attempt = 1): Promise<string> {
  const id = uid("job");
  const past = { issued_at: new Date(Date.now() - 600_000), expires_at: new Date(Date.now() - 60_000) };
  await insert(client, "mode_b_jobs", { id, order_id: orderId, order_generation: 1, attempt, staging_key: await seedGrant(client, orderId, attempt, 1, past) });
  return id;
}

export const moveModeBJob = (client: Client, id: string, status: string) =>
  client.query(
    `update mode_b_jobs set status = $2, lease_owner = case when $2 = 'running' then 'worker' end,
       lease_expires_at = case when $2 = 'running' then now() + interval '1 minute' end where id = $1`,
    [id, status],
  );

export const mailFor = (overrides: Row = {}): Row => ({
  id: uid("em"), template_name: "order_shipped", idempotency_key: uid("k"), recipient_email: "a@example.test",
  ...("order_id" in overrides ? { order_generation: 1 } : {}), ...overrides,
});

/** A card for one line of an order, or for no order. */
export async function seedCard(client: Client, order: { orderId: string; itemId: string } | null, overrides: Row = {}): Promise<string> {
  const { editionId } = await seedSku(client);
  const [batch, copyId] = [uid("batch"), uid("copy")];
  await insert(client, "card_batches", { id: batch, edition_id: editionId, key_id: "k1", quantity: 10 });
  await insert(client, "card_entitlements", {
    copy_id: copyId, edition_id: editionId, batch_id: batch, key_id: "k1", secret_hmac_hex: sha256(copyId),
    ...(order ? { order_id: order.orderId, order_item_id: order.itemId, order_generation: 1 } : {}),
    ...overrides,
  });
  return copyId;
}

/** An owner's decision to bring something back. Counts only in the transaction it is written in. */
export async function reinstate(client: Client, kind: "edition" | "copy", subjectId: string, ownerId: string): Promise<void> {
  await insert(client, "reinstatements", { id: uid("rei"), subject_kind: kind, subject_id: subjectId, decided_by: ownerId, decision_ref: "review:1" });
}

export const acquireSlot = async (client: Client, orderId: string, generation = 1): Promise<boolean> =>
  (await client.query("select rapt_acquire_promotion_slot($1, $2) as ok", [orderId, generation])).rows[0].ok;
export const releaseSlot = async (client: Client, orderId: string): Promise<boolean> =>
  (await client.query("select rapt_release_promotion_slot($1) as ok", [orderId])).rows[0].ok;

export async function startDeletion(client: Client, orderId: string, horizonSeconds = -1): Promise<void> {
  await client.query(
    `update orders set deletion_state = 'DELETING', order_generation = order_generation + 1,
       deletion_started_at = now(), deletion_horizon_expires_at = now() + make_interval(secs => $2)
     where id = $1`,
    [orderId, horizonSeconds],
  );
}

export async function finishDeletion(client: Client, orderId: string): Promise<void> {
  await client.query("update orders set durable_delete_recorded_at = now() where id = $1", [orderId]);
  await client.query("update orders set deletion_state = 'DELETED' where id = $1", [orderId]);
}

export async function seedItem(client: Client, orderId: string, lineNumber = 1): Promise<string> {
  const { sku, editionId } = await seedSku(client);
  const id = uid("item");
  await insert(client, "order_items", { id, order_id: orderId, line_number: lineNumber, sku, edition_id: editionId, quantity: 1, unit_price_cents: 900 });
  return id;
}

export async function seedGrant(client: Client, orderId: string, attempt = 1, generation = 1, overrides: Row = {}): Promise<string> {
  const key = `staging/${orderId}/${generation}/${attempt}`;
  const line = await client.query("select id from order_items where order_id = $1 order by line_number limit 1", [orderId]);
  const itemId: string = line.rows[0]?.id ?? (await seedItem(client, orderId));
  await insert(client, "staging_upload_grants", {
    id: uid("grant"),
    order_id: orderId,
    order_item_id: itemId,
    order_generation: generation,
    attempt,
    object_key: key,
    max_bytes: 1000,
    expires_at: new Date(Date.now() + 60_000),
    ...overrides,
  });
  return key;
}

export async function seedUser(client: Client, role: "owner" | "operator" | "agent"): Promise<string> {
  const id = uid("usr");
  await insert(client, "auth_users", { id, name: role, email: `${id}@example.test`, role });
  return id;
}

export async function seedPasskey(client: Client, userId: string): Promise<{ id: string; credentialId: string }> {
  const [id, credentialId] = [uid("pk"), uid("cred")];
  await insert(client, "auth_passkeys", { id, user_id: userId, public_key: "x", credential_id: credentialId, counter: 0, device_type: "singleDevice", backed_up: false });
  return { id, credentialId };
}

export const envelope = (): Row => ({
  edition_id: "edition",
  release_epoch: 3,
  git_sha: "a".repeat(40),
  deployment_id: "deployment",
  env_config_digest: sha256("env"),
  bundle_sha256: sha256("bundle"),
  release_rev: 4,
  rights_rev: 2,
  receipt_id: "receipt",
});
