import { eq, isNull, sql } from "drizzle-orm";
import type { Buyer } from "../stripe/buyer.js";
import type { CheckoutAttempt, CreateCheckoutSessionParams, StripeCheckoutSession } from "../stripe/checkout.js";
import {
  disputeSupersedes, paymentConflict, refundFits, refundsExceed, refundSupersedes,
  type AccountingCommand, type MarkPaidCommand, type MarkPaymentFailedCommand, type OrderCommand,
} from "../stripe/commands.js";
import { isChargeable } from "../stripe/config.js";
import type { Money } from "../stripe/events.js";
import type { CheckoutOrder, CommandResult, OrderCommands, RejectionReason } from "../stripe/ports.js";
import { contradicts, type PaymentReference } from "../stripe/restrictions.js";
import type { PlaneCDatabase, PlaneCTransaction } from "./client.js";
import { MailInvalidError } from "../mailer/types.js";
import { safeDbError, violatesConstraint } from "./errors.js";
import { newId } from "./ids.js";
import { emailAddressHmac } from "./mail-store.js";
import { productName } from "./product-name.js";
import {
  customers, disputes, keptStripeCommands, orderCheckouts, orderFences, orderItems, orderRecipients, orders, paymentRestrictions,
  payments, refunds, refundTotals, stripeCommands,
} from "./schema.js";

type Tx = PlaneCTransaction;
type Payment = PaymentReference & { amount: Money };
type Checkout = typeof orderCheckouts.$inferSelect;

const reject = (reason: RejectionReason): CommandResult => ({ outcome: "rejected", reason });
const done = (outcome: "duplicate" | "applied", review?: RejectionReason | null): CommandResult =>
  review ? { outcome, review } : { outcome };

const ids = ({ paymentIntentId, chargeId }: PaymentReference) => ({
  stripePaymentIntentId: paymentIntentId,
  stripeChargeId: chargeId,
});
const reference = (row: ReturnType<typeof ids>): PaymentReference => ({
  paymentIntentId: row.stripePaymentIntentId,
  chargeId: row.stripeChargeId,
});
const money = (row: { amountCents: number; currency: string }): Money => ({
  amountMinor: row.amountCents,
  currency: row.currency,
});
const paidRow = (command: MarkPaidCommand) => ({
  stripePaymentIntentId: command.paymentIntentId,
  stripeChargeId: command.chargeId,
  orderId: command.orderId,
  stripeCheckoutSessionId: command.checkoutSessionId,
  amountCents: command.amount.amountMinor,
  currency: command.amount.currency,
});

/** This is samePayment in SQL. Read both columns even when the incoming command has only one. */
function namedBy(table: typeof payments | typeof keptStripeCommands | typeof refunds | typeof refundTotals, p: PaymentReference) {
  return sql`(${table.stripePaymentIntentId} = ${p.paymentIntentId} or ${table.stripeChargeId} = ${p.chargeId})`;
}

async function lockIds(tx: Tx, values: (string | null)[]) {
  await tx.execute(sql`select rapt_payments_lock(variadic ${sql.param(values)}::text[])`);
}

async function findPayment(tx: Tx, p: PaymentReference): Promise<Payment | undefined> {
  const [row] = await tx.select().from(payments).where(namedBy(payments, p)).limit(1);
  return row && { ...reference(row), amount: money(row) };
}

type Report = Exclude<AccountingCommand, { kind: "record_refund_total" }>;
const reportId = (c: Report) => c.kind === "record_refund" ? c.refundId : c.disputeId;

type Previous = PaymentReference & { status: string; occurredAt: number };
type Reports = Map<string, Previous | undefined>;
const reportKey = (c: Report) => `${c.kind}/${reportId(c)}`;

/** Lock every report first, then all payment ids in one call, including ids an update will inherit. */
async function lockBooks(tx: Tx, p: PaymentReference, commands: AccountingCommand[]): Promise<Reports> {
  const reports = commands.filter((c): c is Report => c.kind !== "record_refund_total");
  const locked: Reports = new Map(reports.map((c) => [reportKey(c), undefined]));
  const paymentIds = [p.paymentIntentId, p.chargeId];
  if (reports.length) {
    await lockIds(tx, reports.map(reportId));
    for (const kind of ["record_refund", "record_dispute"] as const) {
      const keys = reports.filter((c) => c.kind === kind).map(reportId);
      if (!keys.length) continue;
      const table = kind === "record_refund" ? refunds : disputes;
      const id = kind === "record_refund" ? refunds.stripeRefundId : disputes.stripeDisputeId;
      const rows = await tx.select({
        id, paymentIntentId: table.stripePaymentIntentId, chargeId: table.stripeChargeId,
        status: table.status, occurredAt: table.occurredAt,
      }).from(table).where(sql`${id} = any(${sql.param(keys)}::text[])`);
      for (const row of rows) {
        locked.set(`${kind}/${row.id}`, { ...row, occurredAt: row.occurredAt.getTime() / 1_000 });
        paymentIds.push(row.paymentIntentId, row.chargeId);
      }
    }
  }
  await lockIds(tx, paymentIds);
  return locked;
}

