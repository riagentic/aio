// check:home-clean — the test suite may not write into the developer's HOME.
//
// `_armTestStrict` has sandboxed app directories since alpha70, with the right
// reasoning written next to it ("a harness must not be able to write into the
// user's home — not by design, and not by accident"). It arms on the first
// HARNESS use, which is the hole: a test that scaffolds an app and SPAWNS it
// never touches the harness, and a spawned app resolves its home to
// `~/.<appId>` unless something pins `AIO_APPS_DIR`.
//
// The suite's own task pins it. Running one file — `deno test -A tests/x.test.ts`,
// which is how CLAUDE.md tells you to run one — does not. So every e2e app,
// every scaffolded fixture and every version probe left a directory behind,
// each with a fresh random id so nothing ever collided and nothing was ever
// noticed. 169 of them had accumulated: 107 `.e2e-*`, 51 `.app-*`, 15
// `.ver-probe-*`.
//
// This looks for the shapes those tests produce. It never deletes anything —
// it names what is there and the one command that removes it, because a gate
// that tidies the user's home is a worse idea than the mess.
//
// It also guards the per-user STORES a test can reach through code aio owns —
// above all the framework version store, `~/.local/lib/aio-versions`, which
// every pinned app on the machine runs. MEASURED 2026-09-24: a test wrote a
// mid-development snapshot there under the real release name
// (`v1.0.11-beta`, its `.git` pointing into tests/am-version-pin.test.ts's
// sandbox); two real apps ran it for hours and `am pin` would not replace it.
// Two checks, because one of them needs a baseline:
//
//   - standalone: a store entry whose worktree `.git` points into a TEST root
//     (`~/tmp/aio/…`, `$AIO_TEST_ROOT`, `.aio-test-*`) is a test's, by
//     construction — that is the exact fingerprint of the 10:39 write.
//   - around a run: `--save=<file>` before and `--against=<file>` after (the
//     shard runner does the same in-process) — ANY entry added, changed or
//     removed in a real store fails, named.
//
// Usage: deno run --allow-read --allow-env scripts/check-home-clean.ts
//          [--save=<file> (needs --allow-write) | --against=<file>]
//          [--list — every stray install/profile path, on stdout]
import { basename, dirname, fromFileUrl, join } from "@std/path";
import { sharedElectronRoot } from "../src/electron/shared-runtime.ts";

type Env = Record<string, string | undefined>;

/** A real store's entries: `<dir>/<name>` → {@link entryStamp} (ms). */
export type StoreSnapshot = Record<string, number>;

/** The REAL per-user store directories a test run must not change: the
 *  framework version store (the user's own `AIO_VERSIONS_DIR` when they set
 *  one, and the default) and the canonical install's worktree registry (where
 *  `git worktree add` records each provisioned version). Pure. */
export function realStoreDirs(env: Env): string[] {
  const home = env.HOME ?? env.USERPROFILE;
  const dirs = [
    env.AIO_VERSIONS_DIR,
    home ? join(home, ".local", "lib", "aio-versions") : undefined,
    env.AIO_HOME ? join(env.AIO_HOME, ".git", "worktrees") : undefined,
    home ? join(home, ".local", "lib", "aio", ".git", "worktrees") : undefined,
    // The shared Electron store: a removed runtime is a test that pruned it.
    sharedElectronRoot({
      env: (k) => env[k],
      ...(home ? { home: () => home } : {}),
    }),
  ];
  return [...new Set(dirs.filter((d): d is string => !!d))];
}

/** What says an entry was (re)MADE: a marker file's own mtime; for a
 *  worktree, its link — `<v>/.git` in the store, `<name>/gitdir` in the
 *  install's registry — which only `git worktree add`/`repair` write.
 *
 *  Not the directory's mtime. MEASURED: a real app running from its pinned
 *  store rewrote `<v>/deno.lock` (atomic rename → new dir mtime) in the middle
 *  of a suite run, and every `git status` in a worktree renames its index in
 *  the registry — a gate that fails on the user's own apps working is noise,
 *  and noise gets ignored. -1: the entry vanished between readDir and here. */
function entryStamp(p: string): number {
  for (const f of [join(p, ".git"), join(p, "gitdir")]) {
    try {
      return Deno.lstatSync(f).mtime?.getTime() ?? 0;
    } catch { /* aio-ok: not this kind of entry — try the next */ }
  }
  try {
    const st = Deno.lstatSync(p);
    return st.isDirectory ? 0 : st.mtime?.getTime() ?? 0;
  } catch {
    return -1; // aio-ok: gone mid-scan — the next snapshot reports it removed
  }
}

