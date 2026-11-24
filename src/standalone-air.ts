// Standalone AIR runtime — signal-based client-side dispatch loop for Android WebView builds
// Replaces standalone.ts when building with --android + renderer: "aio". Same API, no React.
import { withRefusalCode } from "./state/method-rejection.ts";
import { applyCellDefaults, applyLocalFirst } from "./state/cell-defaults.ts";
import { applyCellFieldFilter } from "./state/state-filter.ts";
import { type Draft, produce } from "immer";
import { msg } from "./state/msg.ts";
import type { Msg } from "./state/cell-types.ts";
import { deepMerge } from "./state/deep-merge.ts";
import {
  applyCellMigrations,
  type CellMigrationInfo,
  detectShapeDrift,
  downgradeParkKey,
  refuseThenable,
  runCellRestore,
  shapeDriftSummary,
} from "./state/cell-migrate.ts";
import { cloneState } from "./state/immutable.ts";
import type { Log } from "./diagnostics/logger-api.ts";
import {
  createDispatch,
  type PerfBudget,
  perfBudgetFor,
  type PerfCheck,
} from "./state/dispatch.ts";
import { isDevMode } from "./state/dev-flag.ts";
import {
  createAioError,
  reportError as reportAioError,
  type ReportErrorOpts,
} from "./diagnostics/error.ts";
import type { AioApp } from "./server/aio.ts";
import {
  createScheduleManager,
  createVirtualTimers,
  type ScheduleEffect,
} from "./state/schedule.ts";
import { log } from "./diagnostics/logger-api.ts";
import { createOwnManager, type OwnEffect } from "./state/own.ts";
import { routeEffect } from "./state/route-effect.ts";
import { Listeners } from "./state/listeners.ts";
import { signal } from "./state/signal.ts";
import { _setCallDeadlineClock, _setCallTimeouts } from "./state/cell-impl.ts";
import { _setSleepClock } from "./state/async-helpers.ts";
import { bindCell, bindCellReactive, type CellDef } from "./state/cell.ts";
import { _whileCellsBoot, makeUnboundGuard } from "./state/cell-catalog.ts";
import { _countCellError, composeCells } from "./state/cell-compose.ts";
import {
  buildDBStateGetter,
  persistingCellIds,
} from "./state/cell-persist-filter.ts";
import {
  _resetCellBindings,
  _resetCellRegistry,
  _setLiveSliceReader,
  clientHookState,
  getRegisteredCells,
} from "./state/cell-reactive.ts";
import {
  _applyFullState,
  _resetSignals,
  getReadySignal,
} from "./state/state-signals.ts";
import {
  abortAllInflight,
  DRAIN_TIMEOUT_MS,
  endShutdownAbort,
  failStuckCalls,
  settlePending,
} from "./state/method-cancel.ts";
import { _setRouterBoot } from "./air/router.ts";
import { _installRouterListeners } from "./air/router-core.ts";
import { _getRouteBase, _setRouteBase } from "./air/router-core.ts";
import type { SignInProps } from "./browser/browser-auth-ui.ts";
import type {
  serverAuth as ServerAuth,
  serverRequest as ServerRequest,
  serverUser as ServerUser,
} from "./server/auth-context.ts";
import type { blocking as ServerBlocking } from "./state/blocking.ts";
import { blockingServerOnly } from "./state/blocking-reason.ts";
import { showDesktopNotification } from "./browser/desktop-notify.ts";
import { notifyPayload } from "./state/notify.ts";
import { appIconPayload } from "./state/app-icon.ts";
import { applyAppIcon } from "./browser/app-icon-client.ts";
import { LARGE_STATE_DOC } from "./state/large-state-doc.ts";
import { utf8Size } from "./protocol/utf8-size.ts";
import {
  composedShapeGuard,
  withShapeGuard,
} from "./state/declared-shape-guard.ts";
import {
  NATIVE_STORE_GLOBAL,
  NATIVE_STORE_KEY_GLOBAL,
} from "./browser/native-fetch.ts";
import type { AioUser } from "./protocol/protocol-types.ts";

// Re-exports for user code
export { msg };

// ── The `aio/air` surface, on the android target ──────────────────────
//
// The android bundle maps BOTH "aio" and "aio/air" to this module
// (src/build/build-bundle.ts), so everything an app imports from `aio/air` has
// to be visible here — and has to be THE SAME symbol, never a second copy with
// a narrower contract. It used to be a handful of lifecycle hooks plus a
// private `useLocal` that lacked the documented tuple form and patch(): an app
// written to the docs built green for browser and electron and threw
// `useLocal(...) is not iterable` on android alone. tests/android-air-surface.
// test.ts pins the parity and enumerates what android deliberately omits
// (server transport, auth UI, the browser-history router, SSR/islands,
// devtools) — none of which exist in a standalone app.
//
// Everything below is renderer/signal code with no transport dependency, so
// re-exporting it costs the bundle nothing it does not use (esbuild tree-shakes
// from the app entry).
export {
  afterRender,
  type Context,
  createContext,
  hydrate,
  mount,
  type MountHandle,
  onCleanup,
  // Every target ships the SAME global-key binding: a shortcut that works on
  // desktop and silently does nothing on android is the twin hazard this file
  // already carries two notes about (useLocal, useAio).
  onGlobalKey,
  onMount,
  onUnmount,
  onWindowEvent,
  // aio-renderer's setDevMode is the one `aio/air` exports — it turns on the
  // renderer's dev checks AND forwards to vdom's flag.
  setDevMode,
  useContext,
  useContextSelector,
  useId,
  useOptimistic,
  useRef,
  useSignal,
} from "./air/aio-renderer.ts";
// A keyed resource you HOLD and the reaction that swaps it. Both are pure
// signal + DOM work with no transport in them, so android is no different —
// and an app whose camera stops being reopened on ANDROID ONLY is exactly the
// silent-on-one-target hazard the notes above describe.
export {
  type Dispose,
  onChange,
  type OnChangeOptions,
  type ResourceHandle,
  type ResourceKey,
  useResource,
  type UseResourceConfig,
  type UseResourceConfigOf,
} from "./air/use-resource.ts";
// ── Per-page <head> ───────────────────────────────────────────────────────
// `useHead` owns document.title and its meta/link tags while a component is
// mounted; `collectHead` is the SSR half — see air/head.ts.
export {
  collectHead,
  type HeadInput,
  type HeadTag,
  useHead,
} from "./air/head.ts";

export {
  type ComponentFn,
  ErrorBoundary,
  Fragment,
  h,
  lazy,
  type NodeAction,
  Portal,
  type Ref,
  renderToString,
  Suspense,
  type VChild,
  type VNode,
} from "./air/vdom.ts";
export {
  batch,
  type Computed,
  computed,
  effect,
  type Signal,
  signal,
  trackedMemo,
  untrack,
} from "./state/signal.ts";
// `log` — the same call an app makes on the server.
//
// A standalone/Android bundle is still the whole app: it holds the cells, the
// network code and the session logic, and every one of those has something
// worth saying when it goes wrong. `aio` and the browser build both export
// this; without it here, `import { log } from "aio"` — code that compiled on
// three platforms — fails to BUNDLE for the fourth, with an esbuild error that
// names the framework's internal module rather than the app's own import.
// The implementation is already used above; only the export was missing.
export { log } from "./diagnostics/logger-api.ts";
export type { Log } from "./diagnostics/logger-api.ts";

// The rest of the `aio` surface an app uses INSIDE a method, none of which
// needs a server — and every one of which failed to BUNDLE for android, with
// an esbuild error naming a framework internal, because this entry never
// re-exported them. `until` and `race` appear in mod.ts's own header example,
// so the documented spelling of an async method did not build for a shipped
// target. Each module below is dependency-light and Deno-free (the gate in
// tests/bundle-load-time-throw.test.ts holds them to that).
export {
  race,
  sleep,
  until,
  UntilTimeoutError,
} from "./state/async-helpers.ts";
export type { UntilOptions } from "./state/async-helpers.ts";
export { own } from "./state/own.ts";
export { notify } from "./state/notify.ts";
/** Present so an app compiles for android too; it says once that there is
 *  no desktop icon to change there. */
export { appIcon } from "./state/app-icon.ts";
/** Present so an app compiles for android too; the WebView has no
 *  Notification API, so it resolves "unsupported" there and says so once. */
export { requestNotificationPermission } from "./browser/desktop-notify.ts";
/** `window.print()` in the WebView — present so an app compiles for android
 *  too. */
export { print } from "./browser/desktop-print.ts";
/** `fetch` sent natively by a standalone APK (no Origin, no CORS). */
export { nativeFetch } from "./browser/native-fetch.ts";
export type { OwnEffect } from "./state/own.ts";
export { self } from "./state/self.ts";
export { call } from "./state/cell-impl.ts";
export { bindCell, composeCells } from "./state/cell.ts";
export { createSelector } from "./selector.ts";
export { degraded, degradedReport } from "./diagnostics/degraded.ts";
// `db:` schema builders — the android bundle maps `aio` here, and a cell module
// declares its table beside the cell (the UI imports that module). Same pure,
// isomorphic constructors browser-air.ts and mod.ts ship (THE same objects),
// so the name resolves and esbuild drops whatever the APK never calls.
export { integer, pk, real, ref, table, text } from "./state/table-schema.ts";

export { Show } from "./air/show.ts";
export { on, watch } from "./state/watch.ts";
export type { WatchOptions } from "./state/watch.ts";
export { bindInput, useFieldArray, useForm } from "./air/form.ts";
export type {
  FieldArrayState,
  FieldState,
  FormState,
  ValidationRule,
} from "./air/form.ts";
export { useVirtualList } from "./air/virtual-list.ts";
// Back is an ANDROID concern first: the standalone APK is where it matters.
export { onBackButton } from "./air/back-button.ts";
// …and so is a page with no server to ask for its version.
export { appVersion } from "./air/app-version.ts";
// React's hook spellings, first-class on `aio/air` since 1.0.6-beta (also on
// `aio/air/compat`, unchanged). The first thing a React-trained developer or
// agent writes is `import { useState } from "aio/air"` — it did not compile.
export { useCallback, useEffect, useMemo, useState } from "./air/compat.ts";
export type {
  VirtualListConfig,
  VirtualListState,
} from "./air/virtual-list.ts";
export {
  Transition,
  type TransitionProps,
} from "./air/transition-component.ts";
export {
  TransitionGroup,
  type TransitionGroupProps,
} from "./air/transition-group.ts";
export {
  fade,
  scale,
  slide,
  type TransitionFn,
  type TransitionOptions,
  type TransitionResult,
} from "./air/transition.ts";
export {
  type SpringConfig,
  type SpringValue,
  useSpring,
} from "./air/animation.ts";
export { Defer, type DeferProps, type DeferTrigger } from "./air/defer.ts";
export { type Resource, resource } from "./air/resource.ts";
export { type DimensionsState, useDimensions } from "./air/dimensions.ts";
export { useInterval, useRaf } from "./air/raf.ts";
/** Auto-memo is built into the renderer — `memo()` is the identity function on
 *  every target, and exists so React-shaped code compiles unchanged. */
export { memo } from "./air/memo.ts";
/** Client-only reactive state. ONE implementation, shared with every other
 *  target — `{ local, set, patch }` and the preferred tuple form
 *  `const [v, setV] = useLocal(init)`. */
export { useLocal, type UseLocalResult } from "./adapters/air.ts";

// ── Router — routing is state, not transport ──────────────────────────
//
// The SAME components the browser entry ships (src/air/router.ts): a signal
// over `location` plus the history API, both of which a WebView has. The one
// runtime-shaped step — boot before the first route renders — is installed
// below (`_setRouterBoot(ensureConnected)`), and the packaged shell's
// "/assets/index.html" is adopted as the app's "/" at boot (`_adoptShellPath`).
export {
  Link,
  type LinkProps,
  navigate,
  NavLink,
  Outlet,
  page,
  Redirect,
  Route,
  routePath,
  type RouteProps,
  routeSearch,
  type RouteState,
  useNavigate,
  useRoute,
} from "./air/router.ts";
import { count, HEY } from "./diagnostics/fmt.ts";

// ── Islands — client-side framework interop, no server involved ───────
//
// `island()` mounts an external framework's component into a DOM container
// the AIR vdom leaves alone; `reactIsland()` is that with React's loaders.
// The android ledger used to call these "a server-rendered-page concern" —
// false: neither touches SSR or the transport (island.ts imports vdom, signal
// and the renderer hooks, nothing else), so a chart or an editor written as an
// island works in the WebView exactly as in the browser.
export { island, type IslandConfig, type IslandHandle } from "./air/island.ts";
export { reactIsland, type ReactIslandConfig } from "./air/react-island.ts";

// ── Auth UI — resolved to the anonymous branch ────────────────────────
//
// A standalone app has no server session: nothing issues a cookie, nothing
// answers /__aio/auth/*. The honest shape is NOT a `<SignIn/>` that refuses
// ("this app has no server to sign in to" is a dead end drawn on the screen),
// and NOT a missing export (an app shared between browser and android then
// dies at APK bundle time) — it is the same three names, resolving to the
// state every server-backed app also has for a signed-out visitor:
//
//   useUser()  → null   (resolved, anonymous — never `undefined`/loading)
//   <SignIn/>  → renders nothing, and says so ONCE on the console
//   signOut()  → resolves; there is no session to end
//
// so a component written as `user ? <App/> : <SignIn/>` renders the anonymous
// branch and the author learns why from the log, not from a crash. An app
// that needs real users on the phone builds with `--android --remote`.

let _signInHinted = false;

/** The current user — always `null` on a standalone build (no server session).
 *  @tier Kit */
export function useUser(): AioUser | null | undefined {
  return null;
}

/** Ends the session — there is none on a standalone build; resolves. */
export function signOut(): Promise<void> {
  return Promise.resolve();
}

/** Drop-in sign-in UI — renders nothing on a standalone build (no server
 *  session to sign in to) and says so once. Same props as the browser one, so
 *  a shared component type-checks on every target. */
export function SignIn(_props: SignInProps = {}): null {
  if (!_signInHinted) {
    _signInHinted = true;
    log.warn(
      "<SignIn/> on a standalone build renders nothing: this app has no " +
        "server session (useUser() is always null here). Build with " +
        "`--android --remote` to sign in against a server.",
    );
  }
  return null;
}

// ── Server-only names, as standalone facades that refuse when CALLED ──
//
// The SAME gap the browser entry closed (src/browser-air.ts, and
// tests/browser-server-only-stubs.test.ts), on the target that had it left:
// docs/auth/auth.md's `serverUser` example and docs/debugging/performance.md's
// `blocking` example import the name into a CELL MODULE, and the UI imports
// that module — so on android, where `aio` resolves to THIS file, the name has
// to resolve here or the whole APK bundle is refused:
//
//   ✘ [ERROR] No matching export in "src/standalone-air.ts" for import
//     "serverUser"
//
// …an esbuild error naming a framework internal, which reads as a broken
// install rather than as "this call needs a server". Exactly the shape
// tests/android-air-surface.test.ts exists to stop.
//
// None can be a re-export: auth-context.ts needs node:async_hooks, and
// blocking.ts's facade assignments (`blocking.cancel = …`) are statements
// esbuild keeps, which would pin the whole Deno worker pool inside the APK.
// Each facade is a pure-annotated const — 0 bytes unless the app uses it — and
// a CALL throws, naming the runtime it actually ran on. Never a silent
// `undefined`: a method replayed here that reads `serverUser()` as "anonymous"
// is an authorization check that passed because there was nobody to check.
// tests/android-server-only-stubs.test.ts pins both halves.
const serverOnly = (name: string) => (): never => {
  throw new Error(
    `[aio] ${name}() is server-only — it ran in a standalone build (the ` +
      `Android WebView), which has no server: nothing authenticated this ` +
      `call and no request is behind it. Move the check to a server the app ` +
      `talks to (build with \`--android --remote\`), or drop the call.`,
  );
};
export const serverUser: typeof ServerUser = /* @__PURE__ */ serverOnly(
  "serverUser",
);
export const serverRequest: typeof ServerRequest = /* @__PURE__ */ serverOnly(
  "serverRequest",
);
export const serverAuth: typeof ServerAuth = /* @__PURE__ */ serverOnly(
  "serverAuth",
);
/** `blocking` in a standalone build: the same refusal blocking.ts gives any
 *  runtime without Deno (blocking-reason.ts — it already names the WebView),
 *  with an inert cancel/dispose. There is never a pool here to cancel. */
