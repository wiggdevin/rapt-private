import { beforeEach, describe, expect, it } from "vitest";
import { InMemoryMailSuppression, type MailSuppressionReason } from "../../src/mailer/suppression.js";

const PAT = "pat@example.com";
const SAM = "sam@example.com";

/** A list whose reads wait until the test releases them, and which says when a read has started. */
class SlowList extends InMemoryMailSuppression {
  private readonly reads = new Map<string, { entered: () => void; gate: Promise<void> }>();

  /** The next read of this address waits. */
  holdRead(address: string): { entered: Promise<void>; release: () => void } {
    let entered = (): void => {};
    let release = (): void => {};
    const hasEntered = new Promise<void>((resolve) => (entered = resolve));
    const gate = new Promise<void>((resolve) => (release = resolve));
    this.reads.set(address, { entered, gate });
    return { entered: hasEntered, release };
  }

  override async isSuppressed(address: string): Promise<boolean> {
    const held = this.reads.get(address);
    this.reads.delete(address);
    held?.entered();
    await held?.gate;
    return super.isSuppressed(address);
  }
}

/** Lets everything run that does not wait for the test. No clock is involved. */
const idle = () => new Promise<void>((resolve) => setImmediate(resolve));

describe("suppression lock", () => {
  let list: SlowList;
  let log: string[];
  beforeEach(() => {
    list = new SlowList();
    log = [];
  });
  const send = (address: string, name = `start ${address}`) =>
    list.whileNotSuppressed(address, () => void log.push(name));
  const complain = (...addresses: string[]) =>
    list
      .transaction(addresses, (add) => addresses.forEach((address) => add(address, "complaint")))
      .then(() => log.push(`stored ${addresses.join(" ")}`));
  /** An email whose read has begun and waits, so it holds its address. */
  const heldSend = async (address: string) => {
    const read = list.holdRead(address);
    const result = send(address);
    await read.entered;
    return { release: read.release, result };
  };

  it("starts for an address that is not listed, and never for one that is", async () => {
    expect(await send(PAT)).toBe(true);
    await list.suppress(PAT, "hard_bounce");
    expect(await send(PAT)).toBe(false);
    expect(log).toEqual([`start ${PAT}`]);
    expect(list.reasonFor(PAT)).toBe("hard_bounce");
  });

  it.each<[string, () => Promise<unknown>]>([
    ["suppress", () => list.suppress(PAT, "complaint").then(() => log.push(`stored ${PAT}`))],
    ["transaction", () => complain(PAT)],
  ])("%s waits until an email that was already reading has started", async (_name, store) => {
    const email = await heldSend(PAT);
    const storing = store();
    await idle();
    expect(log).toEqual([]);
    expect(list.reasonFor(PAT)).toBeUndefined();
    email.release();
    expect(await email.result).toBe(true);
    await storing;
    expect(log).toEqual([`start ${PAT}`, `stored ${PAT}`]);
    expect(await send(PAT)).toBe(false);
  });

  it("does not make another address wait", async () => {
    const email = await heldSend(PAT);
    void complain(SAM);
    void send("kim@example.com");
    await idle();
    expect([...log].sort()).toEqual(["start kim@example.com", `stored ${SAM}`]);
    email.release();
    await email.result;
  });

  it.each([[[PAT, SAM]], [[SAM, PAT]]])("a transaction for %j waits for the emails to both", async (addresses) => {
    for (const [first, second] of [[PAT, SAM], [SAM, PAT]] as const) {
      list = new SlowList();
      log = [];
      const emails = { [PAT]: await heldSend(PAT), [SAM]: await heldSend(SAM) };
      const storing = complain(...addresses);
      emails[first]!.release();
      await idle();
      expect(log).toEqual([`start ${first}`]);
      expect(list.reasonFor(first)).toBeUndefined();
      emails[second]!.release();
      await storing;
      expect([list.reasonFor(PAT), list.reasonFor(SAM)]).toEqual(["complaint", "complaint"]);
    }
  });

  it("a transaction holds back later emails to each of its addresses, and they see what it stored", async () => {
    let commit = (): void => {};
    const storing = list.transaction([PAT, SAM], async (add) => {
      await new Promise<void>((resolve) => (commit = resolve));
      add(PAT, "complaint");
      add(SAM, "complaint");
    });
    const emails = [send(PAT), send(SAM)];
    await idle();
    expect(log).toEqual([]);
    commit();
    await storing;
    expect(await Promise.all(emails)).toEqual([false, false]);
    expect(log).toEqual([]);
  });

  it("two transactions with the same addresses in another order both finish", async () => {
    await Promise.all([complain(PAT, SAM), complain(SAM, PAT)]);
    expect(log).toHaveLength(2);
  });

  it("keeps the order when the first is done while the second still works", async () => {
    const first = await heldSend(PAT);
    const read = list.holdRead(PAT);
    const second = send(PAT, "second");
    first.release();
    await read.entered;
    const third = complain(PAT);
    await idle();
    expect(log).toEqual([`start ${PAT}`]);
    read.release();
    expect(await second).toBe(true);
    await third;
    expect(log).toEqual([`start ${PAT}`, "second", `stored ${PAT}`]);
  });

  it("unlocks after an error, and keeps nothing about an address that nobody uses", async () => {
    await expect(list.whileNotSuppressed(PAT, () => { throw new Error("start failed"); })).rejects.toThrow("start failed");
    await expect(list.transaction([PAT, SAM], () => { throw new Error("db down"); })).rejects.toThrow("db down");
    await Promise.all([send(PAT), send(PAT), complain(PAT, SAM)]);
    expect(log).toEqual([`start ${PAT}`, `start ${PAT}`, `stored ${PAT} ${SAM}`]);
    expect((list as unknown as { queues: Map<string, unknown> }).queues.size).toBe(0);
  });
});

