import { inspect } from "node:util";
import { beforeEach, describe, expect, it } from "vitest";
import { isFinalKeyOf } from "../../src/deletion/keys.js";
import { InMemoryDeletionStore } from "../../src/deletion/memory.js";
import { loadMediaBucket } from "../../src/edge/config.js";
import {
  MEDIA_LINK_MAX_SECONDS,
  MEDIA_LINK_MIN_SECONDS,
  mediaLinkScope,
  MediaLinkSigner,
  signMediaLinkUnchecked,
  type MediaLinkRequest,
  type MediaLinkSignerOptions,
  type MediaLinkUse,
} from "../../src/edge/media-links.js";
import { R2ObjectStore } from "../../src/edge/r2.js";
import { ACCOUNT, Clock, CREDENTIALS, FakeR2 } from "./support.js";

const BUCKET = "media-test";
const LOCATION = { accountId: ACCOUNT, bucket: BUCKET, credentials: CREDENTIALS };
const DRILL = { ...LOCATION, keyPrefix: "drills/42/" };
const SCOPE = `${ACCOUNT}.r2.cloudflarestorage.com/${BUCKET}/orders/`;
const HOUR_MS = 3_600_000;
const HORIZON_MS = 1_660_000;
const FILE = `/${BUCKET}/orders/ord-1/final.mp4`;
const PLAY = { orderId: "ord-1", filename: "final.mp4" };
const PRINT = { ...PLAY, use: "print" } as const;

/** The rule that the coordinator applies to `artwork_url`, written out here because it is in another repository. */
function coordinatorPermits(allowed: string, link: string): boolean {
  const asset = new URL(link);
  if (asset.protocol !== "https:" || asset.username || asset.password || /%(?:2f|5c|25)/i.test(asset.pathname)) {
    return false;
  }
  return allowed.split(",").some((entry) => {
    const rule = entry.trim();
    const slash = rule.indexOf("/");
    if (slash <= 0 || rule.slice(0, slash).toLowerCase() !== asset.host) return false;
    const prefix = rule.slice(slash).replace(/\/+$/, "");
    return prefix !== "" && asset.pathname.startsWith(`${prefix}/`) && asset.pathname.length > prefix.length + 1;
  });
}

/** What was thrown. Everything in it can be read by a logger: hidden fields, getters, the cause and the stack too. */
async function thrownBy(run: () => unknown): Promise<Error> {
  try {
    await run();
  } catch (error) {
    expect(error).toBeInstanceOf(Error);
    return error as Error;
  }
  throw new Error("Nothing was thrown");
}

/** No part of a link or of the credentials, and no field besides the usual ones and the refusal code. */
function expectNothingPrivate(error: Error): void {
  const text = inspect(error, { depth: 9, showHidden: true, getters: true }) + JSON.stringify(error) + String(error);
  for (const secret of [CREDENTIALS.accessKeyId, CREDENTIALS.secretAccessKey, ACCOUNT, BUCKET, "X-Amz", "https://"]) {
    expect(text).not.toContain(secret);
  }
  const fields = Reflect.ownKeys(error).filter((key) => !["stack", "message", "name", "code"].includes(String(key)));
  expect(fields).toEqual([]);
}

