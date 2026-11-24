// tests/sync/shared-queue-rollout.test.ts — the IndexedDB queue beside the
// localStorage one: during a deploy, tabs of the older build (localStorage
// queue) and of this one (IndexedDB) share an app; after a rollback the older
// build reads only localStorage. No op is lost, none comes back, none is held
// twice in one queue — and where IndexedDB is missing, the localStorage queue
// runs, said once.
//
// "The older build" is each RELEASED queue, as it shipped (tests/sync/
// fixtures: 1.0.12, which writes no `by` and no `seen`, and 1.0.27, which
// deletes a tab's mark when its last op leaves) — and this build's own
// localStorage fallback. Today's localStorage queue alone hid two losses.
import { assert, assertEquals, assertRejects } from "@std/assert";
import { fakeIndexedDB, withIndexedDB } from "./_fake-idb.ts";
import { tabViews } from "./_tab-views.ts";
import { createSyncOpStorage } from "../../src/sync/idb-storage.ts";
import { createLocalStorageOpStorage } from "../../src/sync/browser-storage.ts";
import { createLocalStorageOpStorage as released1027 } from "./fixtures/browser-storage-1.0.27.ts";
import { createLocalStorageOpStorage as released1012 } from "./fixtures/browser-storage-1.0.12.ts";
import type { OpBufferStorage } from "../../src/sync/op-buffer.ts";
import type { SyncOp } from "../../src/sync/types.ts";

const OLDER: [string, (prefix: string) => OpBufferStorage][] = [
  ["released 1.0.12", released1012],
  ["released 1.0.27", released1027],
  ["this build's fallback", createLocalStorageOpStorage],
];
/** One case per older build. */
function rollout(
  name: string,
  fn: (older: (prefix: string) => OpBufferStorage) => Promise<void>,
) {
  for (const [build, older] of OLDER) {
    // aio-ok: every `fn` passed to rollout() asserts its own case
    Deno.test(`rollout (${build}): ${name}`, () => fn(older));
  }
}

/** One origin's localStorage, every tab seeing every write at once: what is
 *  checked here is the hand-over between the two stores, not staleness. */
function sharedLocalStorage(): Map<string, string> {
  const store = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, String(v)),
      removeItem: (k: string) => void store.delete(k),
      key: (i: number) => [...store.keys()][i] ?? null,
      get length() {
        return store.size;
      },
    },
  });
  return store;
}

const op = (id: string): SyncOp => ({
  id,
  cell: "c",
  action: "add",
  payload: id,
  hlc: [1, 0, "p"],
  confirmed: false,
});
const ids = async (s: OpBufferStorage) =>
  (await s.loadOps("c")).map((o) => o.id).sort();

rollout(
  "an older build's queue is imported once, however many tabs open",
  async (older) => {
    sharedLocalStorage();
    using _ = withIndexedDB(fakeIndexedDB());
    const old = older("q");
    await old.saveOp(op("a1"));
    await old.saveOp(op("a2"));
    const [n1, n2] = [createSyncOpStorage("q"), createSyncOpStorage("q")];
    const [r1, r2] = await Promise.all([n1.loadOps("c"), n2.loadOps("c")]);
    assertEquals(r1.map((o) => o.id), ["a1", "a2"]);
    assertEquals(r2.map((o) => o.id), ["a1", "a2"]);
    assertEquals(await ids(createSyncOpStorage("q")), ["a1", "a2"]);
  },
);

rollout(
  "an op an older tab queues during the deploy is imported, and once sent it stays gone in both",
  async (older) => {
    sharedLocalStorage();
    using _ = withIndexedDB(fakeIndexedDB());
    const n = createSyncOpStorage("q");
    const old = older("q");
    await n.saveOp(op("n1"));
    await old.saveOp(op("y"));
    assertEquals(await ids(n), ["n1", "y"]);
    await n.confirmOp("c", "y"); // the new tab sent it; its ack
    await n.pruneConfirmed("c");
    assertEquals(await ids(old), ["n1"], "the older tab lets it go");
    await old.saveOp(op("z")); // …and its next write does not bring y back
    assertEquals(await ids(n), ["n1", "z"]);
    assertEquals(await ids(old), ["n1", "z"]);
  },
);

