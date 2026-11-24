// src/sync/types.ts — Shared CRDT types
import type { StatePatchOp } from "./state-patch.ts";

/**
 * Hybrid Logical Clock: [physical_ms, counter, nodeId]
 */
export type HLC = [physical: number, counter: number, nodeId: string];

/** Merge strategy names */
export type MergeStrategy =
  | "lww"
  | "counter"
  | "lww-per-key"
  | "set-add"
  | "set-remove"
  /** Three-way text merge against the agreed base — see `merge-text.ts`.
   *  Two peers editing different parts of a note both keep their edit; two
   *  editing the same part is a real conflict, resolved by HLC exactly as
   *  `lww` would and REPORTED through `onConflict`. */
  | "text";

/** Per-cell sync configuration (normalized from sync: true | {...}) */
export interface SyncConfig {
  merge: Record<string, MergeStrategy>;
  identity: Record<string, string>;
  offline: { retention: string };
  onConflict?: (conflicts: SyncConflict[]) => void;
  onSync?: (stats: SyncStats) => void;
  /** Called when the SERVER rejects one of this client's ops (D11) — show
   *  real feedback; the optimistic view has already rolled back. */
  onRejected?: (info: { opId: string; reason: string }) => void;
}

/** Conflict descriptor passed to onConflict callback */
export interface SyncConflict {
  field: string;
  local: unknown;
  remote: unknown;
  resolution: MergeStrategy;
}

/** What one completed catch-up did for one cell — the argument `onSync` gets.
 *
 *  Carries the cell's SyncStatus too, because that is the only reader it has:
 *  the type was documented as "exposed to UI via useCell()" and no code path
 *  outside the engine ever read it. */
export interface SyncStats {
  /** Ops (and the snapshot, if any) this catch-up folded into confirmed state. */
  merged: number;
  /** Field conflicts seen since this cell's previous catch-up. */
  conflicts: number;
  /** Milliseconds from the sync request going out to this fold finishing. */
  elapsed: number;
  /** The cell's status now that the catch-up has landed.
   *
   *  Optional only because aio's public surface is additive-only — the engine
   *  always supplies it. */
  status?: SyncStatus["status"];
  /** Ops still waiting for an ack. Always supplied — see `status`. */
  pending?: number;
}

/** A sync cell's live status. Reaching the app through `onSync` (SyncStats
 *  carries it) — the engine keeps the record, and this is how it is read. */
export interface SyncStatus {
  status: "online" | "offline" | "syncing" | "blocked";
  pending: number;
  lastSync: number;
}

/** A stamped operation in the op-log
 *  @internal Engine/framework wiring (alpha52 sweep) — not public API.
 */
export interface SyncOp {
  id: string;
  cell: string;
  action: string;
  payload: unknown;
  hlc: HLC;
  confirmed: boolean;
  /** Client-side creation timestamp (ms) for TTL-based eviction during backpressure. */
  _clientTs?: number;
  /** Made by a build that re-makes a stale-refused op under an id derived
   *  from its own (`reissueStale`): every tab of such a build that re-makes
   *  it makes the same op, which the server applies once. An op without it —
   *  an older build's, imported into this queue — is never re-made here: its
   *  own tab re-makes it under an id only that tab knows. */
  _remake?: 1;
  /** Server-issued monotonic timestamp — stamped on server broadcasts so
   *  peers can advance their sync cursor as they apply the op. */
  serverTs?: number;
  /** The cell's declared `version` when the op was WRITTEN (server-stamped at
   *  persist). Boot replay compares it with the version the running build
   *  declares — an op from an older shape goes through `onMigrate` or is
   *  skipped loudly, never applied blind (a field report, §3.1).
   *  `-1` = the row predates the stamp (unknown). */
  version?: number;
}

/**
 * "op" frame payload: client→server or server→client op (v2: the envelope
 * kind is the discriminator — no wrapper key).

 *  @internal Engine/framework wiring (alpha52 sweep) — not public API.
 */
export interface OpMessage {
  id: string;
  hlc: HLC;
  cell: string;
  action: string;
  payload: unknown;
  /** Server-issued cursor stamp (see SyncOp.serverTs). */
  serverTs?: number;
}

/**
 * "op-rejected" frame payload: server→origin-client op rejection (perfect-aio
 * D11 — every rejected change is explainable). Sent INSTEAD of an ack when
 * the server's re-execution refused the op (validate hook / guard); the
 * client drops the op, rebases (optimistic view snaps back), and surfaces
 * the reason.
 */
