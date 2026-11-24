// src/sync/server-store.ts — DB persistence layer for server-side sync
import type { DB } from "../db/types.ts";
import type { HLC, SyncOp } from "./types.ts";
import { log } from "../diagnostics/logger-api.ts";

/** Row shape returned by sync_ops queries. */
interface OpRow {
  id: string;
  cell: string;
  action: string;
  payload: string;
  hlc_phys: number;
  hlc_cnt: number;
  hlc_node: string;
  server_ts?: number;
  version?: number;
}

function rowToOp(r: OpRow): SyncOp {
  return {
    id: r.id,
    cell: r.cell,
    action: r.action,
    payload: JSON.parse(r.payload),
    hlc: [r.hlc_phys, r.hlc_cnt, r.hlc_node] as HLC,
    confirmed: true,
    // The op's POSITION, carried to the client. A catch-up is a batch of ops
    // the server applied in the past, and the client rebuilds confirmed state
    // by replaying them — which only reproduces the server's state if it
    // replays them in the server's order, interleaved with the acks for its
    // own ops that the same response is answering. Without the position it
    // cannot do that (see the ordered fold in sync-engine's
    // `handleSyncResponse`); broadcasts have always carried it.
    ...(typeof r.server_ts === "number" ? { serverTs: r.server_ts } : {}),
    // The shape version the op was written under (see SyncOp.version).
    ...(typeof r.version === "number" ? { version: r.version } : {}),
  };
}

// Strictly monotonic server_ts issuance. Bare Date.now() ties within one ms,
// and the sync cursor is a strict `server_ts > ?` — an op stamped in the same
// ms as the last one a client saw would never be delivered (silent divergence).
let _lastServerTs = 0;
// Which DATABASES this process has already seeded from. The high-water mark is
// a property of a database, not of a process: a single `_seeded` boolean meant
// the SECOND store opened in one process (a profile restore, a test server, a
// reopened db) skipped its seed entirely and could stamp new ops underneath its
// own log — undeliverable to any client already holding that cursor.
let _seededDbs = new WeakSet<DB>();
/** The highest position this process has HANDED OUT for each database — a
 *  reserved cursor, a snapshot position, an inserted op's stamp. Unlike
 *  {@linkcode highWaterTs} it never goes down (see {@linkcode issuedHighWater}). */
let _handedOut = new WeakMap<DB, number>();
function noteHandedOut(db: DB, ts: number): void {
  if (ts > (_handedOut.get(db) ?? 0)) _handedOut.set(db, ts);
}

/**
 * The DURABLE high-water mark of the `server_ts` sequence: the greatest value
 * the store itself can still prove was issued, after any restart.
 *
 * PROTOCOL INVARIANT (the one this file exists to keep):
 *   a `server_ts` handed to a client as a catch-up cursor must NEVER be
 *   crossed backwards by a later-issued op — including across a restart.
 *   `loadOpsSince` is a strict `server_ts > cursor`, so an op stamped at or
 *   below a cursor a client already holds is undeliverable to that client
 *   FOREVER, and nothing anywhere reports it. Silent, permanent op loss.
 *
 * The in-memory issuer (`_lastServerTs`) is only a CACHE of this sequence, and
 * it runs AHEAD of the log in ways `MAX(server_ts) FROM sync_ops` cannot see:
 *   - a duplicate `INSERT OR IGNORE` used to consume a ts that no row carries;
 *   - compaction DELETEs op rows (their max survives only in `compacted_ts`);
 *   - a D11-rejected op is DELETEd after being stamped.
 * So "highest surviving row" is NOT the high-water mark, and seeding from it
 * after a restart re-issues values that were already echoed as cursors (chaos
 * seed 3858958063: `_lastServerTs` had run to …2231 through duplicate persists,
 * a client held the echoed cursor …2224, the restart re-seeded to the row max
 * and stamped the next op …2222 — invisible to that client for good).
 *
 * The fix is structural rather than per-source: everything derived from this
 * sequence that leaves the server (`reserveServerTs`) is taken from durable
 * state, and the issuer is re-seeded from the same expression. A future delete
 * path or a burned ts therefore cannot re-open the hole.
 */