/** Every entry of `dirs`, with its stamp ({@link entryStamp}). A missing dir has no entries. */
export function snapshotStores(dirs: string[]): StoreSnapshot {
  const snap: StoreSnapshot = {};
  for (const dir of dirs) {
    let names: string[];
    try {
      names = [...Deno.readDirSync(dir)].map((e) => e.name);
    } catch (e) {
      if (e instanceof Deno.errors.NotFound) continue;
      throw e; // unreadable is not "empty" — the gate cannot vouch for it
    }
    for (const n of names) snap[join(dir, n)] = entryStamp(join(dir, n));
  }
  return snap;
}

/** What changed between two snapshots, one line per entry. Pure. */
export function storeChanges(
  before: StoreSnapshot,
  after: StoreSnapshot,
): string[] {
  const out: string[] = [];
  for (const [p, m] of Object.entries(after)) {
    if (!(p in before)) out.push(`added    ${p}`);
    else if (before[p] !== m) out.push(`changed  ${p}`);
  }
  for (const p of Object.keys(before)) {
    if (!(p in after)) out.push(`removed  ${p}`);
  }
  return out.sort();
}

/** The drive roots a Windows run can leak into: a `/`-rooted literal there
 *  resolves against the cwd's drive (`/tmp/x` is `C:\tmp\x`), and a user may
 *  create folders in `C:\`. MEASURED 2026-10-12: tests naming `/tmp/…` and
 *  `/nonexistent/path` left `C:\tmp` and `C:\nonexistent` on the VM. None
 *  elsewhere: a unix `/` is not a user's to write. Pure. */
export function driveRoots(env: Env, cwd: string, os: string): string[] {
  if (os !== "windows") return [];
  const drive = (p: string) => p.match(/^[A-Za-z]:/)?.[0].toUpperCase();
  const roots = [drive(env.SystemDrive ?? ""), drive(cwd)]
    .filter((d): d is string => !!d)
    .map((d) => `${d}\\`);
  return [...new Set(roots)];
}

/** Every `<dir>/<name>` in `dirs` (a missing dir has none). */
export function rootEntries(dirs: string[]): Set<string> {
  const out = new Set<string>();
  for (const dir of dirs) {
    try {
      for (const e of Deno.readDirSync(dir)) out.add(join(dir, e.name));
    } catch (e) {
      if (!(e instanceof Deno.errors.NotFound)) throw e;
    }
  }
  return out;
}

/** What `after` has that `before` did not, sorted. Only additions: the
 *  system's own folders in a drive root change under any run. Pure. */
export function rootAdditions(
  before: Set<string>,
  after: Set<string>,
): string[] {
  return [...after].filter((p) => !before.has(p)).sort();
}

/** Is `gitdir` inside a directory only a TEST makes? Pure. */
export function isTestGitdir(gitdir: string, env: Env): boolean {
  // Compared `/`-spelled: on Windows the home is `C:\\Users\\x` and git writes
  // the gitdir `C:/Users/x/…` — as written, the two never matched.
  const fwd = (p: string) => p.replaceAll("\\", "/").replace(/\/+$/, "");
  const home = fwd(env.HOME ?? env.USERPROFILE ?? "");
  const roots = [
    home ? `${home}/tmp/aio/` : undefined,
    env.AIO_TEST_ROOT ? fwd(env.AIO_TEST_ROOT) + "/" : "",
  ].filter((r): r is string => !!r);
  return roots.some((r) => fwd(gitdir).startsWith(r)) ||
    /[/\\]\.aio-test-[^/\\]*[/\\]/.test(gitdir);
}

/** Version-store entries whose worktree `.git` points into a test root —
 *  `"<entry> → <gitdir>"`. */
export function testMadeVersions(storeDir: string, env: Env): string[] {
  const out: string[] = [];
  let names: string[];
  try {
    names = [...Deno.readDirSync(storeDir)].map((e) => e.name);
  } catch (e) {
    if (e instanceof Deno.errors.NotFound) return out;
    throw e;
  }
  for (const n of names.sort()) {
    let text: string;
    try {
      text = Deno.readTextFileSync(join(storeDir, n, ".git"));
    } catch {
      continue; // aio-ok: not a worktree (a marker file, a plain dir)
    }
    const gitdir = text.match(/^gitdir:\s*(.+?)\s*$/m)?.[1];
    if (gitdir && isTestGitdir(gitdir, env)) {
      out.push(`${join(storeDir, n)} → ${gitdir}`);
    }
  }
  return out;
}

