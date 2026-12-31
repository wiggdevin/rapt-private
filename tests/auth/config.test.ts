import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { ACTION_ROLES, CONSOLE_ROLES, authConfigFromEnv, clientNetwork, rolesFor, type ActionName } from "../../src/auth/index.js";

const valid = () => ({
  BETTER_AUTH_SECRET: randomBytes(32).toString("hex"),
  BETTER_AUTH_URL: "https://console.example.test",
  PASSKEY_RP_ID: "example.test",
  PASSKEY_RP_NAME: "Test console",
});

describe("sign-in configuration", () => {
  it("reads the four fixed names", () => {
    const env = valid();
    expect(authConfigFromEnv(env)).toEqual({ secret: env.BETTER_AUTH_SECRET, origin: "https://console.example.test", rpId: "example.test", rpName: "Test console", sessionIdleMinutes: 30 });
  });

  it("takes an idle limit from 5 to 60 minutes, and localhost as a passkey id", () => {
    for (const minutes of ["5", "60"]) expect(authConfigFromEnv({ ...valid(), AUTH_SESSION_IDLE_MINUTES: minutes }).sessionIdleMinutes).toBe(Number(minutes));
    expect(authConfigFromEnv({ ...valid(), BETTER_AUTH_URL: "http://localhost:3000", PASSKEY_RP_ID: "localhost" }).rpId).toBe("localhost");
  });

  it.each(["BETTER_AUTH_SECRET", "BETTER_AUTH_URL", "PASSKEY_RP_ID", "PASSKEY_RP_NAME"] as const)("fails closed and names %s when it is missing", (name) => {
    const env = { ...valid(), [name]: undefined };
    expect(() => authConfigFromEnv(env)).toThrow(name);
  });

  it.each([
    ["a short secret", { BETTER_AUTH_SECRET: "leaky-value" }],
    ["a long secret of one repeated character", { BETTER_AUTH_SECRET: "a".repeat(32) }],
    ["an idle limit below five minutes", { AUTH_SESSION_IDLE_MINUTES: "4" }],
    ["an idle limit above an hour", { AUTH_SESSION_IDLE_MINUTES: "61" }],
    ["an idle limit that is not a whole number", { AUTH_SESSION_IDLE_MINUTES: "10.5" }],
    ["an idle limit in words", { AUTH_SESSION_IDLE_MINUTES: "leaky-value" }],
    ["an IP address as the passkey id", { BETTER_AUTH_URL: "http://127.0.0.1:3000", PASSKEY_RP_ID: "127.0.0.1" }],
    ["a bare number as the passkey id", { BETTER_AUTH_URL: "http://127.0.0.1:3000", PASSKEY_RP_ID: "1" }],
    ["plain http", { BETTER_AUTH_URL: "http://leaky-value.example.test" }],
    ["a URL with a path", { BETTER_AUTH_URL: "https://console.example.test/leaky-value" }],
    ["a passkey id for another site", { PASSKEY_RP_ID: "leaky-value.test" }],
    ["a passkey id for a whole top-level domain", { PASSKEY_RP_ID: "test" }],
  ])("refuses %s without repeating the value", (_name, change) => {
    try {
      authConfigFromEnv({ ...valid(), ...change });
    } catch (error) {
      expect(String(error)).toMatch(/BETTER_AUTH|PASSKEY|AUTH_SESSION/);
      expect(String(error)).not.toContain("leaky-value");
      return;
    }
    throw new Error("expected a refusal");
  });
});

describe("action roles", () => {
  it("freezes both the policy and every list returned to callers", () => {
    expect(Object.isFrozen(ACTION_ROLES)).toBe(true);
    expect(Object.isFrozen(CONSOLE_ROLES)).toBe(true);
    for (const list of Object.values(ACTION_ROLES)) expect(Object.isFrozen(list)).toBe(true);
    expect(rolesFor("auth.create_invite")).toEqual(["owner"]);
    expect(rolesFor("auth.session")).toBe(CONSOLE_ROLES);
    expect(rolesFor("constructor" as ActionName)).toBeNull();
  });
});

describe("client networks", () => {
  it.each([
    ["192.0.2.1", "192.0.2.1"],
    [" 192.000.002.001:8443 ", "192.0.2.1"],
    ["010.001.002.003", "10.1.2.3"],
    ["[::ffff:192.0.2.1]:443", "192.0.2.1"],
    ["::ffff:c000:0201", "192.0.2.1"],
    ["::ffff:192.000.002.001", "192.0.2.1"],
    ["2001:0DB8:1:2:3:4:5:443", "2001:db8:1:2::/64"],
    [" [2001:db8:1:2::1]:443 ", "2001:db8:1:2::/64"],
    ["[fe80::1%en0]:1234", "fe80:0:0:0::/64"],
    ["::1", "0:0:0:0::/64"],
    ["[]", ""],
    ["[]:443", ""],
    ["%en0", ""],
    ["   ", ""],
  ])("normalizes %s", (address, expected) => {
    expect(clientNetwork(address)).toBe(expected);
  });
});
