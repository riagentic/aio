// A REFUSED OP STAYS REFUSED — ACROSS A RESTART, PAST THE MEMORY CAP, AND
// AFTER ITS RECORD IS SWEPT (THEN AS STALE).
//
// The server deletes a refused op's row with no tombstone, so `isKnownOpId`
// answers "unknown" for it. Its refusal was kept only in the handler's memory
// (capped at 4096), so after a restart or a deploy — or once 4096 newer
// refusals pushed it out — a resend of it was taken for a new change: applied
// on the server and on every peer, while its author had been told "refused"
// and had rolled it back. A resend is ordinary: a twin tab or an older build's
// tab that imported the op from the shared offline queue sends it again.
//
// The refusal is now recorded in the store (`sync_refusals`) with its
// reason until the op is refused as stale anyway.
import { assert, assertEquals, assertMatch } from "@std/assert";
import { createServerSyncHandler } from "../../src/sync/server-handler.ts";
import { SYNC_MIGRATIONS, tombstoneWindowMs } from "../../src/sync/compact.ts";
import {
  _resetServerTsForTest,
  refusalSweep,
} from "../../src/sync/server-store.ts";
import { type HLC, SYNC_DEFAULTS } from "../../src/sync/types.ts";
import { createTestDb, recordingSocket, until } from "./_test-db.ts";

const CELL = "c";
const silent = {
  debug: (_m: string) => {},
  warn: (_m: string) => {},
  error: (_m: string) => {},
};
const HOUR = 3600_000;
/** The door budget of a server syncing ONE cell: a full offline queue for it
 *  and for one cell it does not sync (server-handler.ts), and the caps. */
const BUDGET = SYNC_DEFAULTS.pendingCap * 2;
const CEILING = 100 * BUDGET;

/** One server process over `db`. `take` needs the item: it throws when the
 *  item is gone — a refusal decided by the server's state. */
function boot(
  db: ReturnType<typeof createTestDb>["db"],
  items: Set<string>,
  opts: {
    retentionMs?: number;
    /** May this op through (`accessCheck`)? */
    access?: (user?: unknown) => boolean;
    quarantined?: () => boolean;
    cells?: string[];
    log?: typeof silent;
  } = {},
) {
  const applied: string[] = [];
  const handler = createServerSyncHandler({
    dispatch: (a) => {
      const { id } = a.payload as { id: string };
      if (a.type.endsWith(":add")) items.add(id);
      else if (a.type.endsWith(":take")) {
        if (!items.delete(id)) throw new Error(`no ${id}`);
        applied.push(id);
      }
    },
    db,
    syncCellIds: opts.cells ?? [CELL],
    getCellState: () => ({ items: [...items] }),
    getClientCellState: () => ({ items: [...items] }),
    broadcastRaw: { fn: () => {} },
    log: opts.log ?? silent,
    ...(opts.retentionMs !== undefined
      ? { opRetentionMs: () => opts.retentionMs }
      : {}),
    ...(opts.access
      ? { accessCheck: (_c: string, user: unknown) => opts.access!(user) }
      : {}),
    ...(opts.quarantined ? { isQuarantined: () => opts.quarantined!() } : {}),
  });
  return { handler, applied };
}

const op = (id: string, action: string, item: string, t = Date.now()) => ({
  id,
  hlc: [t, 0, "a"] as HLC,
  cell: CELL,
  action,
  payload: { id: item },
});

/** Run `fn` with `Date.now` under test control. */
async function withClock<T>(fn: (at: { t: number }) => Promise<T>) {
  const orig = Date.now;
  const at = { t: orig() };
  Date.now = () => at.t;
  try {
    return await fn(at);
  } finally {
    Date.now = orig;
  }
}

function rejectionOf(
  frames: { t: string; d: Record<string, unknown> }[],
  id: string,
) {
  return frames.find((f) => f.t === "op-rejected" && f.d.opId === id);
}