/** The appId shapes this repo's tests generate. Anchored, so a real app called
 *  `apple` or a user's own `~/.appointments` is never matched. */
const TEST_SHAPES: RegExp[] = [
  /^\.app-[0-9a-f]{8}$/, // e2e-app-harness makeApp()
  /^\.e2e-[0-9a-f]{8}$/, // e2e-harness scaffoldApp()
  /^\.ver-probe-[0-9a-f]{8}$/, // app-version-identity
  /^\.aio-test-apps-/, // an older sandbox prefix
  // cell-worker-e2e, worker-parity-e2e, dev-restart-e2e, dev-restart-e2e-unnamed
  /^\.[a-z0-9-]*-e2e(-[a-z0-9]+)?$/,
  /^\.e2e-probe$/,
];

/** A {@link testIdHomes} home that is a stray beyond doubt: a test's literal
 *  appId that SAYS test (`test-app-modes`, left by a bare `deno test`). By
 *  name alone `^\.test-` would also claim a user's `~/.test-results`; this
 *  needs the id in a test AND the aio home files. */
export function isTestNamedIdHome(path: string): boolean {
  return /^\.test-/.test(basename(path));
}

export function isTestStray(name: string): boolean {
  return TEST_SHAPES.some((re) => re.test(name));
}

export function straysIn(names: string[]): string[] {
  return names.filter(isTestStray).sort();
}

/** A random-id test app's name where it is NOT dot-prefixed: an install
 *  (`~/app/app-1a2b3c4d`), its PATH link, its menu entry, its Electron profile.
 *  Only the shapes that carry 8 random hex digits — nobody names a real
 *  program that, and these directories are full of the user's own. */
const INSTALL_SHAPE =
  /^(?:(app|e2e|ver-probe)-[0-9a-f]{8}(-\d+\.\d+(\.\d+)?(-[0-9A-Za-z.]+)?)?(\.desktop)?|app-[0-9a-f]{8}@[0-9a-f]{8})$/;

/** Is `name` a test app's install, link, menu entry or profile? Two shapes
 *  the bare `app-<id>` did not cover, both MEASURED 2026-10-08 with this gate
 *  green: 6 installs named `app-<id>-0.1.0-nogit.<hash>` in `~/app`, each
 *  with its link in `~/.local/bin` (a build's NAME carries its version), and
 *  73 Electron profile directories `app-<id>@<hash>` in `~/.config`. Pure. */
export function isInstallStray(name: string): boolean {
  return INSTALL_SHAPE.test(name);
}

/** The REAL directories an INSTALLED app occupies outside `~/.<appId>` — what
 *  `run.sh` and a launched artifact write, none of which follows
 *  `AIO_APPS_DIR`:
 *
 *  - the install root (`installRoot()`: the user's own `AIO_INSTALL_ROOT`,
 *    `~/app`, `%LOCALAPPDATA%\Programs`) — the program, ~110 MB each;
 *  - `~/.local/bin` — a headless target's PATH link;
 *  - `~/.local/share/applications` — a GUI target's `<name>.desktop`;
 *  - `~/.config` and `~/.cache` (or XDG's) — an Electron artifact's profile,
 *    and the private unpack dir the menu entry makes;
 *  - `~/Library/Application Support` and `%APPDATA%` — that profile on macOS
 *    and Windows.
 *
 *  MEASURED 2026-10-07: `tests/run-sh-e2e.test.ts` ran run.sh with the
 *  developer's HOME — 794 programs in `~/app` (~140 GB, a full disk) and as
 *  many links in `~/.local/bin`, four per `test:onboard`, for seven weeks.
 *  Pure. */