export interface OpRejectedMessage {
  opId: string;
  cell: string;
  reason: string;
  /** See `AckMessage.serverNow` — sent with a clock-drift or stale refusal. */
  serverNow?: number;
  /** The server refused this op before, with this reason, and this is the
   *  same refusal again (`refuseIfRefusedBefore`). Additive, informational:
   *  no client branches on it — whether the first answer reached anyone is
   *  not something a client can know, and a refusal must never go unreported. */
  again?: true;
}

/**
 * "sync-ack" frame payload: server→client per-op CRDT ack.

 *  @internal Engine/framework wiring (alpha52 sweep) — not public API.
 */
export interface AckMessage {
  cell: string;
  opId: string;
  serverHlc: HLC;
  /** The op's server_ts. Lets the client tell whether a snapshot it already
   *  installed ALREADY contains this op — see `snapshotServerTs` below.
   *  Present for a duplicate re-ack too (the position is read back from the
   *  op-log row, or from the compaction tombstone that replaced it). Absent
   *  only when the store genuinely cannot say — a pre-alpha43 server, or a
   *  tombstone written before the column existed; the client then falls back
   *  to its previous behaviour. */
  serverTs?: number;
  /** The server's wall clock (ms) when it sent the frame. A client whose
   *  clock is off by more than `maxDrift` runs its HLC on it (sync-engine's
   *  `noteServerClock`). Absent from a server built before it. */
  serverNow?: number;
}

/**
 * "sync-req" frame payload: client→server sync request.

 *  @internal Engine/framework wiring (alpha52 sweep) — not public API.
 */
export interface SyncRequest {
  clientId: string;
  /** Per-SESSION nonce of the requesting engine — the same nonce its op ids
   *  carry (`clientId-session-counter.random`).
   *
   *  `clientId` is persisted, so two live clients can share one: a cloned
   *  browser profile, a copied Electron app directory, a restored backup.
   *  Filtering "the client's own ops" out of a catch-up by client id alone
   *  therefore hid each clone's ops from the other, permanently. With the
   *  session the server filters exactly the requester's own ops. Optional: a
   *  client built before the field simply omits it and the server falls back
   *  to the client-id rule. */
  session?: string;
  /** The session's PRIVATE key — sent only here, never in an op or a
   *  broadcast. The session nonce is public (it is in every op id), so the
   *  server binds the session to the connection whose announce carries this
   *  key, and a reconnect with the same key moves it; an op frame under a
   *  session bound to another connection is refused. Optional: an engine
   *  built before it binds nothing, as before. */
  sessionKey?: string;
  /** Monotonic per-engine id of this request, echoed on the response.
   *
   *  Two catch-ups can be in flight at once (a reconnect while a manual
   *  `requestSync` is outstanding). Without the id the FIRST response opened
   *  the ordering gate for BOTH, so frames arriving before the second response
   *  applied ahead of the older ops that response carries — the exact
   *  misordering the gate exists to prevent. Optional: a server that does not
   *  echo it puts the client back on the previous (any-response-opens)
   *  behaviour. */
  reqId?: number;
  cells: Record<string, { lastHlc: HLC | null; lastServerTs?: number }>;
  pendingOps: SyncOp[];
  /** Cells to serve as a SNAPSHOT whatever the cursor says.
   *
   *  A cursor proves which ops a client was sent, not that folding them gave
   *  the server's answer: a sync method that reads a clock or a random source
   *  (`crypto.randomUUID()` in `add`) computes a different value on every
   *  replica that replays it, and the client's state forks while its cursor
   *  stays perfectly current. The engine detects that (it re-runs the reducer
   *  on the same input) and asks for the server's state here. Optional: a
   *  server built before the field ignores it, and the client's loud warning
   *  is then the whole of the answer. */
  resync?: string[];
  /** This engine folds a pushed server-origin write sent as a PATCH
   *  (`SyncResponse` mode `"push"`). A client built before it omits the field,
   *  and the server then sends that socket the whole cell instead — the only
   *  push shape it knows. */
  pushPatch?: boolean;
}

/**
 * "sync-res" frame payload: ops since the client's cursor. lowWater is a
 * per-cell map when the server tracks multiple cells (see server-handler.ts).

 *  @internal Engine/framework wiring (alpha52 sweep) — not public API.
 */
