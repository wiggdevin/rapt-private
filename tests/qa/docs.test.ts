import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { QA_REASONS } from "../../src/qa/reasons.js";

it("docs/qa lists every reason code exactly as the code defines it", () => {
  const rows = Object.entries(QA_REASONS).map(
    ([code, r]) => `| \`${code}\` | ${r.disposition} | ${r.label} | ${r.reviewerHint} | ${r.disposition === "reject" ? "n/a" : r.humanMayApprove ? "yes" : "**no**"} |`,
  );
  const table = ["| Code | Outcome | Label | Hint for the reviewer | Human may approve |", "|---|---|---|---|---|", ...rows].join("\n");
  const readme = readFileSync(new URL("../../docs/qa/README.md", import.meta.url), "utf8");
  const documented = readme.split("<!-- reason-table:start -->\n")[1]?.split("\n<!-- reason-table:end -->")[0];
  expect(documented).toBe(table);
});
