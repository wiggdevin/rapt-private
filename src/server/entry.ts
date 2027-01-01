import { realpathSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";

/** Whether Node was started with this module, so that importing it starts nothing. Takes `import.meta.url`. */
export function isDirectEntry(moduleUrl: string): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(fileURLToPath(moduleUrl)) === realpathSync(entry);
  } catch {
    return moduleUrl === pathToFileURL(entry).href;
  }
}
