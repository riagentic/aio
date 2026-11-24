// idb-storage.ts — the browser's offline op queue in IndexedDB.
//
// Tabs of one app share the queue. In localStorage they shared one JSON
// document per cell, rewritten whole on every change from the copy the tab had
// read — and a tab reads localStorage from its own cache, which another tab's
// write reaches a moment later (or, for a page in the back/forward cache, not
// at all). A write based on such a stale read put back what a twin had taken
// out on purpose, or dropped what a twin had just queued. The `seen` marks in
// browser-storage.ts repair most of that after the fact; some of it they can
// only narrow (a twin may send a removed op in the moment before it hears the
// removal).
//
// Here every storage call is ONE readwrite transaction on the cell's record:
// read, change, write. IndexedDB runs readwrite transactions over the same
// store one at a time across every connection of the origin — every tab — and
// a transaction reads what the ones before it committed. So no write of the
// queue can be based on a stale read: the property holds by construction, not
// by repair, and no leader tab or lock is needed on top.
//
// Where IndexedDB is missing or cannot be opened (an old WebView, some private
// modes, a test's fake storage) — or its connection is lost and will not
// reopen (WebKit after backgrounding) — the localStorage queue runs instead,
// with its repairs, and that is said once, loudly.
//
// OLDER BUILDS keep their queue in the localStorage key `<prefix>:<cell>`, and
// so does this build's localStorage fallback. Beside them, two rules — and
// nothing is inferred from what such a document no longer lists:
//   · IMPORT ONLY. Every op id written there that this store has not seen is
//     imported (`adopt`) — from the key as it is now, and from every write to
//     it a `storage` event carries — and then lives here like any other op:
//     sent, acknowledged or refused, removed. An imported op is never dropped
//     because a later document leaves it out: that may be a write from a
//     stale read. Sent twice is safe: the server dedups an applied op by id,
//     refuses a refused one again with the same reason, and refuses one
//     older than its retention as stale. A refusal is reported by every tab
//     that still holds the op (an older tab beside this one may report it
//     too — told twice, never zero times); tabs of this build share this
//     record, so only the one that takes the op out reports it. Not seen
//     before: an op this store copied there carries `_idb`, and an imported
//     one that left is remembered for IMPORTED_KEEP_MS (`Doc.older`).
//   · COPY BACK, ONE WAY. After every committed change the queue is written
//     to the key, so an older tab — or the build a rollback returns to —
//     sends what is queued here. Never read back as truth.
//
// Messages here are short on purpose: this module ships on every page that
// syncs (tests/bundle-size.test.ts). The why lives in these comments.
import type { HLC, SyncOp } from "./types.ts";
import type { OpBufferStorage } from "./op-buffer.ts";
import {
  adoptLegacyQueue,
  createLocalStorageOpStorage,
  docOf,
} from "./browser-storage.ts";
import { log } from "../diagnostics/logger-api.ts";
import { degraded } from "../diagnostics/degraded.ts";

type Snap = { state: unknown; hlc: HLC; serverTs?: number };
/** An op as this store's localStorage copies write it: `_idb` says this
 *  store held it, so it is never imported back. Older builds carry the op
 *  object over untouched (and the server ignores the field, as it does
 *  `_clientTs`). */
type Op = SyncOp & { _idb?: 1 };
/** One cell's queue as IndexedDB keeps it. (A record written before these
 *  rules may carry `proof` and `mark` too: unread.) */
type Doc = {
  ops: SyncOp[];
  snapshot?: Snap;
  /** Ops imported from the localStorage key, by id: 1 while held, then the
   *  time it left — not imported again for {@linkcode IMPORTED_KEEP_MS}.
   *  (This store's own ops need no entry: `_idb`.) */
  older?: Record<string, number>;
};
/** The localStorage document an older build reads and writes (CellDoc in
 *  browser-storage.ts): only `ops` and `snapshot` are read here; the rest is
 *  carried over into the copy, as older builds carry it. */