export const blocking: typeof ServerBlocking = /* @__PURE__ */ Object.assign(
  (id: string): Promise<never> =>
    Promise.reject(new Error(blockingServerOnly(id))),
  {
    cancel: (_id: string): boolean => false,
    disposeIdle: (): boolean => true,
    dispose: (): Promise<void> => Promise.resolve(),
  },
);

/** The URL of the script this bundle is — `currentScript` exists only while
 *  the bundle's top level runs, so it is taken here, not at boot. */
const _bundleSrc: string | undefined = typeof document !== "undefined"
  ? (document.currentScript as HTMLScriptElement | null)?.src || undefined
  : undefined;

/** Makes the packaged shell's document the app's route root. The android
 *  asset loader serves `…/assets/index.html`, so `location.pathname` starts
 *  there and `<Route path="/">` would never match; adopt its directory as the
 *  route base and rewrite the URL (no load) to `<dir>/`. A no-op wherever the
 *  document is already served from a directory (dev server, browser, tests).
 *
 *  A `web` build deployed under a sub-path (a GitHub Pages project site at
 *  `/repo/`) is served from a directory — but not the origin's root, so no
 *  `<Route>` ever matched. The shell loads the bundle as `./app.js`, so the
 *  directory the bundle came from IS the app's root: adopted as the base
 *  when the page is under it. A root-hosted app's bundle is `/app.js`, base
 *  "" — unchanged. Exported for the test that pins it. */
export function _adoptShellPath(
  bundleSrc: string | undefined = _bundleSrc,
): void {
  if (typeof location === "undefined" || typeof history === "undefined") return;
  const p = location.pathname;
  if (/\/index\.html$/.test(p)) {
    const base = p.slice(0, -"/index.html".length);
    history.replaceState(
      null,
      "",
      base + "/" + location.search + location.hash,
    );
    _setRouteBase(base);
    return;
  }
  if (!bundleSrc) return;
  const dir = new URL(".", bundleSrc);
  if (dir.origin !== location.origin) return;
  const base = dir.pathname.slice(0, -1);
  if (
    // aio-ok: path-split — a route path (browser/WebView runtime)
    base && base !== _getRouteBase() && (p === base || p.startsWith(base + "/"))
  ) _setRouteBase(base);
}

/** Extracts return types of all function members into a union */
export type UnionOf<T> = {
  // deno-lint-ignore no-explicit-any
  [K in keyof T]: T[K] extends (...args: any[]) => infer R ? R : never;
}[keyof T];

// WHY DUPLICATED: draft() is a copy of mod.ts draft(). standalone-air.ts can't import mod.ts
// because it IS the aio entrypoint for Android AIR builds (replaces browser-air.ts + mod.ts).
/** Immutable state update — mutate the draft, return effects */
export function draft<S, E>(
  state: S,
  fn: (d: Draft<S>) => E[],
): { state: S; effects: E[] } {
  let effects: E[] = [];
  const next = produce(state, (d) => {
    const result = fn(d);
    // Clone inside produce() while draft is still alive — after produce()
    // returns, Immer revokes draft proxies making state refs unreadable.
    effects = result.length ? structuredClone(result) : result;
  });
  return { state: next, effects };
}

// ── Internal state (singleton) ──

const _listeners = new Listeners<unknown>();
/** The one fix line both standalone state-size messages end with (a slow
 *  durable save, a full localStorage quota) — the shape of `cellSizeFix`
 *  (state/budgets.ts), for a runtime that has no server and no `db:` tier. */
const STANDALONE_STATE_FIX =
  `Fix: \`persist: "none"\` on a cell whose state need not survive a ` +
  `restart, or \`persist: { exclude: ["big"] }\` on the fields that need ` +
  `not — see ${LARGE_STATE_DOC}.`;

/** A saved state's size for a message: UTF-8 bytes, one decimal. */
function _mb(json: string | undefined): string {
  if (json === undefined) return "?";
  const n = utf8Size(json);
  return n < 1024 * 1024
    ? `${(n / 1024).toFixed(1)} KB`
    : `${(n / 1024 / 1024).toFixed(1)} MB`;
}

/** A storage write refused for space — every engine's spelling of it. */
function _isQuotaError(e: unknown): boolean {
  const name = (e as { name?: unknown } | null)?.name;
  const code = (e as { code?: unknown } | null)?.code;
  return name === "QuotaExceededError" ||
    name === "NS_ERROR_DOM_QUOTA_REACHED" || code === 22 || code === 1014;
}

let _state: unknown = null;
/** THIS runtime's cell names — late-bound by `bootStandalone`, exactly like the
 *  server's `getCellNames`. `close()` aborts and waits for ITS OWN cells: the
 *  in-process harnesses can hold a server app in the same process, and one
 *  runtime shutting down must never cancel the other's methods mid-write.
 *  Undefined (a raw `initStandalone`, no cells) has nothing to scope. */
let _standaloneCells: Set<string> | undefined;
let _app: AioApp | null = null;
/** Boots so far — a number for the refusal below to name. */
let _bootCount = 0;
/** App → its fence. `_retire(app)` closes it; its dispatch then refuses (see
 *  `_refuseDeadGeneration`). A WeakMap so a retired app is still collected. */
const _fences = new WeakMap<object, BootFence>();

/** One boot's fence: `dead` once a harness retires it, plus what the refusal
 *  names (which boot, booted where). */
type BootFence = { dead: boolean; boot: number; site: string };

/** @internal A continuation-local "whose boot is this code running for" — an
 *  `AsyncLocalStorage` on a server-side runtime, installed by the in-process
 *  harness (`src/testing/boot-refusals.ts`); this module is in the browser
 *  bundle and cannot import `node:async_hooks`. Uninstalled it is a
 *  pass-through, which is right where only one boot ever exists (a page, the
 *  Android process): the reduce fence below is all those need.
 *
 *  Why a scope and not only the reduce fence: a method a disposed boot started
 *  that calls ANOTHER method through the cell handle (`c.add(...)`, not
 *  `s.$call`) does not reach its own dead dispatch — the handle is bound to
 *  the CURRENT app, so the call committed into the next boot's state, said
 *  nothing (the field report's `bootstrap()` calling siblings). The reduce and
 *  executor of every boot run inside its fence, so an async body carries it
 *  across `await`s, and the handle send refuses a caller whose fence is dead. */
export type BootScope = {
  /** `method`: the action whose reduce this is (the refusal names it). */
  run: <T>(fence: BootFence, fn: () => T, method?: string) => T;
  get: () => BootFence | undefined;
  /** What started the running code — a method, a timer and where it was
   *  armed — for the refusal to say. */
  origin?: () => string | undefined;
  /** Is the running code a timer's callback (armed while a boot was live)? */
  inTimer?: () => boolean;
};
let _bootScope: BootScope | null = null;
/** @internal Returns the OUTERMOST live boot's fence, for the harness to
 *  fence a timer the test body arms (no mount active) to the boot it
 *  outlives. Outermost, never innermost: a timer the test body arms inside a
 *  nested mount is not that mount's, and fencing it there refused it once the
 *  mount closed while the outer one lived. */
export function _installBootScope(
  scope: BootScope | null,
): () => BootFence | undefined {
  _bootScope = scope;
  return () => _fences.get(_liveBoots[0]?.app as object);
}
/** @internal The fence of the boot `app` is — for the harness to attribute
 *  what its mount runs (see `_inMount`, src/testing/boot-refusals.ts). */
export function _bootFence(app: unknown): BootFence | undefined {
  return app && typeof app === "object" ? _fences.get(app) : undefined;
}
const _inBoot = <T>(fence: BootFence, fn: () => T, method?: string): T =>
  _bootScope ? _bootScope.run(fence, fn, method) : fn();
/** Refuse a handle call made by code a retired boot started. Thrown, so a
 *  method's async body rejects with it — except in a timer's callback, where a
 *  throw reaches no caller: it escaped every `.catch` and killed the test
 *  file. There it is the call's REJECTION, as `dispatch` rejects a dropped
 *  call. */
function _refuseCallFromDeadBoot(type: string): Promise<never> | undefined {
  const caller = _bootScope?.get();
  if (!caller?.dead) return undefined;
  if (!_bootScope?.inTimer?.()) {
    _refuseDeadGeneration(type, caller.site, caller.boot);
  }
  const p = Promise.reject(_deadGeneration(type, caller.site, caller.boot));
  p.catch(() => {
    // aio-ok: said by console.error above; a caller's `.catch` still sees it
  });
  return p;
}

/** @internal A harness's dispose: THIS app is over. Explicit and per app, not
 *  a module-wide generation bumped by `_resetState()`: two harnesses can be
 *  alive at once (an inner `testUI` opened and closed inside an outer one), and
 *  the inner teardown must not kill the outer app — only its own. */
export function _retire(app: unknown): void {
  const f = app && typeof app === "object" ? _fences.get(app) : undefined;
  if (f) f.dead = true;
  // A harness NESTED inside another (an inner testUI opened and closed while
  // the outer one lives) re-bound the shared cell handles to its own boot;
  // retiring it left them pointing at a dead boot, so every later call of the
  // STILL-LIVE outer harness was refused as a torn-down runtime's. The boot
  // below it on the stack takes the handles back — its own dispatch, its own
  // state in the signals.
  const i = _liveBoots.findIndex((b) => b.app === app);
  if (i < 0) return;
  const wasTop = i === _liveBoots.length - 1;
  _liveBoots.splice(i, 1);
  if (wasTop) _liveBoots[_liveBoots.length - 1]?.restore();
}

/** Boots not yet retired, oldest first — see `_retire`. */
const _liveBoots: { app: object; restore: () => void }[] = [];

/** @internal Called by a harness right BEFORE it resets the runtime for a new
 *  boot. The runtime is one per process, so a harness still live (a testUI
 *  this one is nested in, or one never disposed) is reset with it: its cells
 *  go back to their declared state, its onDestroy runs, its timers and owned
 *  resources are dropped, and its retirement later does not bring them back.
 *  That used to happen with nothing said — a later assertion on the live
 *  harness read initial state. */
export function _warnResetOfLiveBoot(harness: string): void {
  const live = _liveBoots.at(-1);
  if (!live) return;
  const site = _fences.get(live.app)?.site ?? "(unknown)";
  console.warn(
    `${HEY} [aio:test] ${harness}: booted while an earlier harness is still live ` +
      `(booted at ${site}). The in-process runtime is one per process, so ` +
      `this boot RESET it: the live harness's cells are back at their ` +
      `declared state, its onDestroy ran, its schedules and owned resources ` +
      `were dropped — and closing this one does not bring them back. Dispose ` +
      `the earlier harness first, or render both components in one testUI.`,
  );
}

/** Where a handle bound to `app` sends: `app` itself — unless it has been
 *  retired while an OUTER boot still lives (nested harnesses share the cell
 *  handles, and the inner one bound them last). Code a dead boot started is
 *  refused before this (`_refuseCallFromDeadBoot`), and with no live boot a
 *  dead one's reduce fence refuses — so this only ever routes the live outer
 *  harness's own calls. */
function _liveFor<A extends object>(app: A): A {
  if (!_fences.get(app)?.dead) return app;
  return (_liveBoots[_liveBoots.length - 1]?.app as A | undefined) ?? app;
}

/** The first stack frame outside aio's own runtime — the test (or app line)
 *  that booted this instance. One capture per boot, for the refusal below. */
function _bootSite(): string {
  const frames = (new Error().stack ?? "").split("\n").slice(1);
  // `<anonymous>`: a built-in frame — `aio.run` boots inside a `new Promise`
  // executor (so a refusal rejects), and that frame named no line at all.
  const own =
    /\/src\/(standalone-air|testing\/|state\/|air\/)|ext:|node:|jsr\.io|deno\.land|<anonymous>/;
  const site = frames.find((f) => !own.test(f)) ?? frames[frames.length - 1];
  return site?.trim().replace(/^at /, "") ?? "(unknown)";
}

/** A dispatch into a runtime that has been torn down. `bootCells` resets
 *  this module between tests, and the cells are
 *  module singletons: a method a lifecycle hook started (`onInit` →
 *  `bootstrap()`) outlives the reset and its commit reaches the per-cell
 *  signals the NEXT test's boot reads — one test's write in another's state
 *  (feedback cc §2). A write from a dead boot is never the one wanted, so it
 *  is refused, loudly, naming the action and the boot it belongs to. A live
 *  app never resets, so this never fires outside a harness; dev and prod run
 *  the identical check. */
function _refuseDeadGeneration(
  type: string,
  bootSite: string,
  boot: number,
): never {
  throw _deadGeneration(type, bootSite, boot);
}
function _deadGeneration(type: string, bootSite: string, boot: number): Error {
  const origin = _bootScope?.origin?.();
  const since = _bootCount - boot;
  const msg = `[aio] \u2717 "${type}" was dispatched into a torn-down ` +
    `runtime (boot #${boot}, booted at ${bootSite}; ${
      since || "none"
    } since) — a ` +
    `call that outlived its test's dispose(), typically one an onInit or a ` +
    `schedule started${origin ? ` (this one: ${origin})` : ""}. REFUSED: it ` +
    `would have written into a later boot's ` +
    `state. Await it (or \`await h.settle()\`) before dispose, or give it an ` +
    `abort path (\`s.$signal\`).`;
  console.error(msg);
  // A stable code, so a gate branches on `errorCode(e)` instead of the prose.
  return Object.assign(new Error(msg), { code: "DEAD_BOOT" });
}

// Owned resources (`own.set`) acquired in this runtime. Lazily created so the
// module stays side-effect-free, and disposed by _resetState() so a test that
// boots cells and disposes the handle leaves nothing running.
let _own: ReturnType<typeof createOwnManager> | null = null;
function _ownManager(): ReturnType<typeof createOwnManager> {
  if (!_own) _own = createOwnManager(log);
  return _own;
}

// ── Virtual-clock scheduler (test/standalone) ──────────────────────────
// The REAL `createScheduleManager`, driven by a virtual clock: firing on the
// wall clock would be non-deterministic and dropping the effects would be
// untestable (a field report), so the clock is swapped — and NOTHING ELSE is.
//
// It used to be a second, hand-written scheduler living right here, and every
// rule it did not re-implement became a rule tests could not see:
// `Math.max(1, ms)` where production THROWS below 1 (`after`) and below 10
// (`every`), no id validation, `skipIfRunning` ignored, `at`/`cron` dropped
// with a once-per-process console warn. An `every` with a 5ms period and a
// spaced id was green in the harness and refused twice over in production — a test
// environment more permissive than production, the one thing CLAUDE.md
// forbids outright ("tests are the STRICTEST environment").
//
// `_advanceSchedules(ms)` moves the virtual clock, so a test can still drive
// toast auto-dismiss, debounce, backoff and poll deterministically.
let _clock: ReturnType<typeof createVirtualTimers> | null = null;
let _sched: ReturnType<typeof createScheduleManager> | null = null;
/** Virtual time is a TEST affordance and must be opted into. This runtime is
 *  also the REAL Android standalone runtime: with a virtual clock as the
 *  default, nothing in a shipped APK ever advanced it, so every `after`,
 *  `every`, `at` and `cron` was registered and then silently never fired —
 *  a dead timer with no error anywhere. The harness opts in (below); an app
 *  gets the platform's timers. */
let _wantVirtual = false;

/** Test-only: use a virtual clock so `advance(ms)` drives schedules
 *  deterministically. MUST be called before the first schedule is registered
 *  — after that the manager exists and its timer host is fixed. */
export function _useVirtualSchedules(): void {
  _wantVirtual = true;
  // The call ceilings run on the same virtual clock (as well as the real one):
  // `advance(40_000)` past a hung method's 30s ceiling gives up on it, as the
  // app would. See `_setCallDeadlineClock`.
  _setCallDeadlineClock(() => {
    _scheduler();
    return _clock;
  });
  // `sleep()` / `race`'s `timeout` too — `advance(10_000)` ends a method's
  // `await sleep(10_000)`, as it would have ended by then in the app. Real
  // time still counts as well. See `_setSleepClock`.
  _setSleepClock(() => {
    _scheduler();
    return _clock;
  });
}

/** Put the real `Date` back — set while the virtual clock is ahead of it. */
let _undoVirtualDate: (() => void) | null = null;

