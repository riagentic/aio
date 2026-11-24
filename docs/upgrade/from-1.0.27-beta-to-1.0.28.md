# Upgrading from 1.0.27-beta to 1.0.28

Nothing is removed or renamed, and no default moves. `mod.ts` and the
`deno.json` exports are unchanged. An app upgrades with no edit by hand; the
lines below say what a few apps (and more tests) may notice.

1.0.28 is the final release: the beta line ends here, and aio moves to
maintenance — plain `1.0.N` releases with fixes and platform upkeep
([support](../basics/support.md)).

```sh
am pin v1.0.28
am fix
```

`am fix` also moves the app's `"electron"` import to `npm:electron@44.11.5` and
installs that runtime.

## Can refuse or warn what worked before

- **`aio/db`**: a plain object FIRST among positional params
  (`execute(sql, [{}, 5])`) is refused — it was bound as a named-parameter bag
  and shifted every value one column. A statement that names a parameter keeps
  the bag-then-`?` form.
- **Tuning blocks are checked at boot.** A misspelled key (did-you-mean) or a
  number aio cannot act on in `circuitBreaker`, `dispatchStorm`, `budgets`,
  `perfBudget` (each `perfBudget.methods` entry too) or `renderBudget` is
  warned; nothing that booted before is refused. A `dispatchStorm.rate` that is
  not a positive number (`"200/s"`, `0`) now runs the guard at its default 200 —
  it used to turn the guard off, or drop every dispatch. A fractional `sustain`
  is warned and read as its ceiling, as before.
- **A cell `version` that is not an integer** (`"2.0.0"`) is warned. It still
  never runs `onMigrate`.
- **App and instance names** ending in `.` or a space are refused on Windows;
  elsewhere they run as before, with a warning.
- **`am create`** refuses a name whose slug is a reserved home (`kube_` →
  `kube`), and reports a first commit that `gpgsign` or a hook refused.
- **SSR**: a `<style>` or `<script>` inside `<noscript>` that holds `</noscript`
  throws in dev and is escaped in production — with scripting on, it ended the
  noscript and shipped the rest as live markup.
- **`updates.dismiss()`** during a download throws and changes nothing (it
  recorded the version being installed as dismissed).
- **`aio ship`** and the update applier refuse a release whose binary reports
  another version than the one signed.
- **Standalone web apps** (several tabs on one `localStorage`): a change that a
  newer save from another tab makes moot is dropped with an error naming it; a
  tab on an older build refuses to write over a newer build's save and says to
  reload.
- **Android**: an app's own `MainActivity.kt` that still overrides
  `onBackPressed` is warned, and opted out of predictive back on the generated
  manifest.
- **Mobile**: a second camera request while one is open is denied instead of
  hanging.

## Behaviour you may notice

- **Android targets API 36** (compileSdk/targetSdk 36, AGP 8.13.2): rebuild the
  APK to ship to Google Play, which refuses updates below 36 since 2026-08-31.
  Back goes through an `OnBackPressedCallback` that asks the page first, as
  `onBackPressed` did.
- **Electron 44.11.5** (was 44.9.3).
- **The browser's offline queue moves to IndexedDB.** Nothing to do: the first
  page load imports what the old queue held, and tabs of the old build keep
  working beside new ones during a deploy. A call that throws on the page's own
  view is refused before it is queued, so it is never sent. Where IndexedDB is
  unavailable the old browser-storage queue runs and the console says so once.
  One narrow case changes: a change queued by the old build on a device whose
  clock is more than the server's tombstone window behind is reported through
  `onDrop` (`stale-beyond-retention`) instead of being made again with a
  corrected stamp — making it again from two builds at once could apply it
  twice. Changes made after the upgrade are made again as before.
