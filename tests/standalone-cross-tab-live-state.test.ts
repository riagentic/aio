// A tab adopting another tab's save keeps its OWN non-persisted state.
//
// THE BUG, measured before the fix: adoption re-ran the boot restore, which
// starts from a fresh copy of the DECLARED state and merges the stored
// document over it. Everything the document does not carry — a `persist:
// "none"` cell, a field a cell's persist filter leaves out — went back to its
// default the moment ANOTHER tab saved: a half-typed draft, a session token,
// lost with nothing said.
//
// And: a tab booted on an EMPTY store wrote its first document (the defaults,
// nothing changed) the first time anything at all changed — new bytes in the
// store, so a second tab with a real pending change took it for a foreign
// save and DROPPED that change.
import { assert, assertEquals } from "@std/assert";
import {
  _flushPendingPersist,
  _reset,
  aio,
  cell,
} from "../src/standalone-air.ts";
import { _resetAioRuntime } from "../src/state/runtime-reset.ts";

const storage = new Map<string, string>();
Object.defineProperty(globalThis, "localStorage", {
  value: {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => void storage.set(k, v),
    removeItem: (k: string) => void storage.delete(k),
    clear: () => storage.clear(),
    get length() {
      return storage.size;
    },
    key: (i: number) => [...storage.keys()][i] ?? null,
  },
  configurable: true,
  writable: true,
});

/** What a browser fires in the OTHER tabs after a localStorage write. */
const storageEvent = (key: string) => {
  const e = new Event("storage") as Event & { key: string | null };
  Object.defineProperty(e, "key", { value: key });
  globalThis.dispatchEvent(e);
};

type Ui = { draft: string };
type Notes = { items: string[]; token: string };
type St = { rvUi: Ui; rvNotes: Notes };

const cells = () => {
  const ui = cell("rvUi", {
    state: { draft: "" } as Ui,
    persist: "none",
    methods: {
      setDraft(s: Ui, v: string) {
        s.draft = v;
      },
    },
  });
  const notes = cell("rvNotes", {
    state: { items: [], token: "" } as Notes,
    persist: { exclude: ["token"] },
    methods: {
      add(s: Notes, v: string) {
        s.items = [...s.items, v];
      },
      login(s: Notes, t: string) {
        s.token = t;
      },
    },
  });
  return [ui, notes] as const;
};

type M = Record<"setDraft" | "login" | "add", (v: string) => Promise<void>>;

async function withApp(
  appId: string,
  fn: (app: { getState(): unknown }, ui: M, notes: M) => Promise<void>,
  make: () => readonly unknown[] = cells,
): Promise<string[]> {
  const said: string[] = [];
  const keep = { i: console.info, w: console.warn, e: console.error };
  const grab = (...a: unknown[]) => void said.push(a.map(String).join(" "));
  console.info = grab;
  console.warn = grab;
  console.error = grab;
  _reset();
  try {
    const list = make();
    const [ui, notes] = list;
    const app = await aio.run({
      appId,
      cells: list as never,
      persistDebounceMs: 10_000,
    });
    try {
      await fn(app, ui as unknown as M, notes as unknown as M);
    } finally {
      await app.close();
    }
  } finally {
    _resetAioRuntime();
    _reset();
    Object.assign(console, { info: keep.i, warn: keep.w, error: keep.e });
  }
  return said;
}

Deno.test({
  name:
    "cross-tab adopt: a persist:'none' cell and a filtered-out field keep " +
    "this tab's live values; the persisted part is adopted",
  async fn() {
    storage.clear();
    const KEY = "aio:rvlive1";
    const said = await withApp("rvlive1", async (app, ui, notes) => {
      // Neither change is stored — so neither is "dropped" by adoption.
      await ui.setDraft("half-typed message");
      await notes.login("session-token");
      // Another tab saves a note.
      storage.set(
        KEY,
        JSON.stringify({ rvNotes: { items: ["from-B"] }, __versions: {} }),
      );
      storageEvent(KEY);
      const s = app.getState() as St;
      assertEquals(s.rvNotes.items, ["from-B"]);
      assertEquals(s.rvUi.draft, "half-typed message");
      assertEquals(s.rvNotes.token, "session-token");
    });
    assert(
      !said.some((l) => /DROPPED/.test(l)),
      `nothing stored was dropped, yet it said so: ${said.join("\n")}`,
    );
  },
});

