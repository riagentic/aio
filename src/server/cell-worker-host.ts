// cell-worker-host.ts — the WORKER side of a `worker: true` cell.
//
// The worker's entry module is the app's OWN entry, so every cell definition
// and every helper a method closes over exists here exactly as it does on the
// main isolate — no function serialization, no closure limits (unlike
// schedule.blocking, which moves a lone function). `aio.run()` notices it is
// running under a cell-host worker name and hands control here instead of
// booting a server.
//
// This host owns ONE cell's state and runs its methods. It streams the Immer
// patches each commit produces back to the main isolate, which keeps the
// authoritative replica — so persistence, broadcast, time-travel and the wire
// protocol are unchanged and unaware.
//
// What runs where:
//   - this cell's own effects (the async-method `__exec` machinery) run HERE,
//     otherwise the method body would execute on the main isolate again
//   - `own.set`/`own.dispose` run HERE: the factory closure and the resource it
//     opens (a subprocess, an FFI handle, a socket) belong to THIS thread
//   - schedule effects and cross-cell dispatches are forwarded to main, where
//     the scheduler and the other cells live

import { withRefusalCode } from "../state/method-rejection.ts";
import type { WirePatch as Patch } from "../protocol/patch-ops.ts";
import { nameIsTaken } from "../state/cell-helpers.ts";
import { _disableKeepingState, composeCells } from "../state/cell-compose.ts";
import { context } from "../diagnostics/contexts.ts";
import { getRegisteredCells } from "../state/cell-reactive.ts";
import { createDispatch } from "../state/dispatch.ts";
import { _dispatchRefusal } from "./action-ack.ts";
import { createOwnManager } from "../state/own.ts";
import { routeEffect } from "../state/route-effect.ts";
import type { CellDef, Msg } from "../state/cell-types.ts";
import {
  createDeclaredShapeGuard,
  shapeDriftDeciders,
  withShapeGuard,
} from "../state/declared-shape-guard.ts";
import {
  type AmbientContext,
  type FromWorker,
  parseCellWorkerName,
  thrownPayload,
  type ToWorker,
  WORKER_CLOSE_DRAIN_MS,
} from "./cell-worker-protocol.ts";
import {
  _onCallAdopted,
  abortAllInflight,
  notifyMethodCancel,
  settlePending,
} from "../state/method-cancel.ts";
import {
  _trackReads,
  runWithRequest,
  runWithUser,
  type ServerRequest,
} from "./auth-context.ts";
import type { AioUser } from "./aio-types.ts";
import { _setCallTimeouts, registerCall } from "../state/cell-impl.ts";
import { log } from "../diagnostics/logger-api.ts";
import { describeThrown } from "../diagnostics/fmt.ts";
import { _setHostedCell } from "../state/cell-catalog.ts";

/** The cell name this worker hosts, or null when this isn't a cell worker. */
export function hostedCellName(): string | null {
  const name = typeof self !== "undefined"
    ? (self as { name?: string }).name
    : undefined;
  // The name also carries the owner's appId (`cellWorkerName`) — only the
  // cell half is the hosted cell's id.
  return parseCellWorkerName(name)?.cell ?? null;
}

const post = (msg: FromWorker): void => {
  (self as unknown as { postMessage: (m: unknown) => void }).postMessage(msg);
};

/** Rebuild the ambient context from its plain-data form (a Headers instance and
 *  a frozen cookie map can't cross a thread). */
function reviveRequest(
  ctx: AmbientContext | undefined,
): ServerRequest | undefined {
  const r = ctx?.request;
  if (!r) return undefined;
  return {
    ip: r.ip,
    headers: new Headers(r.headers),
    cookies: Object.freeze({ ...r.cookies }),
    url: r.url,
    method: r.method,
    via: r.via,
  };
}

