// Main thread — promise bridge, lazy init, ready gate, optional read replicas

import type {
  DB,
  QueryResult,
  Tx,
  WorkerMsg,
  WorkerResponse,
} from "./types.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import { isCompiled } from "../server/paths.ts";
import { log } from "../diagnostics/logger-api.ts";
import { renameOver } from "../diagnostics/rename-over.ts";
import { capDelay } from "../state/timer-ceiling.ts";
import {
  controlsTransaction,
  looksLikeWrite,
  mask,
  statementVerb,
} from "./sql-shape.ts";
import { syncDir, syncFile } from "./durable.ts";
import { basename, dirname, join, resolve } from "@std/path";

/** Marker phrase every "the db worker isn't in this binary" error carries, so
 *  the condition is recognised by ONE predicate wherever it surfaces. */
const DB_WORKER_MISSING = "db worker module is not embedded";

/** THE message for a compiled binary whose SQLite worker was never embedded.
 *
 *  `new Worker(new URL("./db-worker.ts", import.meta.url))` is invisible to
 *  `deno compile`'s module graph, so the worker is in the binary ONLY if it was
 *  passed with `--include`. The framework's own builder always passes it
 *  (`dbWorkerInclude()` in src/build/build-includes.ts, re-exported from
 *  `aio/build`); a hand-rolled `deno compile` of the app's entry does not — and
 *  the resulting binary boots, then dies on the first DB call. The message that
 *  used to reach the user ("Fix permissions or set persist: false") named a
 *  cause that is not this one, which is worse than no message. */
export function dbWorkerMissingMessage(workerUrl: string): string {
  return `${DB_WORKER_MISSING} — SQLite cannot start (looked for ${workerUrl}).

\`new Worker(new URL("./db-worker.ts", import.meta.url))\` is invisible to \`deno compile\`'s
module graph: the worker is only inside the binary if the build embedded it explicitly.

  deno compile -A --include <aio-src>/src/db/db-worker.ts  <your-entry.ts>

<aio-src> is wherever aio resolved for this build (dep/aio, node_modules/.deno/@riagentic+aio@…, …).
Don't hand-write that path — \`aio build\` / \`deno task build\` already pass it, and a custom
compile script can get the exact flags from \`import { dbWorkerInclude } from "aio/build"\`.

This is NOT a permissions problem, and \`persist: false\` is not the fix.`;
}

/** The corrected message for `e`, or null when `e` is some other db failure.
 *
 *  THE classifier: a missing worker surfaces as a `Module not found` worker
 *  error naming db-worker.ts (or, when the pre-flight below caught it first,
 *  already as the precise message). Every call site that would otherwise
 *  attribute a db failure to permissions asks here first. */
export function dbWorkerMissingHint(e: unknown): string | null {
  const msg = e instanceof Error ? e.message : String(e);
  if (msg.includes(DB_WORKER_MISSING)) return msg;
  return /module not found/i.test(msg) && msg.includes("db-worker.ts")
    ? `${msg}\n\n${dbWorkerMissingMessage("db-worker.ts")}`
    : null;
}

/** The pre-flight: the missing-worker message when `workerUrl` is NOT in this
 *  binary, else null. `compiled` is injected so the decision is testable.
 *
 *  `deno compile` materialises every embedded file in the binary's virtual FS
 *  next to the module, so a plain `stat` of the worker URL separates "embedded"
 *  from "not embedded" exactly (verified both ways: without `--include` the
 *  stat is NotFound and the Worker dies with `Module not found`; with it, both
 *  succeed). Uncompiled, the module graph IS the filesystem and there is
 *  nothing to check. Only NotFound blocks — any other stat failure (no read
 *  permission, an exotic FS) must never take down a binary that would work. */
export function dbWorkerMissingIn(
  workerUrl: URL,
  compiled: boolean,
): string | null {
  if (!compiled || workerUrl.protocol !== "file:") return null;
  try {
    Deno.statSync(workerUrl);
  } catch (e) {
    if (e instanceof Deno.errors.NotFound) {
      return dbWorkerMissingMessage(workerUrl.href);
    }
  }
  return null;
}

/** How many SQL statements `sql` contains — string literals, quoted
 *  identifiers and comments do not count. A `CREATE TRIGGER` body is one
 *  statement however many semicolons its `BEGIN … END` block holds. */
export function countSqlStatements(sql: string): number {
  if (
    /^\s*CREATE\s+(OR\s+REPLACE\s+)?(TEMP\s+|TEMPORARY\s+)?TRIGGER\b/i.test(sql)
  ) {
    // A trigger's BEGIN … END body holds semicolons that are not statement
    // separators — but everything AFTER its `END` is, and this returned a
    // flat 1 without looking. So `CREATE TRIGGER t … BEGIN … END; DROP TABLE
    // x;` counted as one statement, `multiStatementRejection` returned null,
    // SQLite prepared only the trigger, and the DROP was discarded with
    // `changes` reported for the trigger alone and no error raised. That is
    // both the partial-migration failure the rejection message describes and
    // the property that "keeps the `am sql` route from being a
    // multi-statement injection surface".
    const after = _afterTriggerBody(sql);
    // A body that never closes is malformed. Fall through to the ordinary
    // count, which will be ≥2 and therefore REFUSED — the safe direction for
    // a guard whose whole job is refusing a second statement.
    if (after >= 0) return 1 + _countStatements(sql.slice(after));
  }
  return _countStatements(sql);
}

/** The index just past a `CREATE TRIGGER`'s closing `END`, or -1.
 *
 *  `BEGIN` and `CASE` open a block, `END` closes one; the trigger body is done
 *  when the depth returns to zero. Strings, quoted identifiers and comments
 *  are skipped exactly as {@linkcode countSqlStatements} skips them, so an
 *  `END` inside one is text. */
function _afterTriggerBody(sql: string): number {
  let depth = 0;
  let opened = false;
  for (let i = 0; i < sql.length; i++) {
    const c = sql[i]!;
    if (c === "'" || c === '"' || c === "`") {
      i++;
      while (i < sql.length) {
        if (sql[i] === c) {
          if (sql[i + 1] === c) {
            i += 2;
            continue;
          }
          break;
        }
        i++;
      }
      continue;
    }
    if (c === "[") {
      while (i < sql.length && sql[i] !== "]") i++;
      continue;
    }
    if (c === "-" && sql[i + 1] === "-") {
      while (i < sql.length && sql[i] !== "\n") i++;
      continue;
    }
    if (c === "/" && sql[i + 1] === "*") {
      i += 2;
      while (i < sql.length && !(sql[i] === "*" && sql[i + 1] === "/")) i++;
      i++;
      continue;
    }
    // A WHOLE identifier, underscores and digits included: reading letters
    // only split `end_at` into the keyword END (and `case_no` into CASE), so
    // a valid trigger touching such a column closed early or never, and was
    // refused as several statements.
    if (!/[A-Za-z_]/.test(c)) continue;
    let j = i;
    while (j < sql.length && /[\w$]/.test(sql[j]!)) j++;
    // A QUALIFIED name (`new.begin`, `old . end`) is a column, never the
    // keyword: `WHEN new.begin > 0 BEGIN … END; DROP TABLE x` read the column
    // as the body's BEGIN, so the real END never closed it and the DROP after
    // it was swallowed into "one statement".
    // `1. END` is a number with a trailing dot, not a qualifier.
    let b = i - 1;
    while (b >= 0 && /\s/.test(sql[b]!)) b--;
    let q = b - 1;
    while (q >= 0 && /\s/.test(sql[q]!)) q--;
    let t = q;
    while (t >= 0 && /[\w$]/.test(sql[t]!)) t--;
    const qualified = sql[b] === "." &&
      (/[\x22\x60\]]/.test(sql[q] ?? "") ||
        (q > t && !/^\d/.test(sql.slice(t + 1, q + 1))));
    const word = qualified ? "" : sql.slice(i, j).toUpperCase();
    i = j - 1;
    // Only BEGIN opens the body: a `CASE … END` in the WHEN clause (before
    // BEGIN) nests but must not count as the body closing.
    if (word === "BEGIN" || word === "CASE") {
      depth++;
      if (word === "BEGIN") opened = true;
    } else if (word === "END" && depth > 0) {
      depth--;
      if (depth === 0 && opened) {
        // Swallow the statement terminator that closes the CREATE TRIGGER.
        let k = j;
        while (k < sql.length && /\s/.test(sql[k]!)) k++;
        return sql[k] === ";" ? k + 1 : j;
      }
    }
  }
  return -1;
}

