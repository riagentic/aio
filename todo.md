# aio 1.x — final release and maintenance

Shipped work: `CHANGELOG.md`. Field reports: `feedback/resolved.md`,
`feedback/refused.md`. Needs a major: `untracked/v2.md`. This file holds only
what is OPEN, what is DECIDED (so it is not argued again), and measured facts.

## 1. State

- Current release: 1.0.28 — the FINAL release of aio (owner, 2026-11-23); the
  README labels it `v1.0.28-final`. Prepared and tagged locally; NOT pushed yet
  — the owner pushes it. From here: maintenance only (docs/basics/support.md);
  new work goes to aio-rs. 1.0.27-beta's two open Windows items are closed in
  1.0.28: the pipe busy bound (16 spare instances, a 10 s wait —
  `PIPE_BUSY_WAIT_MS`), and the lab VM's Defender exclusion for its lab folder
  (set on the VM, not code).
- Surface frozen since 2026-09-04 for the whole 1.x line: additive only; in
  maintenance, fixes only.
- Compatibility rule (owner, 2026-10-10): never flip a default; a green build
  stays green; an app upgrades with `am pin` + `am fix` and no manual edits. The
  better-but-breaking behaviour ships as an opt-in; its default flip goes to
  `untracked/v2.md`.
- Say "closed as far as v1 allows", never "all fixed" or "bug-free".

- Going final (owner, 2026-11-13): the next stable closes the beta line and aio
  moves to maintenance — fixes and platform upkeep only, new work goes to
  aio-rs. Policy: docs/basics/support.md. Owner, 2026-11-23: straight to
  `1.0.28` (no rc) once the boxes under "Going final" in §4 are closed.

## 2. Standing policy

- Additive-only: new features behind new exports/options, never changed
  semantics; `@experimental` is the only escape hatch. What needs a break goes
  to `untracked/v2.md` with the four facts (wrong / shipped instead / v2 /
  breaks).
- A release is never pushed with a known unresolved bug.
- Every gate is a ratchet (`check:silent-catch`, `check:vacuous`,
  `check:sanitizers`, `check:log-prefix`, `check:dead-wiring`): a count only
  goes down; raising one costs an argument in the commit.
- A new validator is proven by BOOTING an app, not only by unit tests.
- A status line is not evidence: re-audit a report against the TREE.
- Discoverability is a feature: a reader greps `am help` for their own word and
  will not browse — help lines carry INTENT words; one fact has one producer.
- A null result is not a result until the instrument produced a positive one. A
  seeded test must prove it met every case (2026-10-10: an overflowing LCG made
  `rnd(4)` always 0, so a property test never met its subject).
- A gate that fires on correct code gets muted: check a new gate's SILENCE as
  hard as its finding.
- A flaky test is a resource leak with a cause — find WHY the child is late
  before lengthening a wait.

## 3. Decided — do not re-litigate

Refused (one line each; long form in `feedback/refused.md`):

- `aio migrate` codemod (`aiol --safe-fix` is it) · an `io:` method kind · a
  terminal renderer for AIR · `UI_CSS`/`UiStyles` merge · a `scratch:` slice · a
  `listensTo` fan-out queue · serverFn response writes · starter cells.
- `am trust --replace` · `am shot` X11/Wayland capture fallback · a
  `check:vacuous` rule for "handler ran zero times" · the named `CellState`
  bound · an open JSX index signature for unknown tags · typing selector `deps`
  from the literal (`docs/state/cells.md`).
- `--client=headless` (`testUI` is the headless driver) · `am start --scratch`
  (`--instance=<name>` is the private copy) · an `aio/media` export
  (`am shot --video`, `testUI --video`) · a generic Electron main-process
  extension point (one door per capability) · `updates.allowCrossOrigin`.
- `electron.permissions: "strict"` (`permissions: {}` already denies all) · a
  `getCellHealth` server key (no caller) · a dialog for "refused by its server"
  (cannot tell busy from refusing) · following worker files in `validateGraph`
  (the skip reason carries `file:line`).
- Seven renderer warnings stay dev-only, each with its reason in
  `tests/prod-says-guard.test.ts` (slot swap, untracked read, missing/mixed
  keys, child desync, unknown event, control drift).
- Automatic repair of a sync row left unmarked by 1.0.9–1.0.18: nothing those
  builds wrote proves the row unacknowledged.
- Builds: `zip -9` / `.7z` · a DMG strip list · a custom Electron build · UPX ·
  ICU/Deno trimming. (A shared Electron runtime, once refused here, is built in
  1.0.21: `build.electronRuntime: "online"`, which `am create` writes; no key
  stays `"offline"`; the default flip is v2.)