Deno.test("a refused op resent after a server restart is refused again with its reason, never applied", async () => {
  _resetServerTsForTest();
  const { db, close } = createTestDb();
  try {
    const items = new Set<string>();
    const { socket, frames } = recordingSocket();
    const A = op("a-s1-1", "take", "y"); // y is not there: refused
    await boot(db, items).handler.handleOp(A, { id: "a" }, socket);
    const first = rejectionOf(frames, A.id);
    assert(first, "setup: A must be refused");

    // The server restarts. y appears, so A would apply now.
    _resetServerTsForTest();
    items.add("y");
    for (const via of ["op", "pending"] as const) {
      const s2 = boot(db, items);
      const { socket: sock2, frames: f2 } = recordingSocket();
      if (via === "op") await s2.handler.handleOp(A, { id: "a2" }, sock2);
      else {
        s2.handler.handleSync(
          {
            clientId: "a2",
            cells: { [CELL]: { lastHlc: null } },
            pendingOps: [A],
          },
          { id: "a2" },
          sock2,
        );
        await until(() => !!rejectionOf(f2, A.id) || s2.applied.length > 0);
      }
      assertEquals(
        s2.applied,
        [],
        `${via}: A was APPLIED after a restart — its author was told it was refused`,
      );
      assertEquals(rejectionOf(f2, A.id)?.d.reason, first.d.reason, via);
      assertEquals(rejectionOf(f2, A.id)?.d.again, true, `${via}: said again`);
      assertEquals(first.d.again, undefined, "the first refusal is not again");
      assert(!f2.some((f) => f.t === "sync-ack" && f.d.opId === A.id), via);
    }
    assert(items.has("y"));
  } finally {
    close();
  }
});

Deno.test("a refused op pushed out of the server's memory by 4096 newer refusals is still refused", async () => {
  _resetServerTsForTest();
  const { db, close } = createTestDb();
  try {
    const items = new Set<string>();
    const { handler, applied } = boot(db, items);
    const { socket, frames } = recordingSocket();
    const A = op("a-s1-1", "take", "y");
    await handler.handleOp(A, { id: "a" }, socket);
    const reason = rejectionOf(frames, A.id)?.d.reason;
    assert(reason, "setup: A must be refused");
    for (let i = 0; i < 4096; i++) {
      await handler.handleOp(
        op(`b-s1-${i}`, "take", `n${i}`),
        { id: "b" },
        socket,
      );
    }
    items.add("y");
    frames.length = 0;
    await handler.handleOp(A, { id: "a" }, socket);
    assertEquals(applied, [], "A was APPLIED once memory had evicted it");
    assertEquals(rejectionOf(frames, A.id)?.d.reason, reason);
  } finally {
    close();
  }
});

Deno.test("past the tombstone window the record is swept and a resend is refused as stale", async () => {
  _resetServerTsForTest();
  const { db, close } = createTestDb();
  try {
    await withClock(async (at) => {
      const items = new Set<string>();
      const { socket } = recordingSocket();
      // A drift refusal: stamped ahead of the server, so its record must
      // outlive the window measured from its STAMP, not from the refusal.
      const A = op("a-s1-1", "take", "y", at.t + 2 * HOUR);
      await boot(db, items).handler.handleOp(A, { id: "a" }, socket);
      const rows = () =>
        db.query<{ id: string }>(
          "SELECT id FROM sync_refusals WHERE id = ?",
          [
            A.id,
          ],
        ).then((r) => r.rows.length);
      assertEquals(await rows(), 1, "setup: the refusal is recorded");

      // One window after the refusal: A is still young enough to apply (its
      // stamp is 2h ahead), so the record must still be there.
      at.t += tombstoneWindowMs(undefined) + HOUR;
      await boot(db, items).handler.handleOp(
        op("b-s1-1", "take", "z"),
        { id: "b" },
        socket,
      ); // another refusal: sweeps what expired
      assertEquals(await rows(), 1, "swept while A could still be applied");
      items.add("y");
      _resetServerTsForTest();
      const mid = boot(db, items);
      const { socket: s1, frames: f1 } = recordingSocket();
      await mid.handler.handleOp(A, { id: "a" }, s1);
      assertEquals(mid.applied, []);
      assertMatch(String(rejectionOf(f1, A.id)?.d.reason), /clock drift/);

      // Past the window from A's stamp: the record goes, the op is stale.
      at.t += 2 * HOUR;
      await mid.handler.handleOp(op("b-s1-2", "take", "z"), { id: "b" }, s1);
      assertEquals(await rows(), 0, "the record outlives the window");
      _resetServerTsForTest();
      const late = boot(db, items);
      const { socket: s2, frames: f2 } = recordingSocket();
      await late.handler.handleOp(A, { id: "a" }, s2);
      assertEquals(late.applied, [], "A was APPLIED once its record was swept");
      assertMatch(
        String(rejectionOf(f2, A.id)?.d.reason),
        /^stale-beyond-retention/,
      );
    });
  } finally {
    close();
  }
});