/** Statements in `sql`, with no trigger special case. */
function _countStatements(sql: string): number {
  let count = 0;
  let hasContent = false; // anything meaningful since the last ';'
  for (let i = 0; i < sql.length; i++) {
    const c = sql[i]!;
    if (c === "'" || c === '"' || c === "`") {
      hasContent = true;
      i++;
      while (i < sql.length) {
        if (sql[i] === c) {
          if (sql[i + 1] === c) { // doubled → escaped, stay inside
            i += 2;
            continue;
          }
          break;
        }
        i++;
      }
      continue;
    }
    if (c === "[") {
      hasContent = true;
      while (i < sql.length && sql[i] !== "]") i++;
      continue;
    }
    if (c === "-" && sql[i + 1] === "-") {
      while (i < sql.length && sql[i] !== "\n") i++;
      continue;
    }
    if (c === "/" && sql[i + 1] === "*") {
      i += 2;
      while (i < sql.length && !(sql[i] === "*" && sql[i + 1] === "/")) i++;
      i++;
      continue;
    }
    if (c === ";") {
      if (hasContent) count++;
      hasContent = false;
      continue;
    }
    if (!/\s/.test(c)) hasContent = true;
  }
  if (hasContent) count++;
  return count;
}

/** The message for a multi-statement `execute()`, or null when `sql` is one
 *  statement. Rejecting is the fix, not multi-exec: single-statement execution
 *  is a security property the `am sql` route depends on. */
export function multiStatementRejection(
  sql: string,
  method = "db.execute()",
): string | null {
  const n = countSqlStatements(sql);
  // SQLite answers an empty prepare with the words "not an error" — as the
  // ERROR message. Say what happened instead.
  if (n === 0) {
    return `${method} was given no statement — the SQL is empty, or only ` +
      `comments/semicolons. Nothing was run.`;
  }
  if (n === 1) return null;
  return `${method} runs exactly ONE statement — this SQL has ${n}. ` +
    `SQLite prepares the FIRST and discards the rest, so a pasted ` +
    `multi-statement migration applied partially, returned changes: 0, and ` +
    `raised no error. Run them atomically instead:\n` +
    `  db.transaction([{ sql: "…" }, { sql: "…" }])\n` +
    `or call execute() once per statement. (One statement per call is also ` +
    `what keeps the \`am sql\` route from being a multi-statement injection ` +
    `surface, so it is enforced, not relaxed.)`;
}

/** Why `params` cannot be bound as the caller meant it, or null.
 *
 *  `node:sqlite` reads an OBJECT in the first position as a bag of NAMED
 *  parameters (`[{ v: 1 }]` for `:v`) — and one with no own keys binds
 *  nothing, so every `?` in the statement became NULL without an error:
 *  `execute("INSERT INTO ev (at) VALUES (?)", [new Date()])` stored NULL and
 *  reported `changes: 1`. A Map, Set, ArrayBuffer or nested array lands in the
 *  same branch. Only a plain object can be a named-parameter bag. And a
 *  non-array `params` (`query(sql, 5)`, `query(sql, "abc")`) was spread by
 *  the worker — a string into its characters. */
