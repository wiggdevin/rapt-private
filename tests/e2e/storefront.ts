import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { SHOP } from "../server/support.js";

/** Where the shop thinks the API is. Its client refuses everything but https, so the test carries the requests over. */
const API = "https://api.example.test";
const CLIENT = "web/shop/checkout-client.js";

type Items = { productId: string; quantity: number }[];
export interface ShopClient {
  createCheckout(items: Items, key: string): Promise<{ id: string; url: string }>;
  /** Null if there is no such order. */
  findOrder(sessionId: string): Promise<{ stage: string; items: Items } | null>;
}
type CreateClient = (options: { apiBase: string; fetch: typeof fetch }) => ShopClient;

/** `{id:string}`: the names of everything in an answer, and none of its values. */
const shapeOf = (value: unknown): string => Array.isArray(value) ? `[${[...new Set(value.map(shapeOf))].sort().join("|")}]`
  : value !== null && typeof value === "object" ? `{${Object.entries(value).map(([name, one]) => `${name}:${shapeOf(one)}`).sort().join()}}`
    : typeof value;

/**
 * `fetch` as a browser does it for a page of the shop: it asks first, and the page gets to see an answer only if the
 * server names the shop's origin. Node would let everything through, and the shop would fail where the test passes.
 * `onAnswer` hears the path, the status and the shape of each answer.
 */
export const browserFetch = (server: string, origin = SHOP, onAnswer?: (answer: string) => void): typeof fetch => async (input, init = {}) => {
  const url = new URL(String(input));
  if (url.origin !== API) throw new TypeError("The shop called something else than the API");
  const target = server + url.pathname + url.search;
  const headers = new Headers(init.headers);
  const named = [...headers.keys()].filter((name) => name !== "accept").sort();
  const isLetIn = (answer: Response) => answer.headers.get("access-control-allow-origin") === origin;
  const listed = (answer: Response, name: string) => (answer.headers.get(name) ?? "").toLowerCase().split(",").map((one) => one.trim());
  const asked = await fetch(target, { method: "OPTIONS", redirect: "error", headers: {
    origin, "access-control-request-method": init.method ?? "GET", "access-control-request-headers": named.join(","),
  } });
  if (!asked.ok || !isLetIn(asked) || !listed(asked, "access-control-allow-methods").includes((init.method ?? "GET").toLowerCase())
    || !named.every((name) => listed(asked, "access-control-allow-headers").includes(name))) throw new TypeError("The browser did not send it");
  headers.set("origin", origin);
  const answer = await fetch(target, { ...init, headers });
  if (!isLetIn(answer)) throw new TypeError("The browser did not show the answer");
  onAnswer?.(`${url.pathname} ${answer.status} ${shapeOf(await answer.clone().json())}`);
  return answer;
};

/** The same requests and the same strictness as the shop's own client, for a checkout of this repository alone. */
const standIn: CreateClient = ({ apiBase, fetch: send }) => {
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) => send(apiBase + path, {
    method: "POST", body: JSON.stringify(body), headers: { "Content-Type": "application/json", ...headers },
    credentials: "omit", cache: "no-store", redirect: "error", referrerPolicy: "no-referrer",
  });
  return {
    async createCheckout(items, key) {
      const answer = await post("/checkout-sessions", { items }, { "Idempotency-Key": key });
      if (answer.status !== 200) throw new Error(`The checkout answered ${answer.status}`);
      const { id, url } = await answer.json();
      if (!/^cs_(test|live)_[A-Za-z0-9]+$/.test(id) || new URL(url).origin !== "https://checkout.stripe.com") throw new Error("Not a checkout page");
      return { id, url };
    },
    async findOrder(sessionId) {
      const answer = await post("/order-status", { sessionId });
      if (answer.status === 404) return null;
      if (answer.status !== 200) throw new Error(`The order status answered ${answer.status}`);
      return await answer.json();
    },
  };
};

/**
 * The shop's own client, as it is in the commit `STOREFRONT_REF` of the repository `STOREFRONT_REPO`, which is only read.
 * Without that setting the stand-in, unless `WHOLE_ORDER=required` says that only the real one will do.
 */
export async function openShop(server: string, onAnswer: (answer: string) => void): Promise<{ client: ShopClient; source: string }> {
  const { STOREFRONT_REPO: repo, STOREFRONT_REF: ref = "HEAD", WHOLE_ORDER: mode } = process.env;
  const options = { apiBase: API, fetch: browserFetch(server, SHOP, onAnswer) };
  if (!repo) {
    if (mode === "required") throw new Error("STOREFRONT_REPO has to name the repository of the shop");
    return { client: standIn(options), source: "a stand-in for the shop's client" };
  }
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { maxBuffer: 256 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });
  const commit = git("rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`).toString().trim();
  const folder = mkdtempSync(join(tmpdir(), "storefront-"));
  try {
    execFileSync("tar", ["-x", "-C", folder], { input: git("archive", commit, "web/shop") });
    writeFileSync(join(folder, "package.json"), '{"type":"module"}');
    const { createClient } = await import(/* @vite-ignore */ pathToFileURL(join(folder, CLIENT)).href) as { createClient: CreateClient };
    return { client: createClient(options), source: `the shop's client of ${commit}` };
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}
