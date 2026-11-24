// tests/sync/twin-tab-own-op-in-catchup.test.ts — an op of THIS tab's session
// that a twin tab flushed reaches this tab in a catch-up, and is folded where
// the server applied it.
//
// Found by the twin-tab chaos model (seed 556416109, a real Mac run). The
// server serves an op another connection submitted under the requester's
// session prefix back to its owner (`_foreign` in server-handler.ts): the
// owner never had it. The engine's catch-up skipped every op of its own
// session still in the shared queue as "awaiting its ack" — but the ack went
// to the tab that flushed it, and this tab's request did not carry it, so no
// ack ever came here. The ops after it folded without it: confirmed state the
// server never had, the op replayed on top (wrong place on screen).
//
// The route: both tabs flush the shared queue in one-op slices (a small
// server frame limit). Tab A's queue reads [y, x] (x put back after B's stale
// write dropped it), so A's first slice carries only B's y; B flushed x
// while A was away, and a peer's z landed after it.
import { assertEquals } from "@std/assert";
import { createNet, type State } from "./_net.ts";
import { tabViews } from "./_tab-views.ts";
import {
  parseProtoHello,
  rememberPeerHello,
} from "../../src/protocol/protocol-version.ts";

const apply = (s: State, _a: string, v: unknown): State => ({
  items: [...((s.items as string[] | undefined) ?? []), v as string],
});

Deno.test("twin tabs: my own op a twin flushed, served in my catch-up, folds at the server's position", async () => {
  // Every flush slice holds one op.
  rememberPeerHello(parseProtoHello({ v: 3, min: 3, maxMessageBytes: 1024 })!);
  const ls = tabViews();
  const net = createNet({ cell: "c", initial: () => ({ items: [] }), apply });
  const qa = ls.open("q");
  const qb = ls.open("q");
  const a = net.addClient("tab", qa.s);
  const b = net.addClient("tab", qb.s);
  const peer = net.addClient("peer");
  const tick = () => new Promise((r) => setTimeout(r, 2));
  type C = typeof a;
  const toServer = async (c: C) => {
    for (const m of c.outbox.splice(0)) {
      const f = JSON.parse(m);
      if (f.t === "op") {
        await net.handler.handleOp(f.d, { id: c.name }, c.socket);
      } else if (f.t === "sync-req") {
        net.handler.handleSync(f.d, { id: c.name }, c.socket);
      }
    }
    await tick();
  };
  const toTab = async (
    c: C,
    skip: (f: { t: string }) => boolean = () => false,
  ) => {
    const kept: string[] = [];
    while (c.inbox.length) {
      const m = c.inbox.shift()!;
      const f = JSON.parse(m);
      if (skip(f)) kept.push(m);
      else if (f.t === "sync-ack") {
        await c.engine.handleAck(
          f.d.cell,
          f.d.opId,
          f.d.serverHlc,
          f.d.serverTs,
        );
      } else if (f.t === "sync-res") await c.engine.handleSyncResponse(f.d);
      else if (f.t === "op") await c.engine.handleRemoteOp(f.d);
    }
    c.inbox.push(...kept);
    await tick();
  };
  const offline = (c: C) => {
    c.online = false;
    c.engine.setOnline(false);
  };
  try {
    for (const c of [a, b, peer]) await c.engine.requestSync();
    await net.pump();
    offline(a);
    offline(b);
    await a.engine.handleLocalAction("c", "add", "x");
    // B queues from a read older than A's write: its write drops x…
    await b.engine.handleLocalAction("c", "add", "y");
    ls.deliver(qa.idx); // …and A puts x back after y: A reads [y, x].
    ls.deliver(qb.idx);
    // B flushes [y, x] slice by slice; x's ack stays in B's inbox.
    b.online = true;
    b.engine.setOnline(true);
    await tick();
    await toServer(b); // y
    await toTab(b);
    await tick();
    await toServer(b); // x
    const xAck = (f: { t: string }) => f.t === "sync-ack";
    await toTab(b, xAck);
    await peer.engine.handleLocalAction("c", "add", "z");
    await toServer(peer);
    assertEquals(net.live(), { items: ["y", "x", "z"] }, "setup");
    // A comes back from its stale read: the first slice carries only y.
    a.online = true;
    a.engine.setOnline(true);
    await tick();
    const req = JSON.parse(a.outbox[0]!);
    assertEquals(
      req.d.pendingOps.map((o: { payload: string }) => o.payload),
      ["y"],
      "setup: A's first slice",
    );
    await toServer(a);
    // The answer to that slice only — the next one (x) is not delivered yet.
    await toTab(a);
    assertEquals(a.confirmed(), net.live(), "A's confirmed state");
    assertEquals(a.view(), net.live(), "A's screen");
    // …and stays there once everything settles.
    for (const q of [qa, qb]) ls.deliver(q.idx);
    await net.pump();
    for (const q of [qa, qb]) ls.deliver(q.idx);
    await a.engine.requestSync();
    await net.pump();
    assertEquals(a.confirmed(), net.live(), "A's confirmed state, settled");
    assertEquals(a.view(), net.live(), "A's screen, settled");
    assertEquals(b.view(), net.live(), "B's screen");
  } finally {
    await net.close();
    delete (globalThis as Record<string, unknown>).__aioPeerHello;
  }
});
