// tests/sync/queue-seen-marks.test.ts — the `seen` marks of the shared
// offline-queue document (browser-storage.ts): a tab's mark outlives its last
// queued op for a window (so a twin's late put-back cannot resurrect a
// refused call — twin-tab-refused-stays-refused.test.ts), and dead tabs'
// marks cannot grow the document without bound. Old documents (no `seenAt`,
// no `at`) stay readable.
import { assert, assertEquals } from "@std/assert";
import { createLocalStorageOpStorage } from "../../src/sync/browser-storage.ts";
import { createOpBuffer } from "../../src/sync/op-buffer.ts";
import type { SyncOp } from "../../src/sync/types.ts";

/** SEEN_MARK_TTL_MS and HELD_MARK_TTL_MS in browser-storage.ts (not
 *  exported). */
const TTL = 10 * 60_000;
const HELD_TTL = 7 * 24 * 60 * 60_000;
const KEY = "q:board";

type Doc = {
  ops: SyncOp[];
  seen?: Record<string, number>;
  seenAt?: Record<string, number>;
  at?: number;
  by?: string;
};

function shim(): {
  store: Map<string, string>;
  doc: () => Doc;
  /** The `storage` listener of each storage created after this call. */
  heard: ((e: { key: string; newValue: string | null }) => void)[];
} {
  const store = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
      key: (i: number) => [...store.keys()][i] ?? null,
      get length() {
        return store.size;
      },
    },
  });
  const heard: ((e: { key: string; newValue: string | null }) => void)[] = [];
  return { store, doc: () => JSON.parse(store.get(KEY)!), heard };
}

/** A storage whose `storage` listener is captured into `heard`. */
function tab(heard: ((e: { key: string; newValue: string | null }) => void)[]) {
  const g = globalThis as { addEventListener: unknown };
  const real = g.addEventListener;
  g.addEventListener = (type: string, f: never) =>
    type === "storage" && heard.push(f);
  try {
    return createLocalStorageOpStorage("q");
  } finally {
    g.addEventListener = real;
  }
}

function op(id: string): SyncOp {
  return {
    id,
    cell: "board",
    action: "add",
    payload: id,
    hlc: [1, 0, "c1"],
    confirmed: false,
  };
}

async function at<T>(ms: number, fn: () => Promise<T>): Promise<T> {
  const real = Date.now;
  Date.now = () => ms;
  try {
    return await fn();
  } finally {
    Date.now = real;
  }
}

Deno.test("queue marks: a tab's mark outlives its last op, then expires", async () => {
  const { doc, heard } = shim();
  const t0 = 1_000_000;
  const a = tab(heard);
  const b = tab(heard);
  await at(t0, async () => {
    await a.saveOp(op("x"));
    await a.pruneStale("board", "x"); // A's last op leaves on purpose
  });
  const [ta] = Object.keys(doc().seen!);
  assertEquals(doc().seenAt, { [ta!]: t0 }, "released, and when");
  await at(t0 + TTL, () => b.saveOp(op("y")));
  assert(ta! in doc().seen!, "still kept inside the window");
  await at(t0 + TTL + 1, () => b.saveOp(op("z")));
  assert(!(ta! in doc().seen!), "pruned by the first write after it");
  assertEquals(Object.keys(doc().seen!).length, 1, "B's own mark only");
  assertEquals(doc().seenAt, undefined, "B still queues — not released");
});

Deno.test("queue marks: an old document is read as before, and the cap bounds the marks", async () => {
  const { store, doc, heard } = shim();
  // Written by a build without `seenAt`/`at`: 300 marks, none released.
  const seen: Record<string, number> = {};
  for (let i = 0; i < 300; i++) seen[`old${i}`] = 1;
  store.set(KEY, JSON.stringify({ ops: [op("o")], seen }));
  const s = tab(heard);
  assertEquals((await s.loadOps("board")).map((o) => o.id), ["o"]);
  await s.saveOp(op("n"));
  const marks = Object.keys(doc().seen!);
  assertEquals(marks.length, 256, "capped");
  assert(marks.some((t) => !t.startsWith("old")), "the writer's own is kept");
  assert(!marks.includes("old0") && marks.includes("old299"), "oldest first");
  // What an older build reads is unchanged: ops, and numeric marks.
  assertEquals(doc().ops.map((o) => o.id), ["o", "n"]);
  assert(Object.values(doc().seen!).every((n) => typeof n === "number"));
});

