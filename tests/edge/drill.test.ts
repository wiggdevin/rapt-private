import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { gzipSync } from "node:zlib";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { describeDrillError, runEdgeDrill, type EdgeDrillOptions } from "../../src/edge/drill.js";
import { R2ObjectStore } from "../../src/edge/r2.js";
import { ACCOUNT, CREDENTIALS, EDGE_BUCKET, setup, type World } from "./support.js";

const PREFIX = "drills/123-1/providers/drill-10/";
const ENV = {
  CLOUDFLARE_ACCOUNT_ID: ACCOUNT,
  R2_ACCESS_KEY_ID: CREDENTIALS.accessKeyId,
  R2_SECRET_ACCESS_KEY: CREDENTIALS.secretAccessKey,
  R2_BUCKET_EDGE: EDGE_BUCKET,
  EDGE_PUBLIC_BASE_URL: "https://edge.example.com",
};

const hash = (id: string) => createHash("sha256").update(id).digest("hex");
const card = (copy: string, edition: string, state: string, over: object = {}) => ({
  copy_id: copy,
  edition_id: edition,
  state,
  design_id: `design-${edition}`,
  bundle_sha256: hash(edition),
  bundle_url: `https://cdn.example.com/r/${hash(edition)}/`,
  min_shell_version: "1.0.0",
  publication_rev: 1,
  release_epoch: 1,
  ...over,
});
const request = (over: object = {}) => ({
  prefix: PREFIX,
  generation: 7,
  ledger: { epoch: 2, seq: 41 },
  cards: [card("copy-1", "alpha", "allowed"), card("copy-2", "beta", "withdrawn_edition")],
  ...over,
});