- **The server remembers refused changes** in its sync store (a new table, swept
  by each cell's window): a change it refused is refused again with the same
  reason after a restart or deploy, never applied.
- **`onDrop` has a new reason, `"expired"`:** a queued change a tab can no
  longer confirm as still wanted (it was away longer than the queue keeps its
  record, or the queue was crowded). It is not resent. A `switch` over every
  reason with a `never` check needs this case.
- **Peer cells in standalone** (APK, PWA, in-process harnesses): a getter or
  selector of another cell read in the same dispatch drain answers the store's
  current value, as on the server — it answered the value from before the drain.
- **Standalone tabs adopt each other's saves** through the boot restore path
  (migrations included), keeping their own non-persisted state; `onRestore` sees
  the adopted data. Each tab used to overwrite the other's changes.
- **`onMigrate` does not run over a new cell's defaults.** A cell added to an
  existing install starts at its declared defaults, stamped at its version — the
  same state a fresh install gets.
- **Text merge** never splices two edits of one line when one side added a line
  break (it spliced them and reported no conflict). **Client sync**: no
  `onConflict` for the user's own queued edits, and no rejection reported for an
  op another tab handled.
- **Sync**: a set merge applied in another order no longer warns "replaces the
  whole value".
- **`aio/db` live queries** refresh at an app-opened `COMMIT`/`ROLLBACK`; an
  outermost `RELEASE` ends the savepoint transaction (later ones no longer
  refresh again).
- **Call order**: a cell method call keeps its place ahead of a later `serverFn`
  call or core `send`, live and on offline replay (it went out after them).
- **Schedules**: a static `<cell>:x` schedule survives its cell's disable +
  enable (it was lost for good).
- **`app.close()` waits for async `own` disposers** — server, standalone and
  worker cells; a worker cuts one off at its close deadline and warns, naming
  the cell.
- **Transactional methods return their own writes.** A worker cell or blocking
  task that exits on its own fails its callers by name; a crash during a
  worker's close no longer stalls shutdown.
- **Recovery**: integrity recovery never prunes the copy it just quarantined; a
  failed legacy Deno.Kv migration is retried by the next boot, its rows winning
  over the defaults written meanwhile (a row the app changed since is kept,
  warned, and then nothing is copied).
- **SSR and hydration**: `<`/`>` are escaped in attribute values; hydration
  keeps the server page around a `<noscript>` with element children (it
  re-rendered and lost early input); an SSR page's `useHead` title is released
  on client navigation; state set during render is rendered on the server (25
  passes at most, as on the client), and hydration adopts that markup in one
  pass.
- **React compat** (`aio/air/compat`, checked against React 19): a no-deps
  `useEffect` runs after the commit; the `useState` setter is stable and
  compares with `Object.is`; state set during render is rendered (with React's
  "too many re-renders" guard); a callback ref's returned cleanup runs;
  `useEffect` survives deps changing shape; a `useEffect` whose cleanup throws
  still re-runs, and when the run throws too both errors arrive as one
  `AggregateError`; only a returned function is a cleanup (an async effect's
  Promise is ignored); island JSX props reach the React component.
- **`TransitionGroup`** FLIP keeps each element's own transform across two
  reorders in one frame.
- **Kit**: Modal traps Tab by tab stop (a radio group, an open Menu) and opens
  on a radio group's checked radio; Field rewires a passed-through control every
  render (`aria-describedby`, `aria-invalid`); a disabled active tab is not the
  tab stop; an empty Pagination does nothing.
- **Builds**: an AppImage is built with a pinned, hash-checked AppImage runtime
  (downloaded once per machine, like appimagetool); a cached bundle re-applies
  the server-only gate, and a bundle built by another framework checkout is not
  reused.
- **Updates**: a release whose binary reports another version is not offered
  again in a loop — it is remembered by digest and answered "current" with the
  reason (warned once). A persistence-schema bump takes a backup first; an app
  with no store (`persist: false`) migrates nothing and takes no backup, while a
  `--no-persist` run still judges the state.db on disk. A digest record that
  claims a folder or APK install IS a newer release is not trusted (a build put
  back by hand is offered that release again). An app id shaped like a version
  (`2048`) is not read as the version from `--version`.
- **PWA**: offline navigation never gets a redirected response (hosts that
  redirect `/index.html` to `/` left the installed app dead offline); after a
  deploy an open tab keeps its own build's files (the previous build's cache
  serves misses; navigations take the new build).