export type SyncResponse =
  | {
    mode: "incremental";
    /** Echo of the request's `reqId` (see SyncRequest). */
    reqId?: number;
    ops: SyncOp[];
    // No `rebase?: SyncOp[]` here. It was declared, read by the client
    // (`handleSyncResponse` fed its HLCs into the clock) and NEVER written by
    // the server — dead on both sides, and the kind of dead that reads as
    // protocol: someone maintaining either half would reasonably preserve it.
    // A server-driven rebase, if it is ever wanted, is a wire change with its
    // own version bump, not a field waiting quietly in a type.
    lowWater: HLC | Record<string, HLC>;
    /** Per-cell server_ts cursor — reserved under each cell's lock, so ops
     *  the client hasn't seen are strictly above it (no re-delivery). */
    lastServerTs?: Record<string, number>;
    /** See `AckMessage.serverNow`. */
    serverNow?: number;
  }
  | {
    mode: "snapshot";
    /** Echo of the request's `reqId` (see SyncRequest). */
    reqId?: number;
    snapshot: Record<string, unknown>;
    ops: SyncOp[];
    lowWater: HLC | Record<string, HLC>;
    /** Per-cell server_ts cursor (see incremental). */
    lastServerTs?: Record<string, number>;
    /** Cells whose request cursor this server NEVER issued (it sat above the
     *  log's high-water mark): the client synced with a different history —
     *  a restored backup, a wiped data dir, another app on the same port.
     *  For each, the snapshot is authoritative and the client must adopt
     *  `lastServerTs[cell]` as-is, bypassing its never-regress rule (which
     *  exists for out-of-order responses in ONE history, and would otherwise
     *  pin the foreign cursor forever). Absent from a server built before
     *  the field; a client built before it ignores it (and stays divergent,
     *  which the server logs). */
    reset?: string[];
    /** See `AckMessage.serverNow`. */
    serverNow?: number;
    /** An UNSOLICITED snapshot: a server-origin write (an effect, cron, a
     *  serverFn, `am dispatch`, an async method) committed to these cells, and
     *  no op exists for a client to fold. `lastServerTs[cell]` is the position
     *  the state was captured at, under the cell's lock — the same watermark a
     *  catch-up snapshot carries. Pushed with `reqId: 0`, so a client built
     *  before the field never takes it for the answer to its own catch-up. */
    push?: boolean;
  }
  | {
    /** A server-origin write pushed as a PATCH against the state last pushed
     *  — see `PushPatch`. Always `push: true` and `reqId: 0`, and never a
     *  `lastServerTs`: a client built before this mode ignores the mode and
     *  would save that map as its cursor, sealing the write it did not apply.
     *  Such a client is sent the whole cell instead (see
     *  `SyncRequest.pushPatch`). */
    mode: "push";
    push: true;
    reqId: 0;
    ops: SyncOp[];
    lowWater: Record<string, HLC>;
    patch: Record<string, PushPatch>;
  };

/** One cell's pushed server write, as a patch.
 *  @internal Engine/framework wiring — not public API. */
export interface PushPatch {
  /** The position the state was captured at, under the cell's lock — the
   *  same watermark a pushed or catch-up snapshot carries. */
  ts: number;
  /** The changed leaves, against the state the server last pushed
   *  (`state-patch.ts`). */
  set: StatePatchOp[];
  /** `stateDigest` of the server's state at `ts`. The client applies `set`
   *  to its confirmed state and installs the result only when it digests to
   *  this; otherwise it re-syncs the cell. */
  digest: string;
}

/** The `op-rejected` reason PREFIX for a change the server could no longer
 *  recognise as a resend.
 *
 *  Compaction tombstones the ids of the ops it deletes so a resend after a
 *  lost ack still dedups; the tombstones are swept after the tombstone window
 *  (24h, or the cell's `offline.retention` when longer — `compact.ts`). Past
 *  it, an UNKNOWN op stamped older than the window is a resend the server
 *  cannot tell from a new change, and applying it would apply it TWICE if it
 *  was one. So it is refused, with a reason that starts with this token: the
 *  client matches the prefix, drops the op from its pending buffer under the
 *  same reason (`onDrop`) and stops re-sending it. A prefix, not the whole
 *  string, so the human half of the reason can name the age and the knob
 *  without the machine half changing. Additive on the wire: a rejection
 *  reason was always a free-form string. */
export const STALE_OP_REASON = "stale-beyond-retention";

/** Default sync config values.
 *
 *  Every key here has a reader. `compactIntervalMs` and `syncRetryMs` did not:
 *  nothing has ever compacted on a timer (compaction is triggered by op count
 *  and by the server-write debounce) and nothing retried on that interval (a
 *  catch-up is driven by reconnect, and the `sync-err` backoff lives at its own
 *  call site in browser-sync). A default nobody reads is a setting that
 *  silently does not exist — removed rather than left looking configurable.
 *  @internal alpha70 — test seam via src/testing/internal.ts */
