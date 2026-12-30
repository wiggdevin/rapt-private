import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { authConfigFromEnv } from "../../src/auth/index.js";

const valid = () => ({
  BETTER_AUTH_SECRET: randomBytes(32).toString("hex"),
  BETTER_AUTH_URL: "https://console.example.test",
  PASSKEY_RP_ID: "example.test",
  PASSKEY_RP_NAME: "Test console",
});

describe("sign-in configuration", () => {
  it("reads the four fixed names", () => {
    const env = valid();
    expect(authConfigFromEnv(env)).toEqual({ secret: env.BETTER_AUTH_SECRET, origin: "https://console.example.test", rpId: "example.test", rpName: "Test console" });
  });

  it.each(["BETTER_AUTH_SECRET", "BETTER_AUTH_URL", "PASSKEY_RP_ID", "PASSKEY_RP_NAME"] as const)("fails closed and names %s when it is missing", (name) => {
    const env = { ...valid(), [name]: undefined };
    expect(() => authConfigFromEnv(env)).toThrow(name);
  });

  it.each([
    ["a short secret", { BETTER_AUTH_SECRET: "leaky-value" }],
    ["plain http", { BETTER_AUTH_URL: "http://leaky-value.example.test" }],
    ["a URL with a path", { BETTER_AUTH_URL: "https://console.example.test/leaky-value" }],
    ["a passkey id for another site", { PASSKEY_RP_ID: "leaky-value.test" }],
    ["a passkey id for a whole top-level domain", { PASSKEY_RP_ID: "test" }],
  ])("refuses %s without repeating the value", (_name, change) => {
    try {
      authConfigFromEnv({ ...valid(), ...change });
    } catch (error) {
      expect(String(error)).toMatch(/BETTER_AUTH|PASSKEY/);
      expect(String(error)).not.toContain("leaky-value");
      return;
    }
    throw new Error("expected a refusal");
  });
});
