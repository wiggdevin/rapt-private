import type {
  CardDeliveredInput,
  CardShippedInput,
  DeletionReceiptInput,
  DeletionRequestReceivedInput,
  EmailSendConfig,
  GiftReceivedInput,
  OrderCancelledInput,
  OrderConfirmationInput,
  PlaybackTurnedOffInput,
  PrintDelayedInput,
  RefundIssuedInput,
} from "../../src/emails/index.js";

/**
 * Synthetic fixtures only. Names are placeholders, addresses use the reserved
 * example.com domain, and no value here belongs to a real customer or order.
 */
export const TEST_CONFIG: EmailSendConfig = {
  fromAddress: "orders@send.raptcards.com",
  replyTo: "help@example.com",
  helpUrl: "https://raptcards.com/help",
  trackingHosts: ["tracking.example.com"],
};

export const orderConfirmationFixture: OrderConfirmationInput = {
  orderId: "ord_test_1001",
  customerName: "Sample Buyer",
  placedAt: "2027-01-10T12:05:00.000Z",
  items: [
    { description: "Our Date Book card", quantity: 2, unitAmountCents: 1200 },
    { description: "Blank envelope", quantity: 1, unitAmountCents: 0 },
  ],
  shippingCents: 499,
  taxCents: 215,
  totalCents: 3114,
  currency: "USD",
  shipTo: ["Sample Buyer", "123 Example Street", "Springfield, EX 00000"],
  orderUrl: "https://raptcards.com/orders/ord_test_1001",
};

export const cardShippedFixture: CardShippedInput = {
  orderId: "ord_test_1001",
  parcelId: "parcel_test_0001",
  customerName: "Sample Buyer",
  shippedAt: "2027-01-12T09:30:00.000Z",
  carrier: "Example Post",
  trackingNumber: "TEST0000000001",
  trackingUrl: "https://tracking.example.com/t/TEST0000000001",
  estimatedDelivery: { earliest: "2027-01-15T00:00:00.000Z", latest: "2027-01-18T00:00:00.000Z" },
  shipTo: ["Sample Buyer", "123 Example Street", "Springfield, EX 00000"],
};

export const giftReceivedFixture: GiftReceivedInput = {
  notificationId: "gift_test_0001",
  orderId: "ord_test_1001",
  recipientName: "Sample Recipient",
  senderName: "Sample Buyer",
  cardName: "Our Date Book",
};

export const provisionalReceiptFixture: DeletionReceiptInput = {
  orderId: "ord_test_1001",
  customerName: "Sample Buyer",
  receiptId: "del-ord_test_1001-g2",
  orderGeneration: 2,
  status: "PROVISIONAL",
  issuedAt: "2027-01-20T16:45:00.000Z",
  internalPrefixEmptyVerifiedAt: "2027-01-20T16:45:00.000Z",
  horizonSatisfied: true,
  externalCopies: {
    ai_vendor: "confirmed",
    downloaded_print_composite: "not_applicable",
    print_vendor: "outstanding",
  },
  refund: { amountCents: 3114, paidCents: 3114, currency: "USD", destination: { brand: "visa", last4: "4242" } },
};

export const finalReceiptFixture: DeletionReceiptInput = {
  ...provisionalReceiptFixture,
  status: "FINAL",
  finalizedAt: "2027-01-22T08:10:00.000Z",
  externalCopies: {
    ai_vendor: "confirmed",
    downloaded_print_composite: "not_applicable",
    print_vendor: "confirmed",
  },
  refund: undefined,
};

export const refundIssuedFixture: RefundIssuedInput = {
  orderId: "ord_test_1001",
  refundId: "refund_test_0001",
  customerName: "Sample Buyer",
  refund: { amountCents: 1200, paidCents: 3114, currency: "USD" },
};

export const orderCancelledFixture: OrderCancelledInput = {
  orderId: "ord_test_1001",
  customerName: "Sample Buyer",
  payment: "not_charged",
};

export const printDelayedFixture: PrintDelayedInput = {
  orderId: "ord_test_1001",
  customerName: "Sample Buyer",
};

export const cardDeliveredFixture: CardDeliveredInput = {
  orderId: "ord_test_1001",
  customerName: "Sample Buyer",
  deliveredAt: "2027-01-16T18:20:00.000Z",
};

export const deletionRequestFixture: DeletionRequestReceivedInput = {
  orderId: "ord_test_1001",
  customerName: "Sample Buyer",
  requestedAt: "2027-01-20T16:00:00.000Z",
  internalPrefixEmptyVerifiedAt: null,
  externalCopies: {
    ai_vendor: "outstanding",
    downloaded_print_composite: "not_applicable",
    print_vendor: "outstanding",
  },
};

export const playbackTurnedOffFixture: PlaybackTurnedOffInput = {
  orderId: "ord_test_1001",
  notificationId: "off_test_0001",
  customerName: "Sample Buyer",
};

export const TEST_RECIPIENT = "buyer@example.com";

/** Scan-link shapes that must never get into an email through any URL field. */
export const SCAN_LINKS: readonly string[] = [
  "https://raptcards.com/c/TESTCODE",
  "https://raptcards.com/e/TESTCODE",
  "https://raptcards.com/watch/TESTCODE",
  "https://www.raptcards.com/c/TESTCODE",
  "https://RAPTCARDS.com/C/TESTCODE",
  "https://raptcards.com//c/TESTCODE",
  "https://raptcards.com/x/../c/TESTCODE",
  "https://raptcards.com/%63/TESTCODE",
  "https://raptcards.com/c",
  "https://app.raptcards.com/e/TESTCODE",
  "https://raptcards.com/help?next=https://raptcards.com/c/TESTCODE",
  "https://raptcards.com/help?next=https%3A%2F%2Fraptcards.com%2Fc%2FTESTCODE",
  "https://tracking.example.com/r?u=https%3A%2F%2Fraptcards.com%2Fe%2FTESTCODE",
  "https://tracking.example.com/r#https://raptcards.com/c/TESTCODE",
  "https://raptcards.com./c/TESTCODE",
  "https://tracking.example.com/r?u=https%253A%252F%252Fraptcards.com%252Fc%252FTESTCODE",
];