async function excess(tx: Tx, payment: Payment): Promise<RejectionReason | undefined> {
  const rows = await tx.select().from(refunds).where(namedBy(refunds, payment));
  const entries = rows.filter((row) => !contradicts(reference(row), payment)
    && row.currency === payment.amount.currency && row.amountCents <= payment.amount.amountMinor)
    .map((row) => ({ status: row.status, amount: money(row) }));
  return refundsExceed(entries, payment.amount) ? "refunds_exceed_payment" : undefined;
}

/** The triggers also preserve missing ids. On a tie only the application knows which status won. */
async function writeReport(tx: Tx, c: Report, locked: Reports): Promise<CommandResult> {
  const old = locked.get(reportKey(c));
  const wins = c.kind === "record_refund" ? refundSupersedes(c, old) : disputeSupersedes(c, old);
  const merged = {
    paymentIntentId: old?.paymentIntentId ?? c.paymentIntentId,
    chargeId: old?.chargeId ?? c.chargeId,
  };
  if (!wins && old && old.paymentIntentId === merged.paymentIntentId && old.chargeId === merged.chargeId) {
    return done("duplicate");
  }
  const details = {
    ...ids(c), status: c.status, occurredAt: new Date(c.occurredAt * 1_000),
    amountCents: c.amount.amountMinor, currency: c.amount.currency,
  };
  if (c.kind === "record_refund") {
    if (!old) await tx.insert(refunds).values({ stripeRefundId: c.refundId, ...details });
    else await tx.update(refunds).set(wins ? details : ids(c)).where(eq(refunds.stripeRefundId, c.refundId));
  } else {
    const dispute = { ...details, reason: c.reason };
    if (!old) await tx.insert(disputes).values({ stripeDisputeId: c.disputeId, ...dispute });
    else await tx.update(disputes).set(wins ? dispute : ids(c)).where(eq(disputes.stripeDisputeId, c.disputeId));
  }
  // Later entries in this same replay compare against the result of this write.
  const winner = wins ? c : old!;
  locked.set(reportKey(c), { ...merged, status: winner.status, occurredAt: winner.occurredAt });
  return done(wins ? "applied" : "duplicate");
}

async function book(tx: Tx, c: AccountingCommand, payment: Payment, locked: Reports): Promise<CommandResult> {
  const old = c.kind === "record_refund_total" ? undefined : locked.get(reportKey(c));
  if (contradicts(c, payment) || (old && contradicts(old, payment))) return reject("payment_reference_conflict");
  if (!refundFits(c, payment.amount)) return reject("refund_does_not_fit_payment");
  if (c.kind !== "record_refund_total") return writeReport(tx, c, locked);

  const totals = await tx.select().from(refundTotals).where(namedBy(refundTotals, payment));
  if (totals.some((row) => !contradicts(reference(row), payment)
    && row.chargedCents === payment.amount.amountMinor && row.currency === payment.amount.currency
    && row.refundedCents <= row.chargedCents && row.fullyRefunded === (row.refundedCents === row.chargedCents)
    && row.refundedCents >= c.refundedTotal.amountMinor)) {
    return done("duplicate");
  }
  await tx.insert(refundTotals).values({
    ...ids(c), eventId: c.eventId, chargedCents: c.charged.amountMinor, refundedCents: c.refundedTotal.amountMinor,
    fullyRefunded: c.fullyRefunded, currency: c.charged.currency,
  });
  return done("applied");
}

async function record(tx: Tx, c: AccountingCommand): Promise<CommandResult> {
  const locked = await lockBooks(tx, c, [c]);
  const old = c.kind === "record_refund_total" ? undefined : locked.get(reportKey(c));
  if (old && contradicts(old, c)) return reject("payment_reference_conflict");
  const payment = await findPayment(tx, c);
  if (!payment) {
    await tx.insert(keptStripeCommands).values({ ...ids(c), eventId: c.eventId, command: c });
    return done("applied");
  }
  const result = await book(tx, c, payment, locked);
  if (result.outcome === "applied" && c.kind === "record_refund" && c.status === "succeeded") {
    return done("applied", await excess(tx, payment));
  }
  return result;
}