rollout(
  "an op the older build sent stays queued here until this tab's own answer for it",
  async (older) => {
    sharedLocalStorage();
    using _ = withIndexedDB(fakeIndexedDB());
    const old = older("q");
    const n = createSyncOpStorage("q");
    await old.saveOp(op("b1"));
    assertEquals(await ids(n), ["b1"], "imported");
    await old.confirmOp("c", "b1"); // the older tab sent it; its ack
    await old.pruneConfirmed("c");
    // Not inferred from the older document: a resend is deduplicated by id.
    assertEquals(await ids(n), ["b1"], "kept until this tab's own ack");
    await n.confirmOp("c", "b1"); // the server's re-ack of the resend
    await n.pruneConfirmed("c");
    await old.saveOp(op("z")); // an older write that may still list it
    assertEquals(await ids(n), ["z"], "never imported again");
  },
);

rollout(
  "an op the older build refused stays queued here until refused here, then never comes back",
  async (older) => {
    sharedLocalStorage();
    using _ = withIndexedDB(fakeIndexedDB());
    const old = older("q");
    const n = createSyncOpStorage("q");
    await old.saveOp(op("b1"));
    assertEquals(await ids(n), ["b1"], "imported");
    await old.pruneStale("c", "b1"); // refused there
    assertEquals(await ids(n), ["b1"], "kept: the server refuses it again");
    await n.pruneStale("c", "b1"); // …refused here
    await n.saveOp(op("n1"));
    assertEquals(await ids(n), ["n1"]);
    assertEquals(await ids(old), ["n1"], "and no copy writes it back");
  },
);

rollout(
  "upgraded while offline: what the older build queued survives this build's first writes",
  async (older) => {
    sharedLocalStorage();
    using _ = withIndexedDB(fakeIndexedDB());
    const old = older("q");
    await old.saveOp(op("a1")); // queued offline by the older build
    await old.saveOp(op("a2"));
    const n = createSyncOpStorage("q"); // the page reloads into this build
    await n.saveOp(op("n1"));
    assertEquals(await ids(n), ["a1", "a2", "n1"]);
    assertEquals(await ids(createSyncOpStorage("q")), ["a1", "a2", "n1"]);
    assertEquals(await ids(older("q")), ["a1", "a2", "n1"], "the copy too");
  },
);

Deno.test("rollout: a removed op an older tab's stale write still lists is not imported again", async () => {
  const store = sharedLocalStorage();
  using _ = withIndexedDB(fakeIndexedDB());
  const n = createSyncOpStorage("q");
  await n.saveOp(op("x"));
  const stale = store.get("q:c")!; // an older tab's view: x queued
  await n.pruneStale("c", "x"); // on purpose
  const doc = JSON.parse(stale);
  store.set("q:c", JSON.stringify({ ...doc, by: "oldtab" })); // its rewrite
  assertEquals(await ids(n), []);
});

rollout(
  "after a rollback the older build sends what the new one queued, and nothing it sent",
  async (older) => {
    sharedLocalStorage();
    using _ = withIndexedDB(fakeIndexedDB());
    const n = createSyncOpStorage("q");
    await n.saveOp(op("sent"));
    await n.saveOp(op("unsent"));
    await n.confirmOp("c", "sent");
    await n.pruneConfirmed("c");
    await n.saveSnapshot("c", { state: { k: 1 }, hlc: [2, 0, "s"] });
    const back = older("q"); // the older build
    assertEquals(await ids(back), ["unsent"]);
    assertEquals((await back.loadSnapshot("c"))?.state, { k: 1 });
  },
);

rollout(
  "an op this build queued that an older tab sent stays queued here until this tab's answer",
  async (older) => {
    sharedLocalStorage();
    using _ = withIndexedDB(fakeIndexedDB());
    const n = createSyncOpStorage("q");
    const old = older("q");
    await n.saveOp(op("z"));
    await n.saveOp(op("w"));
    assertEquals(await ids(old), ["w", "z"]);
    await old.confirmOp("c", "z"); // the older tab flushed the shared queue
    await old.pruneConfirmed("c");
    assertEquals(await ids(n), ["w", "z"], "the copy is never read back");
  },
);