- **Electron**: the one-time profile move takes only an aio window's profile; a
  profile in the old place with no aio mark stays, and the first window start
  names it and how to move it.
- **Discovery**: an exposed app bound to loopback is not advertised; the
  Electron client ignores a malformed LAN reply; the CLI client masks the
  share-link token in its refusals.
- **Mobile**: a title that spells a template token no longer breaks the manifest
  or warns; the dev URL is written as an escaped Kotlin literal; the connect
  page accepts `Https://`; the iOS client names an untrusted certificate; a
  subframe navigation stays in its frame.
- **Windows/macOS**: the file dialog opens a drive root and a forward-slash
  path; one lock scope per apps root whatever its case.
- **Logs**: the crash handler's line reaches `app.log` before the process dies
  (`am status` no longer reads a crash as a kill); `client.log` write loss is
  counted, and its recovery said.
- **Auth**: a reset refused for its new password keeps the one-shot reset token.
- **`aio/cli`**: text width is measured per grapheme cluster (an emoji, a ZWJ
  family, a flag: 2 cells; a spacing mark: its own cell); a table row stays one
  line; a throwing `watch()` frame restores the terminal; `progress().tick(-k)`
  no longer throws; `feedback.dismiss()` clears the error.
- **Tools**: `am create` fits an older `--aio-version`'s scaffold keys and a
  digit-leading name's Android id; `install.sh` checks `am` in a genuinely new
  shell; `am pin` replaces the pin wherever it stands in `deno.json`;
  `aiol --safe-fix` rewrites only the app's own argv and only property keys;
  amui loads from `jsr:` and creates apps from there.

## Tests that can go red

The app keeps running; the harness got stricter.

- **A method call after a `testCell` finished** is refused: `testCell` restores
  the methods it rebinds, so a later unbooted call no longer resolves against
  the finished runtime (an order-dependent green).
- **`testUI` refuses a click on a `pointer-events: none` element** — the usual
  "looks disabled" button. Assert that it cannot be clicked instead.
- **`testPageFetch` keeps cookies like a browser**: a `Set-Cookie` on a redirect
  hop is kept, a cookie cleared with `Max-Age<0` or a past `Expires` is gone,
  and a `Path=/admin` cookie is sent only under `/admin`.
- **`present()` / `absent()` honour CSS-hidden components**: a component that
  renders `display: none` or `hidden` content is absent — a test waiting for a
  toast the user cannot see now waits.

## Retire

Each of these was a workaround for something 1.0.28 does itself:

- Re-arming a static `<cell>:x` schedule after its cell is disabled and enabled
  (1.0.28).
- Awaiting `own` disposers by hand, or a delay, before `app.close()` (1.0.28).
- Awaiting a cell method before a `serverFn` call or core `send` only to keep
  their order (1.0.28).
- Guarding `onMigrate` against a cell the store never held (1.0.28).
- Deleting the bundle cache after switching framework checkouts or targets
  (1.0.28).
- Escaping `<`/`>` in attribute values for SSR by hand (1.0.28).
- Resetting `document.title` on client navigation after an SSR page used
  `useHead` (1.0.28).
- Turning off a host's `/index.html` → `/` redirect (`cleanUrls`) so an
  installed PWA works offline (1.0.28).
- Copying `state.db` before an update that bumps the persistence schema — the
  updater backs it up (1.0.28).
- Sending a new reset mail after a reset refused for its password (1.0.28).
- Padding emoji or stripping newlines from `table()` cells by hand (1.0.28).
- Following `testPageFetch` redirects by hand to keep a cookie set on the hop
  (1.0.28).
