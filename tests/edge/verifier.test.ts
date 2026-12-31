import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  checkCard,
  indexedDbRollbackStore,
  memoryRollbackStore,
  mergeSeen,
  openEdgeHead,
  replayCard,
  verifyEdgeHead,
  verifyEdgeShard,
  webCryptoEs256Verify,
  type CheckCardOptions,
  type EdgeEntitlement,
  type EdgeIdentity,
  type EdgeRollbackStore,
  type EdgeSeenHead,
  type VerifiedEdgeCard,
} from "../../src/edge/verifier.js";
import { FakeIndexedDb } from "./fake-indexeddb.js";
import { copy, HEAD_PATH, newSigner, personalized, pin, PREVIEW, refs, setup, shardPaths, snapshot, T0 } from "./world.js";

const vectors = JSON.parse(
  readFileSync(new URL("./vectors/edge-manifest-v2.json", import.meta.url), "utf8"),
);
const BASE = "https://edge.example.com";
const no = (reason: string) => ({ status: "unavailable", reason });
const isHead = (url: string) => url.includes("/v2/head.json");

/** One browser profile. `page()` is the store of a page that is opened in it. */
function browser() {
  const db = new FakeIndexedDb();
  const page = () => indexedDbRollbackStore(db.factory, () => ({ getItem: () => null }));
  return { db, page, rollback: page() };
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
    const { rollback } = browser();
    if (c["seen"]) await rollback.save([c["seen"]]);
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

    const { rollback } = browser();
    expect((await checkCard({ ...w.options, rollback })).verdict.status).toBe("active");
    const other = { ...w.r2.objects.get(HEAD_PATH)!, body: Buffer.from(JSON.stringify(twin)) };
    w.r2.objects.set(HEAD_PATH, other);
    expect((await checkCard({ ...w.options, rollback })).verdict.status).toBe("active");
  });

  it("verifyEdgeHead decides with the time and the mark it was called with", async () => {
    const w = await world();
    const bytes = w.r2.objects.get(HEAD_PATH)!.body;
    const opened = await openEdgeHead(bytes, w.keys);
    if (!opened.ok) throw new Error(opened.reason);
    const { head, kid, digest } = opened.value;
    const seen = { kid, digest, generation: head.generation, ledgerEpoch: head.ledger_epoch, ledgerSeq: head.ledger_seq };
    const options = { keys: w.keys, nowMs: T0, seen };

    const later = verifyEdgeHead(bytes, options);
    options.nowMs = Date.parse(head.expires_at);
    expect((await later).ok).toBe(true);
    options.nowMs = T0;
    const newer = verifyEdgeHead(bytes, options);
    seen.generation++;
    expect((await newer).ok).toBe(true);
    // Both changes do count for a call that is made after them.
    expect(await verifyEdgeHead(bytes, options)).toEqual({ ok: false, reason: "rolled_back" });
    expect(await verifyEdgeHead(bytes, { ...options, nowMs: Date.parse(head.expires_at) })).toEqual({ ok: false, reason: "expired" });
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
    const { rollback } = browser();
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
    const { rollback } = browser();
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
    let stored: readonly EdgeSeenHead[] = [];
    let full = false;
    const rollback = {
      load: () => stored,
      save: (marks: readonly EdgeSeenHead[]) => {
        if (full) throw new Error("QuotaExceededError");
        stored = marks;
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
    expect(stored).toMatchObject([{ generation: 2 }]);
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
      { load: () => [], save: broken },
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

    it("a slow phone sees that a cached head has expired, and asks for a fresh one", async () => {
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

    it("a shard's Date counts when the head's response has none that can be read", async () => {
      const w = await world();
      w.clock.ms = T0 + 500_000;
      const dated = (async (url: string, init: RequestInit) => {
        const res = await w.options.fetch!(url, init);
        return isHead(url) ? res : new Response(res.body, { headers: { date: utc(T0 + 600_000) } });
      }) as typeof fetch;
      expect((await checkCard({ ...w.options, fetch: dated })).verdict).toEqual(no("expired"));
    });

    /** A phone that sets its own clock back by `backMs` during an 11 s wait, 599 s into the head's 600 s. */
    async function correctedPhone(backMs: number) {
      const w = await world();
      const phone = { clock: T0 + 599_000, timer: 0 };
      const correct = () => {
        phone.clock += 11_000 - backMs;
        phone.timer += 11_000;
      };
      const memory = memoryRollbackStore();
      return { ...w, correct, memory, options: { ...w.options, now: () => phone.clock, elapsedMs: () => phone.timer } };
    }

    it.each([5_000, 60_000])("a clock set back by %s ms while the mark is saved gives no extra time", async (backMs) => {
      const w = await correctedPhone(backMs);
      const rollback: EdgeRollbackStore = {
        load: () => w.memory.load(),
        save: async (marks) => {
          await w.memory.save(marks);
          w.correct();
        },
      };
      const { verdict } = await checkCard({ ...w.options, rollback });
      expect(verdict).toEqual(no("expired"));
    });

    it("a clock set back while the head's body arrives gives no extra time", async () => {
      const w = await correctedPhone(60_000);
      const slowBody = (async (url: string, init: RequestInit) => {
        const res = await w.options.fetch!(url, init);
        if (!isHead(url) || new URL(url).search) return res;
        const bytes = await res.arrayBuffer();
        const arrayBuffer = async () => (w.correct(), bytes);
        return { status: 200, headers: new Headers({ date: utc(T0 + 599_000) }), arrayBuffer } as unknown as Response;
      }) as typeof fetch;
      expect((await checkCard({ ...w.options, fetch: slowBody })).verdict).toEqual(no("expired"));
    });

    it("remembers the time of the first answer when the second has no Date", async () => {
      const w = await world();
      const phone = T0 + 300_000; // Five minutes slow: the true time is ten minutes after the head was made.
      const edge = (async (url: string, init: RequestInit) => {
        const res = await w.options.fetch!(url, init);
        const date: Record<string, string> = isHead(url) && !new URL(url).search ? { date: utc(T0 + 600_000) } : {};
        return new Response(res.body, { headers: date });
      }) as typeof fetch;
      expect((await checkCard({ ...w.options, now: () => phone, fetch: edge })).verdict).toEqual(no("expired"));
      expect(w.urls).toHaveLength(2);
    });

    it("a wrong server Date can only end a card sooner", async () => {
      const w = await slowPhone(0, (ms) => utc(ms + 3_600_000));
      expect((await checkCard(w.options)).verdict).toEqual(no("expired"));
    });
  });

  describe("requests", () => {
    it("asks once more, under another cache key, for an expired head and for damaged shard bytes", async () => {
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
    const { rollback, db } = browser();
    const kid = w.signer.kid;
    const slow = (async (url: string, init: RequestInit) => {
      if (url.includes("head.json")) await rollback.save([{ kid, generation: 50, ledgerEpoch: 1, ledgerSeq: 10, digest: "x" }]);
      return w.options.fetch!(url, init);
    }) as typeof fetch;
    expect((await checkCard({ ...w.options, rollback, fetch: slow })).verdict).toEqual({
      status: "unavailable",
      reason: "rolled_back",
    });
    expect(db.stored()).toMatchObject([{ generation: 50 }]);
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
    const { rollback } = browser();
    let release = () => {};
    const slow = checkCard({ ...w.options, rollback, fetch: w.stale(new Promise((r) => (release = r)), part) });
    await new Promise((r) => setTimeout(r, 5));
    expect((await checkCard({ ...w.options, rollback })).verdict.status).toBe("withdrawn");
    release();
    expect((await slow).verdict).toEqual({ status: "unavailable", reason: "rolled_back" });
  });

  it.each<[string, () => EdgeRollbackStore]>([
    [
      "is missing",
      () =>
        indexedDbRollbackStore(
          () => {
            throw new ReferenceError("indexedDB is not defined");
          },
          () => {
            throw new DOMException("Blocked", "SecurityError");
          },
        ),
    ],
    [
      "does not open",
      () => {
        const { db, page } = browser();
        db.failOpen = "error";
        return page();
      },
    ],
    [
      "is full",
      () => {
        const { db, page } = browser();
        db.failWrites = "error";
        return page();
      },
    ],
  ])("where storage %s, a first visitor gets an answer and the page still remembers it", async (_, create) => {
    const w = await beforeAndAfter();
    const rollback = create();
    expect((await checkCard({ ...w.options, rollback, fetch: w.stale() })).verdict.status).toBe("active");
    expect((await checkCard({ ...w.options, rollback })).verdict.status).toBe("withdrawn");
    expect((await checkCard({ ...w.options, rollback, fetch: w.stale() })).verdict).toEqual(no("rolled_back"));
  });

  it("where storage opens but cannot be read, the answer is unavailable: it may know of a newer head", async () => {
    const w = await beforeAndAfter();
    const { db, page } = browser();
    expect((await checkCard({ ...w.options, rollback: page() })).verdict.status).toBe("withdrawn");
    db.failReads = "error";
    const rollback = page();
    expect((await checkCard({ ...w.options, rollback, fetch: w.stale() })).verdict).toEqual(no("storage"));
    db.failReads = undefined;
    expect((await checkCard({ ...w.options, rollback, fetch: w.stale() })).verdict).toEqual(no("rolled_back"));
  });

  it("a mark made with a key that is no longer pinned does not hide a stored one", async () => {
    const w = await world();
    const { card } = await checkCard(w.options);
    const leaked = newSigner("leaked");
    const thief = setup();
    await thief.publisher({ signer: leaked }).bootstrap({ generation: 1000 });
    const forged = new Response(thief.r2.objects.get(HEAD_PATH)!.body as Uint8Array<ArrayBuffer>);
    let stored: readonly EdgeSeenHead[] = [];
    const rollback = { load: () => stored, save: (marks: readonly EdgeSeenHead[]) => void (stored = marks) };
    const fetchForged = (async (url: string, init: RequestInit) =>
      isHead(url) ? forged.clone() : w.options.fetch!(url, init)) as typeof fetch;
    await checkCard({ ...w.options, rollback, keys: pin(w.signer, leaked), fetch: fetchForged });
    expect(stored).toMatchObject([{ kid: "leaked", generation: 1000 }]);
    // Another tab, already without the leaked key, saw a newer head than this one gets.
    stored = [{ kid: w.signer.kid, generation: 2, ledgerEpoch: 1, ledgerSeq: 10, digest: "x" }];
    expect(await w.replay(card, { rollback })).toEqual(no("rolled_back"));
    expect((await checkCard({ ...w.options, rollback })).verdict).toEqual(no("rolled_back"));
  });

  describe("pages that share one storage", () => {
    const mark = (over: Partial<EdgeSeenHead> = {}): EdgeSeenHead => ({
      kid: "k",
      generation: 5,
      ledgerEpoch: 1,
      ledgerSeq: 50,
      digest: "five",
      ...over,
    });

    it("a page keeps the newer mark it read from another page, also when storage fails later", async () => {
      const w = await beforeAndAfter();
      const { db, page } = browser();
      const [a, b] = [page(), page()];
      const { card, verdict } = await checkCard({ ...w.options, rollback: a, fetch: w.stale() });
      expect(verdict.status).toBe("active");
      expect((await checkCard({ ...w.options, rollback: b })).verdict.status).toBe("withdrawn");
      expect(await w.replay(card, { rollback: a })).toEqual(no("rolled_back"));

      // The browser takes the database away, as it may do to a page in the background.
      db.failOpen = "error";
      for (const connection of db.connections) connection.onclose?.({});
      expect(await w.replay(card, { rollback: a })).toEqual(no("rolled_back"));
      expect((await checkCard({ ...w.options, rollback: a, fetch: w.stale() })).verdict).toEqual(no("rolled_back"));
    });

    it("a late save from one page does not lower what another page stored", async () => {
      const w = await beforeAndAfter();
      const { db, page, rollback: b } = browser();
      const inner = page();
      let release = () => {};
      const held = new Promise<void>((r) => (release = r));
      let saving = () => {};
      const started = new Promise<void>((r) => (saving = r));
      const a: EdgeRollbackStore = {
        load: () => inner.load(),
        save: async (marks) => {
          saving();
          await held;
          await inner.save(marks);
        },
      };
      const slow = checkCard({ ...w.options, rollback: a, fetch: w.stale() });
      await started;
      expect((await checkCard({ ...w.options, rollback: b })).verdict.status).toBe("withdrawn");
      release();
      expect((await slow).verdict).toEqual(no("rolled_back"));
      expect(db.stored()).toMatchObject([{ generation: 2 }]);
      // A page opened after both.
      expect((await checkCard({ ...w.options, rollback: page(), fetch: w.stale() })).verdict).toEqual(no("rolled_back"));
    });

    it.each([
      ["memory", () => memoryRollbackStore()],
      ["storage", () => browser().rollback],
    ])("a save to %s takes the higher of each number", async (_, create) => {
      const store = create();
      await store.save([mark()]);
      await store.save([mark({ generation: 4, ledgerSeq: 60, digest: "four" })]);
      expect(await store.load()).toEqual([mark({ ledgerSeq: 60 })]);
      await store.save([mark({ generation: 6, ledgerEpoch: 0, ledgerSeq: 1, digest: "six" })]);
      expect(await store.load()).toEqual([mark({ generation: 6, ledgerSeq: 60, digest: "six" })]);
      await store.save([mark({ generation: 6, digest: "other" })]);
      expect(await store.load()).toMatchObject([{ digest: "six" }]);
    });

    it("no list of marks shares an object with another one", async () => {
      const [a, b] = [mark(), mark({ kid: "b" })];
      const merged = mergeSeen([a], [b]);
      a.generation = b.generation = 0;
      expect(merged).toEqual([mark(), mark({ kid: "b" })]);

      const { db, rollback } = browser();
      for (const store of [memoryRollbackStore(), rollback]) {
        const given = mark();
        const saved = store.save([given]);
        given.generation = 0;
        await saved;
        // Up as well as down: a lower mark would be hidden by the one in the database.
        for (const generation of [0, 99]) {
          (await store.load())![0]!.generation = generation;
          expect(await store.load()).toEqual([mark()]);
        }
      }
      // The same when the answer comes from the memory of the page alone.
      db.failOpen = "error";
      for (const connection of db.connections) connection.onclose?.({});
      (await rollback.load())![0]!.generation = 0;
      expect(await rollback.load()).toEqual([mark()]);
    });

    it("the marks of two keys never mix", () => {
      const leaked = mark({ kid: "leaked", generation: 900, ledgerSeq: 900 });
      expect(mergeSeen([mark()], [leaked])).toEqual([mark(), leaked]);
      expect(mergeSeen([mark(), leaked], [mark({ ledgerSeq: 60 })])).toEqual([mark({ ledgerSeq: 60 }), leaked]);
    });

    it("a player that pins only the old key does not erase the mark of the new one", async () => {
      const w = await beforeAndAfter();
      const next = newSigner("next");
      const both = pin(w.signer, next);
      await w.publisher({ signer: next }).publish();
      const { rollback } = browser();
      expect((await checkCard({ ...w.options, rollback, keys: both })).verdict.status).toBe("withdrawn");
      // The old build, served an old copy of the head.
      await checkCard({ ...w.options, rollback, fetch: w.stale() });
      const { rollback: newPage } = browser();
      await newPage.save(await rollback.load());
      const later = await checkCard({ ...w.options, rollback: newPage, keys: both, fetch: w.stale() });
      expect(later.verdict).toEqual(no("rolled_back"));
    });

    it("a leaked key cannot lock a device out once it is no longer pinned", async () => {
      const w = await world();
      const leaked = newSigner("leaked");
      const { rollback } = browser();
      const both = pin(w.signer, leaked);
      expect((await checkCard({ ...w.options, rollback, keys: both })).verdict.status).toBe("active");
      const thief = setup();
      thief.ledger.current = snapshot({ seq: Number.MAX_SAFE_INTEGER });
      await thief.publisher({ signer: leaked }).bootstrap({ generation: 1 });
      const forged = thief.r2.objects.get(HEAD_PATH)!.body as Uint8Array<ArrayBuffer>;
      const attack = {
        ...w.options,
        rollback,
        keys: both,
        fetch: (async (url: string, init: RequestInit) =>
          isHead(url) ? new Response(forged) : w.options.fetch!(url, init)) as typeof fetch,
      };
      // Current or expired, it raises only the mark of its own key.
      await checkCard(attack);
      await checkCard({ ...attack, now: () => T0 + 700_000 });
      expect((await checkCard({ ...w.options, rollback, keys: both })).verdict).toEqual(no("rolled_back"));
      expect((await checkCard({ ...w.options, rollback })).verdict.status).toBe("active");
    });

    it.each<[string, unknown]>([
      ["nothing", null],
      ["one mark without a list", { generation: 1 }],
      ["a damaged mark", [{ generation: "high" }, null]],
    ])("a store that returns %s does not switch the protection off", async (_, value) => {
      const w = await beforeAndAfter();
      const rollback = { load: () => value as readonly EdgeSeenHead[], save: () => {} };
      expect((await checkCard({ ...w.options, rollback })).verdict.status).toBe("withdrawn");
      expect((await checkCard({ ...w.options, rollback, fetch: w.stale() })).verdict).toEqual(no("rolled_back"));
    });
  });

  it("refuses a signature of 63 bytes before it asks for any crypto", async () => {
    const w = await world();
    const jws = JSON.parse(Buffer.from(w.r2.objects.get(HEAD_PATH)!.body).toString());
    const signature = Buffer.from(jws.signature, "base64url").subarray(0, 63).toString("base64url");
    vi.stubGlobal("crypto", {});
    expect(await openEdgeHead(Buffer.from(JSON.stringify({ ...jws, signature })), w.keys)).toEqual({
      ok: false,
      reason: "bad_signature",
    });
  });

  it("keeps the newest generation when an asynchronous store is written in parallel", async () => {
    const w = await beforeAndAfter();
    let stored: readonly EdgeSeenHead[] = [];
    const tick = () => new Promise((r) => setTimeout(r, 2));
    const rollback = {
      load: async () => (await tick(), stored),
      save: async (marks: readonly EdgeSeenHead[]) => void (await tick(), (stored = marks)),
    };
    await Promise.all([
      checkCard({ ...w.options, rollback }),
      checkCard({ ...w.options, rollback, fetch: w.stale() }),
    ]);
    expect(stored).toMatchObject([{ generation: 2 }]);
  });

  it.each([
    ["unresolved_refs", { k: ["alpha"] }],
    ["unreadable_rows", { alpha: true }],
  ])("refuses a shard with a damaged %s", async (member, value) => {
    const shard = { v: 2, editions: {}, withdrawn_editions: [], unavailable_editions: [], withdrawn_refs: {} };
    const open = async (content: object) => {
      const bytes = Buffer.from(JSON.stringify(content));
      return verifyEdgeShard(bytes, createHash("sha256").update(bytes).digest("hex"));
    };
    expect(await open(shard)).toMatchObject({ ok: true });
    expect(await open({ ...shard, [member]: value })).toEqual({ ok: false, reason: "malformed" });
  });

  describe("works on its own copies, whatever the caller does to its objects", () => {
    it.each([
      ["Buffer", (text: string) => Buffer.from(text)],
      ["Uint8Array", (text: string) => new TextEncoder().encode(text)],
    ])("a shard in a %s that changes during the check", async (_, encode) => {
      const text = (ids: string[]) =>
        JSON.stringify({
          v: 2,
          editions: {},
          withdrawn_editions: ids,
          unavailable_editions: [],
          withdrawn_refs: {},
        });
      const bytes = encode(text(["alpha"]));
      const checking = verifyEdgeShard(bytes, createHash("sha256").update(bytes).digest("hex"));
      bytes.set(encode(text(["other"])));
      expect(await checking).toMatchObject({ ok: true, value: { withdrawn_editions: ["alpha"] } });
    });

    it("a head that changes during the check", async () => {
      const w = await world();
      const bytes = Buffer.from(w.r2.objects.get(HEAD_PATH)!.body);
      const checking = openEdgeHead(bytes, w.keys);
      bytes.fill(0);
      expect(await checking).toMatchObject({ ok: true, value: { head: { generation: 1 } } });
    });

    it.each([
      ["alpha", PREVIEW],
      ["alpha", copy("copy-1")],
      ["gift", personalized()],
    ])("the edition in a verdict: %s, %o", async (editionId, identity) => {
      const w = await world();
      const { verdict, card } = await checkCard({ ...w.options, editionId, identity });
      if (verdict.status !== "active") throw new Error(verdict.status);
      const signed = { ...verdict.edition };
      verdict.edition.bundle_url = "https://other.example.com/";
      expect(await w.replay(card, { identity })).toEqual({ status: "active", edition: signed });
    });

    it("options that are reused for the next scan", async () => {
      const w = await world();
      w.ledger.current = snapshot({ seq: 11, withdrawnCopies: [{ copyId: "copy-1", editionId: "alpha" }] });
      await w.publisher().publish();
      const identity = { ...copy("copy-1") } as Extract<EdgeIdentity, { kind: "physical_copy" }>;
      const options = { ...w.options, identity };
      const next = () => {
        identity.copyRef = refs.copyRef("copy-2");
        options.editionId = "beta";
      };
      const scan = checkCard(options);
      next();
      const { verdict, card } = await scan;
      expect(verdict).toEqual({ status: "withdrawn", scope: "copy" });
      expect(card?.editionId).toBe("alpha");

      identity.copyRef = refs.copyRef("copy-1");
      const replay = replayCard(card!, options);
      next();
      expect(await replay).toEqual({ status: "withdrawn", scope: "copy" });
    });

    // Both scans stop early. A complete one joins the marks again, and that alone makes new objects.
    it.each([
      ["saved", 1],
      ["loaded", 0],
    ])("marks that the store lowers after it %s them", async (_, heads) => {
      const w = await beforeAndAfter();
      let held: readonly EdgeSeenHead[] = [];
      const store = () => ({ load: () => held, save: (marks: readonly EdgeSeenHead[]) => void (held = marks) });
      let rollback = store();
      if (heads === 0) {
        expect((await checkCard({ ...w.options, rollback })).verdict.status).toBe("withdrawn");
        rollback = store();
      }
      let left = heads;
      const failing = (async (url: string, init: RequestInit) =>
        left-- > 0 ? w.options.fetch!(url, init) : new Response("", { status: 503 })) as typeof fetch;
      expect((await checkCard({ ...w.options, rollback, fetch: failing })).verdict).toEqual(no("network"));
      Object.assign(held[0]!, { generation: 0, ledgerSeq: 0 });
      expect((await checkCard({ ...w.options, rollback, fetch: w.stale() })).verdict).toEqual(no("rolled_back"));
    });
  });
});
