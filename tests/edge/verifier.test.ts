import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  checkCard,
  memoryRollbackStore,
  openEdgeHead,
  replayCard,
  storageRollbackStore,
  webCryptoEs256Verify,
  type CheckCardOptions,
  type EdgeEntitlement,
  type EdgeIdentity,
  type EdgeSeenHead,
  type VerifiedEdgeCard,
} from "../../src/edge/verifier.js";
import { copy, HEAD_PATH, newSigner, personalized, pin, PREVIEW, refs, setup, shardPaths, snapshot, T0 } from "./support.js";

const vectors = JSON.parse(
  readFileSync(new URL("./vectors/edge-manifest-v2.json", import.meta.url), "utf8"),
);
const BASE = "https://edge.example.com";
const no = (reason: string) => ({ status: "unavailable", reason });
const isHead = (url: string) => url.includes("/v2/head.json");

function memoryStorage() {
  const items = new Map<string, string>();
  const storage = {
    getItem: (k: string) => items.get(k) ?? null,
    setItem: (k: string, v: string) => void items.set(k, v),
  };
  return { items, rollback: storageRollbackStore(() => storage) };
}

/** The identity of a test vector. */
function identityOf(value: Record<string, any> | null | undefined): EdgeIdentity {
  if (value === undefined) return PREVIEW;
  if (value?.["kind"] !== "personalized") return value as EdgeIdentity;
  const check = async () => {
    if (value["answer"] === null) throw new Error("offline");
    return value["answer"] as EdgeEntitlement;
  };
  return { kind: "personalized", entitlement: { check } };
}

