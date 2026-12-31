import { describe, expect, it } from "vitest";
import { safeDbError } from "../../src/db/errors.js";

describe("safe database errors", () => {
  it("finds the Postgres error under the errors that wrap it", () => {
    const postgres = Object.assign(new Error("Key (email)=(person@example.test) already exists."), {
      code: "23505",
      constraint: "people_email_idx",
      table: "people",
    });
    const wrapped = new Error("outer", { cause: new Error("Failed query: person@example.test", { cause: postgres }) });
    expect(safeDbError(wrapped)).toEqual({ sqlState: "23505", constraint: "people_email_idx", table: "people" });
    expect(safeDbError(new Error("no answer"))).toEqual({ sqlState: null, constraint: null, table: null });
  });
});
