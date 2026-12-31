import type { PlaneCDatabase } from "../db/client.js";
import { createBetterAuth, sessionReader } from "./better-auth.js";
import type { AuthConfig } from "./config.js";
import { createGuard, type Guard } from "./guard.js";
import { createAuthHandler, type AuthHandlerDeps } from "./handler.js";
import type { Handler } from "./principal.js";

export interface PlaneCAuth {
  /** Serves everything under /api/auth. */
  readonly handler: Handler;
  /** Every other Plane C handler must pass through this. */
  readonly guard: Guard;
}

export function createPlaneCAuth(
  database: PlaneCDatabase,
  config: AuthConfig,
  options: Pick<AuthHandlerDeps, "clientAddress"> = {},
): PlaneCAuth {
  const auth = createBetterAuth(database, config);
  const guard = createGuard({ database, sessions: sessionReader(auth, database, config.sessionIdleMinutes), origin: config.origin, idleMinutes: config.sessionIdleMinutes });
  return { guard, handler: createAuthHandler({ database, config, auth, guard, ...options }) };
}
