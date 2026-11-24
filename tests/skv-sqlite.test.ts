// sqliteKv — the SkvInstance interface on SQLite (perfect-aio D4).
// Ported from the Deno.Kv wrapper tests; same interface, one store.
// Perf gate (recorded 2026-07-22, 500 ops, real cell-snapshot payloads):
//   set 0.031ms/op (KV: 0.845 — 27x faster) · setMulti 0.049 (KV: 0.850)
//   getMulti 0.040 (KV: 0.059) · get 0.032 (KV: 0.025 — us-level, boot-only)
import { assert, assertEquals } from "@std/assert";
// @ts-ignore node:sqlite types unavailable when an old @types/node shadows them
import { DatabaseSync } from "node:sqlite";
import type { DB, QueryResult, Tx } from "../src/db/types.ts";
import { dropTempDir, tempDir } from "../src/testing/temp-dir.ts";
import {
  LEGACY_KV_OWED,
  migrateLegacyKv,
  SKV_SCHEMA,
  sqliteKv,
} from "../src/server/skv-sqlite.ts";

// deno-lint-ignore no-explicit-any
const _p = (v: unknown[]): any[] => v;

function testDb(): DB {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(SKV_SCHEMA);
  const query = <T = Record<string, unknown>>(
    sql: string,
    params?: unknown[],
  ): Promise<QueryResult<T>> =>
    Promise.resolve({
      rows: sqlite.prepare(sql).all(..._p(params ?? [])) as T[],
      changes: 0,
      lastInsertRowId: 0n,
    });
  const execute = (sql: string, params?: unknown[]): Promise<QueryResult> => {
    const r = sqlite.prepare(sql).run(..._p(params ?? []));
    return Promise.resolve({
      rows: [],
      changes: Number(r.changes),
      lastInsertRowId: BigInt(r.lastInsertRowid),
    });
  };
  const transaction = (async (arg: unknown) => {
    if (typeof arg === "function") {
      return await (arg as (tx: Tx) => Promise<unknown>)({ query, execute });
    }
    const out: QueryResult[] = [];
    for (const s of arg as { sql: string; params?: unknown[] }[]) {
      out.push(await execute(s.sql, s.params));
    }
    return out;
    // deno-lint-ignore no-explicit-any
  }) as any;
  return { query, execute, transaction, close: () => Promise.resolve() };
}

Deno.test("sqliteKv: set/get/del round-trip preserves JSON structure", async () => {
  const kv = sqliteKv(testDb());
  const value = { count: 42, nested: { list: [1, 2, 3], ok: true } };
  await kv.set("state", value);
  assertEquals(await kv.get("state"), value);
  await kv.set("state", { count: 43 }); // upsert
  assertEquals(await kv.get("state"), { count: 43 });
  await kv.del("state");
  assertEquals(await kv.get("state"), null);
});

Deno.test("sqliteKv: values beyond KV's old 64KiB limit persist fine", async () => {
  const kv = sqliteKv(testDb());
  const big = { blob: "x".repeat(200_000) }; // 200KB — KV rejected this class
  await kv.set("big", big);
  const back = await kv.get<{ blob: string }>("big");
  assertEquals(back?.blob.length, 200_000);
});

Deno.test("sqliteKv: setMulti/getMulti — per-cell rows, atomic prune", async () => {
  const kv = sqliteKv(testDb());
  await kv.setMulti("cells", { counter: { n: 1 }, todo: { items: ["a"] } });
  assertEquals(await kv.getMulti("cells"), {
    counter: { n: 1 },
    todo: { items: ["a"] },
  });
  await kv.setMulti("cells", { counter: { n: 2 } }, ["counter", "todo"]);
  assertEquals(await kv.getMulti("cells"), { counter: { n: 2 } });
  assertEquals(await kv.getMulti("nothing"), null);
});

