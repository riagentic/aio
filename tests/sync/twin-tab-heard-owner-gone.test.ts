// tests/sync/twin-tab-heard-owner-gone.test.ts — an op whose tab closed right
// after queueing it survives a stale write that comes AFTER every live tab
// heard it queued.
//
// Found by the twin-tab chaos model (seed 193354783, the localStorage queue).
// Only an op's own tab, or a tab that put it back, kept it in the queue: a tab
// that heard another tab queue it while it was still there did nothing. So
// once its tab had closed, the op was nobody's — and a stale write that came
// after every live tab had heard it (a twin's write from a copy older than
// the op, landing after a third tab's write had put the op back by chance)
// dropped it for good: its call had resolved, it never reached the server.
//
// The route: A queues x and closes. B hears it while x is there. C, from a
// copy older than x, writes without it; D, opened in between (its copy has x,
// but it never hears A's write), writes it back; C then hears A's write with x
// there. B, whose copy is C's write, writes without x — after everyone heard
// A's write.
import { assertEquals } from "@std/assert";
import { tabViews } from "./_tab-views.ts";
import type { SyncOp } from "../../src/sync/types.ts";

const op = (id: string): SyncOp => ({
  id,
  cell: "c",
  action: "add",
  payload: { args: [id] },
  hlc: [1, 0, "p"],
  confirmed: false,
  _clientTs: 1,
});
const ids = async (s: { loadOps(c: string): Promise<SyncOp[]> }) =>
  (await s.loadOps("c")).map((o) => o.id).sort();

Deno.test("twin tabs: an op whose tab closed survives a stale write after every tab heard it", async () => {
  const v = tabViews();
  const a = v.open("q");
  const b = v.open("q");
  const c = v.open("q");
  await a.s.saveOp(op("x"));
  v.kill(a.idx); // A is gone: it never reads the queue again.
  const d = v.open("q"); // D's copy holds x; A's write is before its time
  v.deliver(b.idx); // B hears A's write while x is there
  await c.s.saveOp(op("z")); // C's copy has no x: its write drops it
  v.deliver(b.idx); // B's copy is now C's write — no x
  await d.s.saveOp(op("w")); // D writes x back (its copy had it)
  v.deliver(c.idx); // C hears A's write while x is there again
  await b.s.saveOp(op("y")); // B, from C's write, drops x — after all that
  for (let round = 0; round < 2; round++) {
    for (const t of [b, c, d]) v.deliver(t.idx);
  }
  assertEquals(await ids(v.open("q").s), ["w", "x", "y", "z"]);
});