type Legacy = { ops: Op[]; snapshot?: Snap; [k: string]: unknown };
/** A backend's view of the proxy (`createSyncOpStorage`). */
type Backend = Omit<OpBufferStorage, "loadMeta" | "saveMeta"> & {
  /** Import from a document a `storage` event carried. */
  adoptFrom?(cell: string, l: Legacy): Promise<void>;
  /** Before the localStorage queue takes over: write it the committed
   *  queue, which the last copy may lag. */
  handOver?(): void;
  dispose?(): void;
};

const STORE = "cells";
/** How long an imported op that left is remembered (`Doc.older`), so a
 *  write that still lists it — an older tab's, from a stale read — does not
 *  import it again: 7 days, at least the server's tombstone window
 *  (`tombstoneWindowMs`: 24h, or a cell's longer `offline.retention` — the
 *  docs' longest example is 7 days), within which a resend of it is
 *  deduplicated or refused again by id. Imported again after that, it is
 *  refused as `stale-beyond-retention` and reported (`onDrop`). */
const IMPORTED_KEEP_MS = 7 * 24 * 3600_000;
const METHODS = [
  "loadOps",
  "saveOp",
  "confirmOp",
  "pruneConfirmed",
  "pruneStale",
  "countUnconfirmed",
  "loadSnapshot",
  "saveSnapshot",
  "clear",
] as const;

/** Say `msg` once per `key` (a cell, a prefix) until `again(key)`. */
function onceEach(warn: boolean) {
  const said = new Set<string>();
  return {
    say: (key: string, msg: string) => {
      if (said.has(key)) return;
      said.add(key);
      (warn ? log.warn : log.error)("sync", msg);
    },
    again: (key: string) => void said.delete(key),
  };
}
const fallbackSaid = onceEach(true);
const reopenSaid = onceEach(true);
const lostSaid = onceEach(false);
const notQueued = (where: string, e: unknown) =>
  `IndexedDB failed for ${where} (${e}): the call was not queued.`;

/** A lost connection, not a refused write: reopen (WebKit after
 *  backgrounding: "Connection to Indexed Database server lost"). */
const isLost = (e: unknown): boolean =>
  ["InvalidStateError", "UnknownError"].includes(
    (e as { name?: string } | null)?.name ?? "",
  );

/**
 * The offline op queue for the browser: IndexedDB when it opens, else the
 * localStorage queue ({@linkcode createLocalStorageOpStorage}), said once.
 * Namespaced by `prefix` like the localStorage queue. A lost connection is
 * reopened once per loss; if that fails, the localStorage queue takes over
 * for this page load — from the committed queue (`handOver`) — said.
 *
 *  @internal Engine/framework wiring — not public API.
 */