rollout(
  "rolled back and forward again: what the older build queued is imported, what this build held stays until answered",
  async (older) => {
    sharedLocalStorage();
    using _ = withIndexedDB(fakeIndexedDB());
    await createSyncOpStorage("q").saveOp(op("z"));
    const back = older("q"); // the rollback
    await back.saveOp(op("y"));
    await back.confirmOp("c", "z");
    await back.pruneConfirmed("c");
    const again = createSyncOpStorage("q"); // and forward again
    assertEquals(await ids(again), ["y", "z"]);
  },
);

Deno.test("fallback: without IndexedDB the localStorage queue runs, and that is said once", async () => {
  sharedLocalStorage();
  const said: string[] = [];
  const warn = console.warn;
  console.warn = (...a: unknown[]) => void said.push(a.join(" "));
  try {
    const prefix = `fb-${crypto.randomUUID()}`;
    using _ = withIndexedDB(undefined);
    const a = createSyncOpStorage(prefix);
    const b = createSyncOpStorage(prefix);
    await a.saveOp(op("a1"));
    assertEquals(await ids(b), ["a1"]);
    assertEquals(
      said.filter((s) => s.includes("not IndexedDB")).length,
      1,
      said.join("\n"),
    );
  } finally {
    console.warn = warn;
  }
});

Deno.test("fallback: an IndexedDB that refuses to open falls back too, said", async () => {
  sharedLocalStorage();
  const said: string[] = [];
  const warn = console.warn;
  console.warn = (...a: unknown[]) => void said.push(a.join(" "));
  try {
    const prefix = `fb-${crypto.randomUUID()}`;
    using _ = withIndexedDB(fakeIndexedDB({ refuseOpen: true }));
    const a = createSyncOpStorage(prefix);
    await a.saveOp(op("a1"));
    assertEquals(await ids(a), ["a1"]);
    assert(
      said.some((s) => s.includes("not IndexedDB") && s.includes("refused")),
      said.join(),
    );
  } finally {
    console.warn = warn;
  }
});

Deno.test("a refused IndexedDB write rejects the call, and the older build's copy never shows it", async () => {
  const store = sharedLocalStorage();
  const opts = { failCommits: false };
  using _ = withIndexedDB(fakeIndexedDB(opts));
  const errors: string[] = [];
  const error = console.error;
  console.error = (...a: unknown[]) => void errors.push(a.join(" "));
  try {
    const n = createSyncOpStorage("q");
    await n.saveOp(op("a1"));
    opts.failCommits = true;
    await assertRejects(() => n.saveOp(op("a2")));
    await assertRejects(() => n.saveOp(op("a3")));
    const legacy = JSON.parse(store.get("q:c")!) as { ops: SyncOp[] };
    assertEquals(legacy.ops.map((o) => o.id), ["a1"], "the older build's copy");
    opts.failCommits = false;
    assertEquals(await ids(n), ["a1"]);
    assertEquals(
      errors.filter((e) => e.includes("IndexedDB failed")).length,
      1,
      "said once",
    );
  } finally {
    console.error = error;
  }
});

Deno.test("a copy for older builds that localStorage refuses is said once; the queue is unaffected", async () => {
  sharedLocalStorage();
  const ls = globalThis.localStorage as { setItem: unknown };
  ls.setItem = () => {
    throw new DOMException("full", "QuotaExceededError");
  };
  using _ = withIndexedDB(fakeIndexedDB());
  const said: string[] = [];
  const warn = console.warn;
  console.warn = (...a: unknown[]) => void said.push(a.join(" "));
  try {
    const n = createSyncOpStorage("q");
    await n.saveOp(op("a1"));
    await n.saveOp(op("a2"));
    assertEquals(await ids(n), ["a1", "a2"]);
    assertEquals(
      said.filter((s) => s.includes("not copied for older builds")).length,
      1,
      said.join("\n"),
    );
  } finally {
    console.warn = warn;
  }
});

Deno.test("an unreadable older-build queue is said once and kept aside", async () => {
  const store = sharedLocalStorage();
  using _ = withIndexedDB(fakeIndexedDB());
  store.set("q:c", "{not json");
  const errors: string[] = [];
  const error = console.error;
  console.error = (...a: unknown[]) => void errors.push(a.join(" "));
  try {
    const n = createSyncOpStorage("q");
    assertEquals(await ids(n), []);
    assertEquals(await ids(n), []);
    assertEquals(errors.filter((e) => e.includes("unreadable")).length, 1);
    assertEquals(store.get("q:c.corrupt"), "{not json");
  } finally {
    console.error = error;
  }
});