- `POST /__aio/pair` spends the failure budget before checking the PIN, so a
  correct PIN from an over-budget address gets 429 ("no fresh allowance of PIN
  guesses"). Kept.
- Electron zero-port (IPC): no silent-socket watchdog in the main process
  (verdict 2026-10-20). Its socket is local (Unix socket / named pipe): a dead
  server is always a close, and silence is a busy or stopped server, which a
  reconnect does not fix.
- Dev: one extra restart at the first dev start for an app whose start rewrites
  a cell file with the same bytes — `savedWhileStarting` needs a previous
  start's stamp (`src/server/dev-restart.ts`).
- Code health: the six hotspot files were cut by pure moves (old paths
  re-export). `_runPhases`' 31 larger steps moved to `boot-config.ts`,
  `boot-storage.ts`, `boot-dispatch.ts` and `boot-transport.ts` in 1.0.27; they
  reach its locals through one live context (`boot-ctx.ts`: a getter per local,
  a setter per reassigned `let`) — a step that starts using a new local adds it
  there (the type check says so). `_buildTestUI` (~100 KB) still closes over its
  outer locals. 289 silent-catch blocks, ratcheted.
- Field asks (2026-10-18): `aiol --safe-fix` rewriting an `onInit` `setTimeout`
  to `app.dispatch` (measured unsafe: dispatch runs before later cells'
  `onInit`) · `s.$progress(done, total)` (`s.$commit(minMs)` is it) ·
  `am dispatch --watch` (`am state <path> --watch` beside it) · graph layout
  helpers and an inspector example (an app library's job, not aio's core).

Design limits, documented where a user meets them:

- Unkeyed `collectHead()` under concurrent streaming (v2 §30) · global
  `routePath` (v2 §28) · `visible` filter + `sync` on one cell is refused at
  boot (`docs/state/cell-visibility.md`).
- `journal: true` with listened sync ops costs ~5–10% ops/s, and two fsyncs per
  op under `synchronous = FULL`.
- Data last run by 1.0.9 re-derives no `listensTo` reaction of a sync op; a
  1.0.9 `am kill` still removes a backup hold's lock.
- macOS nohup detection is a TTY heuristic. The timeline byte estimator samples
  large containers (`src/diagnostics/retained-bytes.ts`). Attribute names follow
  `setAttribute`: `1abc` / `-a` are refused on both sides.
- Electron: a child window from `openWindow` has no popup policy of its own;
  `--client=electron` connect mode has no `requireSandbox`.
- The trim guard does not see a path computed at run time
  (`build.keepPackages`). A `blocking()` job module must be in a compiled
  binary's graph (a static import).
- Handler-less `value`/`checked` controls keep typed text (1.0 behaviour, one
  decider `_keepsTyped`, `tests/air-keeps-typed.test.ts`); the hint names
  `defaultValue`.
- Update patches cover single-file installs (`binary`, AppImage) and `.zip`
  installs (file by file, a tree patch). `.app` and Android installs download
  whole.
- A worker cell in a sync burn keeps an embedded/testServer host alive past
  close: Deno's `Worker.terminate()` does not stop a busy loop (measured:
  terminate at 313 ms, the process exited at 20 s).

The CA decision (2026-09-21): no intermediate; two locks instead.

| verifier                 | anchor name constraints | anchor EKU |
| ------------------------ | ----------------------- | ---------- |
| openssl                  | enforces                | enforces   |
| rustls / NSS / Go        | enforces                | —          |
| Windows CryptoAPI        | enforces                | enforces   |
| macOS Security.framework | enforces                | IGNORES    |
| Java / Android Conscrypt | IGNORES                 | IGNORES    |

- `serverAuth` EKU carries Windows + openssl; rfc822Name/URI bases (`.invalid`)
  carry macOS. An intermediate closes only the Java row and costs a new root +
  `am trust` on every machine → v2 §31.
- An existing root is reused verbatim and WARNED about once, never regenerated.

## 4. Open work

Triaged on 2026-10-12 (59 boxes + an outside audit) and again on 2026-10-18 (the
field reports and this list against `git log v1.0.20-beta..HEAD`): what was real
and needed no owner is built and in `CHANGELOG.md`; what would break an app is
in `untracked/v2.md` §65–§73. What is left needs a decision, a person, hardware,
or is small and known.

### Going final (2026-11-13)

- [ ] Android API 36 (Google Play's floor for updates since 2026-08-31; 35 could
      no longer publish an update): template moved to `compileSdk`/`targetSdk`
      36 on AGP 8.13.2, Back through an `OnBackPressedCallback` (36 never calls
      `onBackPressed`), an own activity that still overrides it is opted out of
      predictive back and warned. Unit-tested only — this machine has no Android
      SDK. Before the rc: `deno task test:android` on the API 35 and 36
      emulators and the phone (Back with and without an `onBackButton` handler,
      Back out of the app, the client APK's Back to the connect page), and
      record both rows. The API 35 and 36 emulators are green (2026-11-27).
      Open: the phone — not reachable over USB, so `android (device)` is proven
      on code 1.0.27 contains and `check:proof` prints it BEHIND.
- [x] Electron 44.9.3 → 44.11.1 (patch, same major): `test:electron` and
      `test:build` on the release commit. Shipped 44.11.5; both green in the
      release check of 2026-11-30.
- [x] `untracked/v2.md` and `feedback/` are not on the workstation of 2026-11-13
      (both gitignored): copy them back from the machine that has them — v2.md
      is design input for aio-rs now, and the goal "the latest two field reports
      carry no P1/P2" cannot be checked without feedback/. Both are on the
      workstation again (2026-11-23).
- [ ] The release gates on the rc commit: `check:release --require-proof`,
      `soak:72h` (the recorded one is at a commit in no tagged history), `lab`
      (needs docker/podman). `soak:72h` is green at 493dd01bf (2026-11-29).
      Open: `--require-proof` needs `windows (native suite)` (the VM) and
      `android (device)` (the phone) re-run.
- [x] Proof rows still never recorded: `ios route` (needs
      `sudo npx playwright install-deps webkit` here),
      `windows (real
      hardware)`. Record them, or leave them named as
      unproven in docs/basics/support.md — the stable does not claim them. Both
      recorded 2026-11-27: `ios route` on WebKit 26, and
      `windows (real hardware)` on a Windows 11 laptop.

- [x] Bug-hunt rounds 1–6 (2026-11-13/14, branch `final-prep`): 54 real bugs
      across state, sync, db, SSR/hydration, kit, harness, build cache, updater,
      PWA/service worker, desktop, discovery, auth, diagnostics, config, am/aiol
      and onboarding — each fixed with a test that failed before (CHANGELOG
      "Unreleased"). Areas that came back clean: the 1.0.27 boot split,
      HTTP/WS/auth transport, visible/access/forUser filtering. Left as decided
      (low value, behaviour change): compat `useEffect` update ORDER
      (parent-first, React runs child cleanups first).
- [x] Bug-hunt round 7 (2026-11-14): amui (5), mobile templates (6),
      Windows/macOS paths (4), multi-client concurrency (1 false warning —
      ~1,500 seeded randomized rounds over real servers, forUser, backpressure,
      CRDT and crash recovery found no divergence, loss or hang).
- [ ] Device/VM checks the round left (owner): `test:android` on API 35/36 + the
      phone (Back via OnBackPressedCallback, subframe navigation stays in the
      frame, a second camera request is denied); an Xcode build of the
      ios-client (a self-signed server now shows "untrusted"; check whether
      recent iOS reports it as -1200, which still reads "unreachable").
      Windows-only suspects, unproven on Linux: an ELEVATED app vs a
      non-elevated am (PIPE_SDDL OW/SY, app.key DACL — ACCESS_DENIED?); a
      symlinked versioned install launched in another case (`versionedInstall`
      compares realPath case-sensitively); Start-Process
      `-FilePath`/`-RedirectStandardOutput` are not LiteralPath (a path with
      `[`/`]`); AUMID of a >128-unit title cut at a surrogate (TS keeps a lone
      surrogate, the stub's format.rs gives U+FFFD). At 1.0.28: no Xcode (no
      Apple ID), so the ios-client native build is unproven and named so in
      docs/basics/support.md; the phone was not reachable over USB.
- [x] Bug-hunt round 8 (2026-11-14): kit (Tabs disabled stop, Modal initial
      focus, empty Pagination), React compat vs real React 19 (set-state during
      render, Object.is setter, ref cleanups, deps shape, island JSX props),
      workers (transactional return lacked its writes, a self-exiting worker
      hung callers, crash during close), crash recovery (byte-level fault
      injection found no lost/duplicated/ghost write; two edge bugs: quarantine
      pruned under a backwards clock, legacy Kv retry).
- [x] Decide: compat `useEffect` deps of ANOTHER LENGTH count as changed (`[2]`
      → `[]` re-runs); React compares only the shared prefix. Decided: kept as
      is (one compare rule with useMemo), documented in docs/ui/react.md.
- [x] Gate gap: `check:home-clean` did not flag `~/.test-app-modes` (a test app
      home left by a bare `deno test tests/app-modes.test.ts` without
      AIO_APPS_DIR) — find why its content signature missed it. Cause: the gate
      matched only name shapes; the content signature ran only as the runner's
      before/after diff, so a home left outside a run counted as "already
      there". Now an aio home named after a test's literal `appId` is a stray
      (`testIdHomes()`, in `homeStrays()` too; `~/.aio` and `ex-*` excluded).

### Owner decides (each has a recommendation)

- [x] A refused kit Checkbox/Switch/Input keeps the user's pick (memo-skipped;
      Select/RadioGroup/raw input snap back on the next render). Two snap-back
      designs broke typing — 2026-10-23. Left as is; documented in
      `docs/ui/kit.md` (Inputs): record each refusal in a field the component
      reads (a counter) — re-setting the old value is no change (measured
      2026-10-24).