/** ONE clock for app code and the scheduler, while virtual time is on.
 *
 *  The scheduler's clock moved only on `advance`; `Date.now()` in the app did
 *  not move at all. So after `h.advance(10_000)`, a method scheduling
 *  `schedule.at(new Date(Date.now() + 5000))` was refused as FIVE SECONDS IN
 *  THE PAST, cron computed its next run from a time the app never saw, and a
 *  TTL checked against `Date.now()` never expired however far a test advanced.
 *  Against a real server all three simply work.
 *
 *  So while the clock is ahead, `Date.now()`, `new Date()` and `Date()` read
 *  real time plus the virtual time advanced — exactly what the scheduler reads
 *  (`createVirtualTimers({ wall })`). Time still FLOWS between advances, so a
 *  deadline loop in the harness or the app cannot freeze. Everything else on
 *  `Date` (`parse`, `UTC`, the prototype, `instanceof`) is the real one: a
 *  Proxy, not a subclass, so a Date made before the swap is still a `Date`.
 *  Installed on the first advance and removed on reset; `performance.now()`
 *  is not touched — it measures, it does not tell the time. */
function _installVirtualDate(skew: () => number): () => void {
  const Real = globalThis.Date;
  const now = () => Real.now() + skew();
  const Virtual: DateConstructor = new Proxy(Real, {
    construct(target, args, newTarget) {
      return Reflect.construct(
        target,
        args.length === 0 ? [now()] : args,
        newTarget === Virtual ? target : newTarget,
      );
    },
    apply: () => new Real(now()).toString(),
    get: (target, prop) => prop === "now" ? now : Reflect.get(target, prop),
  });
  globalThis.Date = Virtual;
  return () => {
    if (globalThis.Date === Virtual) globalThis.Date = Real;
  };
}

function _scheduler(): ReturnType<typeof createScheduleManager> {
  if (!_sched) {
    // The wall clock as it is NOW — a previous clock's swap is undone by
    // `_resetSchedules` before a new one is ever made.
    const Real = globalThis.Date;
    _clock = _wantVirtual
      ? createVirtualTimers(Real.now(), { wall: () => Real.now() })
      : null;
    _sched = createScheduleManager(
      // The manager AWAITS this to know when a tick settles (skipIfRunning)
      // and to see a rejection — so hand back the dispatch promise itself.
      (action) => Promise.resolve(_cellApp?.dispatch(action as Msg)),
      log,
      _clock ? { timers: _clock } : undefined,
    );
  }
  return _sched;
}

/** Advance the virtual clock by `ms`, firing every schedule that comes due —
 *  `after` once, `every`/`cron` re-arming, exactly as production would, with
 *  microtasks draining between fires the way a real turn of the loop does. */
export function _advanceSchedules(ms: number): Promise<void> {
  // The clock moves even when nothing is scheduled yet: `advance(60_000)` is
  // a minute passing, whether or not a timer was waiting for it.
  if (_wantVirtual) _scheduler();
  const clock = _clock;
  if (!clock) return Promise.resolve();
  if (ms > 0 && !_undoVirtualDate) {
    _undoVirtualDate = _installVirtualDate(() => clock.elapsed());
  }
  return clock.advance(ms);
}

/** Fire the schedules ALREADY DUE on the virtual clock — a `schedule.next`
 *  or `after(id, 0)`, which a real event loop runs right after the method
 *  returns. `null` when nothing is due, so a settle loop that calls this on
 *  every round adds no await (and no reordering of microtasks) to the rounds
 *  where there is nothing to fire. */
export function _fireDueSchedules(): Promise<void> | null {
  return _clock?.hasDue() ? _clock.advance(0) : null;
}

/** Reset the virtual clock + pending schedules (per-mount test isolation). */
export function _resetSchedules(): void {
  _sched?.cancelAll();
  _sched = null;
  _clock = null;
  const undo = _undoVirtualDate;
  _undoVirtualDate = null;
  undo?.();
}

// Signal for AIR reactivity — updated on every state change
const _stateSignal = signal<unknown>(null);

/** Notifies all subscribers and updates signal */
function _notify(): void {
  _stateSignal.set(_state);
  _listeners.notify(_state);
}

// ── Standalone config ──

type StandaloneConfig<S, A, E> = {
  reduce: (
    state: S,
    action: A,
  ) => { state: S; effects: (E | ScheduleEffect | OwnEffect)[] };
  execute: (app: AioApp<S, A>, effect: E) => void;
  persist?: boolean;
  persistKey?: string;
  persistDebounceMs?: number;
  /** WHAT of the state reaches the store — the composed app's per-cell
   *  `persist` filters. Omitted (a raw `initStandalone`, which has no cells to
   *  read a filter off) means the whole state, as before. The rule itself is
   *  `buildDBStateGetter` in `state/cell-persist-filter.ts`, THE one the
   *  server's persistence uses: a second copy here is how the two runtimes
   *  came to disagree about `persist: "none"` in the first place. */
  getDBState?: (state: S) => unknown;
  /** The cells whose slices may come BACK out of the store. The write-side
   *  twin of `getDBState`, from the same module, so a slice that can never be
   *  written can never be restored either — a blob left by an older build (or
   *  by a downgrade) must not refill a cell that asked for `persist: "none"`. */
  restorable?: Set<string>;
  /** The composed cells' `version`/`onMigrate` and their `onRestore` hooks —
   *  run on a restored store exactly as the server's boot runs them (aio-boot
   *  4b/5, the SAME functions: `state/cell-migrate.ts`). Set, the store also
   *  carries `__versions` (the stamp, monotonic, in the same bytes as the
   *  state it describes) and every slice this build does not declare. */
  cells?: {
    migrations: Map<string, CellMigrationInfo>;
    restores: Map<
      string,
      (state: Record<string, unknown>) => Record<string, unknown> | void
    >;
    /** Cells whose `onPersist` SHAPES what they store: their hooks are
     *  handed the stored shape, not only the declared fields. */
    shaped: Set<string>;
    /** `scope: "client"` cells — never persisted (docs/state/cell-contexts.md).
     *  A stored slice under one of their names is carried through every write
     *  untouched, as a slice no declared cell owns is; it never comes back
     *  into state. */
    clientOnly?: Set<string>;
  };
  perfCheck?: PerfCheck;
  perfBudget?: PerfBudget;
  freezeState?: boolean;
  onRestore?: (state: S) => S;
  /** Fires after each committed state change (cell-based standalone uses it to
   *  push the new state into per-cell reactive signals). */
  onCommit?: (state: S) => void;
};

const STORAGE_KEY = "aio_state";

// NATIVE_STORE_GLOBAL — the global an aio Android APK injects
// (`addJavascriptInterface`, see `AioNativeStore` in android-template's
// MainActivity.kt) — and NATIVE_STORE_KEY_GLOBAL, its per-launch key, are named
// once, in browser/native-fetch.ts; tests/android-native-store.test.ts pins
// both to the Kotlin side.

/** The bridge the template has shipped since 1.0.13: every method takes the
 *  per-launch key first and THROWS without it. `addJavascriptInterface`
 *  injects the object into every frame, a third-party `<iframe>` included;
 *  the key reaches only the app's own origin, so that frame can call nothing.
 *  Same contract as `NativeStoreBridge` otherwise. */
type KeyedStoreBridge = {
  read(key: string, k: string): string | null;
  write(key: string, k: string, v: string): boolean;
  exists(key: string, k: string): boolean;
  where(key: string): string;
};

/** The shape the Kotlin bridge exposed up to 1.0.12, and still does in an
 *  app's own `<app>/android/` activity copied from then — unkeyed, so every
 *  frame can use it (`exposedToFrames`). `set` answers whether the bytes
 *  reached the disk — a native store that could not write must not look like
 *  one that did. */
type NativeStoreBridge = {
  get(key: string): string | null;
  set(key: string, value: string): boolean;
  /** Is a value for this key ON DISK, whether or not `get` could read it?
   *  `get` returns null for "never written" AND for "written, and this read
   *  threw", and the adoption path below must not read one as the other.
   *  Optional: a bridge overlaid by an app's own `<app>/android/` may predate
   *  it, and a missing answer means the path behaves exactly as it did. */
  has?(key: string): boolean;
  describe(): string;
};

/** Where a standalone app's state is kept, and whether that store is done
 *  writing by the time `write` returns. */
/** Underscored deliberately: this type is reachable as `aio` INSIDE a
 *  standalone/Android bundle, but `check:api` snapshots only the public
 *  entries — so a bare name here would be public-looking surface with no
 *  instrument guarding it. The underscore says "internal" in the one place
 *  the gate cannot. */
export type _PersistStore = {
  /** `"native"` = the Android file store (durable), `"localStorage"` = the
   *  browser's (lazy), `"none"` = neither exists. */
  readonly kind: "native" | "localStorage" | "none";
  /** True when `write` returning means the bytes are on disk. */
  readonly durable: boolean;
  /** True when a frame from ANOTHER origin can call this store too — the
   *  unkeyed bridge of an activity copied from 1.0.12 or earlier. */
  readonly exposedToFrames: boolean;
  /** One line for the boot log — it names the store AND its durability, so a
   *  developer reading devtools/logcat can see which one this run picked. */
  readonly describe: string;
  read(key: string): string | null;
  /** The boot restore's read, which — unlike `read` — tells "nothing stored
   *  yet" (`{ raw: null }`) apart from "something IS stored and could not be
   *  read back" (`{ unreadable }`, a sentence saying why). A throw means the
   *  same as `unreadable`. The difference decides whether the app may write
   *  at all: a first run must, and a run that could not read what is there
   *  must never write over it. */
  restore(key: string): { raw: string | null } | { unreadable: string };
  write(key: string, value: string): void;
};

/** `read` in terms of `restore`: one answer to "what is stored", so the two
 *  can never disagree. An unreadable value reads as null, loudly. */
function _readVia(
  restore: _PersistStore["restore"],
): _PersistStore["read"] {
  return (k) => {
    const r = restore(k);
    if ("raw" in r) return r.raw;
    console.error(`[aio] \u26a0 persistence: ${r.unreadable}`);
    return null;
  };
}

/** THE decider for "which store does this standalone runtime persist to".
 *
 *  Measured on an API 35 emulator (standalone APK, examples/counter): the
 *  WebView commits localStorage to disk lazily, so a SIGKILL 122 ms after a
 *  committed change restored the state from BEFORE it — the change was gone,
 *  with nothing said. At 933 ms the same change survived. Silent data loss,
 *  which is the one thing this project refuses outright.
 *
 *  So an APK ships a native store: a file written temp → fsync → atomic
 *  rename, durable before `set` returns (MainActivity.kt). The same bundle
 *  opened in a desktop browser has no such object and falls back to
 *  localStorage, which is all a preview can offer.
 *
 *  Pure: everything it inspects arrives in `g`, and the choice is RETURNED,
 *  never stashed — `initStandalone` holds the one instance and both the
 *  restore and the writes go through it, so no second copy of this decision
 *  can exist to disagree with the first.
 *
 *  @decider */
export function _pickPersistStore(g: {
  [NATIVE_STORE_GLOBAL]?: unknown;
  [NATIVE_STORE_KEY_GLOBAL]?: unknown;
  localStorage?: {
    getItem(k: string): string | null;
    setItem(k: string, v: string): void;
  };
}): _PersistStore {
  const raw = g[NATIVE_STORE_GLOBAL] as
    | Partial<KeyedStoreBridge & NativeStoreBridge>
    | undefined;
  const keyed = !!raw && typeof raw.read === "function" &&
    typeof raw.write === "function";
  const key = g[NATIVE_STORE_KEY_GLOBAL];
  if (keyed && typeof key !== "string") {
    // The APK's store is there and this page was not handed its key: a
    // WebView without DOCUMENT_START_SCRIPT (logcat says so), or a page that
    // is not the app's own. Neither localStorage (it loses changes, and it is
    // not where this app's state is) nor a silent empty start: the restore
    // answers "unreadable", so the app runs and writes nothing over its state.
    const why = `the native store is present but this page was not handed ` +
      `its key (${NATIVE_STORE_KEY_GLOBAL}) — the WebView lacks ` +
      `DOCUMENT_START_SCRIPT (update Android System WebView; see logcat, tag ` +
      `"aio"). Nothing is read or written.`;
    return {
      kind: "native",
      durable: false,
      exposedToFrames: false,
      describe: `native file store, LOCKED: ${why}`,
      read: _readVia(() => ({ unreadable: why })),
      restore: () => ({ unreadable: why }),
      write: () => {
        throw new Error(why);
      },
    };
  }
  const native: NativeStoreBridge | undefined = keyed
    ? (() => {
      const b = raw as KeyedStoreBridge;
      const k = key as string;
      return {
        get: (n) => b.read(k, n),
        set: (n, v) => b.write(k, n, v),
        has: (n) => b.exists(k, n),
        describe: () => b.where(k),
      };
    })()
    : raw as NativeStoreBridge | undefined;
  if (
    native && typeof native.get === "function" &&
    typeof native.set === "function"
  ) {
    let where = "";
    try {
      where = ` at ${native.describe()}`;
    } catch {
      // aio-ok: describe() only decorates the boot line with a path. An
      // overlaid bridge that omits it must not stop the app from booting on
      // the store that does work — and the line still names the store.
    }
    const nativeRestore: _PersistStore["restore"] = (k) => {
      let v = native.get(k);
      if (typeof v !== "string" && typeof native.has !== "function") {
        // An activity copied from 1.0.7 has no `has`: a null here is "never
        // written" OR "the read failed", and the first write then replaces
        // what is on disk. Nothing on this side can tell them apart — so read
        // once more (a transient IO error clears), and say what is at stake.
        v = native.get(k);
        if (typeof v !== "string") {
          console.warn(
            `[aio] ⚠ persistence: the native store answered nothing for ` +
              `"${k}", and this APK's own MainActivity (copied from aio ` +
              `1.0.7) has no exists() to tell "never saved" from "saved but ` +
              `unreadable" (see logcat, tag "aio"). If this app had state, ` +
              `the next change REPLACES it — copy class AioNativeStore from ` +
              `aio's android-template.`,
          );
        }
      }
      if (typeof v === "string") return { raw: v };
      // `null` is "never written" OR "written, and the read threw"
      // (MainActivity.kt catches the read and logs it). Ask BEFORE anything
      // else — before adoption, and even when there is nothing to adopt:
      // the second meaning booted the app from its initial state, and its
      // first dispatch wrote that over the real file. `has` is a stat, not
      // a read; an older/overlaid bridge without it is read twice and
      // warned about (above), and a `has` that throws answers "present",
      // the side that overwrites nothing.
      let present: boolean;
      try {
        present = typeof native.has === "function" && native.has(k) === true;
      } catch {
        present = true; // it exists and could not tell — do not overwrite
      }
      if (present) {
        return {
          unreadable: `the native store HAS "${k}" on disk but could not ` +
            `read it back (see logcat, tag "aio"). REFUSING to adopt the ` +
            `older localStorage copy over it, or to write anything over it.`,
        };
      }
      // ADOPT what the previous build wrote.
      //
      // Every standalone APK before this one persisted through
      // `localStorage`. Android keeps an app's data across an upgrade, so
      // after the user installs the new build their state is still on the
      // device — in the store this one no longer reads. Without this the
      // app would come up EMPTY on first launch after an upgrade: the
      // silent data loss this whole change exists to end, reintroduced by
      // the change itself.
      //
      // One-way and one-time: the value is copied into the durable store,
      // so the next boot is a plain native read. The old copy is left where
      // it is — it costs nothing and it is the only thing a downgrade could
      // fall back to. If the copy fails, the value is still RETURNED and
      // the failure is loud: running on the data beats losing it, and the
      // next boot simply tries again.
      // (Only into a store that is genuinely empty for this key — the
      // `has` check above already returned when it is not: adopting over a
      // value that IS on disk would replace the app's real state with the
      // pre-upgrade copy `localStorage` keeps forever, and call it success.)
      const old = g.localStorage?.getItem?.(k);
      if (typeof old !== "string") return { raw: null };
      try {
        if (native.set(k, old) === false) {
          throw new Error(`the native store refused the write`);
        }
        console.info(
          `[aio] persistence: adopted "${k}" from localStorage into the ` +
            `native store — this app was upgraded from a build that used ` +
            `localStorage, and its state has been moved to durable storage.`,
        );
      } catch (e) {
        console.error(
          `[aio] ⚠ persistence: found "${k}" in localStorage but could NOT ` +
            `copy it into the native store (${e}). Running on the ` +
            `localStorage copy for now — nothing is lost, but until this ` +
            `succeeds a kill right after a change can still lose it.`,
        );
      }
      return { raw: old };
    };
    return {
      kind: "native",
      durable: true,
      exposedToFrames: !keyed,
      describe: `native file store${where} (fsync + atomic rename on every ` +
        `change — a kill right after a change cannot lose it)`,
      read: _readVia(nativeRestore),
      restore: nativeRestore,
      write: (k, v) => {
        // `false` = the native side caught an IO error and already logged it.
        // Throwing here puts it in front of the developer twice rather than
        // letting a failed save look like a save.
        if (native.set(k, v) === false) {
          throw new Error(
            `the native store refused the write (see logcat, tag "aio")`,
          );
        }
      },
    };
  }
  const ls = g.localStorage;
  if (ls && typeof ls.getItem === "function") {
    return {
      kind: "localStorage",
      durable: false,
      exposedToFrames: false,
      describe: "localStorage (the host commits it to disk on its own " +
        "schedule — a crash within a second of a change can lose it)",
      read: (k) => ls.getItem(k),
      // A throwing getItem (a SecurityError, a quota-corrupted profile)
      // propagates: the caller reads a throw as "unreadable".
      restore: (k) => ({ raw: ls.getItem(k) }),
      write: (k, v) => ls.setItem(k, v),
    };
  }
  return {
    kind: "none",
    durable: false,
    exposedToFrames: false,
    describe: "NONE — no native store and no localStorage on this host",
    read: () => null,
    restore: () => ({ raw: null }),
    write: () => {
      throw new Error(
        "no storage on this host (no native store, no localStorage)",
      );
    },
  };
}

