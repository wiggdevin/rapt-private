import { afterEach, describe, expect, it, vi } from "vitest";
import {
  checkCard,
  indexedDbRollbackStore,
  type EdgeRollbackStore,
  type EdgeSeenHead,
} from "../../src/edge/verifier.js";
import { FakeIndexedDb } from "./fake-indexeddb.js";
import { PREVIEW, setup, snapshot } from "./world.js";

const OLDER_KEY = "rapt.edge.seen.v2";
const mark = (generation: number, over: Partial<EdgeSeenHead> = {}): EdgeSeenHead => ({
  kid: "k",
  generation,
  ledgerEpoch: 1,
  ledgerSeq: generation * 10,
  digest: `head ${generation}`,
  ...over,
});

/** One browser profile: its two storages, and the pages opened in it. */
function browser() {
  const db = new FakeIndexedDb();
  const items = new Map<string, string>();
  const localStorage = {
    getItem: vi.fn((key: string) => items.get(key) ?? null),
    setItem: vi.fn((key: string, value: string) => void items.set(key, value)),
  };
  const page = (timeoutMs?: number) => indexedDbRollbackStore(db.factory, () => localStorage, timeoutMs);
  return { db, items, localStorage, page };
}

/**
 * The storage code of earlier builds, copied from their commits. What matters is how they write and what they make of a
 * value they do not know, so do not tidy this up.
 */
type OldStorage = Pick<Storage, "getItem" | "setItem">;
const isObject = (value: any): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isCount = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const isSeenHead = (value: any): value is EdgeSeenHead =>
  isObject(value) &&
  typeof value["kid"] === "string" &&
  typeof value["digest"] === "string" &&
  isCount(value["generation"]) &&
  isCount(value["ledgerEpoch"]) &&
  isCount(value["ledgerSeq"]);

/** 2a3fc50: one mark. A list is unknown to it. */
const oneMarkBuild = (storage: () => OldStorage, key = OLDER_KEY) => ({
  load: () => {
    try {
      const value: unknown = JSON.parse(storage().getItem(key) ?? "null");
      return isSeenHead(value) ? value : null;
    } catch {
      return null;
    }
  },
  save: (seen: EdgeSeenHead) => {
    try {
      storage().setItem(key, JSON.stringify(seen));
    } catch {
      // Blocked or full: the copy in memory still protects this page.
    }
  },
});

/** 3eccc4e: a list of marks. */
const listBuild = (storage: () => OldStorage, key = OLDER_KEY) => ({
  save: (marks: readonly EdgeSeenHead[]) => storage().setItem(key, JSON.stringify(marks)),
});

/** 01be626: one mark without a ledger position, from the time of Ed25519 keys. */
const firstBuild = (storage: () => OldStorage, key = OLDER_KEY) => ({
  save: ({ kid, generation, digest }: EdgeSeenHead) =>
    storage().setItem(key, JSON.stringify({ kid, generation, digest })),
});

const failure = (work: void | Promise<unknown> | readonly EdgeSeenHead[]) =>
  Promise.resolve(work).then(
    () => "no error",
    (error: unknown) => String(error),
  );

