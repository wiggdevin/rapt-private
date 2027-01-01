/** One order for a printer. Everything in it is private: never log it. */
export interface PrintOrder {
  /** Our id of the job. The printer finds the order by it. */
  reference: string;
  /** The printer never makes a second order for the same key. */
  idempotencyKey: string;
  /** Of the order it belongs to. */
  generation: number;
  fulfillmentMode: string;
  recipient: PrintRecipient;
  /** One for each card, because each card has its own code. */
  items: { copyId: string; sku: string; artworkUrl: string; artworkSha256: string }[];
}

export interface PrintRecipient {
  name: string;
  line1: string;
  line2: string | null;
  city: string;
  state: string | null;
  postalCode: string;
  countryCode: string;
  email: string | null;
  phone: string | null;
}

export interface VendorOrder {
  vendorOrderId: string;
  /** The printer has stopped it, and prints nothing. */
  canceled: boolean;
}

/** How far an order is at the printer. */
export interface PrintProgress {
  /** `shipped` only once everything left. `accepted` also if the printer's answer does not say. */
  stage: "accepted" | "in_production" | "shipped" | "cancelled";
  /** Why a person should look at it there, as a short code. Null if nothing is wrong. */
  attention: string | null;
  /** Those that left. */
  parcels: {
    /** The printer's own, the same at every look. Null if it gives none. */
    id: string | null;
    carrier: string | null;
    trackingNumber: string | null;
    trackingUrl: string | null;
  }[];
}

/**
 * The printer will never take this order as it is, and has not taken it: an address that it cannot send to, for example.
 * Not for a wrong key or setting, a full queue or a limit, which say nothing about the order.
 */
export class PrintRejectedError extends Error {
  override readonly name = "PrintRejectedError";
  constructor() {
    super("The printer rejected the order");
  }
}

/** A printer. The coordinator stands behind it. Whatever it throws, apart from `PrintRejectedError`, means "not known". */
export interface PrintVendorPort {
  /** Changes whenever the same `PrintOrder` would give another request, such as with other products or a callback address. */
  readonly version: string;
  /** The same order can come again. It must give the same request, and the printer's first order. */
  submit(order: PrintOrder): Promise<VendorOrder>;
  /** Null only if the printer has no order with this reference. */
  lookup(reference: string): Promise<VendorOrder | null>;
  /** `cancelled` once the printer confirms it, also when it was before. `refused` if it can no longer be stopped. */
  cancel(order: { reference: string; vendorOrderId: string }): Promise<"cancelled" | "refused">;
  /** How far an order is that the printer took. */
  follow(order: { reference: string; vendorOrderId: string }): Promise<PrintProgress>;
}