Deno.test({
  name: "cross-tab adopt: another tab's first save of an UNCHANGED empty " +
    "store does not drop this tab's pending change",
  async fn() {
    storage.clear();
    const KEY = "aio:rvlive2";
    const said = await withApp("rvlive2", async (app, _ui, notes) => {
      await notes.add("mine"); // pending (long debounce)
      // Tab A, booted on the same empty store, saved its defaults because a
      // non-persisted part of it changed.
      storage.set(
        KEY,
        JSON.stringify({ rvNotes: { items: [] }, __versions: {} }),
      );
      storageEvent(KEY);
      assertEquals((app.getState() as St).rvNotes.items, ["mine"]);
      _flushPendingPersist();
      assertEquals(JSON.parse(storage.get(KEY)!).rvNotes.items, ["mine"]);
    });
    assert(
      !said.some((l) => /DROPPED/.test(l)),
      `nothing was dropped, yet it said so: ${said.join("\n")}`,
    );
  },
});

Deno.test({
  name: "cross-tab adopt: a non-persisted field a cell's onRestore derives " +
    "from the adopted data is the derived value, not this tab's old one",
  async fn() {
    storage.clear();
    const KEY = "aio:rvlive3";
    type Counted = { items: string[]; count: number };
    const counted = () =>
      [
        cell("rvCounted", {
          state: { items: [], count: 0 } as Counted,
          persist: { exclude: ["count"] },
          onRestore: (s: Counted) => {
            s.count = s.items.length;
          },
          methods: {
            add(s: Counted, v: string) {
              s.items = [...s.items, v];
              s.count = s.items.length;
            },
          },
        }),
      ] as const;
    await withApp("rvlive3", async (app, add) => {
      await add.add("one");
      _flushPendingPersist();
      storage.set(
        KEY,
        JSON.stringify({
          rvCounted: { items: ["a", "b", "c"] },
          __versions: {},
        }),
      );
      storageEvent(KEY);
      const s = app.getState() as { rvCounted: Counted };
      assertEquals(s.rvCounted, { items: ["a", "b", "c"], count: 3 });
    }, counted);
  },
});

Deno.test({
  name: "cross-tab adopt: an onRestore may write the live state put back " +
    "for a persist:'none' cell (it is not this tab's frozen committed copy)",
  async fn() {
    storage.clear();
    const KEY = "aio:rvlive4";
    type Panel = { panel: string; seen: number };
    const panel = () =>
      [
        cell("rvPanel", {
          state: { panel: "start", seen: 0 } as Panel,
          persist: "none",
          onRestore: (s: Panel) => {
            s.panel = "home";
          },
          methods: {
            go(s: Panel, v: string) {
              s.panel = v;
              s.seen++;
            },
          },
        }),
        cell("rvStored", {
          state: { items: [] as string[] },
          methods: {},
        }),
      ] as const;
    const said = await withApp("rvlive4", async (app, p) => {
      await (p as unknown as { go(v: string): Promise<void> }).go("settings");
      storage.set(
        KEY,
        JSON.stringify({ rvStored: { items: ["from-B"] }, __versions: {} }),
      );
      storageEvent(KEY);
      const s = app.getState() as {
        rvPanel: Panel;
        rvStored: { items: string[] };
      };
      assertEquals(s.rvStored.items, ["from-B"]);
      // The hook ran over this tab's live slice: its write landed, the
      // field it did not touch kept the live value.
      assertEquals(s.rvPanel, { panel: "home", seen: 1 });
    }, panel);
    assert(
      !said.some((l) => /read only|read-only|Cannot assign/i.test(l)),
      `an onRestore write threw on the put-back state: ${said.join("\n")}`,
    );
  },
});
