export const CONSOLE_ROLES = ["owner", "operator"] as const;
export type ConsoleRole = (typeof CONSOLE_ROLES)[number];

/**
 * A signed-in human. Only the guard creates one, from rows it has just read. It is a snapshot for one
 * request: do not keep it. Managing users checks the session again.
 */
export interface HumanPrincipal {
  readonly kind: "human";
  readonly userId: string;
  readonly role: ConsoleRole;
  readonly sessionId: string;
  readonly signedInAt: Date;
}

export type DenialReason =
  | "not_signed_in"
  | "non_browser_credentials"
  | "cross_origin"
  | "not_human"
  | "account_disabled"
  | "role_not_allowed"
  | "reauthentication_required"
  | "rate_limited"
  | "invite_invalid"
  | "ceremony_failed";

const STATUS: Record<DenialReason, number> = {
  not_signed_in: 401,
  non_browser_credentials: 403,
  cross_origin: 403,
  not_human: 403,
  account_disabled: 403,
  role_not_allowed: 403,
  reauthentication_required: 401,
  rate_limited: 429,
  invite_invalid: 403,
  ceremony_failed: 401,
};

/** Thrown by the guard and turned into a response by `guard.protect` and the auth handler. */
export class AccessDeniedError extends Error {
  override readonly name = "AccessDeniedError";
  readonly status: number;
  constructor(
    readonly reason: DenialReason,
    /** Who was refused, when that is known. */
    readonly actor?: { id: string; kind: "human" | "agent"; role: string },
  ) {
    super(`access denied: ${reason}`);
    this.status = STATUS[reason];
  }
}

export type Handler = (request: Request) => Promise<Response>;

/** JSON response that no cache may keep. */
export function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store", "x-content-type-options": "nosniff", ...headers },
  });
}

export const deniedResponse = (error: AccessDeniedError): Response =>
  json({ error: error.reason }, error.status, error.reason === "rate_limited" ? { "retry-after": "60" } : {});
