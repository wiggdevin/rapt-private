import { realpathSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { pipeline } from "node:stream/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { AuthConfigError } from "../auth/config.js";
import { createPlaneCAuth, type Handler } from "../auth/index.js";
import { json } from "../auth/principal.js";
import { PlaneCDatabase } from "../db/client.js";
import { DatabaseConfigError, DatabaseUsageError } from "../db/errors.js";
import { createStripeApi, MAX_WEBHOOK_BODY_BYTES } from "../stripe/index.js";
import { BodyTooLarge, createPlaneCHandler, readBounded } from "./app.js";
import { clientAddressFromHeader, ServerConfigError, serverConfigFromEnv } from "./config.js";

async function adapt(message: IncomingMessage, origin: string): Promise<Request> {
  const { method, url } = message;
  if (!url?.startsWith("/") || !method) throw new Error("Invalid request target");
  const headers = new Headers();
  for (const [name, values] of Object.entries(message.headersDistinct)) {
    if (!values) continue;
    if (values.length > 1 && ["svix-id", "svix-timestamp", "svix-signature", "stripe-signature"].includes(name)) {
      throw new Error("Repeated signature header");
    }
    headers.set(name, values.join(name === "cookie" ? "; " : ", "));
  }
  if (Number(headers.get("content-length")) > MAX_WEBHOOK_BODY_BYTES) throw new BodyTooLarge();
  // Leave the socket alive long enough to answer 413, including for chunked transfers.
  const bytes = await readBounded(message.iterator({ destroyOnReturn: false }));
  return new Request(origin + url, { method, headers, body: bytes.length ? new Uint8Array(bytes) : undefined });
}

async function serve(message: IncomingMessage, reply: ServerResponse, origin: string, handler: Handler) {
  let response: Response;
  try {
    const request = await adapt(message, origin);
    response = await handler(request).catch(() => json({ error: "internal" }, 500));
  } catch (error) {
    reply.setHeader("connection", "close");
    response = error instanceof BodyTooLarge ? json({ error: "body_too_large" }, 413) : json({ error: "bad_request" }, 400);
  }
  reply.statusCode = response.status;
  response.headers.forEach((value, name) => {
    if (name !== "set-cookie") reply.setHeader(name, value);
  });
  const cookies = response.headers.getSetCookie();
  if (cookies.length) reply.setHeader("set-cookie", cookies);
  if (response.body) await pipeline(response.body, reply);
  else reply.end();
}

export function createPlaneCServer(handler: Handler, origin: string) {
  const server = createServer({
    headersTimeout: 10_000, requestTimeout: 30_000, connectionsCheckingInterval: 1_000, maxHeaderSize: 16_384,
  }, (message, reply) => {
    void serve(message, reply, origin, handler).catch(() => reply.destroy());
  });
  // Bound header bytes above, without silently dropping repeated fields past a count cutoff.
  server.maxHeadersCount = 0;
  return server;
}

async function start() {
  const config = serverConfigFromEnv();
  const database = new PlaneCDatabase(config.connection, config.pool);
  const restricting = new PlaneCDatabase(config.connection, config.restrictingPool);
  const closePools = () => Promise.all([database.close(), restricting.close()]);
  try {
    const auth = createPlaneCAuth(database, config.auth, {
      clientAddress: clientAddressFromHeader(config.trustedProxyHeader),
    });
    const handler = createPlaneCHandler({ database, restricting, auth, config, stripe: createStripeApi(config.stripe) });
    const server = createPlaneCServer(handler, config.auth.origin);
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      const onListening = () => {
        server.off("error", reject);
        resolve();
      };
      if (config.host) server.listen(config.port, config.host, onListening);
      else server.listen(config.port, onListening);
    });
    const shutdown = () => {
      process.off("SIGTERM", shutdown);
      process.off("SIGINT", shutdown);
      const deadline = setTimeout(() => server.closeAllConnections(), 30_000);
      server.close(() => {
        clearTimeout(deadline);
        void closePools().then(
          (results) => {
            if (results.some(({ drained }) => !drained)) process.exitCode = 1;
          },
          () => { process.exitCode = 1; },
        );
      });
    };
    process.on("SIGTERM", shutdown);
    process.on("SIGINT", shutdown);
  } catch (error) {
    await closePools().catch(() => {});
    throw error;
  }
}

function isDirectEntry(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(entry);
  } catch {
    return import.meta.url === pathToFileURL(entry).href;
  }
}

if (isDirectEntry()) {
  void start().catch((error: unknown) => {
    if (
      error instanceof ServerConfigError ||
      error instanceof AuthConfigError ||
      error instanceof DatabaseConfigError ||
      error instanceof DatabaseUsageError
    ) {
      console.error(`Plane C could not start: ${error.name}: ${error.message}`);
    } else {
      console.error("Plane C could not start");
    }
    process.exitCode = 1;
  });
}
