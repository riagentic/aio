/**
 * @module
 * Browser wiring for the client-side CRDT sync engine — the missing half of
 * `sync: true`. Boots automatically from `ensureConnected()` when any
 * registered cell has a sync config:
 *
 * - local method calls on sync cells become HLC-stamped ops (offline-queued
 *   in localStorage, replayed on reconnect) instead of plain actions,
 * - sync-ack / op / sync-res / op-rejected / sync-err frames feed the engine,
 * - the engine's optimistic view drives the cell signals the UI reads.
 *
 * The server stays the convergence authority: it applies every accepted op
 * through its normal dispatch, so regular state broadcasts and the op
 * stream agree.
 */
import { wirePayload } from "../protocol/wire-value.ts";
import { randomUuid } from "../rand.ts";
import { createSyncEngine, type SyncEngine } from "../sync/sync-engine.ts";
import {
  createOpBuffer,
  dropReport,
  parseRetention,
} from "../sync/op-buffer.ts";
import { REDUCER_FAILED, type SyncReducerResult } from "../sync/rebase.ts";
import { diagEmit } from "../diagnostics/diagnostic-bus.ts";
import { syncStoragePrefix } from "../sync/browser-storage.ts";
import { createSyncOpStorage } from "../sync/idb-storage.ts";
import type { OpRejectedMessage, SyncConfig } from "../sync/types.ts";
import { resolveSyncCells } from "./sync-cells.ts";
import { getRegisteredCells } from "../state/cell-reactive.ts";
import {
  _setCellSignalOwner,
  getCellSignal,
  getStateSignal,
} from "../state/state-signals.ts";
import type { CellDef, Msg } from "../state/cell-types.ts";
import { produce } from "immer";
import { degraded } from "../diagnostics/degraded.ts";
import { _armAckTimer, _rejectAck, _resolveAck } from "./browser-ack.ts";
import { thrownText } from "../diagnostics/fmt.ts";

/** How long to wait before re-requesting a catch-up the server just failed.
 *  Short on purpose: a `sync-err` leaves this client stale until it asks
 *  again, and the server has already done the expensive part (it failed). */
const SYNC_ERR_RETRY_MS = 2_000;

let _engine: SyncEngine | null = null;
/** The ONE pending `sync-err` retry. Each `sync-err` used to schedule its own:
 *  a server holding ops (time travel paused) answers every op frame with one,
 *  so N ops typed meanwhile ran N retry loops, each re-sending the whole
 *  queue every 2s. One timer per engine; later errors ride on it. */
let _syncErrTimer: ReturnType<typeof setTimeout> | null = null;
/** The last `sync-err` reason logged — said once per episode, not per retry;
 *  a sync that lands (`sync-res`) ends the episode. */
let _syncErrSaid: string | null = null;
/** Ops whose `unsaved` ack was already said (bounded). */
const _unsavedSaid = new Set<string>();
let _syncCells: Map<string, CellDef> | null = null;
/** Sync cells whose signal the engine has driven at least once. From then on,
 *  WHILE the cell has ops awaiting an ack, server state frames leave that
 *  signal alone (`_setCellSignalOwner`). Before it, there is no optimistic view
 *  to protect and the engine's confirmed state is still the declared initial
 *  one — the server's frame is the better paint. With nothing pending the
 *  frame is too: a server write that is no sync op (async method, serverFn,
 *  effect, cron, `am dispatch`) reaches the engine only as a push debounced up
 *  to 500 ms, so `await notes.importAsync(); notes.items` read the old list
 *  and a quick "building" → "done" never showed "building". */
const _engineDriven = new Set<string>();
/** Engine-driven cells a server frame touched (painted or skipped) since the
 *  last `checkFrames`. */
const _frameSeen = new Set<string>();
let _frameCheck: ReturnType<typeof setTimeout> | null = null;
/** The engine's confirmed state (set at init). */
let _confirmed: Record<string, unknown> = {};

