// tests/sync/twin-tab-refused-never-queued.test.ts — a call refused on the
// tab's own view is never written to the queue its twin tabs share, so no
// twin can send it, however its events interleave with a flush.
//
// It used to be queued, then taken out again: two writes. A twin whose own
// stale write was the latest heard the first, put the op back (the recovery
// for an op lost to a stale write — browser-storage.ts' `storage` listener),
// and takes it out again on hearing the second
// (twin-tab-refused-stays-refused.test.ts). The two events arrive back to
// back, but a flush that ran between them sent the refused call, and the
// server applied it. The call is now decided before anything is written.
import { assertEquals, assertRejects } from "@std/assert";
import { createNet, type State } from "./_net.ts";
import { tabViews } from "./_tab-views.ts";
import { REDUCER_FAILED } from "../../src/sync/rebase.ts";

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

function twins() {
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
  const a = net.addClient("tab", qa.s);
  const b = net.addClient("tab", qb.s);
  const peer = net.addClient("peer");
  return { ls, net, qa: qa.idx, qb: qb.idx, a, b, peer };
}

Deno.test("twin tabs: a flush between a refused call's events does not send it", async () => {
  const { ls, net, qb, a, b, peer } = twins();
  try {
    for (const x of [a, b, peer]) await x.engine.requestSync();
    await net.pump();
    await peer.engine.handleLocalAction("c", "put", "k");
    await net.pump();
    await assertRejects(() => a.engine.handleLocalAction("c", "put", "k"));
    // B writes from a read older than A's call, so its document is the
    // latest…
    await b.engine.handleLocalAction("c", "add", "y");
    await peer.engine.handleLocalAction("c", "rm", "k"); // the put would pass
    await net.pump();
    // …hears A's first write, if any — and flushes before the next arrives.
    ls.deliver(qb, false, 1);
    await b.engine.requestSync();
    await net.pump();
    ls.deliver(qb);
    await b.engine.requestSync();
    await net.pump();
    assertEquals(net.live(), { items: ["y"] }, "the server never had it");
    assertEquals(
      (await b.buffer.getUnconfirmed("c")).map((o) => o.payload),
      [],
      "B's queue",
    );
  } finally {
    await net.close();
  }
});

Deno.test("twin tabs: an op put back for a closed tab is still sent", async () => {
  const { ls, net, qa, qb, a, b, peer } = twins();
  try {
    for (const x of [a, b, peer]) await x.engine.requestSync();
    await net.pump();
    a.online = false;
    a.engine.setOnline(false);
    await a.engine.handleLocalAction("c", "add", "x"); // queued offline
    // B's stale write drops x from the queue; A closes before it can repair.
    await b.engine.handleLocalAction("c", "add", "y");
    a.engine.dispose();
    ls.kill(qa);
    net.clients.splice(net.clients.indexOf(a), 1);
    await net.pump();
    assertEquals(net.live(), { items: ["y"] }, "x lost so far");
    ls.deliver(qb); // B hears A's write: puts x back
    await b.engine.requestSync();
    await net.pump();
    assertEquals(net.live(), { items: ["y", "x"] }, "x reached the server");
    assertEquals(b.view(), net.live(), "B's screen");
  } finally {
    await net.close();
  }
});
