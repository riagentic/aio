// tests/sync/twin-tab-refused-stays-refused.test.ts — a call refused on the
// tab's own view ("not applied and not queued") stays refused, whatever a
// twin tab sharing the queue read before the refusal.
//
// Found by the twin-tab chaos model (seed 556416109). The refused call's op
// is queued and then taken out again (`handleLocalAction` → `pruneStale`).
// Taking out the tab's LAST queued op also deleted the tab's `seen` mark from
// the queue document — the only proof that the op left on purpose. A twin
// that heard the first write late found the op missing and no mark, took it
// for an op lost to a stale write and put it back (browser-storage.ts'
// `storage` listener); its next flush sent it and the server applied a
// change the app was told was refused.
//
// A refused call is now never written at all
// (twin-tab-refused-never-queued.test.ts), so the engine-level cases below
// hold end to end; the storage-level ones pin the same rule for every op its
// owner takes out on purpose (pruned, confirmed, refused by the server).
import { assertEquals, assertRejects } from "@std/assert";
import { createNet, type NetClient, type State } from "./_net.ts";
import { tabViews } from "./_tab-views.ts";
import { REDUCER_FAILED } from "../../src/sync/rebase.ts";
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

Deno.test("twin tabs: an op its owner took out on purpose is not put back by a twin whose own write was stale", async () => {
  const v = tabViews();
  const a = v.open("q");
  const b = v.open("q");
  await a.s.saveOp(op("x"));
  await a.s.pruneStale("c", "x"); // A's last op, out on purpose
  await b.s.saveOp(op("y")); // from a read older than both of A's writes
  v.deliver(b.idx);
  assertEquals(await ids(b.s), ["y"]);
  assertEquals(await ids(v.open("q").s), ["y"]);
});

Deno.test("twin tabs: an op its owner took out on purpose is not put back by a twin that hears it late", async () => {
  const v = tabViews();
  const a = v.open("q");
  const b = v.open("q");
  const c = v.open("q");
  await a.s.saveOp(op("x"));
  await a.s.pruneStale("c", "x");
  v.deliver(c.idx); // C reads after the release and writes
  await c.s.saveOp(op("w"));
  v.deliver(b.idx); // B hears A's first write only now
  assertEquals(await ids(b.s), ["w"]);
  assertEquals(await ids(v.open("q").s), ["w"]);
});

const apply = (s: State, action: string, v: unknown): State => {
  const items = (s.items as string[] | undefined) ?? [];
  if (action === "add") return { items: [...items, v as string] };
  if (action === "put") {
    if (items.includes(v as string)) throw new Error(`already has ${v}`);
    return { items: [...items, v as string] };
  }
  if (!items.includes(v as string)) throw new Error(`no ${v}`);
  return { items: items.filter((x) => x !== v) }; // rm
};

type Twins = {
  ls: ReturnType<typeof tabViews>;
  b: NetClient;
  qb: number;
  c: NetClient;
  qc: number;
};

/** A's put(k) is refused on its own view while its twins B and C read the
 *  queue from before; `meanwhile` runs the twins' writes. Returns B's queue
 *  right after, and — once the peer removed k, so the refused put WOULD be
 *  accepted now, and every tab flushed — the server's state and each tab's
 *  screen. */
async function refusedWhileTwinsAreStale(
  meanwhile: (t: Twins) => Promise<void>,
): Promise<{ queue: unknown[]; server: State; screens: State[] }> {
  const ls = tabViews();
  const net = createNet({
    cell: "c",
    initial: () => ({ items: [] }),
    apply,
    reducer: (s, a, p) => {
      try {
        return apply(s as State, a, p);
      } catch {
        return REDUCER_FAILED;
      }
    },
  });
  const qa = ls.open("q");
  const qb = ls.open("q");
  const qc = ls.open("q");
  const a = net.addClient("tab", qa.s);
  const b = net.addClient("tab", qb.s);
  const c = net.addClient("tab", qc.s);
  const peer = net.addClient("peer");
  try {
    for (const x of [a, b, c, peer]) await x.engine.requestSync();
    await net.pump();
    await peer.engine.handleLocalAction("c", "put", "k");
    await net.pump();
    // Queued, then taken out — A's last queued op.
    await assertRejects(() => a.engine.handleLocalAction("c", "put", "k"));
    await meanwhile({ ls, b, qb: qb.idx, c, qc: qc.idx });
    const queue = (await b.buffer.getUnconfirmed("c")).map((o) => o.payload);
    await peer.engine.handleLocalAction("c", "rm", "k");
    await net.pump();
    for (const q of [qa, qb, qc]) ls.deliver(q.idx);
    for (const x of [a, b, c]) await x.engine.requestSync();
    await net.pump();
    return {
      queue,
      server: net.live(),
      screens: [a, b, c].map((x) => x.view()),
    };
  } finally {
    await net.close();
  }
}

Deno.test("twin tabs: a call refused on my view is not put back by a twin whose own write was stale", async () => {
  // B writes from a read older than both of A's writes, then hears them: the
  // document it reads never held A's release — only the release's event says
  // the op left on purpose.
  const got = await refusedWhileTwinsAreStale(async ({ ls, b, qb }) => {
    await b.engine.handleLocalAction("c", "add", "y");
    ls.deliver(qb);
  });
  assertEquals(got.queue, ["y"], "B's queue");
  assertEquals(got.server, { items: ["y"] }, "the server");
  assertEquals(got.screens, [got.server, got.server, got.server]);
});

Deno.test("twin tabs: a call refused on my view is not put back by a twin that hears it late", async () => {
  // C reads after A's release and writes; B hears A's first write only after
  // that, against a document that descends from the release.
  const got = await refusedWhileTwinsAreStale(async ({ ls, c, qc, qb }) => {
    ls.deliver(qc);
    await c.engine.handleLocalAction("c", "add", "w");
    ls.deliver(qb);
  });
  assertEquals(got.queue, ["w"], "B's queue");
  assertEquals(got.server, { items: ["w"] }, "the server");
  assertEquals(got.screens, [got.server, got.server, got.server]);
});
