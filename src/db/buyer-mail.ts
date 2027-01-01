import { MailInvalidError } from "../mailer/types.js";
import { safeDbError } from "./errors.js";
import { newId } from "./ids.js";
import type { MailEnqueue, PostgresMailOutbox } from "./mail-store.js";

/** The order went on since the mail was found to be due, so there is something else to tell now, or nothing. */
const movedOn = new Set(["order_not_active", "email_outbox_generation_check", "email_outbox_request", "email_outbox_receipt_check"]);

export interface DueMail {
  /** What the mail is about, as the store names it in `without`. */
  about: string;
  mail: Omit<MailEnqueue, "id">;
}

export interface Told {
  told: number;
  /** Everything that was looked at. */
  seen: string[];
  /** Those of a blocked address or an erased buyer, which will not change. */
  blocked: string[];
  /** How many mails were refused. */
  notTold: number;
}

/** Queues each of them in a transaction of its own. One that is refused does not stop the others. */
export async function queueBuyerMail(outbox: PostgresMailOutbox, due: readonly DueMail[]): Promise<Told> {
  const result: Told = { told: 0, seen: due.map(({ about }) => about), blocked: [], notTold: 0 };
  for (const { about, mail } of due) {
    try {
      const answer = await outbox.enqueue({ ...mail, id: newId("mail") });
      if (answer === "created") result.told++;
      if (answer === "suppressed" || answer === "erased") result.blocked.push(about);
    } catch (error) {
      const { sqlState, constraint } = safeDbError(error);
      if (movedOn.has(constraint ?? "")) continue;
      // Only what this row itself is refused for. An outage is no reason to go through the others.
      if (!(error instanceof MailInvalidError) && !sqlState?.startsWith("23")) throw error;
      result.notTold++;
    }
  }
  return result;
}