export function paramsRefusal(params: unknown, sql: string): string | null {
  if (params === undefined || params === null) return null;
  const at = ` (sql: ${sql.trim().slice(0, 80)})`;
  if (!Array.isArray(params)) {
    return `db: params must be an ARRAY of values — got ${typeof params}` +
      `${at}. Wrap a single value: [value].`;
  }
  const first = params[0];
  if (
    typeof first === "object" && first !== null && !ArrayBuffer.isView(first) &&
    Object.prototype.toString.call(first) !== "[object Object]"
  ) {
    const kind = Object.prototype.toString.call(first).slice(8, -1);
    return `db: parameter 1 is a ${kind} — SQLite cannot store it, and in ` +
      `the first position it is read as a bag of NAMED parameters, so every ` +
      `\`?\` would silently bind NULL${at}. Convert it first ` +
      `(${
        kind === "Date"
          ? "date.toISOString() or date.getTime()"
          : kind === "ArrayBuffer"
          ? "new Uint8Array(buffer)"
          : "JSON.stringify(value)"
      }).`;
  }
  // A PLAIN object is the named-parameter bag — but node:sqlite then binds
  // the REST of the array positionally after it, so `[{}, 5]` for `(?, ?)`
  // stored 5 in the first column and NULL in the second, `changes: 1`, no
  // word. A real bag has keys, and stands alone unless the statement names
  // a parameter (`:x`/`@x`/`$x`) — node:sqlite's mixed form, a bag for the
  // names and the `?` values after it, worked in 1.0.27. Anything else is a
  // value that was meant for a `?`. (An empty bag on a statement with no
  // parameter at all binds nothing and loses nothing — still allowed.)
  const masked = mask(sql, true);
  if (
    typeof first === "object" && first !== null && !ArrayBuffer.isView(first) &&
    ((params.length > 1 && !/[:@$][A-Za-z0-9_]/.test(masked)) ||
      (Object.keys(first).length === 0 && /[?:@$]/.test(masked)))
  ) {
    return `db: parameter 1 is a plain object — in the first position it is ` +
      `read as a bag of NAMED parameters (${
        params.length > 1
          ? `and the ${params.length - 1} value(s) after it shift into the ` +
            `wrong \`?\``
          : `with no keys, so every \`?\` would silently bind NULL`
      })${at}. Store it as JSON.stringify(value), or pass named parameters ` +
      `as the ONLY element: [{ name: value }].`;
  }
  return null;
}

/** Multi-statement `db.transaction()` entries already warned about — once per
 *  text, and at most 100 (a hot path must not grow it or the log). */
const _multiEntrySaid = new Set<string>();

/** Default SQLite PRAGMA statements for WAL mode, cache, and foreign keys */
export const DEFAULT_PRAGMAS = [
  "PRAGMA journal_mode = WAL",
  "PRAGMA synchronous = NORMAL",
  "PRAGMA cache_size = -64000", // 64MB
  "PRAGMA busy_timeout = 5000",
  "PRAGMA foreign_keys = ON",
];

/** The pragma a statement sets, lowercased (`PRAGMA synchronous = FULL` →
 *  `synchronous`), so two spellings of the same setting are one key. */
export function pragmaName(stmt: string): string {
  const m = /^\s*PRAGMA\s+([A-Za-z0-9_.]+)/i.exec(stmt);
  return (m ? m[1]! : stmt.trim()).toLowerCase();
}

/** Custom pragmas OVER the defaults, matched by pragma name.
 *
 *  `dbPragmas` used to REPLACE the list wholesale, so an app that asked for one
 *  setting — the documented `PRAGMA synchronous = FULL` for durable data —
 *  silently lost every other default with it. Measured on this driver: the file
 *  then opens in rollback-journal mode instead of WAL (readers block writers,
 *  and the crash-recovery story changes), with no `busy_timeout` (a concurrent
 *  write fails immediately with `database is locked` instead of waiting 5s) and
 *  the default 2MB page cache. Nothing said any of it had happened.
 *  (`foreign_keys = ON` survives by luck — node:sqlite enforces foreign keys by
 *  default — which is exactly why this must not be left to luck: the table
 *  planner emits `PRAGMA defer_foreign_keys = ON` for a schema with references
 *  and that is a no-op when they are off.)
 *
 *  Overriding one pragma now overrides exactly that pragma; turning a default
 *  OFF is still possible, by saying so (`PRAGMA foreign_keys = OFF`). */
/** Pragmas that WRITE to the file, so a readonly connection cannot run them.
 *
 *  `journal_mode = WAL` rewrites the database header, and SQLite answers
 *  `attempt to write a readonly database` on any file that is not already in
 *  WAL — a `VACUUM INTO` snapshot, for one, which is exactly the file the
 *  integrity check has to open readonly before restoring it. Dropping it for
 *  readonly connections changes nothing for a file that IS in WAL (the pragma
 *  is a no-op there) and makes the readonly open work everywhere else. */
const READONLY_UNSAFE_PRAGMAS = new Set(["journal_mode"]);

/** The pragmas to send on open, for this connection's mode. */
export function pragmasFor(
  readonly: boolean,
  overrides?: readonly string[],
): string[] {
  const merged = mergePragmas(DEFAULT_PRAGMAS, overrides);
  return readonly
    ? merged.filter((p) => !READONLY_UNSAFE_PRAGMAS.has(pragmaName(p)))
    : merged;
}

export function mergePragmas(
  defaults: readonly string[],
  overrides?: readonly string[],
): string[] {
  if (!overrides?.length) return [...defaults];
  const byName = new Map(overrides.map((p) => [pragmaName(p), p]));
  const defaultNames = new Set(defaults.map(pragmaName));
  return [
    ...defaults.map((d) => byName.get(pragmaName(d)) ?? d),
    ...overrides.filter((p) => !defaultNames.has(pragmaName(p))),
  ];
}

/** How the read-back of a pragma spells each value a setter may name. */
const PRAGMA_VALUES: Record<string, Record<string, string>> = {
  synchronous: { off: "0", normal: "1", full: "2", extra: "3" },
  foreign_keys: { off: "0", false: "0", no: "0", on: "1", true: "1", yes: "1" },
  temp_store: { default: "0", file: "1", memory: "2" },
  journal_mode: {},
};

/** Each of `pragmas` that did not take on `db`, as a sentence — or `[]`.
 *
 *  SQLite answers a pragma it does not know with SILENCE, and a value it does
 *  not know with its default: measured on this driver, `PRAGMA synchronus =
 *  FULL` (typo) and `PRAGMA synchronous = FUL` both left `synchronous` at
 *  NORMAL — the power-cut durability the app asked for, not there — and
 *  `PRAGMA journal_mode = WALL` replaced the default WAL and opened the file
 *  in rollback-journal mode. A name is checked against `pragma_pragma_list`;
 *  a value is read back for the settings above, whose spellings are known. */
export async function pragmaRefusals(
  db: Pick<DB, "query">,
  pragmas: readonly string[],
): Promise<string[]> {
  const known = new Set(
    (await db.query<{ name: string }>("SELECT name FROM pragma_pragma_list"))
      .rows.map((r) => r.name),
  );
  const out: string[] = [];
  for (const stmt of pragmas) {
    const m = /^\s*PRAGMA\s+(?:\w+\s*\.\s*)?(\w+)\s*(?:=\s*([^;]*?))?\s*;?\s*$/i
      .exec(stmt);
    if (!m) continue;
    const name = m[1]!.toLowerCase();
    if (known.size > 0 && !known.has(name)) {
      out.push(
        `"${stmt}": SQLite has no pragma "${name}" — it ignores the statement ` +
          `without an error, so this setting is NOT in effect`,
      );
      continue;
    }
    const spell = PRAGMA_VALUES[name];
    if (m[2] === undefined || !spell) continue;
    const asked = m[2].replace(/^['"]|['"]$/g, "").toLowerCase();
    const row = (await db.query(`PRAGMA ${name}`)).rows[0];
    const got = String(row ? Object.values(row)[0] : "").toLowerCase();
    // An in-memory database has no journal file to put in another mode.
    if (name === "journal_mode" && got === "memory") continue;
    if ((spell[asked] ?? asked) !== got) {
      out.push(
        `"${stmt}": SQLite reads back ${name} = ${got} — the value was not ` +
          `taken (a value SQLite does not know falls back without an error)`,
      );
    }
  }
  return out;
}

/** @internal The write feed a `createDB` handle exposes under this symbol:
 *  `db[WRITE_FEED](fn)` calls `fn(sqls)` after every write through THAT
 *  handle commits — `execute`, a writing `query`, both `transaction` forms —
 *  awaited before the write's own promise resolves, and returns an
 *  unsubscribe. `reactiveDB` listens here, so a live query also sees writes
 *  it did not issue itself: the framework's bound-table persistence, or the
 *  app's own `app.db.execute()` beside the wrapper. Not on the `DB` type: a
 *  custom `DB` without it keeps the wrapper-only change feed. */
export const WRITE_FEED: unique symbol = Symbol.for("aio.db.writeFeed");
/** @internal What a {@linkcode WRITE_FEED} listener receives: the committed
 *  write statements, in order. */
export type WriteListener = (sqls: readonly string[]) => Promise<void>;

/** Options for createDB — readonly mode, custom pragmas, read replicas */
export type DBOpts = {
  readonly?: boolean;
  /** PRAGMAs to apply on open. Merged OVER {@linkcode DEFAULT_PRAGMAS} by
   *  pragma name (see {@linkcode mergePragmas}) — naming one does not drop the
   *  rest. */
  pragmas?: string[];
  /** How long one worker request may take before it is rejected, in ms.
   *  `0` disables the ceiling.
   *
   *  There was no ceiling at all: a worker that dies WITHOUT firing `onerror`
   *  (an OOM-killed isolate, a host that terminated it) left every in-flight
   *  `db.query()` pending forever — and a `db.query()` on the dispatch path
   *  that never settles is a method call that never returns, which looks
   *  exactly like a slow app. A request that cannot finish now fails, loudly
   *  and by name, instead of hanging. Raise it for an app whose legitimate
   *  statements (a VACUUM over many GB) run longer. It bounds statements
   *  only: the worker's boot (`open`) keeps at least the 120s default. */
  requestTimeoutMs?: number;
  /** Spawn N additional readonly Workers on the same WAL-mode file.
   *  query() round-robins across readers; execute()/transaction() always go to the writer.
   *  Enables parallel reads without write contention. Default: 0 (writer-only). */
  readers?: number;
};

type Pending = { resolve: (v: unknown) => void; reject: (e: Error) => void };

/** Default ceiling on one worker request (see {@linkcode DBOpts.requestTimeoutMs}).
 *  Generous on purpose — it exists to convert a HANG into an error, not to
 *  police slow queries. */
export const DB_REQUEST_TIMEOUT_MS = 120_000;

/** `tx.execute("COMMIT")` (or ROLLBACK/END/BEGIN) inside the callback ended
 *  the transaction `db.transaction()` owns: every later `tx` statement then
 *  ran in autocommit, and a throw after it was NOT rolled back — the
 *  documented "rolled back on throw" was false. The callback's outcome is
 *  the only commit/rollback. */
function _txControlRejection(sql: string, method: string): string | null {
  if (!controlsTransaction(sql)) return null;
  return `${method}: "${statementVerb(sql)}" is refused inside a ` +
    `db.transaction() callback — the callback owns the transaction: return ` +
    `to COMMIT, throw to ROLLBACK. (SAVEPOINT / RELEASE / ROLLBACK TO nest ` +
    `inside it and are allowed.) Nothing was run.`;
}

/** A `tx` used after its `db.transaction()` callback settled would run in
 *  autocommit — or inside ANOTHER callback's open transaction, and be rolled
 *  back with it after reporting success. */
const _staleTx =
  "tx used after its db.transaction() callback settled — it would run " +
  "outside any transaction, or inside another one; use db.execute()/query(), " +
  "or keep the work inside the callback";

/** A callback transaction whose writer connection was torn down (a worker in
 *  the pool died): SQLite already rolled it back, and a statement sent on
 *  would run on a NEW connection in autocommit — outside the transaction. */
const _txLostWriter =
  "db.transaction(): the writer connection this transaction began on was " +
  "torn down (a worker in the pool died), so SQLite rolled the transaction " +
  "back — this statement was NOT run, since on the new connection it would " +
  "commit on its own, outside the transaction. Retry the whole transaction.";

/** Dev-only: how long an in-memory read may wait for an open callback
 *  transaction before dev says it may be a deadlock (observe-only). */
const MEMORY_READ_WAIT_WARN_MS = 2_000;

/** Await `work`, but give up after `ms` — and CLEAR THE TIMER either way.
 *
 *  `Promise.race([work, new Promise(r => setTimeout(r, 5000))])` reads as "wait
 *  at most 5s", and when `work` wins the timer is still armed: a pending timer
 *  keeps the event loop alive, so the process hangs around for the full
 *  ceiling. Measured on a clean embedded boot — `app.close()` returned in 53 ms
 *  and the process did not unload until 5,054 ms, every time, on the shutdown
 *  path of every `libraryMode` app. Two of these were in `close()`, which is
 *  the one function whose job is to let go.
 *
 *  Found by the persistence audit round.
 */
function raceDeadline<T>(work: Promise<T>, ms: number): Promise<T | void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms);
  });
  return Promise.race([work, deadline]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

/** Create an async SQLite DB backed by a dedicated Worker thread (+ optional read replicas).
 *  Workers spawn lazily on first call — zero overhead if SQLite is never used.
 *
 *  `PRAGMA user_version` is the APP's. aio neither reads nor writes it (since
 *  alpha52) — a fresh file opens at `0`, and your own "have I run this" marker
 *  can use it the standard SQLite way. History caveat: aio ≤alpha51 stamped
 *  `1` on open, so a file created by an older aio may already read `1` without
 *  any app migration having run; an app whose files predate alpha52 should
 *  treat `1` as its own baseline (or keep its marker in an app table). There
 *  is no `migrations` option on `createDB` — run yours after `createDB()`
 *  returns (`docs/persistence/sqlite.md`). */
export function createDB(path: string, opts: DBOpts = {}): DB {
  const pending = new Map<number, Pending>();
  // Track which pending IDs belong to which worker (for per-worker error isolation)
  const workerPending = new WeakMap<Worker, Set<number>>();
  let nextId = 0;
  let writerWorker: Worker | null = null;
  let readerWorkers: Worker[] = [];
  let readerIndex = 0;
  /** A read-only connection spawned on first need for reads issued OUTSIDE an
   *  open callback transaction when there is no reader pool (see `query()`).
   *  Its `ready` is separate: the pool is usable without it. */
  let sideReader: Worker | null = null;
  let sideReady: Promise<Worker> | null = null;
  let ready: Promise<void> | null = null;
  /** Has `close()` finished? A closed handle must REFUSE, not re-open.
   *
   *  `close()` ends with `ready = null; writerWorker = null`, which is exactly
   *  the state `ensureWorkers()` reads as "never opened" — so one late
   *  `db.query()` (an effect, a timer, an `onStop` hook racing shutdown)
   *  spawned the whole worker pool again, answered happily, and left a live
   *  Worker holding the event loop open forever. Measured: the process ran
   *  14 ms of work and then had to be killed by `timeout` at 20 s. On
   *  `:memory:` it is worse than a hang — the resurrected pool is a
   *  DIFFERENT, empty database, so the query answers from nothing.
   *
   *  This file already documents fixing that exact "a live worker keeps the
   *  event loop open" failure twice, on the open path; this is the close
   *  path. */
  let closed = false;

  // Wire a worker's message handler into the shared pending map
  function wire(w: Worker): void {
    workerPending.set(w, new Set());
    w.onmessage = ({ data }: MessageEvent<WorkerResponse>) => {
      const p = pending.get(data.id);
      if (!p) return;
      pending.delete(data.id);
      workerPending.get(w)?.delete(data.id);
      if (data.ok) p.resolve(data.data);
      else {
        const err = new Error(data.error);
        if (data.stack) err.stack = data.stack;
        p.reject(err);
      }
    };
    w.onerror = (e) => {
      // Only reject requests belonging to THIS worker — don't cascade to other workers
      const ids = workerPending.get(w);
      if (ids) {
        for (const id of ids) {
          const p = pending.get(id);
          if (p) {
            p.reject(new Error(`db worker error: ${e.message}`));
            pending.delete(id);
          }
        }
        ids.clear();
      }
      // Terminate the zombie and clear refs so the next call respawns.
      //
      // `ready = null` makes ensureWorkers() run again, and that used to PUSH a
      // fresh set of readers onto the existing array: every respawn leaked the
      // surviving workers (each holding an open SQLite handle) and left
      // duplicate readers in the round-robin. Take the whole pool down with the
      // worker that died — one respawn, one pool.
      try {
        w.terminate();
      } catch { /* ignore */ }
      ready = null;
      if (writerWorker === w) writerWorker = null;
      readerWorkers = readerWorkers.filter((rw) => rw !== w);
      if (sideReader === w) sideReader = null;
      _teardownPool();
    };
  }

  // Send a message to a specific worker (no gate — used for open and close)
  const timeoutMs = capDelay(
    "requestTimeoutMs",
    opts.requestTimeoutMs ?? DB_REQUEST_TIMEOUT_MS,
    (m) => log.warn("db", m),
    DB_REQUEST_TIMEOUT_MS,
  );
  function sendTo<T>(w: Worker, msg: WorkerMsg): Promise<T> {
    // Every statement door (query, execute, both transaction forms, tx.*)
    // reaches the worker here, before the structured clone.
    const unbindable = msg.type === "query" || msg.type === "execute"
      ? paramsRefusal(msg.params, msg.sql)
      : msg.type === "transaction"
      ? msg.stmts.reduce<string | null>(
        (bad, s) => bad ?? paramsRefusal(s.params, s.sql),
        null,
      )
      : null;
    if (unbindable) return Promise.reject(new Error(unbindable));
    const id = nextId++;
    return new Promise<T>((resolve, reject) => {
      // `close` runs its own bounded race in close() — a second ceiling here
      // would only make shutdown fail twice.
      let timer: ReturnType<typeof setTimeout> | undefined;
      const settle = <A>(fn: (a: A) => void) => (a: A) => {
        if (timer !== undefined) clearTimeout(timer);
        fn(a);
      };
      pending.set(id, {
        resolve: settle(resolve) as (v: unknown) => void,
        reject: settle(reject),
      });
      workerPending.get(w)?.add(id);
      // `open` is the worker BOOTING (module load, the SQLite library, the
      // file), not a statement: an app's short statement ceiling applied to it
      // failed the boot on a loaded machine before any query ran. Boot keeps
      // the generous default, so a worker that dies while booting still fails.
      const ceiling = msg.type === "open" && timeoutMs > 0
        ? Math.max(timeoutMs, DB_REQUEST_TIMEOUT_MS)
        : timeoutMs;
      if (ceiling > 0 && msg.type !== "close") {
        timer = setTimeout(() => {
          const p = pending.get(id);
          if (!p) return;
          pending.delete(id);
          workerPending.get(w)?.delete(id);
          const sql = "sql" in msg
            ? ` — ${String(msg.sql).slice(0, 200)}`
            : msg.type === "transaction"
            ? ` — a ${msg.stmts.length}-statement transaction`
            : "";
          // The worker is not interrupted: a slow write runs on and COMMITS
          // after this rejection — an app that retries on it writes twice.
          const mayCommit = msg.type === "open"
            ? ""
            : ` The worker does not cancel it: if it writes, it may still ` +
              `commit after this error — check before retrying, or a retry ` +
              `writes twice.`;
          reject(
            new Error(
              `db: the SQLite worker did not answer a "${msg.type}" within ` +
                `${ceiling}ms${sql}.${mayCommit} Either the statement is genuinely ` +
                `slower than that, or the worker died without reporting it ` +
                `(an OOM-killed isolate fires no error event) — in which ` +
                `case this request would otherwise never settle, and a ` +
                `db call on the dispatch path would hang forever. fix: raise ` +
                `\`requestTimeoutMs\` for legitimately long statements, or ` +
                `look for what killed the worker.`,
            ),
          );
        }, ceiling);
        // Never hold the process open for a timer that only guards a hang.
        Deno.unrefTimer?.(timer as unknown as number);
      }
      w.postMessage({ ...msg, id });
    });
  }

  // Spawn worker + send open, returns its ready promise
  function spawnAndOpen(
    readonly: boolean,
  ): { worker: Worker; opening: Promise<QueryResult> } {
    const workerUrl = new URL("./db-worker.ts", import.meta.url);
    // Fail here, with the real cause, rather than as an opaque worker error
    // after the app has already booted and told the user it was fine.
    const missing = dbWorkerMissingIn(workerUrl, isCompiled());
    if (missing) throw new Error(missing);
    const w = new Worker(workerUrl, { type: "module" });
    wire(w);
    const opening = sendTo<QueryResult>(w, {
      type: "open",
      path,
      readonly,
      pragmas: pragmasFor(readonly, opts.pragmas),
    });
    return { worker: w, opening };
  }

  /** Terminate every worker still held and forget them, so the next call
   *  rebuilds the pool from nothing. Called when any worker dies (they share
   *  one file and one open/ready gate) and before every respawn. */
  function _teardownPool(): void {
    for (const w of [writerWorker, ...readerWorkers, sideReader]) {
      if (!w) continue;
      // Every request still waiting on a worker this kills is answered NOW,
      // by name. They used to wait out the full request ceiling (120 s) —
      // and a writer killed mid-transaction held the writer lock that long.
      const ids = workerPending.get(w);
      if (ids) {
        for (const id of ids) {
          const p = pending.get(id);
          if (p) {
            pending.delete(id);
            p.reject(
              new Error(
                "db worker terminated: another worker in the pool died, so " +
                  "the pool was rebuilt before this request answered — its " +
                  "outcome is UNKNOWN: a write may still have committed " +
                  "(check before retrying, or a retry writes twice).",
              ),
            );
          }
        }
        ids.clear();
      }
      try {
        w.terminate();
      } catch {
        // aio-ok: worker may already be gone — pool teardown terminates
        // best-effort and its absence is the outcome we want.
      }
    }
    writerWorker = null;
    readerWorkers = [];
    readerIndex = 0;
    sideReader = null;
    sideReady = null;
    ready = null;
  }

  // Lazily spawn writer + all readers, wait for all to be ready.
  // Writer opens first so the file exists before readers try readonly open.
  function ensureWorkers(): Promise<void> {
    if (ready) return ready;
    // A respawn starts from an empty pool — never on top of the old one.
    _teardownPool();

    let numReaders = opts.readers ?? 0;
    // AIO-421: an in-memory DB lives inside ONE Worker — reader Workers
    // would each open a SEPARATE empty `:memory:` DB and silently return no rows.
    // `createDB(":memory:")` is the intended ephemeral/test mode; keep it single-
    // Worker rather than let a stray `readers` option produce empty reads.
    if (numReaders > 0 && (path === ":memory:" || path === "")) {
      log.warn(
        "db",
        `readers>0 ignored for an in-memory DB — each Worker gets its ` +
          `own :memory: DB; using writer-only.`,
      );
      numReaders = 0;
    }
    const { worker: w, opening: writerOpen } = spawnAndOpen(
      opts.readonly ?? false,
    );
    writerWorker = w;

    // NOTE deliberately NO `PRAGMA user_version` write here (or anywhere in
    // aio). `user_version` is the standard SQLite idiom for an APP's own
    // "have I run this migration" marker — stamping it on open silently
    // defeated exactly that in the field (a fresh file opened at 1, so every
    // `at >= version` app correction skipped). One integer cannot serve two
    // owners; the app owns it. aio tracks its own schema era in its private
    // `aio_schema` table instead (src/db/ddl.ts).
    ready = writerOpen.then(() => {
      const readerOpenings: Promise<QueryResult>[] = [];
      for (let i = 0; i < numReaders; i++) {
        const { worker: r, opening } = spawnAndOpen(true);
        readerWorkers.push(r);
        readerOpenings.push(opening);
      }
      return Promise.all(readerOpenings);
    }).then(() => undefined);
    return ready;
  }

  // Route to next reader (round-robin) if available, else writer
  function pickReader(): Worker {
    if (readerWorkers.length === 0) return writerWorker!;
    const w = readerWorkers[readerIndex % readerWorkers.length]!;
    readerIndex++;
    return w;
  }

  async function gate<T>(
    msg: WorkerMsg,
    toWriter = true,
    onWorker?: (w: Worker) => void,
  ): Promise<T> {
    if (closed) {
      throw new Error(
        `db: this handle is CLOSED — ${
          String((msg as { sql?: string }).sql ?? "the operation")
            .slice(0, 60)
        } was not run. Re-opening it here would spawn a new worker pool that ` +
          `nothing closes (and, for :memory:, a different empty database), ` +
          `so the call is refused instead. Move the work before close(), or ` +
          `open a new handle.`,
      );
    }
    await ensureWorkers();
    const w = toWriter ? writerWorker! : pickReader();
    onWorker?.(w);
    return sendTo<T>(w, msg);
  }

  /** A read that must not see an open callback transaction's uncommitted
   *  rows and must not wait for it either: it runs on a read-only connection
   *  of its own, which (WAL) sees committed data only. Opened after the pool
   *  (the writer created the file and switched it to WAL) and kept until the
   *  pool goes — a pool teardown drops it with everything else. */
  async function sideRead<T>(msg: WorkerMsg): Promise<T> {
    if (closed) return gate<T>(msg, false); // gate says CLOSED, loudly
    await ensureWorkers();
    if (!sideReady) {
      const { worker, opening } = spawnAndOpen(true);
      sideReader = worker;
      const p: Promise<Worker> = opening.then(() => worker);
      sideReady = p;
      // A failed open must not poison every later read: forget it, so the
      // next read tries again (this one still rejects with the real cause).
      p.catch(() => {
        if (sideReady !== p) return;
        try {
          worker.terminate();
        } catch { /* already gone */ }
        if (sideReader === worker) sideReader = null;
        sideReady = null;
      });
    }
    const w = await sideReady;
    if (closed) return gate<T>(msg, false);
    return sendTo<T>(w, msg);
  }

  // Once per statement KIND (its first keyword), not once per handle. One
  // latch for the whole handle meant whichever write reached `query()` first
  // spoke for all of them: the framework's own `PRAGMA table_info` (counted as
  // a write until sql-shape learned the read pragmas) took the only warning at
  // boot, and the app's `query("DELETE …")` a moment later went unreported.
  // Bounded by the SQL grammar — a handful of leading keywords.
  const _warnedQueryWrite = new Set<string>();

  // Serial write lock — all writes (execute + transaction) queue through this so
  // standalone execute() calls can never interleave into an open transaction.
  let _writerLock: Promise<void> = Promise.resolve();
  let _lastWriterError: Error | null = null;
  // "Am I inside a transaction CALLBACK" — answered by the async context, not
  // by an instance-wide flag. The flag said "some callback is open on this
  // connection", which is a different question: two INDEPENDENT callback
  // transactions started on the same tick (two requests, a method and the
  // persistence loop) both saw it set and were refused as "nested" — while
  // real nesting was the only case it was meant to catch. Only code running
  // INSIDE a callback (through any number of awaits) sees the store; a
  // sibling caller sees nothing and simply queues on the writer lock.
  //
  // The store is a SCOPE OBJECT whose `open` is cleared the moment the
  // callback settles. AsyncLocalStorage carries into everything the callback
  // starts — a `setTimeout`, an un-awaited promise — and those outlive it: a
  // timer armed inside a transaction and firing after COMMIT still "saw" the
  // scope and its own, perfectly sequential `db.transaction()` was refused as
  // nested.
  const _txScope = new AsyncLocalStorage<{ open: boolean }>();
  const _inOpenCallback = (): boolean => _txScope.getStore()?.open === true;
  /** A callback transaction holds the writer connection between its BEGIN
   *  and its COMMIT/ROLLBACK (at most one — it holds the writer lock). */
  let _callbackOpen = false;
  /** When the open callback transaction last made PROGRESS (a tx.* request
   *  sent or settled, BEGIN, COMMIT) — the in-memory outside read's ceiling
   *  counts from here, so a long but progressing transaction never fails it. */
  let _txProgressAt = 0;
  const _txProgress = <T>(p: Promise<T>): Promise<T> => {
    _txProgressAt = performance.now();
    const bump = () => {
      _txProgressAt = performance.now();
    };
    p.then(bump, bump);
    return p;
  };
  let _warnedLockInScope = false;
  /** Said once per handle: a write that queues on the writer lock from INSIDE
   *  a callback cannot run until that callback finishes — awaited, it never
   *  resolves, and nothing else would ever say why. */
  function _warnLockInScope(what: string): void {
    if (_warnedLockInScope || !_inOpenCallback()) return;
    _warnedLockInScope = true;
    log.warn(
      "db",
      `${what} was called inside a db.transaction() callback. It queues ` +
        `behind that transaction, so if the callback awaits it, the ` +
        `transaction never finishes (a deadlock, with no error). Use the ` +
        `callback's \`tx\` handle (tx.execute / tx.query) for work that ` +
        `belongs to the transaction. Said once.`,
    );
  }
  /** An in-memory read from OUTSIDE an open callback transaction: it waits
   *  for that transaction (see `query()`), bounded.
   *
   *  Unbounded, a callback that awaits such a read (a memoized loader first
   *  started outside it, a loopback request whose handler queries) deadlocked
   *  with no error, forever: the read was queued behind the callback, never
   *  posted to the worker, so not even the request ceiling applied. Dev says
   *  what is happening after a short wait (observe-only); once the
   *  transaction has made NO progress for the request ceiling, the read fails
   *  by name — the same ceiling that turns every other hung db request into
   *  an error. Measured from the last progress, not from the call: a long
   *  transaction that keeps issuing tx.* requests is working, not stuck. */
  function _awaitCallbackThenRead<T>(msg: WorkerMsg, sql: string): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      let gaveUp = false;
      const dev = (globalThis as Record<string, unknown>).__aioDev === true;
      const what = `db.query(${JSON.stringify(sql.trim().slice(0, 60))})`;
      const warnTimer = dev
        ? setTimeout(() => {
          log.warn(
            "db",
            `${what} on an in-memory database has waited ` +
              `${MEMORY_READ_WAIT_WARN_MS}ms for an open db.transaction() ` +
              `callback. An in-memory database has no second connection, so ` +
              `a read from outside the callback waits for it — if the ` +
              `callback awaits this read, that is a deadlock. Pass the ` +
              `callback's \`tx\` down (tx.query), or use a file database.`,
          );
        }, MEMORY_READ_WAIT_WARN_MS)
        : undefined;
      const startedAt = performance.now();
      let ceilingTimer: ReturnType<typeof setTimeout> | undefined;
      const armCeiling = (ms: number) => {
        ceilingTimer = setTimeout(onCeiling, ms);
        Deno.unrefTimer?.(ceilingTimer as unknown as number);
      };
      const onCeiling = () => {
        const idle = performance.now() - Math.max(startedAt, _txProgressAt);
        if (idle < timeoutMs) return armCeiling(timeoutMs - idle);
        gaveUp = true;
        if (warnTimer !== undefined) clearTimeout(warnTimer);
        reject(
          new Error(
            `db: ${what} waited for an open db.transaction() callback that ` +
              `made no progress for ${timeoutMs}ms, and was not run. On an ` +
              `in-memory database a read from outside the callback must wait ` +
              `for it (no second connection sees committed data), so a ` +
              `callback that awaits such a read is a DEADLOCK. fix: pass the ` +
              `callback's \`tx\` handle down (tx.query), start the read ` +
              `after the transaction, or use a file database (its outside ` +
              `reads never wait).`,
          ),
        );
      };
      if (timeoutMs > 0) armCeiling(timeoutMs);
      if (warnTimer !== undefined) {
        Deno.unrefTimer?.(warnTimer as unknown as number);
      }
      _writerLock.then(() => {
        if (warnTimer !== undefined) clearTimeout(warnTimer);
        if (ceilingTimer !== undefined) clearTimeout(ceilingTimer);
        if (gaveUp) return;
        gate<T>(msg, false).then(resolve, reject);
      });
    });
  }
  const _listeners = new Set<WriteListener>();
  /** Has anything ever listened? Until then a write pays nothing. */
  let _fed = false;
  /** Tell the listeners `sqls` committed — AFTER the writer lock is released
   *  (a listener re-runs queries, and may open its own read transaction),
   *  BEFORE the caller's promise resolves (so `await db.execute(…)` means the
   *  live queries are already fresh). A listener's throw is logged, never
   *  returned: the write is committed and must not read as failed. */
  function _announce<T>(
    p: Promise<T>,
    sqls: () => readonly string[],
  ): Promise<T> {
    if (!_fed) return p;
    return p.then(async (r) => {
      const written = sqls();
      if (written.length === 0) return r;
      for (const fn of [..._listeners]) {
        try {
          await fn(written);
        } catch (e) {
          log.error(
            "db",
            `a write listener threw — the write is COMMITTED: ${e}`,
          );
        }
      }
      return r;
    });
  }
  function withWriterLock<T>(fn: () => Promise<T>): Promise<T> {
    const result: Promise<T> = _writerLock.then(fn);
    _writerLock = result.then(
      () => {},
      (err: Error) => {
        _lastWriterError = err;
        return undefined;
      },
    ); // advance chain regardless of outcome, but capture the error
    return result;
  }

  const handle: DB & { [WRITE_FEED](fn: WriteListener): () => void } = {
    // Reads route to replica pool (or writer if no replicas configured)
    query<T = Record<string, unknown>>(
      sql: string,
      params?: unknown[],
    ): Promise<QueryResult<T>> {
      // Same gate as execute(): `prepare()` compiles the FIRST statement and
      // drops the rest, so `query("A; B")` answered A and nobody heard of B.
      const bad = multiStatementRejection(sql, "db.query()");
      if (bad) return Promise.reject(new Error(bad));
      // A WRITE issued through `query()` used to bypass the serial writer lock
      // entirely — the lock's own comment says it exists so "standalone
      // execute() calls can never interleave into an open transaction", and
      // `query()` was not in that set. With the default `readers: 0` it runs
      // on the WRITER worker, so a `DELETE` issued while a callback
      // transaction was open joined that transaction and went down with its
      // ROLLBACK. Measured: the call resolved `true`, `changes: 0`, and the
      // row was still there. Nothing was logged.
      //
      // Not refused, because refusing would break an app that works today.
      // It takes the lock like every other write, so it can no longer be
      // swallowed by someone else's rollback — and dev says to use
      // `execute()`, which is the door that reports `changes` truthfully.
      if (looksLikeWrite(sql)) {
        // The flag directly: `src/db` may not import `src/state` (the
        // folder matrix), and this is observe-only either way.
        const dev = (globalThis as Record<string, unknown>).__aioDev === true;
        const verb = statementVerb(sql);
        if (dev && !_warnedQueryWrite.has(verb)) {
          _warnedQueryWrite.add(verb);
          log.warn(
            "db",
            `db.query() was given a statement that WRITES ` +
              `(${sql.trim().slice(0, 40)}…). Use db.execute() — query() is ` +
              `documented as the read path, and it reports \`changes: 0\` for ` +
              `every write, so the usual \`if (r.changes === 0)\` check is ` +
              `wrong. Said once per kind of statement.`,
          );
        }
        _warnLockInScope("db.query() with a writing statement");
        // To the WRITER: a reader worker opens the file read-only, so a write
        // routed there with `readers > 0` could only fail.
        return _announce(
          withWriterLock(() =>
            gate<QueryResult<T>>({ type: "query", sql, params }, true)
          ),
          () => [sql],
        );
      }
      // A READ from outside an open callback transaction must not see that
      // transaction's uncommitted rows. With no reader pool it runs on the
      // WRITER connection — the very connection the callback's BEGIN is open
      // on — so it read them, and a ROLLBACK a moment later made them rows
      // that never existed (measured: `query("SELECT …")` answered the
      // callback's INSERT, then the callback threw and the table was empty).
      //
      // It must not WAIT for the transaction either: a callback that awaits
      // this very read (a memoized loader first started outside it, a
      // loopback request whose handler queries) would deadlock forever, and
      // every unrelated read would stall for as long as the callback awaits
      // anything slow. So it runs on a read-only connection of its own —
      // exactly what a reader worker already is (WAL: committed data only).
      // The callback's own reads (through any number of awaits) stay on the
      // writer and see its writes.
      //
      // `:memory:` has no second connection to the same data (another one
      // opens a different, empty database — AIO-421; a shared-cache or memdb
      // in-memory database refuses the reader while the writer holds its
      // lock, or dirty-reads with read_uncommitted), so there the read still
      // waits for the transaction: a stale-free answer or none, never rows
      // from nowhere — and never forever (see `_awaitCallbackThenRead`).
      if (_callbackOpen && !_inOpenCallback() && readerWorkers.length === 0) {
        const msg: WorkerMsg = { type: "query", sql, params };
        return path === ":memory:" || path === ""
          ? _awaitCallbackThenRead<QueryResult<T>>(msg, sql)
          : sideRead<QueryResult<T>>(msg);
      }
      return gate<QueryResult<T>>({ type: "query", sql, params }, false);
    },
    // Writes serialize through the lock so they can't sneak into an open transaction
    execute(sql: string, params?: unknown[]): Promise<QueryResult> {
      const bad = multiStatementRejection(sql);
      if (bad) return Promise.reject(new Error(bad));
      _warnLockInScope("db.execute()");
      return _announce(
        withWriterLock(() =>
          gate<QueryResult>({ type: "execute", sql, params })
        ),
        () => [sql],
      );
    },
    transaction(
      stmts_or_fn:
        | { sql: string; params?: unknown[] }[]
        // deno-lint-ignore no-explicit-any
        | ((tx: Tx) => Promise<any>),
      // deno-lint-ignore no-explicit-any
    ): Promise<any> {
      if (_inOpenCallback()) {
        // The old text advised "use savepoints if needed". aio has no
        // savepoint API, so the one actionable-looking phrase in the message
        // pointed at nothing the reader could type.
        throw new Error(
          "db.transaction() called while another transaction is open on this " +
            "connection — it would deadlock, so it is refused. Fix: pass the " +
            "`tx` handle your outer transaction already gave you down to the " +
            "helper instead of opening a second one (tx.execute/tx.query run " +
            "inside the transaction you are already in), or move the inner " +
            "work outside the outer db.transaction() callback.",
        );
      }

      // Batch form: goes through write lock for consistency (no execute() can interleave)
      if (Array.isArray(stmts_or_fn)) {
        // The same one-statement rule as execute(): the worker `prepare()`s
        // each entry, which compiles the FIRST statement and drops the rest —
        // `[{ sql: "A; B" }]` committed A, reported success, and B never ran.
        // WARNED, not refused: 1.0.11 resolved this batch, and the surface is
        // frozen — so it still runs as it did, and the drop is said, once
        // per entry text, naming what did not run.
        for (const s of stmts_or_fn) {
          const n = countSqlStatements(s.sql);
          // Past the cap, silent: an entry not remembered would warn on
          // every call — the flood the cap is for.
          if (
            n > 1 && _multiEntrySaid.size < 100 && !_multiEntrySaid.has(s.sql)
          ) {
            _multiEntrySaid.add(s.sql);
            log.warn(
              "db",
              `a db.transaction() entry runs exactly ONE statement — this ` +
                `one has ${n}, and only its FIRST ran: SQLite prepares the ` +
                `first and drops the rest, with no error. Fix: one statement ` +
                `per entry. The entry: ${s.sql.slice(0, 300)}`,
            );
          }
        }
        const stmts = stmts_or_fn;
        return _announce(
          withWriterLock(() =>
            gate<QueryResult[]>({ type: "transaction", stmts })
          ),
          () => stmts.map((s) => s.sql),
        );
      }

      // Callback form: acquire write lock, BEGIN/COMMIT wrapping the async callback.
      // What it wrote is collected as it is sent, so the write feed names
      // exactly those statements (a read-only callback announces nothing).
      const wrote: string[] = [];
      return _announce(
        withWriterLock(async () => {
          const scope = { open: true };
          _callbackOpen = true;
          // A refused BEGIN means a transaction is ALREADY open on the writer
          // (an app's own `execute("BEGIN")`) — rolling back then undid THAT
          // one, and its later statements landed alone in autocommit.
          let begun = false;
          // The transaction lives on the connection BEGIN ran on. A pool
          // teardown (any worker dying) kills it — SQLite rolls the open
          // transaction back — and `gate()` would carry every later tx
          // statement to a FRESH writer in autocommit: `BEGIN; INSERT A` →
          // teardown → `INSERT B; COMMIT` left B committed without A. Pinned to
          // its writer, a tx statement after the teardown is refused by name.
          let txWriter: Worker | null = null;
          const txSend = <T>(msg: WorkerMsg): Promise<T> =>
            closed
              ? gate<T>(msg) // says CLOSED, loudly
              : !txWriter || writerWorker !== txWriter
              ? Promise.reject(new Error(_txLostWriter))
              : sendTo<T>(txWriter, msg);
          try {
            await _txProgress(
              gate<QueryResult>(
                { type: "execute", sql: "BEGIN" },
                true,
                (w) => {
                  txWriter = w;
                },
              ),
            );
            begun = true;
            const tx: Tx = {
              // tx.query goes to writer — must see current transaction's own writes
              query: <T>(sql: string, params?: unknown[]) => {
                if (!scope.open) return Promise.reject(new Error(_staleTx));
                const bad = multiStatementRejection(sql, "tx.query()") ??
                  _txControlRejection(sql, "tx.query()");
                if (bad) return Promise.reject(new Error(bad));
                if (looksLikeWrite(sql)) wrote.push(sql);
                return _txProgress(
                  txSend<QueryResult<T>>({ type: "query", sql, params }),
                );
              },
              execute: (sql: string, params?: unknown[]) => {
                if (!scope.open) return Promise.reject(new Error(_staleTx));
                const bad = multiStatementRejection(sql, "tx.execute()") ??
                  _txControlRejection(sql, "tx.execute()");
                if (bad) return Promise.reject(new Error(bad));
                wrote.push(sql);
                return _txProgress(
                  txSend<QueryResult>({ type: "execute", sql, params }),
                );
              },
            };
            // The callback — and everything it awaits — runs inside the scope,
            // so a `db.transaction()` reached from within it is the real
            // nesting the check above refuses.
            let result: unknown;
            try {
              result = await _txScope.run(scope, () => stmts_or_fn(tx));
            } finally {
              // Whatever the callback left running is no longer inside it.
              scope.open = false;
            }
            await _txProgress(
              txSend<QueryResult>({ type: "execute", sql: "COMMIT" }),
            );
            return result;
          } catch (e) {
            // Only ROLLBACK if BEGIN succeeded (we're actually in a transaction)
            if (begun) {
              try {
                await txSend<QueryResult>({ type: "execute", sql: "ROLLBACK" });
              } catch {
                // aio-ok: SQLite already rolled back (e.g. SQLITE_FULL) — no
                // transaction is left open, and `e` is the error that matters.
              }
            }
            throw e;
          } finally {
            scope.open = false;
            _callbackOpen = false;
          }
        }),
        () => wrote,
      );
    },
    [WRITE_FEED](fn: WriteListener): () => void {
      _listeners.add(fn);
      _fed = true;
      return () => _listeners.delete(fn);
    },
    lastWriterError(): Error | null {
      return _lastWriterError;
    },
    // `VACUUM INTO` runs on the WRITER and cannot sit inside a transaction, so
    // it goes through the same serial write lock every other write uses — a
    // snapshot can never catch a half-applied transaction.
    //
    // It is written to a TEMP path, verified, and renamed over the destination.
    // `VACUUM INTO` REFUSES a path that already exists, so the documented
    // rolling-snapshot recipe — call it on a schedule, recovery restores the
    // latest — worked exactly once: every later call rejected, and an app that
    // did not catch it recovered to its first-ever state. And the copy was
    // never checked, so a snapshot could silently be a corrupt copy of a
    // corrupt file: the one thing recovery is supposed to fall back to.
    //
    // Temp + verify + rename also means a snapshot is never half-written: at
    // every instant `path` is either the previous good snapshot or the new one.
    async snapshot(dest: string): Promise<void> {
      // The destination FOLDER, with its symlinks resolved. macOS's SQLite
      // refuses to create a database file whose path passes through one
      // ("unable to open database") — and there every temp dir is such a
      // path (`/var/folders` → `/private/var/folders`), as is a home on
      // another volume. So a snapshot, which is what boot recovery restores
      // from, rejected on a real Mac (field report, Apple silicon). The file
      // NAME is kept as given: a snapshot path that is itself a link has
      // always been replaced by the rename, not followed. A folder that does
      // not exist is left to fail below, by name, as before.
      const abs = resolve(dest);
      const path = await Deno.realPath(dirname(abs)).then(
        (dir) => join(dir, basename(abs)),
        () => dest,
      );
      const tmp = `${path}.tmp-${Date.now().toString(36)}-${
        Math.random().toString(36).slice(2, 8)
      }`;
      const SCHEMA = "aio_snapcheck";
      try {
        await withWriterLock(async () => {
          await gate<QueryResult>({
            type: "execute",
            sql: "VACUUM INTO ?",
            params: [tmp],
          });
          // Verify the COPY, not the original — attached on the writer, which
          // is the connection that just wrote it.
          await gate<QueryResult>({
            type: "execute",
            sql: `ATTACH DATABASE ? AS ${SCHEMA}`,
            params: [tmp],
          });
          try {
            const { rows } = await gate<QueryResult<{ quick_check: string }>>(
              { type: "query", sql: `PRAGMA ${SCHEMA}.quick_check` },
              true,
            );
            const problems = rows
              .map((r) => r.quick_check)
              .filter((v) => typeof v === "string" && v !== "ok");
            if (problems.length) {
              throw new Error(
                `db: the snapshot written to ${path} did not pass ` +
                  `quick_check — ${problems.slice(0, 3).join("; ")}. It was ` +
                  `NOT installed: whatever ${path} held before is still ` +
                  `there. A snapshot that is itself damaged is worse than no ` +
                  `snapshot, because recovery would restore it. fix: check ` +
                  `the source database (db.checkIntegrity()) and the disk.`,
              );
            }
          } finally {
            await gate<QueryResult>({
              type: "execute",
              sql: `DETACH DATABASE ${SCHEMA}`,
            }).catch(
              () => {/* nothing attached — the VACUUM already failed */},
            );
          }
        });
        // Durable, not only atomic: the copy's bytes reach the disk BEFORE
        // the rename names them (else a power cut can leave a zero-length or
        // torn snapshot under the good name — the file recovery restores),
        // and the directory after it (else the rename itself can be lost).
        await syncFile(tmp);
        await renameOver(tmp, path); // atomic replace
        await syncDir(dirname(resolve(path)));
      } catch (e) {
        await Deno.remove(tmp).catch(() => {/* never written */});
        throw e;
      }
    },
    async checkIntegrity(): Promise<{ ok: boolean; problems: string[] }> {
      const { rows } = await gate<QueryResult<{ quick_check: string }>>(
        { type: "query", sql: "PRAGMA quick_check" },
        false,
      );
      const problems = rows
        .map((r) => r.quick_check)
        .filter((v) => typeof v === "string" && v !== "ok");
      return { ok: problems.length === 0, problems };
    },
    async close(): Promise<void> {
      if (!ready) {
        // Nothing is running (never used, or the pool already died) — but the
        // handle is still CLOSED. Returning without saying so let the next
        // late `db.query()` spawn a fresh pool nothing would ever close.
        closed = true; // never-opened handle
        return;
      }
      // A FAILED OPEN MUST STILL CLOSE.
      //
      // `ensureWorkers()` spawns the worker and THEN awaits its open
      // handshake, so a file SQLite refuses ("file is not a database") leaves
      // `ready` rejected with the worker already alive. Awaiting it here
      // rethrew before a single `terminate()` — and a live worker keeps the
      // event loop open, so:
      //
      //     try { await aio.run(…) } catch { }   // corrupt state.db
      //     // ...clean refusal printed, and the process NEVER EXITS
      //
      // Measured: 45 s to a `timeout` kill, on a path whose whole job is to
      // fail cleanly. The handshake's outcome is irrelevant to closing; what
      // matters is that everything spawned is terminated below.
      const openFailed = await ensureWorkers().then(() => false, () => true);
      // FIRST drain the writer-lock chain. A write queued BEHIND another has
      // not been posted to the worker yet, so it is absent from `pending` —
      // the loop below would not wait for it, `w.terminate()` would kill the
      // worker under it, and its `gate()` would then post to a dead worker:
      // the write silently lost and its promise never settling. On a dirty
      // shutdown that is the most recent state change.
      //
      // The chain never rejects (withWriterLock captures errors), and a write
      // that lands while we wait extends it — so re-check until it stops
      // moving, bounded by the same 5s ceiling the pending drain uses.
      {
        const deadline = Date.now() + 5000;
        for (let i = 0; i < 100; i++) {
          const chain = _writerLock;
          await raceDeadline(chain, Math.max(0, deadline - Date.now()));
          if (_writerLock === chain || Date.now() >= deadline) break;
        }
      }
      // Wait for all in-flight requests to settle before closing
      const allPending = [...pending.values()].map((p) =>
        new Promise<void>((resolve) => {
          const origResolve = p.resolve;
          const origReject = p.reject;
          p.resolve = (v) => {
            origResolve(v);
            resolve();
          };
          p.reject = (e) => {
            origReject(e);
            resolve();
          };
        })
      );
      if (allPending.length > 0) {
        await raceDeadline(Promise.all(allPending), 5000);
      }
      // Close all workers with 5s timeout — terminate regardless. Filtered,
      // because a failed open can leave the writer unassigned while readers
      // exist (or the reverse), and `[null, …]` would throw here instead of
      // terminating the ones that ARE there.
      const spawned = [writerWorker, ...readerWorkers, sideReader].filter((
        w,
      ): w is Worker => !!w);
      await Promise.all(spawned.map(async (w) => {
        // A worker that never opened cannot answer a `close` — asking it costs
        // the full 5 s ceiling on a path whose entire job is to fail fast. A
        // refused boot went from hanging forever, to 5 s, to this.
        if (openFailed) {
          w.terminate();
          return;
        }
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            sendTo<QueryResult>(w, { type: "close" }),
            new Promise((_, reject) => {
              timer = setTimeout(
                () => reject(new Error("close timeout")),
                5000,
              );
            }),
          ]);
        } catch { /* timeout or worker error — terminate anyway */ }
        if (timer) clearTimeout(timer);
        w.terminate();
      }));
      writerWorker = null;
      readerWorkers = [];
      sideReader = null;
      sideReady = null;
      ready = null;
      closed = true;
      // Anything STILL pending here waited out the 5s drain and then had its
      // worker terminated under it — its response is never coming. Clearing the
      // map without settling those promises left every such caller's
      // `await db.query()` unresolved FOREVER, on the shutdown path, which is
      // the one place a hang looks exactly like "shutdown is taking a while".
      // Reject them by name instead: a close that abandons work says so.
      for (const [, p] of pending) {
        p.reject(
          new Error(
            "db closed while this query was still in flight — the worker was " +
              "terminated after the 5s drain, so no result is coming",
          ),
        );
      }
      pending.clear(); // drop settled/stale entries so a respawn starts clean
    },
  };
  return handle;
}