/** The refusal for a worker cell reading another cell's state. ONE text, so
 *  the in-process harnesses (boot-refusals.ts), which run worker cells on the
 *  main isolate, refuse the same read with the same words. */
export function peerReadInWorkerMessage(
  hosted: string,
  name: string,
  key: string,
): string {
  return `[aio] cell "${hosted}" runs in ${
    context("a worker isolate").name
  } and cannot read ` +
    `"${name}.${key}" — a worker cell has ONLY its own state, so ` +
    `this read would silently return ${name}'s declared default ` +
    `forever. Pass the value in as a method argument, do the read ` +
    `on the main isolate and hand the result over, or keep the ` +
    `heavy work in one self-contained cell (the designated-thread ` +
    `idiom). See docs/state/cell-workers.md.`;
}

/** Make every OTHER cell's state read throw inside this worker.
 *
 *  The trap this closes: a worker holds only its own
 *  slice, but every imported cell def still carries the creation-time getters
 *  that return its DECLARED DEFAULTS. So `hw.connected` inside a worker cell's
 *  method read `false` forever — not stale data, never-updated data — with no
 *  error anywhere. Boot validation couldn't catch it: the misuse is in a method
 *  body, not in the config.
 *
 *  Calling a peer's method already throws (the unbound-runtime guard), so only
 *  reads were silent. Now they name the cell, the reason and the way out. */
function isolatePeerCells(hosted: string): void {
  for (const [name, def] of getRegisteredCells()) {
    if (name === hosted || def.__aio.bound) continue;
    for (const key of Object.keys(def.__aio.state)) {
      // Only replace a plain state getter — never a method/selector callable.
      if (nameIsTaken(def, key)) continue;
      try {
        Object.defineProperty(def, key, {
          get() {
            throw withRefusalCode(
              new Error(peerReadInWorkerMessage(hosted, name, key)),
              "WORKER_PEER_READ",
            );
          },
          enumerable: false,
          configurable: true,
        });
      } catch { /* non-configurable — leave it */ }
    }
  }
}

/** Point the hosted cell's state getters at THIS isolate's live slice.
 *
 *  Nothing binds a cell inside a worker, so `own.n` in the hosted cell's own
 *  method (a helper reading the cell object, or any read after an await) hit
 *  the creation-time getter and returned the DECLARED DEFAULT: set n=42, read
 *  0, forever, with no error — while every in-process harness, which binds the
 *  cell on the main isolate, read 42. Only the state getters: calling a
 *  method from inside stays refused (the unbound-runtime guard), as the
 *  harnesses refuse it too. */
function bindOwnStateReads(
  def: CellDef,
  getState: () => Record<string, unknown>,
): void {
  const name = def.__aio.id;
  for (const key of Object.keys(def.__aio.state)) {
    if (nameIsTaken(def, key)) continue;
    Object.defineProperty(def, key, {
      get() {
        return (getState()[name] as Record<string, unknown>)[key];
      },
      enumerable: false,
      configurable: true,
    });
  }
}

/** Boot the host for `cell` and serve calls until the main isolate closes us.
 *  Never resolves — the worker stays alive as long as its owner does. */