Deno.test("sqliteKv: prefixes never bleed into each other", async () => {
  const kv = sqliteKv(testDb());
  await kv.setMulti("cells", { a: 1 });
  await kv.setMulti("cellsX", { b: 2 });
  await kv.set("cells", "plain-key-not-multi");
  assertEquals(await kv.getMulti("cells"), { a: 1 });
  assertEquals(await kv.getMulti("cellsX"), { b: 2 });
  assertEquals(await kv.get("cells"), "plain-key-not-multi");
});

Deno.test("sqliteKv: a key written by setMulti can always be read back", async () => {
  // The prefix scan used to be bounded by `prefix + SEP + "\uFFFF"`, the
  // highest BMP character — which looks like it bounds everything under the
  // prefix and does not: a key whose FIRST character is itself `\uFFFF` sorts
  // at or past that bound. It was written without complaint and then missing
  // from every read. Silent loss, and unreachable through the framework only
  // because cell names are validated as identifiers — which is exactly why
  // nothing had ever asked.
  const kv = sqliteKv(testDb());
  const written: Record<string, unknown> = {
    plain: 1,
    "": 2,
    "with space": 3,
    "with\x1fsep": 4,
    "\uFFFFhigh": 5,
    "\uFFFF": 6,
    "\uFFFF\uFFFF": 7,
    "emoji😀": 8,
    "~tilde": 9,
  };
  await kv.setMulti("p", written);
  assertEquals(await kv.getMulti("p"), written);
});

Deno.test("migrateLegacyKv: a legacy path with no store there is never opened (opening one creates it)", async () => {
  // Deno.openKv(path) CREATES an empty store at a missing path, so a boot of
  // a compiled app with no legacy store would leave a stray data.kv behind.
  const d = Deno as unknown as { openKv?: unknown };
  const real = d.openKv;
  const opened: (string | undefined)[] = [];
  d.openKv = (path?: string) => {
    opened.push(path);
    return Promise.reject(new Error("must not open"));
  };
  try {
    const log = { info: () => {}, warn: () => {} };
    await migrateLegacyKv(testDb(), "/nonexistent/aio-legacy/data.kv", log);
    assertEquals(opened, []);
  } finally {
    d.openKv = real;
  }
});

Deno.test("migrateLegacyKv: a legacy path that cannot be looked at (permission) is said, not taken as no store", async () => {
  const d = Deno as unknown as { openKv?: unknown };
  const real = d.openKv;
  d.openKv = () => Promise.reject(new Error("must not open"));
  const dir = await tempDir("skv-locked-");
  await Deno.mkdir(`${dir}/locked`);
  await Deno.writeTextFile(`${dir}/locked/data.kv`, "");
  await Deno.chmod(`${dir}/locked`, 0o000);
  try {
    const warns: string[] = [];
    const log = { info: () => {}, warn: (m: string) => void warns.push(m) };
    await migrateLegacyKv(testDb(), `${dir}/locked/data.kv`, log);
    assertEquals(warns.length, 1, JSON.stringify(warns));
    assert(/could not be migrated/.test(warns[0]!), warns[0]);
  } finally {
    d.openKv = real;
    await Deno.chmod(`${dir}/locked`, 0o755);
    await dropTempDir(dir);
  }
});

Deno.test("migrateLegacyKv: idempotent + silent when no legacy store", async () => {
  const db = testDb();
  const logs: string[] = [];
  const log = { info: (m: string) => logs.push(m), warn: () => {} };
  // Under a FILE, where no store can be opened. A `/nonexistent/…` literal is
  // `C:\nonexistent\…` on Windows, a folder a user may create.
  const file = Deno.makeTempFileSync();
  await migrateLegacyKv(db, `${file}/path.kv`, log);
  const kv = sqliteKv(db);
  await kv.set("k", 1);
  await migrateLegacyKv(db, `${file}/path.kv`, log);
  Deno.removeSync(file);
  assertEquals(await kv.get("k"), 1);
  assert(
    logs.every((l) => !l.includes("migrated")),
    "no false migration claims",
  );
});