- [x] Field reports' asks, additive, not built (2026-10-23): a softer neutral
      tint for warm/magenta hues (an opt-in; `hue` in deno.json fixes the report
      today); a read-only prod probe behind the pairing key (`am state --prod`).
      Recommended: both wait for a second report. Built 2026-10-24 (R9):
      deno.json `"neutral": "soft"`; `am state --prod` (`GET /__aio/view`,
      tests/prod-view-probe.test.ts).

- [x] German layout: Ctrl+Shift+7 types `/`, so an app that binds BOTH `ctrl+/`
      and `ctrl+shift+/` fires both. Left as is; documented in
      `docs/basics/cookbook.md` §17 (bind one of the two).

- [x] An `effect` that writes a signal it read in the same run does not run
      again (a queue-draining effect stops after one item; Preact/Solid re-run
      it). Re-running would make today's `log.set([...log(), x()])` effects loop
      to the 1000-iteration guard — a break. Recommended: an opt-in
      (`effect(fn, { rerunOnSelfWrite: true })`), the default flip to v2. Found
      in hunt round 2, 2026-10-21 (`src/state/signal.ts` `effect`). Built
      2026-10-24 (R9) as the opt-in `effect(fn, { rerunOnSelfWrite: true })`;
      the default flip is in v2.md.

- [x] Pairing by code trusts the first certificate it sees. The sound answer is
      a PAKE; designed and probed (CPace on X25519, no new dependency), not
      built: three hand-written implementations, one in Kotlin, and a device
      test (v2 §65). Opt-in in 1.0.x, or v2? Recommended: opt-in, after 1.0.20.
      Built 2026-10-24 (R9) as the opt-in `pairing: { pake: true }`
      (src/server/cpace.ts, Kotlin client, tests/pairing-pake.test.ts; refused
      under --expose without TLS).
- [x] Update patches for directory installs — built as a TREE patch, not a kept
      archive (measured 2026-10-24, an Electron app, one UI line changed,
      Windows zip 174.8 MB): a zstd patch of the whole zip is 33.3 MB (the
      deflated server binary differs from its first change on) and would cost
      one archive of disk per install; the one-click `.exe` (tar.zstd) 8.0 MB;
      the two changed files patched one by one 27 KB, no extra disk. An Electron
      bump inside an offline package (44.1.0 → 44.1.1, electron binary 227.5 MB)
      is a 38.2 MB per-file patch. `.app.tar.gz` stays whole (sealed bundle).
      `src/server/updates-tree.ts`, `tests/updates-tree-patch.test.ts`,
      docs/deploy/updates.md.
- [x] Android deep links as `android.schemes` (~150 lines + a page event; when
      an app asks). Built 2026-10-24 (R9): `build.android.schemes` + the page
      event.
- [x] `am create` does not write `build.android.strict`: the 1.0.19 linter
      reports any unknown `build.*` key as an ERROR, so a scaffold pinned back
      would fail `deno task lint`. That holds for every future scaffold key
      (`build.electronRuntime`, written since 1.0.21, included). Fixed
      2026-10-24 (R9): `am pin <older>` drops the `build.*` keys the older aiol
      does not know (src/am/am-cmd-pin.ts).
- [x] `scripts/proof.ts --require-current` as a release gate (report-only
      today). A Windows CI job (YAML in the audit worker's notes; cannot be
      proven without a push; `continue-on-error`). Done 2026-10-24 (R9):
      `check:release --require-proof`; ci.yml `test-windows` — REMOVED again by
      the tests-only workflow (`ba85c57d`, 1.0.27): CI is Linux only; the
      Windows suite runs by hand on the VM (proof row `windows (native suite)`).