export function createSyncOpStorage(prefix: string): OpBufferStorage {
  const fallback = (why: unknown): OpBufferStorage => {
    fallbackSaid.say(
      prefix,
      `offline queue in localStorage, not IndexedDB (${why}): twin tabs ` +
        `may briefly see a stale copy, repaired after the fact.`,
    );
    return createLocalStorageOpStorage(prefix);
  };
  const idb = (globalThis as { indexedDB?: IDBFactory }).indexedDB;
  if (!idb) return fallback("none here");
  // The catch-up cursor lives in this page load only — see the note on
  // `metas` in browser-storage.ts — and outlives a reopened connection.
  const metas = new Map<
    string,
    { lastHlc: HLC | null; lastServerTs?: number }
  >();
  let current: Backend | undefined;
  let disposed = false;
  let imported: ((cell: string, ops: SyncOp[]) => void) | undefined;
  const start = (lost?: unknown): Promise<Backend> =>
    open(idb, prefix).then(
      (db) => {
        if (lost) reopenSaid.say(prefix, `IndexedDB reopened (${lost}).`);
        return current = idbStorage(
          db,
          prefix,
          (cell, ops) => imported?.(cell, ops),
        );
      },
      (e) => {
        current?.handOver?.();
        return current = fallback(lost ? `${e}, after lost: ${lost}` : e);
      },
    );
  let backend = start();
  // Each call waits for the store, then starts its transaction — in call
  // order, which is the order IndexedDB then runs them in. A call that finds
  // the connection lost reopens it (once per loss) and runs again: every
  // call is safe to repeat — the failed transaction kept nothing.
  const call = <T>(run: (b: Backend) => Promise<T>): Promise<T> => {
    const was = backend;
    return was.then((b) =>
      run(b).catch((e) => {
        // After `dispose` nothing reopens: the call fails as it found it.
        if (!isLost(e) || disposed) throw e;
        if (was === backend) {
          b.dispose?.();
          backend = start(e);
        }
        return backend.then(run).catch((e2) => {
          if (isLost(e2)) {
            lostSaid.say(prefix, notQueued(`"${prefix}", lost again`, e2));
          }
          throw e2;
        });
      })
    );
  };
  const onStorage = (e: Event) => {
    const { key: k, newValue } = e as StorageEvent;
    if (!k?.startsWith(`${prefix}:`) || !newValue) return;
    const cell = k.slice(prefix.length + 1);
    // Not a queue document (unreadable, or another key): nothing to import —
    // an unreadable queue is reported where it is read (`readLegacy`).
    const l = docOf(newValue);
    if (!l) return;
    void call((b) => b.adoptFrom?.(cell, l as Legacy) ?? Promise.resolve())
      .catch(() => {
        // aio-ok: a failure is said where it happens (`tx`, `call`)
      });
  };
  globalThis.addEventListener?.("storage", onStorage);
  const out = Object.fromEntries(
    METHODS.map((k) => [
      k,
      (...a: unknown[]) =>
        call((b) => (b[k] as (...a: unknown[]) => Promise<unknown>)(...a)),
    ]),
  ) as unknown as OpBufferStorage;
  out.loadMeta = (cell) => Promise.resolve(metas.get(cell));
  out.saveMeta = (cell, data) =>
    Promise.resolve(void metas.set(cell, { ...metas.get(cell), ...data }));
  out.takeExpired = () => current?.takeExpired?.() ?? [];
  out.onImport = (fn) => imported = fn;
  out.dispose = () => {
    disposed = true;
    globalThis.removeEventListener?.("storage", onStorage);
    void backend.then((b) => b.dispose?.());
  };
  return out;
}

function open(idb: IDBFactory, name: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    try {
      const req = idb.open(name, 1);
      req.onupgradeneeded = () => req.result.createObjectStore(STORE);
      req.onsuccess = () => {
        // A newer schema elsewhere must not wait for this tab: let go; the
        // next call finds the connection closed and reopens (`isLost`).
        req.result.onversionchange = () => req.result.close();
        resolve(req.result);
      };
      req.onerror = () => reject(req.error);
      req.onblocked = () => reject("blocked");
    } catch (e) {
      reject(e); // aio-ok: a refused open is the fallback's reason
    }
  });
}