describe("edge verifier", () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each(vectors.cases as Array<Record<string, any>>)("vector: $name", async (c) => {
    const { rollback } = memoryStorage();
    if (c["seen"]) await rollback.save(c["seen"]);
    const { verdict } = await checkCard({
      baseUrl: BASE,
      editionId: c["edition_id"] ?? vectors.default_edition_id,
      keys: vectors.pinned_keys,
      now: () => Date.parse(c["now"] ?? vectors.default_now),
      elapsedMs: () => 0,
      rollback,
      identity: identityOf(c["identity"]),
      fetch: (async (url: string) => {
        const { pathname } = new URL(url);
        if (pathname === "/v2/head.json") return new Response(c["head"]);
        const body = vectors.shards[/([a-f0-9]{64})\.json$/.exec(pathname)?.[1] ?? ""];
        if (body === undefined) return new Response("", { status: 404 });
        return new Response(c["corrupt_shard"] ? `${body} ` : body);
      }) as typeof fetch,
    });
    expect(verdict).toMatchObject(c["expect"]);
  });

  // RFC 7515, appendix A.3: https://www.rfc-editor.org/rfc/rfc7515#appendix-A.3 (public example, no private part).
  it("checks a published ES256 signature", async () => {
    const key = {
      x: "f83OJ3D2xF1Bg8vub9tLe1gHMzV7" + "6e8Tus9uPHvRVEU",
      y: "x_FEzRu9m36HLN_tue659LNpXW6p" + "CyStikYjKIWI5a0",
    };
    const input = [
      "eyJhbGciOiJFUzI1NiJ9",
      "eyJpc3MiOiJqb2UiLA0KICJleHAiOjEzMDA4MTkzODAsDQog" + "Imh0dHA6Ly9leGFtcGxlLmNvbS9pc19yb290Ijp0cnVlfQ",
    ].join(".");
    const signature = Buffer.from(
      "DtEhU3ljbEg8L38VWAfUAqOyKAM6-Xx-F4GawxaepmXF" + "CgfTjDxw5djxLa8ISlSApmWQxfKTUJqPP3-Kg6NU1Q",
      "base64url",
    );
    expect(signature.length).toBe(64);
    expect(await webCryptoEs256Verify(key, Buffer.from(input), signature)).toBe(true);
    expect(await webCryptoEs256Verify(key, Buffer.from(`${input}x`), signature)).toBe(false);
  });

  it("gives a head and its malleated twin the same name", async () => {
    const w = await world();
    const bytes = w.r2.objects.get(HEAD_PATH)!.body;
    const jws = JSON.parse(Buffer.from(bytes).toString());
    // For every valid (r, s), (r, n - s) is valid too: anyone can make the second from the first.
    const n = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
    const signature = Buffer.from(jws.signature, "base64url");
    const s = BigInt(`0x${signature.subarray(32).toString("hex")}`);
    const twinS = Buffer.from((n - s).toString(16).padStart(64, "0"), "hex");
    const twin = { ...jws, signature: Buffer.concat([signature.subarray(0, 32), twinS]).toString("base64url") };
    expect(twin.signature).not.toBe(jws.signature);
    const [a, b] = [await openEdgeHead(bytes, w.keys), await openEdgeHead(Buffer.from(JSON.stringify(twin)), w.keys)];
    expect(a.ok).toBe(true);
    expect(b).toEqual(a);

    const { rollback } = memoryStorage();
    expect((await checkCard({ ...w.options, rollback })).verdict.status).toBe("active");
    const other = { ...w.r2.objects.get(HEAD_PATH)!, body: Buffer.from(JSON.stringify(twin)) };
    w.r2.objects.set(HEAD_PATH, other);
    expect((await checkCard({ ...w.options, rollback })).verdict.status).toBe("active");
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
      identity: PREVIEW,
      rollback: memoryRollbackStore(),
      keys: w.keys,
      now: w.clock.now,
      elapsedMs: () => 0,
      fetch: (async (url: string, init: RequestInit) => {
        urls.push(url);
        return w.cdn(url, init);
      }) as typeof fetch,
    };
    const replay = (card: VerifiedEdgeCard | undefined, over: Partial<CheckCardOptions> = {}) =>
      replayCard(card!, { ...options, ...over });
    return { ...w, urls, options, replay };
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
    const at = async (ms: number, c = card) => w.replay(c, { now: () => ms });
    expect((await at(T0 + 60_000)).status).toBe("active");
    expect(await at(T0 + 60_001)).toEqual(no("stale"));
    expect(await at(T0 - 1)).toEqual(no("stale"));
    const lateCheck = { ...card!, verifiedAtMs: T0 + 590_000 };
    expect((await at(T0 + 599_999, lateCheck)).status).toBe("active");
    expect(await at(T0 + 600_000, lateCheck)).toEqual(no("expired"));
    // The signed head may ask for less than 60 s, never for more.
    const maxStale = (s: number) => ({ ...card!, head: { ...card!.head, max_stale_s: s } });
    expect(await at(T0 + 10_001, maxStale(10))).toEqual(no("stale"));
    expect(await at(T0 + 60_001, maxStale(600))).toEqual(no("stale"));
  });

  it("drops a verified card as soon as a newer head was seen", async () => {
    const w = await world();
    const { card } = await checkCard(w.options);
    expect((await w.replay(card)).status).toBe("active");
    w.ledger.current = snapshot({ seq: 11, withdrawnEditionIds: ["alpha"] });
    await w.publisher().publish();
    // Another card's scan is enough.
    await checkCard({ ...w.options, editionId: "beta" });
    expect(await w.replay(card)).toEqual(no("rolled_back"));
  });

  it("counts real time when the device clock is corrected backwards", async () => {
    const w = await world();
    let elapsed = 1_000;
    const { card } = await checkCard({ ...w.options, now: () => T0 + 100_000, elapsedMs: () => elapsed });
    const at = (ms: number) => w.replay(card, { now: () => ms, elapsedMs: () => elapsed });
    elapsed += 60_000;
    expect((await at(T0 + 100_000)).status).toBe("active");
    elapsed += 1;
    expect(await at(T0 + 100_001)).toEqual(no("stale"));
    elapsed += 500_000;
    expect(await at(T0 + 100_001)).toEqual(no("expired"));
    // A card kept across a reload: the timer started again, so only the clock is left.
    elapsed = 0;
    expect((await at(T0 + 160_000)).status).toBe("active");
    expect(await at(T0 + 160_001)).toEqual(no("stale"));
  });

  it.each([
    ["not_yet_valid", -180_000],
    ["expired", 600_000],
  ])("a newer head counts as seen even when it is refused as %s", async (reason, clockError) => {
    const w = await world();
    const { rollback } = memoryStorage();
    const { card } = await checkCard({ ...w.options, rollback });
    w.ledger.current = snapshot({ seq: 11, withdrawnEditionIds: ["alpha"] });
    await w.publisher().publish();
    const now = () => T0 + clockError;
    expect((await checkCard({ ...w.options, rollback, now })).verdict).toEqual(no(reason));
    expect(await w.replay(card, { rollback })).toEqual(no("rolled_back"));
  });

  it("a store that can no longer save does not bring an older head back", async () => {
    const w = await beforeAndAfter();
    const { card } = await checkCard({ ...w.options, fetch: w.stale() });
    let stored: EdgeSeenHead | null = null;
    let full = false;
    const rollback = {
      load: () => stored,
      save: (seen: EdgeSeenHead) => {
        if (full) throw new Error("QuotaExceededError");
        stored = seen;
      },
    };
    expect((await checkCard({ ...w.options, rollback, fetch: w.stale() })).verdict.status).toBe("active");
    full = true;
    for (let scan = 1; scan <= 2; scan++) {
      expect((await checkCard({ ...w.options, rollback })).verdict).toEqual(no("storage"));
    }
    expect(await w.replay(card, { rollback })).toEqual(no("rolled_back"));
    expect((await checkCard({ ...w.options, rollback, fetch: w.stale() })).verdict).toEqual(no("rolled_back"));
    full = false;
    expect((await checkCard({ ...w.options, rollback })).verdict).toEqual({ status: "withdrawn", scope: "edition" });
    expect(stored).toMatchObject({ generation: 2 });
  });

  it("uses the browser's own timer unless it is given one", async () => {
    const w = await world();
    const timer = vi.spyOn(performance, "now").mockReturnValue(5_000);
    try {
      const { card } = await checkCard({ ...w.options, elapsedMs: undefined });
      timer.mockReturnValue(65_001);
      expect(await w.replay(card, { elapsedMs: undefined })).toEqual(no("stale"));
    } finally {
      timer.mockRestore();
    }
  });

  it("is unavailable when the network, the crypto or the storage fails", async () => {
    const w = await world();
    const verdict = async (over: Partial<CheckCardOptions>) => (await checkCard({ ...w.options, ...over })).verdict;
    const offline = (async () => {
      throw new TypeError("offline");
    }) as unknown as typeof fetch;
    expect(await verdict({ fetch: offline })).toEqual(no("network"));
    const broken = () => {
      throw new Error("SecurityError");
    };
    for (const rollback of [
      { load: broken, save: () => {} },
      { load: () => null, save: broken },
    ]) {
      expect(await verdict({ rollback })).toEqual(no("storage"));
    }
    const { card } = await checkCard(w.options);
    expect(await w.replay(card, { rollback: { load: broken, save: () => {} } })).toEqual(no("storage"));
    vi.stubGlobal("crypto", {});
    expect(await verdict({})).toEqual(no("crypto_unavailable"));
  });

  describe("the clock", () => {
    /** A CDN whose `Date` is the true time, for a phone whose clock is `behindMs` slow. */
    async function slowPhone(behindMs: number, date: (trueMs: number) => string | null) {
      const w = await world();
      const dated = (async (url: string, init: RequestInit) => {
        const res = await w.options.fetch!(url, init);
        const headers = new Headers(res.headers);
        const value = date(w.clock.ms);
        if (value !== null) headers.set("date", value);
        return new Response(res.body, { status: res.status, headers });
      }) as typeof fetch;
      return { ...w, options: { ...w.options, fetch: dated, now: () => w.clock.ms - behindMs } };
    }
    const utc = (ms: number) => new Date(ms).toUTCString();

    it("a slow phone gets no extra time when it can read the server's Date", async () => {
      const w = await slowPhone(120_000, utc);
      const { card, verdict } = await checkCard(w.options);
      expect(verdict.status).toBe("active");
      w.clock.ms = T0 + 599_000;
      const late = { ...card!, verifiedAtMs: w.options.now() - 10_000 };
      expect((await replayCard(late, w.options)).status).toBe("active");
      w.clock.ms = T0 + 600_000;
      expect(await replayCard(late, w.options)).toEqual(no("expired"));
      expect((await checkCard(w.options)).verdict).toEqual(no("expired"));
    });

    it.each([
      ["missing", () => null],
      ["unreadable", () => "soon"],
      ["behind the phone", () => utc(T0 - 86_400_000)],
    ])("with a Date that is %s, the phone's own clock counts", async (_, date) => {
      const w = await slowPhone(120_000, date);
      w.clock.ms = T0 + 719_000;
      expect((await checkCard(w.options)).verdict.status).toBe("active");
      w.clock.ms = T0 + 720_000;
      expect((await checkCard(w.options)).verdict).toEqual(no("expired"));
    });

    it("a slow phone sees that a cached head has expired, and asks the bucket", async () => {
      const w = await slowPhone(120_000, utc);
      const old = w.r2.objects.get(HEAD_PATH)!.body as Uint8Array<ArrayBuffer>;
      w.clock.ms += 600_000;
      await w.publisher().publish();
      const edge = (async (url: string, init: RequestInit) =>
        isHead(url) && !new URL(url).search
          ? new Response(old, { headers: { date: utc(w.clock.ms) } })
          : w.options.fetch!(url, init)) as typeof fetch;
      expect((await checkCard({ ...w.options, fetch: edge })).verdict.status).toBe("active");
    });

    it("a wrong server Date can only end a card sooner", async () => {
      const w = await slowPhone(0, (ms) => utc(ms + 3_600_000));
      expect((await checkCard(w.options)).verdict).toEqual(no("expired"));
    });
  });

  describe("requests", () => {
    it("asks the bucket once more, under another cache key, for an expired head and for damaged shard bytes", async () => {
      const w = await world();
      const old = w.r2.objects.get(HEAD_PATH)!.body as Uint8Array<ArrayBuffer>;
      w.clock.ms += 600_000;
      await w.publisher().publish();
      const [shard] = shardPaths(w) as [string];
      const edge = (async (url: string, init: RequestInit) => {
        if (new URL(url).search) return w.options.fetch!(url, init);
        w.urls.push(url);
        return isHead(url) ? new Response(old) : new Response("cut");
      }) as typeof fetch;
      expect((await checkCard({ ...w.options, fetch: edge })).verdict.status).toBe("active");
      const fresh = `?fresh=t${w.clock.ms / 10_000}`;
      const path = `${BASE}${shard.slice(shard.indexOf("/v2/"))}`;
      expect(w.urls).toEqual([`${BASE}/v2/head.json`, `${BASE}/v2/head.json${fresh}`, path, `${path}${fresh}`]);
    });

    it.each([
      [undefined, 4000],
      [250, 250],
    ])("gives up on a silent server after %s ms", async (timeoutMs, expected) => {
      const w = await world();
      vi.useFakeTimers();
      try {
        const silent = ((_: string, init: RequestInit) =>
          new Promise((_resolve, reject) => {
            init.signal!.addEventListener("abort", () => reject(new Error("aborted")));
          })) as unknown as typeof fetch;
        let verdict: unknown;
        const options = { ...w.options, fetch: silent, ...(timeoutMs === undefined ? {} : { timeoutMs }) };
        void checkCard(options).then((r) => (verdict = r.verdict));
        await vi.advanceTimersByTimeAsync(expected - 1);
        expect(verdict).toBeUndefined();
        await vi.advanceTimersByTimeAsync(1);
        expect(verdict).toEqual(no("network"));
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe("identity", () => {
    async function withdrawals() {
      const w = await world();
      w.ledger.current = snapshot({
        seq: 11,
        withdrawnCopies: [{ copyId: "copy-1", editionId: "alpha" }],
        deletedOrders: [{ orderId: "ord-7", editionId: "gift", copyIds: ["copy-7"] }],
      });
      await w.publisher().publish();
      const verdict = async (editionId: string, identity: unknown) =>
        (await checkCard({ ...w.options, editionId, identity: identity as EdgeIdentity })).verdict;
      return { ...w, verdict };
    }

    it("half an identity is never enough", async () => {
      const w = await withdrawals();
      for (const identity of [undefined, null, {}, "public_preview", { kind: "physical_copy", copyRef: "" }]) {
        expect(await w.verdict("alpha", identity)).toEqual(no("identity_required"));
      }
      for (const identity of [PREVIEW, copy("copy-2"), { kind: "physical_copy", copyRef: refs.orderRef("ord-2") }]) {
        expect(await w.verdict("gift", identity)).toEqual(no("identity_required"));
      }
      expect(await w.verdict("gift", { kind: "personalized" })).toEqual(no("entitlement_unavailable"));
      for (const over of [{ ledgerSeq: undefined }, { ledgerEpoch: undefined }, { ledgerSeq: "1000" }]) {
        expect(await w.verdict("gift", personalized(over as object))).toEqual(no("entitlement_unavailable"));
      }
      expect(await w.verdict("alpha", copy("copy-1"))).toEqual({ status: "withdrawn", scope: "copy" });
    });

    it("a personalised generic edition still needs its live check", async () => {
      const w = await withdrawals();
      const refused = { kind: "personalized", entitlement: { check: async () => ({ status: "not_entitled" }) } };
      expect(await w.verdict("alpha", refused)).toEqual(no("entitlement_refused"));
    });

    it("asks nobody about an edition that is withdrawn, and asks again on every replay", async () => {
      const w = await withdrawals();
      const check = vi.fn(async (): Promise<EdgeEntitlement> => {
        throw new Error("unused");
      });
      const mine = personalized() as Extract<EdgeIdentity, { kind: "personalized" }>;
      const asked = vi.fn(mine.entitlement.check);
      const identity: EdgeIdentity = { kind: "personalized", entitlement: { check: asked } };
      const { card } = await checkCard({ ...w.options, editionId: "gift", identity });
      expect((await w.replay(card, { identity })).status).toBe("active");
      expect(asked).toHaveBeenCalledTimes(2);

      w.ledger.current = snapshot({ ...w.ledger.current, seq: 12, withdrawnEditionIds: ["gift"] });
      await w.publisher().publish();
      const verdict = await w.verdict("gift", { kind: "personalized", entitlement: { check } });
      expect(verdict).toEqual({ status: "withdrawn", scope: "edition" });
      expect(check).not.toHaveBeenCalled();
    });

    it("a live check that never answers ends in unavailable", async () => {
      const w = await withdrawals();
      let signal: AbortSignal | undefined;
      const check = (request: { signal: AbortSignal }) => {
        signal = request.signal;
        return new Promise<never>(() => {});
      };
      const identity: EdgeIdentity = { kind: "personalized", entitlement: { check } };
      const { verdict } = await checkCard({ ...w.options, editionId: "gift", identity, timeoutMs: 20 });
      expect(verdict).toEqual(no("entitlement_unavailable"));
      expect(signal?.aborted).toBe(true);
    });

    it("an entitlement is worth nothing once the card expired during the check", async () => {
      const w = await withdrawals();
      const { entitlement } = personalized() as Extract<EdgeIdentity, { kind: "personalized" }>;
      const identity: EdgeIdentity = {
        kind: "personalized",
        entitlement: {
          check: async (request) => {
            w.clock.ms += 600_000;
            return entitlement.check(request);
          },
        },
      };
      expect(await w.verdict("gift", identity)).toEqual(no("expired"));
    });

    it("a withdrawal that arrives during the live check wins", async () => {
      const w = await withdrawals();
      const { entitlement } = personalized() as Extract<EdgeIdentity, { kind: "personalized" }>;
      let first = true;
      const identity: EdgeIdentity = {
        kind: "personalized",
        entitlement: {
          check: async (request) => {
            if (first) {
              first = false;
              w.ledger.current = snapshot({ seq: 12, withdrawnEditionIds: ["gift"] });
              await w.publisher().publish();
              await checkCard(w.options); // Another card on the same phone sees the new head.
            }
            return entitlement.check(request);
          },
        },
      };
      expect(await w.verdict("gift", identity)).toEqual({ status: "withdrawn", scope: "edition" });
    });
  });

  it("another tab's newer memory is not overwritten", async () => {
    const w = await world();
    const { rollback, items } = memoryStorage();
    const kid = w.signer.kid;
    const slow = (async (url: string, init: RequestInit) => {
      if (url.includes("head.json")) await rollback.save({ kid, generation: 50, ledgerEpoch: 1, ledgerSeq: 10, digest: "x" });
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
      storageRollbackStore(() => ({ getItem: (k) => damaged.get(k) ?? null, setItem: (k, v) => void damaged.set(k, v) }), "k"),
      storageRollbackStore(() => {
        throw new Error("SecurityError");
      }),
      storageRollbackStore(() => ({
        getItem: () => {
          throw new Error("SecurityError");
        },
        setItem: () => {
          throw new Error("QuotaExceededError");
        },
      })),
    ];
    for (const rollback of stores) {
      expect((await checkCard({ ...w.options, rollback })).verdict.status).toBe("withdrawn");
      expect((await checkCard({ ...w.options, rollback, fetch: w.stale() })).verdict).toMatchObject({
        reason: "rolled_back",
      });
    }
  });

  it("a mark made with a key that is no longer pinned does not hide a stored one", async () => {
    const w = await world();
    const { card } = await checkCard(w.options);
    const leaked = newSigner("leaked");
    const thief = setup();
    await thief.publisher({ signer: leaked, trustedKeys: pin(leaked) }).bootstrap({ generation: 1000 });
    const forged = new Response(thief.r2.objects.get(HEAD_PATH)!.body as Uint8Array<ArrayBuffer>);
    let stored: EdgeSeenHead | null = null;
    const rollback = { load: () => stored, save: (seen: EdgeSeenHead) => void (stored = seen) };
    const fetchForged = (async (url: string, init: RequestInit) =>
      isHead(url) ? forged.clone() : w.options.fetch!(url, init)) as typeof fetch;
    await checkCard({ ...w.options, rollback, keys: pin(w.signer, leaked), fetch: fetchForged });
    expect(stored).toMatchObject({ kid: "leaked", generation: 1000 });
    // Another tab, already without the leaked key, saw a newer head than this one gets.
    stored = { kid: w.signer.kid, generation: 2, ledgerEpoch: 1, ledgerSeq: 10, digest: "x" };
    expect(await w.replay(card, { rollback })).toEqual(no("rolled_back"));
    expect((await checkCard({ ...w.options, rollback })).verdict).toEqual(no("rolled_back"));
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
