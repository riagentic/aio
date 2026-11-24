# Methods — Sync, Async, and Selectors

> v2: methods is the one style — see
> [docs/upgrade/restructure.md](../upgrade/restructure.md) for migration from
> `actions:`/`reduce:`/`machine:`/`generators:`.

The one way to build aio cells. No action catalogs, no effect catalogs, no
switch/case. Just methods that mutate state.

## Quick example

```ts
import { aio, cell } from "aio";

const todo = cell("todo", {
  state: {
    items: [] as { text: string; done: boolean }[],
    filter: "all" as "all" | "active" | "done",
  },
  methods: {
    add(s, text: string) {
      s.items.push({ text, done: false });
    },
    toggle(s, idx: number) {
      s.items[idx].done = !s.items[idx].done;
    },
    setFilter(s, filter: "all" | "active" | "done") {
      s.filter = filter;
    },
    async sync(s) {
      await fetch("/api/todos", {
        method: "POST",
        body: JSON.stringify(s.items),
      });
    },
  },
  selectors: {
    filtered: (s) =>
      s.filter === "all"
        ? s.items
        : s.items.filter((i) => (s.filter === "done" ? i.done : !i.done)),
    remaining: (s) => s.items.filter((i) => !i.done).length,
  },
});

await aio.run({ cells: [todo] });
todo.add("buy milk");
todo.toggle(0);
const count = todo.remaining(); // → 0
```

After `aio.run()`, call methods and selectors directly on the cell — no
`dispatch()`, no passing state.

---

## Sync methods

Receive mutable state (Immer draft). Mutate in place:

```ts
methods: {
  increment(s, by = 1) {
    s.count += by
  },
  addItems(s, items: Item[]) {
    s.items.push(...items)
    s.total = s.items.reduce((sum, i) => sum + i.price, 0)
  },
}
```

All mutations within one method call = one atomic action. The method name
becomes the action type: `increment` → `counter:increment`.

**What you can do:** mutate any property, nested objects, array methods (`push`,
`splice`, `sort`), delete properties — anything Immer supports.

**What does not survive a restart:** deleting a key that `state:` declares
(`delete s.x`, or `s.x = undefined`) — restore fills every declared key back in
with its default. Set it to `null` instead (declare it `null as T | null`), or
remove it from `state:`. Adding a key under an object `state:` declares with
keys (`opts: { a: 1 }`, then `s.opts.b = 2`) is shape drift on the next boot;
declare an object whose keys are data as `{}`. Both are warned about at the
write, in dev and production, once per path.

**What you cannot do:** async operations, access other cells' state.

### Returning a value

A sync method can **return a value**, and `await cell.method()` resolves with it
— no need to make the method `async` just to hand something back:

```ts
methods: {
  addItem(s, item: Item): string {
    const id = crypto.randomUUID()
    s.items.push({ ...item, id })
    return id                       // ← the new id
  },
}

const id = await cart.addItem({ name: "Book", price: 12 })
//    ^? string
```

- The type is inferred: `addItem` → `Promise<string>`, a void method →
  `Promise<void>`. Annotate the return (`: string`) when TS can't infer it.
- Effects go through `s.$do(...)`, never the return — so a method can schedule
  an effect **and** return a value in the same call. (Deprecated: returning a
  schedule/own effect still schedules it — `await` resolves `undefined` — with a
  one-time hint; `aiol --safe-fix` rewrites it.)
- Returning a slice of draft state (`return s.items[id]`) is safe — the value is
  snapshotted, so it survives past the method (no revoked-proxy surprises).
- **Return values cross the network bridge.** When a **browser or Electron
  client** calls a method that runs on the **server**, the return value is
  transported back in the action's ack frame — the client's `await` resolves
  with the real value (same as in-process callers get). Async methods work too:
  the value settles when the method _completes_, not when it starts.
  ```ts
  // In a browser component — resolves with the server method's return:
  const id = await cart.addItem({ name: "Book", price: 12 }); // ← "a1b2-…"
  ```
- **The value must be JSON-serializable to cross the wire.** Plain
  objects/arrays/primitives transport fine. In-process callers always get the
  raw value; only the network boundary requires JSON. (Reading the resulting
  **state reactively** remains the idiomatic choice when what you need is
  already synced to the client.) Two distinct failures, both loud:

  - **Cannot travel at all** — a bare function or symbol, a `BigInt` anywhere in
    the value, or a circular structure. The client `await` resolves `undefined`
    and the server warns.
  - **Travels, but CHANGED.** JSON silently rewrites more than it refuses, and
    the framework names every conversion by path (`value.due: Date → string`) in
    a warning rather than letting the caller receive a different value than the
    method returned:

    | Returned                               | The caller actually receives    |
    | -------------------------------------- | ------------------------------- |
    | `Date`                                 | ISO string                      |
    | `Map` / `Set` / `RegExp` / `Error`     | `{}`                            |
    | a class instance                       | a plain object (prototype gone) |
    | `Uint8Array`                           | `{"0":1,"1":2,…}`               |
    | `NaN` / `±Infinity`                    | `null`                          |
    | `-0`                                   | `0`                             |
    | `undefined` / function / symbol member | the key is absent               |
    | an object with `toJSON()`              | whatever `toJSON()` returned    |

  Return JSON-safe data across the wire (ISO strings for dates, arrays for
  `Map`/`Set`, plain objects for class instances).

- **ARGUMENTS cross the same wire, and the same table applies to them.**
  `todo.due(new Date())` called from a browser reaches the method as an ISO
  **string**; called in a test (or from server code) it arrives as a `Date`,
  because nothing crossed a wire (sync and async methods alike: an in-process
  function or class instance reaches either as itself). That difference is the
  one shape this project treats as worse than a missing feature, so both halves
  are said out loud:

  - A value JSON cannot carry at all — a `BigInt`, a circular structure —
    **refuses the call**, naming it: nothing is sent, nothing is queued, and the
    caller's `await` rejects. (An action that cannot be encoded must never enter
    an offline queue: it would stop that queue on every reconnect.)
  - A value JSON **changes** is named in dev, by path and conversion —
    `todos:due.args[0].at: Date → string` — once per shape. Production behaves
    exactly as before; only the warning is new, and the in-process harness that
    cannot see the loss is where you get told about it.

  The same guard covers `serverFn` arguments and CRDT ops in a `sync: true` cell
  — where it matters most, because the local method already ran with the real
  value while the op that survives a reload carries the converted one.

- **`null` is a value, `undefined` is "nothing".** A method returning `null`
  resolves its caller with `null` — sync and async alike, in process and over
  the wire — so it works as a "not found" sentinel. Only `undefined` (or no
  `return` at all) resolves `undefined`.

### Running effects: `s.$do(effect, ...)`

Methods — sync **and** async — run schedule/own effects through the draft's
`$do` member. `return` is for **values**; `$do` is for **effects** — so one
method can do both:

```ts
methods: {
  startPolling(s) {
    s.polling = true
    s.$do(schedule.every('poll', 30_000, poller.refresh.action()))
  },
  stopPolling(s) {
    s.polling = false
    s.$do(schedule.cancel('poll'))
    return s.stoppedCount   // a VALUE — resolves the caller's await
  },
}
```

`$do` takes one or more effects (`schedule.*` / `own.*`) and throws loudly on
anything else. In a sync method the effects run with the commit; in an async
method they dispatch **immediately** (an `own.set` factory registers in the same
tick). Payloads may reference `s` freely — they are snapshotted to plain data at
capture.

