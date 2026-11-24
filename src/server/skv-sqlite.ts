// skv-sqlite.ts — the SkvInstance interface on SQLite (perfect-aio D4:
// SQLite-only persistence). Same surface Deno.Kv's wrapper had — callers
// unchanged — backed by one table (`aio_kv`) in the app's single state.db
// (`<data>/state.db`; `dbPath` relocates it). Kills the
// unstable-KV flag and KV's 64KiB value limit (already hit in the field),
// and gives `am sql` visibility into persisted state.
//
// Legacy Deno.Kv data auto-migrates on first boot (see migrateLegacyKv).

import type { DB } from "../db/types.ts";
import type { SkvInstance, SkvStmt } from "./skv.ts";

/** Key separator for multi-key rows. Unit Separator (U+001F) — cell names
 *  are identifier-safe by validation, so it can never collide. */
const SEP = "\x1f";
/** Upper bound for a prefix range scan: the character AFTER the separator.
 *
 *  It used to be `\uFFFF`, the highest BMP character, which looks like it
 *  bounds everything and does not — a key whose first character IS `\uFFFF`
 *  sorts at or past `prefix + SEP + "\uFFFF"` and was silently dropped from
 *  `getMulti`, having been written without complaint. Half-open on the next
 *  separator byte has no such edge: every key that starts with `prefix + SEP`
 *  is below it, whatever follows. */
const AFTER_SEP = String.fromCharCode(SEP.charCodeAt(0) + 1);

export const SKV_SCHEMA =
  `CREATE TABLE IF NOT EXISTS aio_kv (k TEXT PRIMARY KEY, v TEXT NOT NULL)`;

/** Upsert one key — THE one statement both `set` and `planSet` use, so a
 *  planned write and a direct write can never drift apart. */
const upsert = (key: string, val: unknown): SkvStmt => ({
  sql: `INSERT INTO aio_kv (k, v) VALUES (?, ?)
         ON CONFLICT(k) DO UPDATE SET v = excluded.v`,
  params: [key, JSON.stringify(val) ?? "null"],
});

/** The statements a `setMulti` runs — see `SkvInstance.planSetMulti`.
 *  @internal exported for tests. */
export function planMulti(
  prefix: string,
  obj: Record<string, unknown>,
  prevKeys: string[] = [],
): SkvStmt[] {
  const stmts: SkvStmt[] = [];
  for (const [k, v] of Object.entries(obj)) {
    stmts.push(upsert(`${prefix}${SEP}${k}`, v));
  }
  for (const k of prevKeys) {
    // OWN keys: `in` sees Object.prototype, so a removed key named like a
    // builtin (`toString`, `constructor`) never got its DELETE and its stale
    // row came back on the next restore.
    if (!Object.hasOwn(obj, k)) {
      stmts.push({
        sql: `DELETE FROM aio_kv WHERE k = ?`,
        params: [`${prefix}${SEP}${k}`],
      });
    }
  }
  return stmts;
}

/** SkvInstance backed by SQLite. JSON values; multi-key writes atomic. */
export function sqliteKv(db: DB): SkvInstance {
  return {
    set: async (key, val) => {
      const s = upsert(key, val);
      await db.execute(s.sql, s.params);
      return { ok: true as const, versionstamp: "" };
    },
    planSet: (key, val) => [upsert(key, val)],
    planSetMulti: planMulti,
    get: async <T>(key: string) => {
      const { rows } = await db.query<{ v: string }>(
        `SELECT v FROM aio_kv WHERE k = ?`,
        [key],
      );
      return rows[0] ? JSON.parse(rows[0].v) as T : null;
    },
    del: async (key) => {
      await db.execute(`DELETE FROM aio_kv WHERE k = ?`, [key]);
    },
    close: () => Promise.resolve(), // db lifecycle owned by the app
    setMulti: async (prefix, obj, prevKeys = []) => {
      await db.transaction(planMulti(prefix, obj, prevKeys));
      return { ok: true as const, versionstamp: "" };
    },
    getMulti: async <T>(prefix: string) => {
      const { rows } = await db.query<{ k: string; v: string }>(
        `SELECT k, v FROM aio_kv WHERE k >= ? AND k < ?`,
        [`${prefix}${SEP}`, `${prefix}${AFTER_SEP}`],
      );
      if (rows.length === 0) return null;
      const result: Record<string, unknown> = {};
      for (const r of rows) {
        result[r.k.slice(prefix.length + 1)] = JSON.parse(r.v);
      }
      return result as T;
    },
  };
}

