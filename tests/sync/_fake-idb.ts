// tests/sync/_fake-idb.ts — one origin's IndexedDB, as much of it as the
// offline queue uses (idb-storage.ts): `open`, one object store, readwrite
// transactions with get/put/delete.
//
// It keeps the two guarantees the queue rests on — and nothing looser:
// transactions run one at a time, in the order they were created, across
// every connection (every tab); and a transaction reads what the ones before
// it committed. A callback that throws aborts its transaction (nothing of it
// is kept), as the spec says. Microtasks only: no timer outlives a test.
type Req = {
  result?: unknown;
  error?: unknown;
  onsuccess?: () => void;
  onerror?: () => void;
};

/** All mutable: `refuseOpen`: every open fails. `failCommits`: while true,
 *  every transaction's commit fails (a full quota) — its requests ran,
 *  nothing of it is kept. `failTx(n)`: the commit of the n-th transaction
 *  created (1-based, `stats.created`) fails. */
export function fakeIndexedDB(
  opts: {
    refuseOpen?: boolean;
    failCommits?: boolean;
    failTx?: (n: number) => boolean;
  } = {},
) {
  const dbs = new Map<string, Map<string, Map<string, unknown>>>();
  let queue: Promise<void> = Promise.resolve();
  /** Opens, and transactions created and committed, for a test that wants
   *  to see them run. */
  const stats = { created: 0, committed: 0, opened: 0 };
  /** Every connection opened: `loseConnections` closes them all, as WebKit
   *  does after backgrounding. */
  const handles: { lost: boolean; onversionchange?: unknown }[] = [];
  const tick = () => new Promise<void>((r) => queueMicrotask(r));

  const transaction = (
    stores: Map<string, Map<string, unknown>>,
    name: string,
  ) => {
    const pending: { req: Req; run: (s: Map<string, unknown>) => unknown }[] =
      [];
    const tx = {
      error: null as unknown,
      oncomplete: undefined as undefined | (() => void),
      onabort: undefined as undefined | (() => void),
      objectStore: () => {
        const ask = (run: (s: Map<string, unknown>) => unknown): Req => {
          const req: Req = {};
          pending.push({ req, run });
          return req;
        };
        return {
          get: (k: string) => ask((s) => structuredClone(s.get(k))),
          put: (v: unknown, k: string) =>
            ask((s) => void s.set(k, structuredClone(v))),
          delete: (k: string) => ask((s) => void s.delete(k)),
        };
      },
    };
    const n = ++stats.created;
    queue = queue.then(async () => {
      const work = new Map(stores.get(name)!);
      try {
        await tick();
        while (pending.length) {
          const { req, run } = pending.shift()!;
          req.result = run(work);
          await tick();
          req.onsuccess?.();
          await tick();
        }
        if (opts.failCommits || opts.failTx?.(n)) {
          throw new DOMException("quota", "QuotaExceededError");
        }
      } catch (e) {
        tx.error = e;
        tx.onabort?.();
        return;
      }
      stores.set(name, work);
      stats.committed++;
      tx.oncomplete?.();
    });
    return tx;
  };

  const factory = {
    stats,
    /** Every open connection is lost: its next `transaction()` throws. */
    loseConnections: () => handles.forEach((h) => h.lost = true),
    /** A newer schema opens elsewhere: every connection's `onversionchange`. */
    versionChange: () =>
      handles.forEach((h) =>
        (h.onversionchange as (() => void) | undefined)?.()
      ),
    open(name: string, _version: number) {
      stats.opened++;
      const req: Req & {
        onupgradeneeded?: () => void;
        onblocked?: () => void;
      } = {};
      queueMicrotask(() => {
        if (opts.refuseOpen) {
          req.error = new DOMException("refused", "InvalidStateError");
          return req.onerror?.();
        }
        let stores = dbs.get(name);
        const fresh = !stores;
        if (!stores) dbs.set(name, stores = new Map());
        const h = {
          lost: false,
          onversionchange: undefined as unknown,
          close: () => void (h.lost = true),
          createObjectStore: (n: string) => void stores!.set(n, new Map()),
          transaction: (n: string, _mode: string) => {
            if (h.lost) {
              throw new DOMException("connection lost", "InvalidStateError");
            }
            return transaction(stores!, n);
          },
        };
        handles.push(h);
        req.result = h;
        if (fresh) req.onupgradeneeded?.();
        req.onsuccess?.();
      });
      return req;
    },
  };
  return factory;
}

/** Install `fake` as `globalThis.indexedDB` until the returned disposer. */
export function withIndexedDB(fake: unknown): { [Symbol.dispose](): void } {
  const g = globalThis as { indexedDB?: unknown };
  const had = Object.hasOwn(g, "indexedDB");
  const prev = g.indexedDB;
  Object.defineProperty(g, "indexedDB", {
    configurable: true,
    writable: true,
    value: fake,
  });
  return {
    [Symbol.dispose]() {
      if (had) g.indexedDB = prev;
      else delete g.indexedDB;
    },
  };
}
