import { totalmem } from "node:os";

/** No memory for another image right now. The caller should retry the job later. */
export class QaBusyError extends Error {
  constructor() {
    super("QA admission: busy");
    this.name = "QaBusyError";
  }
}

export interface QaMemoryLease {
  /** Gives part of the reservation back early. Never grows it. */
  shrinkTo(mb: number): void;
  /** Safe to call twice. */
  release(): void;
}

/**
 * Hands out memory, in MB, before any image is read. A worker thread's heap limit does not cover
 * pixel buffers, and a limit per service does not add up over several services, so the total has to
 * be bounded here. First come, first served: a large image is never overtaken for ever by small ones.
 */
export class QaAdmission {
  readonly budgetMb: number;
  private readonly maxQueued: number;
  private usedMb = 0;
  private readonly waiting: { mb: number; admit: () => void }[] = [];

  constructor(options: { budgetMb: number; maxQueued: number }) {
    if (!(options.budgetMb > 0) || !(options.maxQueued >= 0)) throw new RangeError("QA admission needs a positive budget and a queue length");
    this.budgetMb = options.budgetMb;
    this.maxQueued = options.maxQueued;
  }

  get reservedMb(): number {
    return this.usedMb;
  }

  async acquire(mb: number, waitMs: number): Promise<QaMemoryLease> {
    if (!(mb <= this.budgetMb)) throw new QaBusyError();
    if (this.waiting.length > 0 || this.usedMb + mb > this.budgetMb) {
      if (this.waiting.length >= this.maxQueued) throw new QaBusyError();
      await new Promise<void>((resolve, reject) => {
        const entry = {
          mb,
          admit: () => {
            clearTimeout(timer);
            resolve();
          },
        };
        const timer = setTimeout(() => {
          this.waiting.splice(this.waiting.indexOf(entry), 1);
          reject(new QaBusyError());
          this.admitNext(); // the one behind may be smaller
        }, waitMs);
        this.waiting.push(entry);
      });
    } else {
      this.usedMb += mb;
    }
    let held = mb;
    const shrinkTo = (next: number): void => {
      if (!(next < held)) return;
      this.usedMb -= held - Math.max(0, next);
      held = Math.max(0, next);
      this.admitNext();
    };
    return { shrinkTo, release: () => shrinkTo(0) };
  }

  /** Reserves on behalf of the waiter, so nobody can slip in between waking it and its first step. */
  private admitNext(): void {
    while (this.waiting[0] && this.usedMb + this.waiting[0].mb <= this.budgetMb) {
      const next = this.waiting.shift()!;
      this.usedMb += next.mb;
      next.admit();
    }
  }
}

/** Memory this process may use: the container limit when there is one, else the machine's memory. */
export function qaProcessMemoryMb(): number {
  const limit = process.constrainedMemory?.() ?? 0;
  const total = totalmem();
  return Math.floor((limit > 0 && limit < total ? limit : total) / 1e6);
}

let shared: QaAdmission | undefined;

/** The one admission control of this process. Default: half its memory, and 32 orders waiting. */
export function sharedQaAdmission(): QaAdmission {
  shared ??= new QaAdmission({ budgetMb: Math.floor(qaProcessMemoryMb() / 2), maxQueued: 32 });
  return shared;
}

/** Call once at start-up, before the first service is made. A second budget would defeat the purpose. */
export function configureSharedQaAdmission(options: { budgetMb: number; maxQueued: number }): QaAdmission {
  if (shared) throw new Error("the shared QA admission control is already in use");
  shared = new QaAdmission(options);
  return shared;
}

/**
 * Upper estimate for one image: about 40 bytes per pixel while decoding, three copies of the file
 * and a worker thread. A 24.5 MP JPEG was measured at about 930 MB on top of an idle process.
 */
export function qaImageMemoryMb(image: { byteLength: number; pixels: number }): number {
  return Math.ceil((3 * image.byteLength + 40 * image.pixels) / 1e6) + 64;
}