> **Removed in alpha76:** `return schedule.after(...)` (the pre-alpha52 effect
> channel). It ran the effect **and** resolved the caller with `undefined`, so
> one channel silently carried two meanings. A dev boot or a test throws;
> production logs the removal line once per method and still runs the effect.
> `aiol --safe-fix` rewrites it to `s.$do(...)` — see
> [the alpha76 upgrade guide](../upgrade/from-alpha75-to-alpha76.md).

### Referencing the cell inside its own methods: `self()`

When a method schedules an action on **its own cell**, naming the cell inside
its own initializer used to trip TypeScript's self-referential-inference guard
(TS7022/7023). `self()` removes the self-reference entirely:

```ts
import { cell, schedule, self } from "aio";

const cycle = cell("cycle", {
  state: { phase: "work", n: 0 },
  methods: {
    tick(s) {
      s.n += 1;
    },
    skip(s) {
      // self("tick") resolves to THIS cell's tick action at capture — no
      // `cycle.` reference, no TS7022, no annotation.
      s.$do(schedule.after("cycle.next", 0, self("tick")));
    },
    maybeStop(s) {
      if (s.n > 3) s.$do(schedule.cancel("cycle.next"));
    },
    async poll(s) {
      await Promise.resolve();
      s.$do(schedule.after("cycle.retry", 500, self("tick")));
    },
  },
});
```

`self(method, ...args)` builds the `{ type, payload }` descriptor and is
resolved by the dispatching cell; an unknown method name throws at `cell()` when
statically present (`cancelOn: { search: [self("clear")] }`), else at dispatch —
loud both ways. Scheduling **another** cell's action keeps using
`otherCell.method.action(...)`.

(The `CellEffect` type is still exported: it is the type of an effect VALUE,
which is what `s.$do(...)` takes — a helper that BUILDS an effect for a method
to hand over annotates its return with it.)

---

## Async methods

Same signature as sync, but the state argument is a **live Proxy** that batches
mutations:

```ts
methods: {
  async checkout(s) {
    s.status = 'loading'                       // dispatches immediately
    const order = await placeOrder(s.items)    // s.items reads CURRENT state
    s.orderId = order.id                       // dispatches after await
    s.status = 'done'                          // dispatches after await
  },
}
```

**Writes are batched** — consecutive assignments in the same sync frame produce
one action. Each `await` boundary starts a new batch, and so does a call to
another method or `s.$do(...)` mid-frame (or another call reading state): the
writes made so far may commit first, so they never land after an action issued
later. A method called in the FIRST frame (before the first `await`) runs after
that whole frame, and reads all of its writes — on the server, under
`bootCells`, and under `testCell` alike.

