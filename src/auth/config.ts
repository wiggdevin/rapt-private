import { isLocalHost, type Env } from "../db/config.js";
import { DatabaseUsageError } from "../db/errors.js";

/** Names every missing or invalid variable. Never includes a value. */
export class AuthConfigError extends Error {
  override readonly name = "AuthConfigError";
}

/** A session left unused this long ends. */
export const DEFAULT_IDLE_MINUTES = 30;

export function checkIdleMinutes(minutes: number): void {
  if (!Number.isInteger(minutes) || minutes < 5 || minutes > 60) {
    throw new DatabaseUsageError("idleMinutes must be a whole number from 5 to 60");
  }
}

export interface AuthConfig {
  readonly secret: string;
  /** Origin of the console, e.g. `https://console.example`. Also the only origin allowed to write. */
  readonly origin: string;
  readonly rpId: string;
  readonly rpName: string;
  readonly sessionIdleMinutes: number;
}

export function sessionIdleMinutesFromEnv(env: Env): number {
  const idle = env["AUTH_SESSION_IDLE_MINUTES"] ?? String(DEFAULT_IDLE_MINUTES);
  const sessionIdleMinutes = /^\d+$/.test(idle) ? Number(idle) : NaN;
  try {
    checkIdleMinutes(sessionIdleMinutes);
  } catch {
    throw new AuthConfigError("AUTH_SESSION_IDLE_MINUTES must be a whole number from 5 to 60");
  }
  return sessionIdleMinutes;
}

export function authConfigFromEnv(env: Env = process.env): AuthConfig {
  const secret = env["BETTER_AUTH_SECRET"] ?? "";
  const url = env["BETTER_AUTH_URL"] ?? "";
  const rpId = env["PASSKEY_RP_ID"] ?? "";
  const rpName = env["PASSKEY_RP_NAME"]?.trim() ?? "";

  const missing = Object.entries({ BETTER_AUTH_SECRET: secret, BETTER_AUTH_URL: url, PASSKEY_RP_ID: rpId, PASSKEY_RP_NAME: rpName })
    .filter(([, value]) => value === "")
    .map(([name]) => name);
  if (missing.length > 0) throw new AuthConfigError(`Sign-in is disabled until these are set: ${missing.join(", ")}`);

  if (secret.length < 32 || new Set(secret).size < 10) {
    throw new AuthConfigError("BETTER_AUTH_SECRET must be at least 32 random characters");
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new AuthConfigError("BETTER_AUTH_URL is not a valid URL");
  }
  const local = isLocalHost(parsed.hostname);
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && local)) {
    throw new AuthConfigError("BETTER_AUTH_URL must use https");
  }
  if (parsed.pathname !== "/" || parsed.search || parsed.hash || parsed.username || parsed.password) {
    throw new AuthConfigError("BETTER_AUTH_URL must be an origin with no path, query or credentials");
  }
  const host = parsed.hostname;
  // A browser refuses a passkey for a relying party that is not the page's host or a parent of it.
  if (!/^[a-z0-9.-]+$/.test(rpId) || (host !== rpId && !host.endsWith(`.${rpId}`)) || (!local && !rpId.includes("."))) {
    throw new AuthConfigError("PASSKEY_RP_ID must be the host in BETTER_AUTH_URL or a parent domain of it");
  }
  // Nor for an IP address, whole or in part.
  if (/^[0-9.]+$/.test(rpId)) throw new AuthConfigError("PASSKEY_RP_ID must be a domain name, not an IP address or a number");
  return { secret, origin: parsed.origin, rpId, rpName, sessionIdleMinutes: sessionIdleMinutesFromEnv(env) };
}