/** The slice of `Document` the iframe watch reads. */
type _IframeDoc = {
  baseURI?: string;
  location?: { origin?: string };
  documentElement?: unknown;
  querySelectorAll?(
    sel: string,
  ): ArrayLike<{ getAttribute(n: string): string | null }>;
};
let _stopIframeWatch: (() => void) | null = null;

/** Warn when a standalone APK's page embeds a frame from ANOTHER origin while
 *  its store is UNKEYED.
 *
 *  `addJavascriptInterface` injects `AioNativeStore` into every frame of the
 *  WebView, and `onPageStarted` (which removes it from a foreign page) fires
 *  for the MAIN frame only. The template's bridge is keyed per launch, and the
 *  key reaches only the app's own origin — but an app's own activity copied
 *  from 1.0.12 or earlier installs the unkeyed `get/set`, and there a
 *  third-party `<iframe>` can read or overwrite the app's saved state. Such an
 *  app is told, once per origin, the moment the frame appears (and the build
 *  warns about the activity). Returns a stop fn.
 *  @internal */
export function _watchForeignIframes(
  doc: _IframeDoc | undefined,
  say: (msg: string) => void,
): () => void {
  if (!doc || typeof doc.querySelectorAll !== "function") return () => {};
  const pageOrigin = doc.location?.origin ?? "";
  const said = new Set<string>();
  const scan = () => {
    const frames = doc.querySelectorAll!("iframe[src]");
    for (let i = 0; i < frames.length; i++) {
      const src = frames[i]!.getAttribute("src") ?? "";
      let origin: string;
      try {
        origin = new URL(src, doc.baseURI ?? pageOrigin).origin;
      } catch {
        continue; // aio-ok: an unparseable src loads nothing to expose
      }
      // "null" = about:blank / data: / srcdoc — no third party behind it.
      if (origin === "null" || origin === pageOrigin || said.has(origin)) {
        continue;
      }
      said.add(origin);
      say(
        `[aio] \u26a0 security: this page embeds an <iframe> from ${origin}. ` +
          `This APK's own MainActivity installs the UNKEYED native state ` +
          `store (AioNativeStore, copied from aio 1.0.12 or earlier), which ` +
          `is injected into EVERY frame, so that page can read and overwrite ` +
          `this app's saved state. Copy the keyed store from aio's ` +
          `android-template, or embed only content you trust — see ` +
          `docs/build/targets.md.`,
      );
    }
  };
  scan();
  const MO = (globalThis as {
    MutationObserver?: new (cb: () => void) => {
      observe(t: unknown, o: Record<string, unknown>): void;
      disconnect(): void;
    };
  }).MutationObserver;
  if (typeof MO !== "function" || !doc.documentElement) return () => {};
  const mo = new MO(scan);
  mo.observe(doc.documentElement, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["src"],
  });
  return () => mo.disconnect();
}

/** Drop the slices of a restored blob that this app would never WRITE.
 *
 *  A cell declaring `persist: "none"` is filtered out of every write
 *  (`getDBState`), so nothing it owns can be on disk — unless an older build,
 *  or a downgrade, put it there. Restoring it then would hand the cell state
 *  it explicitly refused to keep, and on a machine where the app has not
 *  changed since the downgrade it would stay there for good. Same set, both
 *  directions. `undefined` (a raw `initStandalone`) restores everything, as
 *  before. */
function restorableOnly(
  persisted: unknown,
  restorable: Set<string> | undefined,
  declared?: Record<string, unknown>,
): unknown {
  if (!restorable || !persisted || typeof persisted !== "object") {
    return persisted;
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(persisted as Record<string, unknown>)) {
    // A declared cell comes back only when it persists. A key this build does
    // NOT declare (a renamed cell, a parked `__` slice) is not a `persist:
    // "none"` cell: it rides along, for boot to preserve (see initStandalone)
    // — dropped here, the first write deleted it from the store.
    // OWN keys: `k in declared` is true for every Object.prototype name, so a
    // stored undeclared cell named `toString`/`valueOf`/… was treated as a
    // declared `persist: "none"` cell and DROPPED — the rename/orphan carry
    // the server keeps. See scripts/check-proto-in.ts.
    if (
      restorable.has(k) ||
      (declared !== undefined && !Object.hasOwn(declared, k))
    ) {
      out[k] = v;
    }
  }
  return out;
}

/** The boot restore, with the one rule that keeps it from losing data: a
 *  value that IS stored and cannot be used is never written over.
 *
 *  - nothing stored → a first run; the app writes as normal.
 *  - stored and read, `apply` succeeds → restored.
 *  - stored, read, but `apply` throws (corrupt JSON, a blob the merge
 *    refuses) → the raw text is copied byte-for-byte to
 *    `<key>.corrupt-<length>-<hash>` in the SAME store and read back to prove it landed;
 *    only then is `<key>` written again — at once, with the state this run
 *    started from (`setAside`, which the caller acts on). Waiting for the
 *    app's first change left the corrupt blob under `<key>`, so every launch
 *    that ended before a change (killed, closed at once) set aside ANOTHER
 *    full-size copy — until the store's quota was full and every save was
 *    refused. If the copy cannot be proven, writes stay refused.
 *  - stored and NOT readable (a read that threw, a native `has` with no
 *    `get`) → no bytes to copy, so nothing may be written this run: the
 *    original is left exactly as it is, and a restart reads it again (a
 *    transient IO error or an OOM on a large state clears itself).
 *
 *  Both failures are `console.error`, the same in dev and prod, and each
 *  line says where the original is and what to do. Returns the reason writes
 *  are refused, or null. */
function _restoreOrQuarantine(
  store: _PersistStore,
  key: string,
  apply: (raw: string) => void,
): { writesRefused: string | null; setAside?: true } {
  const where = `${store.kind} store` +
    (store.kind === "native" ? ` (${store.describe})` : "");
  let r: { raw: string | null } | { unreadable: string };
  try {
    r = store.restore(key);
  } catch (e) {
    r = { unreadable: `reading "${key}" threw: ${e}` };
  }
  if ("unreadable" in r) {
    const why = `the saved state "${key}" in the ${where} could not be ` +
      `read at boot (${r.unreadable}). It has NOT been touched and nothing ` +
      `this run changes will be saved over it — restart the app to read it ` +
      `again; if this repeats, copy "${key}" out of the store before ` +
      `anything else.`;
    console.error(`[aio] \u2717 persistence: ${why}`);
    return { writesRefused: why };
  }
  if (r.raw === null) return { writesRefused: null };
  const raw = r.raw;
  try {
    apply(raw);
    return { writesRefused: null };
  } catch (e) {
    // Named by CONTENT, not by time: `<key>` is replaced only by a reset
    // write that succeeds, and one that fails (a shaper that throws, a
    // refused native write) left the same blob to be set aside again at
    // every launch — a new full-size copy each time, until the quota was
    // full. The same bytes now land on the same name.
    let h = 0x811c9dc5;
    for (let i = 0; i < raw.length; i++) {
      h = Math.imul(h ^ raw.charCodeAt(i), 0x01000193);
    }
    const aside = `${key}.corrupt-${raw.length}-${(h >>> 0).toString(16)}`;
    try {
      store.write(aside, raw);
      if (store.read(aside) !== raw) {
        throw new Error(`the copy read back different from what was written`);
      }
    } catch (e2) {
      const why = `the saved state "${key}" in the ${where} could not be ` +
        `restored (${e}), and setting it aside as "${aside}" failed (${e2}). ` +
        `It has NOT been touched and nothing this run changes will be saved ` +
        `over it — copy "${key}" out of the store, then restart.`;
      console.error(`[aio] \u2717 persistence: ${why}`);
      return { writesRefused: why };
    }
    console.error(
      `[aio] \u2717 persistence: the saved state "${key}" in the ${where} ` +
        `could not be restored (${e}). The app started from its INITIAL ` +
        `state. The original is preserved byte-for-byte as "${aside}" in ` +
        `the same store — repair it and put it back under "${key}" to ` +
        `recover it; "${key}" now holds the state this run started from.`,
    );
    return { writesRefused: null, setAside: true };
  }
}

const _isRecord = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);

/** `next` with every field of `live` that `written` (live's own saved form)
 *  leaves out put back — the non-persisted part of a cell. A field the
 *  document dropped that WAS written stays dropped: the other tab removed it. */
function _overlayUnwritten(
  next: unknown,
  live: unknown,
  written: unknown,
): unknown {
  if (!_isRecord(next) || !_isRecord(live) || !_isRecord(written)) return next;
  const out = { ...next };
  for (const k of Object.keys(live)) {
    if (!Object.hasOwn(written, k)) out[k] = live[k];
    else if (Object.hasOwn(next, k)) {
      out[k] = _overlayUnwritten(next[k], live[k], written[k]);
    }
  }
  return out;
}

/** How long the lazy store (localStorage) waits before writing. `aio.run`
 *  may ask for less, never more — see `StandaloneRunConfig.persistDebounceMs`. */
const STORE_DEBOUNCE_MS = 100;

