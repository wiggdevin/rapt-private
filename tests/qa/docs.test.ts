import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { QA_APPROVAL_CHECKLIST_REVISION } from "../../src/qa/evidence.js";
import { QA_REASONS } from "../../src/qa/reasons.js";

const readme = readFileSync(new URL("../../docs/qa/README.md", import.meta.url), "utf8");

it("docs/qa lists every reason code exactly as the code defines it", () => {
  const rows = Object.entries(QA_REASONS).map(
    ([code, r]) => `| \`${code}\` | ${r.disposition} | ${r.label} | ${r.reviewerHint} | ${r.disposition === "reject" ? "n/a" : r.humanMayApprove ? "yes" : "**no**"} |`,
  );
  const table = ["| Code | Outcome | Label | Hint for the reviewer | Human may approve |", "|---|---|---|---|---|", ...rows].join("\n");
  const documented = readme.split("<!-- reason-table:start -->\n")[1]?.split("\n<!-- reason-table:end -->")[0];
  expect(documented).toBe(table);
});

it("the approval checklist cannot change without a new revision", () => {
  const checklist = readme.split("<!-- approval-checklist:start -->\n")[1]?.split("\n<!-- approval-checklist:end -->")[0] ?? "";
  expect(checklist).toContain(`Checklist revision: ${QA_APPROVAL_CHECKLIST_REVISION}\n`);
  // Changed the list? Raise the revision in both places, then add its hash here. Never edit an old entry.
  const revisions: Record<number, string> = {
    1: "3ca6b87eda246ab2cbd8cd0223b18ba92c48fb1781980a08bb0d99e337eca14a",
  };
  expect(createHash("sha256").update(checklist).digest("hex")).toBe(revisions[QA_APPROVAL_CHECKLIST_REVISION]);
});
