import { inspect } from "node:util";
import { beforeEach, describe, expect, it } from "vitest";
import { isFinalKeyOf } from "../../src/deletion/keys.js";
import { InMemoryDeletionStore } from "../../src/deletion/memory.js";
import { loadMediaBucket } from "../../src/edge/config.js";
import {
  MEDIA_LINK_MAX_SECONDS,
  mediaLinkScope,
  MediaLinkSigner,
  signMediaLink,
  type MediaLinkSignerOptions,
  type MediaLinkUse,
} from "../../src/edge/media-links.js";
import { R2ObjectStore } from "../../src/edge/r2.js";
import { ACCOUNT, Clock, CREDENTIALS, FakeR2 } from "./support.js";

const BUCKET = "media-test";
const LOCATION = { accountId: ACCOUNT, bucket: BUCKET, credentials: CREDENTIALS };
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

  it.each<[MediaLinkUse, number]>([
    ["playback", 300],
    ["print", 172_800],
  ])("a %s link lives for %i seconds at most", async (use, max) => {
    clock.ms += 999;
    const signedAt = clock.ms - 999;
    const longest = await signer.sign({ ...PLAY, use });
    expect(longest.expiresAtMs).toBe(signedAt + max * 1000);
    expect(await signer.sign({ ...PLAY, use, expiresInSeconds: max })).toEqual(longest);
    const short = await signer.sign({ ...PLAY, use, expiresInSeconds: 1 });
    expect(short.expiresAtMs).toBe(signedAt + 1000);
    for (const expiresInSeconds of [max + 1, 0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "60" as never]) {
      await expect(signer.sign({ ...PLAY, use, expiresInSeconds })).rejects.toMatchObject({ code: "invalid_expiry" });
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
    const drill = { ...LOCATION, keyPrefix: "drills/42/" };
    store(`/${BUCKET}/drills/42/orders/ord-9/print.png`, "the artwork");
    const request = { orderId: "ord-9", filename: "print.png", use: "print" } as const;
    const link = signMediaLink(drill, request, clock.ms);
    expect(await open(link.url)).toEqual([200, "the artwork"]);
    expect(link.expiresAtMs).toBe(clock.ms + 48 * HOUR_MS);
    expect(coordinatorPermits(mediaLinkScope(drill), link.url)).toBe(true);
    expect(coordinatorPermits(SCOPE, link.url)).toBe(false);
    const unnamed = { ...request, use: undefined, expiresInSeconds: 301 };
    expect(() => signMediaLink(drill, unnamed, clock.ms)).toThrow(/invalid_expiry/);
    for (const keyPrefix of ["drills/42", "/drills/", "../", "a//", "%2e/"]) {
      expect(() => signMediaLink({ ...drill, keyPrefix }, request, clock.ms)).toThrow(/key prefix/);
    }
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
    expect(() => loadMediaBucket({ ...env, R2_BUCKET_MEDIA: " " })).toThrow(/^Missing environment: R2_BUCKET_MEDIA$/);
    // The same address as the bucket client uses.
    const client = new R2ObjectStore({ ...loadMediaBucket(env), fetch: r2.fetch as typeof fetch, now: clock.now });
    expect(new TextDecoder().decode((await client.get("orders/ord-1/final.mp4"))?.body)).toBe("the film");
  });

  it("the limits cannot be changed at run time", () => {
    expect(Object.isFrozen(MEDIA_LINK_MAX_SECONDS)).toBe(true);
  });
});
