import { and, eq } from "drizzle-orm";
import type { CardShippedInput, OrderConfirmationInput } from "../emails/index.js";
import type { PlaneCDatabase } from "./client.js";
import { customers, orderItems, orderRecipients, orders, printParcels } from "./schema.js";

/** `snow-globe` becomes `Snow Globe`. The catalog has no names yet, and the shop's product ids are made of them. */
const productName = (sku: string): string =>
  sku.split(/[-_]+/).filter(Boolean).map((word) => word.charAt(0).toUpperCase() + word.slice(1)).join(" ") || sku;

function nameAndAddress(customerName: string | null | undefined, to: typeof orderRecipients.$inferSelect | null) {
  const name = customerName?.trim();
  const shipTo = to && [
    to.recipientName, to.addressLine1, to.addressLine2, [to.city, to.state, to.postalCode].filter(Boolean).join(" "), to.countryCode,
  ].filter((line): line is string => Boolean(line?.trim()));
  return { ...(name && { customerName: name }), ...(shipTo?.length && { shipTo }) };
}

/** What the confirmation of a paid order says, read when it is sent. Null if there is no such order, or it is not paid. */
export async function orderConfirmationOf(database: PlaneCDatabase, orderId: string): Promise<OrderConfirmationInput | null> {
  const [order] = await database.db.select().from(orders)
    .leftJoin(customers, eq(customers.id, orders.customerId))
    .leftJoin(orderRecipients, eq(orderRecipients.orderId, orders.id))
    .where(eq(orders.id, orderId));
  if (!order?.orders.paidAt) return null;
  const { paidAt, currency, totalCents, shippingCents, taxCents, discountCents } = order.orders;
  const items = await database.db
    .select({ sku: orderItems.sku, quantity: orderItems.quantity, unitAmountCents: orderItems.unitPriceCents })
    .from(orderItems).where(eq(orderItems.orderId, orderId)).orderBy(orderItems.lineNumber);
  return {
    orderId, placedAt: paidAt.toISOString(), currency, totalCents,
    items: items.map(({ sku, ...item }) => ({ description: productName(sku), ...item })),
    ...(shippingCents && { shippingCents }), ...(taxCents && { taxCents }), ...(discountCents && { discountCents }),
    ...nameAndAddress(order.customers?.name, order.order_recipients),
  };
}

/** What the mail about a parcel says, read when it is sent. Null if that order has no such parcel, or none any more. */
export async function cardShippedOf(database: PlaneCDatabase, orderId: string, parcelId: string): Promise<CardShippedInput | null> {
  const [row] = await database.db.select().from(printParcels)
    .innerJoin(orders, eq(orders.id, printParcels.orderId))
    .innerJoin(orderRecipients, eq(orderRecipients.orderId, orders.id))
    .leftJoin(customers, eq(customers.id, orders.customerId))
    .where(and(eq(printParcels.id, parcelId), eq(printParcels.orderId, orderId)));
  if (!row) return null;
  const { createdAt, carrier, trackingNumber, trackingUrl } = row.print_parcels;
  return {
    orderId, parcelId, shippedAt: createdAt.toISOString(),
    ...(carrier && { carrier }), ...(trackingNumber && { trackingNumber }), ...(trackingUrl && { trackingUrl }),
    ...nameAndAddress(row.customers?.name, row.order_recipients),
  };
}