- [x] Windows: taskbar pins after the AppUserModelID change (pin a 1.0.19
      window, upgrade, start: does the window join the pin?). `am kill --json`
      there: 1.0.20 adds `"how"`, asks first (app exit 0, was 1), and can say
      `killed: false` with exit 1 when the process survives. Done 2026-10-24
      (R9-hw, w11pro): the `.exe` writes the AUMID into its shortcut and older
      shortcuts are aligned at the next start (`src/server/sfx-shortcut.ts`);
      `am kill --json` measured. Left for a person (§5): click a pin; a pin made
      by 1.0.19 or older is re-pinned once (upgrade guide).
- [x] An `online` app's plain `--compile` binary (target `binary`) answers
      `--aio-electron-runtime` with "shared", so each update first fetches its
      Electron (~100 MB) into the store — also for a binary that only ever opens
      in a browser (since 1.0.21; nothing breaks, it costs bandwidth). Done as
      recommended: the build bakes `client` into an online non-Electron binary's
      `electron.json` (`electronRecord`), `--aio-electron-runtime` answers it,
      and `prefetchSharedElectron` skips a non-Electron default; its first
      `--client=electron` start downloads with the progress window.

### Known and small

- [x] macOS service loop (`LAUNCHD_LOOP`, src/build/build-service.ts, since
      1.0.20): a `launchctl bootout` SIGTERM that lands while the loop is
      starting the app can miss it. Fixed 2026-10-27: `p` cleared before the
      fork, the line after it passes a stop that came in between, the stop is
      re-sent each second until the app is gone (one sent right after the fork
      was measured lost in the child before its exec), and a stop in the pause
      ends the loop. Tests land the signal in each window on purpose
      (tests/build-service-supervisor-files.test.ts; mutation row).
- [x] Small, seen in hunt round 7 (2026-10-23): a controlled field holds back a
      refusal while an OLDER call to the same method is still out (the in-flight
      start numbers retire oldest-first, `pending-calls.ts`; retiring by the
      call's own number needs every `bumpPending` caller to carry it); sync
      `sendTo` and `broadcastRaw` keep separate low-backlog memos, so a
      rarely-sending writer can close a peer 1013 that drained in between (a
      reconnect, no loss; `src/sync/server-handler.ts` `notDraining`);
      `skipIfRunning` does not guard a hand-written schedule action whose
      payload is not an object; a raw `<input>` with a stable debounced handler
      is reverted by an unrelated parent render (the kit keeps the edit); a
      throw inside Portal content is invisible to SSR, so hydrate discards the
      server page with a divergence warning (the client ends correct). All five
      fixed 2026-10-24 (R9: B2 `_staleEcho`, B3 Portal — 1.0.24 SSR output kept,
      B4 own start number, B5 one low-backlog memo, B6 skipIfRunning).

- [x] Typing gaps that `check:api` calls breaking (2026-10-23) — v2 (each change
      narrows or widens a published type; R10 reconciliation): `BootHandle`'s
      `serverState` is optional (callers write `h.serverState!(…)`); a
      `persist.exclude` path that STARTS with `*` needs `as never`;
      `<ErrorBoundary>` / `<Suspense>` / `<Portal>` fail `deno check` in TSX
      (TS2604; `h(ErrorBoundary, …)` works); signup's `verificationSent` is
      typed `true` but answers `false` when the mail failed.

- [x] Small, seen in hunt round 5 (2026-10-23): `onConnect` gets
      `{ id, role, expiresAt }`, the other hooks `{ id, role }`; aiol counts
      `return [s.a] = v` as a read. (A malformed `resolveUser` user is said and
      refused since: `src/server/server-auth.ts` `_userShapeFault`.) Fixed
      2026-10-24 (R9: B7 every hook gets `expiresAt`; B12 aiol destructure).

- [x] Flake, not reproduced (2026-10-22, 14 shards squeezed onto 4 cores):
      `tests/am-replay-version-stamp.test.ts` — `cmdReplay` hit `Deno.exit(1)`
      after a BUDGET_REDUCE (21 ms) on the replayed `w:add`, and the next test
      in the file inherited the exit code. 0 of 12 under 6 busy loops on the
      same 4 cores. Next time: stub `Deno.exit` in that test to print which exit
      fired and the reply that caused it. Done 2026-10-24 (R9 B16):
      tests/am-capture-helper.ts stubs `Deno.exit` and names the reply.

- [x] `am restore` of a `dbPath` app killed between staging and the swap leaves
      `<dbPath>.am-restore-<stamp>/` that nothing sweeps or names (the `data/`
      side has `markIncomplete`; this side has none). And a refusal for an
      unwritable target may already have made its parent folders. Found
      2026-10-21 (hunt round 2). Fixed 2026-10-24 (R9 B8,
      src/am/am-cmd-data.ts).

- [x] `am start --app=<id no app has>` in a project of COMPONENTS still starts
      the default entry under that id (a second lock, a `--fresh` home named
      after it). A single-entry project refuses it since hunt round 1; for
      components the id the default entry runs as is the runtime's rule, which
      am would have to copy. Found 2026-10-21, pre-existing. Fixed 2026-10-24
      (R9 B9, src/am/am-cmd-start.ts).

- [x] Boot: an Error built under a call site deep in one long function costs in
      step with that depth — V8 scans each frame's position table up to its call
      site; `Error.stackTraceLimit` does not change it (measured 2026-10-19: 2
      µs → 12 → 58 → 237 µs for a 10 / 1k / 5k / 20k-statement function on the
      stack). Done after 1.0.21: `_runPhases`' long blocks and long calls,
      `_runAsApp`'s body and `setupTransportInner`'s `createServer` call are
      functions of their own — a boot's missing-path NotFound went ~72 → ~25 µs
      (12 per boot). Measured 2026-10-20 (examples/counter, dev; a NotFound
      built at the spot): only a function's OWN statements before the site count
      — nested function declarations cost nothing, so moving the phase functions
      out gains nothing. `_runPhases`: 7 µs at its top → 33 µs at its end (~650
      lines of small top-level statements, none over 34 lines); its sync
      NotFounds: `pendingConfirmer` +26 µs, `_warnPinDrift` +11,
      `recoverInterruptedBuild` +7 — ~45 µs a boot. `createServer`: 7 → 10 µs at
      the watcher start (6 NotFounds, dev only, ≤ 19 µs). `startLifecycle`:
      nothing measurable. Left is regrouping many small statements that bind
      what later ones use — not mechanical. Decided 2026-10-24: stays. ~45 µs a
      boot is 0.6 % of the 7 ms library-mode bench boot and far less of a real
      one; the fix is reordering ~650 lines of bindings by hand, a regression
      risk for no visible gain.
- [x] Electron zero-port (IPC) page watchdog (main-process watchdog: decided,
      §3): proven on the Android WebView and by fake-socket tests, not in a
      desktop browser with a black-holed socket; the 20-beat ceiling is
      unit-tested only. Done 2026-10-24 (R9-hw):
      tests/silent-socket-chromium.test.ts — a relay that stops carrying bytes,
      Linux Chromium and Windows Edge; a full black hole ends at the 20-beat
      ceiling (~22 s), by design.
- [x] Discovery: the real-socket test assumes a machine hears its own broadcast
      (true on Linux; not run elsewhere). Done 2026-10-24 (R9-hw): 8/8 on
      Windows and on macOS 14 (attached and detached); the sweep cases run off
      macOS only (tests/discovery-one-machine.test.ts).
- [x] `am start` cannot tell "Deno still fetching" from "fetched, app silent"
      (it reads the last log line). A local-socket listener re-created on the
      same path right after `shutdown()` in one process was unreachable for 10 s
      once (test only, not traced). Done 2026-10-24: B10 (R9,
      src/am/am-cmd-start.ts); the socket: a client that cannot connect logs the
      path's state per dial and warns after 5 s (`UNREACHABLE_SAY_MS`,
      tests/cli-uds-unreachable-says-why.test.ts) — the next sighting says why.