describe("edge drill", () => {
  let w: World;
  let sent: string[];
  let options: EdgeDrillOptions;
  beforeEach(() => {
    w = setup();
    sent = [];
    options = {
      env: ENV,
      now: w.clock.now,
      elapsedMs: w.clock.now,
      sleep: w.clock.sleep,
      fetch: (async (url: string, init?: RequestInit) => {
        const { host, pathname } = new URL(url);
        expect(init?.redirect).toBe("error");
        sent.push(`${init?.method ?? "GET"} ${host} ${pathname}`);
        return host === "edge.example.com" ? w.cdn(url, init) : w.r2.fetch(url, init);
      }) as typeof fetch,
    };
  });
  const run = (over: object = {}) => runEdgeDrill(JSON.stringify(request(over)), options);
  const failure = (attempt: Promise<unknown>) => attempt.then(() => "no error", describeDrillError);

  it("reports an allowed and a withdrawn card as the public address serves them", async () => {
    const answer = await run();
    const seen = { generation: 7, ledger: { epoch: 2, seq: 41 }, requests: 2 };
    expect(answer).toEqual({
      requests: 9,
      result: {
        warnings: {},
        cards: [
          { copy_id: "copy-1", edition_id: "alpha", allowed: true, reason: "active", detail: null, bundle_sha256: hash("alpha"), ...seen },
          { copy_id: "copy-2", edition_id: "beta", allowed: false, reason: "withdrawn_edition", detail: null, bundle_sha256: null, ...seen },
        ],
      },
    });
    expect(sent).toHaveLength(9);
    expect(sent.filter((line) => line.includes("edge.example.com"))).toHaveLength(4);
  });

  it("tells two copies of one edition apart, and names no copy in public", async () => {
    const { result } = await run({
      cards: [card("copy-1", "alpha", "withdrawn_copy"), card("copy-2", "alpha", "allowed")],
    });
    expect(result.cards.map((c) => [c.allowed, c.reason])).toEqual([[false, "withdrawn_copy"], [true, "active"]]);
    for (const path of w.r2.objects.keys()) expect(w.r2.text(path)).not.toContain("copy-1");
  });

  it("writes under its prefix only, with a new key for each run", async () => {
    await run();
    const kid = () => {
      const { protected: header } = JSON.parse(w.r2.text(`/${EDGE_BUCKET}/${PREFIX}v2/head.json`));
      return JSON.parse(Buffer.from(header, "base64url").toString()).kid as string;
    };
    const first = kid();
    expect([...w.r2.objects.keys()].every((path) => path.startsWith(`/${EDGE_BUCKET}/${PREFIX}v2/`))).toBe(true);
    w.r2.objects.clear();
    await run();
    expect(kid()).not.toBe(first);
  });

  it("refuses a prefix that was used before", async () => {
    await run();
    // The key of the first run is gone, so nobody can tell whose head this is.
    const before = new Map(w.r2.objects);
    expect(await failure(run())).toBe("Edge publish refused: pointer_untrusted");
    expect(w.r2.objects).toEqual(before);
  });

  it("reports what the scan saw, not what it published", async () => {
    const published = new Map(w.r2.objects);
    await run();
    // The public address still has the head of another run, so its key is unknown here.
    for (const [path, object] of w.r2.objects) published.set(path, object);
    w.r2.objects.clear();
    const { fetch: send } = options;
    options.fetch = (async (url: string, init?: RequestInit) => {
      if (new URL(url).host !== "edge.example.com") return send!(url, init);
      const object = published.get(`/${EDGE_BUCKET}${new URL(url).pathname}`);
      return new Response(object!.body as Uint8Array<ArrayBuffer>);
    }) as typeof fetch;
    const { result } = await run({ generation: 9 });
    expect(result.cards[0]).toEqual({
      copy_id: "copy-1",
      edition_id: "alpha",
      allowed: false,
      reason: "unavailable",
      detail: "unknown_key",
      bundle_sha256: null,
      generation: null,
      ledger: null,
      requests: 1,
    });
  });

  it("counts retries and requests without a reply", async () => {
    let refusals = 2;
    w.r2.before = (method) => {
      if (method === "PUT" && refusals-- > 0) return new Response("", { status: 503 });
    };
    const { fetch: send } = options;
    let drops = 1;
    options.fetch = (async (url: string, init?: RequestInit) => {
      if (new URL(url).host === "edge.example.com" && drops-- > 0) {
        sent.push("dropped");
        throw new TypeError("fetch failed");
      }
      return send!(url, init);
    }) as typeof fetch;
    const answer = await run();
    expect(answer.requests).toBe(sent.length);
    // Two more tries of the publisher, two requests each. The first scan ends at its first request.
    expect(answer.requests).toBe(9 + 4 - 1);
    expect(answer.result.cards.map((c) => [c.detail, c.requests])).toEqual([["network", 1], [null, 2]]);
  });

  const HEAD = `/${EDGE_BUCKET}/${PREFIX}v2/head.json`;

  it.each(["replaced", "gone"])("gives no answer when its head is %s after the write", async (state) => {
    w.r2.after = (method, path) => {
      if (method !== "PUT" || path !== HEAD) return;
      if (state === "gone") w.r2.objects.delete(path);
      else w.r2.objects.set(path, { ...w.r2.objects.get(path)!, body: new TextEncoder().encode("{}") });
    };
    expect(await failure(run())).toBe("The head in the bucket is not the one that this run wrote");
    expect(sent.at(-1)).toBe(`GET ${ACCOUNT}.r2.cloudflarestorage.com ${HEAD}`);
  });

  it("knows its head when an earlier write lands after a later one was sent", async () => {
    const { fetch: send } = options;
    let late: (() => Promise<unknown>) | null = null;
    let writes = 0;
    options.fetch = (async (url: string, init?: RequestInit) => {
      if (init?.method === "PUT" && new URL(url).pathname === HEAD) {
        if (++writes === 1) {
          late = () => send!(url, init);
          throw new TypeError("no reply");
        }
        await late!();
      }
      return send!(url, init);
    }) as typeof fetch;
    expect((await run()).result.cards.map((c) => c.allowed)).toEqual([true, false]);
    expect(writes).toBe(2);
  });

  it("leaves only shards when the write of the head is refused, and nothing when the request is", async () => {
    expect(await failure(run({ generation: 0 }))).toContain("generation");
    expect(w.r2.objects.size).toBe(0);
    w.r2.before = (method, path) => (method === "PUT" && path === HEAD ? new Response("", { status: 403 }) : undefined);
    expect(await failure(run())).toBe("R2 put failed: 403 Unknown");
    const left = [...w.r2.objects.keys()];
    expect(left).toHaveLength(1);
    expect(left[0]).toContain(`${PREFIX}v2/shards/`);
  });

  it("takes 100 cards and no more", async () => {
    const cards = Array.from({ length: 101 }, (_, i) => card(`copy-${i}`, `edition-${i}`, "allowed"));
    expect(await failure(run({ cards }))).toBe("The request is not valid at: cards");
    expect(sent).toEqual([]);
    const answer = await run({ cards: cards.slice(1) });
    expect(answer.result.cards.filter((c) => c.allowed && c.requests === 2)).toHaveLength(100);
    expect(answer.requests).toBe(sent.length);
  });

  it("passes on the publisher's warnings", async () => {
    const { result } = await run({ cards: [card("copy-1", "alpha", "allowed", { bundle_sha256: "short" })] });
    expect(result).toMatchObject({
      warnings: { active_edition_rejected: 1 },
      cards: [{ allowed: false, reason: "unavailable", detail: "unknown_edition", generation: 7 }],
    });
  });

  it.each([
    ["an empty prefix", { prefix: "" }, "prefix"],
    ["the manifest that players read", { prefix: "v2/" }, "prefix"],
    ["a prefix without its own folder", { prefix: "drills/" }, "prefix"],
    ["a prefix without the last slash", { prefix: "drills/123-1" }, "prefix"],
    ["a prefix that climbs out", { prefix: "drills/../" }, "prefix"],
    ["generation 0", { generation: 0 }, "generation"],
    ["no cards", { cards: [] }, "cards"],
    ["an unknown state", { cards: [card("copy-1", "alpha", "gone")] }, "cards.0.state"],
    ["a copy id with a blank", { cards: [card("copy 1", "alpha", "allowed")] }, "cards.0.copy_id"],
    ["a misspelt field", { ledgr: {} }, "request"],
  ])("refuses %s before any request", async (_name, over, field) => {
    expect(await failure(run(over))).toBe(`The request is not valid at: ${field}`);
    expect(sent).toEqual([]);
  });

  it.each(["copy_id", "edition_id", "design_id"])("takes only plain ids as %s, and repeats no refused one", async (field) => {
    const cards = (id: unknown) => ({ cards: [{ ...card("copy-1", "alpha", "allowed"), [field]: id }] });
    const address = "https://bucket.example.com/key?X-Amz-Signature=0123abcd";
    for (const id of [address, "bucket.example.com", "a/b", "a b", "a\n", "k\u00f6pie", "", "x".repeat(65), 7, null]) {
      expect(await failure(run(cards(id)))).toBe(`The request is not valid at: cards.0.${field}`);
    }
    expect(sent).toEqual([]);
    expect((await run(cards(`Az09-_${"x".repeat(58)}`))).result.warnings).toEqual({});
  });

  it("repeats no other refused value either", async () => {
    const secret = "https://bucket.example.com/key?X-Amz-Signature=0123abcd";
    for (const over of [{ prefix: secret }, { [secret]: 1 }, { cards: [{ ...card("c", "e", secret), [secret]: secret }] }]) {
      expect(await failure(run(over))).toMatch(/^The request is not valid at: [a-z0-9._, ]+$/);
    }
  });

  it("refuses cards that contradict each other", async () => {
    const twice = [card("copy-1", "alpha", "allowed"), card("copy-1", "beta", "allowed")];
    expect(await failure(run({ cards: twice }))).toBe("The request names a copy twice");
    for (const other of [
      card("copy-2", "alpha", "withdrawn_edition"),
      card("copy-2", "alpha", "allowed", { release_epoch: 2 }),
    ]) {
      const cards = [card("copy-1", "alpha", "allowed"), other];
      expect(await failure(run({ cards }))).toBe("Two cards of the request disagree about their edition");
    }
    expect(sent).toEqual([]);
  });

  it("names a missing or wrong setting without its value", async () => {
    options.env = { ...ENV, R2_BUCKET_EDGE: " ", R2_ACCESS_KEY_ID: undefined };
    expect(await failure(run())).toBe("Missing environment: R2_ACCESS_KEY_ID, R2_BUCKET_EDGE");
    for (const url of ["http://edge.example.com", "https://a:b@edge.example.com", "https://edge.example.com?a=b", "edge"]) {
      options.env = { ...ENV, EDGE_PUBLIC_BASE_URL: url };
      expect(await failure(run())).toBe("EDGE_PUBLIC_BASE_URL must be a plain https URL");
    }
    expect(sent).toEqual([]);
  });

  it("shows no text of an error that is not its own", () => {
    expect(describeDrillError(new TypeError("Invalid URL: https://user:pass@host"))).toBe("Unexpected error");
    expect(describeDrillError("text")).toBe("Unexpected error");
  });
});

