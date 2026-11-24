// tests/sync/shared-queue-imported-refusal.test.ts — an op the browser's
// IndexedDB queue imported from an older tab's queue, refused by the server:
// never applied, and the app told — at least once, never zero times.
//
// The IndexedDB queue imports every op an older build's tab (or this build's
// localStorage fallback) queues, and drops one only on its own answer for it —
// never because the older tab's document stopped listing it (that inference
// lost and resurrected ops, review after review). So the same op is sent by
// both tabs, and the server refuses it again (`refuseIfRefusedBefore`,
// recorded across restarts). Whether the older tab heard its refusal is not
// something this tab can know without that inference — it may have closed
// before the answer reached it — so this tab reports the refusal of an op it
// still holds: with an older build's tab beside it the app may be told twice,
// never zero times. Tabs of THIS build share the IndexedDB record: the one
// that reports takes the op out of it, and the others, no longer holding it,
// stay quiet — told once.
import { assertEquals } from "@std/assert";
import { createNet, type NetClient, type State } from "./_net.ts";
import { fakeIndexedDB, withIndexedDB } from "./_fake-idb.ts";
import { tabViews } from "./_tab-views.ts";
import { createSyncOpStorage } from "../../src/sync/idb-storage.ts";
import { createLocalStorageOpStorage } from "../../src/sync/browser-storage.ts";
import { createLocalStorageOpStorage as released1027 } from "./fixtures/browser-storage-1.0.27.ts";
import { createLocalStorageOpStorage as released1012 } from "./fixtures/browser-storage-1.0.12.ts";
import type { OpBufferStorage } from "../../src/sync/op-buffer.ts";
import { normalizeSyncConfig } from "../../src/sync/types.ts";
import { REDUCER_FAILED } from "../../src/sync/rebase.ts";
import {
  parseProtoHello,
  rememberPeerHello,
} from "../../src/protocol/protocol-version.ts";

const OLDER: [string, (prefix: string) => OpBufferStorage][] = [
  ["released 1.0.12", released1012],
  ["released 1.0.27", released1027],
  ["this build's fallback", createLocalStorageOpStorage],
];

/** `take` needs the item: the server refuses it when it is gone. */
const apply = (s: State, action: string, p: unknown): State => {
  const { id } = p as { id: string };
  const items = (s.items as string[]) ?? [];
  if (action === "add") return { ...s, items: [...items, id] };
  if (!items.includes(id)) throw new Error(`no ${id}`);
  return {
    items: items.filter((i) => i !== id),
    taken: [...((s.taken as string[]) ?? []), id],
  };
};

/** One device's two tabs — `old` on an older build's queue, `idb` on this
 *  build's, each reading localStorage from its own cache (`tabViews`: the
 *  other tab's writes arrive on `deliver`) — and another device `b`. Every
 *  `onRejected`, per tab. */
async function world(older: (prefix: string) => OpBufferStorage) {
  const views = tabViews();
  const net = createNet({
    cell: "c",
    initial: () => ({ items: ["y"], taken: [] }),
    apply,
    reducer: (s, a, p) => {
      try {
        return apply(s, a, p);
      } catch {
        return REDUCER_FAILED;
      }
    },
  });
  const told = {
    old: [] as string[],
    idb: [] as string[],
    idb2: [] as string[],
  };
  const tab = (name: keyof typeof told, s: OpBufferStorage) =>
    net.addClient(name, s, {
      clientId: "device",
      cells: {
        c: normalizeSyncConfig({
          onRejected: (r) => void told[name].push(r.opId),
        }),
      },
    });
  // The IndexedDB tab's view first: it reads localStorage inside IndexedDB
  // callbacks, which `tabViews` serves from the first view opened.
  const idbQ = views.open("q", false, createSyncOpStorage);
  const oldQ = views.open("q", false, older);
  const old = tab("old", oldQ.s);
  const idb = tab("idb", idbQ.s);
  // A second tab of this build: the same IndexedDB record.
  const idb2 = tab("idb2", views.open("q", false, createSyncOpStorage).s);
  const b = net.addClient("b");
  for (const c of [old, idb, idb2, b]) await c.engine.requestSync();
  await net.pump();
  /** The IndexedDB tab hears what the older tab wrote so far. */
  const hear = () => views.deliver(idbQ.idx);
  return { net, told, old, idb, idb2, b, hear };
}