Deno.test("a refusal outlives a retention raised after it: resent past the old window, still refused", async () => {
  _resetServerTsForTest();
  const { db, close } = createTestDb();
  try {
    await withClock(async (at) => {
      const items = new Set<string>();
      const { socket } = recordingSocket();
      const A = op("a-s1-1", "take", "y");
      await boot(db, items).handler.handleOp(A, { id: "a" }, socket); // 24h
      at.t += 25 * HOUR; // a deploy raises offline.retention to 7 days
      items.add("y");
      _resetServerTsForTest();
      const s2 = boot(db, items, { retentionMs: 7 * 24 * HOUR });
      const { socket: s, frames } = recordingSocket();
      await s2.handler.handleOp(op("b-s1-1", "take", "z"), { id: "b" }, s);
      await s2.handler.handleOp(A, { id: "a" }, s);
      assertEquals(
        s2.applied,
        [],
        "A was APPLIED: its record expired by the window it was written under",
      );
      assert(rejectionOf(frames, A.id), "refused");
    });
  } finally {
    close();
  }
});

for (
  const [kind, setup] of [
    ["an unknown cell", (o: { cells?: string[] }) => o.cells = ["other"]],
    [
      "access denied",
      (o: { access?: () => boolean }) => o.access = () => false,
    ],
    [
      "a quarantined cell",
      (o: { quarantined?: () => boolean }) => o.quarantined = () => true,
    ],
  ] as const
) {
  Deno.test(`a refusal for ${kind} sticks after the cause is gone: an imported copy resent later is refused, not applied`, async () => {
    _resetServerTsForTest();
    const { db, close } = createTestDb();
    try {
      const items = new Set<string>(["y"]);
      const o = {};
      (setup as (o: object) => void)(o);
      const { socket, frames } = recordingSocket();
      const A = op("a-s1-1", "take", "y");
      await boot(db, items, o).handler.handleOp(A, { id: "a" }, socket);
      const first = rejectionOf(frames, A.id);
      assert(first, "setup: refused");
      _resetServerTsForTest();
      const s2 = boot(db, items); // fixed: the cell is back / access granted
      const { socket: s, frames: f2 } = recordingSocket();
      await s2.handler.handleOp(A, { id: "a2" }, s);
      assertEquals(
        s2.applied,
        [],
        "applied after its author was told it was refused",
      );
      assertEquals(rejectionOf(f2, A.id)?.d.reason, first.d.reason);
    } finally {
      close();
    }
  });
}

Deno.test("a refusal record never outranks a live row or a tombstone: the op is acknowledged, not refused", async () => {
  _resetServerTsForTest();
  const { db, close } = createTestDb();
  try {
    const items = new Set<string>(["y"]);
    const { socket } = recordingSocket();
    const A = op("a-s1-1", "take", "y");
    await boot(db, items).handler.handleOp(A, { id: "a" }, socket); // applied
    // A refusal record for the same id (a crash between two commits of an
    // older build): the row is the truth.
    await db.execute(
      "INSERT INTO sync_refusals (id, cell, reason, at) VALUES (?, ?, ?, ?)",
      [A.id, CELL, "stale record", Date.now()],
    );
    _resetServerTsForTest();
    const s2 = boot(db, items);
    const { socket: s, frames } = recordingSocket();
    await s2.handler.handleOp(A, { id: "a" }, s);
    assert(
      !rejectionOf(frames, A.id),
      "refused an op the store holds as applied",
    );
    assert(frames.some((f) => f.t === "sync-ack" && f.d.opId === A.id));
    assertEquals(s2.applied, [], "a duplicate is not applied again");
  } finally {
    close();
  }
});

Deno.test("a refusal is recorded in the transaction that deletes the op's row", async () => {
  _resetServerTsForTest();
  const { db, close } = createTestDb();
  try {
    const txs: string[][] = [];
    const spy = {
      ...db,
      transaction: ((a: { sql: string }[]) => {
        txs.push(a.map((x) => x.sql.split(/\s+/).slice(0, 3).join(" ")));
        return db.transaction(a as never);
      }) as typeof db.transaction,
    };
    const { socket } = recordingSocket();
    await boot(spy, new Set()).handler.handleOp(
      op("a-s1-1", "take", "y"),
      { id: "a" },
      socket,
    );
    assert(
      txs.some((t) =>
        t.some((x) => x.startsWith("INSERT OR IGNORE")) &&
        t.includes("DELETE FROM sync_ops")
      ),
      JSON.stringify(txs),
    );
  } finally {
    close();
  }
});