// "Fix the file's permissions and restart to retry the migration" has to
// mean it: the boot that warned went on to write aio_kv rows of its own (the
// store-generation record, the first snapshot), and "any row means
// migrated" skipped every retry in silence — the legacy data never arrived.
Deno.test("migrateLegacyKv: a migration that failed is retried by the next boot, even after other rows were written", async () => {
  const d = Deno as unknown as { openKv?: unknown };
  const real = d.openKv;
  const dir = await tempDir("skv-retry-");
  const path = `${dir}/data.kv`;
  await Deno.writeTextFile(path, "");
  const db = testDb();
  try {
    const warns: string[] = [];
    const log = { info: () => {}, warn: (m: string) => void warns.push(m) };
    // Boot 1: the legacy store exists but cannot be opened.
    d.openKv = () => Promise.reject(new Deno.errors.PermissionDenied("denied"));
    await migrateLegacyKv(db, path, log);
    assertEquals(warns.length, 1, JSON.stringify(warns));
    // …and that boot writes a row of its own.
    await db.execute(`INSERT INTO aio_kv (k, v) VALUES (?, ?)`, [
      "app:gen",
      "1",
    ]);
    // Boot 2: the store opens now.
    d.openKv = () =>
      Promise.resolve({
        async *list() {
          yield { key: ["app:notes"], value: { n: 7 } };
        },
        close() {},
      });
    await migrateLegacyKv(db, path, log);
    const { rows } = await db.query<{ k: string; v: string }>(
      `SELECT k, v FROM aio_kv ORDER BY k`,
    );
    assertEquals(rows.map((r) => [r.k, r.v]), [
      ["app:gen", "1"],
      ["app:notes", '{"n":7}'],
    ]);
  } finally {
    d.openKv = real;
    await dropTempDir(dir);
  }
});

// The retry above, when the failed boot wrote a row under a key the legacy
// store ALSO holds — its default snapshot is exactly that (`app:state`).
// `INSERT OR IGNORE` kept the default, the log still said "migrated", and
// the owed record was cleared: the legacy data never arrived, in silence.
async function failThenRetry(
  between: (kv: ReturnType<typeof sqliteKv>) => Promise<void>,
) {
  const d = Deno as unknown as { openKv?: unknown };
  const real = d.openKv;
  const dir = await tempDir("skv-collide-");
  const path = `${dir}/data.kv`;
  await Deno.writeTextFile(path, "");
  const db = testDb();
  const infos: string[] = [];
  const warns: string[] = [];
  const log = {
    info: (m: string) => void infos.push(m),
    warn: (m: string) => void warns.push(m),
  };
  try {
    d.openKv = () => Promise.reject(new Deno.errors.PermissionDenied("denied"));
    await migrateLegacyKv(db, path, log);
    warns.length = 0;
    await between(sqliteKv(db));
    d.openKv = () =>
      Promise.resolve({
        async *list() {
          yield { key: ["app:state"], value: { notes: ["legacy"] } };
          yield { key: ["app:other"], value: 1 };
        },
        close() {},
      });
    await migrateLegacyKv(db, path, log);
    const { rows } = await db.query<{ k: string; v: string }>(
      `SELECT k, v FROM aio_kv WHERE k LIKE 'app:%' ORDER BY k`,
    );
    const { rows: owed } = await db.query<{ n: number }>(
      `SELECT COUNT(*) AS n FROM aio_kv WHERE k = ?`,
      [LEGACY_KV_OWED],
    );
    return {
      rows: rows.map((r) => [r.k, r.v]),
      owed: owed[0]!.n > 0,
      infos,
      warns,
    };
  } finally {
    d.openKv = real;
    await dropTempDir(dir);
  }
}

