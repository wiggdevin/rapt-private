import { beforeEach, describe, expect, it } from "vitest";
import { checkEdgeHealth, EDGE_HEAD_ALERT_AGE_S } from "../../src/edge/health.js";
import { edition, HEAD_PATH, newSigner, pin, setup, shardPaths, snapshot, T0, type World } from "./support.js";

describe("edge health", () => {
  let w: World;
  const check = (keys = w.keys) => checkEdgeHealth({ store: w.store, trustedKeys: keys, now: w.clock.now });

  beforeEach(async () => {
    w = setup();
    await w.publisher().bootstrap({ generation: 5 });
  });

  it("describes a good head", async () => {
    w.clock.ms += 30_000;
    expect(await check()).toEqual({
      status: "ok",
      problems: [],
      head: { ageSeconds: 30, generation: 5, ledgerEpoch: 1, ledgerSeq: 10, expiresAt: new Date(T0 + 600_000).toISOString() },
    });
  });

  it("alerts when the publisher stops, long before cards stop, and clears when it is back", async () => {
    expect(EDGE_HEAD_ALERT_AGE_S).toBe(180);
    const minutes: string[] = [];
    // One check a minute. The publisher dies after minute 2 and is back at minute 8.
    for (let minute = 1; minute <= 9; minute++) {
      w.clock.ms += 60_000;
      if (minute <= 2 || minute >= 8) await w.publisher().publish();
      minutes.push((await check()).status);
    }
    expect(minutes).toEqual(["ok", "ok", "ok", "ok", "ok", "alert", "alert", "ok", "ok"]);
    // The first alert came 240 s after the last head, which lasts 600 s.
  });

  it("alerts when the head is one second too old", async () => {
    w.clock.ms += 180_000;
    expect((await check()).problems).toEqual([]);
    w.clock.ms += 1000;
    expect((await check()).problems).toEqual(["head_too_old"]);
  });

  it("alerts when a head with a short life has expired", async () => {
    w.clock.ms += 60_000;
    await w.publisher({ ttlSeconds: 60 }).publish();
    w.clock.ms += 59_999;
    expect((await check()).problems).toEqual([]);
    w.clock.ms += 1;
    expect((await check()).problems).toEqual(["head_too_old"]);
  });

  it("names every other problem", async () => {
    expect((await check(pin(newSigner("other")))).problems).toEqual(["head_untrusted"]);
    w.clock.ms -= 121_000;
    expect((await check()).problems).toEqual(["head_from_future"]);
    w.clock.ms = T0;
    const [path] = shardPaths(w) as [string];
    const shard = w.r2.objects.get(path)!;
    w.r2.objects.set(path, { ...shard, body: shard.body.slice(0, 20) });
    expect(await check()).toMatchObject({ status: "alert", problems: ["shard_missing_or_altered"], head: { generation: 5 } });
    w.r2.objects.delete(path);
    expect((await check()).problems).toEqual(["shard_missing_or_altered"]);
    w.r2.objects.delete(HEAD_PATH);
    expect(await check()).toEqual({ status: "alert", problems: ["head_missing"], head: null });
    w.r2.before = () => new Response("", { status: 503 });
    expect(await check()).toEqual({ status: "alert", problems: ["store_unreachable"], head: null });
  });

  it("one shard that cannot be read does not hide a lost one after it", async () => {
    w = setup();
    w.ledger.current = snapshot({ activeEditions: Array.from({ length: 1400 }, (_, i) => edition(`e-${i}`)) });
    await w.publisher().bootstrap({ generation: 1 });
    const paths = shardPaths(w);
    const read = new Set<string>();
    w.r2.objects.delete(paths.at(-1)!);
    w.r2.before = (_, path) => {
      read.add(path);
      return path === paths[0] ? new Response("", { status: 503 }) : undefined;
    };
    const { status, problems, head } = await check();
    expect({ status, problems: [...problems].sort() }).toEqual({
      status: "alert",
      problems: ["shard_missing_or_altered", "store_unreachable"],
    });
    expect(head).toMatchObject({ generation: 1 });
    expect(read.size).toBe(1 + paths.length);
  });
});