const count = async (db: ReturnType<typeof createTestDb>["db"], where = "1") =>
  (await db.query<{ n: number }>(
    `SELECT COUNT(*) AS n FROM sync_refusals WHERE ${where}`,
  )).rows[0]!.n;

Deno.test("a refusal record is swept across cells — an unknown cell's, a quiet cell's — and at boot", async () => {
  _resetServerTsForTest();
  const { db, close } = createTestDb();
  try {
    await withClock(async (at) => {
      const { socket } = recordingSocket();
      // A client-chosen cell name, and a cell that never refuses again.
      await boot(db, new Set(), { cells: ["other"] }).handler.handleOp(
        op("u-s1-1", "take", "y"),
        { id: "u" },
        socket,
      );
      await boot(db, new Set()).handler.handleOp(
        op("q-s1-1", "take", "y"),
        { id: "q" },
        socket,
      );
      assertEquals(await count(db), 2, "setup: recorded");
      at.t += tombstoneWindowMs(undefined) + HOUR;
      // A restart: its first op loads the records — and sweeps them first.
      _resetServerTsForTest();
      await boot(db, new Set(["y"])).handler.handleOp(
        op("b-s1-1", "take", "y"),
        { id: "b" },
        socket,
      );
      assertEquals(await count(db), 0, "an expired record outlived its window");
    });
  } finally {
    close();
  }
});

Deno.test("past the memory cap, the NEWEST refusals are the ones loaded", async () => {
  _resetServerTsForTest();
  const { db, close } = createTestDb();
  try {
    const now = Date.now();
    await db.transaction(
      Array.from({ length: 4200 }, (_, i) => ({
        sql:
          "INSERT INTO sync_refusals (id, cell, reason, at) VALUES (?, ?, ?, ?)",
        params: [`r-${i}`, CELL, "refused", now - 4200 + i],
      })),
    );
    const reads: string[] = [];
    const spy = {
      ...db,
      query: ((sql: string, params?: unknown[]) => {
        if (sql.includes("r.id = ?")) reads.push(String(params?.[0]));
        return db.query(sql, params);
      }) as typeof db.query,
    };
    const { handler, applied } = boot(spy, new Set(["y"]));
    const { socket, frames } = recordingSocket();
    await handler.handleOp(op("r-4199", "take", "y"), { id: "a" }, socket);
    assertEquals(applied, []);
    assert(rejectionOf(frames, "r-4199"), "refused");
    assertEquals(reads, [], "the newest record was not in memory");
  } finally {
    close();
  }
});

Deno.test("a far-future op stays refused until its stamp comes round — its record is not swept early", async () => {
  _resetServerTsForTest();
  const { db, close } = createTestDb();
  try {
    await withClock(async (at) => {
      const t0 = at.t;
      const { socket } = recordingSocket();
      const A = op("a-s1-1", "take", "y", t0 + 72 * HOUR);
      await boot(db, new Set()).handler.handleOp(A, { id: "a" }, socket);
      at.t = t0 + 50 * HOUR; // a sweep (another refusal)
      await boot(db, new Set(), { cells: ["other"] }).handler.handleOp(
        op("b-s1-1", "take", "y"),
        { id: "b" },
        socket,
      );
      at.t = t0 + 72 * HOUR; // a restart; the stamp has come round
      _resetServerTsForTest();
      const s2 = boot(db, new Set(["y"]));
      const { socket: s, frames } = recordingSocket();
      await s2.handler.handleOp(A, { id: "a" }, s);
      assertEquals(s2.applied, [], "applied after its record was swept");
      assert(rejectionOf(frames, A.id), "refused");
    });
  } finally {
    close();
  }
});

Deno.test("access is checked before the clock drift: a reader's far-future op records no drift refusal", async () => {
  _resetServerTsForTest();
  const { db, close } = createTestDb();
  try {
    const { socket, frames } = recordingSocket();
    const A = op("a-s1-1", "take", "y", Date.UTC(2099, 0, 1));
    await boot(db, new Set(), { access: () => false }).handler.handleOp(
      A,
      { id: "reader" },
      socket,
    );
    assertEquals(rejectionOf(frames, A.id)?.d.reason, "access denied");
  } finally {
    close();
  }
});

