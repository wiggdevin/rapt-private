import { describe, expect, it } from "vitest";
import { PlaneCDatabase } from "../../src/db/client.js";
import { connectionConfigFromEnv, isLocalHost, poolMaxFromEnv } from "../../src/db/config.js";

// Assembled at runtime so no credential-shaped literal is committed.
const url = (host: string, query = "") => `postgres://user:${"pw".repeat(4)}@${host}/db${query}`;

describe("connection configuration", () => {
  it("requires verified TLS for a remote host and none for a local one", () => {
    expect(connectionConfigFromEnv("DATABASE_URL", { DATABASE_URL: url("db.example.test:6543") })).toMatchObject({
      port: 6543,
      ssl: { rejectUnauthorized: true },
    });
    expect(connectionConfigFromEnv("DATABASE_URL", { DATABASE_URL: url("127.0.0.1:5432") }).ssl).toBe(false);
  });

  it("takes the folder of a Unix socket without TLS, but never from a URL", async () => {
    expect(isLocalHost("/var/run/postgresql")).toBe(true);
    await new PlaneCDatabase({ host: "/var/run/postgresql" }).close(0);
    expect(() => new PlaneCDatabase({ host: "var/run/postgresql" })).toThrow(/remote database/);
    for (const host of ["%2Fvar%2Frun%2Fpostgresql", "%2fvar"]) {
      expect(connectionConfigFromEnv("DATABASE_URL", { DATABASE_URL: url(host) })).toMatchObject({ ssl: { rejectUnauthorized: true } });
    }
  });

  it.each(["disable", "no-verify", "prefer", "allow"])("refuses sslmode=%s for a remote host", (mode) => {
    expect(() => connectionConfigFromEnv("DATABASE_URL", { DATABASE_URL: url("db.example.test", `?sslmode=${mode}`) })).toThrow(
      /sslmode/,
    );
  });

  it("never quotes the connection string in an error", () => {
    for (const bad of ["not a url with-secret", "mysql://u:with-secret@h/db", url("h", "?with-secret=1"), "postgres://:with-secret@h/db"]) {
      try {
        connectionConfigFromEnv("DATABASE_URL", { DATABASE_URL: bad });
        expect.unreachable();
      } catch (error) {
        expect((error as Error).message).toContain("DATABASE_URL");
        expect((error as Error).message).not.toContain("with-secret");
      }
    }
    expect(() => connectionConfigFromEnv("DATABASE_DIRECT_URL", {})).toThrow("DATABASE_DIRECT_URL is not set");
  });

  it("decodes the user, the password and the database name", () => {
    const [user, password, database] = ["a@b", "p@ss/w:rd%", "d b"];
    const raw = `postgres://${encodeURIComponent(user)}:${encodeURIComponent(password)}@localhost/${encodeURIComponent(database)}`;
    expect(connectionConfigFromEnv("DATABASE_URL", { DATABASE_URL: raw })).toMatchObject({ user, password, database });
  });

  it("validates DATABASE_POOL_MAX", () => {
    expect(poolMaxFromEnv({ DATABASE_POOL_MAX: "50" })).toBe(50);
    expect(poolMaxFromEnv({ DATABASE_POOL_MAX: "12" })).toBe(12);
    for (const bad of ["0", "51", "-1", "1.5", "ten"]) {
      expect(() => poolMaxFromEnv({ DATABASE_POOL_MAX: bad })).toThrow(/DATABASE_POOL_MAX/);
    }
  });
});
