import { randomBytes } from "node:crypto";

/**
 * New primary key such as `ord_3v9k...`. 130 random bits in lowercase base32, so ids are safe in
 * URLs and storage paths and reveal nothing about volume.
 */
export function newId(prefix: string): string {
  if (!/^[a-z][a-z0-9]{1,9}$/.test(prefix)) throw new Error("id prefix must be 2-10 lowercase characters");
  const alphabet = "0123456789abcdefghjkmnpqrstvwxyz";
  let out = "";
  for (const byte of randomBytes(26)) out += alphabet[byte & 31];
  return `${prefix}_${out}`;
}