/** A server write that is no sync op reaches the engine's CONFIRMED state only
 *  by the debounced push (up to 500 ms). Until then every engine paint drops
 *  it: after an ack (a frame skipped while the op was pending), or on the next
 *  local call (a frame painted with nothing pending — the write vanished from
 *  the screen). A frame cannot be folded in instead: one skipped while pending
 *  may predate the op's commit on the server. So, once frames go quiet
 *  (`FRAME_CHECK_MS` after the last one or the last engine frame), every
 *  touched cell with nothing pending compares the server's slice with the
 *  engine's confirmed state; any difference asks for a catch-up, which serves
 *  an unfolded server write as a snapshot. Steady ops compare equal (their
 *  commit echoes carry exactly the acked ops): no ask. A cell still pending
 *  stays marked — its ack re-arms the check. */
const FRAME_CHECK_MS = 150;
function armFrameCheck(): void {
  if (_frameSeen.size === 0) return;
  if (_frameCheck !== null) clearTimeout(_frameCheck);
  _frameCheck = setTimeout(checkFrames, FRAME_CHECK_MS);
}
function checkFrames(): void {
  _frameCheck = null;
  if (!_engine) return;
  const server = getStateSignal().peek();
  let ask = false;
  for (const cell of _frameSeen) {
    if (_engine.getStatus(cell).pending > 0) continue;
    _frameSeen.delete(cell);
    if (!same(server[cell], _confirmed[cell])) ask = true;
  }
  if (ask) watch("sync:request", _engine.requestSync());
}

/** Plain-data equality, key order ignored — what a JSON round trip keeps. */
function same(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const ka = Object.keys(a), kb = Object.keys(b);
  return ka.length === kb.length &&
    ka.every((k) =>
      Object.hasOwn(b, k) &&
      same((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k])
    );
}

/** Every sync frame the engine handles is fire-and-forget, and each one used to
 *  end in `.catch(() => {})`. Individually defensible — a dropped ack is
 *  retried, a bad remote op is the server's problem — but together they meant
 *  the CRDT layer could fail continuously while the app showed a clean console
 *  and stale data. Now a failure is always logged, and a REPEATING failure
 *  escalates once through the degraded tracker, which health output can see. */
function watch(op: string, p: Promise<unknown>): void {
  const d = degraded(op);
  p.then(() => d.ok(), (e) => {
    console.warn(`[aio:sync] ${op} failed: ${e}`);
    d.fail(e);
  });
}

/** Cells (by id) that route through the sync engine. Empty until init. */
export function syncCellNames(): Set<string> {
  return new Set(_syncCells?.keys() ?? []);
}

/** The live engine (null before init / when no sync cells exist). */
export function getBrowserSyncEngine(): SyncEngine | null {
  return _engine;
}

/** `localStorage` is unusable here — reported once, at the moment the sync
 *  engine boots without it.
 *
 *  Every localStorage access in the sync path catches and degrades: the op
 *  buffer reads as empty, writes go nowhere, and `clientId` falls back to a
 *  fresh uuid. Individually each is the right local decision; together they
 *  turn `sync: true` into something it does not claim to be, SILENTLY — the
 *  offline queue stops surviving a reload (unsent changes are simply gone),
 *  and this client gets a NEW HLC identity on every load, so the server sees a
 *  stranger each time. A private window, a browser set to block site data, or
 *  a page in a partitioned third-party context all land here, and none of them
 *  is exotic. Whatever the app can do about it, it is owed the fact. */
let _storageWarned = false;
function reportNoStorage(e: unknown): void {
  if (_storageWarned) return;
  _storageWarned = true;
  const why = e instanceof Error ? e.message : String(e);
  console.error(
    `[aio:sync] this browser has no usable localStorage (${why}) — sync is ` +
      `running WITHOUT durable offline state. Two consequences: unsent ` +
      `changes do not survive a reload (the offline queue is gone with the ` +
      `page), and this client gets a new sync identity on every load. Common ` +
      `causes: a private window, site data blocked, or a partitioned ` +
      `third-party context.`,
  );
  diagEmit({
    type: "sync-no-storage",
    severity: "error",
    source: "sync",
    message:
      "Sync booted without usable localStorage — no durable offline state",
    detail: { reason: why },
    hint:
      "Unsent changes are lost on reload and the client's HLC identity is " +
      "ephemeral. Site data must be available for offline durability.",
  });
}

