/**
 * The payment provider and the print vendor as senders of webhooks: at least
 * once, sometimes twice at the same instant, sometimes late, sometimes with the
 * acknowledgement lost, plus forged and stale requests that must be refused.
 */
import { createHmac } from "node:crypto";
import type { SimulatedClock } from "./clock.js";
import type { WebhookEndpoint, WebhookSource, WebhookType } from "./ports.js";
import type { Random } from "./random.js";
import type { Secrets } from "./system.js";

export interface DeliveryFaults {
  duplicate: number;
  lateReplay: number;
  lostAck: number;
  forged: number;
  stale: number;
}

const MAX_ATTEMPTS = 12;

export class WebhookProvider {
  /** Every event id that was sent for real. */
  readonly emitted = new Map<string, { type: WebhookType; orderId: string }>();
  readonly acknowledged = new Set<string>();
  readonly counts = {
    deliveries: 0,
    duplicates: 0,
    concurrentDuplicates: 0,
    lateReplays: 0,
    lostAcks: 0,
    retries: 0,
    badRefused: 0,
    badAccepted: 0,
  };
  private nextId = 0;

  constructor(
    private readonly clock: SimulatedClock,
    private readonly random: Random,
    private readonly endpoint: WebhookEndpoint,
    private readonly secrets: Secrets,
    private readonly faults: DeliveryFaults,
  ) {}

  emit(source: WebhookSource, type: WebhookType, orderId: string, paid: boolean, delayMs: number): void {
    const eventId = `evt_sim_${++this.nextId}`;
    this.emitted.set(eventId, { type, orderId });
    const body = this.body(eventId, type, orderId, paid);
    const at = this.clock.now() + delayMs;
    const send = () => this.send(source, eventId, body, 1);
    this.clock.at(at, send);

    if (this.random.chance(this.faults.duplicate)) {
      this.counts.duplicates += 1;
      const together = this.random.chance(0.5);
      if (together) this.counts.concurrentDuplicates += 1;
      this.clock.at(together ? at : at + this.random.int(1, 5_000), send);
    }
    if (this.random.chance(this.faults.lateReplay)) {
      this.counts.lateReplays += 1;
      // Hours later too: a dedup record that expires would let this one through.
      this.clock.at(at + this.random.int(60_000, 8 * 3_600_000), send);
    }
    if (this.random.chance(this.faults.forged)) {
      const forged = this.body(`evt_forged_${this.nextId}`, type, orderId, paid);
      this.clock.at(at, () => this.sendBad(source, forged, "not-the-signing-secret", 0));
    }
    if (this.random.chance(this.faults.stale)) {
      this.clock.at(at, () => this.sendBad(source, body, this.secrets[source], 600));
    }
  }

  private body(id: string, type: WebhookType, orderId: string, paid: boolean): string {
    const object = { order_id: orderId, payment_status: paid ? "paid" : "unpaid" };
    return JSON.stringify({ id, type, data: { object } });
  }

  private sign(body: string, secret: string, ageSeconds: number): string {
    const t = Math.floor(this.clock.now() / 1000) - ageSeconds;
    return `t=${t},v1=${createHmac("sha256", secret).update(`${t}.${body}`).digest("hex")}`;
  }

  private async attempt(source: WebhookSource, body: string, header: string): Promise<boolean> {
    this.counts.deliveries += 1;
    try {
      const { status } = await this.endpoint.deliver(source, body, header);
      return status >= 200 && status < 300;
    } catch {
      return false;
    }
  }

  private async send(source: WebhookSource, eventId: string, body: string, attempt: number): Promise<void> {
    let ok = await this.attempt(source, body, this.sign(body, this.secrets[source], 0));
    if (ok && this.random.chance(this.faults.lostAck)) {
      this.counts.lostAcks += 1;
      ok = false;
    }
    if (ok) {
      this.acknowledged.add(eventId);
    } else if (attempt < MAX_ATTEMPTS) {
      this.counts.retries += 1;
      const backoff = Math.min(30_000 * 2 ** (attempt - 1), 3_600_000);
      this.clock.after(backoff, () => this.send(source, eventId, body, attempt + 1));
    }
  }

  private async sendBad(source: WebhookSource, body: string, secret: string, ageSeconds: number): Promise<void> {
    const accepted = await this.attempt(source, body, this.sign(body, secret, ageSeconds));
    if (accepted) this.counts.badAccepted += 1;
    else this.counts.badRefused += 1;
  }
}
