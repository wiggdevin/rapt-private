import { createHash } from "node:crypto";
import { ARTWORK_RENDERER, ArtworkError, createCardLinks, drawArtwork, type CardArtworkPort, type CardFront } from "../cards/artwork.js";
import type { CardKeys } from "../cards/keys.js";
import { PostgresArtworkStore, type Artwork, type CardToPrint } from "../db/artwork-store.js";
import type { PlaneCDatabase } from "../db/client.js";
import { PostgresDeletionStore } from "../db/deletion-store.js";
import { violatesConstraint } from "../db/errors.js";
import type { WhichOrders } from "../db/order-steps.js";
import { PostgresPrintStore } from "../db/print-store.js";
import { PostgresExceptionQueue, PostgresQaDecisionStore, PostgresQaOrderState } from "../db/qa-store.js";
import { finalPrefixFor, writeFinalFile } from "../deletion/fence.js";
import type { EdgeObjectStore } from "../edge/r2.js";
import { QA_DEFAULT_CONFIG, qaConfigVersion } from "../qa/config.js";
import { PixelQrVerifier } from "../qa/qr.js";
import { QaGateService, type QaGateServiceDeps } from "../qa/service.js";
import { callPort } from "../stripe/failures.js";

export interface PrintWork {
  artwork: CardArtworkPort;
  /** The private media bucket, the same one that the deletion fence sweeps. */
  files: EdgeObjectStore;
  /** What the printed links begin with. */
  linkBase: string;
  /** Without these, the shipped settings: everything that passes the checks goes to a person. */
  qa?: Partial<Pick<QaGateServiceDeps, "config" | "approvalPolicy" | "vision" | "logger">>;
}

/** So that a large order does not use up a run. A card takes about half a second. */
const CARDS_AT_ONCE = 25;

const keyOf = (orderId: string, contentSha256: string) => `${finalPrefixFor(orderId)}${contentSha256}.png`;

/** From cards that are on to a queued print job: draws the artwork of each card, has it checked, and queues the order. */
export class CardPrinting {
  private readonly store: PostgresArtworkStore;
  private readonly promotions: PostgresDeletionStore;
  private readonly jobs: PostgresPrintStore;
  private readonly gate: QaGateService;
  private readonly linkOf: ReturnType<typeof createCardLinks>;
  /** Refused artwork is drawn again once this is another one. */
  private readonly recipe: string;

  constructor(database: PlaneCDatabase, private readonly work: PrintWork, keys: CardKeys, private readonly callTimeoutMs: number) {
    const { artwork, files, linkBase, qa } = work;
    this.store = new PostgresArtworkStore(database);
    this.promotions = new PostgresDeletionStore(database, () => Promise.reject(new Error("This lane deletes nothing")));
    this.jobs = new PostgresPrintStore(database);
    this.linkOf = createCardLinks(linkBase, keys);
    const config = qa?.config ?? QA_DEFAULT_CONFIG;
    this.recipe = createHash("sha256").update(JSON.stringify([ARTWORK_RENDERER, artwork.version, linkBase, qaConfigVersion(config)])).digest("hex");
    this.gate = new QaGateService({
      vision: null, ...qa, config,
      media: {
        async open({ orderId, assetSha256 }) {
          const file = await files.get(keyOf(orderId, assetSha256));
          if (!file) throw new Error("The artwork is not in storage");
          return { kind: "stream", stream: (async function* () { yield file.body; })() };
        },
      },
      mediaOrigins: [],
      qr: {
        verifier: new PixelQrVerifier(),
        payloads: {
          expectedPayloads: async ({ orderId, orderGeneration, assetSha256 }) => {
            const card = await this.store.cardOf({ orderId, orderGeneration, contentSha256: assetSha256 });
            return card ? [this.linkOf(card)] : [];
          },
        },
      },
      decisions: new PostgresQaDecisionStore(database),
      exceptions: new PostgresExceptionQueue(database),
      orderState: new PostgresQaOrderState(database),
    });
  }

  due(which: WhichOrders): Promise<string[]> {
    return this.store.ordersToPrepare(this.recipe, which);
  }