describe("links to private media", () => {
  let clock: Clock;
  let r2: FakeR2;
  let orders: InMemoryDeletionStore;
  let signer: MediaLinkSigner;

  const newSigner = (over: Partial<MediaLinkSignerOptions> = {}) =>
    new MediaLinkSigner({ ...LOCATION, orders, allowedHosts: [SCOPE], now: clock.now, ...over });
  const store = (path: string, text = path) =>
    r2.objects.set(path, { body: new TextEncoder().encode(text), etag: '"x"', headers: {} });
  /** The status, and what came back: the file, or the store's error code. */
  const open = async (url: string, method = "GET") => {
    const res = await r2.fetch(url, { method });
    const text = await res.text();
    return [res.status, /<Code>(.*)<\/Code>/.exec(text)?.[1] ?? text];
  };

  beforeEach(async () => {
    clock = new Clock();
    r2 = new FakeR2(clock);
    orders = new InMemoryDeletionStore(() => new Date(clock.ms));
    await orders.createActiveOrder("ord-1");
    signer = newSigner();
    store(FILE, "the film");
  });

  it("reads the one file it was made for, as often as wanted", async () => {
    const link = await signer.sign(PLAY);
    expect(link.method).toBe("GET");
    expect(await open(link.url)).toEqual([200, "the film"]);
    expect(await open(link.url)).toEqual([200, "the film"]);
  });

  it("makes the same link again for the time it was signed, and never one that lasts longer", async () => {
    const print = { orderId: "ord-1", filename: "final.mp4", use: "print" as const };
    const at = clock.ms = Math.floor(clock.ms / 1000) * 1000 + 999;
    const first = await signer.sign(print);
    clock.ms += 20 * 3600_000;
    expect(await signer.sign(print, at)).toEqual(first);
    expect((await signer.sign(print)).url).not.toBe(first.url);
    const end = Math.floor(at / 1000) * 1000 + 48 * 3600_000; // the signed time has no fraction
    clock.ms = end - 1;
    expect(await signer.sign(print, at)).toEqual(first);
    for (const wrong of [at - 1000, clock.ms + 1, NaN, at + 0.5]) {
      await expect(signer.sign(print, wrong)).rejects.toMatchObject({ code: "invalid_expiry" });
    }
    clock.ms = end;
    await expect(signer.sign(print, at)).rejects.toMatchObject({ code: "invalid_expiry" });
  });

  it.each<[string, (url: string) => string]>([
    ["another file of the order", (u) => u.replace("final.mp4", "other.mp4")],
    ["the same file of another order", (u) => u.replace("/ord-1/", "/ord-2/")],
    ["an upload", (u) => u.replace("/orders/", "/staging/")],
    ["another bucket", (u) => u.replace(`/${BUCKET}/`, "/other-bucket/")],
    ["a list of the bucket", (u) => u.replace(FILE, `/${BUCKET}`)],
    ["a list of the order", (u) => `${u.replace(FILE, `/${BUCKET}`)}&list-type=2&prefix=orders%2Ford-1%2F`],
    ["a later expiry", (u) => u.replace("X-Amz-Expires=300", "X-Amz-Expires=9999")],
    ["a later signing time", (u) => u.replace(/X-Amz-Date=\d{8}/, "X-Amz-Date=20270111")],
    ["another query", (u) => `${u}&response-content-type=text%2Fhtml`],
  ])("cannot be changed to %s", async (_name, change) => {
    for (const path of ["orders/ord-1/other.mp4", "orders/ord-2/final.mp4", "staging/ord-1/final.mp4"]) {
      store(`/${BUCKET}/${path}`);
    }
    store("/other-bucket/orders/ord-1/final.mp4");
    store(`/${BUCKET}`);
    const { url } = await signer.sign(PLAY);
    expect(change(url)).not.toBe(url);
    expect(await open(change(url))).toEqual([403, "SignatureDoesNotMatch"]);
  });

  it.each(["PUT", "DELETE", "HEAD", "POST"])("cannot be used for %s", async (method) => {
    const { url } = await signer.sign(PLAY);
    expect((await open(url, method))[0]).toBe(403);
    expect(r2.text(FILE)).toBe("the film");
  });

  it.each<[MediaLinkUse, number, number]>([
    ["playback", 1, 300],
    ["print", 136_800, 172_800],
  ])("a %s link lives for %i to %i seconds", async (use, min, max) => {
    clock.ms += 999;
    const signedAt = clock.ms - 999;
    const longest = await signer.sign({ ...PLAY, use });
    expect(longest.expiresAtMs).toBe(signedAt + max * 1000);
    expect(await signer.sign({ ...PLAY, use, expiresInSeconds: max })).toEqual(longest);
    const short = await signer.sign({ ...PLAY, use, expiresInSeconds: min });
    expect(short.expiresAtMs).toBe(signedAt + min * 1000);
    const refused = [max + 1, min - 1, 0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "60", null] as never[];
    for (const expiresInSeconds of refused) {
      await expect(signer.sign({ ...PLAY, use, expiresInSeconds })).rejects.toMatchObject({ code: "invalid_expiry" });
      expect(() => signMediaLinkUnchecked(DRILL, { ...PLAY, use, expiresInSeconds }, clock.ms)).toThrow(/invalid_expiry/);
    }
    clock.ms = short.expiresAtMs;
    expect(await open(short.url)).toEqual([403, "ExpiredRequest"]);
    clock.ms = longest.expiresAtMs - 1;
    expect((await open(longest.url))[0]).toBe(200);
    clock.ms += 1;
    expect(await open(longest.url)).toEqual([403, "ExpiredRequest"]);
  });

  it("is a playback link unless print is asked for by name", async () => {
    expect(await signer.sign(PLAY)).toEqual(await signer.sign({ ...PLAY, use: "playback" }));
    expect((await signer.sign({ ...PLAY, use: undefined })).expiresAtMs).toBe(clock.ms + 300_000);
    // Neither a number nor another option reaches the longer limit.
    for (const over of [{}, { use: "Print" }, { print: true }, { kind: "print" }, { maxSeconds: 172_800 }]) {
      await expect(signer.sign({ ...PLAY, ...(over as object), expiresInSeconds: 301 })).rejects.toThrow(/refused/);
    }
  });

  it.each([[["print"]], [[["print"]]], [new String("print")], [{ toString: (): string => "print" }], [["playback"]]])(
    "takes the use as plain text only, not %o",
    async (use) => {
      const request = { ...PLAY, use: use as never };
      await expect(signer.sign(request)).rejects.toMatchObject({ code: "invalid_use" });
      expect(() => signMediaLinkUnchecked(DRILL, request, clock.ms)).toThrow(/invalid_use/);
    },
  );

  it("the shortest print link outlasts every retry of the coordinator's queue and its 24 hours", async () => {
    // Its settings, from src/queue/postgres.ts there: 20 retries, from 2 s doubling to 1 h with jitter up to twice that,
    // and 300 s for each of the 21 tries.
    const waits = Array.from({ length: 20 }, (_, retry) => Math.min(3600, 4 * 2 ** retry));
    const longestWait = waits.reduce((sum, wait) => sum + wait, 0) + 21 * 300;
    clock.ms += 999;
    const { expiresAtMs } = await signer.sign({ ...PRINT, expiresInSeconds: MEDIA_LINK_MIN_SECONDS.print });
    expect(expiresAtMs - (clock.ms + longestWait * 1000)).toBeGreaterThanOrEqual(24 * HOUR_MS);
  });

  it("a print link still has the coordinator's 24 hours after the longest wait, at both of its checks", async () => {
    // The signed time drops a fraction of a second, so the wait may take a second less than a day.
    for (const fraction of [0, 1, 999]) {
      clock.ms += fraction;
      const signedAt = clock.ms;
      const { url, expiresAtMs } = await signer.sign(PRINT);
      const left = (waitedMs: number) => expiresAtMs - (signedAt + waitedMs);
      expect(left(0)).toBeGreaterThan(24 * HOUR_MS);
      expect(left(24 * HOUR_MS - 1000)).toBeGreaterThanOrEqual(24 * HOUR_MS);
      expect(left(24 * HOUR_MS + 1)).toBeLessThan(24 * HOUR_MS);
      clock.ms = signedAt + 48 * HOUR_MS - 1000;
      expect((await open(url))[0]).toBe(200);
      clock.ms = signedAt - fraction;
    }
  });

  it("counts the life from before the order was read", async () => {
    const start = clock.ms;
    const slow = newSigner({
      orders: {
        getOrder: async (id) => {
          clock.ms += 30_000;
          return orders.getOrder(id);
        },
      },
    });
    expect((await slow.sign(PLAY)).expiresAtMs).toBe(start + 300_000);
  });

  it.each([
    [{ orderId: "../ord-1" }, "invalid_order_id"],
    [{ orderId: "ord-1/x" }, "invalid_order_id"],
    [{ orderId: "" }, "invalid_order_id"],
    [{ orderId: ["ord-1"] }, "invalid_order_id"],
    [{ filename: "../ord-2/final.mp4" }, "invalid_filename"],
    [{ filename: "a/b" }, "invalid_filename"],
    [{ filename: "a%2fb" }, "invalid_filename"],
    [{ filename: ".." }, "invalid_filename"],
    [{ filename: "" }, "invalid_filename"],
    [{ use: "archive" }, "invalid_use"],
    [{ use: "constructor" }, "invalid_use"],
    [{ use: null }, "invalid_use"],
    [{ orderId: "ord-9" }, "order_not_found"],
  ])("refuses %o", async (over, code) => {
    const refused = signer.sign({ ...PLAY, ...(over as object) });
    await expect(refused).rejects.toMatchObject({ code, message: `Media link refused: ${code}` });
  });

  describe("reads the order before and after signing", () => {
    const ACTIVE = "ACTIVE";
    /** A signer whose store gives one answer per read, and that counts how often the secret was used. */
    const scripted = (...answers: unknown[]) => {
      const seen = { reads: 0, signatures: 0, signaturesAtRead: [] as number[] };
      const signed = newSigner({
        credentials: {
          accessKeyId: CREDENTIALS.accessKeyId,
          get secretAccessKey() {
            seen.signatures += 1;
            return CREDENTIALS.secretAccessKey;
          },
        },
        orders: {
          getOrder: async (id) => {
            seen.signaturesAtRead.push(seen.signatures);
            const answer = answers[seen.reads++];
            if (answer instanceof Error) throw answer;
            const order = await orders.getOrder(id);
            return answer && order ? { ...order, deletionState: answer as "ACTIVE" } : null;
          },
        },
      });
      return { seen, run: () => signed.sign(PRINT) };
    };

    it("signs once, between the two reads", async () => {
      const { seen, run } = scripted(ACTIVE, ACTIVE);
      expect(await open((await run()).url)).toEqual([200, "the film"]);
      expect(seen).toEqual({ reads: 2, signatures: 1, signaturesAtRead: [0, 1] });
    });

    /** Whatever is not exactly ACTIVE is refused, also what no store should say. */
    const refusals: Array<[state: unknown, code: string]> = [
      ["DELETING", "order_not_active"],
      ["DELETED", "order_not_active"],
      ["PENDING", "order_not_active"],
      ["active", "order_not_active"],
      [["ACTIVE"], "order_not_active"],
      [null, "order_not_found"],
    ];

    it.each(refusals)("computes no signature when the first read says %j", async (state, code) => {
      const { seen, run } = scripted(state, ACTIVE);
      const error = await thrownBy(run);
      expect(error).toMatchObject({ code });
      expect(seen).toMatchObject({ reads: 1, signatures: 0 });
      expectNothingPrivate(error);
    });

    it.each(refusals)("withholds the signed link when the second read says %j", async (state, code) => {
      const { seen, run } = scripted(ACTIVE, state);
      const error = await thrownBy(run);
      expect(error).toMatchObject({ code, message: `Media link refused: ${code}` });
      expect(seen).toMatchObject({ reads: 2, signatures: 1 });
      expectNothingPrivate(error);
    });

    it.each([0, 1])("passes on nothing of a store error at read %i", async (failing) => {
      const adapter = Object.assign(new Error("connect postgres://app:hunter2@db"), { detail: "jo@example.com" });
      const answers: unknown[] = [ACTIVE, ACTIVE];
      answers[failing] = adapter;
      const error = await thrownBy(scripted(...answers).run);
      expect(error.message).toBe("The order store could not be read");
      expect(error).not.toHaveProperty("code");
      expect(error).not.toHaveProperty("cause");
      expect(inspect(error, { depth: 9, showHidden: true })).not.toMatch(/postgres|hunter2|jo@example/);
      expectNothingPrivate(error);
    });
  });

  it.each([
    [{ orderId: "../x" }, "invalid_order_id"],
    [{ filename: "../x" }, "invalid_filename"],
    [{ use: "archive" }, "invalid_use"],
    [{ expiresInSeconds: 0 }, "invalid_expiry"],
  ])("a refusal of %o shows only its code, from both functions", async (over, code) => {
    const request = { ...PLAY, ...(over as object) };
    for (const run of [() => signer.sign(request), () => signMediaLinkUnchecked(DRILL, request, clock.ms)]) {
      const error = await thrownBy(run);
      expect(error.message).toBe(`Media link refused: ${code}`);
      expectNothingPrivate(error);
    }
  });

  describe("when the order is deleted", () => {
    it("signs no new link from the start of the deletion, for any use", async () => {
      await orders.beginDeletion({ orderId: "ord-1", horizonMs: HORIZON_MS });
      for (const request of [PLAY, PRINT]) {
        await expect(signer.sign(request)).rejects.toMatchObject({ code: "order_not_active" });
      }
      const deleted = newSigner({
        orders: {
          getOrder: async (id) => {
            const order = await orders.getOrder(id);
            return order && { ...order, deletionState: "DELETED" };
          },
        },
      });
      await expect(deleted.sign(PLAY)).rejects.toMatchObject({ code: "order_not_active" });
    });

    it.each([{ ...PLAY, use: "playback" } as const, PRINT])("an earlier $use link works until the file is gone", async (request) => {
      const { url } = await signer.sign(request);
      await orders.beginDeletion({ orderId: "ord-1", horizonMs: HORIZON_MS });
      // No link can be taken back. Only the removal of the file ends it before its expiry.
      expect(await open(url)).toEqual([200, "the film"]);
      r2.objects.delete(FILE);
      expect(await open(url)).toEqual([404, "NoSuchKey"]);
    });

    it("an earlier link reads whatever is written under the same key before it expires", async () => {
      const { url, expiresAtMs } = await signer.sign(PRINT);
      r2.objects.delete(FILE);
      store(FILE, "written again");
      expect(await open(url)).toEqual([200, "written again"]);
      clock.ms = expiresAtMs;
      expect(await open(url)).toEqual([403, "ExpiredRequest"]);
    });
  });

  describe("allowed hosts", () => {
    it("the scope is an entry with which the coordinator accepts the links", async () => {
      expect(mediaLinkScope(LOCATION)).toBe(SCOPE);
      const { url } = await signer.sign(PRINT);
      expect(new URL(url).pathname).toBe(FILE);
      // The place that the deletion sweeps.
      expect(isFinalKeyOf(FILE.slice(`/${BUCKET}/`.length), "ord-1")).toBe(true);
      expect(coordinatorPermits(`cdn.example.com/print/, ${SCOPE}`, url)).toBe(true);
      expect(coordinatorPermits(new URL(url).host, url)).toBe(false);
      expect(coordinatorPermits(SCOPE, url.replace("/orders/", "/staging/"))).toBe(false);
      expect(coordinatorPermits(SCOPE, url.replace(ACCOUNT, "someoneelse"))).toBe(false);
    });

    it.each([[SCOPE], [` ${SCOPE} `], [SCOPE.slice(0, -1)], [SCOPE.replace(ACCOUNT, ACCOUNT.toUpperCase())]])(
      "accepts its own scope as %j, also next to others",
      (entry) => {
        expect(() => newSigner({ allowedHosts: ["cdn.example.com/print/", entry] })).not.toThrow();
      },
    );

    it.each([
      ["nothing", []],
      ["the host alone", [`${ACCOUNT}.r2.cloudflarestorage.com`]],
      ["the whole bucket", [SCOPE.replace("orders/", "")]],
      ["uploads", [SCOPE.replace("orders/", "staging/")]],
      ["one order", [`${SCOPE}ord-1/`]],
      ["another bucket", [SCOPE.replace(BUCKET, "other-bucket")]],
      ["the bucket in upper case", [SCOPE.replace(BUCKET, BUCKET.toUpperCase())]],
      ["another account", [SCOPE.replace(ACCOUNT, "someoneelse")]],
      ["the scope inside another host", [`cdn.example.com/${SCOPE}`]],
    ])("makes no signer when only %s is allowed, and shows no value", (_name, allowedHosts) => {
      expect(() => newSigner({ allowedHosts })).toThrow(
        /^allowedHosts has no entry for exactly the finished files of this media bucket$/,
      );
    });

    it("refuses an account id or a bucket name that would change the address", () => {
      expect(() => newSigner({ accountId: "evil.example.com/" })).toThrow(/CLOUDFLARE_ACCOUNT_ID/);
      expect(() => newSigner({ bucket: "../edge" })).toThrow(/bucket name/);
    });
  });

  it("signs for a drill under its own folder, with the same limits and without asking for an order", async () => {
    store(`/${BUCKET}/drills/42/orders/ord-9/print.png`, "the artwork");
    const request = { orderId: "ord-9", filename: "print.png", use: "print" } as const;
    const link = signMediaLinkUnchecked(DRILL, request, clock.ms);
    expect(await open(link.url)).toEqual([200, "the artwork"]);
    expect(link.expiresAtMs).toBe(clock.ms + 48 * HOUR_MS);
    expect(coordinatorPermits(mediaLinkScope(DRILL), link.url)).toBe(true);
    expect(coordinatorPermits(SCOPE, link.url)).toBe(false);
    const unnamed = { ...request, use: undefined, expiresInSeconds: 301 };
    expect(() => signMediaLinkUnchecked(DRILL, unnamed, clock.ms)).toThrow(/invalid_expiry/);
    for (const keyPrefix of ["drills/42", "/drills/", "../", "a//", "%2e/", "", undefined as never]) {
      expect(() => signMediaLinkUnchecked({ ...DRILL, keyPrefix }, request, clock.ms)).toThrow(/key prefix/);
    }
  });

  describe("signs only what it has checked", () => {
    /** Gives `first` once and `later` after that, and counts. */
    const changing = <T extends object>(first: T, later: T) => {
      const reads: Record<string, number> = {};
      const target = { ...first };
      for (const key of Object.keys(first) as Array<keyof T & string>) {
        reads[key] = 0;
        Object.defineProperty(target, key, { enumerable: true, get: () => (reads[key]!++ === 0 ? first : later)[key] });
      }
      return { target, reads };
    };

    it("reads each field of a request once", async () => {
      const first = { ...PLAY, use: "playback", expiresInSeconds: 60 } as const;
      const later = { orderId: "ord-2", filename: "other.mp4", use: "print", expiresInSeconds: 172_800 } as const;
      await orders.createActiveOrder("ord-2");
      const once = { orderId: 1, filename: 1, use: 1, expiresInSeconds: 1 };
      const checked = changing<MediaLinkRequest>(first, later);
      expect(await signer.sign(checked.target)).toEqual(await signer.sign(first));
      expect(checked.reads).toEqual(once);
      const unchecked = changing<MediaLinkRequest>(first, later);
      expect(signMediaLinkUnchecked(DRILL, unchecked.target, clock.ms)).toEqual(
        signMediaLinkUnchecked(DRILL, first, clock.ms),
      );
      expect(unchecked.reads).toEqual(once);
    });

    it("reads each part of the place once", async () => {
      const first = { accountId: ACCOUNT, bucket: BUCKET, keyPrefix: "drills/42/" };
      const later = { accountId: "someoneelse", bucket: "other-bucket", keyPrefix: "staging/" };
      const wanted = signMediaLinkUnchecked(DRILL, PLAY, clock.ms);
      const drill = Object.assign(changing(first, later).target, { credentials: CREDENTIALS });
      expect(signMediaLinkUnchecked(drill, PLAY, clock.ms)).toEqual(wanted);
      const options = Object.assign(changing(first, later).target, {
        credentials: CREDENTIALS,
        orders,
        allowedHosts: [mediaLinkScope(DRILL)],
        now: clock.now,
      });
      expect(await new MediaLinkSigner(options).sign(PLAY)).toEqual(wanted);
    });

    it.each<[string, Partial<MediaLinkSignerOptions>]>([
      ["account", { accountId: "someoneelse" }],
      ["bucket", { bucket: "other-bucket" }],
      ["key prefix", { keyPrefix: "staging/" }],
      ["credentials", { credentials: { accessKeyId: "other", secretAccessKey: "other" } }],
      ["order store", { orders: { getOrder: async () => null } }],
      ["clock", { now: () => 0 }],
    ])("a signer keeps its %s when the caller changes the options later", async (_name, change) => {
      const options: MediaLinkSignerOptions = { ...LOCATION, orders, allowedHosts: [SCOPE], now: clock.now };
      const made = new MediaLinkSigner(options);
      Object.assign(options, change);
      expect(await made.sign(PLAY)).toEqual(await signer.sign(PLAY));
    });

    it.each([
      ["accountId", "The account id"],
      ["bucket", "The bucket name"],
      ["keyPrefix", "The key prefix"],
    ] as const)("takes %s as plain text only", (field, name) => {
      const text = DRILL[field];
      for (const value of [[text], new String(text), { toString: (): string => text }]) {
        const place = { ...DRILL, [field]: value as never };
        const message = `${name} is not plain text`;
        expect(() => mediaLinkScope(place)).toThrow(message);
        expect(() => newSigner({ ...place, allowedHosts: [mediaLinkScope(DRILL)] })).toThrow(message);
        expect(() => signMediaLinkUnchecked(place, PLAY, clock.ms)).toThrow(message);
      }
    });
  });

  it("keeps the secret out of links and out of a dump of the signer", async () => {
    const { url } = await signer.sign(PLAY);
    const dump = inspect(signer, { depth: 9, showHidden: true }) + JSON.stringify(signer);
    for (const text of [url, dump]) expect(text).not.toContain(CREDENTIALS.secretAccessKey);
  });

  it("loads the media bucket by its own name, and names what is missing", async () => {
    const env = {
      CLOUDFLARE_ACCOUNT_ID: ACCOUNT,
      R2_ACCESS_KEY_ID: CREDENTIALS.accessKeyId,
      R2_SECRET_ACCESS_KEY: CREDENTIALS.secretAccessKey,
      R2_BUCKET_EDGE: "edge-test",
      R2_BUCKET_MEDIA: BUCKET,
    };
    expect(loadMediaBucket(env)).toEqual(LOCATION);
    expect(loadMediaBucket({ ...env, R2_BUCKET_EDGE: undefined })).toEqual(LOCATION);
    for (const name of ["CLOUDFLARE_ACCOUNT_ID", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY", "R2_BUCKET_MEDIA"]) {
      for (const missing of [undefined, " "]) {
        const error = await thrownBy(() => loadMediaBucket({ ...env, [name]: missing }));
        expect(error.message).toBe(`Missing environment: ${name}`);
      }
    }
    // With a key of its own it never takes any part of the shared one, which may belong to the ledger.
    const shared = { ...env, R2_ACCESS_KEY_ID: "of-the-ledger", R2_SECRET_ACCESS_KEY: "of-the-ledger" };
    const own = { MEDIA_R2_ACCESS_KEY_ID: CREDENTIALS.accessKeyId, MEDIA_R2_SECRET_ACCESS_KEY: CREDENTIALS.secretAccessKey };
    expect(loadMediaBucket({ ...shared, ...own })).toEqual(LOCATION);
    expect(loadMediaBucket({ ...env, ...own, R2_ACCESS_KEY_ID: undefined, R2_SECRET_ACCESS_KEY: undefined })).toEqual(LOCATION);
    for (const name of Object.keys(own)) {
      for (const value of [undefined, "", " "]) {
        const error = await thrownBy(() => loadMediaBucket({ ...shared, ...own, [name]: value }));
        expect(error.message).toBe(`Missing environment: ${name}`);
      }
    }
    const blank = await thrownBy(() => loadMediaBucket({ ...shared, MEDIA_R2_ACCESS_KEY_ID: "", MEDIA_R2_SECRET_ACCESS_KEY: " " }));
    expect(blank.message).toBe("Missing environment: MEDIA_R2_ACCESS_KEY_ID, MEDIA_R2_SECRET_ACCESS_KEY");
    // The same address as the bucket client uses.
    const client = new R2ObjectStore({ ...loadMediaBucket(env), fetch: r2.fetch as typeof fetch, now: clock.now });
    expect(new TextDecoder().decode((await client.get("orders/ord-1/final.mp4"))?.body)).toBe("the film");
  });

  it("the limits cannot be changed at run time", () => {
    expect(Object.isFrozen(MEDIA_LINK_MAX_SECONDS)).toBe(true);
    expect(Object.isFrozen(MEDIA_LINK_MIN_SECONDS)).toBe(true);
  });
});