/** Initializes standalone runtime — call before AIR mounts */
export function initStandalone<S, A, E>(
  initialState: S,
  config: StandaloneConfig<S, A, E>,
): AioApp<S, A> {
  const { reduce, execute } = config;
  const shouldPersist = config.persist !== false;
  // aio-ok(persist-decider): the ONE whole-state default — a raw initStandalone has no cells, so no filter exists; composed apps pass buildDBStateGetter below.
  const cellDBState = config.getDBState ?? ((s: S) => s as unknown);
  const getUIState = (s: S) => s;
  const persistKey = config.persistKey ?? STORAGE_KEY;

  // ONE store for this runtime — chosen once, used by the restore below and
  // by every write. See _pickPersistStore.
  const store = _pickPersistStore(
    globalThis as unknown as Parameters<typeof _pickPersistStore>[0],
  );
  if (shouldPersist) {
    // Observable at boot: which store, and whether it is durable. A developer
    // who cannot see which one a run picked cannot reason about what a crash
    // costs. Reaches Android logcat too (chromium relays page console lines).
    console.info(`[aio] persistence: ${store.describe}`);
  }
  // An UNKEYED native bridge (an app's own activity copied from 1.0.12 or
  // earlier) answers every FRAME of the APK's WebView, not only the app's own
  // page (see `_watchForeignIframes`). Said, never silent. The template's
  // keyed bridge answers only the app's own origin, so nothing to say there.
  if (store.exposedToFrames) {
    _stopIframeWatch?.();
    _stopIframeWatch = _watchForeignIframes(
      (globalThis as { document?: _IframeDoc }).document,
      (msg) => console.error(msg),
    );
  }

  // Restore
  // A composed app starts from a fresh COPY of its declared state, as the
  // server's boot does (`cloneState`): the restore hooks below write into it,
  // and the declared state is frozen.
  let state: S = initialState;
  /** Why this run must NEVER write to `persistKey` — set when the restore
   *  FAILED on a value that is there and could not be set aside first. */
  let writesRefused: string | null = null;
  /** The restore set a corrupt value aside: `persistKey` is written with the
   *  starting state as soon as the writer exists (below). */
  let setAside = false;
  /** Stored `persist: "none"` slices the restore dropped — see below. */
  let unkept: string[] = [];
  const cellsCfg = config.cells;
  const declared = initialState as Record<string, unknown>;
  /** Stored slices under a `scope: "client"` cell's name — see below. */
  const clientStored: Record<string, unknown> = {};
  /** The `__versions` stamp every write carries — monotonic per cell. */
  const stamp: Record<string, number> = {};
  /** Stored slices no declared cell owns — carried into every write, verbatim. */
  const carried: Record<string, unknown> = {};
  const hookLog = {
    trace: () => {},
    debug: () => {},
    info: (m: string) => console.info(`[aio] ${m}`),
    warn: (m: string) => console.warn(`[aio] \u26a0 ${m}`),
    error: (m: string) => console.error(`[aio] \u2717 ${m}`),
  } as unknown as Log;
  const _reportOpts: ReportErrorOpts = {
    onError: undefined,
    prod: true,
  };
  /** The exact bytes this tab last read from or wrote to `persistKey` (null =
   *  nothing stored). On localStorage every OTHER tab of the app writes the
   *  same key: a store that no longer holds these bytes was written by
   *  someone else since — see `crossTab` below. */
  let lastSeen: string | null = null;

  /** THE restore — run once at boot, and again (with `adopt`) whenever this
   *  tab takes over a document another tab of the app saved: the same
   *  merge, migrations, version stamp, carried slices and `onRestore` hooks
   *  either way, so an adopted document is read exactly as a reload would
   *  read it. `adopt` skips the quarantine (the caller decides what a
   *  document it cannot read means) and the boot-only notices.
   *
   *  The app's and cells' `onRestore` run again on every adopted document,
   *  on purpose: it is stored data this tab has not read yet (possibly from
   *  another build), and `onRestore` is the repair every such read gets. The
   *  parts a save does not store are put back from this tab's live state
   *  (`adopt.keep`, after the merge and migrations) BEFORE those hooks run,
   *  so a field a hook derives from the adopted data is the derived value. */
  function restoreState(
    adopt?: { raw: string | null; keep?: (s: S) => S },
  ): void {
    state = config.cells ? cloneState(initialState) : initialState;
    unkept = [];
    for (const o of [clientStored, stamp, carried]) {
      for (const k of Object.keys(o)) delete (o as Record<string, unknown>)[k];
    }
    /** The stored document as read (cells only) — set when a restore
     *  happened, which is the only time the boot hooks below run. */
    let stored: Record<string, unknown> | null = null;
    /** The live overlay, once, in place: the hooks below see it. */
    let keep = adopt?.keep;
    const keepLiveNow = () => {
      const next = keep?.(state);
      if (next !== undefined && next !== state) {
        // A copy: the put-back slices are this tab's COMMITTED (frozen) ones,
        // and the onRestore hooks below may write to them, as at boot.
        Object.assign(state as object, cloneState(next));
      }
      keep = undefined;
    };
    const apply = (raw: string) => {
      lastSeen = raw;
      const doc = JSON.parse(raw);
      // A client cell is declared but never restorable, so `restorableOnly`
      // drops its slice — and the first write then deleted it from the store.
      // The server never declares one, so there the same slice rides as an
      // undeclared key; set it aside here to be carried the same way.
      if (cellsCfg?.clientOnly && doc && typeof doc === "object") {
        for (const id of cellsCfg.clientOnly) {
          if (Object.hasOwn(doc, id)) clientStored[id] = doc[id];
        }
      }
      const persisted = restorableOnly(
        doc,
        config.restorable,
        cellsCfg ? declared : undefined,
      );
      if (persisted && typeof persisted === "object" && doc) {
        unkept = Object.keys(doc).filter((k) =>
          !Object.hasOwn(persisted, k) && !Object.hasOwn(clientStored, k)
        );
      }
      state = deepMerge(
        // The fresh copy as the merge base (see `state`): `deepMerge` hands a
        // key the store does not carry straight back by reference.
        state as Record<string, unknown>,
        persisted as Record<string, unknown>,
      ) as S;
      if (cellsCfg && persisted && typeof persisted === "object") {
        stored = persisted as Record<string, unknown>;
      }
    };
    if (adopt) {
      lastSeen = adopt.raw;
      if (adopt.raw !== null) apply(adopt.raw);
    } else if (shouldPersist) {
      const r = _restoreOrQuarantine(store, persistKey, apply);
      writesRefused = r.writesRefused;
      setAside = r.setAside === true;
    }

    // ── The server's restore passes, on this runtime (aio-boot 4b / 5 / 5b) ──
    // Without them the SAME app.ts lost data only once packaged: an APK update
    // whose cell renamed a field (`version` + `onMigrate`) dropped the old
    // value in the merge above and never ran the hook; a cell's `onRestore`
    // never ran; and a stored cell this build no longer declares was deleted
    // by the first write. tests/standalone-migrate-restore.test.ts.
    for (const [id, slice] of Object.entries(clientStored)) {
      carried[id] = slice;
      if (!adopt) {
        console.info(
          `[aio] persist: stored slice "${id}" belongs to a scope: "client" ` +
            `cell, which is never persisted — kept in the store untouched, not ` +
            `restored (the cell starts from its declared state).`,
        );
      }
    }
    if (cellsCfg) {
      const raw = stored as Record<string, unknown> | null;
      const v = raw?.__versions;
      if (v && typeof v === "object" && !Array.isArray(v)) {
        for (const [c, n] of Object.entries(v as Record<string, unknown>)) {
          if (typeof n === "number" && Number.isFinite(n)) stamp[c] = n;
        }
      }
      const storedVersions = { ...stamp };
      for (const [c, info] of cellsCfg.migrations) {
        if (info.version > 0) {
          stamp[c] = Math.max(info.version, stamp[c] ?? 0);
        }
      }
      if (raw) {
        const s = state as Record<string, unknown>;
        // Undeclared slices ride into state so the app's `onRestore` can
        // migrate them (a rename is one hook), exactly as on the server.
        for (const k of Object.keys(raw)) {
          if (!Object.hasOwn(declared, k) && !k.startsWith("__")) s[k] = raw[k];
        }
        // A shaped cell's stored slice is read against what this build's
        // `onPersist` writes for its declared state (the server's
        // `shapeSchema`): the declared defaults first, the restored slice when
        // the hook cannot take the defaults.
        const schema: Record<string, unknown> = {};
        for (const c of cellsCfg.shaped) {
          for (const src of [declared[c], s[c]]) {
            try {
              const out = (cellDBState({ [c]: src } as S) as
                | Record<string, unknown>
                | undefined)?.[c];
              if (out && typeof out === "object" && !Array.isArray(out)) {
                schema[c] = JSON.parse(JSON.stringify(out));
              }
              break;
            } catch {
              // aio-ok: the persist path reports this same throw on its first
              // write; here it only means the slice is read against the
              // declared state instead.
            }
          }
        }
        // A store with NO `__versions` at all predates the stamp (every write
        // since carries one, `{}` included), so its cells' versions are
        // UNKNOWN — not 0. The build that wrote it may have declared `version:
        // 2` already, and `onMigrate(s, 0)` over a slice that is in the current
        // shape is the cookbook's `migratePrefs` reading a field that is gone:
        // the user's value reset by an aio update that touched no app code. A
        // slice that fits the declared shape is taken as current (stamped, no
        // hook); one that does not is older, and migrates from 0 — the only
        // way its renamed fields survive the merge.
        if (!("__versions" in raw)) {
          for (const [c, info] of cellsCfg.migrations) {
            if (
              info.version <= 0 ||
              !Object.hasOwn(raw, c) ||
              Object.hasOwn(storedVersions, c)
            ) {
              continue;
            }
            const drift = detectShapeDrift(
              { [c]: Object.hasOwn(schema, c) ? schema[c] : declared[c] },
              { [c]: raw[c] },
            ).filter((d) =>
              d.issue === "unknown-field" || d.issue === "type-changed"
            );
            if (drift.length === 0) {
              storedVersions[c] = info.version;
              hookLog.info(
                `migrate: ${c}'s store predates version stamps and its slice ` +
                  `matches the declared shape — stamped at v${info.version}, ` +
                  `onMigrate not run`,
              );
            }
          }
        }
        const migratedRaw = new Map<string, Record<string, unknown>>();
        // A throw is the server's refusal to boot (PERSIST_SCHEMA): nothing has
        // been written, so the stored data is intact for a fixed build.
        const report = applyCellMigrations(
          s,
          cellsCfg.migrations,
          storedVersions,
          hookLog,
          raw,
          declared,
          cellsCfg.shaped.size ? { schema, migratedRaw } : undefined,
        );
        const migrated = new Set(
          report.filter((r) =>
            r.outcome === "migrated" || r.outcome === "downgrade"
          ).map((r) => r.cell),
        );
        // Shape drift the migration did not account for — a field renamed or
        // retyped with no `version` bump. The merge above already dropped it,
        // and this run's first write deletes it from the store: said, as the
        // server's boot says it (aio-boot 4b), never lost in silence.
        const drift = detectShapeDrift({ ...declared, ...schema }, raw, {
          skip: new Set(report.map((r) => r.cell)),
        });
        if (drift.length > 0) {
          console.warn(`[aio] \u26a0 persist: ${shapeDriftSummary(drift)}`);
        }
        for (const r of report) {
          if (r.outcome !== "downgrade") continue;
          const key = downgradeParkKey(r.cell);
          if (Object.hasOwn(raw, key) || raw[r.cell] === undefined) continue;
          carried[key] = raw[r.cell];
        }
        keepLiveNow();
        for (const [id, hook] of cellsCfg.restores) {
          const slice = s[id];
          if (slice === undefined) continue;
          s[id] = runCellRestore(
            id,
            hook,
            slice as Record<string, unknown>,
            // As the server's boot hands it (aio-boot step 5): the stored shape
            // — or the migration's output, which IS this boot's stored slice.
            cellsCfg.shaped.has(id)
              ? {
                stored: migratedRaw.get(id) ?? raw[id],
                declared: declared[id],
                retyped: migratedRaw.has(id) || !migrated.has(id),
              }
              : undefined,
            hookLog,
          );
        }
      }
    }

    keepLiveNow();
    // onRestore — let user transform/validate restored state before UI renders
    if (config.onRestore) {
      try {
        // MUTATE OR REPLACE — the server's rule (aio-boot step 5): a hook
        // written `(s) => { s.net.online = false }` returns nothing, and
        // `state = onRestore(state)` made the whole state `undefined` — the
        // app died at boot, only once packaged.
        const next = config.onRestore(state) as unknown;
        refuseThenable(next);
        if (next !== undefined && next !== state) {
          if (next === null || typeof next !== "object") {
            throw new Error(
              `returned ${
                next === null ? "null" : typeof next
              } — return the state, or mutate it and return nothing`,
            );
          }
          state = next as S;
        }
      } catch (e) {
        const err = createAioError("HOOK_ERROR", e, { hookName: "onRestore" });
        reportAioError(err, _reportOpts);
      }
    }
    if (cellsCfg) {
      const raw = stored as Record<string, unknown> | null;
      const s = state as Record<string, unknown>;
      for (const k of Object.keys(raw ?? {})) {
        // `__…` keys are framework-parked data (a pre-downgrade slice): never
        // in state, carried by every write. The stamp is rebuilt, not carried.
        if (k === "__versions") continue;
        if (k.startsWith("__")) {
          carried[k] = raw![k];
          continue;
        }
        if (Object.hasOwn(declared, k)) continue;
        if (Object.hasOwn(s, k)) {
          carried[k] = s[k];
          delete s[k];
          if (!adopt) {
            console.warn(
              `[aio] \u26a0 persist: stored cell "${k}" is not declared by this ` +
                `build — its data is PRESERVED in the store, untouched. Migrate ` +
                `it in onRestore (read state.${k}, move what you need, delete the ` +
                `key to consume it), or re-declare the cell to get it back as-is.`,
            );
          }
        }
      }
    }
  }
  restoreState();

  _state = getUIState(state);
  _stateSignal.set(_state);

  /** What one write stores: the cells' persisted slices, plus — for a
   *  composed app — the slices no declared cell owns and the version stamp,
   *  in the SAME bytes, so a crash can never leave state without the version
   *  that describes it (the server's one-transaction rule). */
  const getDBState = (s: S): unknown => {
    const doc = cellDBState(s);
    if (!config.cells || !doc || typeof doc !== "object") return doc;
    return {
      ...carried,
      ...(doc as Record<string, unknown>),
      // Always, `{}` included: its presence is what tells the next boot this
      // store was stamped (see the unstamped-store rule above).
      __versions: stamp,
    };
  };

  // Persistence. A DURABLE store writes on the spot; a lazy one is debounced.
  const persistMs = config.persistDebounceMs ?? STORE_DEBOUNCE_MS;
  let persistTimer: ReturnType<typeof setTimeout> | null = null;
  let slowWriteWarned = false;
  /** Set once close() has written the final snapshot — see schedulePersist. */
  let finalWritten = false;
  let refusalSaid = false;

  // ── Other tabs (localStorage only) ──
  // Every tab of a web/PWA build holds its own copy of the state and writes
  // the WHOLE document to the ONE shared key. Unchecked, the later writer
  // silently erased what an earlier tab saved — and a tab still on an older
  // build wrote its old shape over what a newer tab had migrated.
  // tests/standalone-cross-tab.test.ts. The rules:
  //  - another tab's save (a `storage` event — the browser fires it in every
  //    OTHER tab) is ADOPTED through the boot's own restore (`restoreState`:
  //    migrations, stamp, `onRestore`), and the page re-renders;
  //  - before every write the store is compared with the bytes this tab last
  //    read or wrote; if another tab saved since (its event not delivered
  //    yet), THE STORE WINS: this tab adopts it and does not write. Either way
  //    a change of this tab's that was not saved yet is DROPPED — said as an
  //    error, naming it, never silently;
  //  - a document stamped by a NEWER build (a cell version above this tab's)
  //    is neither adopted nor written over: writes are refused for the rest of
  //    this run, with "reload this tab".
  // The Android store is one WebView's own file: no other tab exists there.
  const crossTab = shouldPersist && store.kind === "localStorage";
  /** The state as of the last write or adoption — anything else is unsaved. */
  let synced: S = state;
  /** The action types since then (a few, for the drop message). */
  const unsaved: string[] = [];
  let unsavedCount = 0;
  let adoptSaid = false;
  /** This boot's fence, once it exists — a retired boot publishes nothing. */
  let liveFence: BootFence | null = null;

  /** Cells the stored document stamps ABOVE this tab's own stamp — the
   *  document came from a newer build of the app. */
  function newerCells(raw: string | null): string[] {
    if (!cellsCfg || raw === null) return [];
    const v = (JSON.parse(raw) as { __versions?: unknown } | null)
      ?.__versions;
    if (!v || typeof v !== "object" || Array.isArray(v)) return [];
    return Object.entries(v as Record<string, unknown>)
      .filter(([c, n]) =>
        Object.hasOwn(declared, c) && typeof n === "number" &&
        n > (stamp[c] ?? 0)
      )
      .map(([c, n]) => `${c} v${n} > v${stamp[c] ?? 0}`);
  }

  /** The bytes a write of `s` stores; undefined when the app's own persist
   *  shaping throws (every write reports that throw itself). */
  function bytesOf(s: S): string | undefined {
    try {
      return JSON.stringify(getDBState(s));
    } catch {
      // aio-ok: the persist path reports this same throw on every write;
      // here it only means "cannot tell" — the caller falls back to the
      // conservative answer.
      return undefined;
    }
  }

  /** An adopted document replaces only what a save stores. The restore
   *  starts from the DECLARED state, so everything the document does not
   *  carry — a `persist: "none"` (or client) cell, a field a persist filter
   *  leaves out — would go back to its default whenever another tab saved: a
   *  half-typed draft, a session token, lost in silence. Those parts are put
   *  back from this tab's live state. `written` is the live state's own save
   *  bytes: a field absent from it is not persisted. A `persist: { transform }`
   *  cell's stored shape is not its state's, so its slice is adopted whole, as
   *  a reload reads it. */
  function keepLive(next: S, live: S, written: string | undefined): S {
    if (!cellsCfg) return next;
    const doc = written === undefined
      ? undefined
      : JSON.parse(written) as Record<string, unknown>;
    const out = { ...(next as Record<string, unknown>) };
    const was = live as Record<string, unknown>;
    for (const k of Object.keys(declared)) {
      if (!config.restorable?.has(k)) out[k] = was[k];
      else if (doc && !cellsCfg.shaped.has(k)) {
        out[k] = Object.hasOwn(doc, k)
          ? _overlayUnwritten(out[k], was[k], doc[k])
          : was[k];
      }
    }
    return out as S;
  }

  /** Take over `raw` — what another tab saved under `persistKey`. */
  function adoptFromStore(raw: string | null, trigger: string): void {
    const where = `"${persistKey}" in localStorage`;
    const base = bytesOf(synced);
    // The other tab stored exactly what this tab's last save point would
    // store — two tabs booted on an EMPTY store, and the first to change
    // anything (even a `persist: "none"` cell) wrote the defaults. Nothing
    // to adopt: this tab's own pending change stays and is written next.
    if (raw !== null && raw === base) {
      lastSeen = raw;
      return;
    }
    const mine = state === synced ? base : bytesOf(state);
    // Only a change to what the store holds can be dropped by adoption — a
    // non-persisted one is kept (see `keepLive`).
    const dirty = state !== synced && (mine === undefined || mine !== base);
    const dropped = dirty
      ? `${unsaved.join(", ")}${
        unsavedCount > unsaved.length
          ? ` and ${unsavedCount - unsaved.length} more`
          : ""
      }`
      : "";
    const prev = {
      state,
      stamp: { ...stamp },
      carried: { ...carried },
      clientStored: { ...clientStored },
      unkept,
      lastSeen,
    };
    let newer: string[] = [];
    try {
      newer = newerCells(raw);
      if (newer.length === 0) {
        restoreState({ raw, keep: (s) => keepLive(s, prev.state, mine) });
      }
    } catch (e) {
      // Put back exactly what this tab had: its state is still good, it is
      // only the store this tab can no longer safely write to.
      state = prev.state;
      unkept = prev.unkept;
      lastSeen = prev.lastSeen;
      for (
        const [o, from] of [
          [stamp, prev.stamp],
          [carried, prev.carried],
          [clientStored, prev.clientStored],
        ] as const
      ) {
        for (const k of Object.keys(o)) {
          delete (o as Record<string, unknown>)[k];
        }
        Object.assign(o, from);
      }
      writesRefused = `another tab saved ${where} and this tab could not ` +
        `read it (${e}) — nothing this tab changes will be saved over it. ` +
        `Reload this tab.`;
      cancelTimer();
      console.error(`[aio] \u2717 persistence: ${writesRefused}`);
      return;
    }
    if (newer.length > 0) {
      writesRefused = `another tab running a NEWER version of this app ` +
        `saved ${where} (${newer.join(", ")}). This tab runs an older build ` +
        `and will not write over it${
          dirty ? ` — its unsaved change(s) ${dropped} are NOT saved` : ""
        }. Reload this tab to get the new version.`;
      cancelTimer();
      console.error(`[aio] \u2717 persistence: ${writesRefused}`);
      return;
    }
    synced = state;
    unsaved.length = 0;
    unsavedCount = 0;
    cancelTimer();
    if (liveFence && !liveFence.dead) {
      _state = getUIState(state);
      _notify();
      config.onCommit?.(state);
    }
    if (dirty) {
      console.error(
        `[aio] \u2717 persistence: another tab of this app saved ${where} ` +
          `while this tab had unsaved changes made on the older state ` +
          `(${dropped}; noticed ${trigger}). The other tab's save wins — this ` +
          `tab now shows the stored state and THOSE CHANGES ARE DROPPED. Two ` +
          `tabs editing at once: the first save to reach the store wins.`,
      );
    } else if (!adoptSaid && isDevMode()) {
      adoptSaid = true;
      console.info(
        `[aio] persistence: another tab of this app saved ${where} — this ` +
          `tab adopted it (said once).`,
      );
    }
  }

  /** Before a write: may this tab write, or did another tab save since? */
  function storeIsOurs(what: string): boolean {
    let current: string | null;
    try {
      current = store.read(persistKey);
    } catch (e) {
      // The write that follows will most likely fail the same way, and say so.
      console.error(
        `[aio] \u2717 persistence: could not read "${persistKey}" before ` +
          `the ${what} to check for another tab's save (${e})`,
      );
      return true;
    }
    if (current === lastSeen) return true;
    adoptFromStore(current, `at this tab's ${what}`);
    return false;
  }

  function cancelTimer(): void {
    if (persistTimer) {
      clearTimeout(persistTimer);
      persistTimer = null;
    }
  }

  function writeNow(what: string): void {
    // The final snapshot is the LAST write — the server's order too. The
    // cells' `:__destroy` teardown dispatches after close() still commit, and
    // on the durable store each one wrote straight through (a lazy store's
    // background flush did the same later): every clean close replaced the
    // app's state with its teardown state. Pinned by tests/hosts.test.ts.
    if (finalWritten) return;
    if (writesRefused !== null) {
      // The restore could not read what is stored, and could not set it
      // aside: writing now would replace it with this run's state. Refused
      // for the whole run — said at boot, and again on the first refusal.
      if (!refusalSaid) {
        refusalSaid = true;
        console.error(
          `[aio] \u2717 ${what} to ${store.kind} REFUSED — ${writesRefused}`,
        );
      }
      return;
    }
    if (crossTab && !storeIsOurs(what)) return;
    let json: string | undefined;
    try {
      const t0 = Date.now();
      const saving = state;
      json = JSON.stringify(getDBState(saving));
      store.write(persistKey, json);
      lastSeen = json;
      synced = saving;
      unsaved.length = 0;
      unsavedCount = 0;
      // An fsync per change is the price of "a kill cannot lose it". If it
      // ever costs more than two frames, say so ONCE rather than let the app
      // feel mysteriously heavy: that is a state big enough to want
      // `persist: "none"` on a cell, not a store to give up on.
      const ms = Date.now() - t0;
      if (store.durable && ms > 32 && !slowWriteWarned) {
        slowWriteWarned = true;
        console.warn(
          `[aio] ⚠ a durable save took ${ms}ms for ${
            _mb(json)
          } — the whole state is written and fsync'd on every change, so ` +
            `this cost is paid per keystroke. ${STANDALONE_STATE_FIX}`,
        );
      }
    } catch (e) {
      // A save that did not happen is data loss, not a warning. It used to be
      // `console.warn`, which in a logcat flood reads like a note — and this
      // path got a NEW way to be reached when `getDBState` started running
      // the app's own `persist`/`onPersist` on this runtime: a shaper that
      // throws persists NOTHING, every change, for as long as the app runs.
      // The server answers that with a PERSIST_ERROR; this is the loudest
      // thing a page has, and it says what it costs.
      // A full quota is the one cause with a known fix: the state outgrew
      // the host's store (localStorage is ~5 MB in most browsers). Say so,
      // with the size and the way out, instead of a bare DOMException.
      const quota = _isQuotaError(e)
        ? ` The state (${
          json === undefined ? "?" : _mb(json)
        }) is over this host's ${store.kind} quota. ${STANDALONE_STATE_FIX}`
        : "";
      console.error(
        `[aio] ✗ ${what} to ${store.kind} FAILED — THIS CHANGE IS NOT SAVED ` +
          `and no later change will be either until this stops.${quota}`,
        e,
      );
    }
  }

  function schedulePersist(): void {
    if (!shouldPersist) return;
    // Durable store: write here, synchronously, so the change is on disk
    // before the dispatch that made it returns — there is no window left for
    // a kill to land in. Debouncing it would put one back.
    if (store.durable) {
      writeNow("persist");
      return;
    }
    if (persistTimer) return;
    persistTimer = setTimeout(() => {
      persistTimer = null;
      writeNow("persist");
    }, persistMs);
  }

  function flushPersist(): void {
    if (!shouldPersist) return;
    if (persistTimer) {
      clearTimeout(persistTimer);
      persistTimer = null;
    }
    writeNow("flush");
  }
  _cancelPersist = () => {
    if (persistTimer) {
      clearTimeout(persistTimer);
      persistTimer = null;
    }
  };
  // The corrupt original is proven set aside: replace it NOW, so the next
  // launch reads valid data instead of setting aside another copy of it.
  if (setAside) writeNow("reset");
  // A `persist: "none"` slice an older build left is not restored — and not
  // left on disk until the first change either (an APK is killed, not
  // closed, so that change may never come). The server scrubs at boot too.
  else if (unkept.length > 0) {
    writeNow("scrub");
    console.info(
      `[aio] persist: removed the stored slice(s) of persist:"none" ` +
        `cell(s) ${unkept.join(", ")} — left by an older build`,
    );
  }
  // …and from the pre-upgrade copy an APK that moved to the native store
  // leaves in localStorage (kept, as a downgrade's fallback — not as a place
  // for a slice this build refuses to keep). Every boot: the cell may have
  // become `persist: "none"` long after the adoption.
  if (shouldPersist && store.kind === "native" && config.restorable) {
    try {
      const ls = (globalThis as { localStorage?: Storage }).localStorage;
      const old = ls?.getItem(persistKey);
      const doc = typeof old === "string" ? JSON.parse(old) : null;
      if (doc && typeof doc === "object" && !Array.isArray(doc)) {
        const gone = Object.keys(doc).filter((k) =>
          Object.hasOwn(declared, k) && !config.restorable!.has(k) &&
          !cellsCfg?.clientOnly?.has(k)
        );
        if (gone.length > 0) {
          for (const k of gone) delete doc[k];
          ls!.setItem(persistKey, JSON.stringify(doc));
        }
      }
    } catch (e) {
      console.error(
        `[aio] ✗ persist: could not scrub persist:"none" slices from ` +
          `the pre-upgrade localStorage copy of "${persistKey}" (${e}) — ` +
          `those bytes may remain there.`,
      );
    }
  }

  // Belt and braces for the LAZY store only: the app going to the background
  // (Android pauses the WebView, a browser tab is hidden or closed) is the
  // last moment before a kill, so spend it flushing the pending debounce. A
  // durable store has nothing pending — every change was already written.
  //
  // The listeners are installed ONCE per process and dispatch through
  // `_flushPersist`, the same shape as `_cancelPersist` above: a page runs
  // initStandalone once, but a test file runs it dozens of times, and a
  // listener added per call would pile up stale closures writing stale state.
  _flushPersist = shouldPersist && !store.durable ? flushPersist : null;
  // Another tab's save, as the browser announces it. `key` null = the whole
  // storage was cleared; a test's bare Event has none — both may be ours.
  _onStorage = crossTab
    ? (key) => {
      if (typeof key === "string" && key !== persistKey) return;
      if (writesRefused !== null || finalWritten) return;
      let raw: string | null;
      try {
        raw = store.read(persistKey);
      } catch (e) {
        console.error(
          `[aio] \u2717 persistence: another tab changed "${persistKey}" ` +
            `and this tab could not read it (${e}) — still showing its own ` +
            `state; its next save checks again.`,
        );
        return;
      }
      if (raw !== lastSeen) adoptFromStore(raw, "from a storage event");
    }
    : null;
  if (crossTab) _installStorageListener();
  _installBackgroundFlush();

  const standaloneLog = {
    debug: (_: string) => {},
    // The level is in the line, not only in the console method — this output
    // is read in a terminal transcript as often as in devtools.
    warn: (msg: string) => console.warn(`[aio] \u26a0 ${msg}`),
    error: (msg: string) => console.error(`[aio] \u2717 ${msg}`),
  };

  // The fence: this app's dispatch is dead once a harness retires it.
  const boot = ++_bootCount;
  const bootSite = _bootSite();
  const fence: BootFence = { dead: false, boot, site: bootSite };
  liveFence = fence;
  const dispatch = createDispatch<S, A, E>({
    reduce: (s, a) => {
      if (fence.dead) {
        _refuseDeadGeneration(
          String((a as { type?: unknown }).type),
          bootSite,
          boot,
        );
      }
      if (crossTab) {
        unsavedCount++;
        if (unsaved.length < 5) {
          unsaved.push(String((a as { type?: unknown }).type));
        }
      }
      return _inBoot(
        fence,
        () => reduce(s, a),
        (a as { type?: string }).type,
      );
    },
    execute: (effect) =>
      // ONE exhaustive classifier for all three effect runtimes — a new
      // framework effect kind is a compile error here (see route-effect.ts).
      _inBoot(fence, () =>
        routeEffect<E>(effect, {
          // Schedule effects: hold on the virtual clock so tests can fire them
          // deterministically with ui.advance(ms) / handle.advance(ms).
          schedule: (e) => _scheduler().handle(e),
          // No server between the method and the page: show it right here.
          notify: (e) => showDesktopNotification(notifyPayload(e)),
          appIcon: (e) => applyAppIcon(appIconPayload(e)),
          // Really acquire and dispose. Ignoring `own` here made the in-process
          // harnesses (testCell / testUI / bootCells) more permissive than
          // production — a leaked or misfiring resource could not surface in the
          // one place a test boots and disposes cells, converting a whole class
          // of bug into a production-only bug. Tests are the strictest
          // environment; a warning that says "ignored" is not strictness.
          own: (e) => _ownManager().handle(e),
          app: (e) => execute(app, e),
        })),
    getState: () => state,
    setState: (s) => {
      state = s;
      // The signals catch up in `onDone`; until then a peer cell's reducer
      // reads the store (see `_setLiveSliceReader`).
      if (!fence.dead) {
        _setLiveSliceReader((id) =>
          (state as Record<string, unknown> | null | undefined)?.[id]
        );
      }
    },
    onDone: () => {
      _setLiveSliceReader(null);
      // A retired boot publishes NOTHING. Its drain still ends here after the
      // fence refused a late action, and the UI state, the per-cell signals
      // (`onCommit` → `_applyFullState`) and the persist are module-wide: its
      // stale state overwrote what the NEXT boot's reads returned — a live
      // commit that the store held and `counter.count` no longer showed.
      if (fence.dead) return;
      _state = getUIState(state);
      _notify();
      config.onCommit?.(state);
      schedulePersist();
    },
    log: standaloneLog,
    debug: false,
    reportOpts: _reportOpts,
    perfCheck: config.perfCheck,
    // The SAME budget `aio.run` uses: dev's one-frame reduce merged under the
    // app's own — so the in-process harnesses measure what the dev server does.
    perfBudget: perfBudgetFor(config.perfBudget, !isDevMode()),
    freezeState: config.freezeState ?? true,
  });

  const app: AioApp<S, A> = {
    dispatch,
    getState: () => state,
    // THE SAME four steps as `src/server/shutdown.ts` Phase 1, in the same
    // order, on the same budget: close the door, ABORT every in-flight async
    // method so a stream takes its own `s.$signal.aborted` path, WAIT for the
    // writes it makes on the way out, and only then write the snapshot.
    //
    // It used to close-and-flush in one breath, so the snapshot was the state
    // as of the instant close() was called and everything an in-flight method
    // still had to write rode on a debounce timer — in a process that is being
    // torn down. On Android close() IS the process ending, so that timer never
    // fires: the streamed reply was simply missing on the next launch, exactly
    // the report `tests/shutdown-inflight.test.ts` exists for. What close()
    // returns has to be what the next launch reads.
    close: async () => {
      dispatch.close();
      abortAllInflight(_standaloneCells, _standaloneAppId);
      try {
        // ONE deadline for both waits — two budgets would double the time the
        // window takes to disappear.
        const deadline = Date.now() + DRAIN_TIMEOUT_MS;
        const left = () => Math.max(1, deadline - Date.now());
        if (
          await settlePending(left(), _standaloneCells, _standaloneAppId) > 0
        ) {
          const stuck = failStuckCalls(_standaloneCells, _standaloneAppId);
          standaloneLog.warn(
            `close: ${count(stuck.length, "call")} still running at the ` +
              `${DRAIN_TIMEOUT_MS}ms deadline (${
                [...new Set(stuck)].join(", ")
              } — slow ` +
              `write, or an ignored abort signal) — their callers are ` +
              `rejected and their remaining writes are lost`,
          );
        }
        await dispatch.drain(left());
      } catch (e) {
        standaloneLog.error(`close: drain — ${e}`);
      } finally {
        // The drain is over: a later app in this process (every sequential
        // test) may legitimately reuse these cell names.
        endShutdownAbort(_standaloneCells, _standaloneAppId);
      }
      flushPersist();
      finalWritten = true;
    },
    mode: "standalone",
  };

  // Test-harness seam: install a starting state before the first render, so a
  // test can pin the state a cell would otherwise get from the machine it runs
  // on (real telemetry, a device, the clock). Without it, a test of "what does
  // the UI do when there are two GPUs" either runs against whatever the
  // developer's box reports that second, or doesn't run — one field report
  // ended up asserting whichever branch the hardware chose. Not part of the app surface: `_seedState` is only reachable from the
  // harness, and it is a plain state install, not a dispatch, precisely because
  // it must look like "the app started this way".
  _seed = (partial: Record<string, unknown>): void => {
    const merged = { ...(state as Record<string, unknown>) };
    for (const [cellName, slice] of Object.entries(partial)) {
      merged[cellName] = {
        ...(merged[cellName] as Record<string, unknown> ?? {}),
        ...(slice as Record<string, unknown>),
      };
    }
    state = merged as S;
    _applyFullState(merged);
  };

  _app = app as AioApp;
  _fences.set(app, fence);
  return app;
}