/** Catch what `console[level]` says during `fn`. */
async function said(
  level: "warn" | "error",
  fn: () => Promise<void>,
): Promise<string[]> {
  const out: string[] = [];
  const was = console[level];
  console[level] = (...a: unknown[]) => void out.push(a.join(" "));
  try {
    await fn();
  } finally {
    console[level] = was;
  }
  return out;
}

rollout(
  "an older tab's write a stale copy overwrote before this tab read it is still imported",
  async (older) => {
    const store = sharedLocalStorage();
    using _ = withIndexedDB(fakeIndexedDB());
    const prefix = `ev-${crypto.randomUUID()}`;
    const k = `${prefix}:c`;
    const n = createSyncOpStorage(prefix);
    try {
      await n.saveOp(op("n1"));
      const copy = store.get(k)!; // another new tab's view, missing what follows
      // The older tab reads that copy, queues y, and closes: it is written
      // under a key of its own here so that no listener of that tab is left
      // to put y back (a closed tab has none).
      const gone = `gone-${crypto.randomUUID()}`;
      store.set(`${gone}:c`, copy);
      await older(gone).saveOp(op("y"));
      const ev = Object.assign(new Event("storage"), {
        key: k,
        newValue: store.get(`${gone}:c`)!,
      });
      store.set(k, copy); // the other tab's stale copy lands first
      globalThis.dispatchEvent(ev); // …and this tab hears the older write
      assertEquals(await ids(n), ["n1", "y"]);
      await ids(n); // after the copy that import started
      assertEquals(JSON.parse(store.get(k)!).ops.length, 2, "copied back");
    } finally {
      n.dispose?.();
    }
  },
);

// The last review of the inference rules found three ways to lose an op or
// report it twice (the third: shared-queue-imported-refusal.test.ts). With
// import-only they cannot happen: nothing in the queue is ever taken out
// because of what a localStorage document lists, or does not.
rollout(
  "an IndexedDB tab whose localStorage view lags never drops an op it or another tab imported",
  async (older) => {
    const store = sharedLocalStorage();
    using _ = withIndexedDB(fakeIndexedDB());
    const prefix = `lag-${crypto.randomUUID()}`;
    const k = `${prefix}:c`;
    const n1 = createSyncOpStorage(prefix);
    const n2 = createSyncOpStorage(prefix);
    try {
      // The older tab writes under a key of its own; its texts are put at
      // this queue's key by hand — as each new tab's view shows it.
      const own = `own-${crypto.randomUUID()}`;
      const old = older(own);
      await old.saveOp(op("x"));
      const w0 = store.get(`${own}:c`)!; // before y
      await old.saveOp(op("y"));
      const w1 = store.get(`${own}:c`)!;
      store.set(k, w1);
      heard(k, w1);
      assertEquals(await ids(n1), ["x", "y"], "n1 imports both");
      // n2's view still shows the older tab's write from before y: a lag,
      // not a removal.
      store.set(k, w0);
      await n2.saveOp(op("m"));
      assertEquals(await ids(n2), ["m", "x", "y"]);
      assertEquals(await ids(n1), ["m", "x", "y"]);
    } finally {
      n1.dispose?.();
      n2.dispose?.();
    }
  },
);

rollout(
  "an older tab's op stays imported though a later write built on a stale copy leaves it out",
  async (older) => {
    const v = tabViews();
    using _ = withIndexedDB(fakeIndexedDB());
    const prefix = `stale-${crypto.randomUUID()}`;
    // This tab's view first: it reads localStorage inside IndexedDB
    // callbacks, which `tabViews` serves from the first view opened.
    const n = v.open(prefix, false, createSyncOpStorage);
    await n.s.saveOp(op("n1"));
    const a = v.open(prefix, false, older); // an older tab: sees n1
    const b = v.open(prefix, false, older); // another: sees n1, no more
    await a.s.saveOp(op("y")); // A queues y…
    v.kill(a.idx); // …and closes: nobody will put y back
    await b.s.saveOp(op("z")); // B's write from its stale read: no y
    // This tab hears both writes only now, the key already holding B's.
    v.deliver(n.idx);
    assertEquals(await ids(n.s), ["n1", "y", "z"], "y imported, and z");
    await b.s.saveOp(op("z2")); // B again, still without y
    v.deliver(n.idx);
    assertEquals(await ids(n.s), ["n1", "y", "z", "z2"], "y stays");
    await n.s.saveOp(op("n2")); // the next copy lists y again
    v.deliver(b.idx);
    assertEquals(await ids(b.s), ["n1", "n2", "y", "z", "z2"], "copied back");
  },
);

