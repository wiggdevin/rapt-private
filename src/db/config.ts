import { readFileSync } from "node:fs";
import type { ClientConfig } from "pg";
import { DatabaseConfigError } from "./errors.js";

export type Env = Readonly<Record<string, string | undefined>>;
export type DatabaseUrlName = "DATABASE_URL" | "DATABASE_DIRECT_URL";

export const DEFAULT_POOL_MAX = 5;
export const MAX_POOL_MAX = 50;

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1"]);
/** A path is the folder of a Unix socket, and that never leaves the machine. No URL gives one. */
export const isLocalHost = (host: string): boolean => host.startsWith("/") || LOCAL_HOSTS.has(host.replace(/^\[|\]$/g, "").toLowerCase());

/**
 * Turns a connection URL into discrete `pg` fields. The URL itself is never passed on, because
 * `pg` lets `sslmode` inside a URL weaken TLS. Errors name the variable and never quote it.
 *
 * Non-local hosts always use TLS with certificate and host name checks. A provider with a private
 * CA (Supabase) works through `?sslrootcert=/path/to/ca.crt` or Node's NODE_EXTRA_CA_CERTS.
 */
export function connectionConfigFromEnv(name: DatabaseUrlName, env: Env = process.env): ClientConfig {
  const raw = env[name];
  if (!raw) throw new DatabaseConfigError(`${name} is not set`);
  let url: URL;
  let user: string;
  let password: string;
  let database: string;
  try {
    url = new URL(raw);
    user = decodeURIComponent(url.username);
    password = decodeURIComponent(url.password);
    database = decodeURIComponent(url.pathname.slice(1));
  } catch {
    throw new DatabaseConfigError(`${name} is not a valid connection URL`);
  }
  if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") {
    throw new DatabaseConfigError(`${name} must be a postgres:// URL`);
  }
  if (!url.hostname || !user || !database || database.includes("/")) {
    throw new DatabaseConfigError(`${name} must include a host, a user and a database name`);
  }

  const host = url.hostname.replace(/^\[|\]$/g, "");
  let sslRootCert: string | undefined;
  for (const [key, value] of url.searchParams) {
    if (key === "sslrootcert") sslRootCert = value;
    else if (key === "sslmode") {
      if (!isLocalHost(host) && !["require", "verify-ca", "verify-full"].includes(value)) {
        throw new DatabaseConfigError(`${name} asks for an sslmode that is not allowed for a remote host`);
      }
    } else if (key !== "pgbouncer") {
      throw new DatabaseConfigError(`${name} has an unsupported query parameter; only sslmode, sslrootcert and pgbouncer are accepted`);
    }
  }

  const config: ClientConfig = { host, port: url.port ? Number(url.port) : 5432, user, password, database };
  if (isLocalHost(host)) {
    config.ssl = false;
  } else {
    let ca: string | undefined;
    if (sslRootCert) {
      try {
        ca = readFileSync(sslRootCert, "utf8");
      } catch {
        throw new DatabaseConfigError(`${name}: the sslrootcert file cannot be read`);
      }
    }
    config.ssl = { rejectUnauthorized: true, ...(ca ? { ca } : {}) };
  }
  return config;
}

export function poolMaxFromEnv(env: Env = process.env): number {
  const raw = env["DATABASE_POOL_MAX"];
  if (raw === undefined || raw === "") return DEFAULT_POOL_MAX;
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || value < 1 || value > MAX_POOL_MAX) {
    throw new DatabaseConfigError(`DATABASE_POOL_MAX must be a whole number from 1 to ${MAX_POOL_MAX}`);
  }
  return value;
}
