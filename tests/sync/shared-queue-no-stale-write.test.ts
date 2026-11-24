// tests/sync/shared-queue-no-stale-write.test.ts — no write of the offline
// queue tabs share is based on a stale read, so what the localStorage queue
// could only repair after the fact cannot happen at all.
//
// Each case is a sequence the localStorage queue (browser-storage.ts) got
// wrong even with its `seen`/`holds` repairs — its named limits — run against
// the queue the browser uses (idb-storage.ts) on an IndexedDB that keeps the
// two guarantees the property rests on (_fake-idb.ts). The tabs' localStorage
// views still lag each other (_tab-views.ts): the queue no longer reads them.
import { assertEquals } from "@std/assert";
import { tabViews } from "./_tab-views.ts";
import { fakeIndexedDB, withIndexedDB } from "./_fake-idb.ts";
import { createSyncOpStorage } from "../../src/sync/idb-storage.ts";
import type { OpBufferStorage } from "../../src/sync/op-buffer.ts";
import type { SyncOp } from "../../src/sync/types.ts";

const make: (prefix: string) => OpBufferStorage = createSyncOpStorage;

const op = (id: string): SyncOp => ({
  id,
  cell: "c",
  action: "add",
  payload: id,
  hlc: [1, 0, "p"],
  confirmed: false,
  _clientTs: Date.now(),
});
const ids = async (s: OpBufferStorage) =>
  (await s.loadOps("c")).map((o) => o.id).sort();

/** A queues x; W, having read it, takes it out on purpose; S, writing from a
 *  read older than A's first write, queues y. */
async function removedThenOverwritten() {
  const v = tabViews();
  const a = v.open("q", false, make);
  const w = v.open("q", false, make);
  const s = v.open("q", false, make);
  await a.s.saveOp(op("x"));
  v.deliver(w.idx);
  await w.s.pruneStale("c", "x"); // on purpose
  await s.s.saveOp(op("y"));
  return { v, a };
}

Deno.test("shared queue: a tab reading ahead of a removal it has not heard never sees the removed op (the send window)", async () => {
  using _ = withIndexedDB(fakeIndexedDB());
  const { v, a } = await removedThenOverwritten();
  v.deliver(a.idx, true); // its view moves on; the events are still to come
  assertEquals(await ids(a.s), ["y"], "what A would send now");
  v.deliver(a.idx);
  assertEquals(await ids(a.s), ["y"]);
});

Deno.test("shared queue: a tab that never hears a removal (back/forward cache) never brings the op back", async () => {
  using _ = withIndexedDB(fakeIndexedDB());
  const { v, a } = await removedThenOverwritten();
  v.deliver(a.idx, true); // restored: a current view, and no events, ever
  await a.s.saveOp(op("z"));
  assertEquals(await ids(a.s), ["y", "z"], "A's queue");
  assertEquals(await ids(v.open("q", false, make).s), ["y", "z"], "shared");
});

Deno.test("shared queue: no op is dropped as expired — a tab away for days still has its queued op, in every tab", async () => {
  using _ = withIndexedDB(fakeIndexedDB());
  const real = Date.now;
  try {
    const v = tabViews();
    const a = v.open("q", false, make);
    const s = v.open("q", false, make); // its view is from before A's op
    const b = v.open("q", false, make);
    await a.s.saveOp(op("x"));
    v.deliver(b.idx);
    const later = real() + 8 * 24 * 60 * 60_000; // past HELD_MARK_TTL_MS
    Date.now = () => later;
    await s.s.saveOp(op("y"));
    v.deliver(a.idx);
    v.deliver(b.idx);
    for (const [name, t] of [["A", a], ["B", b], ["S", s]] as const) {
      assertEquals(await ids(t.s), ["x", "y"], `${name}'s queue`);
      assertEquals(t.s.takeExpired?.() ?? [], [], `${name} dropped nothing`);
    }
  } finally {
    Date.now = real;
  }
});

Deno.test("shared queue: two tabs queueing at the same moment both keep their op", async () => {
  using _ = withIndexedDB(fakeIndexedDB());
  const v = tabViews();
  const a = v.open("q", false, make);
  const b = v.open("q", false, make);
  await Promise.all([a.s.saveOp(op("a1")), b.s.saveOp(op("b1"))]);
  assertEquals(await ids(a.s), ["a1", "b1"]);
  assertEquals(await ids(b.s), ["a1", "b1"]);
});