// ── AIR hooks (signal-based) ──

/** Connects to standalone dispatch loop. Signal-based — auto-tracked by AIR.
 *  @tier Core */
export function useAio<S = unknown>(): {
  state: S | null;
  send: (action: { type: string; payload?: unknown }) => void;
  /** Has a full state frame landed? On this target the runtime IS local, so
   *  it is true from the first commit — but the flag has to EXIST, or a
   *  component written against `useAio().ready` renders a spinner forever on
   *  android alone. Same twin hazard the `useLocal` note below records. */
  ready: boolean;
} {
  // The CLIENT read seam, as `cell.field` and the adapter hook use it. This
  // signal holds the composed (server-side) state — there is no broadcast on
  // this runtime to strip anything — so handing it out raw gave the APK's
  // components every `visible`-hidden field and `visible: "none"` cell that a
  // browser's `useAio()` never receives.
  const state = clientHookState(
    _stateSignal.value as Record<string, unknown> | null,
  ) as S | null;

  const send = (action: { type: string; payload?: unknown }) => {
    if (_app) _app.dispatch(action);
    else {console.warn(
        "[aio] \u26a0 not initialized — call initStandalone() before rendering",
      );}
  };

  return {
    state,
    send,
    get ready(): boolean {
      return getReadySignal().value;
    },
  };
}

/** Connection status. The cells run in this process — there is no server to
 *  lose — so it is always connected, as `useAio().ready` is always true here.
 *  It used to be absent, so an app rendering an offline banner built for
 *  browser and electron and failed the APK build alone. Its tier is declared
 *  once, at the browser definition. */
export function useConnected(): boolean {
  return true;
}

/** No offline queue exists on this target (every call dispatches in-process),
 *  so it is never past 80% full. See `useConnected`. */
export function isConnectionDegraded(): boolean {
  return false;
}

// `useLocal` used to be re-implemented here — see the re-export above. The copy
// was missing the documented tuple form and patch(), so android alone threw on
// the spelling docs call preferred.

/** Resets module state — for testing only */
/**
 * Reset runtime STATE only (keeps the cell registry) — for hermetic testUI
 * mounts. Nulls `_cellApp` so the next runStandalone() re-composes from the
 * cells' pristine declared initials, and resets signal VALUES in place (stable
 * identity, so reactive getter closures see the reset). This is what makes each
 * mount start clean without dropping the module-singleton cells themselves.
 */
export function _resetState(): void {
  // The one-time <SignIn/> hint belongs to a runtime instance, so a fresh
  // mount (testUI resets before each) says it again.
  _signInHinted = false;
  // Destroy the booted cells FIRST, while the app and its signals are still
  // alive — onDestroy hooks may read state or dispatch (dispatch is
  // synchronous here, so everything commits before the teardown below).
  // Nulled before the call so a re-entrant reset cannot loop.
  const destroyCells = _destroyCells;
  _destroyCells = null;
  destroyCells?.();
  // …then the persist debounce: a pending timer outliving the app it
  // persisted for was a wakeup with nothing to do and the reason a finished
  // test (or a torn-down page) was still running. Cancelled, never flushed —
  // a test seeds localStorage and THEN resets, and a flush here would write
  // the previous app's state over the seed.
  const cancelPersist = _cancelPersist;
  _cancelPersist = null;
  cancelPersist?.();
  // …and the background-flush hook, for the same reason: the process-wide
  // listeners stay, but they must not reach a torn-down app's writer.
  _flushPersist = null;
  _onStorage = null;
  _stopIframeWatch?.();
  _stopIframeWatch = null;
  _state = null;
  _app = null;
  _cellApp = null;
  _standaloneCells = undefined;
  _stateSignal.set(null);
  _listeners.clear();
  _resetSignals();
  _resetCellBindings(); // release module-singleton cells so they re-bind
  _seed = null;
  _resetSchedules(); // reset the virtual clock + pending schedules
  // Dispose every owned resource this runtime acquired. `await using ui` /
  // `h.dispose()` must leave no watcher, socket or child process behind — and a
  // disposer that throws is exactly the defect a test should catch.
  if (_own) {
    _own.disposeAll();
    _own = null;
  }
}