export function installDirs(env: Env): string[] {
  const home = env.HOME ?? env.USERPROFILE;
  const dirs = [
    env.AIO_INSTALL_ROOT,
    home ? join(home, "app") : undefined,
    env.LOCALAPPDATA ? join(env.LOCALAPPDATA, "Programs") : undefined,
    home ? join(home, ".local", "bin") : undefined,
    home ? join(home, ".local", "share", "applications") : undefined,
    // `||`: an EMPTY XDG variable means unset (the spec, and Electron) — with
    // `??` it named no directory at all, and `~/.config` went unwatched.
    env.XDG_CONFIG_HOME || (home ? join(home, ".config") : undefined),
    env.XDG_CACHE_HOME || (home ? join(home, ".cache") : undefined),
    // The same profile where the OS has another parent for it.
    home ? join(home, "Library", "Application Support") : undefined,
    env.APPDATA,
  ];
  return [...new Set(dirs.filter((d): d is string => !!d))];
}

/** Is `dir` an Electron profile no Electron ever opened — nothing in it but
 *  aio's own `aio-main/`, where a launch writes the window's main script?
 *
 *  A real window fills its profile with Chromium's files at once, and a
 *  launch that ends removes an empty one. What stays is a launch whose
 *  "Electron" was a test's stand-in and whose app was killed: MEASURED
 *  2026-10-10, 178 `~/.config/aio-app@<hash>` on one workstation, some with
 *  the main script (it carries the launch URL) still in them, under a name —
 *  the DEFAULT appId — no shape here could claim, because a person's own app
 *  has it too. The content says what the name cannot. */
export function isStubProfile(dir: string): boolean {
  try {
    const names = [...Deno.readDirSync(dir)].map((e) => e.name);
    return names.length === 1 && names[0] === "aio-main";
  } catch {
    return false; // aio-ok: a file, or gone meanwhile — not a profile
  }
}

/** The test-shaped entries of every {@link installDirs} directory, and the
 *  stub profiles ({@link isStubProfile}), as full paths. A missing directory
 *  has none. */
export function installStrays(env: Env): string[] {
  const out: string[] = [];
  for (const dir of installDirs(env)) {
    let names: string[];
    try {
      names = [...Deno.readDirSync(dir)].map((e) => e.name);
    } catch (e) {
      if (e instanceof Deno.errors.NotFound) continue;
      throw e; // unreadable is not "empty" — the gate cannot vouch for it
    }
    for (const n of names.sort()) {
      if (INSTALL_SHAPE.test(n) || isStubProfile(join(dir, n))) {
        out.push(join(dir, n));
      }
    }
  }
  return out;
}

/** Everything test-shaped in the real home, as full paths: the app homes
 *  (`~/.app-1a2b3c4d`) and {@link installStrays}. What the suite runner
 *  compares around a run — an entry that was not there before it is the
 *  run's. Unreadable directories throw, as in {@link installStrays}. */
export function homeStrays(env: Env): string[] {
  const home = env.HOME ?? env.USERPROFILE;
  let names: string[] = [];
  try {
    if (home) names = [...Deno.readDirSync(home)].map((e) => e.name);
  } catch (e) {
    if (!(e instanceof Deno.errors.NotFound)) throw e;
  }
  const shaped = straysIn(names).map((n) => join(home!, n));
  return [
    ...shaped,
    ...testIdHomes(env).filter((p) => !shaped.includes(p)),
    ...installStrays(env),
  ];
}

/** Every literal `appId: "<id>"` in this repo's tests (`tests/**\/*.ts(x)`) —
 *  ids a test app boots under, whatever their shape. A template id
 *  (`${…}`) is no literal and is skipped. Sorted, unique. */
export function testAppIds(
  dir = fromFileUrl(new URL("../tests/", import.meta.url)),
): string[] {
  const ids = new Set<string>();
  for (const e of Deno.readDirSync(dir)) {
    const p = join(dir, e.name);
    if (e.isDirectory) testAppIds(p).forEach((id) => ids.add(id));
    else if (/\.tsx?$/.test(e.name)) {
      for (
        const m of Deno.readTextFileSync(p).matchAll(/appId: "([\w.-]+)"/g)
      ) {
        ids.add(m[1]!);
      }
    }
  }
  return [...ids].sort();
}

/** `~/.<id>` for each {@link testAppIds} id that {@link isAioHome} — a test
 *  app's home left by a run without `AIO_APPS_DIR` (a bare `deno test`) —
 *  by id, not shape. The standalone gate only WARNS on these: a real app
 *  may share a test id (`notes`, `todo`); the runner fails on one a run adds.
 *  Never `~/.aio` (the framework's own dir — its dev CA lives there) nor an
 *  example's (`ex-*`, the examples' titles): a developer runs those for real. */