function offline(c: NetClient): void {
  c.online = false;
  c.engine.setOnline(false);
}
async function online(c: NetClient): Promise<void> {
  c.online = true;
  c.engine.setOnline(true);
  await c.engine.requestSync();
}

/** The older tab, offline, takes y — which b has already taken on the
 *  server. The IndexedDB tab hears that write and imports the op — and hears
 *  nothing the older tab writes after it (its view lags). Returns its id. */
async function refusedTake(w: Awaited<ReturnType<typeof world>>) {
  const { net, old, idb, idb2, b, hear } = w;
  offline(old);
  offline(idb);
  offline(idb2);
  await b.engine.handleLocalAction("c", "take", { id: "y" });
  await net.pump();
  await old.engine.handleLocalAction("c", "take", { id: "y" });
  const [op] = await old.buffer.getUnconfirmed("c");
  hear();
  const imported = await idb.buffer.getUnconfirmed("c");
  assertEquals(imported.map((o) => o.id), [op!.id], "setup: imported");
  return op!.id;
}

for (const [build, older] of OLDER) {
  Deno.test(`imported refusal (${build}): refused again when the IndexedDB tab sends it, never applied, each tab reports it once`, async () => {
    using _ = withIndexedDB(fakeIndexedDB());
    const w = await world(older);
    const { net, told, old, idb, b } = w;
    try {
      const id = await refusedTake(w);
      await online(old); // the older tab sends it first: refused, reported
      await net.pump();
      assertEquals(told.old, [id]);
      // y comes back, so the op WOULD apply now if dispatched again.
      await b.engine.handleLocalAction("c", "add", { id: "y" });
      await net.pump();
      await online(idb); // …and the IndexedDB tab sends its imported copy
      await net.pump();
      assertEquals(net.live(), { items: ["y"], taken: ["y"] }, "not applied");
      // Told by both: whether the older tab heard it is not knowable here.
      assertEquals(told.idb, [id], "reported by the tab that still held it");
      assertEquals(told.old, [id], "and by the older tab, once");
      assertEquals(await idb.buffer.getUnconfirmed("c"), [], "left the queue");
      for (const c of [old, idb, b]) assertEquals(c.view(), net.live());
    } finally {
      await net.close();
    }
  });

  Deno.test(`imported refusal (${build}): the older tab gone, the IndexedDB tab's first refusal is reported, once`, async () => {
    using _ = withIndexedDB(fakeIndexedDB());
    const w = await world(older);
    const { net, told, old, idb } = w;
    try {
      const id = await refusedTake(w);
      old.engine.dispose(); // closed before it could send
      await online(idb);
      await net.pump();
      await idb.engine.requestSync(); // a resend finds nothing left to send
      await net.pump();
      assertEquals(told.idb, [id], "reported where it was refused");
      assertEquals(net.live(), { items: [], taken: ["y"] });
      assertEquals(await idb.buffer.getUnconfirmed("c"), []);
      assertEquals(idb.view(), net.live());
    } finally {
      await net.close();
    }
  });

  Deno.test(`imported refusal (${build}): the older tab closed before its refusal reached it — the IndexedDB tab reports it`, async () => {
    using _ = withIndexedDB(fakeIndexedDB());
    const w = await world(older);
    const { net, told, old, idb, b } = w;
    try {
      const id = await refusedTake(w);
      // The older tab sends it; the server refuses it; the tab closes before
      // the answer arrives (it is never delivered).
      await online(old);
      net.clients.splice(net.clients.indexOf(old), 1);
      for (const m of old.outbox.splice(0)) {
        const f = JSON.parse(m);
        if (f.t === "sync-req") {
          net.handler.handleSync(f.d, { id: "old" }, old.socket);
        }
      }
      await net.pump();
      assertEquals(
        old.inbox.some((m) => JSON.parse(m).t === "op-rejected"),
        true,
        "setup: refused",
      );
      old.engine.dispose();
      assertEquals(told.old, [], "setup: the older tab never heard it");
      await b.engine.handleLocalAction("c", "add", { id: "y" });
      await net.pump();
      await online(idb); // its imported copy: refused again
      await net.pump();
      assertEquals(net.live(), { items: ["y"], taken: ["y"] }, "not applied");
      assertEquals(told.idb, [id], "the app must hear it from someone");
      assertEquals(await idb.buffer.getUnconfirmed("c"), []);
    } finally {
      await net.close();
    }
  });

  Deno.test(`imported refusal (${build}): two tabs of this build send the imported op at once — told once`, async () => {
    using _ = withIndexedDB(fakeIndexedDB());
    const w = await world(older);
    const { net, told, old, idb, idb2 } = w;
    try {
      const id = await refusedTake(w);
      old.engine.dispose();
      await online(idb);
      await online(idb2); // both send it before either hears an answer
      await net.pump();
      for (const t of [idb, idb2]) {
        assertEquals(
          t.sentLog.some((m) => m.includes(id)),
          true,
          `setup: ${t.name} sent it`,
        );
      }
      assertEquals([...told.idb, ...told.idb2], [id], "one report in all");
      assertEquals(net.live(), { items: [], taken: ["y"] });
      assertEquals(await idb.buffer.getUnconfirmed("c"), []);
    } finally {
      await net.close();
    }
  });
}

