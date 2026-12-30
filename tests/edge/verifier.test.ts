import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import {
  checkCard,
  decideCard,
  storageRollbackStore,
  webCryptoEd25519Verify,
  type CheckCardOptions,
  type EdgeSeenHead,
} from "../../src/edge/verifier.js";
import { setup, snapshot, T0 } from "./support.js";

const vectors = JSON.parse(
  readFileSync(new URL("./vectors/edge-manifest-v2.json", import.meta.url), "utf8"),
);
const BASE = "https://edge.example.com";

function memoryStorage(seen?: EdgeSeenHead) {
  const items = new Map<string, string>();
  const storage = {
    getItem: (k: string) => items.get(k) ?? null,
    setItem: (k: string, v: string) => void items.set(k, v),
  };
  const rollback = storageRollbackStore(storage);
  if (seen) void rollback.save(seen);
  return { items, rollback };
}

describe("edge verifier", () => {
  it.each(vectors.cases as Array<Record<string, any>>)("vector: $name", async (c) => {
    const { verdict } = await checkCard({
      baseUrl: BASE,
      editionId: c["edition_id"] ?? vectors.default_edition_id,
      keys: vectors.pinned_keys,
      now: () => Date.parse(c["now"] ?? vectors.default_now),
      rollback: memoryStorage(c["seen"]).rollback,
      ...(c["copy_refs"] ? { copyRefs: c["copy_refs"] } : {}),
      fetch: (async (url: string) => {
        if (new URL(url).pathname === "/v2/head.json") return new Response(c["head"]);
        const body = vectors.shards[/([a-f0-9]{64})\.json$/.exec(url)?.[1] ?? ""];
        if (body === undefined) return new Response("", { status: 404 });
        return new Response(c["corrupt_shard"] ? `${body} ` : body);
      }) as typeof fetch,
    });
    expect(verdict).toMatchObject(c["expect"]);
  });

  it("checks a published Ed25519 signature (RFC 8032, 7.1, test 2)", async () => {
    const bytes = (hex: string) => new Uint8Array(Buffer.from(hex, "hex"));
    const key = bytes("3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c");
    const signature = bytes(
      "92a009a9f0d4cab8720e820b5f642540a2b27b5416503f8fb3762223ebdb69da" +
        "085ac1e43e15996e458f3613d0f11d8c387b2eaeb4302aeeb00d291612bb0c00",
    );
    expect(await webCryptoEd25519Verify(key, bytes("72"), signature)).toBe(true);
    expect(await webCryptoEd25519Verify(key, bytes("73"), signature)).toBe(false);
  });

  it("can be copied into a browser: no imports and nothing from Node", () => {
    const source = readFileSync(new URL("../../src/edge/verifier.ts", import.meta.url), "utf8");
    expect(source).not.toMatch(/^\s*import\b|\bimport\(|\brequire\(|\bfrom\s+"|\bBuffer\b|\bprocess\b|node:/m);
  });

  async function world() {
    const w = setup();
    await w.publisher().bootstrap({ generation: 1 });
    const urls: string[] = [];
    const options: CheckCardOptions = {
      baseUrl: `${BASE}/`,
      editionId: "alpha",
      keys: w.keys,
      now: w.clock.now,
      fetch: (async (url: string, init: RequestInit) => {
        urls.push(url);
        return w.cdn(url, init);
      }) as typeof fetch,
    };
    return { ...w, urls, options };
  }

  it("uses two GETs for a scan and sends no credentials", async () => {
    const w = await world();
    const spy = vi.fn(w.options.fetch!);
    expect((await checkCard({ ...w.options, fetch: spy })).verdict.status).toBe("active");
    expect(spy).toHaveBeenCalledTimes(2);
    for (const [, init] of spy.mock.calls) expect(init).toMatchObject({ credentials: "omit" });
  });

  it("an old CDN copy cannot revive a card this device saw withdrawn", async () => {
    const w = await world();
    const old = w.r2.objects.get("/edge-test/v2/head.json")!.body as Uint8Array<ArrayBuffer>;
    w.ledger.current = snapshot({ seq: 11, withdrawnEditionIds: ["alpha"] });
    await w.publisher().publish();
    const { rollback } = memoryStorage();
    expect((await checkCard({ ...w.options, rollback })).verdict.status).toBe("withdrawn");

    // The plain URL is stale, the bucket is not: one more GET finds the truth.
    const stale = (async (url: string, init: RequestInit) =>
      url.endsWith("/v2/head.json") ? new Response(old) : w.options.fetch!(url, init)) as typeof fetch;
    w.urls.length = 0;
    expect((await checkCard({ ...w.options, rollback, fetch: stale })).verdict.status).toBe("withdrawn");
    expect(w.urls[0]).toBe(`${BASE}/v2/head.json?fresh=g2`);

    // Everything is stale: undecided, not active.
    const allStale = (async (url: string, init: RequestInit) =>
      url.includes("/v2/head.json") ? new Response(old) : w.options.fetch!(url, init)) as typeof fetch;
    expect((await checkCard({ ...w.options, rollback, fetch: allStale })).verdict).toEqual({
      status: "unavailable",
      reason: "rolled_back",
    });
  });

  it("a dead publisher turns every card, withdrawn ones too, into temporarily unavailable", async () => {
    const w = await world();
    w.clock.ms += 600_000;
    expect((await checkCard(w.options)).verdict).toEqual({ status: "unavailable", reason: "expired" });
  });

  it("reuses a verified card only until max_stale_s and expiry", async () => {
    const w = await world();
    const { card } = await checkCard(w.options);
    expect(decideCard(card!, { nowMs: T0 + 60_000 }).status).toBe("active");
    expect(decideCard(card!, { nowMs: T0 + 60_001 })).toEqual({ status: "unavailable", reason: "stale" });
    expect(decideCard(card!, { nowMs: T0 - 1 })).toEqual({ status: "unavailable", reason: "stale" });
    const lateCheck = { ...card!, verifiedAtMs: T0 + 590_000 };
    expect(decideCard(lateCheck, { nowMs: T0 + 600_000 })).toEqual({ status: "unavailable", reason: "expired" });
  });

  it("is unavailable when the network, the crypto or the storage fails", async () => {
    const w = await world();
    const verdict = async (over: Partial<CheckCardOptions>) => (await checkCard({ ...w.options, ...over })).verdict;
    const offline = (async () => {
      throw new TypeError("offline");
    }) as unknown as typeof fetch;
    expect(await verdict({ fetch: offline })).toEqual({ status: "unavailable", reason: "network" });
    const noEd25519 = () => {
      throw new Error("NotSupportedError");
    };
    expect(await verdict({ ed25519Verify: noEd25519 })).toEqual({ status: "unavailable", reason: "crypto_unavailable" });
    expect(await verdict({ ed25519Verify: () => false })).toEqual({ status: "unavailable", reason: "bad_signature" });
    const blocked = {
      load: () => {
        throw new Error("SecurityError");
      },
      save: () => {},
    };
    expect((await verdict({ rollback: blocked })).status).toBe("active");
  });

  it("another tab's newer memory is not overwritten", async () => {
    const w = await world();
    const { rollback, items } = memoryStorage();
    const kid = w.signer.kid;
    const slow = (async (url: string, init: RequestInit) => {
      if (url.includes("head.json")) await rollback.save({ kid, generation: 50, digest: "x" });
      return w.options.fetch!(url, init);
    }) as typeof fetch;
    expect((await checkCard({ ...w.options, rollback, fetch: slow })).verdict).toEqual({
      status: "unavailable",
      reason: "rolled_back",
    });
    expect(JSON.parse([...items.values()][0]!).generation).toBe(50);
  });

  /** One CDN copy from before the withdrawal of alpha, and one from after it. */
  async function beforeAndAfter() {
    const w = await world();
    const old = w.r2.objects.get("/edge-test/v2/head.json")!.body as Uint8Array<ArrayBuffer>;
    w.ledger.current = snapshot({ seq: 11, withdrawnEditionIds: ["alpha"] });
    await w.publisher().publish();
    const stale = (delay?: Promise<void>, part = "head.json") =>
      (async (url: string, init: RequestInit) => {
        if (url.includes(part)) await delay;
        return url.includes("head.json") ? new Response(old) : w.options.fetch!(url, init);
      }) as typeof fetch;
    return { ...w, stale };
  }

  it.each(["head.json", "shards"])("a slow scan does not answer from before a withdrawal (waits on %s)", async (part) => {
    const w = await beforeAndAfter();
    const { rollback } = memoryStorage();
    let release = () => {};
    const slow = checkCard({ ...w.options, rollback, fetch: w.stale(new Promise((r) => (release = r)), part) });
    await new Promise((r) => setTimeout(r, 5));
    expect((await checkCard({ ...w.options, rollback })).verdict.status).toBe("withdrawn");
    release();
    expect((await slow).verdict).toEqual({ status: "unavailable", reason: "rolled_back" });
  });

  it("recovers its memory from a damaged or blocked storage", async () => {
    const w = await beforeAndAfter();
    const damaged = new Map([["k", "{"]]);
    const stores = [
      storageRollbackStore({ getItem: (k) => damaged.get(k) ?? null, setItem: (k, v) => void damaged.set(k, v) }, "k"),
      storageRollbackStore({
        getItem: () => {
          throw new Error("SecurityError");
        },
        setItem: () => {
          throw new Error("QuotaExceededError");
        },
      }),
    ];
    for (const rollback of stores) {
      expect((await checkCard({ ...w.options, rollback })).verdict.status).toBe("withdrawn");
      expect((await checkCard({ ...w.options, rollback, fetch: w.stale() })).verdict).toMatchObject({
        reason: "rolled_back",
      });
    }
  });

  it("keeps the newest generation when an asynchronous store is written in parallel", async () => {
    const w = await beforeAndAfter();
    let stored: EdgeSeenHead | null = null;
    const tick = () => new Promise((r) => setTimeout(r, 2));
    const rollback = {
      load: async () => (await tick(), stored),
      save: async (seen: EdgeSeenHead) => void (await tick(), (stored = seen)),
    };
    await Promise.all([
      checkCard({ ...w.options, rollback }),
      checkCard({ ...w.options, rollback, fetch: w.stale() }),
    ]);
    expect(stored).toMatchObject({ generation: 2 });
  });
});
