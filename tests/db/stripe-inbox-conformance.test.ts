import { expect, it } from "vitest";
import { STRIPE_PORT_CONFORMANCE } from "../stripe/conformance-kit.js";
import { noCommands, openInboxStore, standInCommands } from "./stripe-store.js";
import { describeWithDatabase } from "./support.js";

/** These need no order command. */
const THE_INBOX_ALONE = [
  "an event delivered many times at once is stored once",
  "an event of a type we do not act on is remembered and never handed out",
  "two deliveries with one id and different payments, at the same moment: the stored one counts",
  "a repeat that arrives while the first delivery is being stored waits for how that ends",
  "the event that was due first goes first, then the one stored first",
  "a claim takes no more than its limit",
  "a claimed event comes back when its lease runs out, and not before",
  "an event whose worker dies during the claim is handed out again",
];

/**
 * These are about the inbox, but first need a paid order or a permanent restriction, or ask whether the card may play.
 * Those come from a stand-in for the order commands, so the cases say nothing about `OrderCommands`.
 */
const WITH_A_STAND_IN = [
  "a repeated delivery changes nothing, whatever state the event is in",
  "a repeated delivery does not move the time when an event is due",
  "every field of an event comes back unchanged",
  "nobody ever sees an event without its restriction, or a restriction without its event",
  "a worker that dies while it stores leaves both the event and its restriction, or neither",
  "a delivery that fails at any one statement is made good by the next one",
  "a restriction that was lost comes back with the next delivery",
  "the event as stored says which card is off, whatever a repeat with its id says",
  "an event stored without a payment holds the one that a later delivery names, for good",
  "the restriction of an event that is not stored cannot be repaired",
  "a repair that fails at any one statement is made good by the next delivery",
  "an event waits in one lane at a time, and every claim counts",
  "an event that moves on goes behind the ones that wait there already",
  "workers that claim at the same moment never get the same event",
  "a worker that lost its lease changes nothing",
  "an event that failed waits out its delay in the same lane, and its card stays off",
  "an event is never given up, however often or long it fails, and its card stays off",
  "a finished event is never handed out again, and a review keeps its reason",
  "a worker that dies while it finishes or puts back an event does it whole or not at all",
  "a refund, an inquiry and a dispute each hold a paid card, named by payment, by charge or by both",
  "a restriction leaves other payments alone, even if it names only one id",
  "a refund or dispute that names two payments holds the cards of both",
  "two events for one payment hold it separately",
  "a worker that dies anywhere in the handover leaves the card off, and the next one finishes it",
  "a handover that fails at any one statement leaves the card off, and the next one finishes it",
  "an event does not move on without a permanent restriction of its own",
  "an event does not move on if its permanent restriction is for another payment",
  "a repeat in the middle of the handover leaves no restriction behind",
  "a handover in the middle of a repeat leaves no restriction behind",
  "a handover in the middle of a repair leaves no restriction behind",
  "the card is off at every moment of the handover",
  "a handover that happens in the middle of a may-play read does not slip through it",
];

/** These test `OrderCommands`, or the inbox and the commands together. They are open until that adapter is there. */
const OPEN = [
  "a withdrawal is never turned away, and applying it again changes nothing",
  "a withdrawal that failed says so, and one that says it is done is in place",
  "a dispute that was won and a refund that failed do not bring the card back",
  "a withdrawal does not take the place of an earlier one of the same event",
  "a may-play read that fails is never a yes",
  "may-play is asked afresh every time",
  "a card refunded before it was paid never plays",
  "every order of delivery ends the same, and never plays once a refund or dispute is stored",
  "a withdrawal does not wait for a payment that is held up, and wins",
  "a payment that gets through while the withdrawal is held up does not win",
  "a session that was never saved cannot pay or fail its order",
  "a session cannot pay or fail an order that another one was saved for",
  "an order takes its own price and nothing else",
  "a failed payment pays nothing, and does not undo one that was made",
  "a payment that comes back with other facts is not a repeat",
  "two orders with one payment intent, at the same moment: one of them counts",
  "two orders with one charge, at the same moment: one of them counts",
  "two payments for one order, at the same moment: one of them counts",
  "one payment with two charges, at the same moment: one of them counts",
  "one session for two orders, at the same moment: one of them is saved",
  "two sessions for one order, at the same moment: one of them is saved",
  "two checkouts of one order at the same moment send the same request",
  "an order that was canceled or is being deleted is never paid and never plays",
  "a failure in the middle of a payment: a payment that was taken counts",
  "a payment in the middle of a failure: a payment that was taken counts",
  "an order that goes to canceled in the middle of a failed payment stays closed",
  "an order that goes to canceled in the middle of its payment does not play",
  "an order that goes to deleting in the middle of a failed payment stays closed",
  "an order that goes to deleting in the middle of its payment does not play",
  "a refund that cannot belong to its payment is left out, whichever came first",
  "a refund counts once, only when it succeeded, and no more once it failed",
  "refunds that came before their payment are added up when it arrives",
  "the latest status of a refund counts, whichever report came first",
  "the total of a charge does not count on top of its refunds",
  "the books of two payments leave out a refund or dispute that names both",
  "a refund by its payment intent alone, in the middle of its payment, is not left aside",
  "a payment in the middle of a refund by its payment intent alone takes the refund along",
  "a refund by its charge alone, in the middle of its payment, is not left aside",
  "a payment in the middle of a refund by its charge alone takes the refund along",
  "a later report in the middle of an older one: the later status of the refund counts",
  "an older report in the middle of a later one: the later status of the refund counts",
  "two refunds at the same moment are added up",
  "nothing is lost and nothing happens twice, wherever the process dies",
  "nothing is lost and nothing happens twice, whichever single statement fails",
];

describeWithDatabase("the inbox on Postgres", (t) => {
  it("runs every case of the kit, or names it as open", () => {
    const listed = [...THE_INBOX_ALONE, ...WITH_A_STAND_IN, ...OPEN];
    expect(listed.sort()).toEqual(STRIPE_PORT_CONFORMANCE.map(({ name }) => name).sort());
  });

  for (const { name, run } of STRIPE_PORT_CONFORMANCE) {
    if (THE_INBOX_ALONE.includes(name)) it(name, () => run(() => openInboxStore(t, noCommands)), 60_000);
    else if (WITH_A_STAND_IN.includes(name)) it(`${name} [stand-in]`, () => run(() => openInboxStore(t, standInCommands)), 60_000);
  }
});