/** Which app this page is — the server's `appId`, bridged in `__aioConfig`
 *  (shell script or the `cfg` frame). `localStorage` is per ORIGIN, so this is
 *  the ONLY thing separating two aio apps served from one host:port; without
 *  it their offline queues are the same keys. Absent (a shell templated by a
 *  build that predates the field, a client that never got a `cfg` frame) means
 *  the unscoped legacy namespace — the previous behaviour, never a wrong
 *  guess. */
function appScope(): string | undefined {
  const cfg = (globalThis as unknown as {
    __aioConfig?: { appId?: unknown };
  }).__aioConfig;
  return typeof cfg?.appId === "string" && cfg.appId ? cfg.appId : undefined;
}

/** Stable per-browser client id (persisted — HLC identity must survive reloads).
 *  Deliberately NOT app-scoped: the HLC node id identifies this BROWSER, and
 *  two apps sharing it is harmless (their op logs live on different servers),
 *  whereas scoping it would rotate every existing client's identity. */
function clientId(): string {
  const KEY = "__aio_sync:clientId";
  try {
    const existing = localStorage.getItem(KEY);
    if (existing) return existing;
    const id = randomUuid().slice(0, 8);
    localStorage.setItem(KEY, id);
    return id;
  } catch (e) {
    reportNoStorage(e);
    return randomUuid().slice(0, 8);
  }
}

/** Route a local action (already `{type: "cell:method", payload}`) through
 *  the engine. Returns true when handled (caller must not plain-send).
 *
 *  THE ROUTE THAT CLAIMS A CALL ALSO SETTLES IT. An action reaching here was
 *  registered as a pending ack by the cell binding (`cell-reactive.ts` tags it
 *  with a `cid` and returns the caller a promise), and the op that leaves here
 *  carries NO cid — the server acks the op, not the call, so no ack frame can
 *  ever settle that promise. The send wrapper meanwhile inherits
 *  `ARMS_ACK_TIMER` from the plain transport, so no clock was armed either:
 *  `await todos.add("milk")` hung forever at every ceiling and left one
 *  permanent entry in the pending map per call. (Measured; the field reports of
 *  "sync cells just don't work" are this.)
 *
 *  A sync cell is LOCAL-FIRST, so the honest settle point is "the op is
 *  applied optimistically and durably queued" — exactly when
 *  `handleLocalAction` resolves — not "the server confirmed", which may be
 *  hours away on a queued offline op. The clock is armed too, so an engine that
 *  never resolves fails loudly instead of hanging. */
export function handleSyncLocalAction(
  action: { type: string; payload?: unknown; cid?: string },
): boolean {
  if (!_engine || !_syncCells) return false;
  const idx = action.type.indexOf(":");
  if (idx <= 0) return false;
  const cell = action.type.slice(0, idx);
  if (!_syncCells.has(cell)) return false;
  const method = action.type.slice(idx + 1);
  if (method.startsWith("__")) return false; // framework-internal — plain path
  // An ASYNC method is not claimed here, and the reason is the same one that
  // keeps it out of the replay reducer two files over: it has no local
  // reduction, and it has a RETURN VALUE.
  //
  // This path resolves the caller's ack the moment the op is queued, with no
  // value, because that IS the honest settle point for a local-first write.
  // For an async method it is not a settle point at all — the answer comes
  // from the server, correlated by the `_callId` the plain action path
  // stamps. So `const id = await notes.create(…)` resolved `undefined` in a
  // BROWSER TAB while the very same call over `am`/CLI returned the value:
  // one call, two answers, decided by which kind of client you were. Under
  // `localFirst: true` every methods-style cell is adopted, so it was every
  // async method in the app.
  const syncDef = _syncCells.get(cell) as
    | { __aio?: { asyncMethods?: Set<string> } }
    | undefined;
  if (syncDef?.__aio?.asyncMethods?.has(method)) return false;
  const cid = typeof action.cid === "string" ? action.cid : undefined;
  if (cid) _armAckTimer(cid);
  // The CRDT door: the op is recorded, run locally and sent with what the
  // wire carries (`wire.omitTrailingUndefined`), so every peer replays the
  // same arguments this client ran with.
  _engine.handleLocalAction(cell, method, wirePayload(action.payload)).then(
    () => {
      if (cid) _resolveAck(cid);
    },
    (e) => {
      console.warn(`[aio:sync] local op failed: ${e}`);
      if (cid) {
        _rejectAck(
          cid,
          e instanceof Error ? e : new Error(`local op failed: ${String(e)}`),
        );
      }
    },
  );
  return true;
}

