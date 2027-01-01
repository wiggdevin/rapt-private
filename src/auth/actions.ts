import { CONSOLE_ROLES, type ConsoleRole } from "./principal.js";

const OWNER = Object.freeze(["owner"] as const);

/**
 * Every action a signed-in person can take in Plane C, and who may. The guard accepts nothing else,
 * and the name is what the audit log records. A slice that adds an endpoint adds its action here.
 */
export const ACTION_ROLES = Object.freeze({
  "media.playback": CONSOLE_ROLES,
  "media.print": CONSOLE_ROLES,
  "orders.delete": OWNER,
  "orders.copies": OWNER,
  "orders.copy_confirm": OWNER,
  "orders.finding_review": OWNER,
  "orders.erase": OWNER,
  "artwork.reviews": CONSOLE_ROLES,
  "artwork.review_claim": CONSOLE_ROLES,
  "artwork.review_resolve": CONSOLE_ROLES,
  "print.claim": CONSOLE_ROLES,
  "print.cancel": CONSOLE_ROLES,
  "auth.session": CONSOLE_ROLES,
  "auth.sign_out": CONSOLE_ROLES,
  "auth.create_user": OWNER,
  "auth.create_invite": OWNER,
  "auth.disable_user": OWNER,
  "auth.revoke_passkey": OWNER,
  "publication.approve": OWNER,
  "publication.deny": CONSOLE_ROLES,
  "publication.withdraw": OWNER,
} as const) satisfies Record<string, readonly ConsoleRole[]>;

export type ActionName = keyof typeof ACTION_ROLES;

/** The roles for an action, or null for a name that is not in the table, whatever its type claimed. */
export const rolesFor = (action: ActionName): readonly ConsoleRole[] | null =>
  Object.hasOwn(ACTION_ROLES, action) ? ACTION_ROLES[action] : null;