Deno.test("queue marks: a write heard later than the window is never put back", async () => {
  for (const [late, want] of [[false, ["y", "x"]], [true, ["y"]]] as const) {
    const { store, heard } = shim();
    const b = tab(heard);
    await b.saveOp(op("y"));
    // Tab A's write that queued x — B's own (stale) write has since replaced
    // it, without x and without A's mark.
    const theirs = {
      ops: [op("x")],
      seen: { tabA: 1 },
      by: "tabA",
      q: ["x"],
      at: Date.now() - (late ? TTL + 1 : 0),
      atBy: "tabA",
    };
    for (const f of heard) f({ key: KEY, newValue: JSON.stringify(theirs) });
    const ops = JSON.parse(store.get(KEY)!).ops as SyncOp[];
    assertEquals(ops.map((o) => o.id), [...want], late ? "late" : "in time");
  }
});

Deno.test("queue marks: an older build's write that carries a new build's old time is not read as late", async () => {
  const { store, heard } = shim();
  const b = tab(heard);
  await b.saveOp(op("y"));
  // Written by an older build's tab: no `at` of its own, but it carried the
  // `at` (and `atBy`) of the last new-build write it read, long ago.
  const theirs = {
    ops: [op("x")],
    seen: { old: 1 },
    by: "old",
    q: ["x"],
    at: Date.now() - TTL - 1,
    atBy: "tabN",
  };
  for (const f of heard) f({ key: KEY, newValue: JSON.stringify(theirs) });
  const ops = JSON.parse(store.get(KEY)!).ops as SyncOp[];
  assertEquals(ops.map((o) => o.id), ["y", "x"], "put back: the write is new");
});

Deno.test("queue marks: past the cap, dead tabs' marks go before a fresh released one", async () => {
  const { store, doc, heard } = shim();
  // Tabs that closed with ops queued: their last marks were never released.
  const seen: Record<string, number> = {};
  for (let i = 0; i < 256; i++) seen[`dead${i}`] = 1;
  store.set(KEY, JSON.stringify({ ops: [], seen }));
  const a = tab(heard);
  const b = tab(heard);
  await a.saveOp(op("x"));
  await a.pruneStale("board", "x"); // A's mark released: kept for the window
  const [ta] = Object.keys(doc().seenAt!);
  await b.saveOp(op("y"));
  const marks = Object.keys(doc().seen!);
  assertEquals(marks.length, 256, "capped");
  assert(marks.includes(ta!), "the fresh released mark is kept");
  assert(marks.some((t) => t !== ta && !t.startsWith("dead")), "B's own");
});

Deno.test("queue marks: a dead tab's mark that was never released ages out", async () => {
  const { store, doc, heard } = shim();
  store.set(KEY, JSON.stringify({ ops: [], seen: { dead: 1 } }));
  const b = tab(heard);
  const t0 = 1_000_000;
  await at(t0, () => b.saveOp(op("y"))); // first seen now
  await at(t0 + HELD_TTL, () => b.saveOp(op("z")));
  assert(Object.hasOwn(doc().seen!, "dead"), "kept while its tab may live");
  await at(t0 + HELD_TTL + 1, () => b.saveOp(op("w")));
  assert(!Object.hasOwn(doc().seen!, "dead"), "pruned after it");
});

Deno.test("queue marks: an older build's tab still writing keeps its mark", async () => {
  const { store, doc, heard } = shim();
  const t0 = 1_000_000;
  const b = tab(heard);
  // The older build's tab "old" queues ops and writes, carrying the times a
  // new-build tab gave its mark when it first saw it — never its own.
  const oldWrite = (seenOld: number, ops: SyncOp[]) => {
    const d = JSON.parse(store.get(KEY) ?? `{"ops":[]}`);
    d.ops = ops;
    d.seen = { ...d.seen, old: seenOld };
    d.by = "old";
    store.set(KEY, JSON.stringify(d));
  };
  oldWrite(1, [op("o1")]);
  await at(t0, () => b.saveOp(op("y"))); // first seen: t0
  oldWrite(2, [...doc().ops, op("o2")]); // still at work, near the end of it
  await at(t0 + HELD_TTL + 5, () => b.saveOp(op("z")));
  assert(Object.hasOwn(doc().seen!, "old"), "its write refreshed it");
});