/** Write the pending debounced save NOW — for a harness teardown that must
 *  keep the last change (`testUI({ persist: true })`), where `_resetState()`
 *  deliberately cancels it. No-op when nothing persists or nothing is pending
 *  beyond what the store already holds. */
export function _flushPendingPersist(): void {
  _flushPersist?.();
}

/** Full reset — state AND the cell registry. */
export function _reset(): void {
  _resetState();
  _resetCellRegistry();
  _liveBoots.length = 0; // no cells left for any boot to take back
}

// ── Cell-based standalone runtime (AIO-404) ─────────────────────────
// The scaffolded app code (`cell()` + `aio.run()`) must work in Android
// WebView builds too: compose the cells, run the composed reducer through
// the local dispatch loop, bind cell methods to it. No server, no sync —
// persistence is localStorage via initStandalone.
//
// The generated client bundle mounts App.tsx directly and never executes the
// user's app.ts (which calls the *server* aio.run()). So on standalone the
// runtime boots from the cell registry — every `cell()` self-registers, and
// ensureConnected()/aio.run() compose + bind whatever has been defined.

let _standaloneAppId = "app";
let _cellApp: AioApp<Record<string, unknown>, Msg> | null = null;

// Set by the running standalone app (see `_seed` above); cleared on reset.
let _seed: ((partial: Record<string, unknown>) => void) | null = null;

// Tears down the booted cells (composed.destroyAll — onDestroy hooks + the
// `:__destroy` reset dispatches). Installed by bootStandalone, idempotent, and
// fired from BOTH exits: `app.close()` (the production Android path) and
// `_resetState()` (the harness dispose/re-mount path). Null when no cell
// runtime is up.
let _destroyCells: (() => void) | null = null;
/** The running app's persist-debounce cancel — a reset that drops the app
 *  drops the write its debounce still held (a reset is a discard, `close()`
 *  is the flush) instead of leaving the timer to fire into a runtime that no
 *  longer exists. Set per boot, cleared by `_resetState`. */
let _cancelPersist: (() => void) | null = null;
/** The current runtime's pending-write flush, or null when its store is
 *  durable (nothing can be pending) or persistence is off. */
let _flushPersist: (() => void) | null = null;
let _backgroundFlushInstalled = false;
/** The running localStorage runtime's handler for another tab's save — see
 *  `crossTab` in initStandalone. Null when no such runtime is up. */
let _onStorage: ((key: string | null | undefined) => void) | null = null;
let _storageListenerInstalled = false;
/** ONE `storage` listener per process (per module instance), dispatching
 *  through `_onStorage` — a test boots dozens of runtimes, and a listener per
 *  boot would pile up stale writers. On the global itself: in a browser that
 *  is the window that emits `storage`. */
function _installStorageListener(): void {
  if (_storageListenerInstalled) return;
  const g = globalThis as unknown as {
    addEventListener?: (t: string, f: (e: Event) => void) => void;
  };
  if (typeof g.addEventListener !== "function") return;
  _storageListenerInstalled = true;
  g.addEventListener(
    "storage",
    (e) => _onStorage?.((e as Event & { key?: string | null }).key),
  );
}
/** One pair of listeners for the whole process — see the call site.
 *
 *  Registered on the objects that actually EMIT these events: a document for
 *  `visibilitychange`, a window for `pagehide`. Never on the bare global: Deno
 *  has `globalThis.addEventListener`, so sniffing for that method alone
 *  attaches two listeners to a server/CLI/test process that can never fire —
 *  a flush that looks installed and saves nothing, which is the same silent
 *  loss this whole file exists to remove. No document means no DOM means
 *  nothing to install. */
function _installBackgroundFlush(): void {
  if (_backgroundFlushInstalled) return;
  const g = globalThis as unknown as {
    window?: { addEventListener?: (t: string, f: () => void) => void };
    document?: {
      visibilityState?: string;
      addEventListener?: (t: string, f: () => void) => void;
    };
  };
  const doc = g.document;
  if (!doc || typeof doc.addEventListener !== "function") return;
  _backgroundFlushInstalled = true;
  doc.addEventListener("visibilitychange", () => {
    if (doc.visibilityState === "hidden") _flushPersist?.();
  });
  const win = g.window;
  if (win && typeof win.addEventListener === "function") {
    win.addEventListener("pagehide", () => _flushPersist?.());
  }
}

/** Install a starting state for the booted cells — harness only.
 *
 *  Throws when a key names no booted cell: a silently-ignored seed is a test
 *  that asserts against the developer's machine while looking like it pins a
 *  fixture, which is worse than no seeding at all.
 *  @internal */
export function _seedState(partial: Record<string, unknown>): void {
  if (!_seed) {
    throw withRefusalCode(
      new Error(
        "[aio] seed: no standalone app is running — seed after the cells boot",
      ),
      "CELL_NOT_BOOTED",
    );
  }
  const known = Object.keys(
    (_cellApp?.getState() ?? {}) as Record<string, unknown>,
  );
  const unknown = Object.keys(partial).filter((k) => !known.includes(k));
  if (unknown.length > 0) {
    throw withRefusalCode(
      new Error(
        `[aio] seed: no booted cell named ${
          unknown.map((u) => `"${u}"`).join(", ")
        }` +
          ` — booted cells: ${known.join(", ") || "(none)"}`,
      ),
      "CELL_NOT_BOOTED",
    );
  }
  _seed(partial);
}

function bootStandalone(
  cells: CellDef[],
  opts: {
    appId?: string;
    persist?: boolean | string;
    /** The store key — default `aio:<appId>`. Only the in-process harness
     *  passes its own (via `_HARNESS_PERSIST_KEY`), so a test never reads or
     *  writes an app's real key; an app's `persistKey` never reaches here. */
    persistKey?: string;
    /** Lazy-store write debounce — see `StandaloneRunConfig`. */
    persistDebounceMs?: number;
    onRestore?: (s: Record<string, unknown>) => Record<string, unknown>;
    /** See `_HARNESS_SHAPE_GUARD`. */
    shapeGuard?: boolean;
    circuitBreaker?: import("./state/cell-compose.ts").CircuitBreakerConfig;
    refusalsReject?: boolean;
    /** App-level defaults, applied exactly as `aio.run` applies them. */
    cellDefaults?: import("./state/cell-defaults.ts").CellDefaults;
    localFirst?: boolean;
    /** The app's own `perfBudget`. The in-process harnesses pass it through
     *  for the same reason they pass `cellDefaults`: a harness measuring
     *  against a budget the app does not use reports violations the app has
     *  already answered, and a suite full of known-false warnings teaches
     *  everyone to skim past the real ones. */
    perfBudget?: PerfBudget;
    /** The app's `effectTimeoutMs` — with `perfBudget.methods[m].timeout`,
     *  the ceiling `await cell.method()` gives up at. */
    effectTimeoutMs?: number;
  } = {},
): AioApp<Record<string, unknown>, Msg> {
  if (_cellApp) return _cellApp; // idempotent — first caller wins
  // THE SAME call ceiling the server sets at boot (aio.ts), from the same two
  // knobs. Nothing here set it, so on this runtime every method waited the
  // built-in 30 s whatever the app configured: a method budgeted at 300 ms
  // resolved after 800 under bootCells/testUI (and in the APK) and rejected
  // at 300 against a real server — a test green over a timeout the app
  // enforces. Set on every boot, so a previous boot's numbers never carry.
  _setCallTimeouts(
    opts.effectTimeoutMs,
    callTimeoutsOf(opts.perfBudget),
  );
  // `circuitBreaker` rides through exactly like the server composition
  // (aio-composition.ts) — an app that configures a breaker gets the SAME
  // auto-disable behaviour on Android and in the in-process harnesses.
  _standaloneAppId = opts.appId ?? "app";
  const composed = composeCells(cells, {
    ...(opts.circuitBreaker ? { circuitBreaker: opts.circuitBreaker } : {}),
    refusalsReject: opts.refusalsReject === true,
    appId: _standaloneAppId,
  });
  // The same two passes the server boot makes (aio-composition.ts), so a
  // cell's visibility and sync are decided identically on every runtime.
  applyCellDefaults(composed, opts.cellDefaults);
  applyLocalFirst(composed, opts.localFirst === true);
  // Client-scoped cells own their signal state locally (bindCellReactive runs
  // their methods against the signal directly, bypassing the dispatch loop).
  // The composed reducer never updates their slice, so a blanket
  // _applyFullState on every commit would overwrite the client signal with
  // the stale initial slice — e.g. a `session` cell's signed-in member gets
  // wiped the moment any server cell dispatches. Skip them on commit.
  const clientCellIds = new Set(
    cells.filter((f) => f.__aio.scope === "client").map((f) => f.__aio.id),
  );
  /** Install a state into the cell signals — every cell's but a client
   *  cell's. At boot too: the restored/initial composed slice of a client cell
   *  is its declaration at best, and pushing it would clobber the signal the
   *  cell owns (a re-boot, a `_liveBoots` restore). */
  const applyToSignals = (s: Record<string, unknown>): void => {
    if (clientCellIds.size === 0) {
      _applyFullState(s);
      return;
    }
    const filtered: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(s)) {
      if (!clientCellIds.has(k)) filtered[k] = v;
    }
    _applyFullState(filtered);
  };
  // `scope: "client"` cells are never persisted (docs/state/cell-contexts.md),
  // and the server never composes one. Here they ARE composed, so every
  // store-facing hook below is built over the server-scoped cells only:
  // `persistingCellIds`/`buildDBStateGetter` skip them by rule, and a client
  // cell's `version`/`onMigrate`/`onRestore` has no stored slice to act on.
  const storedCells = composed.cells.filter((f) => f.__aio.scope !== "client");
  const app = initStandalone<Record<string, unknown>, Msg, Msg>(
    composed.initialState,
    {
      reduce: withShapeGuard(
        composed.reduce,
        opts.shapeGuard
          ? composedShapeGuard(composed, {
            strict: true,
            warn: (m) => console.warn(`[aio] \u26a0 ${m}`),
          })
          : undefined,
        (cell) => _countCellError(composed, cell),
      ),
      execute: composed.execute,
      persist: opts.persist !== false && opts.persist !== "none",
      persistKey: opts.persistKey ?? `aio:${opts.appId ?? "app"}`,
      persistDebounceMs: opts.persistDebounceMs,
      // WHAT is written, and what may come back — the SAME rule the server's
      // persistence runs (state/cell-persist-filter.ts). Without it this
      // runtime wrote the whole composed state: a cell that said
      // `persist: "none"` was fsync'd to the phone's disk on every change and
      // restored on the next launch, while `deno task dev` dropped it — and
      // the durable store's own ">32ms save" advice ("mark it `persist`")
      // was inert on the one runtime that prints it.
      getDBState: buildDBStateGetter(composed) as (
        s: Record<string, unknown>,
      ) => unknown,
      restorable: persistingCellIds(composed),
      // The cells' boot hooks — collected exactly as the server's cells
      // bridge collects them (`_cellMigrations` / `_cellRestores`).
      cells: {
        migrations: new Map(
          storedCells
            .filter((f) => f.__aio.version > 0 || f.__aio.onMigrate)
            .map((f) => [f.__aio.id, {
              version: f.__aio.version,
              initialState: f.__aio.state as Record<string, unknown>,
              onMigrate: f.__aio.onMigrate as CellMigrationInfo["onMigrate"],
            }]),
        ),
        restores: new Map(
          storedCells.filter((f) => f.__aio.onRestore).map((f) => [
            f.__aio.id,
            f.__aio.onRestore as (
              s: Record<string, unknown>,
            ) => Record<string, unknown> | void,
          ]),
        ),
        shaped: new Set(
          storedCells.filter((f) => f.__aio.persistTransform).map((f) =>
            f.__aio.id
          ),
        ),
        clientOnly: clientCellIds,
      },
      onRestore: opts.onRestore,
      perfBudget: opts.perfBudget,
      // push each committed state into per-cell signals so `counter.count`
      // reads (upgraded to reactive below) re-render the AIR tree. Skip
      // client-scoped cells — they own their signal state (see note above).
      onCommit: (s) => applyToSignals(s as Record<string, unknown>),
    },
  );
  // The callable surface is bound AFTER every cell's `__init` — the server's
  // order (aio-cells-bridge.ts runs `initAll` in onStart; the cells runner
  // binds afterwards). It used to be bound first, so `proj.bump()` straight
  // from an `onInit` worked under bootCells/testUI and threw "called before
  // the cell's runtime is booted" the moment the app itself started. Until
  // then each method is the SAME guard a never-booted cell has — installed,
  // not just left over, because a module-singleton cell still carries the
  // PREVIOUS boot's binding (a dead app's dispatch) after a reset.
  for (const f of cells) {
    const target = f as unknown as Record<string, unknown>;
    for (const key of f.__aio.actionKeys) {
      const raw = (f.__aio.actions as Record<string, unknown>)[key];
      if (typeof raw === "function") {
        target[key] = makeUnboundGuard(f.__aio.id, key, raw);
      }
    }
  }
  const bindAll = () => {
    for (const f of cells) {
      // bindCell: wrap methods to dispatch through the local loop
      bindCell(
        f,
        (action) => {
          // A call from code a RETIRED boot started (its async body, a timer
          // it set) — this handle now points at a later boot. See BootScope.
          return _refuseCallFromDeadBoot(action.type) ??
            Promise.resolve(_liveFor(app).dispatch(action));
        },
        () => _liveFor(app).getState() as Record<string, unknown>,
      );
      // bindCellReactive (no sendFn): upgrade the state getters to read the
      // per-cell signal — keeps the bound methods from bindCell intact
      bindCellReactive(f);
    }
  };
  // A disabled cell must stop owning things — the same contract the server
  // runtime wires in `aio.ts` (`config._onScheduleReady`), which nothing wired
  // here: a cell the registry disabled kept its timers ticking and its
  // resources open in the harness while production cancelled and disposed them
  // by prefix.
  composed.registry.setOnDisable((prefix: string) => {
    _scheduler().cancelByPrefix(prefix);
    _ownManager().disposeByPrefix(prefix);
  });
  // seed the cell signals with the restored/initial state
  applyToSignals(app.getState() as Record<string, unknown>);
  // Late-bind the cell names so `close()` can scope its abort + drain to this
  // runtime's own cells (see `_standaloneCells`).
  _standaloneCells = new Set(composed.cellNames);
  _cellApp = app;
  // ── Cell lifecycle — the SAME contract as the server (aio-cells-bridge
  // onStart/onStop) and the worker host (cell-worker-host.ts): initAll at
  // boot, destroyAll on teardown. This used to be skipped entirely, so
  // `onInit`/`onDestroy` never ran on this runtime AND `setCbApp` stayed
  // unset — the circuit breaker could not TRIP in-process. testUI/testCell/
  // bootCells boot through here, which made the harness MORE permissive than
  // production (the one thing CLAUDE.md forbids outright).
  const lifecycleApp = {
    dispatch: (a: Msg) => void app.dispatch(a),
    getState: () => app.getState() as unknown,
  };
  // wires setCbApp, runs each cell's onInit — marked as booting exactly as the
  // server marks it, so an early call is refused with the server's words.
  // Inside this boot's fence: what an onInit starts (a timer, a floating
  // promise) is this boot's code, refused once it is retired.
  const fence = _fences.get(app);
  _whileCellsBoot(
    cells,
    () =>
      fence
        ? _inBoot(fence, () => composed.initAll(lifecycleApp), "onInit")
        : composed.initAll(lifecycleApp),
  );
  bindAll();
  _liveBoots.push({
    app,
    restore: () => {
      _app = app as unknown as AioApp;
      _cellApp = app;
      _standaloneCells = new Set(composed.cellNames);
      applyToSignals(app.getState() as Record<string, unknown>);
    },
  });
  let destroyed = false;
  _destroyCells = () => {
    if (destroyed) return; // close() then _resetState() must not destroy twice
    destroyed = true;
    // The `:__destroy` dispatches ride the System-teardown exception in
    // dispatch.ts, so they still apply after `dispatch.close()` — exactly like
    // the server's onStop destroyAll.
    composed.destroyAll(lifecycleApp);
  };
  // Production Android path: close() drains in-flight work first (see
  // initStandalone), THEN the cells are destroyed — the worker-host ordering
  // (abort → settle → destroyAll).
  const innerClose = app.close;
  app.close = async () => {
    // Schedules stop BEFORE dispatch closes, as on the server (shutdown.ts
    // "stop schedules"): a tick landing inside the drain reached a closed
    // dispatch. Cancelled again below for anything the drain armed.
    _sched?.cancelAll();
    await innerClose();
    _destroyCells?.();
    // …then what the cells held for their lifetime, in the server's Phase 7
    // order (shutdown.ts): schedules cancelled, owned resources disposed.
    // Only the harness reset did this, so on Android an `own.set` resource
    // outlived the app and an `every` timer kept firing into a closed
    // dispatch.
    _sched?.cancelAll();
    if (_own) {
      // Awaited, as the server's "own processes" phase awaits it: an async
      // disposer (`proc.kill(); await proc.status`, a last flush) finishes
      // before close() resolves instead of being cut off behind it.
      const own = _own;
      _own = null;
      await own.disposeAll();
    }
  };
  return app;
}