> ### Keep a method prompt — the one rule that decides UI feel
>
> A method body runs on the server's single dispatch path, so the time it spends
> is time **every** connected client's next action waits. Three cases:
>
> | The work is…                                     | Do this                                                                       |
> | ------------------------------------------------ | ----------------------------------------------------------------------------- |
> | fast (a few ms of state shaping)                 | just write it — this is the common case                                       |
> | I/O of BOUNDED size (a fetch, one file, a query) | `async` + `await` — the runtime waits, your thread doesn't                    |
> | a directory WALK, or a large read                | `await blocking(id, fn, arg)` — I/O by type, CPU-and-syscall-bound by latency |
> | CPU-bound or a sync-only API                     | `await blocking(id, fn, arg)` — a real worker thread                          |
> | every method here can be heavy                   | `worker: true` on the cell — its own thread ([cell workers](cell-workers.md)) |
>
> The first two rows are the one people conflate. "I/O" reads as "the runtime
> waits, so this is free" — true of a fetch, false of a recursive `stat` walk,
> which holds the single dispatch path for as long as it runs. A field report
> put a 1.3 GB tree walk in a cell method on the strength of that row, and the
> CPU warning two paragraphs down did not read as being about it.
>
> Same idea for big collections: `s.map[k] = v` ships one key, while
> `s.map = { ...s.map, [k]: v }` re-ships the whole object on every commit (a
> spread ARRAY is narrowed back to its adds, so `[...s.list, x]` costs what
> `push` does —
> [delta](../persistence/delta.md#arrays-and-objects-what-gets-re-sent)).
>
> `await` alone does **not** rescue CPU work: awaiting a function that computes
> for 200ms blocks the isolate for 200ms. In dev, aio holds a reduce to one
> frame (16ms) and tells you which action broke it. See
> [performance](../debugging/performance.md#move-it-off-thread).

> ### ⚠️ Every `await` is a commit + render point
>
> This is the one async-method behavior to internalize. When your method hits an
> `await`, aio **commits everything you've written so far** — it dispatches, the
> store updates, and the UI **re-renders** before the awaited promise resolves.
> That's what makes `s.loading = true; await fetch()` show a spinner _during_
> the fetch — genuinely useful, and deliberate.
>
> Two consequences to hold in your head:
>
> 1. **Partial state is visible mid-method.** Everything before an `await` is
>    live to the UI and to other cells while you're still awaiting. If three
>    fields must change together, write them all **in one frame** (no `await`
>    between them), or the UI can render a half-updated state.
> 2. **State is not frozen across an `await`.** Reads after an `await` return
>    the _current_ store (with your pending writes overlaid) — another action
>    may have landed while you were suspended. Don't assume `s.x` is unchanged
>    just because you didn't touch it; re-read it after the `await` if it
>    matters.
>
> Rule of thumb: **gather async results first, then do a contiguous block of
> writes at the end.** Every write lands (writes after any await commit fine —
> the framework guarantees this), but grouping them keeps the intermediate UI
> honest.

**Method-tagged actions** — async writes dispatch `__setMethodName` actions
(e.g., `__setCheckout`), so every batch in time-travel names the method that
produced it.

**Every read = fresh state + your pending writes** (read-your-writes). Reads
through `s` see the committed store with this method's unflushed writes
overlaid, so straight-line code behaves exactly like sync code:

```ts
async poll(s) {
  s.cpu = readCpu()
  s.history.push({ cpu: s.cpu })   // pushes the value set one line up
}
```

No stale copies after `await`, and no stale reads after your own writes — what
you read is exactly what commits.

### Nested writes and arrays

```ts
async updateProfile(s) {
  const profile = await fetchProfile()
  s.user.name = profile.name               // batched into one action
  s.user.settings.theme = profile.theme     // same batch
}

async loadItems(s) {
  const items = await fetchItems()
  s.items.push(...items)     // instrumented array methods work
  s.items.sort((a, b) => a.name.localeCompare(b.name))
}
```

Supported array mutators: `push`, `pop`, `shift`, `unshift`, `splice`, `sort`,
`reverse`, `fill`, `copyWithin`.

A key named `__proto__` (it can only reach state as parsed JSON data) is
readable, but an async method refuses any write whose path runs through it —
`delete s.m.__proto__`, `s.m.__proto__.a = 1`, or `s.y = { ...s.m }` copying it
along with live state. The error names the cell, the method and the path. Rename
such keys where the data enters state (e.g. prefix user-supplied keys:
`"k:" + key`). Assigning a key of that name (`s.c["__proto__"] = v`) is refused
in both method kinds.

An async method's write is capped at **32 path levels** (`s.a.b.….x` counting
every key, `s` excluded) — the same bound restore merges state to. A deeper
write, or a value holding live state from deeper than that, throws at the write,
naming the path and its depth; a sync method has no such cap. Flatten the
structure (an id-keyed map of nodes rather than literal nesting), or make that
write from a sync method.

### Read patterns

The live proxy supports the read patterns you'd expect:

- **Direct property reads** — `s.user.name`, `s.items.length`
- **Spread on objects** — `{ ...s }` returns a plain object with fresh values
- **`Object.keys(s)` / `Object.entries(s)`** — returns plain key/value arrays
- **`JSON.stringify(s)`** — works (ownKeys + getOwnPropertyDescriptor give a
  plain snapshot)
- **Spread & iteration on arrays** — `[...s.items]`, `Array.from(s.items)`, and
  `for (const x of s.items)` all work; each element is the same live value as
  `s.items[i]` (a nested proxy for objects, so writes through it still batch).
- **Array read methods** — `s.items.map`, `.filter`, `.find`, `.findIndex`,
  `.some`, `.every`, `.reduce`, `.slice`, `.concat`, `.includes`, `.indexOf`,
  `.flat`, `.flatMap`, `.forEach`, `.entries`, `.keys`, `.values`, `.join`,
  `.toSorted`, `.toReversed`, `.toSpliced`. They see the **current** state plus
  your pending writes, fresh per call — re-read after an `await` and you get the
  new state.
- **Writing through an element** — every read method (`.find`, `.filter`,
  `.map`, `.forEach`, `.some`, `.every`, `.slice`, iteration, …) hands back the
  **live** element, so
  `s.items.filter((x) => x.done).forEach((it) => { it.q = 0 })` batches exactly
  like `s.items[i].q = 0` — the same as the sync (Immer draft) method. Only the
  stringifying methods (`.join`, `.toString`, `.toLocaleString`) run on a
  snapshot.

For anything that isn't covered (function-valued properties on the state,
unusual array methods), the live proxy throws:

```
[mycell:myMethod] doSomething() is not supported on live async state (s.config) — snapshot first: const copy = { ...s.config }
```

The message names the value it refused and the copy that fits it: an array gets
`[...s.items]`, a plain object `{ ...s.config }`, a `Date` `new Date(s.when)`, a
`RegExp` its `source`/`flags`. Take that snapshot before calling the unsupported
op, then call the op on the snapshot.

### Pitfall: a captured reference does not survive overwriting its container

In a **sync** method, a captured reference keeps the old object — Immer draft
semantics:

```ts
respond(s, ok: boolean) {
  const req = s.pending   // the draft object
  s.pending = null
  use(req.sid)            // still the old sid — req IS the old object
}
```

In an **async** method `s` is a live **path view**: `req` above means "whatever
`s.pending` holds _now_". After `s.pending = null` that is null; after
`s.pending = other` it is the OTHER object. Both are silent wrong data, so the
proxy refuses instead — any use of a reference captured **before this method
overwrote its container** throws:

```
[cell:respond] stale reference: this value was captured from s.pending before the
method overwrote s.pending. …
```

The same applies to a captured array **element** after an index-moving mutator
(`sort`, `splice`, `shift`, `reverse`, …) — the path `s.items[0]` would suddenly
address a different element. (`push` never moves existing elements, so captured
elements stay valid.)

The same goes for **another action** that lands while this method `await`s: a
row held across the `await` is refused
(`… before another action re-addressed
the rows of s.items …`) when that action
moved rows across its slot (`unshift`, `sort`, a `filter` removing an earlier
row) or removed it. A row that was only edited — by you or by the other action —
stays valid. Re-find the row after the `await`
(`s.items.find((r) => r.id === id)`) instead of holding it across one: the one
case the check cannot see is a slot whose row was replaced by a brand-new object
with no other row shifting.

A **loop** over an array the method replaces mid-loop is not a stale capture:
`for (const x of s.items.values()) s.items = s.items.filter(…)` finishes over
the array it started on, exactly as in a sync method. Rows it hands out after
the replacement are the old rows — read them freely; a write to one throws
(`… came from a loop over an array this method REPLACED mid-loop …`), because
whether it should land depends on whether the new array kept that row.

The fix is always the same — copy what you need **before** overwriting:

```ts
async respond(s, ok: boolean) {
  const sid = s.pending?.sid          // copy the primitive…
  // …or snapshot the object: const req = { ...s.pending }
  s.pending = null
  if (!sid) return
  const link = await import("./link.server.ts")
  link.answerApproval(sid, ok)
}
```

### The view ends with the call

An async method's `s` — and `s.$live` with it — is **live only until the
method's promise settles**. The stale-capture ledger above is per invocation and
dies with it, by design: nothing outlives the call to keep it consistent. So a
write from a callback that outlived the method — a `setTimeout`, an event
listener, a `.then` nobody awaited — is **refused, by name**, instead of
committing on a view the framework no longer tracks:

```
[cell:respond] write after the method finished: s.status was assigned from a
callback that outlived respond(). An async method's state view is live only
until its promise settles — await the work inside respond(), or dispatch a
method from the callback.
```

(A sync method's draft is revoked by Immer at the same moment; the async view
used to refuse nothing and committed the write — persisted, broadcast,
`ok: true`.) The fix is the one the message names: `await` the work inside the
method, or have the callback call a method (`cell.finish(result)`), which gets a
live view of its own.

Fresh reads stay legal: `s.pending = {...}; s.pending.sid` re-fetches through
`s` and sees the new object — only references **held across** the overwrite trip
the check.

### Effects from async methods

`s.$do` works identically in async methods — and dispatches the effect
**immediately**, so a retry can be armed mid-method:

```ts
async fetchData(s) {
  try {
    s.data = await api.getData()
  } catch {
    s.retries += 1
    s.$do(schedule.after('fetch.retry', s.retries * 2000, self('fetchData')))
  }
}
```

The method's `return` stays a pure value channel: whatever it returns resolves
the caller's `await inventory.checkStock(...)`. (The deprecated return-an-effect
channel still works on the whole 1.x line, with a one-time hint;
`aiol --safe-fix` rewrites it.)

### Follow-up actions: don't reach for setTimeout

To trigger another action when a method finishes, **never** write
`setTimeout(() => cell.other(), 0)` — it escapes the action log, time-travel,
and cancellation. The sanctioned tools:

| You want…                           | Use                                                |
| ----------------------------------- | -------------------------------------------------- |
| "after this, dispatch X"            | `s.$do(schedule.next('id', self('other')))`        |
| a multi-step sequential workflow    | an [async method](#workflows-in-async-methods)     |
| debounce / retry / polling          | `schedule.after` / `schedule.every` (id = replace) |
| own a watcher / socket / subprocess | `s.$do(own.set('cell:id', factory))` (AIO-382)     |

### Owning native resources: `own.set` (AIO-382)

Methods are reducers — they have no place to keep a file watcher, socket, or
subprocess handle. Don't park disposers in module-scope variables; return an
`own.set` effect. It has the exact replace contract `schedule.after` has for
timers, extended to disposables:

```ts
import { cell, own } from "aio";
import { onChange, watchDir } from "./watcher.ts";

const workspace = cell("workspace", {
  state: { dir: "" },
  methods: {
    async setWorkspace(s, dir: string) {
      s.dir = dir;
      // Same id ⇒ the previous watcher's disposer runs first. All slots are
      // disposed on cell disable and on app shutdown — no manual teardown.
      s.$do(own.set("workspace:watcher", () => watchDir(dir, onChange)));
    },
    close(s) {
      s.$do(own.dispose("workspace:watcher"));
    },
  },
});
```

**Read `own.set` as "register, replacing and disposing anything already under
this key".** Re-using a key is not an error and not a no-op: the previous
resource's disposer runs first. That is what makes it safe to call on every
change — but if the disposer tears down something the new resource needs (one
app's `close()` stopped a server process, so re-registering after a crash
SIGTERMed the freshly started one), give each resource its own id. Dev warns,
once per key, when a `set` displaces a live resource.

When replacing IS the point — one workspace watcher, swapped whenever another
folder opens — say so at the call, and that call stays quiet:

```ts
s.$do(own.set("workspace:watcher", () => watchDir(dir, onChange), {
  replace: true, // one watcher at a time: the previous one is disposed, silently
}));
```

`{ replace: true }` changes nothing about what happens (the previous disposer
still runs first); it only tells dev that the replace was intended, for that
call. Every other `own.set` of the key still warns, and an unknown option or a
non-boolean `replace` throws. `aiol`'s constant-key rule accepts it too, so it
replaces an `// aiol-ok: one … at a time` comment.

**Getting a value back out of the factory** (a pid, a port, a handle the UI must
show): the factory's return value is the DISPOSER — it does not flow into state,
and it deliberately can't. An effect that wrote state directly would be a hole
in `(state, action) → (state, effects)`: the write would be invisible to the
reducer, untracked by patches, and unreplayable. The factory runs in the
runtime, so it calls a method with what it learned:

```ts
methods: {
  start(s: { pid: number | null }) {
    s.pid = null;
    s.$do(own.set("srv:proc", () => {
      const proc = spawnServer();
      srv.started(proc.pid); // ← a normal method call: tracked, patched, replayable
      return () => proc.kill();
    }));
  },
  started(s: { pid: number | null }, pid: number) {
    s.pid = pid;
  },
}
```

That keeps the handle in exactly one place (the `own` slot) and the _fact_ about
it in state, instead of splitting the two across a module-scope variable and an
effect.

The factory runs in the runtime (not in the reducer) and may return a disposer
function or a closeable object (`{ close() }` / `{ dispose() }`). The effect
itself is plain data — the factory travels out-of-band, so on time-travel replay
the runtime skips re-acquisition instead of resurrecting watchers. Prefix ids
with the cell name (`cell:resource`) — disable cleanup matches the cell name
itself and the `:` delimiter (`mycell` and `mycell:sock`, never `mycellOther`),
exactly like schedule ids.

**From a `worker: true` cell, `own` runs in the worker.** The factory is
executed, and its disposer is run, on the thread that owns the handle — which is
the only correct isolate: the factory closes over worker-local state, and a
subprocess or `Deno.dlopen` handle opened there cannot be closed from elsewhere.
Slots are disposed when the worker closes (app shutdown, or the cell being torn
down), right after its `onDestroy`.

Two consequences worth knowing:

- Ids are per-isolate. A worker cell's `own.set("dev:handle", …)` and a main
  cell's `own.set("dev:handle", …)` are **different slots** — they do not
  replace each other. Prefix with the cell name and this cannot bite.
- `schedule` effects still travel to the main isolate (the scheduler is one
  process-wide runtime); only `own` stays local.

(Before v1.0.0-alpha49 an `own` effect from a worker cell was posted to the main
isolate, where nothing handled it: the factory never ran, and nothing was
logged. If you have a worker cell that "never opened its device", this was why.)

### Error handling

> **Sync and async methods differ on `throw` — this is the one place they do.**
> A **sync** method is one Immer recipe: if it throws, the draft is discarded
> and **nothing it wrote is kept**. An **async** method commits incrementally,
> so everything it wrote — before _and_ after an `await` — is already state by
> the time it throws.
>
> ```ts
> refuse(s) {                       // SYNC
>   s.problems.push('too large')    // ← discarded by the throw below
>   throw new Error('too large')    // state: problems is still []
> }
>
> async refuse(s) {                 // ASYNC
>   s.problems.push('too large')    // ← kept
>   throw new Error('too large')    // state: problems has the entry
> }
> ```
>
> **So you cannot record why you refused _and_ throw from a sync method.** To
> tell a caller "no, and here is why", pick one:
>
> - **throw** — the caller's `await` rejects with your message. Use when the
>   caller can handle it. Nothing is written, which is usually what you want for
>   a guard.
> - **record and return** — write the reason to state and return normally. Use
>   when the reason belongs in the UI. Works in both forms.
> - **both** — make the method `async`; its writes survive the throw.

If an async method throws, mutations before the error are already dispatched.
The framework dispatches a `{Prefix}:__error` action (hidden from time-travel):

```ts
async riskyOp(s) {
  s.status = 'processing'    // dispatched
  await mightFail()          // throws!
  s.status = 'done'          // never reached
}
// Result: status is 'processing', error logged
```

Use try/catch for cleanup:

```ts
async riskyOp(s) {
  s.status = 'processing'
  try {
    await mightFail()
    s.status = 'done'
  } catch (e) {
    s.status = 'error'
    s.error = String(e)
  }
}
```

### How long may an async method run?

`effectTimeoutMs` (default `30000`, `0` = forever) is the ceiling, and it bounds
**both** sides of the same call: the framework stops tracking the effect, and
`await cell.method()` rejects.

For a method that is long-running **by nature**, say so on the cell:

```ts
cell("wallet", {
  state: { balance: 0 },
  long: ["refresh"], // ← checked against the method list at cell() time
  methods: { async refresh(s) {/* minutes; still cancellable */} },
});
```

`long:` is the spelling to reach for. The other one —
`perfBudget: { methods: { "wallet:refresh": { timeout: 300_000 } } }` — still
works and is the right tool for a specific NUMBER, but it is keyed by a string
in another file that no rename follows and nothing checks. `aiol` flags a
`perfBudget.methods[…].timeout` naming a local cell's method and names the
`long:` line that replaces it.

For a method whose duration is **unknown** — a network round-trip that is
usually fast and occasionally not — make the ceiling a report instead of a
rejection: `perfBudget: { methods: { "wallet:refresh": { timeout: "warn" } } }`.
The caller keeps awaiting; at the default ceiling one `warn` names the method
and the elapsed time. The default stays reject, because a method that silently
never settles must not hang a caller forever.

Neither side **cancels** anything — the method keeps running, and if it
finishes, its writes still commit. What you lose is the return value and the
framework's attention:

```
wallet:refresh: stopped waiting after 30000ms. The call gave up; the METHOD
did not — it may still be running, and if it finishes its writes will still
commit, without a return value reaching this caller. Fix: long: ["refresh"]
on cell("wallet") (no ceiling), or perfBudget.methods["wallet:refresh"]
.timeout: "warn" (report at 30000ms, keep waiting) or a number. Under
transaction: { serialize: true } the still-running method HOLDS the cell's
mutex, so every later async call on it queues behind it and burns its own
ceiling — one slow method cascades. Or fetch outside and commit with a sync
reducer (docs/state/methods.md).
```

That matters for what you do next: starting the work again on timeout can leave
two runs writing the same state. Either raise the ceiling for genuinely long
work, or make the method itself the guard (a `running` flag, `cancelOn` + a
`s.$signal` check) rather than treating the timeout as a cancellation. Under
[`transaction: { serialize: true }`](transactional-methods.md#concurrency) the
cost is higher still: the orphaned method holds the cell's mutex until it
settles, so one slow RPC stalls every later async call on that cell.

If a method is routinely near the ceiling, it usually wants to be a job with a
progress field rather than a call somebody awaits — or, for network I/O, the
pattern below.

### Network I/O: fetch outside, commit with a sync reducer

**This is the canonical pattern for network I/O.** An `await fetch()` inside an
async method puts a remote server's latency on the call ceiling, on the
transaction mutex, and on every caller. Do the I/O where nothing is waiting on
state, and commit the result through a sync method — a pure reducer that cannot
time out, cannot hold a mutex, and replays deterministically:

```ts
const RPC = "https://rpc.example";

const wallet = cell("wallet", {
  state: { balance: 0, fetchedAt: 0, error: "" },
  methods: {
    // The reducer: synchronous, no I/O, commits in one dispatch.
    setBalance(s, balance: number, at: number) {
      s.balance = balance;
      s.fetchedAt = at;
      s.error = "";
    },
    setError(s, message: string) {
      s.error = message;
    },
    // Arm the poller. `own.set` gives the timer an owner: re-arming under the
    // same id disposes the previous one, and cell disable / app shutdown
    // dispose it too — which a module-scope `setInterval` never gets.
    watch(s, address: string) {
      s.$do(own.set("wallet:poll", () => {
        const t = setInterval(() => refreshBalance(address), 30_000);
        return () => clearInterval(t);
      }));
    },
  },
});

// The I/O lives OUTSIDE the cell — a route, an effect, a schedule, a component.
export async function refreshBalance(address: string): Promise<void> {
  try {
    const res = await fetch(`${RPC}/balance/${address}`);
    const { lamports } = await res.json();
    await wallet.setBalance(lamports, Date.now());
  } catch (e) {
    await wallet.setError(String(e));
  }
}
```

> **Why `own.set` and not `schedule.every`?** `schedule.*` re-dispatches an
> **action** (`schedule.every(id, ms, action)` — an id, then the interval, then
> the action). Reach for it when the tick IS a method of a cell. Here the tick
> is a plain function that must not go through dispatch at all, so the timer is
> an owned resource instead. Either way the timer has an id and an owner — never
> a bare `setInterval` in module scope.

What it buys: the ceiling never fires (nothing awaits the network through a
method), `serialize` has nothing to hold, the write is one atomic commit, and
the reducer is testable with `testCell` without a network. Reach for an async
method when the work must read **and** write state around an `await`
(read-modify-write with `transaction` semantics); reach for this pattern when
the work is "get a value from somewhere, then store it" — which is most of
network I/O.

---

## Workflows in async methods

Multi-step workflows are standard JavaScript: an async method plus three helpers
from `aio` — `until`, `race`, `sleep`.

| Helper               | Signature                                                     | Use                                                                                      |
| -------------------- | ------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `until(pred, opts?)` | `(() => boolean, { timeoutMs?, intervalMs?, msg?, signal? })` | Wait for a state condition — throws `UntilTimeoutError` (default 30s) instead of hanging |
| `race(branches)`     | `({ name: Promise \| ms }) → { winner, value }`               | First branch to settle wins; `timeout: ms` sugar adds a timeout branch                   |
| `sleep(ms)`          | `(ms) → Promise<void>`                                        | Plain observable pause                                                                   |

```ts
import { cell, race, until } from "aio";
import { api } from "./api.ts";

const checkout = cell("checkout", {
  state: { status: "idle", orderId: null as string | null, confirmed: false },
  methods: {
    async place(s, item: string) {
      s.status = "placing";
      const order = await api.placeOrder(item);
      const r = await race({ ok: until(() => s.confirmed), timeout: 30_000 });
      if (r.winner === "timeout") {
        s.status = "expired";
        return;
      }
      s.orderId = order.id;
      s.status = "placed";
    },
  },
});
```

Each `await` is a commit + render point (see above), so every step is visible in
the UI and in time-travel — no special workflow syntax needed.

### Patterns

**Retry with backoff** — either inline:

```ts
async fetchData(s, url: string) {
  for (let attempt = 0; attempt <= 3; attempt++) {
    try {
      s.data = await fetch(url).then((r) => r.json());
      return;
    } catch {
      if (attempt === 3) { s.error = "failed after 4 attempts"; return; }
      await sleep(1000 * 2 ** attempt);
    }
  }
}
```

— or via the scheduler (survives across dispatches, replace-by-id):
[`schedule.backoff` / `schedule.poll`](scheduling.md).

**Polling** — don't `while (true)` inside a method; let the scheduler own the
loop and re-arm each tick:
[Backoff on rate-limit](scheduling.md#backoff-on-rate-limit-dynamic-polling).

**Wait for another cell** — watch state, not actions:

```ts
async settle(s) {
  await payment.charge(s.total);            // direct call, typed Promise
  await until(() => payment.chargeId !== null, { timeoutMs: 10_000 });
  s.status = "settled";
}
```

## Cancellation — `cancelOn` + `s.$signal`

Declare which foreign actions abort a running async method. The method observes
the abort through `s.$signal` (an `AbortSignal`) — annotate the draft with
`& MethodDraftMeta` (from `aio`) to type it:

```ts
import { cell, type MethodDraftMeta } from "aio";
import { cart } from "./cell/cart/index.ts";

type CheckoutState = { status: string };
type Item = { id: string };
const url = "https://api.example.com/orders";

const checkout = cell("checkout", {
  state: { status: "idle" as string },
  cancelOn: { place: [cart.clear] }, // cart.clear aborts a running place()
  methods: {
    async place(s: CheckoutState & MethodDraftMeta, item: Item) {
      s.status = "placing";
      const r = await fetch(url, { signal: s.$signal }); // abortable IO
      if (s.$signal.aborted) {
        s.status = "cancelled";
        return;
      }
      s.status = "placed";
    },
  },
});
```

- `cancelOn: { methodKey: [triggers] }` — triggers are bound methods
  (`cart.clear`, preferred) or `.type` strings.
- `s.$signal` is always present at runtime, in sync and async methods alike, and
  the type says so — plain `s.$signal.aborted`, no `!` and no `?.`. (It was
  `Partial` until alpha76 on the stated grounds of TS variance; that was wrong,
  and `s.$signal!` was on its way to being the permanent idiom. Code that still
  writes `!` or `?.` keeps compiling.)
- Pass it to every abortable API (`fetch`, `until({ signal })`) and check
  `aborted` after each `await` before writing terminal state.
- Naming a method that is missing or sync throws at `cell()` — a `cancelOn` that
  can never fire is a bug, not a no-op.

### `"self"` — newest wins

"A new navigation cancels the scan still running" is the most common async shape
in a browsing UI: search-as-you-type, folder scans, autocomplete, tile loads.
Write it as `"self"`:

```ts
const disk = cell("disk", {
  state: { path: null as string | null, entries: [] as string[] },
  cancelOn: { open: "self" }, // a new open() aborts the ones still running
  methods: {
    async open(s: DiskState & MethodDraftMeta, path: string) {
      s.path = path;
      const entries = await scanFolders(path, s.$signal);
      if (s.$signal.aborted) return; // superseded — drop the stale results
      s.entries = entries;
    },
  },
});
```

`"self"` can only ever abort calls that are **already running**, never the one
that triggers it: triggers fire while the action reduces, and the incoming call
is tracked one step later. Mix it with other triggers freely —
`cancelOn: { open: ["self", nav.leave] }`.

It also expresses what a self-reference cannot: inside a `cell()` literal the
cell's own bound methods do not exist yet, so `cancelOn: { open: [disk.open] }`
is unwritable.

## Long-running server work

Minutes-long work — a filesystem scan, a build, an import — is a normal method,
not a special construct. Four things make it behave:

| Need                   | Do this                                                                                                                        |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| Raise the ceiling      | `long: ["open"]` on the cell (checked against its methods; see above)                                                          |
| Network I/O            | Don't await it in a method — [fetch outside, commit with a sync reducer](#network-io-fetch-outside-commit-with-a-sync-reducer) |
| A cancel path          | `cancelOn` (`"self"` for supersession, a `stop` method for an explicit cancel button)                                          |
| A "still working" sign | Write a state field before the first `await` — clients see it on the next commit                                               |
| Don't clobber          | After every `await`, check `s.$signal.aborted` **before** writing terminal state                                               |

The last row is the one that bites. A method that resumes after an `await` is
writing into state that other calls and other actions have moved on from, so a
late write from a superseded run can overwrite a fresh one. `cancelOn` +
`$signal` is the framework's answer; a `if (s.path !== path) return;` path guard
is the same idea written by hand, and is worth adding on top when the identity
of the work (which folder, which query) is what decides staleness.

Cancellation is cooperative — pass `s.$signal` into the work itself so it
actually stops. Subprocesses take it directly:

```ts
// disk.server.ts — a Deno-only module, dynamically imported by the method
export async function scanFolders(path: string, signal?: AbortSignal) {
  const cmd = new Deno.Command("du", { args: ["-sk", path], signal });
  const { stdout } = await cmd.output(); // signal kills the child process
  return parse(new TextDecoder().decode(stdout));
}
```

An aborted `output()` still resolves, with the stdout written before the kill —
[cookbook recipe 22](../basics/cookbook.md#22-a-subprocess-with-a-timeout-and-a-stop-button)
adds a timeout, keeps that partial output, and names the
grandchild-holds-the-pipe trap.

See [`examples/disk`](../../examples/disk/) for the whole shape — subprocesses
from a cell, supersession, cancel, and the `.server.ts` boundary — and
[imports](../build/imports.md) for why the Deno-only half lives in its own file.

For the desktop pattern "reveal in file manager" / "open in browser", don't
re-derive the per-OS launcher — `openExternal(target)` from `aio/server` covers
files, folders and URLs (`open`/`start`/`xdg-open`), and rejects loudly when the
desktop refuses. A relative path is resolved against the app's working
directory; on Windows the program that opens it starts in the Windows directory
instead, so that it never holds the install folder an update has to move. The
other direction — "let the user CHOOSE a path" — is `pickFile()` /
`pickDirectory()`, and a child process you can stream, pause and cancel as a
tree is `spawn()`. Both are on `aio/server`; see
[desktop jobs](../clients/desktop-jobs.md).

## Guard lines — machine states without a machine

A status guard is one line of plain code, with the same guarantee the old
`machine:` config gave:

```ts
methods: {
  start(s) {
    if (s.status !== "idle") return;   // ignored in any other state
    s.status = "running";
  },
},
```

`status` is a state field you own — render it directly (`{cell.status}`), assert
it in tests with `t.expect.state((s) => s.status === "running")`.

---

## Is it running? — `cell.$pending()`

```tsx
function Scanner() {
  const busy = jobs.$pending("scan"); // reactive: re-renders when it changes
  return (
    <button disabled={busy > 0}>
      {busy > 0 ? `Scanning (${busy})` : "Scan"}
    </button>
  );
}
```

One app hand-rolled ten of these as booleans across five cells, each set at the
top of a method and reset in a `finally` — ten chances to forget — and then
replicated, persisted and migrated them like real domain state, which they are
not.

A **count**, not a flag. The fourth hand-rolled one was wrong in exactly the way
a boolean has to be: two readings overlapped, so the first to finish declared
silence while the speakers were still going.

`$pending(method)` counts calls to that method; `$pending()` counts the whole
cell. It is **not state**: never broadcast, never persisted, never migrated, and
it does not appear in the cell's shape.

It reports **this runtime**. On the server that is the executor's in-flight
calls; in a browser it is that browser's own outstanding calls — which is what a
spinner in that browser is actually about. aio was already bracketing both; the
count was simply never exposed.

A method that **throws** still releases its count — the `finally` everyone
forgets, and the one case where a stuck spinner would hide the failure people
most want to see.

## Overlapping calls — `concurrency` and `ttl`

Every app needs an answer to "what if this async method is called again while it
is still running", most need two or three different ones, and none of them
should be writing the plumbing. One app had **three** hand-written answers, and
the comment on one records that its first-wins guard was itself a bug.

```ts
cell("search", {
  concurrency: {
    query: "newest", // the new call wins, the running one aborts
    scan: "first", // the running call wins; the new caller adopts its result
    save: "queue", // the new call waits, then runs
  },
  ttl: { fetchUser: 30_000 }, // ms an identical successful call is answered from
  methods: {/* … */},
});
```

`"newest"` **is** `cancelOn: { query: "self" }` — it registers exactly that
trigger, so there is one mechanism and not two that can disagree. Declaring both
for one method is refused.

Aborting does not undo work the other side already did. For rate-limited or paid
APIs, use `"queue"` (or `"first"`) and re-check freshness at the start of the
method.

`"first"` resolves the second caller with the **running call's result**, not
`undefined`. It dedups by the **arguments**, as `ttl` does: `scan("/a")` adopts
a running `scan("/a")`, while `scan("/b")` runs alongside it. Resolving it with
nothing is the bug that report shipped, and the difference between a policy and
a silent drop.

`"queue"` runs every call, one at a time, in order. It is not "drop".

### `ttl`

Within `ttl` milliseconds of a call that **succeeded**, an identical call
returns the previous value without running. Two rules make it a cache rather
than a hazard:

- Keyed by the **arguments** as well as the method, so `fetchUser(1)` never
  answers `fetchUser(2)` — and by exactly the **caller facts** the run that
  produced the result read, anywhere during it (after an `await`, inside a call
  it made, in a `worker: true` cell it called):
  - `serverUser()` — keyed by the whole user object `resolveUser` returned, so a
    field that changes per token (a role, a tenant, an expiry) makes a separate
    entry.
  - `serverRequest()` — keyed by each field read, by its value: a header by name
    (`headers.get("accept-language")`), a cookie by name (`cookies.session`),
    `ip`, `url`, `method`, `via`; iterating or spreading the headers or cookies
    keys on all of them.

  A method that reads none of these is one shared answer for everyone — a ttl
  works as an upstream shield, and `"first"` as a global single-flight. One that
  reads the `session` cookie is shared by every request carrying that cookie and
  by no other; one that reads `accept-language` by every caller of that
  language. Keying on the whole request instead would make every call miss (a
  `referer` or trace header differs per request), and on the user alone would
  hand a cookie-derived answer across anonymous callers. `"first"` learns what a
  method reads when a run ends: a caller that adopted a run which turned out to
  read a fact it does not share runs its own call, and from then on that method
  dedups on those facts from the start.
- **Failures are never cached.** Caching one would make a single bad minute last
  the whole ttl, which is the opposite of what a ttl is for.

Only **plain data** has a key: strings, booleans, finite numbers, `null`,
`undefined`, arrays and plain objects. Anything else — a function, a symbol, a
cycle, a `Set`/`Map`/`Date`, a class instance, `NaN`/`±Infinity`/`-0`, an array
with holes — means the call is simply not cached and not deduped (by `ttl` or by
`"first"`). `JSON.stringify` would give `new Set([1,2])` and `new Set([3])` the
same key; treating two different calls as the same one is the failure a cache
must not have.

Every caller owns what its `await` returned. A `ttl` hit and a `"first"` adopter
each receive their **own copy** of the shared result, so one caller mutating it
never changes what the next one is told. A result `structuredClone` would change
— a class instance, a function, a client handle — is handed over by reference
instead of being flattened into a lookalike.

Both keys are checked at `cell()` time: an unknown method name, and a **sync**
method (which runs to completion inside one dispatch, so a second call can never
overlap the first and the policy would silently never do anything).

## Guarding the arguments — `args`

A method's TypeScript signature protects the call sites you compile. Nothing
protects `am dispatch`, a hand-written `{ type, payload: { args } }`, a form, a
URL, or an agent — the boundary is untyped at runtime, which is why aio warns
when the arity is wrong.

A frame that states no argument list at all (`{ type }`, `payload: {}`, named
arguments) for a method that declares arguments is refused by `am dispatch`.
Over the WebSocket and the local socket it runs with `undefined`, and the ack
carries a `short` note. `aio.run({ wire: { refuseShortCalls: true } })` makes
those two doors refuse it as well (`ACTION_REFUSED`, nothing runs); an
`args: []` is still the caller stating their arguments. aio's own clients always
send `args`, so this matters only for hand-written ones.

```ts
import { z } from "zod";

cell("user", {
  state: { age: 0 },
  args: { setAge: [z.coerce.number().int().min(0)] },
  methods: {
    setAge(s, age: number) {
      s.age = age;
    },
  },
});
```

**Standard Schema**, not a schema language of aio's own — Zod, Valibot and
ArkType all implement it, so this is the validator your app already uses doing
the job it already does. An app with none of them can pass a plain predicate:

```ts
args: {
  rename: [(v) => (typeof v === "string" && v.length > 0) || "name must not be empty"],
}
```

Rules are **positional**, and `null` skips a position. Arguments past the
declared list pass through untouched — declaring a rule for the first must not
silently forbid the rest.

It **coerces** as well as refuses: a schema returns the parsed value, and that
value is what the method receives. `setAge("42")` from a form arrives as `42`.

A failure names the cell, the method and the position, and the call never runs:

```
[user:setAge] argument 1 is invalid (args.setAge[0]): must be >= 0
```

An **asynchronous** schema is refused by name. This runs on the dispatch path,
which is synchronous for a sync method — awaiting would make one method kind
behave differently from the other, and a schema that silently did not run is
worse than none, because the app believes the boundary is guarded. Use the
schema's sync form, or validate inside the method where you can await.

## One method calling another — `s.$call`

Composition inside a cell is not exotic, and until `s.$call` there were three
ways to express it, all wrong:

| spelling              | what happens                                                                                                                                                                             |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `this.bench(...)`     | cannot type-check — the declared method takes the draft, the callable one does not                                                                                                       |
| `myCell.bench(...)`   | a **second dispatch** with its own draft: your uncommitted writes are invisible to it, and its writes land in a different commit                                                         |
| a module-level helper | works, and takes the body out of `aiol`'s reach — a post-await read there is no longer analysed, so the absence of a warning starts meaning "not analysed" while still reading as "fine" |

That second dispatch is **queued**: it starts after the current action has
committed, on every door (a server, `bootCells`, `testUI` and `testCell` alike).
One consequence follows, and it is consistent everywhere: a queued self-call
**survives its caller's throw**. If `addTwice()` calls `notes.add("a")` and then
throws, the caller is rejected and its own writes are rolled back — but the
queued `add("a")` is its own action and still commits. Both dispatchers say so,
in the same words — a running app on a **warn** line, `testCell` on a debug one
(`self-call notes:add runs although its caller notes:addTwice
threw — the caller's own write is rolled back, the queued self-call commits as
its own action`)
— because the rejection printed beside it says "no state changed", which is true
of the caller and false of the app. If the nested write must share the caller's
fate, use `s.$call` (same draft, same commit) instead.

`s.$call.bench(kind)` is none of those. The sibling's body runs against **your**
draft, in **your** commit:

```ts
methods: {
  bench(s: State, kind: string) {
    s.samples.push({ kind, at: Date.now() })
    return s.samples.length
  },

  async run(s: State & Partial<MethodDraftCalls>) {
    s.status = "running"
    const n = s.$call!.bench("cold")  // sees status === "running"
    await load()
    s.$call!.bench("warm")            // same commit as everything above
    s.status = "done"
  },
}
```

One action, one draft, one state publish. `myCell.bench()` would have been three
of each.

### Types

`$call` is served at runtime on every draft, sync and async. The draft type a
method receives does not declare it, so say so on the draft — with `Partial<>`:

```ts
interface Calls {
  bench(kind: string): number
}

methods: {
  bench(s: State, kind: string) { return 0 },
  async run(s: State & Partial<MethodDraftCalls<Calls>>) {
    const n: number = s.$call!.bench("cold")
  },
}
```

- **`Partial<>` and `!` are both needed.** `s: State & MethodDraftCalls<Calls>`
  without `Partial` does not compile (TS2322, "Property '$call' is missing"): a
  method that REQUIRES a member the draft type does not declare is not a
  `Method<State>`. It is the same shape as `Partial<MethodDraftMeta>`. A bare `s.$call`,
  with no annotation, is TS2339.
- **Without `Partial`, the error also shows up in other files.** Every method of
  that cell reads as possibly undefined where it is called (TS2722, "Cannot
  invoke an object which is possibly 'undefined'"). Look for the TS2322 at the
  annotation; adding `Partial<>` clears both.
- **Or cast at the call**, leaving `s` un-annotated:
  `(s as typeof s & MethodDraftCalls<Calls>).$call.bench("cold")`.
- **The interface lists what you call** — the methods without the draft
  parameter, because `$call` supplies it. Write it out rather than deriving it
  with `typeof methods`: that is circular inside the object literal the methods
  live in (TS7022). When the map is declared elsewhere,
  `Partial<MethodDraftCalls<MethodCalls<typeof helpers>>>` derives it for you.
- **With no type argument** (`s: State & Partial<MethodDraftCalls>`) every
  sibling name resolves and nothing is claimed about its arguments.
- **`State` is a `type` alias**, never an `interface` — an interface has no
  index signature, so a cell refuses it and every field reads as `unknown` (see
  [the traps in Cells](cells.md#cell-config)).

### What it refuses

- **An async sibling from a sync method.** There is no way to await it there,
  and a floating promise would write into the draft after the commit — changes
  landing in somebody else's tick, which presents as "sometimes it works". The
  refusal names the sibling and the fix.
- **A name the cell does not have.** `s.$call.bnech()` says so and lists what is
  available, instead of `undefined is not a function`.
- **A cycle.** `$call` runs the body inline, so `a → b → a` recurses rather than
  queueing. It stops with a sentence about your two methods rather than a stack
  trace through aio's proxy, and names the chain (`a → b → a → …`). Two limits:
  - **32 nested** sibling bodies on the stack at once — a sync cycle, or an
    async one that recurses before its first `await`.
  - **10 000 chained** calls across `await`s — one sibling reached from
    another's body after an `await`, which is what makes an async cycle stop
    instead of spinning forever. It is that high because the same shape is also
    honest recursion: a paginated
    `async fetchPage(s, p) { await io; …; await s.$call.fetchPage(p + 1) }` runs
    every page. An infinite cycle that yields only to microtasks is refused
    within ~40 ms; every link stays alive until the chain settles, so recursion
    deeper than that belongs in a loop.

  Parallel siblings (`await Promise.all(ids.map((id) => s.$call.fetchOne(id)))`)
  are all one step below their caller, so a fan-out of any width counts as one.

`$call` is not a dispatch: no action is journalled for the sibling, and
`cancelOn`, `transaction` and access rules are the CALLER's. If you want the
sibling to be its own action with its own draft — its own access check, its own
journal entry — call it the ordinary way: `myCell.bench(kind)`.

**`s.$commit()` does not fix a second dispatch.** In an async method,
`s.ref = "new"; s.$commit(); await myCell.start()` still runs `start` against
the state from before the write: it reads the old `ref`, measured on a real
server. Only the shared draft sees it: `await s.$call.start()`.

**The sibling runs under your `cancelOn`, not its own.** `start`'s
`cancelOn: { start: [...] }` does not apply when `update` reaches it with
`$call`, because `s.$signal` is `update`'s signal. Give the caller the entry
too, or Cancel stops a direct `start()` and does nothing to an `update()`:

```ts
cancelOn: {
  start: [self("cancel")],
  update: [self("cancel")], // update → $call.start reads update's $signal
},
```

## Selectors

Derived values from cell state:

```ts
const cart = cell("cart", {
  state: { items: [] as { price: number; qty: number }[] },
  methods: {/* ... */},
  selectors: {
    total: (s) => s.items.reduce((sum, i) => sum + i.price * i.qty, 0),
    itemCount: (s) => s.items.length,
    isEmpty: (s) => s.items.length === 0,
  },
});

// After aio.run():
const total = cart.total();
const empty = cart.isEmpty();
```

Selectors are scoped to the cell's state slice automatically. After `aio.run()`
binds the cell, selectors read current state implicitly.

### Keyed map with default

Map-shaped state (`Record<string, T>`) returns `undefined` for keys that haven't
been populated yet, so direct reads need a guard at every call site:

```tsx
<span>{balances.sol[pubKey] ?? 0}</span>; // ?? 0 sprinkled at every read
```

Declare the guarded read once as a plain accessor function next to the cell —
each call reads the reactive getter, so it stays auto-tracked in JSX:

```ts
export const sol = (pubKey: string) => balances.sol[pubKey] ?? 0;
```

```tsx
<span>{sol(item.pubKey)}</span>; // one guard, every read safe
```

---

## Direct calling

After `aio.run()`, methods and selectors are callable directly:

```ts
await aio.run({ cells: [counter] });

await counter.increment(5); // Promise resolves once the dispatch is applied
// (browser: resolves on server ack — state read on the next line is fresh)
counter.reset(); // dispatches counter:reset
counter.isPositive(); // reads state → true
counter.increment.type; // → 'counter:increment'
```

Before `aio.run()`, calling a method does **not** dispatch — it throws,
synchronously, in development and production alike:
`[counter] increment() called before the cell's runtime is booted — add this cell to aio.run({ cells: [...] }), or boot it in a test with testCell/testUI/bootCells before calling its methods.`
There is no runtime to dispatch to, so the only alternative is a write that
silently vanishes — "I clicked and nothing happened, no error anywhere".

To get the raw action object — before or after binding (composition, tests,
`schedule.*`) — use the method's `.action()`: `counter.increment.action(5)`
returns `{ type: "counter:increment", payload: { args: [5] } }`.

### A method call is a round trip — build on your own value

In the browser, state updates after the server's reply, not at the call. Two
quick calls that each compute from the state they read lose a step:

```ts
prefs.setZoom(prefs.zoom + 10); // reads 100, sends 110
prefs.setZoom(prefs.zoom + 10); // still reads 100 (no reply yet), sends 110 again
```

Let the method compute from its own state (`zoomBy(10)`: `s.zoom += 10`, run in
order on the server), or keep the pending value yourself and send that:

```ts
let zoom = prefs.zoom;
const step = () => prefs.setZoom(zoom += 10); // 110, 120 — no lost step
```

`await` the call when the next line must read the new state.

---

## Common Pitfalls

### State in sync methods is a standard Immer draft

The `s` parameter is an Immer draft. Plain JavaScript reads, spreads,
`.map`/`.filter`, `Object.keys`, and `JSON.stringify` all work — they read the
current state of the draft, just like a plain object. The only thing to watch is
that **values you take out of the method** (return values, effect payloads,
`JSON.stringify` results) are snapshots; the live draft stays in the method
body.

```ts
methods: {
  toggle(s) {
    s.done = !s.done;                          // mutation — tracked by Immer
    const count = s.items.length;               // read — works
    const filtered = s.items.filter((x) => x.active); // read — works
    const copy = { ...s, updatedAt: Date.now() };     // read + extend — works
    return { count, filtered, copy };            // values out are snapshots
  },
}
```

**One thing to know:** `JSON.stringify(s)` works for reading, but the result is
a string snapshot at that moment. If you need an object snapshot to pass to a
reducer, use `structuredClone(s)` — Immer drafts aren't structured- cloneable,
so this throws; use the `[...s.items]` / `{...s}` patterns above for cloning.

### Spreading state back into itself works — in sync AND async methods

```ts
async build(s, onProgress) {
  await run("cmake", ["--build", "."], (p) => {
    s.job = { ...s.job, step: p.step };   // ✅ works, same as in a sync method
  });
}
```

In an async method `s` is a _live proxy_ (reads stay correct across awaits), and
spreading it copies nested objects as proxies — historically the store refused
that write. Recorded values are now materialized to plain data at write time, so
the idiom behaves identically to the sync Immer-draft path. The sync/async
equivalence is pinned by a randomized differential test
(`tests/proxy-differential.test.ts`).

Writing the fields directly needs no copy at all and is usually clearer:

```ts
s.job.step = p.step;
s.job.log.push(p.line);
```

### Mutations on returned snapshots are ignored

If you do:

```ts
methods: {
  leak(s) {
    const snap = { ...s };
    snap.x = 99; // no-op — snap is a fresh plain object, not tracked
    return snap;
  },
}
```

The mutation to `snap` is harmless (no state change) because `snap` is a fresh
plain object. aio dispatches the return value as-is, and the caller gets a plain
object with `x: 99` that has no reactive effect. The draft itself was not
mutated; if you wanted to mutate the draft, do it before spreading.

### Effects and state references

Effects run through `s.$do(...)` (see
[Running effects](#running-effects-sdoeffect-)); a `return` is only ever a value
for the caller. Effect payloads can reference state directly — `$do` snapshots
any draft inside the effect at the moment it is captured, before Immer revokes
the draft:

```ts
methods: {
  snapshot(s) {
    s.$do(schedule.after("backup", 1000, backup.save.action(s.items))); // ✅ s.items as of this line
    s.items.push(next); // not in the scheduled payload
  },
}
```

Returning `{ type: "backup:save", payload: { items: s.items } }` instead is not
an effect: the caller's `await` resolves with that object and nothing is
scheduled or dispatched.

An effect whose payload cannot be cloned (a function, a class instance, a DOM
node) never runs — keep effect payloads plain data. In dev and in tests
(`__aioDev`) the `s.$do(...)` call itself throws, naming the effect, so the
method's call rejects; in production the effect is **dropped** with an `ERROR`
log naming the action and the value.

### Async batching and time-travel

Each `await` in an async method creates a new state snapshot:

```ts
async checkout(s) {
  s.status = "validating"  // snapshot 1: { status: "validating" }
  await validate()
  s.status = "charging"    // snapshot 2: { status: "charging" }
  await charge()
  s.status = "done"        // snapshot 3: { status: "done" }
}
```

Time-travel will show 3 separate entries: `__setCheckout` for each batch. This
is by design — each await returns control to the event loop, so the framework
captures state at each boundary.

---

## Generated actions

| Source             | Action type              | Time-travel |
| ------------------ | ------------------------ | ----------- |
| `increment(s, by)` | `counter:increment`      | Yes         |
| `async save(s)`    | `counter:save` (trigger) | Yes         |
| (async write)      | `counter:__setSave`      | Hidden      |
| (async error)      | `counter:__error`        | Hidden      |
