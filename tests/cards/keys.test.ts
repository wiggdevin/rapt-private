import { expect, it } from "vitest";
import { createCardKeys } from "../../src/cards/keys.js";

const keys = createCardKeys(Buffer.alloc(32, 7));

it("makes the same link for a card each time, and another one for every other card", () => {
  const secrets = Array.from({ length: 1_000 }, (_, i) => keys.secretOf(`copy_${i}`));
  expect(new Set(secrets).size).toBe(1_000);
  for (const secret of secrets) expect(secret).toMatch(/^[A-Za-z0-9_-]{22}$/);
  expect(createCardKeys(Buffer.alloc(32, 7)).secretOf("copy_1")).toBe(secrets[1]);
  expect(keys.hashOf(secrets[1]!)).toMatch(/^[0-9a-f]{64}$/);
});

it("never changes what is printed already", () => {
  // Cards in people's hands depend on these three. If one differs, no card that was printed before can play.
  expect([keys.keyId, keys.secretOf("copy_1"), keys.hashOf(keys.secretOf("copy_1"))]).toMatchInlineSnapshot(`
    [
      "eb4a3d3f",
      "ZoyERPbgXCbUPsmwIHbRrQ",
      "c251a104d4ca4b6ac8c8b2748a373665950399d63bf82ed46adde25f9c707bfe",
    ]
  `);
});

it("gives another master key another id, other secrets and other hashes", () => {
  const other = createCardKeys(Buffer.alloc(32, 8));
  expect(other.keyId).not.toBe(keys.keyId);
  expect(other.secretOf("copy_1")).not.toBe(keys.secretOf("copy_1"));
  expect(other.hashOf("same")).not.toBe(keys.hashOf("same"));
});

it("refuses a short key and a malformed copy id, without repeating either", () => {
  expect(() => createCardKeys(Buffer.alloc(31))).toThrow("at least 32 bytes");
  for (const id of ["", "a b", "a@example.test", "x".repeat(129), "copy_1\n"]) expect(() => keys.secretOf(id)).toThrow(/^A copy id is malformed$/);
});
