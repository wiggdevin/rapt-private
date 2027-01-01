import type { Told } from "../db/buyer-mail.js";
import { counted } from "./facts.js";
import type { JobFacts } from "./runner.js";

const HOUR = 60 * 60_000;

/**
 * Queues mail until nothing new is due. Mail to a blocked address leaves nothing behind, so without this memory every run
 * would begin with all of those. An address can be corrected, so they are asked about again every hour.
 */
export class BuyerMail {
  private readonly blocked = new Set<string>();
  private forgetAt = performance.now() + HOUR;

  constructor(private readonly queue: (without: readonly string[]) => Promise<Told>) {}

  async tell(goOn: () => boolean): Promise<JobFacts> {
    if (performance.now() >= this.forgetAt) {
      this.blocked.clear();
      this.forgetAt = performance.now() + HOUR;
    }
    const seen = [...this.blocked];
    let told = 0;
    let notTold = 0;
    for (let found = 1; found > 0 && goOn();) {
      const batch = await this.queue(seen);
      found = batch.seen.length;
      seen.push(...batch.seen);
      for (const about of batch.blocked) this.blocked.add(about);
      told += batch.told;
      notTold += batch.notTold;
    }
    return { ...counted("told", told), ...counted("notTold", notTold) };
  }
}