describe("start", () => {
  it("runs in the same step in which the answer of the read arrives", async () => {
    let answer = (_suppressed: boolean): void => {};
    class Answering extends InMemoryMailSuppression {
      override isSuppressed(): Promise<boolean> {
        return new Promise((resolve) => (answer = resolve));
      }
    }
    const log: string[] = [];
    const email = new Answering().whileNotSuppressed(PAT, () => void log.push("start"));
    await idle();
    answer(false);
    queueMicrotask(() => log.push("next step"));
    await email;
    expect(log).toEqual(["start", "next step"]);
  });

  it("must not be async; if one gets past the types, the address stays locked until it is done", async () => {
    const list = new InMemoryMailSuppression();
    const log: string[] = [];
    let open = (): void => {};
    const gate = new Promise<void>((resolve) => (open = resolve));
    const slow = async () => {
      await gate;
      log.push("request");
    };
    // @ts-expect-error An async start is refused by the types.
    const email = list.whileNotSuppressed(PAT, slow);
    const storing = list.suppress(PAT, "complaint").then(() => log.push("stored"));
    await idle();
    expect(list.reasonFor(PAT)).toBeUndefined();
    open();
    expect(await email).toBe(true);
    await storing;
    expect(log).toEqual(["request", "stored"]);
  });

  it("an async one that fails is reported to the caller and unlocks the address", async () => {
    // Vitest fails the run when a rejected promise is left unhandled.
    const list = new InMemoryMailSuppression();
    const failing = async () => {
      await idle();
      throw new Error("start failed");
    };
    // @ts-expect-error An async start is refused by the types.
    await expect(list.whileNotSuppressed(PAT, failing)).rejects.toThrow("start failed");
    await list.suppress(PAT, "complaint");
    expect(list.reasonFor(PAT)).toBe("complaint");
  });
});

