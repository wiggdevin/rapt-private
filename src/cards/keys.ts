import { createHash, createHmac, hkdfSync } from "node:crypto";

/**
 * The secrets in the printed links. A card's secret follows from its copy id, so it is stored nowhere: whoever holds the
 * master key can make the link again, for example after a crash or for a reprint. The database and the ledger keep only
 * a keyed hash of it.
 *
 * Both keys come from the master key. Looking a card up takes the hash key alone, and that one cannot make a link.
 */
export interface CardKeys {
  /** Printed in the link, and stored with each card. It follows from the hash key, so another key has another id. */
  readonly keyId: string;
  /** 128 bits in base64url, 22 characters. Only ever for the artwork: never log or store it. */
  secretOf(copyId: string): string;
  /** What `card_entitlements.secret_hmac_hex` and the ledger's `credential_hash` hold. */
  hashOf(secret: string): string;
}

export function createCardKeys(masterKey: Buffer): CardKeys {
  if (!Buffer.isBuffer(masterKey) || masterKey.length < 32) throw new Error("The card master key needs at least 32 bytes");
  const derive = (key: Buffer, info: string) => Buffer.from(hkdfSync("sha256", key, "", info, 32));
  const secretKey = derive(masterKey, "rapt-card-secret-v1");
  const hashKey = derive(masterKey, "rapt-card-hash-v1");
  // Hashed once more, because this part is printed on every card.
  const keyId = createHash("sha256").update(derive(hashKey, "rapt-card-key-id-v1")).digest("hex").slice(0, 8);
  return {
    keyId,
    secretOf(copyId) {
      // The id stays out of the message, which may be logged.
      if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(copyId)) throw new Error("A copy id is malformed");
      return createHmac("sha256", secretKey).update(copyId).digest().subarray(0, 16).toString("base64url");
    },
    hashOf: (secret) => createHmac("sha256", hashKey).update(secret).digest("hex"),
  };
}