// ── A tab whose own mark is gone ───────────────────────────────────────────
// Without its mark a tab cannot tell an op of its own a twin took out on
// purpose from one lost to a stale write. When the mark may have been PRUNED
// (aged out while the tab was away, or crowded out by the cap), the tab does
// not put such ops back: it drops them, and says so (`onDrop`, "expired").

/** A's buffer, with the drops it reports. */
function owner(heard: Parameters<typeof tab>[0]) {
  const drops: [string, string][] = [];
  const buf = createOpBuffer(tab(heard), {
    onDrop: (o, reason) => drops.push([o.id, reason]),
  });
  return { buf, drops };
}
const pending = async (b: ReturnType<typeof owner>["buf"]) =>
  (await b.getUnconfirmed("board")).map((o) => o.id);

Deno.test("queue marks: a tab away past the held window does not put back an op a twin took out, and reports it", async () => {
  const { heard } = shim();
  const t0 = 1_000_000;
  const a = owner(heard);
  await at(t0, async () => {
    await a.buf.add(op("x"));
    await a.buf.add(op("x2"));
  });
  // A sleeps. A week later a twin takes x out on purpose (it evicted or
  // dropped it — the app was told); its write prunes A's aged mark.
  const b = tab(heard);
  await at(t0 + HELD_TTL + 1, () => b.pruneStale("board", "x"));
  // A wakes.
  const got = await at(t0 + HELD_TTL + 2, () => pending(a.buf));
  assertEquals(got, ["x2"], "x is not put back; x2, still queued, stays");
  assertEquals(a.drops, [["x", "expired"]], "and the app hears it");
});

Deno.test("queue marks: a tab whose mark was crowded out by the cap does not put back an op a twin took out", async () => {
  const { store, doc, heard } = shim();
  const a = owner(heard);
  await a.buf.add(op("x"));
  await a.buf.add(op("x2"));
  // 256 tabs write after A: A's mark is the oldest held one.
  const d = doc() as Doc & { heldAt: Record<string, number> };
  for (let i = 0; i < 256; i++) {
    d.seen![`t${i}`] = 1;
    d.heldAt[`t${i}`] = Date.now() + 1;
  }
  store.set(KEY, JSON.stringify(d));
  const b = tab(heard);
  await b.pruneStale("board", "x"); // on purpose; its write caps A's mark
  assert(!Object.hasOwn(doc().seen!, Object.keys(d.seen!)[0]!), "capped");
  assertEquals(await pending(a.buf), ["x2"]);
  assertEquals(a.drops, [["x", "expired"]]);
});

Deno.test("queue marks: a tab whose mark is intact still puts back an op a stale write lost", async () => {
  const { store, doc, heard } = shim();
  const a = owner(heard);
  await a.buf.add(op("x"));
  const before = store.get(KEY)!; // a twin reads here…
  await a.buf.add(op("x2"));
  store.set(KEY, before); // …and writes from it: x2 lost, A's mark is 1
  assertEquals(await pending(a.buf), ["x", "x2"], "put back");
  assertEquals(a.drops, []);
  assertEquals(doc().ops.map((o) => o.id), ["x", "x2"]);
});

Deno.test("queue marks: a twin does not put back ops whose owner's mark a later cap eviction may have dropped", async () => {
  for (const [capped, want] of [[false, ["y", "x"]], [true, ["y"]]] as const) {
    const { store, heard } = shim();
    const b = tab(heard);
    await b.saveOp(op("y"));
    const now = Date.now();
    if (capped) {
      const d = JSON.parse(store.get(KEY)!);
      d.capped = now + 1; // after tabA's write below
      store.set(KEY, JSON.stringify(d));
    }
    const theirs = {
      ops: [op("x")],
      seen: { tabA: 1 },
      by: "tabA",
      q: ["x"],
      at: now,
      atBy: "tabA",
    };
    for (const f of heard) f({ key: KEY, newValue: JSON.stringify(theirs) });
    const ops = JSON.parse(store.get(KEY)!).ops as SyncOp[];
    assertEquals(ops.map((o) => o.id), [...want], capped ? "capped" : "not");
  }
});

Deno.test("queue marks: a tab's first op lost to a twin's write from before it is put back", async () => {
  const { store, heard } = shim();
  const a = owner(heard);
  await a.buf.add(op("x"));
  store.set(KEY, JSON.stringify({ ops: [op("w")], by: "twin" })); // no mark
  assertEquals(await pending(a.buf), ["w", "x"], "recent: not pruned, lost");
  assertEquals(a.drops, []);
});