/** `perfBudget.methods[key].timeout` as the per-method map `_setCallTimeouts`
 *  takes — the same projection the server boot makes (aio.ts): only the
 *  methods that declare a numeric or `"warn"` timeout. */
function callTimeoutsOf(
  perfBudget: PerfBudget | undefined,
): Record<string, number | "warn"> | undefined {
  if (!perfBudget?.methods) return undefined;
  return Object.fromEntries(
    Object.entries(perfBudget.methods)
      .filter(([, v]) =>
        typeof v?.timeout === "number" || v?.timeout === "warn"
      )
      .map(([k, v]) => [k, v!.timeout as number | "warn"]),
  );
}

/** Standalone builds have no server — instead, boot the local runtime from the
 *  cell registry. Called by the generated bundle entry before mount, so cell
 *  methods are bound by the time the first component renders. Idempotent. */
export function ensureConnected(): void {
  // The bundle a web build or an APK ships auto-mounts through HERE, never
  // through `aio.run` — which was the only caller of these two: the APK's
  // "/assets/index.html" never became "/", a sub-path web build never took
  // its base, and Back (`popstate`) moved the URL but no `<Route>`. Both are
  // idempotent.
  _adoptShellPath();
  _installRouterListeners();
  if (_cellApp) return;
  const cells = [...getRegisteredCells().values()];
  // A web build's shell names its app (`__aioConfig.appId`), so its store is
  // `aio:<appId>` — two aio web apps on one origin must not share `aio:app`.
  // The APK shell names none: its saved state stays under `aio:app`.
  const id = (globalThis as { __aioConfig?: { appId?: unknown } })
    .__aioConfig?.appId;
  if (cells.length) {
    const appId = typeof id === "string" && id ? { appId: id } : {};
    const baked = _bakedRunOptions() ?? {};
    bootStandalone(cells, {
      ...baked,
      ..._keepStoredState(
        baked,
        cells,
        () =>
          _pickPersistStore(
            globalThis as unknown as Parameters<typeof _pickPersistStore>[0],
          ).restore(`aio:${appId.appId ?? "app"}`),
      ),
      ...appId,
    });
  }
}

/** A baked option that NARROWS what is saved (`persist: false`,
 *  `cellDefaults.persist`) meets an install that already holds state: every
 *  APK and web build before 1.0.20 saved every cell whatever the entry said
 *  (the options never reached it), so the same source, rebuilt, would stop
 *  restoring a user's data — or scrub it from the store at boot. The option
 *  is the app's own and is honoured, but only where it discards nothing: an
 *  install whose store holds nothing it would drop (a new one — and it then
 *  never writes such a thing, so the answer is the same on every launch).
 *  Where it would, saving stays as it was, said once. Returns the overrides
 *  for the boot; marks a kept cell `persist: "all"` (what `cellDefaults`
 *  fills is only what a cell left undecided). */
export function _keepStoredState(
  baked: {
    persist?: boolean | string;
    cellDefaults?: import("./state/cell-defaults.ts").CellDefaults;
  },
  cells: readonly CellDef[],
  restore: () => ReturnType<_PersistStore["restore"]>,
): { persist?: undefined } {
  const off = baked.persist === false || baked.persist === "none";
  const filter = baked.cellDefaults?.persist;
  if (!off && (!filter || filter === "all")) return {};
  let doc: Record<string, unknown> | null = null;
  try {
    const r = restore();
    // Unreadable: something IS there — the restore says what, and writes
    // nothing over it. No stored text, or text that is no document: nothing
    // to keep (the restore sets a corrupt one aside).
    if (!("raw" in r)) return off ? { persist: undefined } : {};
    const d = r.raw === null ? null : JSON.parse(r.raw);
    if (d && typeof d === "object" && !Array.isArray(d)) doc = d;
  } catch {
    // aio-ok: an unparsable value holds no state this could keep; the boot's own restore reports and sets it aside.
  }
  if (!doc) return {};
  const said = (what: string) =>
    console.warn(
      `[aio] \u26a0 persist: ${what} — but this install already holds saved ` +
        `state from a build that saved everything. It is kept, and still ` +
        `saved. To drop it for good, set \`persist\` on the cell itself.`,
    );
  if (off) said(`the app declares persist: ${JSON.stringify(baked.persist)}`);
  if (filter && filter !== "all") {
    const kept: string[] = [];
    for (const c of cells) {
      const slice = doc[c.__aio.id];
      if (
        c.__aio.persist || c.__aio.scope === "client" || !slice ||
        typeof slice !== "object"
      ) continue;
      const after = applyCellFieldFilter(
        filter,
        slice as Record<string, unknown>,
        { wildcard: true },
      );
      if (!after || Object.keys(slice).some((k) => !Object.hasOwn(after, k))) {
        c.__aio.persist = "all";
        kept.push(c.__aio.id);
      }
    }
    if (kept.length) {
      said(
        `cellDefaults.persist would drop stored fields of ${kept.join(", ")}`,
      );
    }
  }
  return off ? { persist: undefined } : {};
}

/** The `aio.run()` options the BUILD read from the app's entry and wrote into
 *  the packaged shell (`__aioRunOptions`; build/android-run-options.ts) — the
 *  entry itself never runs in an APK or a web build. Picked by name: nothing
 *  else in that object reaches the boot (never `appId`/`persistKey` — the
 *  store key of a shipped app must not move). */
function _bakedRunOptions(): Parameters<typeof bootStandalone>[1] {
  const o = (globalThis as { __aioRunOptions?: StandaloneRunConfig })
    .__aioRunOptions;
  if (!o || typeof o !== "object") return {};
  return {
    persist: o.persist,
    persistDebounceMs: typeof o.persistDebounceMs === "number"
      ? Math.min(o.persistDebounceMs, STORE_DEBOUNCE_MS)
      : undefined,
    circuitBreaker: o.circuitBreaker,
    refusalsReject: o.refusalsReject,
    cellDefaults: o.cellDefaults,
    perfBudget: o.perfBudget as PerfBudget | undefined,
    effectTimeoutMs: o.effectTimeoutMs as number | undefined,
  };
}
// The router's "boot before the first route renders" step, on this runtime.
// Installed at load AND on every run (below): a process that has loaded the
// browser entry too (the test suite) must route to whichever runtime is live.
_setRouterBoot(ensureConnected);

/** The in-process harness's (testUI) per-run store key, passed to
 *  `aio.run()` under this SYMBOL — never under `persistKey`. `persistKey` is a
 *  documented SERVER option (default `"state"`); this runtime has always stored
 *  under `aio:<appId>`, so honouring an app's `persistKey` here moved an
 *  upgraded APK to a different native-store entry and its saved data was
 *  silently never read. A symbol key cannot come from app config. */
export const _HARNESS_PERSIST_KEY: unique symbol = Symbol(
  "aio.harnessPersistKey",
);

/** The in-process harnesses (bootCells/testUI) set this: every committed
 *  write runs the server boot's declared-shape guard, dev-strict (a write
 *  that changes a persisted field's declared type THROWS), whether or not the
 *  harness persists — the server installs it on every persisting boot, and a
 *  harness more lenient than dev manufactures green-test-broken-prod. A
 *  symbol, so app config cannot reach it. */
export const _HARNESS_SHAPE_GUARD: unique symbol = Symbol(
  "aio.harnessShapeGuard",
);

type StandaloneRunConfig = {
  [_HARNESS_PERSIST_KEY]?: string;
  [_HARNESS_SHAPE_GUARD]?: boolean;
  appId: string;
  appVersion?: string;
  cells?: CellDef[];
  persist?: boolean | string;
  /** May SHORTEN this runtime's lazy-store (localStorage) write window, never
   *  widen it past the 100 ms default. It is the server's SQLite debounce,
   *  set in the one `aio.run` config an app shares with its server build — and
   *  a phone kills a backgrounded WebView without notice, so a window tuned
   *  for a server's disk (seconds) would be that many seconds of lost writes.
   *  It was forwarded as given for two releases (1.0.15–1.0.16), undeclared;
   *  an app that asked for LESS than the default there (`0`) still gets it. */
  persistDebounceMs?: number;
  onRestore?: (state: Record<string, unknown>) => Record<string, unknown>;
  circuitBreaker?: import("./state/cell-compose.ts").CircuitBreakerConfig;
  /** `aio.run({ refusalsReject })` — honoured here as on the server. It was
   *  never read on this runtime, so an app that opted in got a rejected
   *  refusal from its server and a silently resolved one on Android. */
  refusalsReject?: boolean;
  /** App-level defaults, applied exactly as the server's `aio.run` applies
   *  them — the in-process harnesses pass these through. */
  cellDefaults?: import("./state/cell-defaults.ts").CellDefaults;
  localFirst?: boolean;
  /** `ui` is mostly server-only here, but two keys DO reach a standalone
   *  shell — `theme` and `lang` — because the packaged HTML could not be told
   *  them at build time. See {@linkcode applyShellUi}. */
  ui?: Record<string, unknown>;
  // other server-only options (baseDir, port, schedules, …) are accepted and
  // ignored so one app.ts can serve both server and standalone builds
  [key: string]: unknown;
};

/** Standalone `aio.run()` — cell-based apps in WebView/Android builds.
 *  Composes the given cells (or the whole registry) and binds their methods to
 *  a local dispatch loop. Server-only config (ui, port, schedules, db) is
 *  ignored. Idempotent with ensureConnected(). */
/** The `<head>` half of `ui` a packaged shell could not be told at BUILD time.
 *
 *  The android/standalone shell is written before `aio.run()` exists, so it
 *  cannot know `ui.theme` or `ui.lang`. Both travel with the bundle instead:
 *  the shell ships the default look DISABLED (`media="not all"`, see
 *  `server-html-gen.ts`) and this enables it when the app actually asked for
 *  it. Without this, a scaffolded android app — whose template markup uses
 *  `.card` / `.row` / `.stack` — was themed under `deno task dev` and unstyled
 *  in its own APK, which is the WYSIDIWYSIP break the shells exist to prevent.
 *
 *  Runs only when `aio.run()` runs in the page — the in-process harnesses do.
 *  A packaged APK's bundle does NOT (its entry imports App.tsx alone,
 *  `makeEntryCode`): there the BUILD reads the entry's `ui` and writes the
 *  shell with it (build/android-run-options.ts), so this has nothing to do.
 *
 *  Observe-only and defensive: no document (a test, a worker) means nothing to
 *  do, and a shell without the deferred sheet is simply left alone. */
export function _applyShellUi(
  ui: Record<string, unknown> | undefined,
): void {
  if (!ui || typeof document === "undefined") return;
  const lang = typeof ui.lang === "string" ? ui.lang.trim() : "";
  if (lang) document.documentElement.lang = lang;
  // `ui.dir` travels the same way `ui.lang` does, and for the same reason: one
  // attribute flips the whole default UI, and the packaged shell is written
  // before the config exists. It reached NO target before this — the server's
  // own generators dropped it too — so an app shipping Arabic or Hebrew set
  // it, got no error, and stayed LTR everywhere.
  const dir = typeof ui.dir === "string" ? ui.dir.trim() : "";
  if (dir === "ltr" || dir === "rtl" || dir === "auto") {
    document.documentElement.dir = dir;
  }
  const theme = ui.theme;
  // `"none"` means no aio CSS on the page AT ALL — "not even the two-rule
  // box-model baseline… The switch for bringing an existing stylesheet, which
  // `border-box` on `*` would silently re-lay-out." The packaged shell cannot
  // know that at build time, so it emits the tokens sheet and this takes it
  // away — the APK used to apply `*{box-sizing:border-box}` to the one app
  // that asked it not to.
  if (theme === "none") {
    document.querySelector("style[data-aio-box-base]")?.remove();
    document.querySelector("style[data-aio-theme-base]")?.remove();
    for (const el of document.querySelectorAll("style[media='not all']")) {
      if (el.hasAttribute("data-aio-theme-deferred")) el.remove();
      if (el.hasAttribute("data-aio-theme-deferred-nolayout")) el.remove();
    }
    return;
  }
  if (theme !== "auto" && theme !== "full") return;
  // `ui.layout: false` picks the OTHER deferred sheet — the same visual look
  // without the page-layout defaults. One sheet meant the APK always enabled
  // the full-layout variant, so `{ theme: "full", layout: false }` laid the
  // page out inside its own APK after not doing so in `deno task dev`.
  const wantLayout = ui.layout !== false;
  const deferred = document.querySelector(
    wantLayout
      ? "style[data-aio-theme-deferred]"
      : "style[data-aio-theme-deferred-nolayout]",
  );
  if (!deferred) return;
  // `"auto"` steps aside for an app that ships its own stylesheet — the same
  // rule the server shell applies, asked at the one moment this runtime can
  // see the answer.
  // The APP's stylesheet — the one link the shell marks `data-aio-app-css`
  // (server-html-gen.ts; a browser entry must not import src/server/). A
  // web-font `<link>` from `ui.head` is not the app styling itself.
  const appCss = document.querySelector(
    "link[data-aio-app-css]",
  );
  if (theme === "auto" && appCss) return;
  deferred.removeAttribute("media");
}

function runStandalone(
  cfg: StandaloneRunConfig,
): Promise<AioApp<Record<string, unknown>, Msg>> {
  _applyShellUi(cfg.ui as Record<string, unknown> | undefined);
  _adoptShellPath();
  _setRouterBoot(ensureConnected);
  _installRouterListeners();
  const cells = cfg.cells && cfg.cells.length
    ? cfg.cells
    : [...getRegisteredCells().values()];
  // A refusal to boot (a throwing `onMigrate`) REJECTS, as the server's async
  // `aio.run` does — never a synchronous throw out of a Promise-returning call.
  return new Promise((resolve) =>
    resolve(bootStandalone(cells, {
      appId: cfg.appId,
      persist: cfg.persist,
      // NEVER `cfg.persistKey` (a server option) — see _HARNESS_PERSIST_KEY.
      persistKey: typeof cfg[_HARNESS_PERSIST_KEY] === "string"
        ? cfg[_HARNESS_PERSIST_KEY]
        : undefined,
      persistDebounceMs: typeof cfg.persistDebounceMs === "number"
        ? Math.min(cfg.persistDebounceMs, STORE_DEBOUNCE_MS)
        : undefined,
      onRestore: cfg.onRestore,
      shapeGuard: cfg[_HARNESS_SHAPE_GUARD] === true,
      circuitBreaker: cfg.circuitBreaker,
      refusalsReject: cfg.refusalsReject,
      cellDefaults: cfg.cellDefaults,
      localFirst: cfg.localFirst,
      perfBudget: cfg.perfBudget as PerfBudget | undefined,
      effectTimeoutMs: cfg.effectTimeoutMs as number | undefined,
    }))
  );
}

/** Standalone counterpart of the server `aio` namespace. */
export const aio: { run: typeof runStandalone } = { run: runStandalone };

/** Define a cell — works identically in standalone builds; methods dispatch
 *  through the local loop instead of a server connection. */
export { cell } from "./state/cell.ts";
// `schedule` — Deno-free since alpha70 (the worker pool left it); `blocking`
// stays server-only and refuses by name here.
export { schedule } from "./state/schedule.ts";

// ── Unit formatters ───────────────────────────────────────────────────
// The standalone (Android WebView / no-server) half of `aio`'s
// `bytes`/`dur`/`count` (mod.ts). Pure and isomorphic — a real re-export of
// the one implementation, never a stub — because a symbol that exists on
// `aio` everywhere and vanishes on one target is an app that builds fine and
// fails to BUNDLE only there (tests/android-air-surface.test.ts).
export { bytes, count, dur } from "./diagnostics/fmt.ts";

// ── Failure codes ─────────────────────────────────────────────────────
// `errorCode(e)` is the ONE documented way to branch on WHY an awaited call
// failed (mod.ts), and a standalone app catches rejections exactly like a
// browser one. It reads a `.code` off the thrown value and imports nothing
// but a type, so there is no reason for it to stop at the WebView — and every
// reason not to: a `catch` block that compiles for three targets must not be
// the thing that fails to bundle for the fourth.
export { errorCode, errorSummary } from "./protocol/envelope.ts";
