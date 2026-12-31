import { describe, expect, it } from "vitest";
import { SCALE, forAll } from "./harness.js";

/** The other property tests are only worth what the harness is worth, so it is tested too. */
describe("property harness", () => {
  it("finds a counterexample and shrinks it to the boundary", () => {
    expect(() =>
      forAll(
        (s) => s.int(1_000_000),
        (n) => expect(n).toBeLessThan(5000),
      ),
    ).toThrow(/Smallest failing value: 5000\n/);
  });

  it("drops the list items and characters a failure does not need", () => {
    expect(() =>
      forAll(
        (s) => s.list(0, 20, () => s.pick(["a", "b", "c", "\u200b"])),
        (items) => expect(items).not.toContain("\u200b"),
      ),
    ).toThrow('Smallest failing value: ["\\u{200b}"]\n');
  });

  it("runs the requested number of cases when nothing fails", () => {
    let runs = 0;
    forAll(
      (s) => s.bool(),
      () => {
        runs++;
      },
      25,
    );
    expect(runs).toBe(25 * SCALE);
  });
});