async function kept(tx: Tx, payment: PaymentReference) {
  const rows = await tx.select({ command: keptStripeCommands.command }).from(keptStripeCommands)
    .where(namedBy(keptStripeCommands, payment)).orderBy(keptStripeCommands.id);
  return rows.map(({ command }) => command);
}

class ReportsChanged extends Error {}

async function replay(tx: Tx, payment: Payment, waiting: AccountingCommand[], locked: Reports): Promise<CommandResult> {
  let review: RejectionReason | undefined;
  const consumed: string[] = [];
  for (const c of waiting) {
    const result = await book(tx, c, payment, locked);
    if (result.outcome === "rejected") {
      if (result.reason === "payment_reference_conflict") {
        review = result.reason;
        continue; // The other payment must find the contradiction too.
      }
      review ??= result.reason;
    }
    consumed.push(c.eventId);
  }
  if (consumed.length) await tx.delete(keptStripeCommands).where(sql`${keptStripeCommands.eventId} = any(${sql.param(consumed)}::text[])`);
  return done("applied", review ?? await excess(tx, payment));
}

async function lockOrder(tx: Tx, orderId: string) {
  const [order] = await tx.select().from(orders).where(eq(orders.id, orderId)).for("no key update");
  if (!order) return null;
  const [fence] = await tx.select({ state: orderFences.deletionState }).from(orderFences)
    .where(eq(orderFences.orderId, orderId)).for("update");
  return { ...order, closed: order.status === "canceled" || fence?.state !== "ACTIVE" };
}

async function wrongSession(tx: Tx, saved: string | null, session: string): Promise<RejectionReason | null> {
  if (saved !== null) return saved === session ? null : "order_bound_to_another_session";
  const [other] = await tx.select({ id: orders.id }).from(orders).where(eq(orders.stripeCheckoutSessionId, session));
  return other ? "session_bound_to_another_order" : "unknown_session";
}

/** The database refused the buyer, and with them the whole transaction. The payment goes in again without them. */
class BuyerRefused extends Error {}

/** Gives a paid order its customer and its address. Returns what is missing. */
async function writeBuyer(tx: Tx, orderId: string, { email, name, shipTo }: Buyer, key: Buffer): Promise<RejectionReason | undefined> {
  if (email === null) return "buyer_email_unusable";
  // An erased address stays erased, also when the payment of an older page arrives after the erasure. This refuses it,
  // and keeps an erasure of this address out until we have committed.
  await tx.execute(sql`select rapt_crm_live(null, ${emailAddressHmac(email, key)})`);
  // A returning buyer keeps the name we have: anybody can type an address at checkout.
  await tx.insert(customers).values({ id: newId("cus"), email, name }).onConflictDoNothing({ target: customers.email });
  const [customer] = await tx.select({ id: customers.id }).from(customers).where(eq(customers.email, email))
    .for("share", { noWait: true });
  // Their address changed since the line above. The lock keeps it until we have committed. The event comes back.
  if (!customer) throw new Error("The customer changed");
  await tx.update(orders).set({ customerId: customer.id }).where(eq(orders.id, orderId));
  if (shipTo === null) return "shipping_address_unusable";
  await tx.insert(orderRecipients).values({
    orderId, recipientName: shipTo.name, addressLine1: shipTo.line1, addressLine2: shipTo.line2, city: shipTo.city,
    state: shipTo.state, postalCode: shipTo.postalCode, countryCode: shipTo.country,
  });
  return undefined;
}

async function storeBuyer(tx: Tx, orderId: string, buyer: Buyer | undefined, key: Buffer): Promise<RejectionReason | undefined> {
  if (!buyer) return "buyer_email_unusable";
  try {
    return await writeBuyer(tx, orderId, buyer, key);
  } catch (error) {
    // A value or a rule, which will be the same next time. Anything else is worth another try.
    if (error instanceof MailInvalidError || /^2[23]/.test(safeDbError(error).sqlState ?? "")) throw new BuyerRefused();
    throw error;
  }
}