export const SYNC_DEFAULTS = {
  maxDrift: 60_000,
  pendingCap: 500,
  compactOps: 1000,
  defaultRetention: "4h",
} as const;

/**
 * Normalize sync: true | SyncConfig → SyncConfig

 *  @internal Engine/framework wiring (alpha52 sweep) — not public API.
 */
/** Every key a cell's `sync:` object may carry. Same rule as `cell()`'s own
 *  option check: a key nothing reads is a feature that silently does not
 *  exist, and here the cost is the highest in the framework — `sync: { mrege:
 *  { count: "counter" } }` resolves every conflict last-write-wins instead of
 *  the strategy the app declared, and the symptom is lost data, later, on
 *  someone else's machine. */
const VALID_SYNC_KEYS: ReadonlySet<string> = new Set([
  "merge",
  "identity",
  "offline",
  "onConflict",
  "onSync",
  "onRejected",
]);

/** Every strategy `mergeField` actually implements.
 *
 *  The key check above exists because "a key nothing reads is a feature that
 *  silently does not exist" — and the VALUE decides the merge, so a typo there
 *  costs the same and was not checked at all. `merge: { count: "countre" }`
 *  was accepted verbatim; `mergeField`'s switch has no default, so it returned
 *  `undefined`, the engine's catch reported a raw
 *  `TypeError: Cannot read properties of undefined (reading 'value')`, and the
 *  field resolved last-write-wins — the exact failure this file's own comment
 *  says the key check was written to prevent, applied to the half that decides
 *  the answer. aio apps are transpiled, not type-checked, at runtime, so a
 *  typo'd strategy ships.
 *
 *  The VALUE is checked; `identity` deliberately is NOT. A first version also
 *  refused an `identity` for a field with no set/array strategy, reasoning
 *  that nothing would read it — and `tests/local-first.test.ts` documents
 *  `sync: { identity: { xs: "id" } }` on its own as a supported shape. A
 *  refusal has to be right about what the framework accepts, not only about
 *  what one reading of the code suggests; the full suite said so, which is
 *  what it is for. */
const VALID_MERGE_STRATEGIES: ReadonlySet<string> = new Set<MergeStrategy>([
  "lww",
  "counter",
  "lww-per-key",
  "set-add",
  "set-remove",
  "text",
]);

/** `sync: true` or a partial config → the complete one every consumer reads.
 *
 *  THE place a cell's sync options are resolved, and the place a misspelled one
 *  is refused: `sync: { mrege: … }` used to resolve every conflict
 *  last-write-wins while the app believed it had declared a strategy. A key aio
 *  does not read does nothing, silently, until you notice the behaviour you
 *  configured never happened — so an unknown key throws here, naming it and
 *  listing what is valid.
 *
 *  Pure: same input, same output, no defaults read from anywhere else. */
export function normalizeSyncConfig(
  raw: true | Partial<SyncConfig>,
): SyncConfig {
  if (raw && raw !== true && typeof raw === "object") {
    const unknown = Object.keys(raw).filter((k) => !VALID_SYNC_KEYS.has(k));
    if (unknown.length > 0) {
      throw new Error(
        `sync: unknown option ${unknown.map((k) => `"${k}"`).join(", ")}. ` +
          `Valid keys: ${[...VALID_SYNC_KEYS].sort().join(", ")}.`,
      );
    }
    // …and the VALUES, which are what actually decide the merge.
    const merge = raw.merge;
    if (merge && typeof merge === "object") {
      for (const [field, strategy] of Object.entries(merge)) {
        if (!VALID_MERGE_STRATEGIES.has(strategy as string)) {
          throw new Error(
            `sync: merge["${field}"] is ${JSON.stringify(strategy)}, which ` +
              `is not a merge strategy. Valid: ${
                [...VALID_MERGE_STRATEGIES].sort().join(", ")
              }. A strategy aio does not implement resolves the field ` +
              `last-write-wins instead, and the symptom is lost data, later, ` +
              `on someone else's machine.`,
          );
        }
      }
    }
  }
  if (raw === true) {
    return {
      merge: {},
      identity: {},
      offline: { retention: SYNC_DEFAULTS.defaultRetention },
    };
  }
  return {
    merge: raw.merge ?? {},
    identity: raw.identity ?? {},
    offline: raw.offline ?? { retention: SYNC_DEFAULTS.defaultRetention },
    onConflict: raw.onConflict,
    onSync: raw.onSync,
    onRejected: raw.onRejected,
  };
}
