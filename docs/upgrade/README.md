# Upgrade Guides

One guide per version migration. Find your current version and follow the steps.

**Upgrading an app is `am pin --latest`**, run in the app's directory: it checks
the app's source for removed APIs, then moves the pin to the newest release in
the app's major. `am upgrade` is a different verb — bare, it updates `am`
itself; `am upgrade <app>` rebuilds and reinstalls an INSTALLED app from its
recorded source, and does not move any app's pin.

From alpha65 on, every guide ends with a **`## Retire`** section: the
workarounds an app may still carry for bugs that are now fixed, each with the
version that fixed it — so "nothing told us we could delete it" stops being a
reason to keep one (gated by `deno task check:docs`).

**Nothing after alpha76 breaks.** The surface was frozen on 2026-09-04
(`docs/basics/semver-policy.md`): an app that compiles and runs against
v1.0.0-alpha76 compiles and runs against every later alpha, every beta, and
1.0.28 and its maintenance releases. The retirements in the alpha75 → alpha76
guide below were the last ones, and every guide from alpha77 on is a `## Retire`
section and a list of what got better — never a migration you have to perform.
If a later upgrade breaks your app, that is a bug in aio, not a step you missed.

## Tests that can go red on an upgrade (1.0.9 → 1.0.20)

The app keeps running; the harness got stricter (tests are the strictest
environment by design). These shapes pass on 1.0.9 and fail later —
`am migrate --tests` greps the app for them (and for each later guide's "Tests
that can go red") and lists them in the order they would fail:

- **A call made after its boot was disposed is refused** (1.0.11). Typical
  source: `setTimeout(() => cell.method(), 0)` in `onInit` — the timer fires
  after the test's boot retired, and the late commit is refused naming the
  action and the boot site. Replace the timer with
  `onInit(app) { app.dispatch({ type: "cell:method", payload: { args: [] } }) }`
  or `aio.run({ onStart })` — see [lifecycle](../state/lifecycle.md).
- **An `onInit` that throws fails the `bootCells`/`testUI` test** (1.0.11) — it
  used to be only logged.
- **`bootCells` inside an async helper** (fence since 1.0.11, fixed after
  1.0.20-beta). On 1.0.11–1.0.20-beta a boot made after an `await` in a `rig()`
  helper left later test bodies fenced to the first, retired boot: test one
  passed, every later test was refused on its first call, naming the helper's
  line. Fix there: call `bootCells` in the test body. Later versions shed the
  stale scope at every test body's start, so the helper shape works.
- **`testUI` sends component/handler/test-body calls through the production wire
  encode** (1.0.19) and fails on an argument JSON cannot carry intact (`Date`,
  `Map`, `Set`, a class instance), by path. Pass ISO strings / plain data.
- **Short calls** — fewer arguments than the method declares — warn once per
  method and count; with the 1.0.20 opt-in `wire: { refuseShortCalls: true }`, a
  wire frame with no argument list is refused before it runs.
- **`ui.present(name)` is `true` for a `hidden={…}` element whose CSS gives it a
  `display`** (`.mic { display: grid }`) — author CSS beats the UA
  `[hidden] { display: none }`, so a real browser SHOWS it too. A `hidden`
  element with no such rule is not present (since alpha77). Fix the app: render
  nothing (`{ready && <Button …/>}`) or add `[hidden] { display: none }`.

## restructure (alpha27+)

- **[The aio restructure (alpha27+)](restructure.md)** — every restructure
  breaking change with before → after recipes (methods-only cells, instances,
  SQLite-only persistence, `aio/extras`, wire catalog)
- [1.0.20-beta → **1.0.21-beta**](from-1.0.20-beta-to-1.0.21-beta.md) — nothing
  is removed or renamed and no default moves; nothing to change by hand.
  `build.electronRuntime: "online"` (what `am create` writes) ships a desktop
  package without Electron, downloaded once per machine and pinned by SHA-256;
  the window's profile moves once into `~/.<appId>/electron/`; a device clock
  far off follows the server's; `runCommand`, `appVersion()` and
  `build.android.keystore`/`keyAlias`/`aab` are new; an in-process refused write
  rejects `ACTION_REFUSED`
- [1.0.21-beta → **1.0.22-beta**](from-1.0.21-beta-to-1.0.22-beta.md) — nothing
  is removed or renamed; one default moves: an update keeps one old version (was
  three) in `old/` beside the install, `updates.keepOld` for more.
  `build.splash` adds a splash screen on every target; nothing to change by
  hand.
- [1.0.24-beta → **1.0.25-beta**](from-1.0.24-beta-to-1.0.25-beta.md) — nothing
  to change in an app; desktop windows open 64 px inside the screen edge (a
  window as big as the screen opens maximized), a few misread inputs are refused
  by name, and `pairing: { pake: true }` is a new opt-in.
- [1.0.25-beta → **1.0.26-beta**](from-1.0.25-beta-to-1.0.26-beta.md) — nothing
  to change in an app; tests move to happy-dom 21 (external CSS and iframes off
  by default), a nested `css` selector without `&` is scoped, and
  `updates: { source: "github:OWNER/REPO" }` is new.
- [1.0.26-beta → **1.0.27-beta**](from-1.0.26-beta-to-1.0.27-beta.md) — nothing
  to change in an app; the server boot is split into one module per phase, with
  no change in behaviour.
- [1.0.27-beta → **1.0.28**](from-1.0.27-beta-to-1.0.28.md) — the final release,
  then maintenance; nothing to change in an app. Android targets API 36,
  Electron 44.11.5; a few misread inputs are warned or refused by name, and the
  test harness is stricter (`pointer-events: none`, CSS-hidden components,
  cookies).
- [1.0.23-beta → **1.0.24-beta**](from-1.0.23-beta-to-1.0.24-beta.md) — nothing
  to change in an app; a few tests that passed for the wrong reason can go red
  (`ui.advance`, async predicates, `testComponent`).
- [1.0.22-beta → **1.0.23-beta**](from-1.0.22-beta-to-1.0.23-beta.md) — nothing
  to change; the desktop splash no longer holds the window back and opens where
  the window will.
- [1.0.19-beta → **1.0.20-beta**](from-1.0.19-beta-to-1.0.20-beta.md) — nothing
  is removed or renamed and no default moves; nothing to change by hand. The
  safer values are opt-ins (`electron.strictPin`, `electron.ignoreDebugEnv`,
  `auth.maxSessions`, `auth.publicDir`, `wire.refuseShortCalls`,
  `android.colorScheme`) that `am doctor` hints at and `am fix --harden` writes;
  `.ts` browser workers are bundled on every target; single-file installs update
  from a patch (`am publish --patch-from`); Android builds are signed through
  `AIO_ANDROID_KEYSTORE`; `am upgrade` works for a Windows one-click install;
  Electron is bumped
- [1.0.18-beta → **1.0.19-beta**](from-1.0.18-beta-to-1.0.19-beta.md) — nothing
  is removed or renamed. A `<webview>` preload ships in a package
  (`build.guestPreloads`, `guestPreload()`); embedded and child pages get their
  own session; `testUI` calls cross the wire; a compiled build stops on a file
  read the binary will not hold; `build --smoke`; esbuild, Electron and
  happy-dom are bumped
- [1.0.17-beta → **1.0.18-beta**](from-1.0.17-beta-to-1.0.18-beta.md) — nothing
  is removed or renamed; one flag (`am publish --no-zip`) and one build key
  (`build.windows.shortcut`) are added. The Windows one-click `.exe` stub is
  Rust (no Go is left in aio, each `.exe` is 3 MB smaller), an older `.exe` no
  longer overwrites a newer install, and the first open adds a Start-menu
  shortcut. `am publish` refuses a one-click `.exe` without its `.zip`.
- [1.0.16-beta → **1.0.17-beta**](from-1.0.16-beta-to-1.0.17-beta.md) — nothing
  is removed and the surface does not move. The size repair: a peer-reached
  `typescript` (and other dev-only packages) is left out by name, source
  maps/docs/test fixtures are held aside for the compile, aio's tool cache is
  excluded, and the artifact audit reads the VFS tree again so it can actually
  see a compiler it was supposed to catch.
- [1.0.15-beta → **1.0.16-beta**](from-1.0.15-beta-to-1.0.16-beta.md) — nothing
  is removed and the surface does not move. The size round: compiled binaries
  drop the TypeScript compiler and the other build-only npm packages (opt one
  back in with `build.keepPackages`), `build.minify` is on by default, and the
  Windows one-click `.exe` carries a smaller zstd payload.
- [1.0.14-beta → **1.0.15-beta**](from-1.0.14-beta-to-1.0.15-beta.md) — nothing
  is removed and the surface does not move. An audit round: a `Map`/`Set`/class
  field in a `resolveUser` record no longer shares a per-user view cache slot
  with a different one; a prototype-named cell receives its full state again;
  `am shot --check` refuses an unreadable `--threshold` instead of reporting
  "matches"; a re-staged TOTP secret in another spelling no longer reopens a
  spent code.
- [1.0.13-beta → **1.0.14-beta**](from-1.0.13-beta-to-1.0.14-beta.md) — nothing
  is removed and the surface does not move. New: the `web` build target (a
  standalone PWA). Tests may see `testUI` refuse an unanswered dialog.
- [1.0.12-beta → **1.0.13-beta**](from-1.0.12-beta-to-1.0.13-beta.md) — nothing
  is removed and the surface does not move. New, opt-in: set
  `electron.permissions` to deny child windows and guests everything but what
  you list.
- [1.0.11-beta → **1.0.12-beta**](from-1.0.11-beta-to-1.0.12-beta.md) — nothing
  is removed and the surface does not move. A `testUI` seed of a key the cell
  does not declare now warns, an optional one too — declare it as
  `key: undefined`. Every write also stamps `<appId>:__shapes`, so data an app
  wrote itself no longer bricks the next dev boot. A write to a path with no
  route gets `405`, and a signed-out tab stops reconnecting.
- [1.0.10-beta → **1.0.11-beta**](from-1.0.10-beta-to-1.0.11-beta.md) — nothing
  is removed and the surface does not move. **Action:** an exposed HTTPS app
  reached by a name not in its certificate now needs `allowedOrigins` (the
  HTTP/2 Host gate was off); a binary embeds only the `*.server.ts` its entry
  can load; a test that leaked a call into the next test, or whose `onInit`
  threw, now fails. A late `s.$do` is refused by name. `am stop` waits;
  `am restart` never leaves an app down. Size warnings name the fix and
  `cellState` governs persist too. New warnings: a server render that reads a
  route another request set, a `listensTo` pair where one cell syncs and the
  other does not. Route warnings repeat with a count instead of once per
  process. No log line carries the app key any more.
  `renderToStream(v, { route })` — options in the KEY slot — now throws a
  `TypeError` at the first read (pass them third). A page is 79 KB gzipped,
  from 77. An `am` from 1.0.9 or earlier can act on a running profile as if it
  were the app: upgrade `am` first.
- [1.0.9-beta → **1.0.10-beta**](from-1.0.9-beta-to-1.0.10-beta.md) — nothing is
  removed, and the public surface does not move. A streamed page takes its route
  when `renderToStream()` is called, so a handler that awaits before sending the
  body no longer renders the next request's page; a route set after the call is
  reported (one same-step shape with a `renderToString()` shell is not — see the
  guide), and one set after an `await` that follows the call is no longer
  rendered (set it before the call); a closed tab's head is no longer handed to
  the next no-argument `collectHead()`, and a root-Provider page streams. The
  browser warns when a call or a sync op ran but was NOT SAVED, and runs one
  `sync-err` retry loop instead of one per error. `persist: "none"` slices an
  older build stored are securely deleted at boot, and `journal: true` also
  records `listensTo` reactions and server writes to sync cells, so a crash
  restores them in order. `am backup` / `am restore` hold the app's lock
  (`am status` says `maintenance`, exit 2), several `am` failure paths now exit
  1, a failed `am create` / `am pin` undoes itself, and SIGHUP stops a desktop
  app gracefully.
- [1.0.8-beta → **1.0.9-beta**](from-1.0.8-beta-to-1.0.9-beta.md) — nothing
  breaks; the public surface grows only on the testing side (`.pressed` /
  `.expanded`, richer `.checked`). `am prune` / `lab` / `doctor` /
  `restart --json` can no longer claim success after a failure or emit two JSON
  documents; `am shot --video --json` announces recording started on stderr; a
  mistyped update channel names the channel; Android/ Conscrypt is measured
  (joins Java — still no intermediate); transport differentials cover browser
  replay and the JSON losses that used to surprise you; harness flakes in `am` /
  `spawn` were fixture bugs, closed under load
- [1.0.7-beta → **1.0.8-beta**](from-1.0.7-beta-to-1.0.8-beta.md) — nothing
  breaks, and the public surface does not move at all. Replace your local
  `am trust` root (boot tells you when yours is the older shape): measured on
  macOS, a trust anchor's `extendedKeyUsage` is ignored, so the root now
  constrains email addresses and URIs too. `persist: "none"` is honoured by
  standalone and Android builds, `collectHead()` answers for the render that
  finished rather than the one that started last, and a page is 77 KB gzipped
  instead of 90. Two Electron gates that refused in silence now say which rule
  fired — `openWindow` answers the renderer that asked, so a `.catch` fallback
  finally learns why; a `press()` into a text field no longer asserts nothing
  while staying green (`ui.window.press` is the address that works); and
  `memory.maxHeap` applies when `am start` runs the app, not only when
  `deno compile` builds it
- [1.0.6-beta → **1.0.7-beta**](from-1.0.6-beta-to-1.0.7-beta.md) — nothing
  breaks. A security audit of the packaged desktop app (three doors shut, two
  new `electron` keys), `access` stops treating one cell calling another as a
  client, bug reports are screened through the real `visible` filter,
  `install:android` refuses an APK older than your sources, and a version may
  carry a release stage (`"1.2-beta"` → `1.2.345-beta`)
- [1.0.5-beta → **1.0.6-beta**](from-1.0.5-beta-to-1.0.6-beta.md) — nothing
  breaks. A Windows desktop app cannot freeze on its own pipe, two loops that
  crawled are fast, and the mistakes that used to pass in silence (a boolean
  written as a string, a typo inside `auth`/`sessions`/`tls`/`updates`) now say
  so
- [1.0.4-beta → **1.0.5-beta**](from-1.0.4-beta-to-1.0.5-beta.md) — aio decides
  the Electron (`am pin`/`am fix` move it); no code change
- [1.0.3-beta → **1.0.4-beta**](from-1.0.3-beta-to-1.0.4-beta.md) — nothing
  breaks. The macOS round: a real signed `.app` in a `.dmg`, Chromium's
  translations trimmed on every platform, and one Electron version across the
  whole framework
- [1.0.2-beta → **1.0.3-beta**](from-1.0.2-beta-to-1.0.3-beta.md) — nothing
  breaks. The Windows round: a desktop app opens on the first double-click from
  either artifact, the one-file exe binds zero TCP ports, one Electron version
  and one platform per package, and the build stops shipping dev-only npm
  packages
- [1.0.1-beta → **1.0.2-beta**](from-1.0.1-beta-to-1.0.2-beta.md) — nothing
  breaks. Harness matches the window (Enter/`preventDefault`, form handlers,
  render-burst), `CellState` + aiol at the cause, Electron honours a changed
  `ui.width`, agents steered to check → run → test
- [1.0.0-beta → **1.0.1-beta**](from-1.0.0-beta-to-1.0.1-beta.md) — nothing
  breaks. A fix round: acked writes to sync and worker cells survive a crash,
  cross-origin state changes are refused, a flooding or non-reading socket
  cannot starve or bloat the server, and the test harness is as strict as
  production again
- [alpha77 → **1.0.0-beta**](from-alpha77-to-1.0.0-beta.md) — nothing breaks.
  Nine field reports answered: `route()` and `aio/log` become importable,
  `onMount` keeps the cleanup you return, a lifecycle read that subscribes to
  nothing now says so, colour is measured, `am eval` and `cdpPort` arrive,
  Tailwind has a door, and six `aiol` rules stop firing on correct code
- [alpha76 → alpha77](from-alpha76-to-alpha77.md) — nothing breaks, and nothing
  ever will again: the surface is frozen. The visual app manager is served its
  app again (the validator read the framework's own HTML template as browser
  code), buffered patches are no longer applied twice after a snapshot, a write
  drained at shutdown reaches SQLite, a packaged Electron window keeps its
  config across a reload, and twenty-odd more — every one with a test that is
  red on alpha76
- [alpha75 → alpha76](from-alpha75-to-alpha76.md) — **breaks**: the last release
  before beta retires the six spellings still marked "deprecated through beta".
  Effects leave the return channel for `s.$do(...)`, selector deps arrive as one
  tuple, `killExisting` is `takeover` on both the flag and the config key, and
  `--zero-port` / `--backup-logs` (which did nothing) are refused.
  `aiol --safe-fix` rewrites all of it, tasks included
- [alpha74 → alpha75](from-alpha74-to-alpha75.md) — nothing breaks: every build
  flag reaches the build (`--platform`, `--out`, `--android-dev-url` were parsed
  and then dropped), `dev:android` and `install:android` find the APK again, a
  failed crash checkpoint says so, `am auth` generates a uniform password, and
  `am remove` refuses a path outside the app it names
- [alpha73 → alpha74](from-alpha73-to-alpha74.md) — nothing breaks: a compiled
  binary serves the assets it embedded, `am cost`/`am status`/`/__aio/metrics`
  and the big-state guardrail all see the UDS transport a desktop app actually
  uses, `least-privilege run flags` describes a binary that boots, and the
  generated systemd unit stops picking an account for you — plus `onStopping`,
  `trackedMemo`, `am where`, and three new `aiol` rules.
- [alpha72 → alpha73](from-alpha72-to-alpha73.md) — nothing breaks: one
  presentation vocabulary for every surface aio shows a person (`am`, the build,
  the log, errors, the linter, the installers), colour that honours `NO_COLOR`
  everywhere, prose that wraps to your terminal, errors that show the failing
  source line — plus `bytes`/`dur`/`count` on `aio`, `am instances --long`, and
  an `am help` you can read. `--json` is byte-identical.
- [alpha71 → alpha72](from-alpha71-to-alpha72.md) — nothing breaks: the wire is
  compressed and revalidates (162 KB → 56 KB, then 304), security headers are
  derived from `allowedOrigins`, `plugins: []`, a `text` merge that keeps both
  edits, ten more `aio/ui` controls plus RTL — and an app that will not stop is
  stopped anyway, including a signal that arrives mid-boot.
- [alpha70 → alpha71](from-alpha70-to-alpha71.md) — nothing breaks: every
  artifact says which build it is (`1.2.<commit count>`, derived) and the
  installed file keeps the app's own name under `versions/<version>/`; a
  CommonJS dependency no longer fails a bundle that works; dev evaluates the
  prod client graph; a packaged renderer's errors reach the log.
- **[alpha69 → alpha70](from-alpha69-to-alpha70.md) — the alpha52-era cleanup:**
  every alpha52-era alias and duplicate import path retired (`aiol --safe-fix`
  rewrites them all), `memory.gcStressRatio` removed, shape drift refuses in
  dev, sanitizers on in every test; plus `aio/cli`, `ios-client`, the router on
  android, `aio.stop()/restart()`, `retireData`, a workspace `share`, and
  O(change) persist windows.
- [alpha68 → alpha69](from-alpha68-to-alpha69.md) — no app-code break, but
  **five stricter security defaults** a reverse-proxied or `host: "0.0.0.0"`
  deployment must read; publishing becomes one command (`deno task publish`), a
  compiled binary's self-update is proven end to end in CI, a `<Markdown>` XSS
  bypass is closed, and three behaviours are corrected to match what their docs
  already said (`resource().value`, `<Link>`, hydration warnings).
- [alpha67 → alpha68](from-alpha67-to-alpha68.md) — nothing breaks; two released
  sync-replay bugs fixed by the new end-to-end migration proof, `am pin` scan
  tokenized, per-machine path pins, `am instances` aio column, `am shot`.
- [alpha66 → alpha67](from-alpha66-to-alpha67.md) — nothing breaks in your app
  code; Windows only: a local Electron app runs on a named pipe with no TCP port
  (`--port=N` opts out). Proven under Wine; real-Windows pass pending.
- [alpha65 → alpha66](from-alpha65-to-alpha66.md) — **three breaks**: a local
  Electron app binds no TCP port by default (`--port=N` opts out), hidden-field
  reads throw in prod too, `sync` + a `persist` filter is refused. Routes are
  served through `aio://`, sync cells carry a `version`, the lock follows the
  home. Retire: the op-log guard test, the no-I/O scanner, the graph/boot-smoke
  tests, the `__aio.methods` guard.
- [alpha64 → alpha65](from-alpha64-to-alpha65.md) — nothing breaks in your app
  code: aio stops opening your browser (it prints the URL; `--open` opts in), an
  Electron app never silently becomes a browser tab, `am` refuses instead of
  guessing port 8000, and an exposed app's certificate re-issues itself when the
  machine changes network. New: `AIO_PORT`, `am trust`, `--zero-port`. First
  guide with a `## Retire` list (bridge returns, worker returns, static
  subtrees, UDS throttle).
- [alpha63 → alpha64](from-alpha63-to-alpha64.md) — nothing breaks in your app
  code: `am` learned that a repo can hold several apps (`am start` means the
  project, `am start <label>` means one of it), `ui.theme: "none"` now really
  emits nothing, and `renderBudget` says at boot that it is not honoured yet.
- [alpha62 → alpha63](from-alpha62-to-alpha63.md) — nothing breaks: aio's
  default look is now opt-in (`ui.theme: "auto"`), so an app that never asked
  for it renders exactly as it would without a framework; `ui.theme: "full"`
  boots instead of exiting; two android-bundle fixes (`log` is exported, a
  module-level `new URL` no longer kills the bundle).
- [alpha61 → alpha62](from-alpha61-to-alpha62.md) — nothing breaks in your code:
  the default theme steps aside for your own stylesheet, a standalone Android
  build that cannot work is refused instead of shipped, and two new boot lines
  tell you which aio you are actually running.
- [alpha60 → alpha61](from-alpha60-to-alpha61.md) — nothing breaks: apps get a
  default theme + icon (`ui.theme: "none"` opts out), writes through
  `map()`/`filter()` results in async methods now land like their sync twins,
  three new aiol rules, a browser-bundle leak gate, and `am kill --stale` /
  `am dispatch --as-server`.
- [alpha59 → alpha60](from-alpha59-to-alpha60.md) — one grammar: the framework's
  gate tasks read verb-first (`check:api`, `update:docs`, `check:release`), a
  new `deno task install:android` puts a built APK on a connected phone, and
  `am` says what it does (`am upgrade` for both am and an app, `am open`,
  `am errors` finally showing runtime errors, four commands added to help).
  Every old spelling still works
- [alpha58 → alpha59](from-alpha58-to-alpha59.md) — every framework log line
  carries info/warn/error on the matching console channel (capture more than
  `console.log` if you assert on output); the one-liner INSTALLS into
  `~/app/<name>/` with `am installed` / `remove` / `upgrade`; a compiled binary
  no longer takes its identity from its file name — rebuild if you ever renamed
  one
- [alpha57 → alpha58](from-alpha57-to-alpha58.md) — logs are kept on restart
  instead of wiped (`.1`, `.2`, … bounded by `backupKeep` and the new
  `logBudget`); `stdout.log` rotates with them
- [alpha56 → alpha57](from-alpha56-to-alpha57.md) — `transaction` is opt-in
  again (add the line if you want it); module-level `signal()`s reset between
  tests, and `present`/`absent` answer about the element first
- [alpha55 → alpha56](from-alpha55-to-alpha56.md) — the empty desk: a 42-finding
  audit closed to zero (fixed or refused with reasons). Nothing to migrate; two
  things you might NOTICE — a route pattern with a non-trailing `*` is refused
  at boot (it was silently over-matching), and an OIDC token must name a `kid`
  that exists (a single published key no longer verifies anything). Shared-key
  apps now work in a browser
- [alpha54 → alpha55](from-alpha54-to-alpha55.md) — the memory a machine
  actually has: the heap ceiling scales with physical RAM (25%, floor 4 GB)
  instead of V8's flat ~4 GB, so an app stops dying with memory to spare;
  `memory.maxHeap` overrides it; the monitor separates pressure from
  machine-share from a leak. Nothing to migrate — rebuild to bake the new
  ceiling into a compiled artifact
- [alpha53 → alpha54](from-alpha53-to-alpha54.md) — the last mile: opt-in app
  updates (`updates: "<url>"`) with a signed data contract that never offers a
  release which cannot migrate your data, problem reports (`feedback: true`),
  `aio ship github`, and `aio/ship` as a published entry. Breaking only for
  anyone who already published `ship` manifests: v1 manifests signed the binary
  digest but not the channel, so they are refused and must be re-published
- [alpha52 → alpha53](from-alpha52-to-alpha53.md) — one address, one manager:
  `am ui` opens amui (the projection moved to `am state --ui`), `--host=`/
  `host:` binds one interface with a single bind-address decider
- [alpha51 → alpha52](from-alpha51-to-alpha52.md) — the last-call release: every
  approved break in one version, each with a working deprecated alias + one-time
  hint + mechanical fix (`aiol --safe-fix` / `am fix`): `s.$do` effect channel,
  `self()`, `transaction: true` async default, `ui:` → `visible:`,
  exposed-by-key default, entry diet, the one config/CLI/task vocabulary
  (`target` → `client`, `service` → `server`)
- [alpha50 → alpha51](from-alpha50-to-alpha51.md) — zero inbox: every open
  field-report item resolved or refused (testUI `{ user }`, denials reject,
  `serverAuth()`, `openExternal`, am/aiol honesty) + the two app architectures
  named, documented and build-checked
- [alpha49 → alpha50](from-alpha49-to-alpha50.md) — the quiet hunt: a `port: 0`
  app bricking itself on its own clean shutdown, dispatch-while-paused lying to
  the caller, deep-merge silent data loss, worker-cell shutdown durability with
  zero coverage, and a reconnecting indicator that only saw one of two queues
- [alpha48 → alpha49](from-alpha48-to-alpha49.md) — **SECURITY**: an
  unauthenticated whole-app DoS, a stolen session becoming an unrecoverable 2FA
  takeover, OIDC reaching local accounts, rescue paths that did not rescue, and
  scheduled tasks that never fired on Android
- [alpha47 → alpha48](from-alpha47-to-alpha48.md) — the third hunt: a skewed
  clock cut a client off from every update, a rejected call was delivered
  anyway, async writes were missing from every observability sink, and the
  durable offline queue was never wired
- [alpha46 → alpha47](from-alpha46-to-alpha47.md) — the second hunt: a build
  that deleted your sources and reported success, four renderer defects that
  committed the wrong DOM in silence, a freshness cache that guessed at its
  inputs, and a binary that took its identity from the launch directory
- [alpha45 → alpha46](from-alpha45-to-alpha46.md) — the hunt: 27 defects, most
  silent — a flagship example that never booted, `ui.forUser` failing open, an
  unauthenticated control plane, migrations that deleted the data they failed to
  migrate, and `am`'s new owner-only credential
- [alpha44 → alpha45](from-alpha44-to-alpha45.md) — the network boundary: a
  per-user filter that really filters, a CLI call that tells you what happened,
  `--expose` certs the aio client can verify, `serveDirs`, `expose` in config,
  per-target build entry, and every app loses its white border
- [alpha43 → alpha44](from-alpha43-to-alpha44.md) — what you see is what you
  ship: one app-dir decider on every target, shutdown lets an in-flight method
  finish writing, the build cache works (and stamps per target), `client.log`
  rotates, `useInterval`/`useRaf` `active` is live, per-method perf budgets,
  `skipIfRunning`
- [alpha42 → alpha43](from-alpha42-to-alpha43.md) — silence into signal:
  boot-time database integrity + snapshots, sync ops that can no longer be acked
  without being applied, persistence that refuses to corrupt a `Date`,
  cross-platform builds, and a stricter test harness
- [alpha41 → alpha42](from-alpha41-to-alpha42.md) — the pin is the promise:
  `am fix` records `aioVersion` for unpinned apps, the one-liner builds with the
  aio the app pins, removal errors name the version that still ran the old
  spelling
- [alpha40 → alpha41](from-alpha40-to-alpha41.md) — catching up: appDir/
  renderBudget honored, proxy spread-back works, extras relics + flow residue
  removed, am identity checks, one-line `run.sh`
- [alpha39 → alpha40](from-alpha39-to-alpha40.md) — silence is the bug: a
  transactional lost update is now refused (`conflict`, `s.$live`), a hidden
  field read from the client throws in dev, the dev browser is dev-strict, one
  timeout for `await cell.method()`, plus `localFirst: true` and `degraded()`
- [alpha38 → alpha39](from-alpha38-to-alpha39.md) — pin it, price it, redact it:
  `journalRedact` → `redactActions` (and it now covers the timeline and action
  log too), `am pin` for per-app framework versions, `am cost` for what your app
  actually moves
- [alpha37 → alpha38](from-alpha37-to-alpha38.md) — one directory: everything an
  app writes moves to `~/.<appId>/`, migrated automatically on first boot;
  `am data` / `am backup` / `am restore`
- [alpha36 → alpha37](from-alpha36-to-alpha37.md) — say it at boot: a worker
  cell's peer read is reported by `aio doctor` with file:line instead of only
  throwing when it runs; one fewer false alarm from the boot linter
- [alpha35 → alpha36](from-alpha35-to-alpha36.md) — a thread of its own: cell
  workers (`worker: true`), interactive-priority broadcasts, a one-frame dev
  reduce budget, `aiol --safe-fix` upgrade rewrites, cell-edit dev restart; all
  additive, no code changes required
- [alpha34 → alpha35](from-alpha34-to-alpha35.md) — the edges: `route()`
  (params, method guard, cookies, JSON), ambient `serverRequest()`, row-level
  `access`, UI kit + safe `<Markdown/>`, `testServer`/`testBrowser`/`freePort`;
  all additive, no code changes required
- [alpha33 → alpha34](from-alpha33-to-alpha34.md) — the dream list: return
  values cross the bridge, transactional methods, durable journal + time travel
  (`am timeline`/`replay`/`record`), migration shape-drift + `am migrations`,
  reactive SQL, transport cassettes, `aio ship`; all opt-in/additive
- [alpha32 → alpha33](from-alpha32-to-alpha33.md) — `deno task build` (fleet
  builds), amui levelled up; portable binaries, embedded `.wasm`, a working
  systemd unit, sync-compaction + `db:`-table data-loss fixes
- [alpha31 → alpha32](from-alpha31-to-alpha32.md) — aui (visual app manager);
  transparent fixes: persist KV-limit removed, clean shutdown teardown, electron
  crash guard
- [alpha30 → alpha31](from-alpha30-to-alpha31.md) — sanity & cleanup: auth
  hardening, parameter consistency, persistence fix
- [alpha29 → alpha30](from-alpha29-to-alpha30.md) — built-in auth (opt-in),
  snapshot/trojan hardening
- [alpha28 → alpha29](from-alpha28-to-alpha29.md) — wire protocol v2
- [alpha27 → alpha28](from-alpha27-to-alpha28.md)
- [alpha26 → alpha27](from-alpha26-to-alpha27.md)

## v1.0.0-alpha

- [alpha17 → alpha18](from-alpha17-to-alpha18.md)
- [alpha13 → alpha14](from-alpha13-to-alpha14.md)
- [alpha12 → alpha13](from-alpha12-to-alpha13.md)
- [alpha11 → alpha12](from-alpha11-to-alpha12.md)
- [alpha10 → alpha11](from-alpha10-to-alpha11.md)
- [alpha9 → alpha10](from-alpha9-to-alpha10.md)
- [alpha8 → alpha9](from-alpha8-to-alpha9.md)
- [alpha7 → alpha8](from-alpha7-to-alpha8.md)
- [alpha6 → alpha7](from-alpha6-to-alpha7.md)
- [alpha5 → alpha6](from-alpha5-to-alpha6.md)
- [alpha4 → alpha5](from-alpha4-to-alpha5.md)
- [alpha3 → alpha4](from-alpha3-to-alpha4.md)
- [alpha2 → alpha3](from-alpha2-to-alpha3.md)
- [alpha1 → alpha2](from-alpha1-to-alpha2.md)

## v0.x → v1.0

- [v0.9 → v1.0.0-alpha](from-v0.9-to-v1.0.0-alpha.md)

## v0.x

- [v0.8 → v0.9](from-v0.8-to-v0.9.md)
- [v0.7 → v0.8](from-v0.7-to-v0.8.md)
- [v0.6 → v0.7](from-v0.6-to-v0.7.md)
- [v0.5 → v0.6](from-v0.5-to-v0.6.md)
- [v0.4 → v0.5](from-v0.4-to-v0.5.md)
- [v0.3 → v0.4](from-v0.3-to-v0.4.md)
- [v0.2 → v0.3](from-v0.2-to-v0.3.md)
- [v0.1 → v0.2](from-v0.1-to-v0.2.md)