export function startCellWorkerHost(cell: CellDef): Promise<never> {
  const name = cell.__aio.id;
  _setHostedCell(name);
  // aio-ok(persist-decider): a worker replica — its slice streams home and the MAIN isolate's host persists it through the filter.
  const composed = composeCells([cell], {
    perfCheck: false,
    // Home, to the owner's `onError` sink — see FromWorker["cell-error"].
    onCellError: (err) => {
      const cause = err.original ?? err;
      const msg: FromWorker = {
        t: "cell-error",
        code: err.code,
        message: err.message,
        stack: cause.stack,
        name: cause.name,
        context: { ...err.context },
        correlationId: err.correlationId,
      };
      try {
        post(msg);
      } catch {
        // aio-ok: an uncloneable context value — the error still goes home,
        // named, without it (never lost to a DataCloneError).
        post({ ...msg, context: { cellName: err.context.cellName } });
      }
    },
  });
  isolatePeerCells(name);

  // The MAIN isolate owns the caller-side ceiling (registerCall there carries
  // the app's configured timeouts). This side must wait for the method body
  // itself, however long it runs — a second, default-30s ceiling HERE would
  // silently cap every long method a worker hosts.
  _setCallTimeouts(0);

  // Root state shape is the same as the main isolate's, with one cell in it.
  let state: Record<string, unknown> = {
    [name]: {
      ...(composed.initialState as Record<string, unknown>)[name] as Record<
        string,
        unknown
      >,
    },
  };
  let pending: Patch[] = [];
  // ── Whose write is this? ────────────────────────────────────────────────
  // A batch's failed save is answered to the calls that wrote it, as the
  // owner does for its own cells (aio.ts `_callScope`/`_callBorn`): the call's
  // own action is its by identity; an async body (its `__exec`) is handed a
  // door of its OWN, and every action it dispatches — its write-sets — is
  // marked there. The door, not the async context: a write a userland queue
  // runs from another call's continuation is still its author's. (A body
  // cannot start another call: a cell handle is not bound in a worker.)
  /** Action → the owner call (`call.id`) it belongs to. */
  const callOf = new WeakMap<object, number>();
  /** The calls behind `pending`; `null` once an op no call can be named for
   *  is in it (the batch is then every running call's). */
  let pendingCalls: Set<number> | null = new Set();
  /** The owner's slice generation, as the last `init` reported it — stamped
   *  on every `patches` batch (see FromWorker["patches"]). */
  let gen = 0;
  // Set while tearing down. Destroy runs the cell's onDestroy (its resources
  // were opened HERE, so they must be released here) — but the state changes a
  // teardown produces are NOT data: `__Destroy` resets the slice to its initial
  // shape, and streaming that home would overwrite the real state moments
  // before the final persist flush. Committed data already lives on the main
  // isolate; teardown noise dies with this thread.
  let closing = false;
  /** Set while a `disable` runs — see its handler. */
  let disabledLocally = false;
  /** The owner's `refusalsReject`, as `init` reports it. Until it arrives no
   *  call has been served, so the default is only ever the 1.x one. */
  let refusalsReject = false;
  /** The owner's `guardDispatches`, as `init` reports it: survive (and report
   *  home) an unhandled rejection, as the owner's crash handler does. Off
   *  until `init` — a rejection during boot stays a boot failure. */
  let guardRejections = false;
  self.addEventListener("unhandledrejection", (e: PromiseRejectionEvent) => {
    if (!guardRejections) return;
    e.preventDefault();
    const r = e.reason;
    post({
      t: "stray",
      message: describeThrown(r),
      stack: r instanceof Error ? r.stack : undefined,
    });
  });
  // A thread that ends ITSELF — `Deno.exit()` or `self.close()` in app code —
  // raises no `onerror`: the owner went on posting calls into a dead thread
  // and every caller, this one included, waited forever with not a line in
  // any log. Both doors are wrapped to say so first (the message is queued
  // before the thread ends, so it arrives); the owner treats it as a crash.
  // This host's own close uses `realClose`, never the wrapper.
  /** The calls running here, by `call.id` → action type. */
  const running = new Map<number, string>();
  const realExit = Deno.exit;
  const realClose = globalThis.close;
  const exiting = (how: string) =>
    post({ t: "exited", how, methods: [...new Set(running.values())] });
  Deno.exit = ((code?: number) => {
    exiting(`Deno.exit(${code ?? ""})`);
    return realExit(code);
  }) as typeof Deno.exit;
  globalThis.close = () => {
    exiting("self.close()");
    realClose.call(globalThis);
  };
  /** Has the authoritative slice arrived? Until it does, this isolate holds
   *  its DEFAULTS, and anything it commits is not a change to ship home.
   *
   *  `composed.initAll(...)` used to run at construction — before the `init`
   *  message — so a `worker: true` cell whose `onInit` dispatches (idiom #1 in
   *  `docs/state/lifecycle.md`) posted patches to a main isolate that had not
   *  wired `broadcast`/`broadcastTT` yet: three REDUCE_ERRORs at boot naming
   *  the internal `__aioWorkerPatch` cell and "Cannot read properties of
   *  undefined (reading 'broadcastTT')", deterministically, 3 runs of 3. The
   *  early patch was then discarded and the worker's own state overwritten by
   *  the seed — so the method's side effect happened TWICE while the state
   *  recorded it once. */
  let seeded = false;
  /** Has this cell's `onInit` run? Once per boot — see the `start` message. */
  let started = false;

  // Owned resources acquired by THIS cell, in THIS isolate.
  //
  // `own` effects used to be posted home with the schedule effects, on the
  // theory that "global-runtime effects belong to the main isolate". They do
  // not: `own.set` parks its factory in a module-level map that is per-isolate,
  // so the closure never crossed the thread — and the main isolate's runEffect
  // did not handle `__own` at all, dispatching it as an action type no cell
  // answers. `own.set(id, () => openDevice())` from a worker cell was a SILENT
  // no-op: no resource, no disposer, no log — while docs/state/methods.md
  // documents `own.set` as the way to hold exactly the kind of handle a worker
  // cell exists for (the hardware-wallet example is one).
  //
  // Running it here is not a workaround, it is the only correct isolate: the
  // factory runs where its closure lives, and the disposer runs on the thread
  // that owns the handle. Disposal happens on `close` below, next to the
  // cell's own onDestroy, for the same reason.
  const ownWorker = createOwnManager({
    info: (m) => log.info("cell-worker", `${name}: ${m}`),
    debug: (m) => log.debug(`cell-worker(${name}) ${m}`),
    warn: (m) => log.warn("cell-worker", `${name}: ${m}`),
    error: (m) => log.error("cell-worker", `${name}: ${m}`),
  });

  // A disable releases what the cell owns, as the owner's does for its own
  // cells (aio.ts `_onScheduleReady`) — and the owns live HERE. The owner
  // cancels the schedules: they run on its scheduler.
  composed.registry.setOnDisable((prefix) => ownWorker.disposeByPrefix(prefix));

  /** Ship whatever this commit produced. Streamed (not batched to the end of a
   *  call) so `s.status = "working"` before an await reaches clients now. */
  const flush = (): void => {
    const calls = pendingCalls;
    pendingCalls = new Set();
    if (closing || disabledLocally || !seeded) {
      pending = [];
      return;
    }
    if (pending.length === 0) return;
    // Stamped with the slice generation it was committed against, so the
    // owner can tell a batch from before a re-seed it has already applied.
    post({
      t: "patches",
      ops: pending,
      gen,
      ...(calls === null ? {} : { calls: [...calls] }),
    });
    pending = [];
  };

  // Named, not inline, because `init` fills in what this isolate cannot know
  // yet. `createDispatch` reads `freezeState` off this object at commit time
  // for exactly that reason — see the comment at its use site.
  /** Set by `init` — see its `strictTypes`. */
  let guard: ((type: string, patches: unknown) => void) | undefined;
  const dispatchDeps: Parameters<
    typeof createDispatch<Record<string, unknown>, Msg, Msg>
  >[0] = {
    reduce: (s, action) => {
      const r = withShapeGuard(composed.reduce, guard)(s, action);
      // ComposedCells types `reduce` without the patch side-channel (the main
      // runtime reads it the same way, aio-dispatch.ts).
      const p = (r as unknown as {
        patches?: { cell: string; ops: Patch[] } | {
          cell: string;
          ops: Patch[];
        }[];
      }).patches;
      if (p) {
        for (const entry of Array.isArray(p) ? p : [p]) {
          // Only this cell's patches exist here, but stay strict: a stray
          // foreign patch must never be attributed to us on the main side.
          if (entry.cell !== name || entry.ops.length === 0) continue;
          pending.push(...entry.ops);
          const by = action !== null && typeof action === "object"
            ? callOf.get(action)
            : undefined;
          if (by === undefined) pendingCalls = null;
          else pendingCalls?.add(by);
        }
      }
      return r;
    },
    execute: (effect) =>
      // ONE exhaustive classifier for all three effect runtimes — a new
      // framework effect kind is a compile error here (see route-effect.ts).
      // This host's SEMANTICS stay its own: resources local, timers forwarded,
      // app effects split by own-prefix.
      routeEffect<Msg>(effect, {
        // Resources are acquired and disposed on the thread that owns them.
        own: (e) => ownWorker.handle(e),
        // A notification crosses to the main thread like a timer does: the
        // clients are there.
        notify: (e) => post({ t: "effects", list: [e as unknown as Msg] }),
        // The window's icon, too: the clients are on the main thread.
        appIcon: (e) => post({ t: "effects", list: [e as unknown as Msg] }),
        // The scheduler is a main-isolate singleton — timers stay there.
        schedule: (e) => post({ t: "effects", list: [e as unknown as Msg] }),
        app: (e) => {
          const type = e.type;
          const prefix = typeof type === "string"
            ? type.slice(0, type.indexOf(":"))
            : "";
          if (prefix === name) {
            // Our own machinery (async-method triggers) — must run here.
            // The store's promise handed back, as the main isolate's executor
            // does (cell-compose-execute.ts): an async method's batcher awaits
            // it to learn whether its write-set was accepted. `void`ed, a
            // write-set whose reduce threw resolved the call as success here
            // and rejected it on the main isolate.
            //
            // An async body (`__exec`) dispatches through its call's own
            // door; anything else through the plain one (no call is named
            // for a follow-up: its batch is every running call's).
            const cid = type.endsWith(":__exec")
              ? (e.payload as { _callId?: unknown } | undefined)?._callId
              : undefined;
            const by = typeof cid === "string" ? callIds.get(cid) : undefined;
            composed.execute(
              {
                dispatch: by === undefined
                  ? (a: Msg) => dispatch(a)
                  : (a: Msg) => {
                    if (a !== null && typeof a === "object") callOf.set(a, by);
                    return dispatch(a);
                  },
                getState: () => state,
              },
              e,
            );
            return;
          }
          post({ t: "effects", list: [e] }); // cross-cell → main
        },
      }),
    getState: () => state,
    setState: (s) => {
      state = s;
    },
    onDone: flush,
    log: {
      debug: (m) => log.debug(`cell-worker(${name}) ${m}`),
      warn: (m) => log.warn("cell-worker", `${name}: ${m}`),
      error: (m) => log.error("cell-worker", `${name}: ${m}`),
    },
    debug: false,
    perfCheck: "off", // the main isolate measures; don't double-report
    // Filled in by `init`. Until then the safe answer is the strict one: a
    // worker must never be MORE permissive than the isolate that spawned it.
    freezeState: true,
  };
  const dispatch = createDispatch<Record<string, unknown>, Msg, Msg>(
    dispatchDeps,
  );
  bindOwnStateReads(cell, () => state);

  // `callId` → the owner's call `id`, for the calls in flight here. The owner
  // counts every call it posts in `$pending`; the ones this executor answers
  // from another call are reported back so it stops (see FromWorker
  // "adopted"). Never unsubscribed: the watcher lives as long as the thread.
  const callIds = new Map<string, number>();
  _onCallAdopted((callId, rerun) => {
    const id = callIds.get(callId);
    if (id !== undefined) post({ t: "adopted", id, ...rerun ? { rerun } : {} });
  });

  self.onmessage = async (ev: MessageEvent<ToWorker>) => {
    const msg = ev.data;
    if (msg.t === "init") {
      // Arm the same dev tripwires the owner runs with, BEFORE the first call
      // (`ready` is posted from here, and no call can arrive before it). A
      // worker gets a fresh global, so without this the worker isolate is more
      // permissive than the one that spawned it — the exact asymmetry
      // `testServer({ workers: "real" })` exists to close.
      if (msg.dev) (globalThis as Record<string, unknown>).__aioDev = true;
      // Deep-freeze on the OWNER's decision. This dispatch was built before
      // this message could arrive, so a value captured at construction was
      // permanently the default — a worker cell's committed state was frozen
      // only by Immer's `autoFreeze`, never deep-frozen, which is a narrower
      // tripwire inside a worker than outside it in dev AND prod.
      dispatchDeps.freezeState = msg.freezeState;
      // …and on the owner's `refusalsReject`, for the same reason: this side's
      // reduce always swallows the refusal (the composed context here is built
      // before any message arrives), so the reply decides what the in-process
      // caller sees. See the `refused` note below.
      refusalsReject = msg.refusalsReject === true;
      guardRejections = msg.guardRejections === true;
      // The owner's dev refusal of a declared-type change, run HERE: the
      // owner only sees committed patches. Refuse-only — every warning the
      // guard says is said by the owner's guard over those patches.
      guard = msg.strictTypes === undefined
        ? undefined
        : createDeclaredShapeGuard({
          template: {
            [name]: (composed.initialState as Record<string, unknown>)[name],
          },
          persist: { [name]: msg.strictTypes },
          unknownKeys: () => [],
          typeChanges: shapeDriftDeciders.typeChanges,
          strict: true,
          warn: () => {},
        });
      // The authoritative slice — persistence and migrations already ran on the
      // main isolate, so this is the state of record, not our defaults.
      state = { [name]: { ...msg.state } };
      pending = []; // seeding is not a change to broadcast
      gen = msg.gen;
      seeded = true;
      // NOT `initAll` here: `init` is also the RE-SEED message (time travel,
      // snapshot load), and at spawn the main isolate cannot apply a patch
      // yet. `onInit` waits for `start` — see ToWorker["start"].
      post({ t: "ready", cell: name });
      return;
    }
    if (msg.t === "start") {
      // AFTER the seed (FIFO: `init` is always posted first), and once per
      // boot. `onInit` is allowed to dispatch, and only now is there both an
      // authoritative state to dispatch against and a wired main isolate to
      // ship the result to.
      if (started) return;
      started = true;
      composed.initAll({
        dispatch: (a: Msg) => void dispatch(a),
        getState: () => state,
      });
      return;
    }
    if (msg.t === "disable" || msg.t === "enable") {
      // The owner's `app.cells.disable`/`enable` (or its circuit breaker):
      // THIS composition's registry, so the hooks run where the cell's
      // resources live and this copy of the slice resets/re-inits, and a
      // disabled cell refuses its own writes here as the owner's door does.
      const app = {
        dispatch: (a: Msg) => void dispatch(a),
        getState: () => state,
      };
      if (msg.t === "enable") {
        composed.registry.enable(name, app);
        return;
      }
      // The reset is not shipped: the owner has already refused this cell
      // (its door drops a disabled cell's patches) and resets its own copy
      // on the reply. The lifecycle dispatch here is synchronous — no reduce
      // is running between messages — so exactly its patches are dropped.
      disabledLocally = true;
      try {
        if (msg.keep === true) _disableKeepingState(composed, name, app);
        else composed.registry.disable(name, app);
      } finally {
        disabledLocally = false;
      }
      post({ t: "disabled", ok: !composed.registry.isEnabled(name) });
      return;
    }
    if (msg.t === "cancel") {
      // A cancelOn trigger fired on the OTHER isolate. The registry is
      // module-scoped, so main's sweep never reached this thread's
      // controllers; this is the only thing that does. The worker composed
      // the same cell def, so it holds the same trigger edge and resolves the
      // target itself — one decider, not two.
      notifyMethodCancel(msg.type);
      return;
    }
    if (msg.t === "close") {
      // Same contract as the main isolate's shutdown (shutdown.ts Phase 1):
      // an in-flight call gets to finish WRITING, it never gets to start new
      // work. The method registries live in THIS isolate — the main thread's
      // abortAllInflight cannot see them — so the abort+drain must run here,
      // while `closing` is still false so the final writes stream home.
      //
      // …and THIS isolate's loop closes too (open → draining → sealed), as
      // the main one does. Its patches reach home flagged in-flight
      // (cell-worker-pool.ts), so the main loop cannot tell a running
      // method's last write from NEW work this thread starts on its own —
      // an `own` watcher dispatching through the `app` its `onInit` captured
      // kept landing commits for the whole drain (measured: 20 of them),
      // where the same watcher on the main isolate is refused. The refusal
      // happens here, where the difference is still visible, with the main
      // loop's own words (`DISPATCH_DRAINING`); sealed after the drain, a
      // write that ignored its abort is reported LOST, not silently dropped.
      dispatch.close();
      abortAllInflight();
      const deadline = Date.now() + WORKER_CLOSE_DRAIN_MS;
      await settlePending(WORKER_CLOSE_DRAIN_MS);
      await dispatch.drain(Math.max(1, deadline - Date.now()));
      closing = true; // stop streaming BEFORE teardown mutates the slice
      composed.destroyAll({
        dispatch: (a: Msg) => void dispatch(a),
        getState: () => state,
      });
      // After onDestroy (which may itself dispose): the watchers, sockets and
      // subprocesses this thread opened die with it, not silently outlive it.
      // Awaited: `closed` is the host's signal that this thread is done, and
      // `self.close()` ends it — an async disposer still running was cut off.
      // Within this close's own budget, so the ack still beats the host's
      // WORKER_CLOSE_DEADLINE_MS (past it the host reports a thread stuck in
      // synchronous code, which an awaited disposer is not).
      let ownTimer: ReturnType<typeof setTimeout> | undefined;
      const owned = ownWorker.active();
      const budget = Math.max(50, deadline - Date.now());
      const cut = await Promise.race([
        ownWorker.disposeAll().then(() => false),
        // aiol-ok: the close's deadline — a bare timer bounding teardown.
        new Promise<boolean>((r) =>
          ownTimer = setTimeout(() => r(true), budget)
        ),
      ]);
      if (ownTimer !== undefined) clearTimeout(ownTimer);
      // Said, as the main isolate's "own processes" phase says it — the
      // thread ends now, under whatever a disposer was still doing.
      if (cut) {
        log.warn(
          "cell-worker",
          `${name}: shutdown: own processes (${
            owned.join(", ")
          }) did not finish inside the ${budget}ms worker close budget — ` +
            `continuing without them (whatever they still had to write or ` +
            `release is lost)`,
        );
      }
      post({ t: "closed" });
      realClose.call(globalThis); // the host's own end — not an `exited`
      return;
    }
    // t === "call"
    const { id, action, ctx } = msg;
    // What of the caller this run reads, for the caller's ttl/"first" key.
    const facts = msg.reads ? new Set<string>() : null;
    const reads = () => facts?.size ? { reads: [...facts] } : {};
    // An ASYNC method's return value does not ride the dispatch promise: the
    // body runs as this cell's `__exec` effect, and its completion lands in
    // resolveCall(_callId) — in THIS isolate's pending-call registry, which the
    // main isolate cannot see. Awaiting only dispatch() shipped `done` after
    // the sync prefix with ret=undefined, while the main-side registerCall()
    // pending — the promise `await cell.method()` actually holds — was settled
    // by NOBODY: every async worker-cell method hung to the caller's ceiling,
    // success and failure alike (a field report, a night of hardware-wallet
    // "stopped waiting" timeouts whose methods had long since finished).
    // Register the SAME callId here, before dispatch, and await it: the
    // executor settles it with the method's true value/error, and `done`/`fail`
    // carry that home, where the main side settles ITS registry.
    const callId = (action as { payload?: { _callId?: string } }).payload
      ?._callId;
    if (callId) callIds.set(callId, id);
    if (action !== null && typeof action === "object") callOf.set(action, id);
    running.set(id, String((action as { type?: unknown }).type));
    try {
      const settled = callId ? registerCall(callId) : null;
      if (settled) settled.catch(() => {}); // observed via await below; never unhandled
      const run = () => dispatch(action);
      // The identity is the ACTION's `_user` — the full object the transport
      // stamped (or none, for a server-origin call) — exactly what in-isolate
      // dispatch runs the reduce under (aio-dispatch.ts `hookedReduce`). Never
      // an ambient read on the other side of the thread: see `ambient()` in
      // cell-worker.ts for the three ways that answered differently.
      const user = (action as { _user?: AioUser })._user;
      const withCtx = () =>
        runWithRequest(
          reviveRequest(ctx),
          () =>
            runWithUser(user, () => facts ? _trackReads(facts, run) : run()),
        );
      const ret = await withCtx();
      const value = settled ? await settled : ret;
      flush(); // every commit this call produced, before the caller resolves
      // …AND THE REDUCE MAY HAVE REFUSED IT — the same read `action-ack.ts`
      // performs on the main isolate, performed HERE because this is the only
      // isolate that holds the refusal. `dispatch` resolves whether or not
      // anything ran, so `done` was posted for a method this cell does not
      // have, a `validate` refusal and a disabled cell alike; the main side
      // then read its own (empty) tracker and acked the caller `ok: true` for
      // a change that never happened.
      //
      // It rides home on `done`, not on `fail`: a refusal is not a throw. On
      // the main isolate `refusalsReject` decides whether an in-process
      // `await cell.method()` rejects, and it is OFF by default in 1.x for a
      // stated reason ("an app doing `await c.method(); if (c.x !== want) …`
      // would get a rejection where it had a value"). `fail` rejects, so
      // posting one made `worker: true` answer a refused write differently
      // from the identical cell next to it — three behaviours for one flag.
      // The main side records the note against the caller's action object, and
      // the ack path then answers ACTION_REFUSED the way it always has.
      const refused = _dispatchRefusal(action);
      if (refused && refusalsReject) {
        post({
          t: "fail",
          id,
          ...reads(),
          message: refused.message,
          stack: refused.stack,
          name: refused.name,
          code: refused.code,
        });
        return;
      }
      post({
        t: "done",
        id,
        ...reads(),
        ret: value as unknown,
        ...(refused
          ? { refused: { cell: name, reason: refused.message } }
          : {}),
      });
    } catch (e) {
      flush(); // partial writes still happened — main must see them
      post({
        t: "fail",
        id,
        ...reads(),
        message: e instanceof Error ? e.message : String(e),
        stack: e instanceof Error ? e.stack : undefined,
        // What a caller branches on. Structured clone would carry `name` for
        // the built-in error classes only, and never an own `code`, so a
        // `WalletLockedError`/`E_LOCKED` arrived as a plain `Error` in the app
        // while every in-process harness handed the test the real one.
        name: e instanceof Error ? e.name : undefined,
        code: typeof (e as { code?: unknown } | null)?.code === "string"
          ? (e as { code: string }).code
          : undefined,
        ...thrownPayload(e),
      });
    } finally {
      running.delete(id);
      if (callId) callIds.delete(callId);
    }
  };

  return new Promise<never>(() => {}); // hold the worker open
}