async function markPaid(tx: Tx, c: MarkPaidCommand, key: Buffer, buyer?: Buyer): Promise<CommandResult> {
  const locked = await lockBooks(tx, c, await kept(tx, c));
  const waiting = await kept(tx, c);
  // A report may have committed while we waited. Never acquire its report lock after a payment lock.
  if (waiting.some((r) => r.kind !== "record_refund_total" && !locked.has(reportKey(r)))) throw new ReportsChanged();

  const payment = await findPayment(tx, c);
  const order = await lockOrder(tx, c.orderId);
  if (!order) return reject("unknown_order");
  if (order.paidAt) return reject("paid_by_another_payment");
  if (order.closed || order.status === "payment_failed") return reject("order_closed");
  const conflict = await wrongSession(tx, order.stripeCheckoutSessionId, c.checkoutSessionId);
  if (conflict) return reject(conflict);
  if (payment) return reject("payment_bound_to_another_order");
  if (c.amount.currency !== order.currency) return reject("currency_mismatch");
  if (c.amount.amountMinor !== order.totalCents) return reject("amount_mismatch");
  if (!isChargeable(c.amount)) return reject("amount_not_chargeable");

  await tx.insert(payments).values(paidRow(c));
  const missing = order.customerId === null ? await storeBuyer(tx, c.orderId, buyer, key) : undefined;
  const result = await replay(tx, c, waiting, locked);
  return result.outcome === "applied" ? done("applied", result.review ?? missing) : result;
}

async function failPayment(tx: Tx, c: MarkPaymentFailedCommand): Promise<CommandResult> {
  const order = await lockOrder(tx, c.orderId);
  if (!order) return reject("unknown_order");
  if (order.paidAt && !order.closed) return reject("already_paid");
  const conflict = await wrongSession(tx, order.stripeCheckoutSessionId, c.checkoutSessionId);
  if (order.closed && (!conflict || conflict === "unknown_session")) return done("duplicate");
  if (conflict) return reject(conflict);
  await tx.update(orders).set({ status: "payment_failed" }).where(eq(orders.id, c.orderId));
  return done("applied");
}

async function run(tx: Tx, c: OrderCommand, key: Buffer, buyer?: Buyer): Promise<CommandResult> {
  switch (c.kind) {
    case "withdraw_playback":
      await tx.insert(paymentRestrictions).values({ ...ids(c), eventId: c.eventId, hold: c.hold })
        .onConflictDoNothing({ target: paymentRestrictions.eventId });
      return done("applied");
    case "mark_paid": return markPaid(tx, c, key, buyer);
    case "mark_payment_failed": return failPayment(tx, c);
    default: return record(tx, c);
  }
}

async function applyOnce(tx: Tx, c: OrderCommand, key: Buffer, buyer?: Buyer): Promise<CommandResult> {
  const { commandId, kind, eventId } = c;
  // Two-integer keys are disjoint from payments' bigint locks. Withdrawals have their own namespace.
  await tx.execute(sql`select pg_advisory_xact_lock(${kind === "withdraw_playback" ? 1 : 2}, hashtext(${commandId}))`);
  const [before] = await tx.select().from(stripeCommands).where(eq(stripeCommands.commandId, commandId));
  if (before) {
    if (before.kind === "mark_paid" && c.kind === "mark_paid") {
      if (before.orderId !== c.orderId) return reject("payment_bound_to_another_order");
      if (before.stripePaymentIntentId !== c.paymentIntentId) return reject("paid_by_another_payment");
      const conflict = paymentConflict({
        ...c, checkoutSessionId: before.stripeCheckoutSessionId!, chargeId: before.stripeChargeId!,
        amount: { amountMinor: before.amountCents!, currency: before.currency! },
      }, c);
      if (conflict) return reject(conflict);
    }
    return done("duplicate", before.review);
  }
  const result = await run(tx, c, key, buyer);
  if (result.outcome !== "rejected") {
    await tx.insert(stripeCommands).values({
      commandId, kind, eventId, review: result.review, ...(c.kind === "mark_paid" ? paidRow(c) : {}),
    });
  }
  return result;
}

function attempt(row: Checkout | null): CheckoutAttempt | null {
  if (!row?.request) return null;
  return {
    request: row.request,
    session: row.sessionId === null ? null : {
      id: row.sessionId, url: row.sessionUrl!, expiresAt: row.expiresAt!.getTime() / 1_000,
      total: { amountMinor: row.amountCents!, currency: row.currency! }, livemode: row.livemode!,
    },
  };
}

/** The name is made from the SKU, which is catalog text. No recipient or personalization fields go to Checkout. */
function pricedLines(order: typeof orders.$inferSelect, items: (typeof orderItems.$inferSelect)[]): CheckoutOrder["lines"] {
  const { currency, discountCents, shippingCents, taxCents, totalCents } = order;
  const line = (description: string, amountMinor: number, quantity = 1) =>
    ({ description, unitAmount: { currency, amountMinor }, quantity });
  const lines = items.map((item) => line(productName(item.sku), item.unitPriceCents, item.quantity));
  if (!lines.length) return [];
  if (shippingCents) lines.push(line("Shipping", shippingCents));
  if (taxCents) lines.push(line("Tax", taxCents));
  // An order-wide discount has no per-unit allocation. Stripe accepts neither negative lines nor a 101st line.
  return discountCents || lines.length > 100 ? [line("Card order including shipping and tax", totalCents)] : lines;
}