/** Wire-frame router — plugged into the transport's sync handler seam.
 *  `t` is the envelope kind, `d` its already-decoded payload. */
export function handleSyncMessage(t: string, d: unknown): void {
  if (!_engine) return;
  switch (t) {
    case "sync-ack": {
      // `serverTs` MUST be forwarded. It is the op's position on the server's
      // cursor, and `handleAck` uses it to tell "this ack is for an op the
      // catch-up snapshot already contains" from "this is new" — the whole
      // snapshot guard. Dropping it here left that guard inert on the ONLY
      // surface it exists for, while every engine-level test stayed green
      // because they call `handleAck` directly and pass it.
      const a = d as {
        cell: string;
        opId: string;
        serverHlc: unknown;
        serverTs?: number;
        serverNow?: number;
        unsaved?: unknown;
      };
      // The op is applied, but what its commit owed could not be saved (a
      // failed stand-in save) — the same `unsaved` every other door carries.
      // Said once per op: a lost ack's retransmit carries it again.
      if (typeof a.unsaved === "string" && !_unsavedSaid.has(a.opId)) {
        if (_unsavedSaid.size >= 1024) {
          _unsavedSaid.delete(_unsavedSaid.values().next().value!);
        }
        _unsavedSaid.add(a.opId);
        console.warn(
          `[aio:sync] op ${a.opId} on ${a.cell} NOT SAVED — ${a.unsaved}`,
        );
      }
      watch(
        "sync:ack",
        _engine.handleAck(
          a.cell,
          a.opId,
          a.serverHlc as [number, number, string],
          a.serverTs,
          a.serverNow,
        ).then(armFrameCheck),
      );
      return;
    }
    case "op-rejected": {
      const r = d as OpRejectedMessage;
      watch(
        "sync:rejection",
        _engine.handleRejection(r.cell, r.opId, r.reason, r.serverNow).then(
          armFrameCheck,
        ),
      );
      return;
    }
    case "op":
      watch(
        "sync:remote-op",
        _engine.handleRemoteOp(
          d as Parameters<SyncEngine["handleRemoteOp"]>[0],
        ).then(armFrameCheck),
      );
      return;
    case "sync-res":
      _syncErrSaid = null; // the episode is over — a new failure is news
      watch(
        "sync:response",
        _engine.handleSyncResponse(
          d as Parameters<SyncEngine["handleSyncResponse"]>[0],
        ).then(armFrameCheck),
      );
      return;
    case "sync-err": {
      // Server-side sync failure — without this branch the client hangs in
      // "syncing" forever. Log loudly, back off, re-request.
      const reason = (d as { reason?: string } | undefined)?.reason ?? "?";
      if (reason !== _syncErrSaid) {
        _syncErrSaid = reason;
        console.error(
          `[aio:sync] server sync failed: ${reason} — retrying every 2s ` +
            `(said once until a sync lands)`,
        );
      }
      if (_syncErrTimer !== null) return; // a retry is already scheduled
      const engine = _engine;
      _syncErrTimer = setTimeout(() => {
        _syncErrTimer = null;
        if (engine && engine === _engine) {
          watch("sync:request", engine.requestSync());
        }
      }, SYNC_ERR_RETRY_MS);
      return;
    }
  }
}

/** The eviction TTL for one cell, from ITS OWN `sync: { offline: { retention } }`.
 *
 *  This wiring is the whole fix: the option was normalized, typed and
 *  documented, and then read by NOBODY — every cell evicted at the shared 4h
 *  default no matter what it asked for. `undefined` means "no opinion, use the
 *  buffer's default"; an unreadable value throws (see parseRetention) rather
 *  than silently becoming 4h.
 *  @internal */
export function _retentionMsOf(
  cells: Map<string, CellDef>,
  cell: string,
): number | undefined {
  const r = cells.get(cell)?.__aio.syncConfig?.offline?.retention;
  return r === undefined ? undefined : parseRetention(r);
}

/** Cells already told they cannot run local-first (said once each). */
const _skipSaid = new Set<string>();
/** The cells that sync now — the ONE path the boot and a late adoption
 *  (`adoptBrowserSyncCells`) both take, warning for an adopted cell that
 *  cannot replay locally. */
