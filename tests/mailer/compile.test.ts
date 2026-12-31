import { fileURLToPath } from "node:url";
import ts from "typescript";
import { expect, it } from "vitest";

// Vitest removes the types without checking them. Without this, a `@ts-expect-error` in these tests would prove nothing.
it("the mailer tests compile, with every type error they expect", () => {
  const path = fileURLToPath(new URL("./tsconfig.json", import.meta.url));
  const config = ts.getParsedCommandLineOfConfigFile(path, {}, {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic: (problem) => {
      throw new Error(ts.flattenDiagnosticMessageText(problem.messageText, "\n"));
    },
  });
  if (!config) throw new Error("tests/mailer/tsconfig.json cannot be read");
  expect(config.fileNames).toContain(fileURLToPath(import.meta.url));
  const problems = [...config.errors, ...ts.getPreEmitDiagnostics(ts.createProgram(config.fileNames, config.options))];
  const lines = problems.map(({ file, start, code, messageText }) => {
    const at = file && start !== undefined ? `${file.fileName}:${file.getLineAndCharacterOfPosition(start).line + 1}` : "";
    return `${at} TS${code} ${ts.flattenDiagnosticMessageText(messageText, "\n")}`;
  });
  expect(lines).toEqual([]);
}, 120_000);
