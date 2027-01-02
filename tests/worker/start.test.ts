import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { PlaneCDatabase } from "../../src/db/client.js";
import type { PrintVendorPort } from "../../src/print/vendor.js";
import {
  assertFulfillmentReady,
  cardWorkOf,
  createHealthServer,
  deletionWorkOf,
  PrintRejectedError,
  printWorkOf,
  runWorker,
} from "../../src/worker/index.js";
import { createWorkerJobs } from "../../src/worker/jobs.js";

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

it("wires printing and vendor fail-closed and exports PrintRejectedError", () => {
  expect(new PrintRejectedError()).toBeInstanceOf(Error);
  const media = { accountId: "local", bucket: "test-media", credentials: { accessKeyId: "a", secretAccessKey: "b" } };
  const printAssetAllowedHosts = ["local.r2.cloudflarestorage.com/test-media/orders/"];
  const deletions = deletionWorkOf({ media }, { deletions: async () => ({ ledgerSeq: 1, headHash: "a".repeat(64) }) });
  const artwork = { version: "test-1", front: async () => { throw new Error("unused"); } };
  const printer: PrintVendorPort = {
    version: "prodigi-test",
    submit: async () => ({ vendorOrderId: "ord_1", canceled: false }),
    lookup: async () => null,
    cancel: async () => "cancelled",
    follow: async () => ({ stage: "accepted", attention: null, parcels: [] }),
  };
  const db = {} as PlaneCDatabase;

  expect(printWorkOf({ cardMasterKey, linkBase: null, artworkDir: null, media, printAssetAllowedHosts: null }, { ledger, withdrawals }, db, deletions)).toBeUndefined();
  expect(() => printWorkOf({ cardMasterKey, linkBase: null, artworkDir: null, media, printAssetAllowedHosts }, { ledger, withdrawals, printer }, db, deletions)).toThrow("CARD_LINK_BASE");
  expect(() => printWorkOf({ cardMasterKey, linkBase: "https://raptcards.com/c", artworkDir: null, media, printAssetAllowedHosts }, { ledger, withdrawals }, db, deletions)).toThrow("CARD_ARTWORK_DIR");
  expect(() => printWorkOf({ cardMasterKey, linkBase: "https://raptcards.com/c", artworkDir: null, media, printAssetAllowedHosts }, { ledger, withdrawals, artwork }, db, undefined)).toThrow("deletions");
  expect(() => printWorkOf({ cardMasterKey, linkBase: "https://raptcards.com/c", artworkDir: null, media, printAssetAllowedHosts: null }, { ledger, withdrawals, artwork, printer }, db, deletions)).toThrow("PRINT_ASSET_ALLOWED_HOSTS");

  const wired = printWorkOf(
    { cardMasterKey, linkBase: "https://raptcards.com/c", artworkDir: null, media, printAssetAllowedHosts },
    { ledger, withdrawals, artwork, printer },
    db,
    deletions,
  );
  expect(wired).toMatchObject({
    artwork,
    linkBase: "https://raptcards.com/c",
    printer: { vendor: printer, links: expect.anything() },
  });
});

it("enforces WORKER_REQUIRE_FULFILLMENT against real createWorkerJobs output and reports fulfillment flags on /health", async () => {
  const db = {} as PlaneCDatabase;
  const restricting = {} as PlaneCDatabase;
  const media = { accountId: "local", bucket: "test-media", credentials: { accessKeyId: "a", secretAccessKey: "b" } };
  const printAssetAllowedHosts = ["local.r2.cloudflarestorage.com/test-media/orders/"];
  const deletions = deletionWorkOf({ media }, { deletions: async () => ({ ledgerSeq: 1, headHash: "a".repeat(64) }) })!;
  const artwork = { version: "test-1", front: async () => { throw new Error("unused"); } };
  const printer: PrintVendorPort = {
    version: "prodigi-test",
    submit: async () => ({ vendorOrderId: "ord_1", canceled: false }),
    lookup: async () => null,
    cancel: async () => "cancelled",
    follow: async () => ({ stage: "accepted", attention: null, parcels: [] }),
  };
  const shared = {
    database: db,
    restricting,
    stripe: { getChargeId: async () => "ch_test_1", getBuyer: async () => ({ email: "a@b.test", name: "Test", shipTo: null }) },
    events: { listEvents: async () => ({ events: [], hasMore: false }) },
    config: { callTimeoutMs: 5_000, emailHmacKey: Buffer.alloc(32, 1), livemode: false, sessionIdleMinutes: 30 },
  };

  // Unwired jobs fail WORKER_REQUIRE_FULFILLMENT=true
  const unwired = createWorkerJobs(shared);
  expect(() => assertFulfillmentReady(unwired, false)).not.toThrow();
  expect(() => assertFulfillmentReady(unwired, true)).toThrow(/missing jobs:.*cards-make.*cards-switch-on.*cards-withdraw.*cards-print.*print-submit.*order-deletions/);

  // Fully wired jobs via cardWorkOf + printWorkOf + deletionWorkOf pass WORKER_REQUIRE_FULFILLMENT=true
  const baseCards = cardWorkOf({ cardMasterKey }, { ledger, withdrawals })!;
  const print = printWorkOf(
    { cardMasterKey, linkBase: "https://raptcards.com/c", artworkDir: null, media, printAssetAllowedHosts },
    { ledger, withdrawals, artwork, printer },
    db,
    deletions,
  )!;
  const fullJobs = createWorkerJobs({ ...shared, cards: { ...baseCards, print }, deletions });
  expect(() => assertFulfillmentReady(fullJobs, true)).not.toThrow();

  // Health endpoint includes fulfillment booleans without breaking ok/jobs shape
  const server = createHealthServer(
    { health: () => ({ ok: true, jobs: {} }) },
    { ledger: true, cards: true, print: true, printer: true, deletions: true, mail: false },
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const { port } = server.address() as AddressInfo;
    const res = await fetch(`http://127.0.0.1:${port}/health`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      jobs: {},
      fulfillment: { ledger: true, cards: true, print: true, printer: true, deletions: true, mail: false },
    });
  } finally {
    server.close();
  }
});