Deno.test("a lost IndexedDB connection is reopened, said once", async () => {
  sharedLocalStorage();
  const fake = fakeIndexedDB();
  using _ = withIndexedDB(fake);
  const prefix = `lost-${crypto.randomUUID()}`;
  const n = createSyncOpStorage(prefix);
  const warns = await said("warn", async () => {
    await n.saveOp(op("a1"));
    fake.loseConnections();
    await n.saveOp(op("a2"));
    fake.versionChange(); // a newer schema elsewhere: this tab lets go
    await n.saveOp(op("a3"));
    assertEquals(await ids(n), ["a1", "a2", "a3"]);
  });
  assertEquals(
    warns.filter((w) => w.includes("IndexedDB reopened")).length,
    1,
    warns.join("\n"),
  );
  n.dispose?.();
});

Deno.test("a lost IndexedDB connection that will not reopen falls back to localStorage for the page load, said", async () => {
  sharedLocalStorage();
  const opts = { refuseOpen: false };
  const fake = fakeIndexedDB(opts);
  using _ = withIndexedDB(fake);
  const prefix = `lost-${crypto.randomUUID()}`;
  const n = createSyncOpStorage(prefix);
  const warns = await said("warn", async () => {
    await n.saveOp(op("a1"));
    opts.refuseOpen = true;
    fake.loseConnections();
    await n.saveOp(op("a2"));
    assertEquals(await ids(n), ["a1", "a2"]);
  });
  assert(
    warns.some((w) => w.includes("not IndexedDB") && w.includes("lost")),
    warns.join("\n"),
  );
  n.dispose?.();
});

Deno.test("past 1024 removals, an older tab's stale write brings none of them back", async () => {
  const store = sharedLocalStorage();
  using _ = withIndexedDB(fakeIndexedDB());
  const many = Array.from({ length: 1100 }, (_, i) => op(`o${i}`));
  const stale = JSON.stringify({ ops: many, by: "old", seen: { old: 1 } });
  store.set("q:c", stale); // an older tab queued them
  const n = createSyncOpStorage("q");
  assertEquals((await n.loadOps("c")).length, 1100);
  for (const o of many) await n.confirmOp("c", o.id); // this tab sent them
  await n.pruneConfirmed("c");
  await n.saveOp(op("mine"));
  await n.pruneStale("c", "mine");
  store.set("q:c", stale); // its write from a read before any of that
  assertEquals(await ids(n), []);
});

Deno.test("dispose lets go of the storage listener (and the connection)", async () => {
  const store = sharedLocalStorage();
  using _ = withIndexedDB(fakeIndexedDB());
  const prefix = `dis-${crypto.randomUUID()}`;
  const k = `${prefix}:c`;
  const n = createSyncOpStorage(prefix);
  await n.saveOp(op("n1"));
  n.dispose?.();
  const heard = { ops: [op("n1"), op("y")], by: "old", seen: { old: 1 } };
  globalThis.dispatchEvent(
    Object.assign(new Event("storage"), {
      key: k,
      newValue: JSON.stringify(heard),
    }),
  );
  const again = createSyncOpStorage(prefix);
  assertEquals(
    await ids(again),
    ["n1"],
    `heard after dispose: ${store.get(k)}`,
  );
  again.dispose?.();
});

/** The `storage` event of a write of `key` that held `newValue`. */
const heard = (key: string, newValue: string) =>
  globalThis.dispatchEvent(
    Object.assign(new Event("storage"), { key, newValue }),
  );