describe("edge storage over HTTP with negotiated compression", () => {
  const objects = new Map<string, Buffer>([[`/${EDGE_BUCKET}/test.json`, Buffer.from("{}")]]);
  const seen: [string, string | undefined][] = [];
  const server = createServer(async (req, res) => {
    const path = req.url!;
    const encoding = req.headers["accept-encoding"];
    if (req.headers.authorization) seen.push([req.method!, encoding]);
    if (req.method === "PUT") {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      objects.set(path, Buffer.concat(chunks));
      res.writeHead(200, { etag: '"stored"' }).end();
      return;
    }
    const body = objects.get(path);
    if (!body) {
      res.writeHead(404).end("<Code>NoSuchKey</Code>");
      return;
    }
    res.setHeader("Content-Type", "application/json");
    res.setHeader("Last-Modified", new Date().toUTCString());
    if (encoding?.includes("gzip")) {
      res.writeHead(200, { "content-encoding": "gzip", etag: 'W/"stored"', "transfer-encoding": "chunked" });
      res.end(gzipSync(body));
    } else {
      res.writeHead(200, { etag: '"stored"', "content-length": body.length });
      res.end(body);
    }
  });
  let origin: string;
  beforeAll(async () => {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing address");
    origin = `http://127.0.0.1:${address.port}`;
  });
  afterAll(async () => { await server[Symbol.asyncDispose](); });
  const send: typeof fetch = (input, init) => {
    const url = new URL(String(input));
    const bucket = url.host === "edge.example.com" ? "/" + EDGE_BUCKET : "";
    return fetch(origin + bucket + url.pathname, init);
  };
  const store = new R2ObjectStore({ accountId: ACCOUNT, bucket: EDGE_BUCKET, credentials: CREDENTIALS, fetch: send });

  it("gets a strong ETag where Node's default negotiation yields a weak one", async () => {
    const compressed = await fetch(origin + "/" + EDGE_BUCKET + "/test.json");
    expect(compressed.headers.get("etag")).toBe('W/"stored"');
    expect(compressed.headers.get("transfer-encoding")).toBe("chunked");
    expect(await compressed.text()).toBe("{}");
    expect(await store.get("test.json")).toEqual({ body: new TextEncoder().encode("{}"), etag: '"stored"' });
    expect(seen.at(-1)).toEqual(["GET", "identity"]);
  });

  it("reads the original length and ETag with HEAD", async () => {
    expect(await store.head("test.json")).toMatchObject({ size: 2, etag: '"stored"' });
    expect(seen.at(-1)).toEqual(["HEAD", "identity"]);
  });

  it("reads back the published head and scans both cards over the public address", async () => {
    seen.length = 0;
    const { result } = await runEdgeDrill(JSON.stringify(request()), { env: ENV, fetch: send });
    expect(result.cards.map(c => c.reason)).toEqual(["active", "withdrawn_edition"]);
    expect(seen).toContainEqual(["PUT", "identity"]);
    expect(seen.every(([, encoding]) => encoding === "identity")).toBe(true);
  });
});

