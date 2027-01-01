import { createHash, randomBytes } from "node:crypto";
import type pg from "pg";

/** Raw-SQL fixtures, so each constraint is tested against Postgres and not through a helper. */
export type Row = Record<string, unknown>;
export type Client = Pick<pg.Client, "query">;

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

export async function seedUser(client: Client, role: "owner" | "operator" | "agent"): Promise<string> {
  const id = uid("usr");
  await insert(client, "auth_users", { id, name: role, email: `${id}@example.test`, role });
  return id;
}

/** An open invite. `created_by` stays empty, as for the first owner and for a recovery, unless given. */
export async function seedInvite(client: Client, userId: string, overrides: Row = {}): Promise<string> {
  const id = uid("inv");
  await insert(client, "auth_enrollment_invites", { id, token_sha256: sha256(id), user_id: userId, expires_at: new Date(Date.now() + 1_800_000), ...overrides });
  return id;
}

/** Spends an invite on a credential, as the sign-in code does right before the passkey is stored. */
export const spendInvite = (client: Client, id: string, credentialId: string) =>
  client.query("update auth_enrollment_invites set consumed_at = clock_timestamp(), credential_id = $2 where id = $1", [id, credentialId]);

export const passkeyRow = (userId: string, credentialId: string): Row => ({
  id: uid("pk"), user_id: userId, public_key: "x", credential_id: credentialId, counter: 0, device_type: "singleDevice", backed_up: false,
});

/** The first passkey of a person, enrolled through an invite like every other. */
export async function seedPasskey(client: Client, userId: string): Promise<{ id: string; credentialId: string }> {
  const credentialId = uid("cred");
  await spendInvite(client, await seedInvite(client, userId), credentialId);
  const row = passkeyRow(userId, credentialId);
  await insert(client, "auth_passkeys", row);
  return { id: row.id as string, credentialId };
}

/** A print-on-demand SKU of an edition of its own, unless `overrides` say otherwise. */
export async function seedSku(client: Client, overrides: Row = {}): Promise<{ sku: string; editionId: string }> {
  const [sku, editionId] = [uid("sku"), uid("edition")];
  await insert(client, "print_inventory", { sku, edition_id: editionId, vendor: "prodigi", unit_cost_cents: 150, retail_price_cents: 900, ...overrides });
  return { sku, editionId };
}

export async function seedCustomer(client: Client, overrides: Row = {}): Promise<string> {
  const id = uid("cus");
  await insert(client, "customers", { id, email: `${id}@example.test`, ...overrides });
  return id;
}

/** An ACTIVE order that waits for payment, with a customer of its own, and with `lines` lines of 900 each. */
export async function seedOrder(client: Client, { lines = 0, ...overrides }: Row & { lines?: number } = {}): Promise<string> {
  const id = uid("ord");
  await insert(client, "order_fences", { order_id: id });
  await insert(client, "orders", { id, customer_id: await seedCustomer(client), ...overrides });
  for (let n = 1; n <= lines; n++) await insert(client, "order_items", await lineRow(client, id, { line_number: n }));
  return id;
}

/** The payment that fits an order as it is now. Opens the checkout page if there is none. */
export async function paymentRow(client: Client, orderId: string, overrides: Row = {}): Promise<Row> {
  await client.query("update orders set stripe_checkout_session_id = $2 where id = $1 and stripe_checkout_session_id is null", [orderId, uid("cs")]);
  const { rows: [order] } = await client.query("select stripe_checkout_session_id, total_cents as amount_cents, currency from orders where id = $1", [orderId]);
  return { order_id: orderId, stripe_payment_intent_id: uid("pi"), stripe_charge_id: uid("ch"), ...order, ...overrides };
}

/** Pays an order, which is the only way to `paid`. */
export async function pay(client: Client, orderId: string, overrides: Row = {}): Promise<{ intent: string; charge: string }> {
  const row = await paymentRow(client, orderId, overrides);
  await insert(client, "payments", row);
  return { intent: row["stripe_payment_intent_id"] as string, charge: row["stripe_charge_id"] as string };
}

/** Starts the deletion of an order as the store does it, but without the store. */
export const startDeletion = (client: Client, id: string) =>
  client.query("update order_fences set deletion_state = 'DELETING', order_generation = 2, deletion_started_at = rapt_deletion_clock(), horizon_expires_at = rapt_deletion_clock() where order_id = $1", [id]);

/** A line with a new SKU, unless `overrides` name one. */
export async function lineRow(client: Client, orderId: string, overrides: Row = {}): Promise<Row> {
  const { sku, editionId } = overrides["sku"] ? { sku: "", editionId: "" } : await seedSku(client);
  return { id: uid("item"), order_id: orderId, line_number: 1, sku, edition_id: editionId, quantity: 1, unit_price_cents: 900, ...overrides };
}

export const recipientRow = (orderId: string, overrides: Row = {}): Row => ({
  order_id: orderId, recipient_name: "Jamie Example", address_line1: "1 Test St", city: "Testville", postal_code: "00000", country_code: "US", ...overrides,
});

/** A paid order with its card and address, and a print job for it that is not queued yet. */
export async function seedPrintable(client: Client) {
  const orderId = await seedOrder(client, { lines: 1 });
  const { charge } = await pay(client, orderId);
  await insert(client, "order_recipients", recipientRow(orderId));
  const { rows: [item] } = await client.query("select id, edition_id from order_items where order_id = $1", [orderId]);
  const edition_id = item.edition_id;
  const [batch, keyId, copyId] = [uid("batch"), uid("key"), uid("copy")];
  await insert(client, "edition_pointers", {
    edition_id, design_id: uid("design"), bundle_sha256: sha256(edition_id),
    bundle_url: "https://cdn.example.test/art", min_shell_version: "1",
  });
  await insert(client, "card_batches", { id: batch, edition_id, key_id: keyId, quantity: 1 });
  await insert(client, "card_entitlements", {
    order_id: orderId, order_generation: 1, order_item_id: item.id, copy_id: copyId,
    edition_id, batch_id: batch, key_id: keyId, secret_hmac_hex: sha256(copyId),
  });
  const job = {
    id: uid("print"), orderId, orderGeneration: 1, vendor: "prodigi", idempotencyKey: uid("key"),
    fulfillmentMode: "ship_to_buyer_blank_envelope", items: [{ orderItemId: item.id, copyId, artworkSha256: sha256(copyId) }],
  };
  const hold = () => insert(client, "payment_restrictions", { stripe_charge_id: charge, hold: "refund" });
  return { job, hold };
}