export function testIdHomes(env: Env): string[] {
  const home = env.HOME ?? env.USERPROFILE;
  if (!home) return [];
  return testAppIds().filter((id) => !/^(?:aio|ex-.+)$/.test(id))
    .map((id) => join(home, `.${id}`)).filter(isAioHome);
}

/** Is `dir` an aio app home — whatever its name? The files only aio's boot
 *  writes there: `data/meta.json`, `logs/app.log`.
 *
 *  The name shapes above see only the ids this repo's harnesses generate.
 *  MEASURED 2026-10-25: 23 more `~/.<x>` homes from hand-run probes and
 *  one-off experiments (`.counter-app`, `.sync-probe`, `.p1a`, …), 1–3 months
 *  old, with the gate green — no shape can claim a name a person picked, but
 *  the content says what the name cannot. */
export function isAioHome(dir: string): boolean {
  for (
    const f of [join(dir, "data", "meta.json"), join(dir, "logs", "app.log")]
  ) {
    try {
      if (Deno.statSync(f).isFile) return true;
    } catch { /* aio-ok: not there — try the next */ }
  }
  return false;
}

/** Every `~/.<x>` that {@link isAioHome} — the user's real apps among them, so
 *  only what a run ADDED means anything (the suite runner compares). */
export function aioHomes(env: Env): string[] {
  const home = env.HOME ?? env.USERPROFILE;
  if (!home) return [];
  let names: string[];
  try {
    names = [...Deno.readDirSync(home)].map((e) => e.name);
  } catch (e) {
    if (e instanceof Deno.errors.NotFound) return [];
    throw e; // unreadable is not "empty" — the gate cannot vouch for it
  }
  return names.filter((n) => n.startsWith(".")).sort()
    .map((n) => join(home, n)).filter(isAioHome);
}

/** The install check. Exit code: 0 clean, 1 dirty. */
function checkInstalls(): number {
  const env = Deno.env.toObject();
  const strays = installStrays(env);
  if (strays.length === 0) return 0;
  console.error(
    `✗ ${strays.length} test INSTALL/PROFILE artefact(s) outside every ` +
      `sandbox — a test installed or launched an app with the real HOME:\n`,
  );
  for (const dir of installDirs(env)) {
    const mine = strays.filter((s) => dirname(s) === dir);
    if (mine.length > 0) {
      console.error(`  ${String(mine.length).padStart(5)} in ${dir}`);
      console.error(`        e.g. ${mine[0]}`);
    }
  }
  console.error(
    `\n  cause: \`run.sh\` installs to \`installRoot()\` — AIO_INSTALL_ROOT, else\n` +
      `  ~/app/<name>/ — and links it from $HOME/.local/bin; a launched Electron\n` +
      `  artifact keeps its profile in ~/.config/<name>. AIO_APPS_DIR moves NONE\n` +
      `  of these. A test that runs run.sh or an installed artifact gives the\n` +
      `  child its own HOME and AIO_INSTALL_ROOT (\`ownHome()\` in\n` +
      `  tests/deno-dir-helper.ts) and removes that directory when it ends; one\n` +
      `  that starts an app with a window (\`--client=electron\`, a stand-in\n` +
      `  Electron included) spreads \`childEnv()\` (tests/e2e-app-harness.ts).\n` +
      `  A profile holding only \`aio-main/\` is a window that never ran.\n` +
      `\n  These are yours to remove, not this gate's:\n` +
      `      deno task check:home-clean --list    # every path, one per line\n` +
      `      # review the list, then delete it`,
  );
  return 1;
}

