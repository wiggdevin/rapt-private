import { assertFencedOrderId, isFinalFilename } from "../deletion/keys.js";
import type { DeletionAuthorizationStore, OrderDeletionState } from "../deletion/ports.js";
import { assertBucketName, R2_REGION, r2Host, type R2Location } from "./r2.js";
import { presignUrl } from "./sigv4.js";

/**
 * The longest life of a link, and the default. `print` is long because the coordinator refuses artwork with less than 24
 * hours left, both when it takes a job and right before it sends the order. The rest is for waiting and for retries,
 * which must use the same link.
 */
export const MEDIA_LINK_MAX_SECONDS = Object.freeze({ playback: 300, print: 48 * 60 * 60 });
/**
 * The shortest life. For `print` that is the coordinator's 24 hours plus 14 for its queue: 20 retries wait up to 11.2 hours
 * in all, and 21 tries of 5 minutes take 1.75. A shorter link could run out before the last retry.
 */
export const MEDIA_LINK_MIN_SECONDS = Object.freeze({ playback: 1, print: (24 + 14) * 60 * 60 });
export type MediaLinkUse = keyof typeof MEDIA_LINK_MAX_SECONDS;

export type MediaLinkRefusal =
  | "invalid_order_id"
  | "invalid_filename"
  | "invalid_use"
  | "invalid_expiry"
  | "order_not_found"
  | "order_not_active";

/** The message carries the code only, so it is safe to log. */
export class MediaLinkRefusedError extends Error {
  constructor(readonly code: MediaLinkRefusal) {
    super(`Media link refused: ${code}`);
    this.name = "MediaLinkRefusedError";
  }
}

export interface MediaLocation extends R2Location {
  /** Folders before `orders/`, each with a slash at the end. Only a drill has one, such as `drills/42/`. */
  keyPrefix?: string;
}

export interface MediaLinkRequest {
  orderId: string;
  filename: string;
  /** Default `playback`. Only `print`, by name, reaches the longer limit. */
  use?: MediaLinkUse;
  /** Whole seconds, within the limits of this use. The default is the longest life. */
  expiresInSeconds?: number;
}

export interface MediaLink {
  method: "GET";
  url: string;
  /** The store refuses the link from this moment on. */
  expiresAtMs: number;
}

/**
 * The one place that links from this bucket can point to, as `<host>/<bucket>/orders/`. It is written the way the
 * coordinator's `PRINT_ASSET_ALLOWED_HOSTS` wants an entry: a host with a path prefix. There, a host alone matches nothing.
 * Reads each field once.
 */
export function mediaLinkScope({ accountId, bucket, keyPrefix = "" }: Omit<MediaLocation, "credentials">): string {
  // The patterns below turn their argument into text, and an object can give another text each time.
  if (typeof accountId !== "string") throw new Error("The account id is not plain text");
  if (typeof bucket !== "string") throw new Error("The bucket name is not plain text");
  if (typeof keyPrefix !== "string") throw new Error("The key prefix is not plain text");
  if (!/^(?:[A-Za-z0-9_-]+\/)*$/.test(keyPrefix)) throw new Error("The key prefix is not a list of folders");
  return `${r2Host(accountId)}/${assertBucketName(bucket)}/${keyPrefix}orders/`;
}

/**
 * Only for a drill, which has files below a key prefix and no orders. It checks the request, but NOT whether the order is
 * ACTIVE and NOT whether `allowedHosts` covers the link. The files of real orders have no key prefix, so without one it
 * throws: use `MediaLinkSigner` for them.
 */
export function signMediaLinkUnchecked(
  location: MediaLocation & { keyPrefix: string },
  request: MediaLinkRequest,
  timestampMs: number,
): MediaLink {
  const { accountId, bucket, keyPrefix, credentials } = location;
  if (!keyPrefix) throw new Error("An unchecked link needs a key prefix");
  return signChecked(mediaLinkScope({ accountId, bucket, keyPrefix }), credentials, checkRequest(request), timestampMs);
}

interface CheckedRequest {
  orderId: string;
  filename: string;
  seconds: number;
}

/** Reads each field once, so that what was checked is what gets signed. */
function checkRequest(request: MediaLinkRequest): CheckedRequest {
  const { orderId, filename, use = "playback", expiresInSeconds } = request;
  if (!isOrderId(orderId)) throw new MediaLinkRefusedError("invalid_order_id");
  if (!isFinalFilename(filename)) throw new MediaLinkRefusedError("invalid_filename");
  // `Object.hasOwn` turns its argument into text, so `["print"]` would pass as "print".
  if (typeof use !== "string" || !Object.hasOwn(MEDIA_LINK_MAX_SECONDS, use)) {
    throw new MediaLinkRefusedError("invalid_use");
  }
  const seconds = expiresInSeconds === undefined ? MEDIA_LINK_MAX_SECONDS[use] : expiresInSeconds;
  if (
    !Number.isSafeInteger(seconds) ||
    seconds < MEDIA_LINK_MIN_SECONDS[use] ||
    seconds > MEDIA_LINK_MAX_SECONDS[use]
  ) {
    throw new MediaLinkRefusedError("invalid_expiry");
  }
  return { orderId, filename, seconds };
}