async function highWaterTs(db: DB): Promise<number> {
  try {
    const { rows } = await db.query<{ ts: number | null }>(
      `SELECT MAX(ts) AS ts FROM (
         SELECT MAX(server_ts) AS ts FROM sync_ops
         UNION ALL
         SELECT MAX(compacted_ts) AS ts FROM sync_meta)`,
    );
    return rows[0]?.ts ?? 0;
  } catch (e) {
    // Pre-migration DB (no compacted_ts column) — the op-log alone still
    // covers every ts that has a row.
    if (!isMissingSchema(e)) throw e;
    try {
      const { rows } = await db.query<{ ts: number | null }>(
        "SELECT MAX(server_ts) AS ts FROM sync_ops",
      );
      return rows[0]?.ts ?? 0;
    } catch (e) {
      if (!isMissingSchema(e)) throw e;
      return 0; // fresh DB / no table yet — wall clock is correct
    }
  }
}

/** The ONE error the schema fallbacks here exist for: a table or column an
 *  older (or not-yet-migrated) store lacks. Anything else — a locked or
 *  unreadable file, a closed handle, I/O — is a real failure, and answering
 *  "0 / no snapshot" for it silently re-based cursors and catch-ups. */
function isMissingSchema(e: unknown): boolean {
  return /no such (table|column)/i.test(
    e instanceof Error ? e.message : String(e),
  );
}

/** Seed the issuer from the durable high-water mark once per database, so a
 *  restart — or a switch to another store in the same process — resumes
 *  strictly ABOVE every value that store ever issued (see
 *  {@linkcode highWaterTs}). A failed read throws and leaves the store
 *  unseeded — issuing on the wall clock alone could stamp below a cursor a
 *  client already holds. */
async function seedServerTs(db: DB): Promise<void> {
  if (_seededDbs.has(db)) return;
  const hw = await highWaterTs(db); // a throw leaves it unseeded: retried next call
  _seededDbs.add(db);
  if (hw > _lastServerTs) _lastServerTs = hw;
}

function nextServerTs(): number {
  _lastServerTs = Math.max(Date.now(), _lastServerTs + 1);
  return _lastServerTs;
}

/** TEST ONLY: simulate a process restart (issuer forgets, next call re-seeds). */
// aio-ok(dead-wiring): a test seam — only tests/ reach it, the product never does
export function _resetServerTsForTest(): void {
  _lastServerTs = 0;
  _seededDbs = new WeakSet<DB>();
  _handedOut = new WeakMap<DB, number>();
}

/**
 * Reserve the current cursor position: every op persisted AFTER this call gets
 * a strictly greater server_ts. Taking this inside a cell's lock before reading
 * ops/state makes `lastServerTs` echoed to clients race-free — nothing the
 * client hasn't seen can sit at or below the cursor.
 *
 * The reservation is the DURABLE high-water mark, never the in-memory issuer:
 * a cursor the client keeps must be reproducible by the store after a restart,
 * or the restarted issuer stamps new ops underneath it and they are
 * undeliverable to that client forever (see {@linkcode highWaterTs}).
 * Both halves hold:
 *   - everything persisted so far is ≤ it (it IS the max over the log), and
 *   - everything persisted later is > it (the issuer is bumped to ≥ it here,
 *     and `nextServerTs` is strictly increasing).
 */
export async function reserveServerTs(db: DB): Promise<number> {
  await seedServerTs(db);
  const hw = await highWaterTs(db);
  if (hw > _lastServerTs) _lastServerTs = hw;
  noteHandedOut(db, hw);
  return hw;
}