- [x] Android lane: 15/15 on API 35 and API 36, twice each (2026-10-12, load
      11–35). Proof recorded 2026-10-27: the emulator (API 35, 20 steps) and,
      for the first time, the phone (Saga, API 34, 20 steps).
- [ ] WebKit lane (`ios route` proof row, never recorded): green 3/3 before; on
      2026-10-27 Playwright's WebKit 2215 would not start here — the system
      lacks `libavif.so.16` and `libjxl.so.0.8`
      (`sudo npx playwright install-deps webkit`, needs the owner).
- [x] Windows full suite 2026-10-27 (1.0.26 candidate), seen once, green 3/3
      alone: `e2e-vitals-clients` — 130 ms after `running`, the app logged "stop
      requested over the control API (takeover by a new launch)" and no second
      launch of its unique appId ever logged. A takeover now carries the asker's
      pid and module (`X-Aio-Stop-From`, said in app.log) and the asker logs it
      too — the next sighting names who. Same run, fixed: the slow-reader test
      waited a fixed 7 s that Windows' loopback buffers absorb (now waits for
      the server's close line); `amui-manager`'s start test left its child alive
      when the start read as failed, and the refused cleanup hid the failure.
- [x] Under the mutation gate's load (4 workers, 45 min)
      `tests/test-shards-leftover.test.ts` was red unmutated once and green
      alone (its planted suite was not green); it now prints the shard log and
      stderr, so the next sighting says why. Instrumented; not seen since —
      nothing to fix until it is.
- [x] Linux, seen once (full release check 2026-10-14, loaded box), not
      reproduced 0/42 (12 alone, 30 under 10-way load):
      `shutdown-signal-says-why-e2e` SIGHUP — app.log had a `stopped uptime=`
      line ABOVE the `SIGHUP received` one, outside the 2000-char tail the
      message showed. The message now prints every log file in full; the next
      sighting says whether it was a second boot (a dev restart) or a log order.
      Instrumented; not seen since.
- [x] Windows VM under suite load (4 cores), alone-green ×3: `retained-bytes`'s
      timing ratio (estimate ×20 < `JSON.stringify`). Updates: creation-time
      tunnelling may also touch
      `record(previous, …, { is: identity(current), moving })` in
      `updates-apply.ts` (folders did not tunnel when measured). Done 2026-10-24
      (R9-hw, w11pro): `retained-bytes` takes the fastest of 7 interleaved runs
      (12/12 under load); tunnelling measured — a folder keeps its own creation
      time, the record is right.
- [x] Tests: the chaos fuzz's draws depend on timer order (a `FUZZ_SEED` replay
      is not exact under load); `auth-db-busy-timeout`'s measured unit is not
      confirmed at macOS background priority; own-HOME for test browsers is
      Linux only. Done 2026-10-24 (R9): FakeTime (B19); auth-db-busy 5/5 under
      `taskpolicy -b`; own-HOME measured on Windows (`browserHomeEnv`) and macOS
      (said once).
- [x] Windows stub: a cut-short download now says "this download is incomplete,
      download it again" (rebuilt and re-pinned 2026-10-20); not yet seen on
      w11pro — open a truncated `.exe` there. Seen 2026-10-24 (R9-hw): "this
      download is incomplete, download it again (no AIOSFX02 trailer…)".
- [x] Windows: no ledger row for the stub's Rust (a `cargo test` row made the
      real checkout reuse the mutant's binary); the first `am state` after a
      1.0.19 app boots timed out once (8 s, fixture without `node_modules`). The
      stub's message box for a shortcut it cannot add was never seen. Closed
      2026-10-24 (R9-hw): the box seen on w11pro; the first-run stall was the
      never-run exe's spawn (B13, `firstRunVerdict`); the stub is guarded by the
      rebuild-compare test (tests/build-windows-sfx-stub.test.ts) — a cargo
      mutation row reused the mutant's binary, so it stays out.
