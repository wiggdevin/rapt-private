/**
 * The seams of the simulated load workload. Everything the system under test
 * can reach is one of these, so a real adapter can replace a stand-in without
 * touching the workload or its proofs.
 */
/** Who is asking the database for something. Used to show that scans never do. */
export type Origin = "checkout" | "webhook" | "worker" | "publisher" | "scan";

export type QueueName = "prepare" | "review" | "print" | "email";
export type EmailKind = "confirmation" | "shipped" | "refunded";
export type OrderStatus = "awaiting_payment" | "paid" | "printing" | "shipped" | "needs_new_upload" | "refunded";
export type WebhookSource = "stripe" | "print_vendor";
export type WebhookType =
  | "checkout.session.completed"
  | "checkout.session.async_payment_succeeded"
  | "charge.refunded"
  | "print.shipped";

export interface OrderRow {
  orderId: string;
  personalised: boolean;
  status: OrderStatus;
}

export interface InboxEvent {
  eventId: string;
  type: WebhookType;
  orderId: string;
  /** False for a checkout that completed before the money arrived. */
  paid: boolean;
}

export interface Job {
  queue: QueueName;
  orderId: string;
  kind?: EmailKind;
}

export interface Change {
  status?: OrderStatus;
  jobs?: Job[];
}

/** Decided inside the transaction, against the row as it is then. */
export type Decide = (order: OrderRow) => Change;

export interface Claim<T> {
  rowId: string;
  item: T;
  /** Rises with every claim of the row, so a stale holder cannot complete it. */
  attempt: number;
}

export interface LoadDatabase {
  insertOrder(order: OrderRow): Promise<void>;
  getOrder(orderId: string): Promise<OrderRow | null>;
  /** Inserts unless the event id is already there. */
  storeEvent(event: InboxEvent): Promise<"stored" | "duplicate">;
  claimEvent(leaseMs: number): Promise<Claim<InboxEvent> | null>;
  /** One transaction: applies the change and finishes the event. False if the claim was lost. */
  completeEvent(claim: Claim<InboxEvent>, decide: Decide): Promise<boolean>;
  claimJob(queue: QueueName, leaseMs: number): Promise<Claim<Job> | null>;
  completeJob(claim: Claim<Job>, decide: Decide): Promise<boolean>;
  readCatalogue(): Promise<{ seq: number; editions: { editionId: string; withdrawn: boolean }[] }>;
  withdrawEdition(editionId: string): Promise<void>;
}

export interface ScanResult {
  allowed: boolean;
  reason: string;
}

/**
 * The public edge as one part: the publisher that fills it and the generic scan
 * that reads it. Both halves are swapped together when the manifest format changes.
 */
export interface EdgeUnderTest {
  /** Reads the catalogue from the database and publishes it. Runs on a timer. */
  publish(): Promise<void>;
  /** The public path of a generic scan. */
  scan(editionId: string): Promise<ScanResult>;
  /** How often a scan had to go back to the edge for a fresh copy. */
  originReads(): number;
}

export interface PrintVendor {
  submit(idempotencyKey: string, orderId: string): Promise<void>;
}

export interface Mailer {
  send(idempotencyKey: string, orderId: string, kind: EmailKind): Promise<void>;
}

export interface WebhookResponse {
  status: number;
}

/** The webhook endpoint under test. A rejected promise counts as a failed delivery. */
export interface WebhookEndpoint {
  deliver(source: WebhookSource, rawBody: string, signatureHeader: string): Promise<WebhookResponse>;
}
