import { createHash, generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import {
  EDGE_HEAD_TYP,
  type EdgeEntitlement,
  type EdgeIdentity,
  type EdgePinnedKeys,
} from "../../src/edge/verifier.js";

/**
 * A ledger, a publisher and a bucket, as small as the verifier's own tests need. The real publisher is not in here: it
 * comes in a later change, together with tests that run the verifier against what it writes.
 */

export const T0 = Date.UTC(2027, 0, 10, 12, 0, 0);
export const HEAD_PATH = "/edge-test/v2/head.json";
const REF_KEY_ID = "0a1b2c3d";

const sha = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");
const base64url = (data: string | Uint8Array) => Buffer.from(data).toString("base64url");

export interface TestSigner {
  kid: string;
  privateKey: KeyObject;
  publicKey: { x: string; y: string };
}

export function newSigner(kid = "edge-test-1"): TestSigner {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const { x, y } = publicKey.export({ format: "jwk" }) as { x: string; y: string };
  return { kid, privateKey, publicKey: { x, y } };
}

/** What a player build pins for these signers. */
export const pin = (...signers: TestSigner[]): EdgePinnedKeys =>
  Object.fromEntries(signers.map(({ kid, publicKey }) => [kid, publicKey]));

export function signHead(signer: TestSigner, payload: object): Buffer {
  const header = base64url(JSON.stringify({ alg: "ES256", kid: signer.kid, typ: EDGE_HEAD_TYP }));
  const body = base64url(JSON.stringify(payload));
  const signature = sign("sha256", Buffer.from(`${header}.${body}`), {
    key: signer.privateKey,
    dsaEncoding: "ieee-p1363",
  });
  return Buffer.from(JSON.stringify({ protected: header, payload: body, signature: base64url(signature) }));
}

const refHash = (id: string) => createHash("sha256").update(id).digest("base64url").slice(0, 16);
export const refs = {
  copyRef: (id: string) => `${REF_KEY_ID}.${refHash(`copy ${id}`)}`,
  orderRef: (id: string) => `${REF_KEY_ID}.${refHash(`order ${id}`)}`,
};

export interface TestSnapshot {
  seq: number;
  withdrawnEditionIds: string[];
  withdrawnCopies: Array<{ copyId: string; editionId: string }>;
  deletedOrders: Array<{ orderId: string; editionId: string; copyIds: string[] }>;
}

export const snapshot = (over: Partial<TestSnapshot> = {}): TestSnapshot => ({
  seq: 10,
  withdrawnEditionIds: [],
  withdrawnCopies: [],
  deletedOrders: [],
  ...over,
});

const edition = (id: string, generic: boolean) => ({
  design_id: `design-${id}`,
  bundle_sha256: sha(id),
  bundle_url: `https://cdn.example.com/r/${sha(id)}/`,
  min_shell_version: "1.0.0",
  generic_public: generic,
  publication_rev: 1,
  release_epoch: 1,
});

/** One shard with everything: `alpha` and `beta` are generic, `gift` is personalised. */
function shardOf(ledger: TestSnapshot): Buffer {
  const withdrawn: Record<string, string[]> = {};
  const add = (editionId: string, ref: string) => (withdrawn[editionId] ??= []).push(ref.split(".")[1]!);
  for (const { copyId, editionId } of ledger.withdrawnCopies) add(editionId, refs.copyRef(copyId));
  for (const { orderId, editionId, copyIds } of ledger.deletedOrders) {
    add(editionId, refs.orderRef(orderId));
    for (const copyId of copyIds) add(editionId, refs.copyRef(copyId));
  }
  return Buffer.from(
    JSON.stringify({
      v: 2,
      editions: { alpha: edition("alpha", true), beta: edition("beta", true), gift: edition("gift", false) },
      withdrawn_editions: ledger.withdrawnEditionIds,
      unavailable_editions: [],
      withdrawn_refs: { [REF_KEY_ID]: withdrawn },
    }),
  );
}

export function setup() {
  const clock = { ms: T0, now: () => clock.ms };
  const signer = newSigner();
  const ledger = { current: snapshot() };
  const objects = new Map<string, { body: Uint8Array }>();
  let generation = 0;
  /** Writes the shard and a head with the next generation. */
  const publisher = ({ signer: by = signer }: { signer?: TestSigner } = {}) => {
    const publish = async () => {
      const shard = shardOf(ledger.current);
      objects.set(`/edge-test/v2/shards/${sha(shard)}.json`, { body: shard });
      const head = {
        v: 2,
        generation: ++generation,
        ledger_epoch: 1,
        ledger_seq: ledger.current.seq,
        issued_at: new Date(clock.ms).toISOString(),
        expires_at: new Date(clock.ms + 600_000).toISOString(),
        max_stale_s: 60,
        shard_bits: 0,
        shards: [sha(shard)],
      };
      objects.set(HEAD_PATH, { body: signHead(by, head) });
    };
    const bootstrap = async (first: { generation: number }) => {
      generation = first.generation - 1;
      await publish();
    };
    return { publish, bootstrap };
  };
  /** The bucket behind a CDN hostname, without a cache. */
  const cdn = (async (input: unknown) => {
    const object = objects.get(`/edge-test${new URL(String(input)).pathname}`);
    return object ? new Response(object.body as Uint8Array<ArrayBuffer>) : new Response("", { status: 404 });
  }) as typeof fetch;
  return { clock, r2: { objects }, signer, keys: pin(signer), ledger, publisher, cdn };
}

export const shardPaths = (w: Pick<ReturnType<typeof setup>, "r2">) =>
  [...w.r2.objects.keys()].filter((k) => k.includes("/shards/"));

export const PREVIEW: EdgeIdentity = { kind: "public_preview" };
export const copy = (copyId: string): EdgeIdentity => ({ kind: "physical_copy", copyRef: refs.copyRef(copyId) });
export const personalized = (over: Partial<Extract<EdgeEntitlement, { status: "entitled" }>> = {}): EdgeIdentity => ({
  kind: "personalized",
  entitlement: {
    check: async ({ editionId }) => ({
      status: "entitled",
      editionId,
      copyRef: refs.copyRef("copy-1"),
      orderRef: refs.orderRef("ord-1"),
      ledgerEpoch: 1,
      ledgerSeq: 1000,
      ...over,
    }),
  },
});
