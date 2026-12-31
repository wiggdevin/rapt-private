/**
 * What has to be true at the end of a run. Each broken rule is one sentence; an
 * empty list is a pass. They read the ledgers kept by the database, the print
 * vendor, the mail provider and the webhook sender, not what the code under test
 * says about itself.
 */
import { WORK_QUEUES, type CallMeter, type MemoryDatabase, type MemoryMailer, type MemoryPrintVendor } from "./memory.js";
import type { WebhookProvider } from "./provider.js";
import type { Scenario } from "./scenario.js";
import type { ScanTally } from "./workload.js";

export interface Evidence {
  scenario: Scenario;
  database: MemoryDatabase;
  meter: CallMeter;
  provider: WebhookProvider;
  vendor: MemoryPrintVendor;
  mailer: MemoryMailer;
  scans: ScanTally;
  refundedOrders: ReadonlySet<string>;
  ordersPlaced: number;
  /** Events still on the simulated clock after the run. */
  pendingEvents: number;
}

export function findViolations(evidence: Evidence): string[] {
  return [...scanViolations(evidence), ...webhookViolations(evidence), ...queueViolations(evidence)];
}

function scanViolations({ scenario, meter, scans }: Evidence): string[] {
  const found: string[] = [];
  const must = (count: number, what: string) => {
    if (count !== 0) found.push(`${count} ${what}`);
  };
  must(meter.calls.scan, "database calls were made while serving generic scans");
  must(meter.calls.unattributed, "database calls were made by no known caller");
  must(scenario.scansPerDay - scans.served, "scans were never served");
  must(scans.liveRefused, "scans of a live edition were refused");
  must(scans.withdrawnAllowed, "scans of a withdrawn edition were allowed after the edge should have caught up");
  must(scans.unknownAllowed, "scans of an unknown edition were allowed");
  return found;
}

function webhookViolations(evidence: Evidence): string[] {
  const { database, provider, vendor, mailer, refundedOrders, ordersPlaced } = evidence;
  const found: string[] = [];
  const must = (count: number, what: string) => {
    if (count !== 0) found.push(`${count} ${what}`);
  };
  const over = (counts: Map<string, number>) => [...counts.values()].filter((n) => n > 1).length;
  const emitted = [...provider.emitted.keys()];

  must(emitted.filter((id) => !provider.acknowledged.has(id)).length, "events were never acknowledged");
  must(emitted.filter((id) => !database.applied.has(id)).length, "events were dropped: sent but never applied");
  must(over(database.applied), "events were applied more than once");
  must([...database.applied.keys()].filter((id) => !provider.emitted.has(id)).length, "events were applied that nobody sent");
  must(provider.counts.badAccepted, "forged or stale requests were accepted");
  must(over(database.jobsCreated), "follow-up jobs were created twice");

  const prints = vendor.printsPerOrder();
  const mails = mailer.mailsPerOrderAndKind();
  must(over(prints), "orders were printed twice");
  must(over(mails), "emails went out twice");

  // Every queued email and print job has to reach its provider. A refunded order is not printed.
  let unsent = 0;
  let unprinted = 0;
  for (const key of database.jobsCreated.keys()) {
    const [queue, orderId = "", kind] = key.split("/");
    if (queue === "email" && !mails.has(`${kind}/${orderId}`)) unsent += 1;
    if (queue === "print" && !prints.has(orderId) && !refundedOrders.has(orderId)) unprinted += 1;
  }
  must(unsent, "queued emails never reached the mail provider");
  must(unprinted, "queued print jobs never reached the print vendor");

  // Where each order has to end up, given what was sent about it.
  let wrong = 0;
  for (const order of database.orders.values()) {
    const sent = (kind: string) => mails.has(`${kind}/${order.orderId}`);
    if (refundedOrders.has(order.orderId)) {
      if (order.status !== "refunded" || !sent("refunded")) wrong += 1;
    } else if (order.status === "shipped") {
      if (!prints.has(order.orderId) || !sent("confirmation") || !sent("shipped")) wrong += 1;
    } else if (!(order.status === "needs_new_upload" && order.personalised)) {
      wrong += 1;
    } else if (prints.has(order.orderId) || !sent("confirmation")) {
      wrong += 1;
    }
  }
  must(wrong, "orders ended in the wrong state");
  must(ordersPlaced - database.orders.size, "orders were lost at checkout");
  return found;
}

function queueViolations({ scenario, database, pendingEvents }: Evidence): string[] {
  const found: string[] = [];
  if (pendingEvents !== 0) found.push(`${pendingEvents} events were still scheduled when the run ended`);
  for (const queue of WORK_QUEUES) {
    const left = database.backlog(queue);
    if (left !== 0) found.push(`queue ${queue} still holds ${left} items`);
    const { maxWaitMs, maxDoneMs } = database.stats[queue];
    if (maxWaitMs > scenario.drainBudgetMs) {
      found.push(`queue ${queue} kept an item waiting ${maxWaitMs} simulated ms for a worker, over the budget`);
    }
    if (maxDoneMs > scenario.doneBudgetMs) {
      found.push(`queue ${queue} took ${maxDoneMs} simulated ms to finish an item, over the budget`);
    }
  }
  return found;
}
