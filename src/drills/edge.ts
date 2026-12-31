import { text } from "node:stream/consumers";
import { describeDrillError, runEdgeDrill } from "../edge/drill.js";

// One JSON request on stdin, one JSON answer on stdout. After an error: exit code 1 and nothing on stdout.
try {
  const answer = await runEdgeDrill(await text(process.stdin), { env: process.env });
  process.stdout.write(JSON.stringify(answer));
} catch (error) {
  console.error(`Edge drill failed: ${describeDrillError(error)}`);
  process.exitCode = 1;
}