// An imported op is sent by the tab that imported it, while it stays
// connected: nothing else would send it (no reconnect, no new local op), so
// it stayed queued — counted as pending though the server may have applied
// it, and after the tombstone window reported as lost.
for (const [build, older] of OLDER) {
  Deno.test(`imported op (${build}): the older tab closes offline — the IndexedDB tab, connected all along, sends it`, async () => {
    using _ = withIndexedDB(fakeIndexedDB());
    const w = await world(older);
    const { net, old, idb, hear } = w;
    try {
      offline(old);
      await old.engine.handleLocalAction("c", "add", { id: "z" });
      hear();
      old.engine.dispose();
      await net.pump();
      assertEquals(net.live(), { items: ["y", "z"], taken: [] }, "applied");
      assertEquals(await idb.buffer.getUnconfirmed("c"), [], "and confirmed");
      assertEquals(idb.view(), net.live());
    } finally {
      await net.close();
    }
  });

  Deno.test(`imported op (${build}): sent and applied by the older tab — the IndexedDB tab's copy is confirmed, not left pending`, async () => {
    using _ = withIndexedDB(fakeIndexedDB());
    const w = await world(older);
    const { net, old, idb, hear } = w;
    try {
      await old.engine.handleLocalAction("c", "add", { id: "z" });
      hear();
      await net.pump();
      assertEquals(
        net.live(),
        { items: ["y", "z"], taken: [] },
        "applied once",
      );
      assertEquals(await idb.buffer.getUnconfirmed("c"), [], "not pending");
      assertEquals(idb.view(), net.live());
    } finally {
      await net.close();
    }
  });
}

// An imported op refused as stale is not made again here: its own tab — an
// older build's — makes it again under an id only it knows, so a second
// re-make here would apply the change twice. Reported as dropped instead.
for (const [build, older] of OLDER) {
  Deno.test(`imported op (${build}): refused as stale — reported, never made again here`, async () => {
    using _ = withIndexedDB(fakeIndexedDB());
    const w = await world(older);
    const { net, told, old, idb, hear } = w;
    try {
      offline(old);
      // An older build's op: stamped by a clock 25 h behind, made just now.
      await old.buffer.add({
        id: "device-older-1.x",
        hlc: [Date.now() - 25 * 3600_000, 0, "device"],
        cell: "c",
        action: "add",
        payload: { id: "z" },
        confirmed: false,
        _clientTs: Date.now(),
      });
      hear();
      old.engine.dispose();
      await net.pump();
      assertEquals(net.live(), { items: ["y"], taken: [] }, "not made again");
      assertEquals(told.idb, ["device-older-1.x"], "reported");
      assertEquals(await idb.buffer.getUnconfirmed("c"), []);
    } finally {
      await net.close();
    }
  });
}