Deno.test("a later door refusal never replaces the reason an op was first refused with", async () => {
  _resetServerTsForTest();
  const { db, close } = createTestDb();
  try {
    const { socket, frames } = recordingSocket();
    const A = op("a-s1-1", "take", "y");
    await boot(db, new Set()).handler.handleOp(A, { id: "a" }, socket);
    const first = rejectionOf(frames, A.id)?.d.reason;
    assertMatch(String(first), /no y/);
    _resetServerTsForTest();
    const { socket: s, frames: f2 } = recordingSocket();
    await boot(db, new Set(), { quarantined: () => true }).handler.handleOp(
      A,
      { id: "a" },
      s,
    );
    assertEquals(rejectionOf(f2, A.id)?.d.reason, first, "told a new reason");
    const { rows } = await db.query<{ reason: string }>(
      "SELECT reason FROM sync_refusals WHERE id = ?",
      [A.id],
    );
    assertEquals(rows[0]?.reason, first, "the record's reason was replaced");
  } finally {
    close();
  }
});

for (
  const [kind, setup] of [
    [
      "access denied",
      (o: { access?: () => boolean }) => o.access = () => false,
    ],
    [
      "a quarantined cell",
      (o: { quarantined?: () => boolean }) => o.quarantined = () => true,
    ],
  ] as const
) {
  Deno.test(`an APPLIED op resent after a lost ack (${kind}) is acknowledged as a duplicate, never refused`, async () => {
    _resetServerTsForTest();
    const { db, close } = createTestDb();
    try {
      const A = op("a-s1-1", "take", "y");
      const { socket } = recordingSocket();
      const first = boot(db, new Set(["y"]));
      await first.handler.handleOp(A, { id: "a" }, socket);
      assertEquals(first.applied, ["y"], "setup: applied");
      _resetServerTsForTest();
      const o = {};
      (setup as (o: object) => void)(o);
      const { socket: s, frames } = recordingSocket();
      await boot(db, new Set(), o).handler.handleOp(A, { id: "a" }, s);
      assert(!rejectionOf(frames, A.id), "an applied op was refused");
      assert(frames.some((f) => f.t === "sync-ack" && f.d.opId === A.id));
      assertEquals(await count(db), 0, "recorded as refused");
    } finally {
      close();
    }
  });
}

Deno.test("far-future stamps cannot fill the door records: a later quarantine refusal is still recorded", async () => {
  _resetServerTsForTest();
  const { db, close } = createTestDb();
  try {
    const warns: string[] = [];
    const log = { ...silent, warn: (m: string) => void warns.push(m) };
    // Five connections, each its whole budget of ops to a cell this server
    // does not sync, stamped decades ahead.
    const flood = boot(db, new Set(), { cells: ["other"], log });
    for (let c = 0; c < 5; c++) {
      const { socket } = recordingSocket();
      for (let i = 0; i < BUDGET; i++) {
        await flood.handler.handleOp(
          op(`f-s${c}-${i}`, "take", "y", 1e15),
          { id: "f" },
          socket,
        );
      }
    }
    assert(
      await count(db, "door = 2") <= CEILING,
      "the far-ahead records are capped",
    );
    // A quarantine refusal of v, then a restart with the quarantine lifted.
    const V = op("v-s1-1", "take", "y");
    const { socket } = recordingSocket();
    await boot(db, new Set(), { quarantined: () => true }).handler.handleOp(
      V,
      { id: "v" },
      socket,
    );
    _resetServerTsForTest();
    const s2 = boot(db, new Set(["y"]));
    const { socket: s, frames } = recordingSocket();
    await s2.handler.handleOp(V, { id: "v" }, s);
    assertEquals(s2.applied, [], "v was APPLIED: its refusal was not recorded");
    assert(rejectionOf(frames, V.id), "refused");
  } finally {
    close();
  }
});