/**
 * {@linkcode reserveServerTs}, raised to the highest position this process
 * has ever handed out for `db` — the bound a client cursor from THIS server
 * can never exceed.
 *
 * The durable mark alone can go DOWN: `server_ts` is one sequence across all
 * cells, and a refused op's row is DELETEd. A catch-up for cell B reserved
 * while cell A's soon-refused op was the log's maximum hands out that op's
 * position; once the row is gone the durable mark sits below a cursor this
 * server issued, and the handler's foreign-cursor check declared the client's
 * next ordinary catch-up a "different history" — reset, snapshot, and a false
 * "restored backup / wiped data dir" warning. Only a restart or another store
 * can make a cursor genuinely foreign, and neither carries this in-process
 * record over (it is per database, and a restart starts it empty).
 */
export async function issuedHighWater(db: DB): Promise<number> {
  const hw = await reserveServerTs(db);
  return Math.max(hw, _handedOut.get(db) ?? 0);
}

/**
 * Issue the cursor position a freshly written snapshot reflects.
 *
 * A snapshot is the cell's LIVE state, which is strictly more than its op log:
 * a server-origin write (effect, cron, serverFn) changes state without
 * producing any op at all, and compaction folds it in. So "the client has
 * every op above its cursor" does NOT mean "the client's state matches the
 * server's" — the only honest answer is the position of the snapshot itself,
 * compared against the client's cursor.
 *
 * It BURNS a value from the same sequence rather than reusing the log's max:
 * with an empty log the max is 0, and a cursorless client (`0 < 0` is false)
 * was told it was up to date while every byte of the cell lived in a snapshot
 * it never received. A burned position is strictly above every op persisted so
 * far and strictly below every op persisted after, which is exactly what the
 * comparison needs, and `highWaterTs` already counts it as durable.
 */
export async function issueSnapshotTs(db: DB): Promise<number> {
  await seedServerTs(db);
  const hw = await highWaterTs(db);
  if (hw > _lastServerTs) _lastServerTs = hw;
  const ts = nextServerTs();
  noteHandedOut(db, ts);
  return ts;
}

/**
 * Persist a sync op to the op-log (INSERT OR IGNORE — idempotent).
 * Returns the issued server_ts when the row was newly inserted, or null for a
 * duplicate — callers must not re-dispatch/re-broadcast a duplicate, and must
 * stamp broadcasts with the returned ts so peers can advance their cursor.

 *  @internal Engine/framework wiring (alpha52 sweep) — not public API.
 */
