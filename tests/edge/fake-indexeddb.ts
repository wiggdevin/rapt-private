/**
 * As much of IndexedDB as src/edge/verifier.ts uses, with the two rules that matter there:
 *
 * - `readwrite` transactions on one store run one at a time, in the order they were made, over all connections.
 * - A transaction ends by itself when its callbacks have returned and no request is pending. After that it refuses requests.
 */

/** Taken now, so that fake timers in a test do not stop the database. */
const later = setImmediate;

type Failure = "error" | "hang";
type Handler = ((event: unknown) => void) | null;

class FakeRequest {
  result: unknown;
  error: Error | null = null;
  onsuccess: Handler = null;
  onerror: Handler = null;
  onupgradeneeded: Handler = null;
}

class FakeTransaction {
  oncomplete: Handler = null;
  onabort: Handler = null;
  onerror: Handler = null;
  private readonly requests: Array<{ request: FakeRequest; work: () => unknown; failure?: Failure | undefined }> = [];
  private readonly writes = new Map<string, unknown>();
  private active = true;
  private ended = false;

  constructor(
    private readonly db: FakeIndexedDb,
    private readonly stores: Map<string, Map<string, unknown>>,
    private readonly mode: string,
    readonly id: number,
    private readonly release: () => void,
  ) {
    later(() => (this.active = false));
  }

  objectStore(name: string) {
    const store = this.stores.get(name);
    if (!store) throw new DOMException("No such store", "NotFoundError");
    return {
      get: (key: string) => {
        const read = () => {
          this.db.log.push(`read ${this.id}`);
          return structuredClone(this.writes.has(key) ? this.writes.get(key) : store.get(key));
        };
        return this.add(read, this.db.failReads);
      },
      put: (value: unknown, key: string) => {
        if (this.mode !== "readwrite") throw new DOMException("Read only", "ReadOnlyError");
        const copy = structuredClone(value);
        const write = () => {
          this.db.log.push(`write ${this.id}`);
          this.writes.set(key, copy);
        };
        return this.add(write, this.db.failWrites);
      },
    };
  }

  abort(): void {
    if (this.ended) throw new DOMException("The transaction has ended", "InvalidStateError");
    this.end("abort");
    this.onabort?.({});
  }

  /** Runs once the transactions before it are done. */
  run(): void {
    if (this.ended) return;
    const next = this.requests.shift();
    if (!next) {
      for (const [key, value] of this.writes) this.stores.get("marks")!.set(key, value);
      this.end("commit");
      this.oncomplete?.({});
      return;
    }
    if (next.failure === "hang") return;
    later(() => {
      if (this.ended) return;
      if (next.failure === "error") {
        next.request.error = new DOMException("Broken", "UnknownError");
        next.request.onerror?.({});
        this.abort();
        return;
      }
      next.request.result = next.work();
      this.active = true;
      next.request.onsuccess?.({});
      // Promise callbacks still belong to this event, so the transaction stays open for them.
      later(() => {
        this.active = false;
        this.run();
      });
    });
  }

  private add(work: () => unknown, failure: Failure | undefined): FakeRequest {
    if (!this.active) throw new DOMException("The transaction has ended", "TransactionInactiveError");
    const request = new FakeRequest();
    this.requests.push({ request, work, failure });
    return request;
  }

  private end(how: string): void {
    this.ended = true;
    this.db.log.push(`${how} ${this.id}`);
    this.release();
  }
}

/** One browser profile. Every `factory()` call is what a page sees. */
export class FakeIndexedDb {
  readonly databases = new Map<string, Map<string, Map<string, unknown>>>();
  /** `begin`, `read`, `write`, `commit` and `abort`, each with the number of its transaction. */
  readonly log: string[] = [];
  readonly connections: Array<{ onclose: Handler; close(): void }> = [];
  failOpen: Failure | undefined;
  failReads: Failure | undefined;
  failWrites: Failure | undefined;
  opened = 0;
  private count = 0;
  private queue: Promise<void> = Promise.resolve();
  private readonly held: Array<() => void> = [];

  factory = (): Pick<IDBFactory, "open"> => ({ open: (name: string) => this.open(name) as unknown as IDBOpenDBRequest });

  /** Lets every `open` that hangs come to its end. */
  letOpen(): void {
    this.failOpen = undefined;
    for (const go of this.held.splice(0)) go();
  }

  /** The stored value, as a new page would find it. */
  stored(): unknown {
    for (const stores of this.databases.values()) return stores.get("marks")?.get("marks");
    return undefined;
  }

  private open(name: string): FakeRequest {
    this.opened++;
    const request = new FakeRequest();
    const go = () =>
      later(() => {
        let stores = this.databases.get(name);
        if (!stores) {
          stores = new Map();
          this.databases.set(name, stores);
          request.result = { createObjectStore: (store: string) => stores!.set(store, new Map()) };
          request.onupgradeneeded?.({});
        }
        request.result = this.connection(stores);
        request.onsuccess?.({});
      });
    if (this.failOpen === "hang") this.held.push(go);
    else if (this.failOpen === "error") later(() => request.onerror?.({}));
    else go();
    return request;
  }

  private connection(stores: Map<string, Map<string, unknown>>) {
    let closed = false;
    const connection = {
      onclose: null as Handler,
      onversionchange: null as Handler,
      close: () => void (closed = true),
      transaction: (_: string, mode = "readonly") => {
        if (closed) throw new DOMException("The connection is closed", "InvalidStateError");
        const before = this.queue;
        let release = () => {};
        this.queue = new Promise((resolve) => (release = resolve));
        const transaction = new FakeTransaction(this, stores, mode, ++this.count, release);
        this.log.push(`begin ${this.count}`);
        void before.then(() => later(() => transaction.run()));
        return transaction;
      },
    };
    this.connections.push(connection);
    return connection;
  }
}
