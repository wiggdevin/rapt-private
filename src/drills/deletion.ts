import { text } from "node:stream/consumers";
import { DeletionDrillError, describeDrillError, runDeletionDrill, type OpenDrillStore } from "../deletion/drill.js";

/** The one place that chooses the store. Until there is a durable one, every operation that needs it stops here. */
const openStore: OpenDrillStore = async () => {
  throw new DeletionDrillError("There is no durable store yet");
};

// One JSON request on stdin, one JSON answer on stdout. After an error: exit code 1 and nothing on stdout.
try {
  const answer = await runDeletionDrill(await text(process.stdin), { env: process.env, openStore });
  process.stdout.write(JSON.stringify(answer));
} catch (error) {
  console.error(`Deletion drill failed: ${describeDrillError(error)}`);
  process.exitCode = 1;
}
