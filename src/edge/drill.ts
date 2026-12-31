import { generateKeyPairSync, randomBytes } from "node:crypto";
import { z } from "zod";
import { loadEdgeBucket, loadEdgePublicBaseUrl } from "./config.js";
import type { EdgeWarnings, LedgerActiveEdition, LedgerSnapshot } from "./content.js";
import { EdgeManifestPublisher, EdgePublishFailedError, type EdgePublisherOptions } from "./publisher.js";
import { EdgeStoreError, R2ObjectStore } from "./r2.js";
import { EdgePublishRefusedError } from "./refusal.js";
import { createEdgeRefDeriver } from "./refs.js";
import { sha256Hex } from "./sigv4.js";
import { createEdgeSigner } from "./signer.js";
import { checkCard, EDGE_HEAD_KEY, memoryRollbackStore, type EdgeUnavailableReason } from "./verifier.js";

/**
 * Publishes a small manifest under a prefix of its own and scans every card in it over the public address, as a phone
 * that has never scanned before. For a person or a staging job: docs/edge/drill.md.
 */

/** The answer repeats ids, so nothing that could be an address or carry a signature may pass for one. */
const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/);
const text = z.string().min(1).max(512);
const count = z.number().int().nonnegative();

const cardSchema = z.strictObject({
  copy_id: id,
  edition_id: id,
  /** What the ledger says about it. This is what gets published, not what the scan is expected to find. */
  state: z.enum(["allowed", "withdrawn_edition", "withdrawn_copy"]),
  design_id: id,
  bundle_sha256: text,
  bundle_url: text,
  min_shell_version: text,
  publication_rev: count,
  release_epoch: count,
});
type DrillCard = z.infer<typeof cardSchema>;

const requestSchema = z.strictObject({
  /** Must be new for every run. `drills/` keeps it away from the manifest that players read, at `v2/`. */
  prefix: z.string().max(200).regex(/^drills\/(?:[A-Za-z0-9][A-Za-z0-9_-]*\/)+$/),
  generation: count.min(1),
  ledger: z.strictObject({ epoch: count, seq: count }),
  cards: z.array(cardSchema).min(1).max(100),
});

interface Position {
  epoch: number;
  seq: number;
}

export interface EdgeDrillCardResult {
  copy_id: string;
  edition_id: string;
  allowed: boolean;
  reason: "active" | "withdrawn_edition" | "withdrawn_copy" | "unavailable";
  /** Why it is `unavailable`, in the verifier's words. */
  detail: EdgeUnavailableReason | null;
  /** From the verified edition, when it may play. */
  bundle_sha256: string | null;
  /** From the head that this scan verified. Null when it verified none, or no shard for it. */
  generation: number | null;
  ledger: Position | null;
  /** Of this scan alone. */
  requests: number;
}

export interface EdgeDrillAnswer {
  /** Every request to the bucket and to the public address, also those that failed. */
  requests: number;
  result: {
    /** Counts of what the publisher complained about. Empty in a good run. */
    warnings: EdgeWarnings;
    cards: EdgeDrillCardResult[];
  };
}