describe("edge drill as a child process", () => {
  /** A bucket and its public address, in the child's own memory. Signatures are checked in the tests above. */
  const NETWORK = `
    const objects = new Map();
    globalThis.fetch = async (input, init = {}) => {
      const url = new URL(input);
      const path = url.host === "edge.example.com" ? "/${EDGE_BUCKET}" + url.pathname : url.pathname;
      const etag = '"1"';
      if (init.method === "PUT") return objects.set(path, init.body), new Response(null, { headers: { etag } });
      const body = objects.get(path);
      return body ? new Response(body, { headers: { etag } }) : new Response("<Code>NoSuchKey</Code>", { status: 404 });
    };`;
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "edge-drill-"));
    const root = fileURLToPath(new URL("../../", import.meta.url));
    symlinkSync(join(root, "node_modules"), join(dir, "node_modules"));
    writeFileSync(join(dir, "package.json"), '{"type":"module"}');
    writeFileSync(join(dir, "network.js"), NETWORK);
    const { options: compiler } = ts.getParsedCommandLineOfConfigFile(join(root, "tsconfig.json"), {}, {
      ...ts.sys,
      onUnRecoverableConfigFileDiagnostic: () => {},
    })!;
    ts.createProgram([join(root, "src/drills/edge.ts")], { ...compiler, outDir: join(dir, "dist"), noCheck: true }).emit();
  }, 60_000);
  afterAll(() => rmSync(dir, { recursive: true }));
  const start = (input: string, env: Record<string, string> = ENV) =>
    spawnSync(process.execPath, ["--import", "./network.js", "dist/drills/edge.js"], { cwd: dir, env, input, encoding: "utf8" });

  it("answers with one compact JSON object and nothing else", () => {
    const { status, stdout, stderr } = start(JSON.stringify(request()));
    expect({ status, stderr }).toEqual({ status: 0, stderr: "" });
    expect(stdout).toBe(JSON.stringify(JSON.parse(stdout)));
    expect(JSON.parse(stdout)).toMatchObject({
      requests: 9,
      result: { warnings: {}, cards: [{ allowed: true }, { allowed: false, reason: "withdrawn_edition" }] },
    });
  }, 30_000);

  it("writes nothing to stdout after an error, and no value to stderr", () => {
    expect(start("{")).toMatchObject({ status: 1, stdout: "", stderr: "Edge drill failed: The request is not JSON\n" });
    const { R2_BUCKET_EDGE: _, ...env } = ENV;
    expect(start(JSON.stringify(request()), env)).toMatchObject({
      status: 1,
      stdout: "",
      stderr: "Edge drill failed: Missing environment: R2_BUCKET_EDGE\n",
    });
  }, 30_000);
});