/** `scope` comes from `mediaLinkScope`. */
function signChecked(
  scope: string,
  credentials: R2Location["credentials"],
  request: CheckedRequest,
  timestampMs: number,
): MediaLink {
  const { orderId, filename, seconds } = request;
  const [host = "", ...folders] = `${scope}${orderId}/${filename}`.split("/");
  return {
    method: "GET",
    url: presignUrl(
      { method: "GET", path: `/${folders.join("/")}`, headers: { host } },
      { credentials, region: R2_REGION, timestampMs },
      seconds,
    ),
    // The signed time has no fraction of a second.
    expiresAtMs: (Math.floor(timestampMs / 1000) + seconds) * 1000,
  };
}

/** How far the clock that gave `signedAtMs` can be ahead of this one. */
const CLOCKS_APART_MS = 5 * 60_000;

export interface MediaLinkSignerOptions extends MediaLocation {
  /** Read it from the primary, never from a replica or a cache. */
  orders: Pick<DeletionAuthorizationStore, "getOrder">;
  /**
   * The same entries as in `PRINT_ASSET_ALLOWED_HOSTS`. One must be exactly `mediaLinkScope` of this bucket, or no signer
   * is made. The others are not judged: keep out a wider one, which would also let uploads through that nobody has checked.
   */
  allowedHosts: readonly string[];
  now?: () => number;
}

/**
 * Signs links to the files of ACTIVE orders.
 *
 * Whoever holds a link can read the file until the link expires or the file is gone. Never put one in a log, an error, a
 * receipt or an email. The caller must first check that the requester may see the order: this class only knows its state.
 */
export class MediaLinkSigner {
  // `#`, not `private`: the credentials must stay out of `console.log` and `JSON.stringify`.
  /** Fixed when `allowedHosts` is checked, so that no later change of the options can move the links. */
  readonly #scope: string;
  readonly #credentials: R2Location["credentials"];
  readonly #orders: MediaLinkSignerOptions["orders"];
  readonly #now: () => number;

  constructor(options: MediaLinkSignerOptions) {
    this.#scope = mediaLinkScope(options);
    const wanted = normalizeEntry(this.#scope);
    if (!options.allowedHosts.some((entry) => normalizeEntry(entry) === wanted)) {
      throw new Error("allowedHosts has no entry for exactly the finished files of this media bucket");
    }
    this.#credentials = options.credentials;
    this.#orders = options.orders;
    this.#now = options.now ?? Date.now;
  }

  /** With `signedAtMs`, the link is the same one that was made at that time, and ends when that one does. */
  async sign(request: MediaLinkRequest, signedAtMs?: number): Promise<MediaLink> {
    const checked = checkRequest(request);
    // Before the order is read, so that a slow read makes the link shorter and never longer.
    const now = this.#now();
    const timestampMs = signedAtMs ?? now;
    if (!Number.isSafeInteger(timestampMs) || timestampMs > now + CLOCKS_APART_MS || timestampMs + checked.seconds * 1000 <= now) {
      throw new MediaLinkRefusedError("invalid_expiry");
    }
    // Before signing, so that no link ever exists for an order that is not ACTIVE. After it, for a deletion that began
    // in between.
    await this.#requireActive(checked.orderId);
    const link = signChecked(this.#scope, this.#credentials, checked, timestampMs);
    await this.#requireActive(checked.orderId);
    return link;
  }

  async #requireActive(orderId: string): Promise<void> {
    let state: OrderDeletionState | undefined;
    try {
      state = (await this.#orders.getOrder(orderId))?.deletionState;
    } catch {
      // The adapter's error may hold a connection string or customer data, so nothing of it goes on, not even as `cause`.
      throw new Error("The order store could not be read");
    }
    if (state === undefined) throw new MediaLinkRefusedError("order_not_found");
    if (state !== "ACTIVE") throw new MediaLinkRefusedError("order_not_active");
  }
}

function isOrderId(orderId: string): boolean {
  try {
    assertFencedOrderId(orderId);
    return true;
  } catch {
    return false;
  }
}

/** As the coordinator reads an entry: outer spaces, the case of the host and slashes at the end do not matter. */
function normalizeEntry(entry: string): string {
  const [host = "", ...path] = entry.trim().replace(/\/+$/, "").split("/");
  return [host.toLowerCase(), ...path].join("/");
}