export async function persistOp(
  db: DB,
  op: { id: string; hlc: HLC; cell: string; action: string; payload: unknown },
  /** The cell's declared shape `version` at write time — stamped on the row so
   *  the boot replay can tell an op from an older shape apart (field report §3.1).
   *  Callers pass the cell's declared version; the default is the default
   *  `version` a cell declares (0). */
  cellVersion = 0,
  /** Told the issued `server_ts` BEFORE the row is inserted, synchronously —
   *  the host's journal records the op's intent there (journal.ts J3). A
   *  throw is the caller's: the op is then not inserted. */
  onIssue?: (serverTs: number) => void,
): Promise<number | null> {
  await seedServerTs(db);
  // Known-id check first (see `isKnownOpId`): a duplicate reaching the INSERT
  // would still have CONSUMED a server_ts that no row ever carries, pushing
  // the in-memory issuer above anything the store can prove after a restart.
  // Duplicates are routine (every reconnect re-sends its pending buffer), so
  // this was the main engine of issuer/log drift. Checking first makes the
  // sequence advance only for ops that actually get a row.
  if (await isKnownOpId(db, op.id)) return null;
  const [hlcPhys, hlcCnt, hlcNode] = op.hlc;
  // INSERT OR IGNORE stays the authority (`changes === 0` ⇒ duplicate): the
  // check above is an optimization, not the correctness boundary.
  const serverTs = nextServerTs();
  onIssue?.(serverTs);
  const insert = async () =>
    await db.execute(
      `INSERT OR IGNORE INTO sync_ops (id, cell, action, payload, hlc_phys, hlc_cnt, hlc_node, server_ts, version, settled)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
      [
        op.id,
        op.cell,
        op.action,
        JSON.stringify(op.payload),
        hlcPhys,
        hlcCnt,
        hlcNode,
        serverTs,
        cellVersion,
      ],
    );
  const { changes } = await insert().catch(async (e) => {
    // A table an older aio created, in a database only `SYNC_SCHEMA` was
    // run on (`CREATE TABLE IF NOT EXISTS` adds no column; `aio.run` applies
    // `SYNC_MIGRATIONS`): the column is added here, once, and the insert
    // made again.
    if (!/no column named settled/.test(String(e))) throw e;
    await db.execute("ALTER TABLE sync_ops ADD COLUMN settled INTEGER").catch(
      (dup) => {
        // Two first inserts at once: the other one added it.
        if (!/duplicate column/.test(String(dup))) throw dup;
      },
    );
    return insert();
  });
  if (changes === 0) return null;
  noteHandedOut(db, serverTs);
  return serverTs;
}

/**
 * Mark an op's dispatch as SETTLED — accepted by the server's own reduce.
 *
 * The row is written BEFORE the dispatch (`persistOp`, `settled = 0`) and a
 * refusal deletes it after. A process killed in between leaves the row of an
 * op the server refused, or never decided: the boot replay must be able to
 * tell it from an op that was accepted, acknowledged and no longer folds (a
 * changed method — that one quarantines). This mark is the difference, so it
 * is written before anyone is told the op landed (ack, broadcast).
 *
 * Several ids are ONE statement — one commit (the handler marks the ops in
 * flight on different cells together).
 *
 *  @internal Engine/framework wiring — not public API.
 */
export async function settleOp(db: DB, ...ids: string[]): Promise<void> {
  await db.execute(
    `UPDATE sync_ops SET settled = 1 WHERE id IN (${
      ids.map(() => "?").join(", ")
    })`,
    ids,
  );
}

/** Does the store still KNOW this op id — a live row in `sync_ops`, or the
 *  compaction tombstone that replaced it?
 *
 *  Both halves in one round trip (both are PK lookups). The tombstone half is
 *  what keeps dedup sound across compaction: compaction DELETEs op rows, so
 *  `INSERT OR IGNORE` alone forgets ids the log rolled over, and a client
 *  re-sending such an op (ack lost → resend after compaction) would be
 *  re-inserted and re-dispatched — a server double-apply.
 *
 *  ONE decider, shared by `persistOp` (skip the INSERT for a known id) and the
 *  handler's staleness gate (an UNKNOWN id stamped older than the tombstone
 *  window is a resend this store can no longer recognise — see
 *  `STALE_OP_REASON`). Two spellings of "known" would drift exactly where a
 *  drift is a double application. */
export async function isKnownOpId(db: DB, id: string): Promise<boolean> {
  const { rows } = await db.query<{ id: string }>(
    `SELECT id FROM sync_compacted_ids WHERE id = ?
     UNION ALL
     SELECT id FROM sync_ops WHERE id = ?
     LIMIT 1`,
    [id, id],
  );
  return rows.length > 0;
}

// A refusal record never outranks what the store knows: an op with a live
// row or a tombstone was applied, and is acknowledged as a duplicate.
const REFUSED_UNKNOWN = `NOT EXISTS (SELECT 1 FROM sync_ops o WHERE o.id = r.id)
  AND NOT EXISTS (SELECT 1 FROM sync_compacted_ids t WHERE t.id = r.id)`;

/** The reason this store refused op `id` with, or undefined.
 *
 *  A refused op leaves no row and no tombstone (`isKnownOpId` says unknown),
 *  so without this record a resend after a restart, a deploy or the handler's
 *  in-memory cap was applied — while its author had been told "refused". */
export async function refusedReason(
  db: DB,
  id: string,
): Promise<string | undefined> {
  const { rows } = await db.query<{ reason: string }>(
    `SELECT r.reason FROM sync_refusals r WHERE r.id = ? AND ${REFUSED_UNKNOWN}`,
    [id],
  );
  return rows[0]?.reason;
}

/** Up to `limit` refusal records, newest first — the ones a resend is
 *  likeliest to meet. Unswept ones too: whether a record has expired is the
 *  sweep's to say (`refusalSweep`). */
export async function loadRefusals(
  db: DB,
  limit: number,
): Promise<{ id: string; reason: string }[]> {
  const { rows } = await db.query<{ id: string; reason: string }>(
    `SELECT r.id, r.reason FROM sync_refusals r WHERE ${REFUSED_UNKNOWN}
     ORDER BY r.at DESC LIMIT ?`,
    [limit],
  );
  return rows;
}

/** Kinds of refusal record (`sync_refusals.door`). */
export const REFUSAL = {
  /** Decided on the op's row (a method, `validate`): kept from the refusal. */
  decided: 0,
  /** At the door (an unknown cell, access, quarantine): from the refusal. */
  door: 1,
  /** An op stamped beyond the drift limit: kept from its stamp. */
  ahead: 2,
} as const;

/** The statements sweeping every cell's refusal records older than that
 *  cell's tombstone window as it is now (`windows`: every known cell), and
 *  every other cell's older than `otherMs`. One indexed range each. */
export function refusalSweep(
  now: number,
  windows: [cell: string, ms: number][],
  otherMs: number,
): { sql: string; params: unknown[] }[] {
  return [
    ...windows.map(([cell, ms]) => ({
      sql: "DELETE FROM sync_refusals WHERE cell = ? AND at < ?",
      params: [cell, now - ms],
    })),
    {
      sql: `DELETE FROM sync_refusals WHERE at < ?${
        windows.length === 0
          ? ""
          : ` AND cell NOT IN (${windows.map(() => "?").join(", ")})`
      }`,
      params: [now - otherMs, ...windows.map(([cell]) => cell)],
    },
  ];
}

/** How many records of each kind the store keeps (`REFUSAL`). A scan of
 *  the table, run only after a sweep — the handler counts in memory between
 *  them. */
export async function refusalCounts(db: DB): Promise<Map<number, number>> {
  const { rows } = await db.query<{ door: number; n: number }>(
    "SELECT door, COUNT(*) AS n FROM sync_refusals GROUP BY door",
  );
  return new Map(rows.map((r) => [r.door, r.n]));
}

/** The statement recording a refusal of `id` from `at`, of `kind` — never
 *  over an earlier one (its reason is the one the origin was told). */
export function refusalInsert(
  id: string,
  cell: string,
  reason: string,
  at: number,
  kind: number,
): { sql: string; params: unknown[] } {
  return {
    sql: `INSERT OR IGNORE INTO sync_refusals (id, cell, reason, at, door)
          VALUES (?, ?, ?, ?, ?)`,
    params: [id, cell, reason, at, kind],
  };
}

/** The statement dropping the furthest-ahead record of an op refused for
 *  its stamp (`REFUSAL.ahead`). */
export const REFUSAL_EVICT_AHEAD = {
  sql: `DELETE FROM sync_refusals WHERE id = (SELECT id FROM sync_refusals
        WHERE door = ${REFUSAL.ahead} ORDER BY at DESC LIMIT 1)`,
  params: [],
};

/** The `server_ts` an op was stamped with, wherever that fact still lives —
 *  the live row, or the compaction tombstone that replaced it. `null` when the
 *  op is unknown, or when the tombstone predates the `server_ts` column
 *  (0 = unknown, never a real position).
 *
 *  This exists because an ack must state the op's cursor position even when
 *  the op is a DUPLICATE (a resend after a lost ack): `persistOp` returns null
 *  for a duplicate — correctly, it must not be re-dispatched — but "don't
 *  re-apply it" and "where does it sit in the log" are two different facts,
 *  and answering the second with silence made the client apply an op its
 *  snapshot already contained a second time (see `handleAck`'s snapshot
 *  watermark). */
export async function getOpServerTs(
  db: DB,
  id: string,
): Promise<number | null> {
  try {
    const { rows } = await db.query<{ ts: number | null }>(
      `SELECT server_ts AS ts FROM sync_ops WHERE id = ?
       UNION ALL
       SELECT server_ts AS ts FROM sync_compacted_ids WHERE id = ?`,
      [id, id],
    );
    for (const r of rows) {
      if (typeof r.ts === "number" && r.ts > 0) return r.ts;
    }
    return null;
  } catch (e) {
    if (!isMissingSchema(e)) throw e;
    // Pre-migration tombstone table (no server_ts column) — unknown, and the
    // ack degrades to its pre-alpha43 shape rather than lying.
    return null;
  }
}

/**
 * Load ops for a cell after the given server_ts cursor (strictly monotonic,
 * matches dispatch order). Without a cursor the FULL op-log is returned, in
 * server_ts (dispatch) order.
 *
 * There is deliberately NO HLC-based filtering (chaos-suite finding,
 * 2026-07-21): HLC order ≠ persist order — same-ms ties and cross-node
 * counters mean a client's HLC watermark can sit "above" concurrently
 * stamped peer ops it never received, so filtering by it silently skipped
 * ops (permanent divergence once the cursor echo sealed them). Re-delivery
 * to a cursorless client that already applied some ops is absorbed by the
 * client-side op-id dedup. `_hlc` is kept in the signature for call-site
 * stability; it must never be used as a delivery filter again (it remains
 * valid as a conservative compaction watermark — see server-handler).

 *  @internal Engine/framework wiring (alpha52 sweep) — not public API.
 */
export async function loadOpsSince(
  db: DB,
  cell: string,
  _hlc: HLC | null,
  lastServerTs?: number | null,
): Promise<SyncOp[]> {
  // Use server_ts cursor when available — strictly monotonic per-server, no concurrency ambiguity
  if (lastServerTs != null && lastServerTs > 0) {
    const { rows } = await db.query<OpRow>(
      `SELECT id, cell, action, payload, hlc_phys, hlc_cnt, hlc_node, server_ts, version
       FROM sync_ops WHERE cell = ? AND server_ts > ?
       ORDER BY server_ts`,
      [cell, lastServerTs],
    );
    return rows.map(rowToOp);
  }

  // No cursor → full op-log in dispatch (server_ts) order, so a replay or a
  // fresh client folds ops in exactly the order the live server applied them.
  const { rows } = await db.query<OpRow>(
    `SELECT id, cell, action, payload, hlc_phys, hlc_cnt, hlc_node, server_ts, version
     FROM sync_ops WHERE cell = ? ORDER BY server_ts`,
    [cell],
  );
  return rows.map(rowToOp);
}

/** The compacted base state for a cell, or null when it was never compacted.
 *
 *  Compaction folds every op at/below an HLC boundary into `sync_snapshots` and
 *  DELETEs those ops — so after the first compaction the op log alone no longer
 *  describes the cell. Anything that rebuilds state from the log (boot replay)
 *  MUST start from this snapshot, or it silently resurrects the cell as it was
 *  at the last compaction boundary… which is to say, empty. */
export async function loadSnapshot(
  db: DB,
  cell: string,
): Promise<
  {
    state: Record<string, unknown>;
    hlc: HLC;
    /** The cell shape `version` the snapshot was written under; -1 = the row
     *  predates the stamp (unknown). */
    cellVersion: number;
  } | null
> {
  const { rows } = await db.query<{
    state: string;
    hlc_phys: number;
    hlc_cnt: number;
    hlc_node: string;
    cell_version: number;
  }>(
    `SELECT state, hlc_phys, hlc_cnt, hlc_node, cell_version FROM sync_snapshots WHERE cell = ?`,
    [cell],
  );
  const row = rows[0];
  if (!row) return null;
  try {
    return {
      state: JSON.parse(row.state) as Record<string, unknown>,
      hlc: [row.hlc_phys, row.hlc_cnt, row.hlc_node],
      cellVersion: typeof row.cell_version === "number" ? row.cell_version : -1,
    };
  } catch (e) {
    log.error(
      "sync",
      `snapshot for "${cell}" is corrupt (${e}) — cannot restore compacted state`,
    );
    return null;
  }
}

/** Does a base snapshot exist for this cell at all?
 *
 *  Distinct from `getCompactedTs`, which answers "at WHICH server_ts is the
 *  snapshot", and answers 0 for three different situations: no snapshot, a
 *  SEEDED snapshot (`seedSyncSnapshot` deliberately leaves the meta row
 *  alone), and a row that predates the `compacted_ts` column (the migration
 *  adds it `DEFAULT 0`). The last two are "a snapshot exists at a position
 *  this log cannot name" — and the catch-up branch read 0 as "no snapshot",
 *  so a client with no cursor was served ops alone and rebuilt the cell from
 *  its own declared `initialState`. For a `localFirst` cell adopted with
 *  existing KV data, that data then vanished from the client on its first
 *  local edit; after an upgrade from a pre-`compacted_ts` aio, every reloaded
 *  client rebuilt from a base the server had already compacted away. */
export async function hasSyncSnapshot(db: DB, cell: string): Promise<boolean> {
  try {
    const { rows } = await db.query<{ n: number }>(
      "SELECT COUNT(*) AS n FROM sync_snapshots WHERE cell = ?",
      [cell],
    );
    return (rows[0]?.n ?? 0) > 0;
  } catch (e) {
    if (!isMissingSchema(e)) throw e;
    return false; // no table yet — nothing to be missing
  }
}

/** Write a boot-time BASE snapshot for a cell the sync store has never seen.
 *
 *  The moment `localFirst` / `sync: true` adopts a cell that already has
 *  KV-persisted data, that data's only durable home stops being written (sync
 *  cells are excluded from KV on the next persist) — without this seed, the
 *  first restart after the flip restores the cell from initialState + an empty
 *  op-log and the pre-flip data exists NOWHERE. Zero HLC so every real op
 *  sorts after it; sync_meta low-water is untouched, so no client is forced
 *  into a resync. `DO NOTHING` keeps any real compaction snapshot authoritative. */
export async function seedSyncSnapshot(
  db: DB,
  cell: string,
  state: unknown,
  /** The cell's declared shape `version` — see `CompactDeps.cellVersion`. */
  cellVersion = 0,
): Promise<void> {
  await db.execute(
    `INSERT INTO sync_snapshots (cell, version, state, hlc_phys, hlc_cnt, hlc_node, cell_version)
       VALUES (?, 1, ?, 0, 0, 'seed', ?)
       ON CONFLICT(cell) DO NOTHING`,
    [cell, JSON.stringify(state), cellVersion],
  );
}

/**
 * Read the compaction low_water mark for a cell, or null if none.

 *  @internal Engine/framework wiring (alpha52 sweep) — not public API.
 */
export async function getLowWater(
  db: DB,
  cell: string,
): Promise<HLC | null> {
  const { rows } = await db.query<{ low_water: string }>(
    "SELECT low_water FROM sync_meta WHERE cell = ?",
    [cell],
  );
  if (!rows[0]) return null;
  try {
    return JSON.parse(rows[0].low_water) as HLC;
  } catch (e) {
    log.warn(
      "sync",
      `low_water corrupted for ${cell}: ${e} — triggering full snapshot`,
    );
    return null;
  }
}

/** The cursor position the cell's SNAPSHOT reflects (0 = never compacted).
 *
 *  A client whose server_ts cursor sits below this cannot be served
 *  incrementally: the ops it would need may have been deleted, and the
 *  snapshot may also hold server-origin state that never was an op (see
 *  {@linkcode issueSnapshotTs}). Below the mark ⇒ send the snapshot. */
export async function getCompactedTs(db: DB, cell: string): Promise<number> {
  try {
    const { rows } = await db.query<{ compacted_ts: number | null }>(
      "SELECT compacted_ts FROM sync_meta WHERE cell = ?",
      [cell],
    );
    return rows[0]?.compacted_ts ?? 0;
  } catch (e) {
    if (!isMissingSchema(e)) throw e;
    // Pre-migration database (column absent): treat as "unknown", which the
    // caller handles conservatively.
    return 0;
  }
}