rollout(
  "every op a heard write listed is imported, though a later write took it out: sent again, answered by id",
  async (older) => {
    const store = sharedLocalStorage();
    using _ = withIndexedDB(fakeIndexedDB());
    const prefix = `late-${crypto.randomUUID()}`;
    const k = `${prefix}:c`;
    const n = createSyncOpStorage(prefix);
    try {
      assertEquals(await ids(n), []);
      // The older tab writes under a key of its own (no listener of its own
      // hears the events below); its texts are then put at this queue's key.
      const own = `own-${crypto.randomUUID()}`;
      const old = older(own);
      await old.saveOp(op("b1")); // W1: queued…
      const w1 = store.get(`${own}:c`)!;
      await old.pruneStale("c", "b1"); // W2: …refused, taken out
      const w2 = store.get(`${own}:c`)!;
      store.set(k, w2); // both written before this tab hears either
      heard(k, w1);
      heard(k, w2);
      // Imported: sent again, the server refuses it again, and the app is
      // told (shared-queue-imported-refusal.test.ts).
      assertEquals(await ids(n), ["b1"]);
      await ids(n); // after the copy that import started
      assertEquals(JSON.parse(store.get(k)!).ops.length, 1, "copied back");
    } finally {
      n.dispose?.();
    }
  },
);

Deno.test("a call after dispose rejects; nothing is reopened", async () => {
  sharedLocalStorage();
  const fake = fakeIndexedDB();
  using _ = withIndexedDB(fake);
  const n = createSyncOpStorage(`dis-${crypto.randomUUID()}`);
  const warns = await said("warn", async () => {
    await n.saveOp(op("a1"));
    n.dispose?.();
    const opened = fake.stats.opened;
    await assertRejects(() => n.saveOp(op("a2")));
    assertEquals(fake.stats.opened, opened, "no connection reopened");
  });
  assert(!warns.some((w) => w.includes("reopened")), warns.join("\n"));
});

Deno.test("falling back to localStorage after a lost connection starts from the committed queue, not the last copy", async () => {
  const store = sharedLocalStorage();
  const ls = globalThis.localStorage as { setItem(k: string, v: string): void };
  const set = ls.setItem;
  const opts = { refuseOpen: false };
  const fake = fakeIndexedDB(opts);
  using _ = withIndexedDB(fake);
  const prefix = `ho-${crypto.randomUUID()}`;
  const n = createSyncOpStorage(prefix);
  await said("warn", async () => {
    await n.saveOp(op("a1")); // committed, and copied
    ls.setItem = () => {
      throw new DOMException("full", "QuotaExceededError");
    };
    await n.saveOp(op("a2")); // committed, its copy refused
    await n.confirmOp("c", "a1"); // committed, its copy refused
    ls.setItem = set;
    const copied = JSON.parse(store.get(`${prefix}:c`)!) as { ops: SyncOp[] };
    assertEquals(copied.ops.map((o) => [o.id, o.confirmed]), [["a1", false]]);
    opts.refuseOpen = true;
    fake.loseConnections();
    const ops = await n.loadOps("c"); // the localStorage queue now
    assertEquals(ops.map((o) => [o.id, o.confirmed]), [
      ["a1", true],
      ["a2", false],
    ]);
  });
  n.dispose?.();
});

Deno.test("an imported op that left is remembered for IMPORTED_KEEP_MS (7 days), then forgotten", async () => {
  const store = sharedLocalStorage();
  using _ = withIndexedDB(fakeIndexedDB());
  const realNow = Date.now;
  let now = realNow();
  Date.now = () => now;
  const prefix = `age-${crypto.randomUUID()}`;
  const k = `${prefix}:c`;
  const n = createSyncOpStorage(prefix);
  try {
    const stale = JSON.stringify({ ops: [op("y")], by: "old", q: ["y"] });
    store.set(k, stale); // an older tab queued y
    assertEquals(await ids(n), ["y"]);
    await n.pruneStale("c", "y"); // y left
    store.set(k, stale); // the older tab's stale write lists it again
    assertEquals(await ids(n), [], "remembered: not imported again");
    now += 7 * 24 * 3600_000 + 1; // idb-storage.ts IMPORTED_KEEP_MS
    await n.saveOp(op("z"));
    await n.pruneStale("c", "z"); // a later removal ages the entry out
    store.set(k, stale);
    assertEquals(await ids(n), ["y"], "forgotten: the record stays bounded");
  } finally {
    Date.now = realNow;
    n.dispose?.();
  }
});