/** The aio_kv row a FAILED legacy migration leaves: "restart to retry" has
 *  to mean it — the same boot then writes aio_kv rows of its own (the
 *  store-generation record, the first snapshot), and "any row means
 *  migrated" skipped every retry in silence. Removed by the migration that
 *  succeeds. @internal */
export const LEGACY_KV_OWED = "aio:__legacy-kv-migration-owed"; // ":__": framework-parked, never read as a state document (stored-state.ts)
/** While a migration is owed: the aio_kv keys the app changed or deleted
 *  since (triggers fill it) — rows a retry must not overwrite. A row only
 *  ever inserted is the failed boot's default, which the legacy row
 *  replaces. Dropped with LEGACY_KV_OWED. @internal */
const LEGACY_KV_TOUCHED = "aio_kv_legacy_touched";

/** One-time migration: copy a legacy Deno.Kv store into aio_kv. Best-effort,
 *  loud on success; the old file is left in place (never delete user data). */
export async function migrateLegacyKv(
  db: DB,
  kvPath: string | undefined,
  log: { info: (m: string) => void; warn: (m: string) => void },
): Promise<void> {
  // Only migrate once — if aio_kv has rows, migration already happened…
  // unless a failed one is still owed (LEGACY_KV_OWED).
  const { rows } = await db.query<{ n: number }>(
    `SELECT COUNT(*) AS n FROM aio_kv`,
  );
  const { rows: owed } = await db.query<{ n: number }>(
    `SELECT COUNT(*) AS n FROM aio_kv WHERE k = ?`,
    [LEGACY_KV_OWED],
  );
  const retry = (owed[0]?.n ?? 0) > 0;
  if ((rows[0]?.n ?? 0) > 0 && !retry) return;
  // Feature-detect: new apps don't carry the unstable-kv flag, so openKv may
  // not exist — then there's nothing legacy to migrate.
  // deno-lint-ignore no-explicit-any
  const openKv = (Deno as any).openKv as
    | ((path?: string) => Promise<Deno.Kv>)
    | undefined;
  if (typeof openKv !== "function") return;
  // openKv CREATES a store at a missing path: a compiled app with no legacy
  // store would get an empty data.kv on every boot. Nothing there, nothing
  // to migrate. Only NotFound means that — a path that cannot be looked at
  // (permission, I/O) may hold the store, and reaches the warning below.
  let kv: Deno.Kv | null = null;
  try {
    if (kvPath) {
      const missing = await Deno.stat(kvPath).then(
        () => false,
        (e) => {
          if (e instanceof Deno.errors.NotFound) return true;
          throw e;
        },
      );
      if (missing) return;
    }
    kv = await openKv(kvPath);
    // A retry: rows written since the failed attempt sit beside the legacy
    // ones. One the app only ever WROTE (its default snapshot, re-written
    // unchanged by later boots) yields to the legacy row — that default is
    // what the failed boot started from for want of it. One the app CHANGED
    // or deleted since (`LEGACY_KV_TOUCHED`: user activity on the empty
    // start) is kept, and the conflict is said, the record still owed.
    const have = new Map<string, string>();
    let touched: Set<string> | null = null; // null: every change unknown
    if (retry) {
      const { rows } = await db.query<{ k: string; v: string }>(
        `SELECT k, v FROM aio_kv`,
      );
      for (const r of rows) have.set(r.k, r.v);
      const { rows: t } = await db.query<{ n: number }>(
        `SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' ` +
          `AND name = '${LEGACY_KV_TOUCHED}'`,
      );
      if ((t[0]?.n ?? 0) > 0) {
        const { rows: ks } = await db.query<{ k: string }>(
          `SELECT k FROM ${LEGACY_KV_TOUCHED}`,
        );
        touched = new Set(ks.map((r) => r.k));
      }
    }
    let copied = 0;
    const conflicts: string[] = [];
    const stmts: { sql: string; params?: unknown[] }[] = [];
    for await (const entry of kv.list({ prefix: [] })) {
      const key = entry.key.length === 1
        ? String(entry.key[0])
        : entry.key.map(String).join(SEP);
      const v = JSON.stringify(entry.value) ?? "null";
      if (have.get(key) === v) continue;
      if (retry && (touched ? touched.has(key) : have.has(key))) {
        conflicts.push(key);
        continue;
      }
      stmts.push(upsert(key, entry.value));
      copied++;
    }
    // All or nothing: a conflict copies no row at all. The rows belong
    // together — copying the untouched ones beside a kept one mixed a kept v2
    // doc with the legacy v1 `__versions` stamp, and the next boot ran
    // `onMigrate` 1→2 over v2 data.
    if (conflicts.length > 0) {
      stmts.length = 0;
      copied = 0;
    } else if (retry) {
      stmts.push(
        { sql: `DROP TRIGGER IF EXISTS ${LEGACY_KV_TOUCHED}_u` },
        { sql: `DROP TRIGGER IF EXISTS ${LEGACY_KV_TOUCHED}_d` },
        { sql: `DROP TABLE IF EXISTS ${LEGACY_KV_TOUCHED}` },
        { sql: `DELETE FROM aio_kv WHERE k = ?`, params: [LEGACY_KV_OWED] },
      );
    }
    if (stmts.length > 0) await db.transaction(stmts);
    if (copied > 0) {
      log.info(
        `persist: migrated ${copied} entr${
          copied === 1 ? "y" : "ies"
        } from legacy Deno.Kv → SQLite (old store left untouched)`,
      );
    }
    if (conflicts.length > 0) {
      log.warn(
        `persist: the legacy Deno.Kv store at ${kvPath} holds ${conflicts.length} ` +
          `entr${conflicts.length === 1 ? "y" : "ies"} (${
            conflicts.join(", ")
          }) that the app CHANGED in SQLite since the migration first ` +
          `failed — so NOTHING was migrated (not even the other entries: ` +
          `they belong with the ones kept), the SQLite values kept; the old ` +
          `store is untouched. Copy what you need from it, then delete the ` +
          `aio_kv row "${LEGACY_KV_OWED}" to stop this retry.`,
      );
    }
  } catch (e) {
    // No legacy store is the honest "nothing to migrate". A legacy store
    // that EXISTS but could not be opened or read is data the user expects
    // to see after the upgrade — say so, by name, instead of booting empty
    // in silence.
    if (!(e instanceof Deno.errors.NotFound)) {
      log.warn(
        `persist: a legacy Deno.Kv store at ${kvPath} could not be ` +
          `migrated — ${
            e instanceof Error ? e.message : String(e)
          }. The old store was left untouched; the app starts from the ` +
          `SQLite snapshot only. Fix the file's permissions and restart to ` +
          `retry the migration.`,
      );
      // …and make that restart retry it (see LEGACY_KV_OWED), noting from
      // here on which rows the app changes (see LEGACY_KV_TOUCHED). Only
      // when first owed: an older build's record has no such notes, and
      // notes begun later would pass earlier changes off as defaults.
      if (retry) return;
      const into = `INSERT OR IGNORE INTO ${LEGACY_KV_TOUCHED} (k) VALUES`;
      await db.transaction([
        {
          sql: `INSERT OR IGNORE INTO aio_kv (k, v) VALUES (?, ?)`,
          params: [LEGACY_KV_OWED, "true"],
        },
        {
          sql: `CREATE TABLE IF NOT EXISTS ${LEGACY_KV_TOUCHED} ` +
            `(k TEXT PRIMARY KEY)`,
        },
        {
          sql: `CREATE TRIGGER IF NOT EXISTS ${LEGACY_KV_TOUCHED}_u AFTER ` +
            `UPDATE ON aio_kv WHEN NEW.v IS NOT OLD.v ` +
            `BEGIN ${into} (NEW.k); END`,
        },
        {
          sql: `CREATE TRIGGER IF NOT EXISTS ${LEGACY_KV_TOUCHED}_d AFTER ` +
            `DELETE ON aio_kv BEGIN ${into} (OLD.k); END`,
        },
      ]).catch((w) =>
        log.warn(
          `persist: could not record that the legacy migration is owed — ` +
            `a restart will not retry it (${w})`,
        )
      );
    }
  } finally {
    try {
      kv?.close();
    } catch { /* already closed */ }
  }
}
