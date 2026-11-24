// tests/sync/twin-tab-removal-overwritten.test.ts — an op a twin took out on
// purpose stays out when a THIRD tab's stale write overwrites that removal.
//
// Tab A queues x. Tab W, reading A's write, takes x out on purpose (refused,
// dropped — its app was told); W's write carries A's mark, the proof. Tab S,
// writing from a read older than A's first write, overwrites W's write: the
// queue now holds neither x nor A's mark — exactly what a plain loss of x to
// S's stale write looks like, and A put x back for good. W's write still
// reaches A (and every other tab) as a `storage` event: that is the proof A
// acts on — and, if A closed, the tab that put x back for it.
import { assertEquals } from "@std/assert";
import { tabViews } from "./_tab-views.ts";
import type { SyncOp } from "../../src/sync/types.ts";

const op = (id: string): SyncOp => ({
  id,
  cell: "c",
  action: "add",
  payload: id,
  hlc: [1, 0, "p"],
  confirmed: false,
});
const ids = async (s: { loadOps(c: string): Promise<SyncOp[]> }) =>
  (await s.loadOps("c")).map((o) => o.id).sort();

/** A queues x, W takes it out on purpose, S overwrites W from before A. */
async function removedThenOverwritten(closeA = false) {
  const v = tabViews();
  const a = v.open("q");
  const w = v.open("q");
  const s = v.open("q");
  const t = v.open("q");
  await a.s.saveOp(op("x"));
  if (closeA) v.kill(a.idx); // closed right after the call
  v.deliver(w.idx);
  await w.s.pruneStale("c", "x"); // on purpose
  await s.s.saveOp(op("y")); // from a read older than A's write
  return { v, a, t };
}

Deno.test("twin tabs: an op taken out on purpose stays out after a stale write overwrites the removal", async () => {
  const { v, a } = await removedThenOverwritten();
  v.deliver(a.idx); // A hears W's write, then S's
  assertEquals(await ids(a.s), ["y"], "A's queue");
  assertEquals(await ids(v.open("q").s), ["y"], "the shared queue");
});

Deno.test("twin tabs: an op put back from a read ahead of a removal is taken out when the removal is heard", async () => {
  const { v, a } = await removedThenOverwritten();
  v.deliver(a.idx, true); // A reads the queue as it is now — events to come
  assertEquals(await ids(a.s), ["x", "y"], "put back: looks lost");
  v.deliver(a.idx); // …and W's write says why it is not
  assertEquals(await ids(a.s), ["y"], "A's queue");
  assertEquals(await ids(v.open("q").s), ["y"], "the shared queue");
});

Deno.test("twin tabs: a closed tab's op taken out on purpose is not put back by a tab that hears its write late", async () => {
  const { v, t } = await removedThenOverwritten(true);
  v.deliver(t.idx); // T reads the queue as it is, then hears A, W, S
  assertEquals(await ids(t.s), ["y"], "T's queue");
  assertEquals(await ids(v.open("q").s), ["y"], "the shared queue");
});

Deno.test("twin tabs: an op a twin put back and then flushed stays gone for its owner", async () => {
  const v = tabViews();
  const a = v.open("q");
  const b = v.open("q");
  await a.s.saveOp(op("x"));
  await b.s.saveOp(op("y")); // from a read older than A's write: x lost
  v.deliver(b.idx); // B hears A's write and puts x back — it holds x now
  await b.s.confirmOp("c", "x"); // B flushed the queue; its ack
  await b.s.pruneConfirmed("c"); // its line carries only A's older mark
  v.deliver(a.idx); // A hears B's put-back, then its prune
  assertEquals(await ids(a.s), ["y"], "A's queue");
  assertEquals(await ids(v.open("q").s), ["y"], "the shared queue");
});

Deno.test("twin tabs: an op lost to a stale write is still put back — by its tab, or for it when closed", async () => {
  for (const closeA of [false, true]) {
    const v = tabViews();
    const a = v.open("q");
    const s = v.open("q");
    const t = v.open("q");
    await a.s.saveOp(op("x"));
    if (closeA) v.kill(a.idx);
    await s.s.saveOp(op("y")); // from a read older than A's write: x lost
    const by = closeA ? t : a;
    v.deliver(by.idx);
    assertEquals(await ids(by.s), ["x", "y"], `closed: ${closeA}`);
    assertEquals(await ids(v.open("q").s), ["x", "y"], `closed: ${closeA}`);
  }
});
