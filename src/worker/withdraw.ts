import type { AppendWithdrawCopy } from "../cards/ledger.js";
import type { PostgresCardWithdrawals } from "../db/withdrawal-store.js";
import { callPort } from "../stripe/failures.js";
import { JobFailure, type JobFacts } from "./runner.js";

/** Of one order in one run, so that a large order does not hold up the others. */
const CARDS_AT_ONCE = 50;

/** Tells the ledger of the cards that are off. A card that it refuses does not hold up the others of its order. */
export class CardWithdrawing {
  /** The cards of each order that failed, the last one at the end. In memory: after a restart all are new. */
  private readonly failed = new Map<string, Set<string>>();

  constructor(
    readonly store: PostgresCardWithdrawals, private readonly append: AppendWithdrawCopy,
    private readonly callTimeoutMs: number, private readonly describe: (error: unknown) => JobFacts,
  ) {}

  /** How many cards it recorded. Throws at the end if one failed. */
  async record(orderId: string, goOn: () => boolean): Promise<number> {
    const before = this.failed.get(orderId) ?? new Set<string>();
    let recorded = 0;
    const errors: { copyId: string; error: unknown }[] = [];
    for (const card of await this.store.cards(orderId, CARDS_AT_ONCE, [...before])) {
      if (!goOn()) break;
      const { copyId, round } = card;
      before.delete(copyId);
      try {
        // The calls before this one take time. An owner can have brought the card back meanwhile.
        if (!await this.store.isDue(orderId, card)) continue;
        if (!goOn()) break;
        await this.store.keep(card, await callPort(() => this.append(copyId, round), this.callTimeoutMs));
        recorded++;
      } catch (error) {
        errors.push({ copyId, error });
        before.add(copyId);
      }
    }
    if (before.size > 0) this.failed.set(orderId, before);
    else this.failed.delete(orderId);
    if (errors.length > 0) {
      throw new JobFailure({ ...this.describe(errors[0]!.error), recorded, failedCards: errors.map(({ copyId }) => copyId) });
    }
    return recorded;
  }
}
