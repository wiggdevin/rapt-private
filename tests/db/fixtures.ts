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

export async function seedOrder(client: Client, overrides: Row = {}): Promise<{ orderId: string; customerId: string }> {
  const customerId = uid("cus");
  const orderId = uid("ord");
  await insert(client, "customers", { id: customerId, email: `${customerId}@example.test` });
  await insert(client, "orders", {
    id: orderId,
    customer_id: customerId,
    status: "paid",
    paid_at: new Date(),
    subtotal_cents: 900,
    total_cents: 900,
    ...overrides,
  });
  return { orderId, customerId };
}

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

export async function seedGrant(client: Client, orderId: string, attempt = 1, generation = 1): Promise<string> {
  const key = `staging/${orderId}/${generation}/${attempt}`;
  await insert(client, "staging_upload_grants", {
    id: uid("grant"),
    order_id: orderId,
    order_generation: generation,
    attempt,
    object_key: key,
    max_bytes: 1000,
    expires_at: new Date(Date.now() + 60_000),
  });
  return key;
}

export async function seedUser(client: Client, role: "owner" | "operator" | "agent"): Promise<string> {
  const id = uid("usr");
  await insert(client, "auth_users", { id, name: role, email: `${id}@example.test`, role });
  return id;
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