Deno.test("a door refusal's record lives by the server's clock, not the op's stamp", async () => {
  _resetServerTsForTest();
  const { db, close } = createTestDb();
  try {
    const { socket } = recordingSocket();
    const before = Date.now();
    // 30 s ahead: inside the drift limit, so a door refusal like any other.
    await boot(db, new Set(), { cells: ["other"] }).handler.handleOp(
      op("a-s1-1", "take", "y", before + 30_000),
      { id: "a" },
      socket,
    );
    const { rows } = await db.query<{ at: number }>(
      "SELECT at FROM sync_refusals WHERE id = ?",
      ["a-s1-1"],
    );
    assert(rows[0]!.at <= Date.now(), `at ${rows[0]!.at - before} ms ahead`);
  } finally {
    close();
  }
});

Deno.test("one connection's door refusals are persisted up to its budget, the rest only remembered, said once", async () => {
  _resetServerTsForTest();
  const { db, close } = createTestDb();
  try {
    const warns: string[] = [];
    const { handler } = boot(db, new Set(), {
      cells: ["other"],
      log: { ...silent, warn: (m: string) => void warns.push(m) },
    });
    const { socket, frames } = recordingSocket();
    for (let i = 0; i < BUDGET + 50; i++) {
      await handler.handleOp(op(`x-s1-${i}`, "take", "y"), { id: "x" }, socket);
    }
    assertEquals(await count(db), BUDGET);
    assertEquals(
      frames.filter((f) => f.t === "op-rejected").length,
      BUDGET + 50,
    );
    assertEquals(
      warns.filter((w) => w.includes("more than a full offline queue"))
        .length,
      1,
      warns.join(" | "),
    );
  } finally {
    close();
  }
});

Deno.test("the refusal sweep reads ranges of an index, never the whole table", async () => {
  const { db, close } = createTestDb();
  try {
    for (const sql of SYNC_MIGRATIONS) {
      try {
        await db.execute(sql);
      } catch (e) {
        // "duplicate column": the fresh schema has it — anything else is real
        if (!/duplicate column/i.test(String(e))) throw e;
      }
    }
    const now = Date.now();
    const sweeps = refusalSweep(now, [["a", 1], ["b", 2]], 3);
    assert(sweeps.length >= 2, `one sweep per cell, got ${sweeps.length}`);
    for (const { sql, params } of sweeps) {
      const { rows } = await db.query<{ detail: string }>(
        `EXPLAIN QUERY PLAN ${sql}`,
        params,
      );
      const plan = rows.map((r) => r.detail).join(" | ");
      assert(!/SCAN sync_refusals\b(?! USING)/.test(plan), `${sql}: ${plan}`);
    }
  } finally {
    close();
  }
});

Deno.test("a cell this server does not know is swept by the longest window: a later deploy's retention still holds", async () => {
  _resetServerTsForTest();
  const { db, close } = createTestDb();
  try {
    await withClock(async (at) => {
      const A = { ...op("a-s1-1", "take", "y"), cell: "c2" };
      const { socket } = recordingSocket();
      const week = 7 * 24 * HOUR;
      // c2 is not synced here yet; c keeps a week.
      await boot(db, new Set(), { retentionMs: week }).handler.handleOp(
        A,
        { id: "a" },
        socket,
      );
      at.t += 2 * 24 * HOUR; // a sweep on day 2, c2 still unknown
      await boot(db, new Set(), { retentionMs: week }).handler.handleOp(
        op("b-s1-1", "take", "y"),
        { id: "b" },
        socket,
      );
      // A deploy syncs c2, with a week's retention; a twin resends A.
      _resetServerTsForTest();
      const s2 = boot(db, new Set(["y"]), {
        cells: [CELL, "c2"],
        retentionMs: week,
      });
      const { socket: s, frames } = recordingSocket();
      await s2.handler.handleOp(A, { id: "a2" }, s);
      assertEquals(s2.applied, [], "applied: its record was swept on day 2");
      assert(rejectionOf(frames, A.id), "refused");
    });
  } finally {
    close();
  }
});

Deno.test("an honest full offline queue to a quarantined cell is recorded whole: a resend after a restart is refused", async () => {
  _resetServerTsForTest();
  const { db, close } = createTestDb();
  try {
    const N = SYNC_DEFAULTS.pendingCap; // one client's full queue
    const items = new Set(Array.from({ length: N }, (_, i) => `i${i}`));
    const q = boot(db, items, { quarantined: () => true });
    const { socket } = recordingSocket();
    for (let i = 0; i < N; i++) {
      await q.handler.handleOp(op(`a-s1-${i}`, "take", `i${i}`), {
        id: "a",
      }, socket);
    }
    _resetServerTsForTest(); // the cell fixed, a restart
    const s2 = boot(db, items);
    const { socket: s, frames } = recordingSocket();
    await s2.handler.handleOp(op("a-s1-280", "take", "i280"), { id: "b" }, s);
    assertEquals(s2.applied, [], "applied after its author was told refused");
    assert(rejectionOf(frames, "a-s1-280"), "refused");
  } finally {
    close();
  }
});