/** The store checks. Exit code: 0 clean, 1 dirty. */
function checkStores(): number {
  const env = Deno.env.toObject();
  const dirs = realStoreDirs(env);
  const save = Deno.args.find((a) => a.startsWith("--save="))?.slice(7);
  const against = Deno.args.find((a) => a.startsWith("--against="))?.slice(10);
  if (save) {
    // A baseline only: what is ALREADY there is not this run's doing, and the
    // standalone checks report it on their own.
    Deno.writeTextFileSync(save, JSON.stringify(snapshotStores(dirs)));
    console.log(`✓ home-clean: store snapshot saved (${dirs.length} dirs)`);
    Deno.exit(0);
  }
  if (against) {
    const before = JSON.parse(Deno.readTextFileSync(against)) as StoreSnapshot;
    const changes = storeChanges(before, snapshotStores(dirs));
    if (changes.length > 0) {
      console.error(
        `✗ the run changed a REAL per-user store:\n  ${
          changes.join("\n  ")
        }\n  A test resolved AIO_VERSIONS_DIR/AIO_HOME without the sandbox.`,
      );
    } else console.log(`✓ home-clean: real stores unchanged by the run`);
    // The run's verdict only — what was there before is the standalone
    // gate's to report, not a reason to fail the run that did not make it.
    Deno.exit(changes.length > 0 ? 1 : 0);
  }
  const versionStores = dirs.filter((d) => !d.endsWith("worktrees"));
  const planted = versionStores.flatMap((d) => testMadeVersions(d, env));
  if (planted.length > 0) {
    console.error(
      `✗ ${planted.length} entr${planted.length === 1 ? "y" : "ies"} in a ` +
        `REAL framework version store came from a TEST — its worktree points ` +
        `into a test sandbox:\n\n  ${planted.join("\n  ")}\n\n` +
        `  Every app pinned to that version runs this checkout, and \`am pin\`\n` +
        `  will not replace a provisioned version. Remove the entry (and its\n` +
        `  \`.provisioned\` marker) by hand, then \`am fix\` each app pinned to it.`,
    );
  }
  return planted.length > 0 ? 1 : 0;
}

if (import.meta.main) {
  // `--list`: the paths and nothing else, for the person who removes them.
  if (Deno.args.includes("--list")) {
    const strays = installStrays(Deno.env.toObject());
    for (const p of strays) console.log(p);
    Deno.exit(strays.length > 0 ? 1 : 0);
  }
  const storesBad = Math.max(checkStores(), checkInstalls());
  const home = Deno.env.get("HOME") ?? Deno.env.get("USERPROFILE");
  if (!home) {
    console.log("✓ home-clean: no HOME to check");
    Deno.exit(storesBad);
  }
  const names: string[] = [];
  try {
    for (const e of Deno.readDirSync(home)) names.push(e.name);
  } catch (e) {
    console.error(
      `✗ home-clean: cannot read ${home} (${
        e instanceof Error ? e.message : e
      })`,
    );
    Deno.exit(1);
  }
  const strays = [
    ...straysIn(names).map((n) => join(home, n)),
    ...testIdHomes(Deno.env.toObject()).filter(isTestNamedIdHome),
  ];
  // A test's literal appId is also a name a person picks (`notes`, `todo`,
  // `demo` — the docs' `am create` examples): here it is no proof, and the
  // folder holds that app's key and state. The suite runner's before/after
  // diff (`homeStrays`) still fails on one a run ADDS.
  const idHomes = testIdHomes(Deno.env.toObject())
    .filter((p) => !strays.includes(p));
  if (idHomes.length > 0) {
    console.warn(
      `⚠ ${idHomes.length} aio app home(s) in ${home} named after a test's ` +
        `literal appId:\n\n  ${idHomes.join("\n  ")}\n\n` +
        `  Each may be a real app of yours that shares a test's appId — check\n` +
        `  its launch.json/.aio-instance.json cwd before deleting anything.\n` +
        `  A test that left one ran without AIO_APPS_DIR (a bare \`deno test\`).`,
    );
  }
  if (strays.length > 0) {
    console.error(
      `✗ ${strays.length} test artefact(s) in ${home} — a test wrote an app ` +
        `home outside its sandbox (by name shape):\n`,
    );
    for (const s of strays.slice(0, 12)) console.error(`  ${s}`);
    if (strays.length > 12) {
      console.error(`  … and ${strays.length - 12} more`);
    }
    console.error(
      `\n  cause: a spawned app resolves its home as \`~/.<appId>\` unless\n` +
        `  AIO_APPS_DIR is set. Pin it in the child's env — \`childEnv()\` in\n` +
        `  tests/e2e-app-harness.ts is where every spawned test app gets it.\n` +
        `\n  These are yours to remove, not this gate's:\n` +
        `      ls -d ~/.app-* ~/.e2e-* ~/.ver-probe-* ~/.*-e2e 2>/dev/null\n` +
        `      # plus the paths listed above — review, then delete`,
    );
    Deno.exit(1);
  }
  console.log(`✓ home-clean: no test artefacts in ${home}`);
  Deno.exit(storesBad);
}