// An import that commits while a reconnect flush is still running — after
// its last slice read the queue — is sent when the flush ends.
for (const [build, older] of OLDER) {
  Deno.test(`imported op (${build}): imported during the flush's last slice — sent when the flush ends`, async () => {
    using _ = withIndexedDB(fakeIndexedDB());
    // A frame limit that makes every reconnect slice hold one op.
    rememberPeerHello(
      parseProtoHello({ v: 3, min: 3, maxMessageBytes: 1024 })!,
    );
    const w = await world(older);
    const { net, old, idb, hear } = w;
    try {
      offline(old);
      offline(idb);
      await idb.engine.handleLocalAction("c", "add", { id: "a1" });
      await idb.engine.handleLocalAction("c", "add", { id: "a2" });
      // The second slice is the last: the older tab queues z, and its import
      // commits, right after that slice read the queue.
      let slices = 0;
      let armed = false;
      const request = idb.engine.requestSync.bind(idb.engine);
      idb.engine.requestSync = () => {
        if (++slices === 2) armed = true;
        return request();
      };
      const read = idb.buffer.getUnconfirmed.bind(idb.buffer);
      idb.buffer.getUnconfirmed = async (cell) => {
        const ops = await read(cell);
        if (armed) {
          armed = false;
          await old.engine.handleLocalAction("c", "add", { id: "z" });
          hear();
          await new Promise((r) => setTimeout(r, 20));
        }
        return ops;
      };
      idb.online = true;
      idb.engine.setOnline(true); // the reconnect flush: two slices
      await net.pump();
      const reqs = idb.sentLog.map((m) => JSON.parse(m)).filter((f) =>
        f.t === "sync-req" && f.d.pendingOps.length > 0
      );
      assertEquals(reqs.length, 2, "setup: a flush in two slices");
      assertEquals(
        reqs[1].d.pendingOps.some((o: { payload: { id: string } }) =>
          o.payload.id === "z"
        ),
        false,
        "setup: z is not in the last slice",
      );
      // Another tab's op: no order between it and this tab's.
      assertEquals(
        (net.live().items as string[]).toSorted(),
        ["a1", "a2", "y", "z"],
        "the imported op reached the server",
      );
      assertEquals(await idb.buffer.getUnconfirmed("c"), []);
    } finally {
      delete (globalThis as Record<string, unknown>).__aioPeerHello;
      await net.close();
    }
  });
}

for (const [build, older] of OLDER) {
  Deno.test(`imported op (${build}): imported during a flush, then the tab closes — nothing is sent after dispose`, async () => {
    using _ = withIndexedDB(fakeIndexedDB());
    rememberPeerHello(
      parseProtoHello({ v: 3, min: 3, maxMessageBytes: 1024 })!,
    );
    const w = await world(older);
    const { net, old, idb, hear } = w;
    try {
      offline(old);
      offline(idb);
      await idb.engine.handleLocalAction("c", "add", { id: "a1" });
      await idb.engine.handleLocalAction("c", "add", { id: "a2" });
      idb.online = true;
      idb.engine.setOnline(true); // the first slice goes; the flush runs
      await new Promise((r) => setTimeout(r, 20));
      await old.engine.handleLocalAction("c", "add", { id: "z" });
      hear(); // imported while the flush runs: it waits behind it
      await new Promise((r) => setTimeout(r, 20));
      const before = idb.sentLog.length;
      idb.engine.dispose();
      const after = idb.sentLog.slice(before).map((m) => JSON.parse(m).t);
      assertEquals(after, [], "a frame sent by a disposed engine");
    } finally {
      delete (globalThis as Record<string, unknown>).__aioPeerHello;
      await net.close();
    }
  });
}
