import { STRIPE_PORT_CONFORMANCE } from "./dist/tests/stripe/conformance-kit.js";
import { makeStore } from "./adapter.mjs";

const mistakes = process.argv.slice(2);
async function suite(mistake) {
  const failed = [];
  const started = performance.now();
  let slowest = ["", 0];
  for (const { name, run } of STRIPE_PORT_CONFORMANCE) {
    const at = performance.now();
    try { await run(makeStore(mistake)); } catch (error) { failed.push(`${name.slice(0, 70)} :: ${String(error.message).split("\n")[0]}`); }
    const took = performance.now() - at;
    if (took > slowest[1]) slowest = [name, took];
  }
  console.log(`## ${mistake ?? "correct adapter"}: ${STRIPE_PORT_CONFORMANCE.length - failed.length} pass, ${failed.length} fail, ${((performance.now() - started) / 1000).toFixed(1)}s, slowest ${(slowest[1] / 1000).toFixed(1)}s (${slowest[0].slice(0, 50)})`);
  for (const line of failed) console.log("   " + line);
}
for (const mistake of mistakes.length ? mistakes : [null]) await suite(mistake === "none" ? null : mistake);