describe("suppression transaction", () => {
  type Add = (address: string, reason: MailSuppressionReason) => void;
  const refusal = "This suppression transaction does not hold that address";
  let list: SlowList;
  let started: string[];
  beforeEach(() => {
    list = new SlowList();
    started = [];
  });
  /** Runs `attack` while an email to Sam has passed no check yet but holds the address. It must still start. */
  const whileSamIsReading = async (attack: () => Promise<void>) => {
    const read = list.holdRead(SAM);
    const email = list.whileNotSuppressed(SAM, () => void started.push(SAM));
    await read.entered;
    await attack();
    expect(list.reasonFor(SAM)).toBeUndefined();
    read.release();
    expect(await email).toBe(true);
    expect(started).toEqual([SAM]);
    expect(list.reasonFor(SAM)).toBeUndefined();
  };

  it("refuses an address it was not opened for, and then stores nothing at all", async () => {
    await whileSamIsReading(async () => {
      const writing = list.transaction([PAT], (add) => {
        add(PAT, "complaint");
        add(SAM, "complaint");
      });
      await expect(writing).rejects.toThrow(refusal);
    });
    expect(list.reasonFor(PAT)).toBeUndefined();
  });

  it.each(["ended", "failed"])("refuses a kept callback after the task %s", async (how) => {
    let kept: Add = () => {};
    const writing = list.transaction([SAM], async (add) => {
      kept = add;
      await idle();
      if (how === "failed") throw new Error("db down");
    });
    await writing.catch(() => {});
    await whileSamIsReading(async () => {
      expect(() => kept(SAM, "complaint")).toThrow(refusal);
    });
  });

  it("ends a task that returns no promise as soon as it returns", async () => {
    const late: string[] = [];
    await list.transaction([PAT, SAM], (add, alsoCommit) => {
      add(PAT, "complaint");
      queueMicrotask(() => {
        for (const write of [() => add(SAM, "complaint"), () => alsoCommit(() => late.push("published"))]) {
          try {
            write();
          } catch (error) {
            late.push((error as Error).message);
          }
        }
      });
    });
    await idle();
    expect(late).toEqual([refusal, "This suppression transaction has ended"]);
    expect([list.reasonFor(PAT), list.reasonFor(SAM)]).toEqual(["complaint", undefined]);
  });

  it("accepts writes until a slow task ends, and shows none of them before that", async () => {
    await list.transaction([PAT, SAM], async (add) => {
      add(PAT, "hard_bounce");
      await idle();
      add(SAM, "complaint");
      expect(list.reasonFor(PAT)).toBeUndefined();
    });
    expect([list.reasonFor(PAT), list.reasonFor(SAM)]).toEqual(["hard_bounce", "complaint"]);
  });

  it("refuses anything but a string, also when it would read as an address", async () => {
    const message = "The suppression list takes addresses in the stored form only";
    for (const value of [[PAT], { toString: () => PAT }, new String(PAT), null, undefined, 1]) {
      const address = value as string;
      await expect(list.suppress(address, "complaint")).rejects.toThrow(new Error(message));
      await expect(list.isSuppressed(address)).rejects.toThrow(new Error(message));
      await expect(list.whileNotSuppressed(address, () => void started.push("x"))).rejects.toThrow(new Error(message));
    }
    expect(started).toEqual([]);
  });

  it("refuses every spelling but the stored one, and does not quote it", async () => {
    const message = "The suppression list takes addresses in the stored form only";
    for (const address of ["Pat@example.com", " pat@example.com", "\u212Aim@example.com", "nobody"]) {
      await expect(list.suppress(address, "complaint")).rejects.toThrow(new Error(message));
      await expect(list.transaction([address], () => {})).rejects.toThrow(new Error(message));
      await expect(list.whileNotSuppressed(address, () => void started.push(address))).rejects.toThrow(new Error(message));
      await expect(list.transaction([PAT], (add) => add(address, "complaint"))).rejects.toThrow(new Error(refusal));
    }
    expect(started).toEqual([]);
    expect(list.reasonFor(PAT)).toBeUndefined();
  });
});