function syncCellsNow(): Map<string, CellDef> {
  return resolveSyncCells(getRegisteredCells().values(), (id) => {
    if (_skipSaid.has(id)) return;
    _skipSaid.add(id);
    console.warn(
      `[aio:sync] localFirst adopted '${id}' but this cell cannot replay ops ` +
        `locally — it keeps round-tripping through the server. (Only ` +
        `methods-style cells can run local-first.)`,
    );
  });
}

/** Boot the engine for every registered sync cell. Idempotent. */
export function initBrowserSync(
  send: (raw: string) => void,
): SyncEngine | null {
  if (_engine) return _engine;
  // One resolver, shared with the transport's load gate (sync-cells.ts).
  const cells = syncCellsNow();
  if (cells.size === 0) return null;
  // The per-browser identity lives at `__aio_sync:clientId` — inside the
  // storage's per-cell document namespace. A sync cell with that name would
  // silently corrupt the identity (its queue document overwrites the id, and
  // the id read hands the engine a JSON blob as its HLC node id). Misconfig →
  // throw at the site, dev and prod alike.
  if (cells.has("clientId")) {
    throw new Error(
      `[aio:sync] a sync cell cannot be named "clientId" — its offline-queue ` +
        `document would collide with the sync identity key in localStorage. ` +
        `Rename the cell.`,
    );
  }
  _syncCells = cells;

  const cfgs: Record<string, SyncConfig> = {};
  for (const [id, def] of cells) cfgs[id] = def.__aio.syncConfig!;

  // Confirmed state lives engine-side, seeded from each cell's initial state.
  const confirmed: Record<string, Record<string, unknown>> = {};
  for (const [id, def] of cells) {
    confirmed[id] = { ...(def.__aio.state as Record<string, unknown>) };
  }

  // One reducer for all sync cells: replay the op through the cell's own
  // reducer (the same code the server dispatch runs) on an Immer draft.
  /** What the last REDUCER_FAILED stood for — the method's own error, handed
   *  to the caller whose call it was (`lastReducerError` below). */
  let lastReducerError: unknown = undefined;
  const reducer = (
    state: Record<string, unknown>,
    action: string,
    payload: unknown,
    cell?: string,
  ): SyncReducerResult => {
    const def = cell ? cells.get(cell) : undefined;
    // Not a cell we can replay: nothing to apply, and nothing was lost —
    // that IS the no-op case.
    if (!def) return null;
    try {
      return produce(state, (draft) => {
        def.__aio.reduce(
          draft,
          { type: `${def.__aio.id}:${action}`, payload } as Msg,
        );
      }) as Record<string, unknown>;
    } catch (e) {
      // REDUCER_FAILED, never `null`. `null` is the engine's "applied, changed
      // nothing" — returning it here reported success for a method that threw,
      // so the engine marked the op applied and advanced the cursor past it:
      // the server had the change, this client never would, and no
      // re-delivery could reach it again. The two facts get two values.
      console.warn(
        `[aio:sync] reducer failed for ${cell}:${action}: ${thrownText(e)}`,
      );
      lastReducerError = e;
      return REDUCER_FAILED;
    }
  };

  _engine = createSyncEngine({
    clientId: clientId(),
    cells: cfgs,
    // A dropped op is a LOCAL MUTATION THAT NEVER REACHED THE SERVER — the
    // one thing this buffer exists to prevent. `onDrop` existed but nothing
    // ever passed it, so every drop (capacity, or a stale unconfirmed op
    // evicted under backpressure) was invisible to the app AND to the console
    //. Report it: loudly, once per op, with the cell and action.
    buffer: createOpBuffer(
      createSyncOpStorage(syncStoragePrefix(appScope())),
      {
        // A cell's `sync: { offline: { retention } }` reaches the eviction rule
        // HERE — it was normalized, typed and documented, and then read by
        // nobody, so every cell evicted at the 4h default no matter what it
        // asked for. Parsed per cell (the config is per cell), and a value the
        // parser cannot read throws rather than silently becoming 4h.
        staleAfterFor: (cell) => _retentionMsOf(cells, cell),
        onDrop: (op, reason) => {
          const what = `${op.cell}:${op.action}`;
          // What this drop PROVES, per reason — never the worst case. One
          // shared sentence told the user an EVICTED op "never reached the
          // server", which nobody knows: it was sent, and its ack may have
          // died with the socket. See `dropReport`.
          const said = dropReport(reason);
          console.error(
            `[aio:sync] DROPPED an unsynced change (${reason}): ${what} — ` +
              said.what,
          );
          diagEmit({
            type: "sync-op-dropped",
            severity: "error",
            source: "sync",
            message: `Unsynced change dropped (${reason}): ${what}`,
            detail: { cell: op.cell, action: op.action, opId: op.id, reason },
            hint: said.hint,
          });
        },
      },
    ),
    send,
    reducer,
    // `produce` over the method: same input, same output, input untouched —
    // which is what lets the engine run a fold twice to catch a method that
    // reads a clock or a random source (see `reduceChecked`).
    pureReducer: true,
    lastReducerError: () => lastReducerError,
    getConfirmedState: () => confirmed,
    setConfirmedState: (cell, state) => {
      confirmed[cell] = state;
    },
    onStateUpdate: (cell, optimistic) => {
      // The optimistic view IS what the UI shows — push it into the cell
      // signal that reactive reads (counter.count) subscribe to.
      const def = cells.get(cell);
      if (!def) return;
      _engineDriven.add(cell);
      getCellSignal(cell, def.__aio.state).set(optimistic);
    },
    log: { warn: (m) => console.warn(m), debug: (m) => console.debug(m) },
  });

  // Only now, with an engine that exists: a boot that threw above leaves the
  // cells on plain actions, and their signals stay server-driven.
  // `pending` is the unconfirmed count the optimistic view replays — set in
  // the same tick as that view (sync-engine.ts `rebaseCell`). Every frame for
  // an engine-driven cell, painted or skipped, is marked for `checkFrames`.
  _confirmed = confirmed;
  _setCellSignalOwner((cell) => {
    if (!_engine || !_engineDriven.has(cell)) return false;
    _frameSeen.add(cell);
    armFrameCheck();
    return _engine.getStatus(cell).pending > 0;
  });

  // Replay anything queued offline from a previous session.
  watch("sync:request", _engine.requestSync());
  return _engine;
}