- [x] macOS: Spotlight lists every kept version of an installed app (`.noindex`
      + `mdimport` are in `src/server/updates-apply.ts`; verify on the Mac);
      `pruneVersions` keeps the running version since (`previous`,
      `src/server/install-record.ts`). Full runs on the Mac keep their ssh
      session open: a detached job cannot send LAN broadcasts there. Done
      2026-10-24 (R9-hw, macOS 14): only the current copy is listed (84 ms); the
      broadcast refusal is macOS 15+ Local Network privacy, said loudly.
- [x] Page size: message prose is a fifth of the download; codes would need a
      source convention at ~300 sites — v2 §68.
- [x] Refusals: every harness refusal carries a stable `code` (table in
      docs/debugging/errors.md, pinned by tests/harness-refusal-codes.test.ts).
      Open: the one-line summary HEAD — prepending a line changes each message's
      first line, which an app's test may match; most first lines already are
      the summary, `DEAD_BOOT`'s is one long line (field report). Done
      2026-10-24 (R9 F12): `errorSummary(err)` beside `errorCode` — the message
      is untouched.
- [x] Upgrade test breakage: the shapes that go red are a list in
      `docs/upgrade/README.md`; no machine-readable index or
      `am migrate --tests` (field report). Built 2026-10-24 (R9 F15):
      `am migrate --tests` (src/am/am-test-breakage.ts).

- [ ] Android, from the real-phone round (Saga, Android 14, 2026-10-13):
  - A font-scale or display-size change reloads the page (committed state kept,
    typed text lost). `fontScale|density` in `configChanges` might stop the
    WebView picking up the new scale — measure first.
  - Not done on the phone (battery at 2 %, the port charges at 900 mA): the
    whole lane with the three new steps (they passed there alone, and 17/17 on
    the API 35 emulator), share link and TLS over real Wi-Fi, split screen,
    picking a real file, keyboard insets on Android 15+. New in 1.0.21, never on
    a phone: a `blob:` export saved into Downloads, a download from a pinned
    self-signed server, the dev overlay on Home for 90 s (a hidden page is no
    longer `frozen`), `strictPin` refusals on the client APK.
- [x] Windows: `Deno.Command.spawn()` of a program that has never run stops the
      app's event loop while the system checks the file — 1–11 s measured (2–5
      ms the second time). An app that starts its window answers nothing
      meanwhile: `am state` got "accepted the connection but never answered
      (waited 8000ms)". Once per install or update for a real app. Two ways out,
      both measured or sized, the owner picks: (a) create the exe once SUSPENDED
      on a pool thread and end it, then spawn (0 of 80 after; the next spawn 3–6
      ms) — the patch is kept as `untracked/round3/first-run-verdict.patch`, but
      "create suspended" is a shape security tools watch; (b) do the real spawn
      in a Worker and proxy pid/status/stderr/kill — larger. The other `spawn()`
      sites (`spawn.ts`, `updates-apply.ts`, `updates-check.ts`,
      `open-external.ts`, `app-version.ts`, `dev-restart.ts`) pause the same
      way. Done 2026-10-24 (R9-hw B13): option (a), `firstRunVerdict`
      (src/server/no-console.ts) — 10/10 measured on w11pro; the other sites
      start programs that already ran.
- [x] Windows Defender (signatures of 2026-10-12): a compiled binary that
      carries `esbuild.exe` whole in its data was refused at start as
      Trojan:Win32/Cloxer in 15 of 20 builds — a CLOUD verdict. What the build
      ships leaves esbuild out and was never flagged (cli 0/5, server 0/3);
      `build.keepPackages: ["esbuild"]` is warned at build since 1.0.21. Open:
      the Electron-target server exe was not measured. Measured 2026-10-24
      (R9-hw): 0/6 detections. A code-signing certificate is §5.

- [x] Field wish (network, 2026-10-17), deferred: `ZoomPan` for `aio/ui` (wheel
      zoom at cursor, drag pan, fit). Built 2026-10-24 (R9 F1):
      src/ui/zoom-pan.ts.

- [x] Web target: an unchanged asset-mount file is no longer downloaded per
      deploy (2026-10-24, design reviewed first). The install copies it from the
      replaced build's cache when the STORED bytes hash to the new digest — no
      fill, adopt, markers or shared cache (what the 4 reverted rounds of
      2026-10-18 each broke); the fetch handler is unchanged; activate drops
      only caches made before its own (creation order, measured across restarts
      in Chromium and WebKitGTK). Cap 16 MiB (two 60 MB in-memory copies: WebKit
      web process ~620 MB). Not run on the iPad: not attached to the Mac on
      2026-10-24.

- [x] Windows suite, seen 2 of 4 full runs (2026-10-19), never alone: the first
      test of `tests/updates-patch.test.ts` fails "An async call to left was
      started before the test, but completed during the test" — an op an EARLIER
      file in the shard left running (that file has sanitizers off). 13 targeted
      runs green; the op name `left` is not one aio or Deno's sources were seen
      to use. Next time: `--trace-leaks` on the whole shard. Run 2026-10-24
      (R9-hw): every `updates-*` file in one process with `--trace-leaks`, 341/0
      twice — not reproduced.
- [x] Windows, over SSH only (2026-10-19, once): `lock-zombie-verdict`'s
      `--takeover (production)` case hung 8+ min with A (`--prod`) and the
      lock-path `deno eval` both alive; 3 reruns over SSH and every scheduled-
      task run green. 2026-10-24 (R9-hw): 5/5 over SSH; a hang now ends at the
      test's own timeout with its message.

### Before the release

- [x] One full `check:release` green end to end on Linux (2026-10-27, at
      e65ca91b7; the GPU-lab gate SKIPPED — the lab is down, its `up` needs
      sudo); the full suite on the Windows VM (14956 passed, 0 failed) and the
      macOS 14 VM (15160 passed, 0 failed) at the release code; the stub rebuilt
      byte-identical.
- [x] Record the proof rows (2026-10-27): windows native suite, macos native
      suite, wine, android emulator and device, cli, web. They read STALE until
      the tag contains them. Not recordable here: `ios route` (above),
      `windows (real hardware)` (a real laptop), the 72 h soak.