Deno.test("migrateLegacyKv: a retry restores the legacy row over a default the failed boot wrote under the same key", async () => {
  const r = await failThenRetry(async (kv) => {
    await kv.set("app:state", { notes: [] }); // the failed boot's default
    await kv.set("app:state", { notes: [] }); // a later boot: same default
  });
  assertEquals(r.rows, [
    ["app:other", "1"],
    ["app:state", '{"notes":["legacy"]}'],
  ]);
  assertEquals(r.owed, false);
  assertEquals(r.warns, []);
  assert(r.infos.some((m) => /migrated 2 entries/.test(m)), r.infos.join());
});

Deno.test("migrateLegacyKv: a retry never overwrites a row the app CHANGED while the migration was owed — it keeps the record and says so", async () => {
  const r = await failThenRetry(async (kv) => {
    await kv.set("app:state", { notes: [] });
    await kv.set("app:state", { notes: ["typed since"] }); // user activity
  });
  // All or nothing: `app:other` is not copied beside the kept row.
  assertEquals(r.rows, [["app:state", '{"notes":["typed since"]}']]);
  assertEquals(r.owed, true, "the conflict is unresolved — still owed");
  assertEquals(r.warns.length, 1, JSON.stringify(r.warns));
  assert(/app:state/.test(r.warns[0]!), r.warns[0]);
  assertEquals(r.infos.filter((m) => /migrated/.test(m)), []);
});

Deno.test("migrateLegacyKv: a retry with a conflict copies NOTHING — a kept v2 doc is never mixed with the legacy v1 version stamp (real worker DB)", async () => {
  const { createDB } = await import("../src/db/async-db.ts");
  const d = Deno as unknown as { openKv?: unknown };
  const real = d.openKv;
  const dir = await tempDir("skv-all-or-nothing-");
  const path = `${dir}/data.kv`;
  await Deno.writeTextFile(path, "");
  const db = createDB(`${dir}/state.db`);
  const infos: string[] = [];
  const warns: string[] = [];
  const log = {
    info: (m: string) => void infos.push(m),
    warn: (m: string) => void warns.push(m),
  };
  try {
    await db.execute(SKV_SCHEMA);
    d.openKv = () => Promise.reject(new Deno.errors.PermissionDenied("denied"));
    await migrateLegacyKv(db, path, log);
    warns.length = 0;
    // The boot that started empty: its stamp written once, its doc changed.
    const kv = sqliteKv(db);
    await kv.set("app:__versions", { notes: 2 });
    await kv.set("app:notes", { v: 2, items: [] });
    await kv.set("app:notes", { v: 2, items: ["typed since"] });
    d.openKv = () =>
      Promise.resolve({
        async *list() {
          yield { key: ["app:notes"], value: { items: ["legacy"] } };
          yield { key: ["app:__versions"], value: { notes: 1 } };
          yield { key: ["app:other"], value: 1 };
        },
        close() {},
      });
    await migrateLegacyKv(db, path, log);
    const { rows } = await db.query<{ k: string; v: string }>(
      `SELECT k, v FROM aio_kv WHERE k LIKE 'app:%' ORDER BY k`,
    );
    assertEquals(rows.map((r) => [r.k, r.v]), [
      ["app:__versions", '{"notes":2}'],
      ["app:notes", '{"v":2,"items":["typed since"]}'],
    ]);
    const { rows: owed } = await db.query<{ n: number }>(
      `SELECT COUNT(*) AS n FROM aio_kv WHERE k = ?`,
      [LEGACY_KV_OWED],
    );
    assertEquals(owed[0]!.n, 1, "the conflict is unresolved — still owed");
    assertEquals(warns.length, 1, JSON.stringify(warns));
    assert(/app:notes/.test(warns[0]!), warns[0]);
    assert(/nothing/i.test(warns[0]!), warns[0]);
    assertEquals(infos.filter((m) => /migrated/.test(m)), []);
  } finally {
    d.openKv = real;
    await db.close();
    await dropTempDir(dir);
  }
});