function idbStorage(
  db: IDBDatabase,
  prefix: string,
  onImport: (cell: string, ops: SyncOp[]) => void,
): Backend {
  adoptLegacyQueue(prefix);
  const key = (cell: string) => `${prefix}:${cell}`;
  const health = degraded("sync:offline-queue");
  const failed = onceEach(false);
  const copyFailed = onceEach(true);
  /** Per cell, the localStorage text this tab last wrote or read, and that
   *  document (undefined: unreadable, said) — so it is parsed once. */
  const legacy = new Map<string, { raw: string; doc?: Legacy }>();
  /** Per cell, the record as the last transaction committed it. */
  const last = new Map<string, Doc>();

  /** Read the localStorage document — what an older build's tab, this
   *  build's localStorage fallback, or this store's copy wrote. Never throws.
   *  An unreadable one is said once and kept aside, as the localStorage queue
   *  does. */
  const readLegacy = (cell: string): Legacy | undefined => {
    let raw: string | null;
    try {
      raw = localStorage.getItem(key(cell));
    } catch {
      return undefined; // aio-ok: no localStorage — no older build either
    }
    if (raw === null) return undefined;
    const known = legacy.get(cell);
    if (known?.raw === raw) return known.doc;
    const doc = docOf(raw) as Legacy | undefined;
    if (!doc) {
      try {
        localStorage.setItem(`${key(cell)}.corrupt`, raw);
      } catch {
        // aio-ok: no room for the copy — the error still goes out below.
      }
      log.error(
        "sync",
        `older build's offline queue for "${cell}" unreadable, its changes ` +
          `lost; kept at "${key(cell)}.corrupt".`,
      );
    }
    legacy.set(cell, { raw, doc });
    return doc;
  };

  /** Take ops out of `doc` (their lifecycle: sent and acknowledged, refused,
   *  cleared); an imported one is remembered from now (`Doc.older`). */
  const drop = (doc: Doc, out: (o: SyncOp) => boolean): boolean => {
    const left = doc.ops.filter(out);
    if (!left.length) return false;
    doc.ops = doc.ops.filter((o) => !out(o));
    const now = Date.now();
    for (const { id } of left) if (doc.older?.[id]) doc.older![id] = now;
    for (const [id, t] of Object.entries(doc.older ?? {})) {
      if (t > 1 && now - t > IMPORTED_KEEP_MS) delete doc.older![id];
    }
    return true;
  };

  /** Import from `l` every op this store has not seen: not one it holds,
   *  not one imported before (`Doc.older`), not one it copied there (`_idb`)
   *  — unless the record was never written (`fresh`): then IndexedDB lost
   *  what it held, and the copy is all that is left. The snapshot too, when
   *  this store has none. Nothing here takes anything out. */
  const adopt = (doc: Doc, l: Legacy | undefined, fresh: boolean): boolean => {
    if (!l) return false;
    const have = new Set(doc.ops.map((o) => o.id));
    let changed = false;
    for (const { _idb, ...o } of l.ops) {
      if (have.has(o.id) || doc.older?.[o.id] || (_idb && !fresh)) continue;
      doc.ops.push(structuredClone(o));
      if (!_idb) (doc.older ??= {})[o.id] = 1;
      have.add(o.id);
      changed = true;
    }
    if (doc.snapshot === undefined && l.snapshot !== undefined) {
      doc.snapshot = l.snapshot;
      changed = true;
    }
    return changed;
  };

  /** The localStorage text for older builds: this store's ops (`_idb`) and
   *  snapshot, over what the key last held (its marks, carried as older
   *  builds carry them). No `by`/`q`: an older tab's `storage` listener has
   *  nothing to put back from it. */
  const project = (cell: string, doc: Doc): { raw: string; doc: Legacy } => {
    const l: Legacy = {
      ...legacy.get(cell)?.doc,
      ops: doc.ops.map((o) => ({ ...o, _idb: 1 })),
    };
    if (doc.snapshot === undefined) delete l.snapshot;
    else l.snapshot = doc.snapshot;
    for (const k of ["by", "q", "at", "atBy"]) delete l[k];
    return { raw: JSON.stringify(l), doc: l };
  };

  /** One transaction on `cell`'s record: read it, import (`adopt`) from the
   *  localStorage key and from `heard` (a write a `storage` event carried),
   *  run `fn` (which says whether it changed the record), write it back. A
   *  failed transaction is said once per cell (a lost connection is the
   *  proxy's to reopen) and rejects the call. A change is then copied before
   *  the call resolves.
   *
   *  Without `fn`, the COPY: the committed record to localStorage, from a
   *  transaction of its own — so copies land in the order transactions run,
   *  and each shows only committed ops (one that imports first commits that,
   *  and copies again). A failed copy is said once per cell and never fails
   *  the call: the queue is safe, only an older build's view of it lags. */
  const tx = <T>(
    cell: string,
    fn?: (doc: Doc) => [T, boolean],
    heard?: Legacy,
  ): Promise<T> =>
    new Promise((resolve, reject) => {
      const fail = (e: unknown) => {
        if (!fn) {
          copyFailed.say(
            cell,
            `offline queue for "${cell}" not copied for older builds (${e}).`,
          );
          return resolve(undefined as T);
        }
        if (!isLost(e)) {
          health.fail(e);
          failed.say(cell, notQueued(`"${cell}"`, e));
        }
        reject(e);
      };
      let t: IDBTransaction;
      try {
        t = db.transaction(STORE, "readwrite");
      } catch (e) {
        return fail(e);
      }
      const store = t.objectStore(STORE);
      let out: T;
      let got: Doc;
      let wrote = false;
      let copied = false;
      let imports: SyncOp[] = [];
      const req = store.get(cell);
      req.onsuccess = () => {
        const fresh = req.result === undefined;
        const doc: Doc = got = req.result ?? { ops: [] };
        const had = doc.ops.length;
        let changed = adopt(doc, readLegacy(cell), fresh);
        if (adopt(doc, heard, fresh)) changed = true;
        imports = doc.ops.slice(had).filter((o) => !o.confirmed);
        if (fn) {
          let c: boolean;
          [out, c] = fn(doc);
          if (c) changed = true;
        }
        if (changed) {
          store.put(doc, cell);
          wrote = true;
          return;
        }
        if (fn) return;
        try {
          const c = project(cell, doc);
          localStorage.setItem(key(cell), c.raw);
          legacy.set(cell, c);
          copied = true;
          copyFailed.again(cell);
        } catch (e) {
          fail(e);
        }
      };
      t.oncomplete = () => {
        last.set(cell, got);
        failed.again(cell);
        health.ok();
        // Committed: this tab sends them (`onImport`).
        if (imports.length > 0) onImport(cell, imports);
        if (wrote) void tx(cell).then(() => resolve(out));
        else resolve(out);
      };
      // A copy shows committed ops only, so one that landed stands even if
      // its own transaction (which wrote nothing) then aborts.
      t.onabort = () => copied ? resolve(out) : fail(t.error);
    });

  return {
    loadOps: (cell) => tx(cell, (d) => [d.ops, false]),
    saveOp: (op) =>
      tx(op.cell, (d) => {
        // Saved twice (a call run again after a lost connection): once is
        // the queue.
        if (d.ops.some((o) => o.id === op.id)) return [undefined, false];
        d.ops.push(op);
        return [undefined, true];
      }),
    confirmOp: (cell, opId) =>
      tx(cell, (d) => {
        const op = d.ops.find((o) => o.id === opId);
        if (!op || op.confirmed) return [undefined, false];
        op.confirmed = true;
        return [undefined, true];
      }),
    pruneConfirmed: (cell) =>
      tx(cell, (d) => [undefined, drop(d, (o) => !!o.confirmed)]),
    pruneStale: (cell, opId) =>
      tx(cell, (d) => [undefined, drop(d, (o) => o.id === opId)]),
    countUnconfirmed: (cell) =>
      tx(cell, (d) => [d.ops.filter((o) => !o.confirmed).length, false]),
    loadSnapshot: (cell) => tx(cell, (d) => [d.snapshot, false]),
    saveSnapshot: (cell, data) =>
      tx(cell, (d) => {
        d.snapshot = data;
        return [undefined, true];
      }),
    clear: (cell) => {
      try {
        localStorage.removeItem(key(cell)); // nothing older to import first
      } catch {
        // aio-ok: no localStorage — nothing of an older build's to remove.
      }
      return tx(cell, (d) => {
        delete d.snapshot;
        drop(d, () => true);
        return [undefined, true];
      });
    },
    adoptFrom: (cell, l) => tx(cell, () => [undefined, false], l),
    // The committed queue, with what was imported since: an op imported
    // here is not marked `_idb` — the record never held it.
    handOver: () => {
      for (const [cell, rec] of last) {
        const d = structuredClone(rec);
        adopt(d, readLegacy(cell), false);
        const c = project(cell, d).doc;
        for (const o of c.ops) {
          if (!rec.ops.some((r) => r.id === o.id)) delete o._idb;
        }
        try {
          localStorage.setItem(key(cell), JSON.stringify(c));
        } catch (e) {
          copyFailed.say(
            cell,
            `offline queue for "${cell}" not copied for older builds (${e}).`,
          );
        }
      }
    },
    dispose: () => db.close(),
  };
}
