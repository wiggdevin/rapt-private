import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cardWorkOf, deletionWorkOf, runWorker } from "../../src/worker/index.js";

const ledger = { record: async () => {} };
const withdrawals = async () => ({ ledgerSeq: 1, headHash: "a".repeat(64) });
const cardMasterKey = Buffer.alloc(32, 2);
let printed: unknown[][];

beforeEach(() => {
  printed = [];
  vi.spyOn(console, "error").mockImplementation((...line) => void printed.push(line));
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  process.exitCode = undefined;
});

it("makes cards with a key, and switches them on only with the ledger", () => {
  expect(cardWorkOf({ cardMasterKey: null }, {})).toBeUndefined();
  expect(cardWorkOf({ cardMasterKey }, {})).toMatchObject({ keys: {}, ledger: undefined });
  expect(cardWorkOf({ cardMasterKey }, { ledger, withdrawals })).toMatchObject({ ledger, withdrawals });
  // Otherwise a refunded card would come back with a database rebuilt from the ledger.
  for (const half of [{ ledger }, { withdrawals }]) expect(() => cardWorkOf({ cardMasterKey }, half)).toThrow("come together");
  // Orders would wait for cards that nobody makes.
  expect(() => cardWorkOf({ cardMasterKey: null }, { ledger, withdrawals })).toThrow("CARD_MASTER_KEY");
});

it("says by name what is missing, and never a value", async () => {
  vi.stubEnv("STRIPE_LIVEMODE", "secret-value");
  await expect(runWorker({ ledger, withdrawals })).resolves.toBeUndefined();
  expect(process.exitCode).toBe(1);
  expect(printed).toHaveLength(1);
  expect(String(printed[0])).toMatch(/^The worker could not start: ServerConfigError: .*STRIPE_LIVEMODE/);
  expect(String(printed[0])).not.toContain("secret-value");
});

it("deletes media only with both the bucket and the ledger", () => {
  const media = { accountId: "local", bucket: "test-media", credentials: { accessKeyId: "a", secretAccessKey: "b" } };
  const deletions = async () => ({ ledgerSeq: 1, headHash: "a".repeat(64) });
  expect(deletionWorkOf({ media: null }, {})).toBeUndefined();
  expect(deletionWorkOf({ media }, {})).toBeUndefined();
  expect(deletionWorkOf({ media: null }, { deletions })).toBeUndefined();
  expect(deletionWorkOf({ media }, { deletions })).toMatchObject({ append: deletions, bucket: { media: expect.anything(), sha256: expect.stringMatching(/^[0-9a-f]{64}$/) } });
});