  /**
   * Goes on with one order from wherever its rows say it is, and returns how many cards it moved. Each step is stored
   * before the next one, so a crash repeats one step of one card at most.
   */
  async prepare(orderId: string, signal: AbortSignal): Promise<number> {
    const cards = await this.store.cardsToPrint(orderId);
    const open = cards.filter((card) => card.state === "unchecked" || this.needsNew(card));
    if (open.length > 0) return this.draw(orderId, open, signal);
    if (cards.length === 0 || cards.some(({ state }) => state !== "approved")) return 0;

    const stale: CardToPrint[] = [];
    for (const card of cards) {
      if (signal.aborted) return 0;
      const answer = await this.gate.disposition({ ...this.fileOf(orderId, card, card.artwork!), assetKind: "print_composite" });
      // The rows say that it is approved, but these settings no longer accept the answer. The gate gives one for each file.
      if (answer === "needs_reevaluation") stale.push(card);
      else if (answer !== "printable") return 0;
    }
    return stale.length > 0 ? this.draw(orderId, stale, signal) : this.queue(orderId, cards);
  }

  private needsNew({ state, recipe }: CardToPrint): boolean {
    return state === "none" || (state === "refused" && recipe !== this.recipe);
  }

  private async draw(orderId: string, cards: readonly CardToPrint[], signal: AbortSignal): Promise<number> {
    let last: { sku: string; front: CardFront } | undefined;
    let done = 0;
    for (const card of cards.slice(0, CARDS_AT_ONCE)) {
      if (signal.aborted) break;
      const checked = card.state === "unchecked" && await this.accepts(orderId, card, card.artwork);
      if (!checked) {
        if (last?.sku !== card.sku) last = { sku: card.sku, front: await this.front(card, signal) };
        if (!await this.accepts(orderId, card, await this.storeNew(orderId, card, last.front))) throw new ArtworkError("artwork_not_settled");
      }
      done++;
    }
    return done;
  }

  /** Has a file checked. False if the gate has an answer for it that no longer counts, so that only another file helps. */
  private async accepts(orderId: string, card: CardToPrint, artwork: Artwork): Promise<boolean> {
    const { outcome } = await this.gate.evaluate({
      ...this.fileOf(orderId, card, artwork), assetKind: "print_composite", sku: card.sku, personalized: false, ...artwork.placement,
    });
    return outcome !== "needs_reevaluation";
  }

  private front({ sku, editionId }: CardToPrint, signal: AbortSignal): Promise<CardFront> {
    return callPort(() => this.work.artwork.front({ sku, editionId }, { signal }), this.callTimeoutMs);
  }

  private async storeNew(orderId: string, card: CardToPrint, front: CardFront): Promise<Artwork> {
    const revision = (card.artwork?.revision ?? 0) + 1;
    const { png, sha256: contentSha256, placement } = drawArtwork(front, this.linkOf(card), revision);
    const finalKey = keyOf(orderId, contentSha256);
    const written = await writeFinalFile(this.promotions, { orderId, generation: card.orderGeneration, finalKey }, async () => {
      // The name is the hash of the contents, so a file that is there already is this one.
      await this.work.files.put(finalKey, png, { contentType: "image/png", cacheControl: "private, no-store", condition: { ifNoneMatch: "*" } });
      return { copied: true };
    });
    if (!written.ok) throw new ArtworkError("artwork_not_stored");
    return this.store.record({ copyId: card.copyId, orderId, orderGeneration: card.orderGeneration, recipe: this.recipe, revision, contentSha256, placement });
  }

  private fileOf(orderId: string, { orderGeneration }: CardToPrint, { contentSha256: assetSha256 }: Artwork) {
    return { orderId, orderGeneration, assetSha256 };
  }

  /** One job for each printer. Zero if another worker was first. */
  private async queue(orderId: string, cards: readonly CardToPrint[]): Promise<number> {
    let queued = 0;
    for (const vendor of new Set(cards.map((card) => card.vendor))) {
      const own = cards.filter((card) => card.vendor === vendor);
      const { orderGeneration, fulfillmentMode } = own[0]!;
      try {
        await this.jobs.enqueuePrintJob({
          id: `print_${orderId}_${vendor}`, idempotencyKey: `print.${orderId}.${vendor}.1`, orderId, orderGeneration, vendor, fulfillmentMode,
          items: own.map(({ orderItemId, copyId, artwork }) => ({ orderItemId, copyId, artworkSha256: artwork!.contentSha256 })),
        });
        queued += own.length;
      } catch (error) {
        if (!violatesConstraint(error, "print_jobs_pkey")) throw error;
      }
    }
    return queued;
  }
}