- [ ] Real OS, new after 1.0.23 (Linux, the w11pro VM, the Mac): the run-time
      splash `show: () => "firstStart"` shows no start splash on a later start
      and still shows the download splash in a throwaway HOME; `hue` recolours
      the packaged icons; `<Browser httpReferrer>` plays a YouTube embed; WebGL2
      on am's nested display.
- [ ] Real OS, new in 1.0.21 (Linux, the w11pro VM, the Mac):
  - `electronRuntime: "online"`: first start downloads into the store with the
    progress window (Cancel, Retry/Quit offline), a second app starts from it
    with nothing shown, an update that changes Electron fetches it before the
    swap, `am prune` keeps it; macOS: the window clone signs and opens.
  - The window profile's one-time move into `~/.<appId>/electron/` from a 1.0.20
    install (signed-in state and window size kept).
  - Windows: delete a listed file in a one-click install, double-click → it is
    extracted again (`.aio-sfx-files`); the todo §5 one-click steps 1–4 on the
    rebuilt stub; the win-pipe `NtReadFile`/`NtWriteFile` path under the full
    suite.
  - macOS: `run.sh` waits (`open -W`), an app that dies at once fails with its
    log, `AIO_APPLICATIONS_LINK=1` shows in Launchpad and `am remove` deletes
    it.

## 5. Needs a human

- The Windows icon (1.0.20): the downloaded one-click `.exe` shows the app's
  icon in Explorer, the Downloads folder and on the desktop; the Start-menu
  shortcut shows it too. Proven through the shell's API on the VM, never looked
  at by a person.

- Windows one-click `.exe`, real desktop session (proof rows `app-on-real`):
  1. First open: "Installing <name>…", a moving bar, no Cancel; it closes and
     the app window follows — content, not white. Start menu: one shortcut.
  2. Second open: no progress window. Two fast double-clicks on a fresh install:
     one progress window, one app.
  3. App running + another version's `.exe`: "… is running … Nothing was
     changed". Close it, open the newer `.exe`: new version, one shortcut. Then
     the older `.exe`: the newer app opens.
  4. Delete the download while the app runs: allowed. A truncated `.exe`: a
     message box with the reason. Note what SmartScreen / Defender show.
  5. Terminal: `am upgrade <name>` (app closed) opens no window and prints
     `installed <v> … (the app was not started)`; `run.ps1` returns once the
     window is up, `$LASTEXITCODE` 0.
  6. Sign an `.exe` with the real certificate, `run.ps1 -NoRun`: one install
     under `aio-sfx\`, none under `Programs\`.
  7. A real app updating itself from the `.exe`; Bluetooth/USB/serial pickers.
- macOS: press each "Move to Applications" button once on a Mac. Then a real
  download: Safari's allow-downloads click, Open Anyway (`spctl` rejects the
  ad-hoc app from a quarantined image), then the offer; the DMG double-click.
  The `aio-macos` desktop may still show a Safari sheet or a "control Safari"
  prompt. `sudo safaridriver --enable` there, once.
- iPad, 10 minutes, same Wi-Fi (`deno task build --targets=web`, serve
  `dist/<name>-web/`; server steps: `--expose --no-tls --client=server-only`):
  1. Note the iPadOS version. Open the URL in Safari: themed app, no blank page,
     no sideways scroll (below 15.4: "the browser engine is too old").
  2. Tap + three times, reload: 3. Rotate: layout follows, count stays. Tap a
     text field: no zoom. Switch to Dark: the page follows.
  3. Share → Add to Home Screen → open: no Safari bars, nothing under the status
     bar, count 3. (https only) Airplane mode: still renders, + gives 4.
  4. Open the server's share link, tap +. Home for 60 s, return: reconnects by
     itself, count current. Wi-Fi off, tap +, Wi-Fi on: "Reconnecting…" clears
     and the tap arrives. Done 2026-10-12 on an iPad mini 5, iPadOS 26.7.1,
     Safari, share link to a dev server: the page opens, taps reach the server
     (count 3), no client error. Not done: reload, rotate, Dark, Home Screen,
     leave and return, Wi-Fi off and on. With a USB cable to the Mac (trust
     once, Settings → Safari → Advanced → Remote Automation) `safaridriver` can
     drive most of these.
- Android phone: USB debugging on, accept the prompt, then
  `AIO_ANDROID_SERIAL=<serial> AIO_PROOF_RECORD=1 deno task test:android` (never
  run on hardware). Play upload needs the owner's keystore.
- Xcode: download `Xcode_16.2.xip` (Apple ID) for the macOS 14 VM, plus the iOS
  simulator runtime (`xcodebuild -downloadPlatform iOS`). The first build must
  check what was written by reading only (2026-10-12): `ViewController.swift`'s
  load-failure handling (`#unreachable`, `#keyed`) compiles and `loadFileURL`
  keeps the fragment; the iOS connect page offers the share link only. Then ATS,
  icon alpha, no shared scheme, no UIScene.
- Done 2026-10-13 on a real phone (Saga, Android 14, WebView 141):
  `test:android` 15/15 twice; the run now takes its client APK and its
  `adb reverse` rule back off a phone. Record the `android (device)` row on the
  release commit while the phone is attached.
- An Android 10 phone proves the floor (`minSdk` 29 since 1.0.20; a bare
  emulator image's WebView is older than the 98 the bundle needs, so no emulator
  can); any real phone proves hardware and `android.colorScheme`. One level
  each, the owner's: Android 10, iOS / iPadOS 15.4 (where `structuredClone` and
  `Object.hasOwn` arrived). An iPad run counts for the engine, not for the notch
  or a phone-sized keyboard.
- A Developer ID (Apple Developer Program, Team ID; a "Developer ID Application"
  certificate in the signing Mac's keychain; notary credentials via
  `xcrun notarytool store-credentials aio`). aio signs ad-hoc only
  (`src/build/dmg.ts` `codesignScript`); the by-hand steps are
  `codesign
  --force --options runtime --timestamp -s "Developer ID Application: …"`,
  `notarytool submit --wait`, `stapler staple`, then re-make the `.app.tar.gz`
  and `.dmg`. Unproven here: no certificate. Authenticode for the Windows `.exe`
  likewise.