Deno.test("a queue stamped just past the drift limit stays refused once inside it: every refusal is remembered", async () => {
  _resetServerTsForTest();
  const { db, close } = createTestDb();
  try {
    await withClock(async (at) => {
      const N = 300;
      const items = new Set(Array.from({ length: N }, (_, i) => `i${i}`));
      const { handler, applied } = boot(db, items);
      const { socket } = recordingSocket();
      const stamp = at.t + SYNC_DEFAULTS.maxDrift + 1000;
      for (let i = 0; i < N; i++) {
        await handler.handleOp(
          op(`a-s1-${i}`, "take", `i${i}`, stamp),
          { id: "a" },
          socket,
        );
      }
      at.t += 2000; // now inside the limit; a twin sends one
      const { socket: s, frames } = recordingSocket();
      await handler.handleOp(
        op("a-s1-280", "take", "i280", stamp),
        { id: "b" },
        s,
      );
      assertEquals(applied, [], "applied after its author was told refused");
      assert(rejectionOf(frames, "a-s1-280"), "refused");
    });
  } finally {
    close();
  }
});

Deno.test("the door records' ceiling holds for refusals arriving at once, across a restart, said once — past it, no write", async () => {
  _resetServerTsForTest();
  const { db, close } = createTestDb();
  try {
    const warns: string[] = [];
    const log = { ...silent, warn: (m: string) => void warns.push(m) };
    const { handler } = boot(db, new Set(), { cells: ["other"], log });
    const all: Promise<void>[] = [];
    for (let c = 0; c < CEILING / BUDGET + 1; c++) {
      const { socket } = recordingSocket();
      for (let i = 0; i < BUDGET; i++) {
        // A cell each: no lock orders them.
        const o = { ...op(`x-s${c}-${i}`, "take", "y"), cell: `u${c}-${i}` };
        all.push(Promise.resolve(handler.handleOp(o, { id: "x" }, socket)));
      }
    }
    await Promise.all(all);
    assertEquals(await count(db, "door = 1"), CEILING);
    assertEquals(
      warns.filter((w) => w.includes("refused at the door are kept")).length,
      1,
      warns.join(" | "),
    );
    let txs = 0;
    const spy = {
      ...db,
      transaction: ((a: never) => {
        txs++;
        return db.transaction(a);
      }) as typeof db.transaction,
    };
    _resetServerTsForTest(); // a restart counts what is kept
    const s2 = boot(spy, new Set(), { cells: ["other"] });
    const { socket } = recordingSocket();
    await s2.handler.handleOp(op("z-s1-0", "take", "y"), { id: "z" }, socket);
    txs = 0;
    for (let i = 1; i < 10; i++) {
      await s2.handler.handleOp(
        op(`z-s1-${i}`, "take", "y"),
        { id: "z" },
        socket,
      );
    }
    assertEquals(txs, 0, "a write past the ceiling");
    assertEquals(await count(db, "door = 1"), CEILING);
  } finally {
    close();
  }
});

Deno.test("ten users' writes to a quarantined cell are all recorded: fixed, restarted, a resend of the 4001st is refused", async () => {
  _resetServerTsForTest();
  const { db, close } = createTestDb();
  try {
    const items = new Set(Array.from({ length: 4001 }, (_, i) => `i${i}`));
    const q = boot(db, items, { quarantined: () => true });
    let n = 0;
    for (let u = 0; u < 11; u++) {
      const { socket } = recordingSocket();
      for (let i = 0; i < (u < 10 ? 400 : 1); i++, n++) {
        await q.handler.handleOp(op(`w${u}-s1-${n}`, "take", `i${n}`), {
          id: `u${u}`,
        }, socket);
      }
    }
    _resetServerTsForTest(); // onMigrate fixed, restarted
    const s2 = boot(db, items);
    const { socket: s, frames } = recordingSocket();
    await s2.handler.handleOp(op("w10-s1-4000", "take", "i4000"), {
      id: "u10",
    }, s);
    assertEquals(s2.applied, [], "applied after its author was told refused");
    assert(rejectionOf(frames, "w10-s1-4000"), "refused");
  } finally {
    close();
  }
});

