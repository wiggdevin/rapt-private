import { createHash, generateKeyPairSync } from "node:crypto";
import type { LedgerSnapshot } from "../../src/edge/content.js";
import { createEdgeRefDeriver } from "../../src/edge/refs.js";
import { createEdgeSigner } from "../../src/edge/signer.js";

/** Ledger rows as the publisher will read them, with the real references and signer. The publisher comes later. */

export const T0 = Date.UTC(2027, 0, 10, 12, 0, 0);

const sha = (data: string) => createHash("sha256").update(data).digest("hex");

export function newSigner(kid = "edge-test-1") {
  return createEdgeSigner({ privateKey: generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey, kid });
}

export const refs = createEdgeRefDeriver("t".repeat(32));

export function edition(editionId: string, over: Record<string, unknown> = {}) {
  const hash = sha(editionId);
  return {
    editionId,
    designId: `design-${editionId}`,
    bundleSha256: hash,
    bundleUrl: `https://cdn.example.com/r/${hash}/`,
    minShellVersion: "1.0.0",
    genericPublic: true,
    publicationRev: 1,
    releaseEpoch: 1,
    ...over,
  };
}

export type TestSnapshot = Omit<LedgerSnapshot, "readAtMs"> & { readAtMs?: number };

export function snapshot(over: Partial<LedgerSnapshot> = {}): TestSnapshot {
  return {
    epoch: 1,
    seq: 10,
    activeEditions: [edition("alpha"), edition("beta"), edition("gift", { genericPublic: false })],
    withdrawnEditionIds: [],
    withdrawnCopies: [],
    deletedOrders: [],
    primary: true,
    reinstatements: [],
    ...over,
  };
}
