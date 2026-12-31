import { expect, it } from "vitest";
import { STRIPE_PORT_CONFORMANCE } from "../stripe/conformance-kit.js";
import { openInboxStore } from "./stripe-store.js";
import { describeWithDatabase } from "./support.js";

const OPEN: string[] = [];

describeWithDatabase("the Stripe ports on Postgres", (t) => {
  it("runs the whole kit", () => {
    expect(OPEN).toEqual([]);
    expect(STRIPE_PORT_CONFORMANCE.length).toBeGreaterThanOrEqual(84);
  });

  for (const { name, run } of STRIPE_PORT_CONFORMANCE) {
    it(name, () => run(() => openInboxStore(t)), 60_000);
  }
});