- File two Deno issues (needs the account): a close for cause can lose its code
  to an unread frame (`_closeAfterRead` narrows it; the reconnect's 401 ends it
  right); `node:dgram` reports EHOSTUNREACH and EPERM as `UNKNOWN` (a VPN
  firewall's refused multicast send reads `send UNKNOWN`; Node says EPERM).
- File the Immer issue (needs the account): `shallowCopy` uses `slice`, V8's
  slow path on a frozen array. Text and a repro that ran are ready (round-3
  notes, `immer-issue.md`).
- The Windows VM holds about 14 GB this project's tests made (`C:\aio-test`, lab
  folders, ~150 test profiles, two scheduled tasks `\fixD-*`); the list is in
  the round-3 notes. Nothing is deleted without the owner's yes. Same for
  `~/.cache/aio/tools/windows-sfx-stub-target` here (an old shared cargo cache,
  unused since the cache is keyed per checkout).
- This workstation: (verify) remove the test-made profiles in `~/.config`
  (`deno task check:home-clean --list`; also `Electron`, `ipc-test`,
  `reload-cfg-e2e`, `route-e2e`, `aio-csp-probe`, `aio-android-e2e@…`);
  `git worktree prune` for two entries under `/tmp/run-sh-e2e-*`.
- Still owed: the 72-hour soak; an off-box remote report. `install.sh` against a
  repo committed under `umask 077` names the cause; it cannot fix it.

## 6. Measured facts worth keeping

- A one-row change costs O(whole state), not persistence. Median per toggle
  (2026-10-10, one core): 1k rows 0.07 ms core / 0.35 ms dev; 10k 0.40 / 0.72;
  50k 2.0 / 3.0 (dev was 19.4 before the state-diff line stopped serializing the
  value). Four fifths of the core is Immer: `slice()` on a frozen 50k array 0.96
  ms, unfrozen 0.095, `[].concat(x)` 0.107, spread 0.018 (fills holes).
  `s.items = tenThousandFreshRows` spends ~29 ms in finalize. Immer 11.1.21 is
  slower on this shape. `fixKeyOrder` is 13%.
- Sync op under `synchronous = FULL`: two fsyncs, `op-door-full` p10 ~8.9 ms;
  one fsync measured ~5.6 ms and was rolled back (v2).
- Standalone/Android per-dispatch fsync at 1.08 MB state: 0.710 ms/key, 35.9×
  the debounced path.
- Page (2026-10-12): 223.2 KB raw / 82.6 gz / 79.1 served; its 317 messages 41.5
  / 15.6 KB; codes would save at most 15.9 KB gz (19.3%) against a 16.7 KB gz
  table, and 288 of the 317 reach their sink through a helper.
- A socket in airplane mode: one on wifi is destroyed (close in 0.5–2.3 s); one
  on mobile data keeps existing with no route and never closes. Android WebView
  writes `localStorage` to disk about a second late.
- A limited broadcast (255.255.255.255) leaves by ONE interface — the VPN's when
  one is up. macOS: a detached job whose login session ended cannot send to the
  LAN at all (EHOSTUNREACH).
- An import-map value pointing into a folder with a JSR-package `deno.json`
  makes Deno 2.9.7 resolve that package's bare deps through its own map
  (relative values, run and compile; not an absolute or `file:` value under
  `deno compile`).
- Binary: 6.7 MB embedded in ~107 MB (counter); `.d.ts` is 1.1% of a 132 MB
  binary. One-click `.exe` 133.5 MB against a 171 MB zip.
- Update patch between two 104.6 MB binaries one commit apart: 10.7 KB, 27 s to
  make, 0.1 s and ~210 MB to apply. Deno's `node:zlib` ignores a zstd
  `dictionary`; `systemMemoryInfo().available` is 0 on Windows.
- Windows: `%APPDATA%` alone does not move Electron's `userData`,
  `%USERPROFILE%` does. A lock held share `None` for `Read` is still readable.
  Named pipe: `GetOverlappedResult(bWait=FALSE)` ignores its handle; the FFI
  pool is exactly 32; reopen if `drain` ever READS through its handle.
- macOS background QoS stretches sleeps ~3.5× (SQLite's 1 s busy wait took 3517
  ms).
- Android: a kill 122 ms after a change lost it before the native store; now
  survives at 52 ms. WebView floor 98, Safari/iPadOS floor 15.4.
- Controls: a handler-less input costs 0.29 ms per 1000 (was 0.05) since the
  decider reads the live value.
- A one-file `deno run` build (2 MB) does not boot: the SQLite worker file and
  the page bundle are not inside it. x509 alternatives refused: `@peculiar/x509`
  = 19 packages / 2.06 MB; `node-forge` has no ECDSA signing. Deleting
  Electron's `default_app.asar` breaks it silently.

## 7. Known gap: the harness cannot cross a transport boundary

(The project instructions point here.) `testUI`/`testCell`/`bootCells` run
dev-strict but in-process. Closed so far, each by a DIFFERENTIAL (same scenario
in-process and over the real hop, identical state required):

- method payloads + returns over a real WebSocket —
  `tests/transport-differential.test.ts`
- worker-cell parity — `tests/worker-parity.test.ts`
- sync-method replay in real Chromium —
  `tests/transport-differential-browser.test.ts`
- `testUI` client calls, thrown errors, `serverFn` and `useAio().send` cross the
  action wire — `tests/wire-harness-differential.test.tsx`. For errors,
  `serverFn` and `send` this is opt-in (`TestUIOptions.wire.strict` /
  `AIO_TEST_WIRE=strict`; new scaffolds and aio's own suite are strict); the
  default is the 1.0.19 harness plus one stderr line per kind.

- a login: form → server → cookie → reload → sign-out in one test —
  `tests/auth-login-joined.test.tsx` (`testPageFetch`).

- the page's socket after a login: the cell state that socket delivers —
  `tests/auth-login-socket-view.test.tsx` (2026-10-24).