export class PostgresOrderCommands implements OrderCommands {
  readonly #emailHmacKey: Buffer;

  /** The key of `emailAddressHmac`, to recognise a buyer whose address was erased. */
  constructor(private readonly database: PlaneCDatabase, emailHmacKey: Buffer) {
    this.#emailHmacKey = Buffer.from(emailHmacKey);
  }

  private unit<T>(work: (tx: Tx) => Promise<T>): Promise<T> {
    return this.database.withTransaction(work, { isolation: "read committed", statementTimeoutMs: 6_000 });
  }

  async apply(command: OrderCommand, buyer?: Buyer): Promise<CommandResult> {
    const copy = structuredClone(command);
    let from = structuredClone(buyer);
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.unit((tx) => applyOnce(tx, copy, this.#emailHmacKey, from));
      } catch (error) {
        if (error instanceof BuyerRefused && from) {
          from = undefined;
          continue;
        }
        if (!(error instanceof ReportsChanged) || attempt >= 4) throw error;
      }
    }
  }

  async mayPlayOrPrint(orderId: string): Promise<boolean> {
    return this.unit(async (tx) => {
      const { rows } = await tx.execute(sql`select rapt_orders_may_play_or_print(${orderId}) as allowed`);
      return rows[0]?.allowed === true;
    });
  }

  async getCheckoutOrder(orderId: string): Promise<CheckoutOrder | null> {
    return this.unit(async (tx) => {
      const rows = await tx.select({ order: orders, state: orderFences.deletionState, item: orderItems, checkout: orderCheckouts })
        .from(orders).innerJoin(orderFences, eq(orders.id, orderFences.orderId))
        .leftJoin(orderCheckouts, eq(orders.id, orderCheckouts.orderId))
        .leftJoin(orderItems, eq(orders.id, orderItems.orderId))
        .where(eq(orders.id, orderId)).orderBy(orderItems.lineNumber);
      if (!rows[0]) return null;
      const { order, state, checkout } = rows[0];
      return {
        orderId, createdAt: order.createdAt, payable: state === "ACTIVE" && order.status === "pending_payment",
        total: { amountMinor: order.totalCents, currency: order.currency },
        lines: pricedLines(order, rows.flatMap(({ item }) => item ? [item] : [])),
        checkout: attempt(checkout),
      };
    });
  }

  async saveCheckoutRequest(input: CreateCheckoutSessionParams): Promise<CheckoutAttempt> {
    const request = structuredClone(input);
    const { orderId } = request;
    return this.unit(async (tx) => {
      await tx.insert(orderCheckouts).values({ orderId, request }).onConflictDoUpdate({
        target: orderCheckouts.orderId, set: { request }, setWhere: isNull(orderCheckouts.request),
      });
      const [row] = await tx.select().from(orderCheckouts).where(eq(orderCheckouts.orderId, orderId));
      return attempt(row!)!;
    });
  }

  async saveCheckoutSession(orderId: string, input: StripeCheckoutSession): Promise<boolean> {
    const session = structuredClone(input);
    try {
      return await this.unit(async (tx) => {
        const order = await lockOrder(tx, orderId);
        if (!order) return false;
        if (order.stripeCheckoutSessionId === null) {
          if (order.closed || order.status !== "pending_payment") return false;
          if (order.totalCents !== session.total.amountMinor || order.currency !== session.total.currency) return false;
          // The unique index arbitrates a race with another order. A conflict rolls back both writes.
          await tx.update(orders).set({ stripeCheckoutSessionId: session.id }).where(eq(orders.id, orderId));
        } else if (order.stripeCheckoutSessionId !== session.id) return false;
        const fields = {
          sessionId: session.id, sessionUrl: session.url, expiresAt: new Date(session.expiresAt * 1_000),
          livemode: session.livemode, amountCents: session.total.amountMinor, currency: session.total.currency,
        };
        await tx.insert(orderCheckouts).values({ orderId, ...fields }).onConflictDoUpdate({
          target: orderCheckouts.orderId, set: fields, setWhere: isNull(orderCheckouts.sessionId),
        });
        return true;
      });
    } catch (error) {
      if (violatesConstraint(error, "orders_stripe_session_idx")) return false;
      throw error;
    }
  }
}