/** Bring every cell the resolver now names into the running engine.
 *
 *  A shell templated at BUILD time (Electron, Android, a static web build)
 *  learns the server's `localFirst` adoptions from the `cfg` frame, after the
 *  engine may already have booted for the cells that say `sync: true`
 *  themselves. The engine's cell set was fixed at boot, so in an app with
 *  both every ADOPTED cell kept round-tripping for the whole session there
 *  — no optimistic call, no durable offline queue — while the server-served
 *  page of the same app ran them locally. Returns the cells added. */
export function adoptBrowserSyncCells(): string[] {
  if (!_engine || !_syncCells) return [];
  const added: string[] = [];
  for (const [id, def] of syncCellsNow()) {
    if (_syncCells.has(id)) continue;
    _syncCells.set(id, def);
    _confirmed[id] = { ...(def.__aio.state as Record<string, unknown>) };
    added.push(id);
    watch("sync:request", _engine.addCell(id, def.__aio.syncConfig!));
  }
  return added;
}

/** Transport lifecycle: flush queued ops on reconnect, mark offline on drop. */
export function setSyncOnline(online: boolean): void {
  _engine?.setOnline(online);
}

/** Test hook — drop the engine so a fresh init can run. */
export function _resetBrowserSync(): void {
  // STOP it, then drop it. Dropping the reference alone left the catch-up
  // watchdog armed, and Deno's sanitizer then blamed whichever test ran next
  // for "2 timers were started in this test, but never completed" — nineteen
  // sync tests, none of which had started a timer, and every one of them green
  // on its own.
  _engine?.dispose();
  _engine = null;
  _setCellSignalOwner(null);
  _engineDriven.clear();
  _frameSeen.clear();
  if (_frameCheck !== null) clearTimeout(_frameCheck);
  _frameCheck = null;
  _confirmed = {};
  if (_syncErrTimer !== null) clearTimeout(_syncErrTimer);
  _syncErrTimer = null;
  _syncErrSaid = null;
  _unsavedSaid.clear();
  _syncCells = null;
  _storageWarned = false;
  _skipSaid.clear();
}