export interface EdgeDrillOptions {
  env: Readonly<Record<string, string | undefined>>;
  fetch?: typeof fetch;
  now?: () => number;
  elapsedMs?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/** The message may be shown: it has field and setting names and fixed codes in it, never a value. */
export class EdgeDrillError extends Error {}

export async function runEdgeDrill(input: string, options: EdgeDrillOptions): Promise<EdgeDrillAnswer> {
  const { prefix, generation, ledger, cards } = parseRequest(input);
  const { now = Date.now, elapsedMs, sleep, fetch: send = fetch } = options;
  let requests = 0;
  // A redirect would be a request that nobody counts.
  const counted: typeof fetch = (url, init) => {
    requests++;
    return send(url, { ...init, redirect: "error" });
  };
  const { store, baseUrl, sentHeads } = openEdge(options.env, prefix, { fetch: counted, now });

  // Both keys live as long as this run. No player pins this one, so nothing published here can pass for the real thing.
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const signer = createEdgeSigner({ privateKey, kid: `drill-${randomBytes(4).toString("hex")}` });
  const refs = createEdgeRefDeriver(randomBytes(32).toString("hex"));
  const keys = { [signer.kid]: { x: signer.publicJwk.x, y: signer.publicJwk.y } };

  const publisher = new EdgeManifestPublisher({
    store,
    ledger: { readSnapshot: async () => snapshotOf(ledger, cards, now()) },
    signer,
    refs,
    trustedKeys: keys,
    alert: () => {}, // Every warning is in the answer, and every refusal ends the run.
    now,
    elapsedMs,
    sleep,
  });
  const { warnings } = await publisher.bootstrap({ generation });
  // Any of them: a write without a reply can land after the next one was sent.
  const stored = await store.get(EDGE_HEAD_KEY);
  if (!stored || !sentHeads.has(sha256Hex(stored.body))) {
    throw new EdgeDrillError("The head in the bucket is not the one that this run wrote");
  }

  const results: EdgeDrillCardResult[] = [];
  // One after the other, so that each scan has its own count.
  for (const { copy_id, edition_id } of cards) {
    const before = requests;
    const { verdict, card } = await checkCard({
      baseUrl,
      editionId: edition_id,
      identity: { kind: "physical_copy", copyRef: refs.copyRef(copy_id) },
      keys,
      rollback: memoryRollbackStore(),
      fetch: counted,
      now,
      elapsedMs,
    });
    results.push({
      copy_id,
      edition_id,
      allowed: verdict.status === "active",
      reason: verdict.status === "withdrawn" ? `withdrawn_${verdict.scope}` : verdict.status,
      detail: verdict.status === "unavailable" ? verdict.reason : null,
      bundle_sha256: verdict.status === "active" ? verdict.edition.bundle_sha256 : null,
      generation: card ? card.head.generation : null,
      ledger: card ? { epoch: card.head.ledger_epoch, seq: card.head.ledger_seq } : null,
      requests: requests - before,
    });
  }
  return { requests, result: { warnings, cards: results } };
}

/** One line for a log. An error that is not one of ours can quote anything, so it gets no text. */
export function describeDrillError(error: unknown): string {
  const ours = [EdgeDrillError, EdgePublishRefusedError, EdgePublishFailedError, EdgeStoreError];
  return ours.some((type) => error instanceof type) ? (error as Error).message : "Unexpected error";
}

function parseRequest(input: string): z.infer<typeof requestSchema> {
  let json: unknown;
  try {
    json = JSON.parse(input);
  } catch {
    throw new EdgeDrillError("The request is not JSON");
  }
  const parsed = requestSchema.safeParse(json);
  if (!parsed.success) {
    const fields = parsed.error.issues.map(({ path }) => path.join(".") || "request");
    throw new EdgeDrillError(`The request is not valid at: ${[...new Set(fields)].join(", ")}`);
  }
  const { cards } = parsed.data;
  if (new Set(cards.map((c) => c.copy_id)).size < cards.length) {
    throw new EdgeDrillError("The request names a copy twice");
  }
  // A ledger has one row for an edition, so its cards cannot disagree about it.
  const rows = new Set(cards.map((c) => JSON.stringify([toEdition(c), c.state === "withdrawn_edition"])));
  if (rows.size > new Set(cards.map((c) => c.edition_id)).size) {
    throw new EdgeDrillError("Two cards of the request disagree about their edition");
  }
  return parsed.data;
}

/** The same prefix for writing and for reading. `sentHeads` has the digest of every head that was sent to the bucket. */
function openEdge(
  env: EdgeDrillOptions["env"],
  prefix: string,
  io: { fetch: typeof fetch; now: () => number },
): { store: EdgePublisherOptions["store"]; baseUrl: string; sentHeads: ReadonlySet<string> } {
  try {
    const baseUrl = `${loadEdgePublicBaseUrl(env)}/${prefix}`;
    const bucket = new R2ObjectStore({ ...loadEdgeBucket(env), ...io });
    const sentHeads = new Set<string>();
    return {
      baseUrl,
      sentHeads,
      store: {
        get: (key) => bucket.get(prefix + key),
        head: (key) => bucket.head(prefix + key),
        put: (key, body, options) => {
          if (key === EDGE_HEAD_KEY) sentHeads.add(sha256Hex(body));
          return bucket.put(prefix + key, body, options);
        },
      },
    };
  } catch (error) {
    // Nothing was sent yet, and the messages of these three name a setting without its value.
    throw new EdgeDrillError((error as Error).message);
  }
}

const toEdition = (card: DrillCard): LedgerActiveEdition => ({
  editionId: card.edition_id,
  designId: card.design_id,
  bundleSha256: card.bundle_sha256,
  bundleUrl: card.bundle_url,
  minShellVersion: card.min_shell_version,
  genericPublic: true,
  publicationRev: card.publication_rev,
  releaseEpoch: card.release_epoch,
});

/** A withdrawn edition keeps its active row, as in a ledger where the restriction came first. Withdrawal must win. */
function snapshotOf(ledger: Position, cards: readonly DrillCard[], readAtMs: number): LedgerSnapshot {
  const withdrawn = cards.filter((c) => c.state === "withdrawn_edition").map((c) => c.edition_id);
  return {
    ...ledger,
    readAtMs,
    primary: true,
    activeEditions: [...new Map(cards.map((c) => [c.edition_id, toEdition(c)])).values()],
    withdrawnEditionIds: [...new Set(withdrawn)],
    withdrawnCopies: cards
      .filter((c) => c.state === "withdrawn_copy")
      .map((c) => ({ copyId: c.copy_id, editionId: c.edition_id })),
    deletedOrders: [],
    reinstatements: [],
  };
}