describe("the rollback store in IndexedDB", () => {
  afterEach(() => vi.useRealTimers());

  describe("pages that save at the same time", () => {
    it.each([
      ["the higher one first", [9, 8]],
      ["the lower one first", [8, 9]],
    ])("end with the highest mark: %s", async (_, [first, second]) => {
      const { db, page } = browser();
      await page().save([mark(7)]);
      const [a, b] = [page(), page()];
      await Promise.all([a.load(), b.load()]);
      db.log.length = 0;
      await Promise.all([a.save([mark(first!)]), b.save([mark(second!)])]);
      // They did overlap: the second began before the first had read anything.
      expect(db.log.slice(0, 2).map((line) => line.split(" ")[0])).toEqual(["begin", "begin"]);
      expect(db.stored()).toEqual([mark(9)]);
      expect(await page().load()).toEqual([mark(9)]);
    });

    it("read, merge and write in one transaction", async () => {
      const { db, page } = browser();
      const store = page();
      await store.save([mark(7)]);
      expect(db.log).toEqual(["begin 1", "read 1", "write 1", "commit 1"]);
    });

    it("write nothing when nothing went up", async () => {
      const { db, page } = browser();
      const store = page();
      await store.save([mark(7)]);
      await store.save([mark(6)]);
      await store.load();
      expect(db.log.filter((line) => line.startsWith("write"))).toEqual(["write 1"]);
    });

    it("keep the marks of every key, whichever of them a page knows", async () => {
      const { db, page } = browser();
      const other = mark(3, { kid: "other" });
      await Promise.all([page().save([mark(5)]), page().save([other])]);
      expect(db.stored()).toHaveLength(2);
      await page().save([mark(6)]);
      expect(db.stored()).toEqual(expect.arrayContaining([mark(6), other]));
    });
  });

  describe("marks of older builds", () => {
    it("are taken over, one mark or a list, and only upward", async () => {
      const { items, localStorage, page } = browser();
      oneMarkBuild(() => localStorage).save(mark(8));
      expect(await page().load()).toEqual([mark(8)]);
      await page().save([mark(9, { ledgerSeq: 1 })]);
      expect(await page().load()).toEqual([mark(9, { ledgerSeq: 80 })]);
      // An older tab goes on with an older head, and later with a newer one of another key.
      listBuild(() => localStorage).save([mark(4), mark(2, { kid: "other" })]);
      expect(await page().load()).toEqual([mark(9, { ledgerSeq: 80 }), mark(2, { kid: "other" })]);
      listBuild(() => localStorage).save([mark(12)]);
      expect(await page().load()).toEqual([mark(12), mark(2, { kid: "other" })]);
      expect(items.size).toBe(1);
    });

    it("are stored by the first load, so an older build that lowers its own mark later takes nothing away", async () => {
      const { db, localStorage, page } = browser();
      listBuild(() => localStorage).save([mark(9)]);
      await page().load();
      expect(db.stored()).toEqual([mark(9)]);
      oneMarkBuild(() => localStorage).save(mark(8));
      expect(await page().load()).toEqual([mark(9)]);
    });

    it("cannot replace the new records", async () => {
      const { db, localStorage, page } = browser();
      await page().save([mark(9)]);
      const old = oneMarkBuild(() => localStorage);
      expect(old.load()).toBeNull();
      old.save(mark(8));
      expect(old.load()).toEqual(mark(8));
      expect(await page().load()).toEqual([mark(9)]);
      expect(db.stored()).toEqual([mark(9)]);
    });

    it("stay as they are in the old place", async () => {
      const { items, localStorage, page } = browser();
      oneMarkBuild(() => localStorage).save(mark(8));
      const before = items.get(OLDER_KEY);
      localStorage.setItem.mockClear();
      const store = page();
      await store.load();
      await store.save([mark(9)]);
      expect(localStorage.setItem).not.toHaveBeenCalled();
      expect(items.get(OLDER_KEY)).toBe(before);
    });

    it("count for nothing without a ledger position, or when they are damaged", async () => {
      const { items, localStorage, page } = browser();
      firstBuild(() => localStorage).save(mark(8));
      expect(await page().load()).toEqual([]);
      for (const value of ["{", "null", "5", '[null,{"kid":"k"}]', JSON.stringify(mark(-1))]) {
        items.set(OLDER_KEY, value);
        expect(await page().load()).toEqual([]);
      }
    });

    it("protect also where there is no IndexedDB", async () => {
      const { db, localStorage, page } = browser();
      db.failOpen = "error";
      oneMarkBuild(() => localStorage).save(mark(8));
      expect(await page().load()).toEqual([mark(8)]);
    });
  });

  describe("a read that fails", () => {
    it.each(["error", "hang"] as const)("stops the save, although a write would work: %s", async (kind) => {
      const { db, page } = browser();
      await page().save([mark(9)]);
      const store = page(20);
      db.failReads = kind;
      db.log.length = 0;
      expect(await failure(store.save([mark(8)]))).toContain("rollback store failed");
      expect(await failure(store.load())).toContain("rollback store failed");
      expect(db.log.filter((line) => line.startsWith("commit"))).toEqual([]);
      expect(db.stored()).toEqual([mark(9)]);
    });

    it("does not count as missing storage when the database does not open any more", async () => {
      const { db, page } = browser();
      await page().save([mark(9)]);
      const store = page();
      db.failReads = "error";
      expect(await failure(store.load())).toContain("rollback store failed");
      db.failOpen = "error";
      expect(await failure(store.load())).toContain("rollback store failed");
      db.failOpen = db.failReads = undefined;
      expect(await store.load()).toEqual([mark(9)]);
      db.failOpen = "error";
      for (const connection of db.connections) connection.onclose?.({});
      expect(await store.load()).toEqual([mark(9)]);
    });

    it("leaves the page its highest marks, and the next save writes them", async () => {
      const { db, page } = browser();
      const w = setup();
      await w.publisher().bootstrap({ generation: 7 });
      const old = await w.cdn("https://edge.example.com/v2/head.json");
      const store = page();
      const scan = (over: { fetch?: typeof fetch } = {}) =>
        checkCard({
          baseUrl: "https://edge.example.com",
          editionId: "alpha",
          identity: PREVIEW,
          keys: w.keys,
          rollback: store,
          now: w.clock.now,
          elapsedMs: () => 0,
          fetch: w.cdn,
          ...over,
        }).then((result) => result.verdict);
      expect(await scan()).toMatchObject({ status: "active" });

      w.ledger.current = snapshot({ seq: 11, withdrawnEditionIds: ["alpha"] });
      await w.publisher().publish();
      // Reads work until the new head has arrived.
      const failing = (async (...request: Parameters<typeof fetch>) => {
        db.failReads = "error";
        return w.cdn(...request);
      }) as typeof fetch;
      expect(await scan({ fetch: failing })).toEqual({ status: "unavailable", reason: "storage" });
      expect(db.stored()).toMatchObject([{ generation: 7 }]);

      db.failReads = undefined;
      const stale = (async (...request: Parameters<typeof fetch>) =>
        String(request[0]).includes("head.json") ? old.clone() : w.cdn(...request)) as typeof fetch;
      expect(await scan({ fetch: stale })).toEqual({ status: "unavailable", reason: "rolled_back" });
      expect(await scan()).toEqual({ status: "withdrawn", scope: "edition" });
      expect(db.stored()).toMatchObject([{ generation: 8 }]);
    });

    it("gets a second try on a new connection, because phones drop old ones", async () => {
      const { db, page } = browser();
      const store = page();
      await store.save([mark(9)]);
      db.connections[0]!.close();
      expect(await store.load()).toEqual([mark(9)]);
      expect(db.opened).toBe(2);
    });
  });

  describe("a first visit without storage", () => {
    const missing: Array<[string, () => EdgeRollbackStore]> = [
      [
        "there is no IndexedDB",
        () =>
          indexedDbRollbackStore(
            () => undefined as unknown as IDBFactory,
            () => ({ getItem: () => null }),
          ),
      ],
      [
        "reading its name throws",
        () =>
          indexedDbRollbackStore(
            () => {
              throw new DOMException("Blocked", "SecurityError");
            },
            () => {
              throw new DOMException("Blocked", "SecurityError");
            },
          ),
      ],
      [
        "open throws",
        () =>
          indexedDbRollbackStore(
            () => ({
              open: () => {
                throw new DOMException("Blocked", "SecurityError");
              },
            }),
            () => ({ getItem: () => null }),
          ),
      ],
    ];
    it.each(missing)("starts empty where %s", async (_, create) => {
      const store = create();
      expect(await store.load()).toEqual([]);
      expect(await failure(store.save([mark(1)]))).toBe("no error");
    });

    it("waits for an open that never answers once, not on every call", async () => {
      const { db, page } = browser();
      db.failOpen = "hang";
      const timer = vi.spyOn(globalThis, "setTimeout");
      const waited = () => timer.mock.calls.splice(0).map(([, ms]) => ms);
      try {
        const store = page(20);
        expect(await store.load()).toEqual([]);
        expect(waited()).toEqual([20]);
        await store.save([mark(1)]);
        expect(waited()).toEqual([0]);
        expect(db.opened).toBe(1);
        // It did open in the end. From here on the page uses it.
        db.letOpen();
        await vi.waitFor(async () => {
          await store.save([mark(2)]);
          expect(db.stored()).toEqual([mark(2)]);
        });
        // A later open gets the full time again.
        db.connections[0]!.onclose?.({});
        waited();
        expect(await store.load()).toEqual([mark(2)]);
        expect(waited()[0]).toBe(20);
      } finally {
        timer.mockRestore();
      }
    });
  });

  describe("a mark that turns up during a save", () => {
    /** Generation 7 plays. Generation 8 withdraws the edition, and only `meanwhile` knows it. */
    async function scanDuringSave(
      meanwhile: (b: ReturnType<typeof browser>, newer: readonly EdgeSeenHead[]) => Promise<void>,
      afterwards: (b: ReturnType<typeof browser>) => void,
    ) {
      const w = setup();
      await w.publisher().bootstrap({ generation: 7 });
      const old = await w.cdn("https://edge.example.com/v2/head.json");
      const scan = (rollback: EdgeRollbackStore, fetch: typeof globalThis.fetch) =>
        checkCard({
          baseUrl: "https://edge.example.com",
          editionId: "alpha",
          identity: PREVIEW,
          keys: w.keys,
          rollback,
          now: w.clock.now,
          elapsedMs: () => 0,
          fetch,
        }).then((result) => result.verdict);
      w.ledger.current = snapshot({ seq: 11, withdrawnEditionIds: ["alpha"] });
      await w.publisher().publish();
      const elsewhere = browser().page();
      expect(await scan(elsewhere, w.cdn as typeof fetch)).toEqual({ status: "withdrawn", scope: "edition" });

      const b = browser();
      const inner = b.page();
      let saves = 0;
      const store: EdgeRollbackStore = {
        load: () => inner.load(),
        save: async (marks) => {
          if (saves++ > 0) return inner.save(marks);
          await meanwhile(b, (await elsewhere.load()) ?? []);
          await inner.save(marks);
          afterwards(b);
        },
      };
      const stale = (async (...request: Parameters<typeof fetch>) =>
        String(request[0]).includes("head.json") ? old.clone() : w.cdn(...request)) as typeof fetch;
      const verdict = await scan(store, stale);
      expect(saves).toBeGreaterThan(0);
      return verdict;
    }

    it("from another tab counts, also when the database is gone right after it", async () => {
      const verdict = await scanDuringSave(
        async (b, newer) => void (await b.page().save(newer)),
        ({ db }) => {
          db.failOpen = "error";
          for (const connection of db.connections) connection.onclose?.({});
        },
      );
      expect(verdict).toEqual({ status: "unavailable", reason: "rolled_back" });
    });

    it("from an older build counts, also when the database is full and that build lowers it again", async () => {
      const verdict = await scanDuringSave(
        async ({ db, localStorage }, newer) => {
          db.failWrites = "error";
          listBuild(() => localStorage).save(newer);
        },
        ({ items }) => items.clear(),
      );
      expect(verdict).toEqual({ status: "unavailable", reason: "rolled_back" });
    });

    it("from an older build counts, also when that save could not read the database", async () => {
      const { db, items, localStorage, page } = browser();
      const store = page();
      await store.save([mark(7)]);
      listBuild(() => localStorage).save([mark(9)]);
      db.failReads = "error";
      expect(await failure(store.save([mark(8)]))).toContain("rollback store failed");
      items.clear();
      db.failReads = undefined;
      expect(await store.load()).toEqual([mark(9)]);
      expect(db.stored()).toEqual([mark(9)]);
    });
  });

  it.each(["error", "hang"] as const)("a write that fails (%s) does not hide what was read", async (kind) => {
    const { db, page } = browser();
    await page().save([mark(9)]);
    db.failWrites = kind;
    const store = page(20);
    expect(await failure(store.save([mark(8)]))).toBe("no error");
    expect(await store.load()).toEqual([mark(9)]);
    // What it was given counts too, for as long as the page lives.
    expect(await failure(store.save([mark(10)]))).toBe("no error");
    expect(await store.load()).toEqual([mark(10)]);
    expect(await page().load()).toEqual([mark(9)]);
  });

  it("makes way when another page deletes or upgrades the database, and keeps its marks", async () => {
    const { db, page } = browser();
    const store = page();
    await store.save([mark(9)]);
    (db.connections[0] as unknown as { onversionchange(event: unknown): void }).onversionchange({});
    db.databases.clear();
    expect(await store.load()).toEqual([mark(9)]);
    expect(db.opened).toBe(2);
  });
});