Deno.test("a long-lived connection's share renews each window: its refusals stay recorded", async () => {
  _resetServerTsForTest();
  const { db, close } = createTestDb();
  try {
    await withClock(async (at) => {
      const items = new Set(["z"]);
      const q = boot(db, items, { quarantined: () => true });
      const { socket } = recordingSocket();
      for (let i = 0; i < BUDGET; i++) {
        await q.handler.handleOp(op(`a-s1-${i}`, "take", `i${i}`), {
          id: "a",
        }, socket);
      }
      at.t += tombstoneWindowMs(undefined) + HOUR; // same connection, later
      const Z = op("a-s1-z", "take", "z");
      await q.handler.handleOp(Z, { id: "a" }, socket);
      _resetServerTsForTest();
      const s2 = boot(db, items);
      const { socket: s, frames } = recordingSocket();
      await s2.handler.handleOp(Z, { id: "b" }, s);
      assertEquals(s2.applied, [], "applied after its author was told refused");
      assert(rejectionOf(frames, Z.id), "refused");
    });
  } finally {
    close();
  }
});

Deno.test("a flood of denied ops waits on the cell's lock only up to its share: an honest write is not held behind it", async () => {
  _resetServerTsForTest();
  const { db, close } = createTestDb();
  try {
    const flood = new Set<string>();
    let reads = 0; // the flood's reads under the lock before the write lands
    let landed = false;
    const spy = {
      ...db,
      query: ((sql: string, params?: unknown[]) => {
        if (
          !landed && sql.includes("FROM sync_compacted_ids WHERE id = ?") &&
          flood.has(String(params?.[0]))
        ) reads++;
        return db.query(sql, params);
      }) as typeof db.query,
      execute: ((sql: string, params?: unknown[]) => {
        if (sql.includes("INTO sync_ops") && params?.[0] === "w-s1-1") {
          landed = true;
        }
        return db.execute(sql, params);
      }) as typeof db.execute,
    };
    const { handler } = boot(spy, new Set(["y"]), {
      access: (user) => (user as { id?: string })?.id === "writer",
    });
    const { socket: f } = recordingSocket();
    const all: Promise<void>[] = [];
    for (let i = 0; i < 3 * BUDGET; i++) {
      flood.add(`f-s1-${i}`);
      all.push(Promise.resolve(handler.handleOp(
        op(`f-s1-${i}`, "take", "y"),
        { id: "f", user: { id: "reader" } },
        f,
      )));
    }
    const { socket: w, frames } = recordingSocket();
    await handler.handleOp(op("w-s1-1", "take", "y"), {
      id: "w",
      user: { id: "writer" },
    }, w);
    await Promise.all(all);
    assert(landed && frames.some((x) => x.t === "sync-ack"), "setup: written");
    assert(reads <= BUDGET, `${reads} flood refusals held the lock first`);
  } finally {
    close();
  }
});

Deno.test("a flood past its share cannot push an honest refusal out of memory", async () => {
  _resetServerTsForTest();
  const { db, close } = createTestDb();
  try {
    const reads: string[] = [];
    const spy = {
      ...db,
      query: ((sql: string, params?: unknown[]) => {
        if (sql.includes("r.id = ?")) reads.push(String(params?.[0]));
        return db.query(sql, params);
      }) as typeof db.query,
    };
    const { handler, applied } = boot(spy, new Set());
    const { socket } = recordingSocket();
    const R = op("r-s1-1", "take", "y"); // refused: no y
    await handler.handleOp(R, { id: "r" }, socket);
    const { socket: f } = recordingSocket();
    for (let i = 0; i < BUDGET + 5000; i++) {
      const o = { ...op(`f-s1-${i}`, "take", "y"), cell: "nope" };
      await handler.handleOp(o, { id: "f" }, f);
    }
    reads.length = 0;
    const { socket: s, frames } = recordingSocket();
    await handler.handleOp(R, { id: "r2" }, s);
    assertEquals(applied, []);
    assert(rejectionOf(frames, R.id), "refused");
    assertEquals(reads, [], "the honest refusal had left memory");
  } finally {
    close();
  }
});
