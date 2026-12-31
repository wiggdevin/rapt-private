import { writeSync } from "node:fs";
import { text } from "node:stream/consumers";
import { sql } from "drizzle-orm";
import { PlaneCDatabase } from "../db/client.js";
import { PostgresDeletionStore } from "../db/deletion-store.js";
import { runMigrations } from "../db/migrate.js";
import { DeletionDrillError, describeDrillError, runDeletionDrill, type OpenDrillStore } from "../deletion/drill.js";

function stop(reason: "Unexpected error" | "Out of time"): never {
  try { writeSync(2, `Deletion drill failed: ${reason}\n`); }
  finally { process.exit(1); }
}

process.on("uncaughtException", () => stop("Unexpected error"));
process.on("unhandledRejection", () => stop("Unexpected error"));

const openStore: OpenDrillStore = async (env, { op, deleteOrder }) => {
  const { PGHOST: host, PGPORT: port, PGDATABASE: database, PGUSER: user } = env;
  if (host !== "127.0.0.1" || user !== "postgres" || database !== "drills" ||
      !port || !/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65535) {
    throw new DeletionDrillError("Expected the job-local PostgreSQL database");
  }
  const connection = { host, port: Number(port), database, user, ssl: false };
  let calls = 0;
  const onQuery = () => { calls++; };
  if (op === "prepare") await runMigrations(connection, { onQuery });
  const client = new PlaneCDatabase(connection, { onQuery });
  const { db } = client;
  return {
    store: new PostgresDeletionStore(client, deleteOrder),
    statements: () => calls,
    close: async () => { await client.close(); },
    async bind(orderId, location, artworkSha256) {
      // Job-local drill metadata only. A conflicting prepare must never replace the first binding.
      if (op === "prepare") {
        await client.withTransaction(async tx => {
          await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('drill_deletion_runs', 0))`);
          await tx.execute(sql`create table if not exists drill_deletion_runs (
            order_id text primary key, location text not null, artwork_sha256 text not null,
            ticket text, listing jsonb
          )`);
        });
        await db.execute(sql`insert into drill_deletion_runs (order_id, location, artwork_sha256)
          values (${orderId}, ${location}, ${artworkSha256}) on conflict do nothing`);
      }
      const { rows } = await db.execute<{ artwork_sha256: string }>(sql`select artwork_sha256
        from drill_deletion_runs where order_id = ${orderId} and location = ${location}`);
      const digest = rows[0]?.artwork_sha256;
      if (!digest || (artworkSha256 !== undefined && artworkSha256 !== digest)) {
        throw new DeletionDrillError("The prepared order does not match this run");
      }
      return digest;
    },
    async recordListing(orderId, ticketId, counts) {
      // Retain the first complete listing across retries, even if a sweep died after removing the artwork.
      const result = await db.execute(sql`update drill_deletion_runs
        set ticket = ${ticketId}, listing = coalesce(listing, ${JSON.stringify(counts)}::jsonb)
        where order_id = ${orderId} and (ticket is null or ticket = ${ticketId})`);
      if (result.rowCount !== 1) throw new DeletionDrillError("The vendor ticket does not match this run");
    },
  };
};

// The coordinator also enforces a deadline and a 64 KiB pipe limit.
const deadline = setTimeout(() => stop("Out of time"), 59_000);
try {
  const answer = await runDeletionDrill(await text(process.stdin), { env: process.env, openStore });
  const output = JSON.stringify(answer);
  if (Buffer.byteLength(output) > 65_536) throw new DeletionDrillError("Answer too large");
  process.stdout.write(output);
} catch (error) {
  console.error(`Deletion drill failed: ${describeDrillError(error)}`);
  process.exitCode = 1;
} finally {
  clearTimeout(deadline);
}
