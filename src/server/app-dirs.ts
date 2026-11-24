// app-dirs.ts — ONE answer to "where does this app keep its files".
//
// Four tiers, and the only thing that distinguishes them is what a backup
// should contain:
//
//   ① critical   ~/.<appId>/data/     state, users, journal, keys, user files
//   ② expendable ~/.<appId>/logs|cache/ + launch.json  regenerable — delete freely
//   ②b payload   ~/.<appId>/app/      the unpacked binaries the app is RUNNING
//                                     from — regenerable, but not while it runs
//   ③ temporary  $XDG_RUNTIME_DIR/aio/    socket, pid, lock — must NOT survive a
//                                          reboot (see single-instance-lock.ts)
//
// "Back up ~/.<app>/data/" is therefore a complete, correct instruction that
// needs no tooling and no knowledge of what any individual file is. Everything
// outside `data/` is disposable by definition.
//
// Before this, an app's durable state was split four ways and differently in dev
// and prod: state in ./data.db (cwd), users in ~/.local/share/<appId>/auth.db,
// logs in ./.aio/log, certs in ./.aio-tls. Copying either location alone lost
// half the app, and the state file moved when you compiled.
//
// See docs/specs/2026-07-26-data-dir-and-updates.md.

import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  SEPARATOR,
} from "@std/path";
import { sweepStaleTmps, uuidTmpBefore } from "../diagnostics/tmp-sweep.ts";
import { renameOverSync } from "../diagnostics/rename-over.ts";
import { log } from "../diagnostics/logger-api.ts";
import { thrownText } from "../diagnostics/fmt.ts";
import { appImageOwner, homedir } from "./paths.ts";

/** Two ways to answer "where does this app live", and one rule each:
 *
 *  • the AUTHOR names one app's folder — `aio.run({ appDir: "/opt/wallet" })`
 *  • whoever RUNS it names the root all apps sit under —
 *    `AIO_APPS_DIR=/srv/aio` → `/srv/aio/<appId>`
 *  • neither → `~/.<appId>`
 *
 *  The env var exists because the person who needs to move the data often cannot
 *  edit the code (they were handed a binary), and because a test suite spawns
 *  apps whose ids it doesn't control — one inherited variable covers them all.
 *
 *  There is deliberately no third "exact path for THIS app, by env" level: it
 *  held nothing `AIO_APPS_DIR=/var/lib` (→ `/var/lib/wallet`) doesn't, and a
 *  third spelling of the same idea is what made these names unreadable.
 *
 *  Note the dot only appears in the default: `~/.wallet` hides in a home
 *  directory, `/srv/aio/wallet` has no reason to hide. Dev and prod resolve
 *  identically, so "swap the binary, the data is untouched" holds with no
 *  asterisk. */
/** The directory that owns every app home — `AIO_APPS_DIR`, else `homedir()`.
 *  The containment check `am remove --data` runs before it deletes anything. */
export function appsRoot(): string {
  return appsDirEnv() ?? homedir();
}

/** `AIO_APPS_DIR`, as ONE absolute, normalized path — or undefined when unset.
 *
 *  The raw value was used as typed, so two spellings of one directory were two
 *  directories: `AIO_APPS_DIR=demo/../apps` and `AIO_APPS_DIR=apps` (or its
 *  absolute form) put the same app's data in the same place — `join` happens
 *  to normalize — but everything keyed on the STRING disagreed: the lock and
 *  socket directory is named after it, so `am` in one shell could not find the
 *  app another shell had started, and `appsRoot()` (the containment `am remove
 *  --data` checks) was a `..`-laden path. A relative value also meant "relative
 *  to whichever cwd asked". Every reader goes through here. */
export function appsDirEnv(): string | undefined {
  const raw = Deno.env.get("AIO_APPS_DIR");
  return raw ? resolve(raw) : undefined;
}

/** Where `--instance=<name>` puts its apps root: `~/.aio-instances/<name>`.
 *  ONE spelling for `am` and the runtime (a compiled artifact takes the flag
 *  too), so both sides of an instance land in the same private world. */
export function instanceAppsDir(name: string): string {
  return join(homedir(), ".aio-instances", name);
}

/** Why `name` cannot name an instance, or null. It becomes ONE directory
 *  segment: a separator nests or escapes, and `.`/`..` ARE escapes
 *  (`--instance=..` was the user's home). A trailing `.` or space is refused
 *  on Windows: Win32 strips both from a segment, so `--instance=agent1.` IS
 *  `agent1`'s root there — two names, one world. Elsewhere it ran through
 *  1.0.27 and holds that instance's data, so it is only warned
 *  ({@link instanceNameWarning}). Pure over `os`. */
export function instanceNameError(
  name: string,
  os: string = Deno.build.os,
): string | null {
  return !name || /[\\/]/.test(name) || name === "." || name === ".."
    ? `--instance needs a simple name: --instance=agent1 ` +
      `(got ${JSON.stringify(name)})`
    : os === "windows"
    ? trailingNote(name, "")
    : null;
}

/** The warning for a name {@link instanceNameError} allows off Windows but
 *  Windows would fold onto another, or null. Pure over `os` and the env. */
export function instanceNameWarning(
  name: string,
  os: string = Deno.build.os,
): string | null {
  return os === "windows" || instanceNameError(name, os) ? null : trailingNote(
    name,
    ` It runs here, but Windows refuses it. To rename it, move ` +
      `${instanceAppsDir(name)} to ` +
      `${instanceAppsDir(name.replace(/[. ]+$/, "") || "agent1")}, then`,
  );
}

function trailingNote(name: string, here: string): string | null {
  if (!/[. ]$/.test(name)) return null;
  const base = name.replace(/[. ]+$/, "");
  return `--instance name ${JSON.stringify(name)} ends in ` +
    `${name.endsWith(".") ? "'.'" : "a space"} — Windows drops it, so it ` +
    `would be ${JSON.stringify(base)}'s instance.${here}\n` +
    `  fix: --instance=${base || "agent1"}`;
}

/** The instance whose apps root is `dir` (`~/.aio-instances/<name>`), or
 *  undefined for any other root. Pure over the env. */
export function instanceOfAppsDir(dir: string | undefined): string | undefined {
  if (!dir) return undefined;
  const r = resolve(dir);
  return dirname(r) === resolve(homedir(), ".aio-instances")
    ? basename(r)
    : undefined;
}

export function appHome(appId: string, configured?: string): string {
  if (configured) return configured;
  const root = appsDirEnv();
  if (root) return join(root, appId);
  return join(homedir(), `.${appId}`);
}

// ── Profiles ────────────────────────────────────────────────────────────────
//
// A PROFILE is a second data home for the same app — `myapp --profile=dev`
// runs from `~/.myapp-dev`, beside `~/.myapp`, with its own lock (`myapp@dev`)
// and its own everything. Not a new isolation mechanism: a NAMED home, derived
// from the base home the app would otherwise use (`~/.<appId>`,
// `$AIO_APPS_DIR/<appId>`, or `aio.run({ appDir })`) with `-<profile>` added.

/** What a profile name may be: short, lowercase, filename- and URL-safe. */
const PROFILE_NAME = /^[a-z0-9][a-z0-9-]{0,31}$/;

/** `null` when `name` may be a profile, else why not. Pure.
 *
 *  Refused besides the shape: `default` (it would read as "no profile" and
 *  is not), and eight hex digits — the SHAPE of the hash tag an isolated home
 *  gets in its lock key (`myapp@1a2b3c4d`), so a profile could never be told
 *  apart from one. */
export function profileNameError(name: string): string | null {
  if (!PROFILE_NAME.test(name)) {
    return `profile ${JSON.stringify(name)} is not a profile name: use 1-32 ` +
      `lowercase letters, digits and dashes, starting with a letter or ` +
      `digit (e.g. dev, test-2)`;
  }
  if (name === "default") {
    return `profile "default" is reserved — the default IS no profile (leave ` +
      `--profile off)`;
  }
  if (/^[0-9a-f]{8}$/.test(name)) {
    return `profile "${name}" looks like the 8-hex-digit tag of an isolated ` +
      `home's lock key (appId@1a2b3c4d), so the two could not be told apart — ` +
      `pick another name`;
  }
  return null;
}

/** THE profile home: `<base>-<profile>`, where `base` is the home the app
 *  would use without one (`appDir` when the author named it, else
 *  {@linkcode appHome}). Pure; the name is assumed valid. */
export function profileHome(
  appId: string,
  profile: string,
  appDir?: string,
): string {
  return `${resolve(appDir ?? appHome(appId))}-${profile}`;
}

/** Is a `--profile` value a PATH (that exact folder) rather than a NAME?
 *  A path has a separator, or starts with `~` or `.`, or a Windows drive
 *  (`C:`). Everything else is a name. Pure. */
export function isProfilePath(value: string): boolean {
  return /[\\/]/.test(value) || /^[~.]/.test(value) ||
    /^[A-Za-z]:/.test(value);
}

/** A path-form `--profile` / `--home` value as an absolute folder: `~`
 *  expanded, a relative path resolved against the cwd. */
export function expandProfilePath(value: string): string {
  if (value === "~" || value.startsWith("~/") || value.startsWith("~\\")) {
    return resolve(homedir(), value.slice(2));
  }
  return resolve(value);
}

/** The profile NAME whose home `home` is (`~/.myapp-dev` → `dev`), else
 *  undefined — so the path form of a profile's folder IS that profile. Pure. */
export function profileOfHome(
  appId: string,
  home: string,
  appDir?: string,
): string | undefined {
  const base = `${resolve(appDir ?? appHome(appId))}-`;
  const want = resolve(home);
  if (!want.startsWith(base)) return undefined;
  const name = want.slice(base.length);
  return profileNameError(name) === null ? name : undefined;
}

/** Which data home the PERSON RUNNING the app asked for — `--profile=<name
 *  or path>` / `AIO_PROFILE`, and its path-only alias `--home=<dir>`. The
 *  flag beats the env variable; see
 *  {@linkcode resolveAppDirs} for how it ranks against the rest. */
export type HomeRequest = {
  profile?: string;
  home?: string;
  /** How it was asked — for the refusal `profiles: false` prints. */
  source?: string;
};

/** Whether `req` asks for a data home at all — THE test both
 *  {@linkcode planAppDirs} and `homeWasRequested()` apply. Pure. */
export function asksForHome(
  req: HomeRequest | undefined,
): req is HomeRequest {
  return req !== undefined &&
    (req.home !== undefined || req.profile !== undefined);
}

/** The refusal `aio.run({ profiles: false })` makes. */
export function profilesOffError(req: HomeRequest): string {
  return `this app runs from one folder only (profiles: false) — ` +
    `${req.source ?? "a profile/home was requested"} is refused. Unset it ` +
    `(AIO_APPS_DIR still moves the whole apps root).`;
}

/** Every path an app writes, derived from one root. */
export type AppDirs = {
  /** `~/.<appId>` — the app's whole footprint. */
  home: string;
  /** ① `<home>/data` — THE backup unit. Critical + secret, mode 0700. */
  data: string;
  /** ② `<home>/cache` — regenerable bulk the APP writes: downloads, extracted
   *  sources, build trees, thumbnails. Deletable at any time; never in a backup.
   *
   *  Removed once, on the reasoning that the framework itself never writes here
   *  — the wrong question. The three-tier layout PROMISES an app somewhere to put
   *  regenerable bulk, and one app had 20 GB of it: without this field it either
   *  hand-computes `join(home, "cache")` (which it did) or, worse, puts the bulk
   *  in `data/` and doubles the size of every backup. The framework not writing a
   *  directory is not a reason to stop offering it. */
  cache: string;
  /** ②b `<home>/app` (mode 0700) — where a packaged app UNPACKS ITSELF: the
   *  `TMPDIR` every aio launcher hands to an AppImage, so both of the AppImage
   *  runtime's staging paths (`$TMPDIR/.mount_XXXXXX` for the FUSE mount,
   *  `$TMPDIR/appimage_extracted_<digest>` for the FUSE-less extract) land here
   *  instead of `/tmp`.
   *
   *  Not `cache/`, though it is equally regenerable: `cache/` promises "delete
   *  at any time", and deleting the tree a live process is executing from is not
   *  that. `app/` is regenerable-when-stopped.
   *
   *  The default `/tmp` was wrong on four counts, all measured on the runtime
   *  aio ships (`appimagetool` 1.9.1), not assumed:
   *
   *  • the extract path's directory name is a DIGEST OF THE APPIMAGE, not a
   *    mkdtemp random — so it is predictable to anyone on the host, in a
   *    world-writable directory. Planting a symlink at a name the extractor
   *    writes gets that write followed, as the launching user.
   *  • it is created 0755, so the unpacked app is world-READABLE (the FUSE
   *    mount is not — it is 0700 + user-only; only the extract path leaks).
   *  • the digest is per-FILE, not per-user, so a second user running the same
   *    AppImage collides with the first user's directory — and the runtime does
   *    not fail there. It warns ("could not create symlink"), EXITS 0, and runs
   *    whatever tree is already present. A silent partial extraction that then
   *    executes is the fail-loud violation that settled this.
   *  • `/tmp` is `noexec` on hardened hosts (the app simply won't start) and
   *    tmpfs on most distros (a ~200 MB Electron unpack goes to RAM), and
   *    tmp-cleaners delete underneath long-running apps.
   *
   *  Under `<home>/app` every one of those is structural rather than patched:
   *  the path is per-user by construction, ownership always matches, and an
   *  app's whole footprint stays one `rm -rf ~/.<appId>`. */
  app: string;
  /** ② `<home>/logs` — rotation-capped; excluded from a backup by default.
   *  Includes `stdout.log`, the raw stdout+stderr capture when `am`/`amui`
   *  launched the app (it used to be `<project>/.aio.log`, which split an app's
   *  logs between two directories for no reason). */
  logs: string;
  /** ① `<data>/state.db` — state + `db:` tables + the sync op-log. */
  stateDb: string;
  /** ① `<data>/auth.db` — users + sessions. SECRET. */
  authDb: string;
  /** ① `<data>/journal` — the durable action-journal FILE (`journal: true`). */
  journal: string;
  /** ① `<data>/tls` — self-signed cert + key. SECRET. */
  tls: string;
  /** ① `<data>/files` — app-written uploads. Bulk: symlink elsewhere if huge. */
  files: string;
  /** ① `<data>/app.key` — the persisted `key: true` access token. SECRET. */
  appKey: string;
  /** ① `<data>/meta.json` — appId + versions, so an archive is self-describing. */
  meta: string;
  /** ② `<home>/launch.json` — the flags `am` started this app with, so
   *  `am restart` can replay them. Per-app by nature (they are THIS app's
   *  flags), so it lives with the app rather than in a toolchain directory:
   *  "delete the app" stays one `rm -rf`, and there is no second root to
   *  relocate when sandboxing. NOT in `data/` — it is regenerable by relaunching. */
  launch: string;
};

// The EFFECTIVE dirs of every app booted in this process, keyed by appId.
//
// Without this, each caller recomputes the default — and any caller that doesn't
// know about an override (config.appDir, or the libraryMode default) resolves a
// DIFFERENT directory than the one the app is actually using. `app-key.ts` did
// exactly that: it wrote the key where aio.run() had put the data, but read it
// from `~/.<appId>`. One resolver has to mean one answer per app.
const _registered = new Map<string, AppDirs>();

/** The profile each booted app runs under (absent = none), keyed by appId —
 *  next to `_registered`, and set by the same resolution. */
const _profiles = new Map<string, string>();

/** Apps whose home came from a {@linkcode HomeRequest} in this process. */
const _requested = new Set<string>();

/** Did `appId`'s home come from `--profile`/`--home` (or their env
 *  variables)? The inner boot then reuses the registered dirs instead of
 *  resolving a second time. */
export function homeRequested(appId: string): boolean {
  return _requested.has(appId);
}

/** Record the profile `appId` runs under (`am --profile`, which targets an
 *  instance instead of booting one). `undefined` forgets it. */
export function registerProfile(appId: string, profile?: string): void {
  if (profile === undefined) _profiles.delete(appId);
  else _profiles.set(appId, profile);
}

/** The profile `appId` booted under in this process, if any. */
export function registeredProfile(appId: string): string | undefined {
  return _profiles.get(appId);
}

/** Record the dirs an app actually booted with (aio.run(), once per app). */
export function registerAppDirs(appId: string, dirs: AppDirs): void {
  _registered.set(appId, dirs);
}

/** Forget every registration so a later boot resolves fresh. Exported from
 *  `aio/testing` for a test that pinned a fixture directory with
 *  `registerAppDirs()` and wants to release it.
 *  @internal */
export function _resetAppDirs(): void {
  _registered.clear();
  _profiles.clear();
  _requested.clear();
}

/** Where a BUILT app is installed — the program, not its data.
 *
 *  `~/app/<name>/` by default (`AIO_INSTALL_ROOT` overrides): a plain
 *  directory a person can open, unlike `~/.<appId>/`, which is the app's own
 *  storage and stays hidden. The split is the point:
 *
 *    ~/app/<name>/       the artifact, its versions, its icon   ← replaceable
 *    ~/.<appId>/         state, logs, keys, user files          ← precious
 *
 *  so `am remove` can delete the first and leave the second, and an update can
 *  rewrite the first without ever touching the second.
 *
 *  THE decider: `run.sh` asks for this through
 *  `build.ts --print-install-root` rather than hardcoding `~/app`, and `am
 *  remove` and the updater read it directly. A shell copy of this rule is how
 *  an installer and an uninstaller come to disagree about where things are.
 *
 *  @decider */
export function installRoot(): string {
  const override = Deno.env.get("AIO_INSTALL_ROOT");
  if (override && override.trim()) return override;
  // Windows has its own convention and ignoring it makes an app look like it
  // was installed by a script that did not know where it was: user-scope
  // programs live under %LOCALAPPDATA%\Programs (what VS Code and friends
  // use), and that is where the Start Menu shortcut points.
  if (Deno.build.os === "windows") {
    const local = Deno.env.get("LOCALAPPDATA");
    if (local) return join(local, "Programs");
  }
  return join(homedir(), "app");
}

/** The directory that OWNS each path an install occupies — the fixed parents,
 *  derived from nothing but the environment, so a caller can check containment
 *  without trusting the name that produced the path.
 *
 *  Two of the three do not live under `installRoot()`: a `.desktop` entry and a
 *  PATH symlink go where the desktop and the shell look for them, which is
 *  `homedir()`. `AIO_INSTALL_ROOT` therefore does not move them, and a name
 *  like `..` resolves `binLink` to `~/.local`. `am remove` refuses any path
 *  that is not strictly inside its parent here. */
export function installedAppParents(): {
  dir: string;
  desktop: string;
  binLink: string;
} {
  return {
    dir: installRoot(),
    desktop: join(homedir(), ".local", "share", "applications"),
    binLink: join(homedir(), ".local", "bin"),
  };
}

/** Every path `run.sh` creates when it installs `name`. Pure — the caller
 *  removes or inspects them; nothing here touches the filesystem. */
export function installedAppPaths(name: string): {
  dir: string;
  stable: string;
  desktop: string;
  binLink: string;
} {
  const parents = installedAppParents();
  const dir = join(parents.dir, name);
  return {
    dir,
    stable: join(dir, name),
    desktop: join(parents.desktop, `${name}.desktop`),
    binLink: join(parents.binLink, name),
  };
}

/** `text` — a `.desktop` entry — with every `Exec=`/`TryExec=` mention of the
 *  path `from` (a whole path: quoted, or bounded by spaces or the line's ends)
 *  changed to `to`; null when no such line names `from`. Pure. */
export function rewriteMenuEntry(
  text: string,
  from: string,
  to: string,
): string | null {
  const at = new RegExp(
    `(?<=^|[=\\s"'])${
      from.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    }(?=$|[\\s"'])`,
    "g",
  );
  let hit = false;
  const out = text.split("\n").map((line) => {
    if (!/^(?:Try)?Exec=/.test(line) || line.search(at) === -1) return line;
    hit = true;
    return line.replace(at, () => to);
  });
  return hit ? out.join("\n") : null;
}

/** Where the menu entry `run.sh` writes for the app `base` is — a test seam,
 *  so a test never reads or writes the real one (the environment is the
 *  whole process's). @internal */
export const _menuDeps = {
  path: (base: string): string => installedAppPaths(base).desktop,
};

/** Point the menu entry `run.sh` wrote for the install at `from` —
 *  `<applications>/<base>.desktop`, `base` named by the build's own rule — at
 *  `to`, when it names `from`. Only that file, and only then: a launcher a
 *  person made is theirs. True when it was rewritten. Linux only; throws when
 *  the entry cannot be read or written. */
export function followMenuEntry(
  base: string,
  from: string,
  to: string,
): boolean {
  if (Deno.build.os !== "linux") return false;
  const path = _menuDeps.path(base);
  let text: string;
  try {
    text = Deno.readTextFileSync(path);
  } catch (e) {
    if (e instanceof Deno.errors.NotFound) return false;
    throw e;
  }
  const next = rewriteMenuEntry(text, from, to);
  if (next === null) return false;
  const tmp = `${path}.tmp-${Deno.pid}`;
  Deno.writeTextFileSync(tmp, next);
  renameOverSync(tmp, path);
  return true;
}

/** What an install of `name` may have left on this OS — every path, what it
 *  is, and the directory that OWNS it (the containment `am remove` checks
 *  before it deletes anything). THE decider for "what did installing this app
 *  put on the machine": `am remove` deletes exactly these, and nothing else.
 *
 *  - every OS: the install directory, and the two POSIX launchers (`run.sh`
 *    writes them on Linux; a `run.sh` before 1.0.20 wrote the `.desktop` file
 *    on macOS too, so it stays in the list there to be cleaned up);
 *  - Windows, additionally: the directory a one-click `.exe` installs itself
 *    into (`%LOCALAPPDATA%\aio-sfx\<name>\`). NO Start-menu shortcut is here:
 *    `run.ps1` writes `<name>.lnk` and the one-click install one named after
 *    the app's title, and neither name proves anything (`am remove firefox`
 *    is not to find the browser's `Firefox.lnk`) — `am remove` finds both by
 *    what they OPEN (`shortcutsInto`), which needs the file and is not pure.
 *
 *  `os` and `env` are parameters so each OS's list is a test on any host.
 *  Pure — nothing here touches the filesystem.
 *
 *  @decider */
export function installFootprint(
  name: string,
  os: string = Deno.build.os,
  env: (name: string) => string | undefined = (n) => Deno.env.get(n),
): { path: string; kind: string; parent: string }[] {
  const p = installedAppPaths(name);
  const parents = installedAppParents();
  const out = [
    { path: p.dir, kind: "the app and its versions", parent: parents.dir },
    { path: p.desktop, kind: "menu entry", parent: parents.desktop },
    { path: p.binLink, kind: "PATH symlink", parent: parents.binLink },
  ];
  if (os !== "windows") return out;
  const local = env("LOCALAPPDATA");
  if (local) {
    const sfx = join(local, "aio-sfx");
    out.push({
      path: join(sfx, name),
      kind: "the one-click install",
      parent: sfx,
    });
  }
  return out;
}

/** Windows: the per-user Start-menu folder shortcuts are written to, or null
 *  without `%APPDATA%`. Where `run.ps1` and the one-click `.exe` both put
 *  theirs. */
export function startMenuPrograms(
  env: (name: string) => string | undefined = (n) => Deno.env.get(n),
): string | null {
  const appData = env("APPDATA");
  return appData
    ? join(appData, "Microsoft", "Windows", "Start Menu", "Programs")
    : null;
}

/** Compute (do not create) every path for `appId`.
 *
 *  With no explicit `configured`, a booted app's REGISTERED dirs win — so every
 *  module in the process (auth store, app key, profile export, `am` helpers)
 *  agrees with what `aio.run()` resolved. Falls back to the default rule for a
 *  separate process (`am` inspecting an app it did not boot). */
export function appDirs(appId: string, configured?: string): AppDirs {
  if (!configured) {
    const reg = _registered.get(appId);
    if (reg) return reg;
  }
  const home = appHome(appId, configured);
  const data = join(home, "data");
  return {
    home,
    data,
    cache: join(home, "cache"),
    app: join(home, "app"),
    logs: join(home, "logs"),
    stateDb: join(data, "state.db"),
    authDb: join(data, "auth.db"),
    journal: join(data, "journal"),
    tls: join(data, "tls"),
    files: join(data, "files"),
    appKey: join(data, "app.key"),
    meta: join(data, "meta.json"),
    launch: join(home, "launch.json"),
  };
}

/** THE rule for one app's directories, in one place.
 *
 *  `libraryMode` means a test or a host app owns the process. Such an app must
 *  not write into the user's home, so its data lands under `baseDir` — which
 *  tests already point at a temp dir. Everything else resolves normally.
 *
 *  Both boot entries call this, and both then `registerAppDirs()`, so a module
 *  that later asks `appDirs(appId)` with no override gets the same answer. When
 *  this rule lived only in the inner boot, the logger — initialised earlier —
 *  resolved the default instead and wrote a libraryMode app's logs to
 *  `~/.<appId>/logs`, i.e. exactly the place libraryMode exists to avoid. */
export function resolveAppDirs(opts: AppDirsRequest): AppDirs {
  return recordAppDirs(opts.appId, planAppDirs(opts));
}

/** Record a {@linkcode planAppDirs} decision — the only registry write, so a
 *  caller can refuse a plan (a dbPath outside it) before anything is kept. */
export function recordAppDirs(
  appId: string,
  plan: ReturnType<typeof planAppDirs>,
): AppDirs {
  if (plan.profile) _profiles.set(appId, plan.profile);
  else _profiles.delete(appId);
  if (plan.requested) _requested.add(appId);
  else _requested.delete(appId);
  return plan.dirs;
}

/** What {@linkcode resolveAppDirs} decides from. */
export type AppDirsRequest = {
  appId: string;
  appDir?: string;
  libraryMode?: boolean;
  baseDir?: string;
  /** `--profile`/`AIO_PROFILE`, `--home` — ignored in
   *  libraryMode (a test inherits the environment it runs in). */
  request?: HomeRequest;
  /** `aio.run({ profiles: false })` — a request is REFUSED, not ignored. */
  profiles?: boolean;
};

/** THE decision {@linkcode resolveAppDirs} records — with no registry write,
 *  so `resolveHome()` can ask it before boot without changing what the boot
 *  then decides. Reads the filesystem (meta.json, foreign-folder checks);
 *  writes nothing. */
export function planAppDirs(
  opts: AppDirsRequest,
): { dirs: AppDirs; profile?: string; requested: boolean } {
  const { appId, appDir, libraryMode, baseDir } = opts;
  const req = libraryMode ? undefined : opts.request;
  if (asksForHome(req)) {
    // Precedence: --home > --profile > appDir > AIO_APPS_DIR > default.
    if (opts.profiles === false) throw new Error(profilesOffError(req));
    const home = requestedHome(appId, req, appDir);
    // The folder of a profile IS that profile, however it was named — so
    // `--profile=~/.myapp-dev` and `--profile=dev` are one instance.
    const profile = profileOfHome(appId, home, appDir);
    const dirs = appDirs(appId, home);
    // A requested home is checked like a DERIVED one: the person typing a
    // profile name did not choose a directory, and `--home` pointed at a
    // folder of someone else's files is the same mistake as `appId: "ssh"`.
    const refusal = foreignAppHomeError(appId, dirs.home) ??
      reservedAppHomeError(appId, dirs.home) ??
      homeOwnerError(dirs, appId, profile);
    if (refusal) throw new Error(refusal);
    return { dirs, profile, requested: true };
  }
  // libraryMode with NO directory named by the author: `AIO_APPS_DIR`, when
  // set, places it like any app (`<root>/<appId>`). The cwd default ignored
  // the appId, so two such apps in one cwd shared one state.db and journal —
  // and `AIO_APPS_DIR` exists precisely for apps whose ids a suite does not
  // control. An explicit `baseDir` keeps its `<baseDir>/.aio` meaning.
  const libraryHome = libraryMode
    ? baseDir === undefined && appsDirEnv() !== undefined
      ? undefined
      : join(resolve(baseDir ?? Deno.cwd()), ".aio")
    : undefined;
  const configured = appDir ?? libraryHome;
  const dirs = appDirs(appId, configured);
  // Only a DERIVED home is checked: an `appDir` is a path somebody wrote down
  // on purpose, while `~/.<appId>` is a path the app's NAME picked for it.
  if (configured === undefined) {
    // Foreign first: when the directory exists, naming what is in it is the
    // more convincing sentence. The reserved check covers the one it misses.
    const refusal = foreignAppHomeError(appId, dirs.home) ??
      reservedAppHomeError(appId, dirs.home);
    if (refusal) throw new Error(refusal);
  }
  // A plain boot into a PROFILE's home (`myapp-dev` meeting the `dev` profile
  // of `myapp` at `~/.myapp-dev`) is refused like the reverse — see
  // homeOwnerError. Only a profile's meta.json can say so, so homes written
  // by 1.0.9 and earlier are never refused here.
  if (!libraryMode) {
    const owner = homeOwnerError(dirs, appId, undefined, true);
    if (owner) throw new Error(owner);
  }
  return { dirs, requested: false };
}

/** `null` unless a zero-config app's INFERRED id moved away from the data it
 *  already has — then the boot warning, naming both directories, and the dev
 *  resolver keeps the OLD id (`legacyId`).
 *
 *  The dev rule used to read deno.json from the launch CWD and otherwise take
 *  the ENTRY's directory name; for a project's DECLARED entry it is now THE
 *  project rule the build and `am` use (`projectAppId`). For most apps the two
 *  agree. Where they do not — an entry at `server/main.ts` (`~/.server` →
 *  `~/.<project>`), a pinned `appId` that was dropped because `deno run`
 *  started in `src/`, a folder name with a space (`my%20app` → `my-20app`) —
 *  booting under the new id would start from EMPTY state while the real data
 *  sat in the old directory, and refusing to boot would break a working app.
 *  So the app keeps booting where its data is, loudly, until its author pins
 *  one id or moves the directory. Pure but for three `stat`s. */
export function legacyIdFallback(
  projectId: string,
  legacyId: string | null,
): string | null {
  if (!legacyId || legacyId === projectId) return null;
  const oldHome = appHome(legacyId);
  const newHome = appHome(projectId);
  const exists = (p: string): boolean => {
    try {
      Deno.statSync(p);
      return true;
    } catch {
      return false;
    }
  };
  // Old: an aio app's data specifically (its state database or meta.json),
  // not any folder that happens to hold a `data/`. New: any `data/` at all —
  // every boot creates it, so its presence means this id is already in use.
  const oldHasData = exists(join(oldHome, "data", "state.db")) ||
    exists(join(oldHome, "data", "meta.json"));
  if (!oldHasData || exists(join(newHome, "data"))) return null;
  return `app identity: this project's inferred appId is now "${projectId}" ` +
    `(its deno.json appId/title/name, else the project folder's name — the ` +
    `id \`aio build\` and \`am\` use), but earlier runs inferred ` +
    `"${legacyId}" and its data is in ${oldHome}. ${newHome} has no data, so ` +
    `this run keeps "${legacyId}" — a build or \`am\` still says ` +
    `"${projectId}". Pick one:\n` +
    `  keep the data where it is: add "appId": "${legacyId}" to deno.json\n` +
    `  or move it to the new id:  mv ${oldHome} ${newHome}` +
    ` (then pin "appId": "${projectId}")`;
}

/** `null` unless an explicit `dbPath` lies OUTSIDE a requested `home` — the
 *  refusal then. Under `--profile`/`--home` aio moves the lock, logs and
 *  meta.json to the profile's home, but a `dbPath` the app computed from the
 *  default home kept opening the EVERYDAY database: a profile in name only,
 *  silently (a wallet app's field report, 1.0.11). An in-memory database
 *  splits nothing. Pure. */
export function dbPathOutsideHomeError(
  dbPath: string | undefined,
  home: string,
  source: string | undefined,
): string | null {
  if (
    !dbPath || dbPath.startsWith(":memory:") ||
    dbPath.startsWith("file::memory:")
  ) return null;
  const rel = relative(resolve(home), resolve(dbPath));
  const inside = rel !== "" && rel.split(/[\\/]/)[0] !== ".." &&
    !isAbsolute(rel);
  if (inside) return null;
  return `${source ?? "a profile/home request"} runs this app from ` +
    `${resolve(home)}, but dbPath ${resolve(dbPath)} lies outside it — the ` +
    `database would stay in another home while the lock, logs and meta.json ` +
    `move. Derive dbPath (and every path the app opens) from resolveHome() ` +
    `in "aio/server".`;
}

/** The folder a {@linkcode HomeRequest} names: a profile NAME → its
 *  {@linkcode profileHome}; a PATH (either flag) → that folder. Both given and
 *  naming two folders is refused — neither can be the one that was meant. */
function requestedHome(
  appId: string,
  req: HomeRequest,
  appDir: string | undefined,
): string {
  const one = (v: string, flag: string): string => {
    if (v.trim() === "") throw new Error(`${flag} is empty — name a profile`);
    if (flag.includes("home") || isProfilePath(v)) return expandProfilePath(v);
    const bad = profileNameError(v);
    if (bad) throw new Error(bad);
    return profileHome(appId, v, appDir);
  };
  const byProfile = req.profile !== undefined
    ? one(req.profile, "--profile/AIO_PROFILE")
    : undefined;
  const byHome = req.home !== undefined ? one(req.home, "--home") : undefined;
  if (byProfile && byHome && byProfile !== byHome) {
    throw new Error(
      `--profile (${req.profile} → ${byProfile}) and --home (${req.home} → ` +
        `${byHome}) name two different folders — give one of them. --home is ` +
        `the path-only spelling of --profile.`,
    );
  }
  return (byHome ?? byProfile)!;
}

/** `null` when `dirs.home` may be `appId`'s under `profile`, else the refusal.
 *
 *  Two names can derive ONE folder: the `dev` profile of `myapp` and an app
 *  called `myapp-dev` both live at `~/.myapp-dev`. They have different lock
 *  keys (`myapp@dev`, `myapp-dev`), so nothing else stops them from opening
 *  one state.db. `meta.json` says who the folder belongs to, and it is read
 *  BEFORE anything opens a database. `onlyProfiles`: a plain boot refuses only
 *  a folder a PROFILE wrote (an older meta.json carries no profile and was
 *  never refused before). Unreadable or absent = a first boot. */
export function homeOwnerError(
  dirs: AppDirs,
  appId: string,
  profile: string | undefined,
  onlyProfiles = false,
): string | null {
  let meta: Partial<AppMeta>;
  try {
    meta = JSON.parse(Deno.readTextFileSync(dirs.meta));
  } catch {
    return null;
  }
  if (!meta || typeof meta !== "object" || typeof meta.appId !== "string") {
    return null;
  }
  const had = typeof meta.profile === "string" ? meta.profile : undefined;
  if (onlyProfiles && had === undefined) return null;
  if (meta.appId === appId && had === profile) return null;
  const who = (id: string, p?: string) =>
    p ? `profile "${p}" of app "${id}"` : `app "${id}"`;
  return `${dirs.home} belongs to ${who(meta.appId, had)} (its ` +
    `data/meta.json says so), not to ${who(appId, profile)} — two names ` +
    `derive this one folder, and booting would share its database.\n` +
    `  fix: pick another profile name (--profile=<name>), or name the ` +
    `folder with --home=<dir>`;
}

/** App names whose home would be somebody else's directory.
 *
 *  An app's data lives at `~/.<appId>`, so the NAME picks a directory in the
 *  user's home. `am create aio` was accepted — and `~/.aio` is the framework's
 *  own machine directory (the local CA in `ca/`, release keys in `keys/`), so
 *  the app's first boot wrote its state beside the CA, and `am remove aio
 *  --data` would take both. `am create ssh` is the same shape with `~/.ssh`.
 *  The list is the dot-directories a machine is known to have for something
 *  else; a new app refusing one of them costs a rename, while accepting one
 *  mixes an app's deletable data into a directory that is not deletable. */
export const RESERVED_APP_NAMES: ReadonlySet<string> = new Set([
  "aio",
  "ssh",
  "gnupg",
  "config",
  "local",
  "cache",
  "pki",
  "docker",
  "kube",
  "aws",
  "azure",
  "gcloud",
  "mozilla",
  "thunderbird",
  "deno",
  "npm",
  "cargo",
  "rustup",
  "git",
  "vscode",
  "password-store",
]);

/** `null` when a DERIVED home may be `appId`'s, else the boot refusal for a
 *  reserved name.
 *
 *  `foreignAppHomeError` catches a reserved directory that already holds
 *  another program's files. It cannot catch one that does not exist YET:
 *  `aio.run({ appId: "kube" })` on a machine without kubectl created
 *  `~/.kube` and put `data/state.db` in it — and the first `kubectl config`
 *  then writes the cluster credentials beside the app's deletable data. `am
 *  create kube` has refused the name all along; the boot now agrees with it.
 *
 *  Only `~/.<name>` is reserved: under `AIO_APPS_DIR` the home is
 *  `<root>/<name>`, which is nobody else's. An EXISTING app is never refused —
 *  but "existing" means BOTH `data/` and `logs/` (every boot creates the pair
 *  before it writes anything), not any one of aio's entry names: `~/.config`
 *  or `~/.cache` holding a folder called `app` or `cache` is ordinary. */
export function reservedAppHomeError(
  appId: string,
  home: string,
): string | null {
  if (!RESERVED_APP_NAMES.has(appId.toLowerCase())) return null;
  if (appsDirEnv() !== undefined) return null;
  let homeDir: string;
  try {
    homeDir = homedir();
  } catch {
    return null; // no $HOME: appHome() already failed louder than this could
  }
  if (resolve(home) !== join(resolve(homeDir), `.${appId}`)) return null;
  const isDir = (p: string) => {
    try {
      return Deno.statSync(p).isDirectory;
    } catch {
      return false;
    }
  };
  if (isDir(join(home, "data")) && isDir(join(home, "logs"))) return null;
  return `app "${appId}" would keep its data in ${home}, and that name is ` +
    `reserved: the directory belongs to ${
      appId.toLowerCase() === "aio"
        ? "aio itself (the machine CA and release keys)"
        : "another program"
    }, whether or not it exists yet. Booting would put the state database, ` +
    `keys and logs where that program keeps its own files, so it is ` +
    `refused.\n` +
    `  fix: give the app its own id — aio.run({ appId: "<name>" }) or ` +
    `"appId" in deno.json — or name its folder with aio.run({ appDir })`;
}

/** Every name aio itself puts directly under an app home — `AppDirs` plus
 *  `am backup`'s `backups/`. A home holding any of them has been an aio app's. */
const AIO_HOME_ENTRIES: ReadonlySet<string> = new Set([
  "data",
  "logs",
  "cache",
  "app",
  "backups",
  "launch.json",
  ".aio-instance.lock",
  ".aio-instance.json",
]);

/** Files a desktop drops into ANY folder a person opens — Finder's view state,
 *  Explorer's thumbnails and folder settings, Dolphin's. Lowercased: Windows
 *  and macOS names are case-insensitive. They say someone looked at the
 *  directory, not that another program keeps its files there: `mkdir
 *  ~/apps/notes`, a glance in Finder, and the app's first boot was refused as
 *  "not an aio app's: it holds .DS_Store". */
const OS_FOLDER_LITTER: ReadonlySet<string> = new Set([
  ".ds_store",
  "._.ds_store",
  ".localized",
  "thumbs.db",
  "ehthumbs.db",
  "desktop.ini",
  ".directory",
]);

/** Is `name` one of those files? The one list: the home check below and the
 *  build's "whose files are in this out dir" rule read it. Pure. */
export function isOsFolderLitter(name: string): boolean {
  return OS_FOLDER_LITTER.has(name.toLowerCase());
}

/** `null` when `home` may be `appId`'s, else the boot refusal — cause and fix.
 *
 *  The home is derived from the NAME (`~/.<appId>`, or `$AIO_APPS_DIR/<appId>`),
 *  so the name can pick a directory that already belongs to something else.
 *  An app with appId `ssh` booted into `~/.ssh` and wrote `data/state.db`, the
 *  control key and `logs/` beside `authorized_keys`, without a word — `am
 *  create` refuses that name, but a hand-written `aio.run({ appId: "ssh" })`,
 *  or an app with no appId inferring one from its deno.json, never passes
 *  through `am create`.
 *
 *  So the check is structural rather than a list of names: a home that already
 *  exists and holds entries, none of which aio writes, is another program's
 *  directory whatever it is called (`~/.ssh`, `~/.gnupg`, `~/.vim`,
 *  `/var/lib/dpkg`). An EXISTING app is never refused — every boot creates
 *  `data/` and `logs/` before anything else is written — and neither is a
 *  missing or empty home, where "empty" ignores {@link OS_FOLDER_LITTER}.
 *  Unreadable is not evidence either way: the create step that follows
 *  reports what actually failed. */
export function foreignAppHomeError(
  appId: string,
  home: string,
): string | null {
  let entries: string[];
  try {
    if (!Deno.statSync(home).isDirectory) {
      return `app "${appId}" would keep its data in ${home}, but that path ` +
        `is a FILE, not an aio app's directory.\n` +
        `  fix: give the app its own id — aio.run({ appId: "<name>" }) or ` +
        `"appId" in deno.json — or name its folder with aio.run({ appDir })`;
    }
    entries = [...Deno.readDirSync(home)]
      .map((e) => e.name)
      .filter((n) => !OS_FOLDER_LITTER.has(n.toLowerCase()));
  } catch {
    return null; // absent (the normal first boot), or unreadable
  }
  if (entries.length === 0) return null;
  if (entries.some((n) => AIO_HOME_ENTRIES.has(n))) return null;
  const shown = entries.sort().slice(0, 3).join(", ") +
    (entries.length > 3 ? `, …${entries.length - 3} more` : "");
  return `app "${appId}" would keep its data in ${home}, but that directory ` +
    `already exists and is not an aio app's: it holds ${shown}, and none of ` +
    `aio's data/, logs/ or launch.json. Booting would write the state ` +
    `database, keys and logs in among another program's files, so it is ` +
    `refused.\n` +
    `  fix: give the app its own id — aio.run({ appId: "<name>" }) or ` +
    `"appId" in deno.json — or name its folder with aio.run({ appDir })`;
}

/** Create the directories an app needs, each locked to its owner.
 *
 *  `data/` is 0700 because it holds the auth store and a TLS private key —
 *  consolidation put secrets next to innocuous state, so the mode has to
 *  assume the worst file in the tree.
 *
 *  `logs/` gets the same treatment, and so does `home` above them, because
 *  "the worst file in the tree" applies there too: an app log carries
 *  whatever an app chose to log (the boot banner's share link once landed
 *  there whole — it is masked on disk now), and both directories were left at
 *  the umask — 0775 on a stock Ubuntu, i.e. every local account could read
 *  it. The mode of a directory is decided by what it can ever hold,
 *  never by what today's file happens to be. */
export function ensureAppDirs(dirs: AppDirs): void {
  Deno.mkdirSync(dirs.home, { recursive: true });
  Deno.mkdirSync(dirs.data, { recursive: true });
  Deno.mkdirSync(dirs.logs, { recursive: true });
  if (Deno.build.os === "windows") return; // no POSIX mode; chmod throws
  for (const dir of [dirs.home, dirs.data, dirs.logs]) {
    try {
      Deno.chmodSync(dir, 0o700);
    } catch { /* best-effort — a restrictive umask or FS may refuse */ }
  }
}

/** Create `<home>/app` and lock it to its owner. Returns the path.
 *
 *  The 0700 is the point, not a detail: `$HOME` itself is 0755 on most distros,
 *  so moving an unpack out of `/tmp` without narrowing the mode swaps one
 *  world-readable location for another and fixes nothing. */
export function ensureAppPayloadDir(dirs: AppDirs): string {
  Deno.mkdirSync(dirs.app, { recursive: true });
  try {
    // Windows has no POSIX mode; chmod throws there.
    if (Deno.build.os !== "windows") Deno.chmodSync(dirs.app, 0o700);
  } catch { /* best-effort — a restrictive umask or FS may refuse */ }
  return dirs.app;
}

/** Remove the empty `.mount_XXXXXX` stubs a crashed AppImage leaves behind.
 *
 *  `/tmp` cleaned these for us; `<home>/app` does not, and that is the one real
 *  cost of the move — so it is paid here rather than left to grow.
 *
 *  Non-recursive `removeSync` BY DESIGN: it succeeds only on an EMPTY directory,
 *  so a still-mounted squashfs or a live extraction is refused by the kernel
 *  instead of by a heuristic of ours guessing which sibling instance is alive.
 *  Extracted trees are deliberately never collected — they are the warm-start
 *  cache, and another process may be executing one right now. */
export function sweepAppPayloadDir(dirs: AppDirs): void {
  let entries: Deno.DirEntry[];
  try {
    entries = [...Deno.readDirSync(dirs.app)];
  } catch {
    return; // no payload dir — nothing was ever unpacked here
  }
  for (const entry of entries) {
    if (!entry.isDirectory || !entry.name.startsWith(".mount_")) continue;
    try {
      Deno.removeSync(join(dirs.app, entry.name));
    } catch { /* mounted, or another instance is using it — leave it */ }
  }
}

/** THE rule for "this app unpacked itself somewhere other users can reach",
 *  pure so it is testable without building an AppImage.
 *
 *  Only a packaged app can be in this state (`appImage` is the runtime's
 *  `$APPIMAGE`), and only when its unpack root (`$APPDIR`) sits outside the
 *  app's own payload dir AND under a world-writable parent — the `/tmp` shape.
 *  A deliberate `TMPDIR=/srv/apps` is not world-writable and draws no warning:
 *  the hazard is the shared directory, not the disagreement with our default.
 *
 *  Observe-only by contract — identical in dev and prod. The app runs either
 *  way; what it must not do is run there SILENTLY. */
export function unsafeUnpackWarning(opts: {
  appImage?: string;
  appDir?: string;
  expected: string;
  parentWorldWritable: boolean;
}): string | null {
  const { appImage, appDir, expected, parentWorldWritable } = opts;
  if (!appImage || !appDir) return null;
  if (resolve(appDir) === resolve(expected)) return null;
  if (resolve(appDir).startsWith(resolve(expected) + "/")) return null;
  if (!parentWorldWritable) return null;
  // NAME WHO CAN ACT ON THIS.
  //
  // The advice used to be `TMPDIR=… <appimage>` and nothing else, which is
  // correct and reaches exactly the wrong person: the AppImage runtime reads
  // $TMPDIR and mounts BEFORE AppRun, before the app, before any line aio
  // ships can run — so nothing inside the artifact can move its own unpack
  // directory, and the artifact aio's builder produces is one a user
  // DOUBLE-CLICKS. A field report received this warning and had no way to act
  // on it. The launcher is the only place the variable can be set, so the
  // message names the launchers that do.
  return `this AppImage unpacked itself into ${appDir}, inside a ` +
    `world-writable directory — other users on this host can read it, and ` +
    `(on the FUSE-less extract path) the directory name is a predictable ` +
    `digest they can create first.\n` +
    `  The AppImage runtime reads $TMPDIR and mounts before this app starts, ` +
    `so only whoever LAUNCHES it can change this:\n` +
    `    • from a terminal:  TMPDIR=${expected} ${appImage}\n` +
    `    • from a menu:      the entry aio's installer writes already sets a ` +
    `private TMPDIR — reinstall with run.sh, or add it to your own .desktop ` +
    `Exec= line\n` +
    `  Any directory that is not world-writable silences this; ${expected} is ` +
    `simply the one this app already owns.`;
}

/** `unsafeUnpackWarning` against the live environment. Returns the message, or
 *  null when the app is not packaged / already unpacks somewhere private. */
export function checkUnpackLocation(dirs: AppDirs): string | null {
  const appDir = Deno.env.get("APPDIR");
  let parentWorldWritable = false;
  if (appDir) {
    try {
      const mode = Deno.statSync(join(appDir, "..")).mode;
      parentWorldWritable = mode !== null && (mode & 0o002) !== 0;
    } catch { /* unreadable parent — cannot claim it is world-writable */ }
  }
  const appImage = Deno.env.get("APPIMAGE");
  let execPath: string | undefined;
  try {
    execPath = Deno.execPath();
  } catch { /* aio-ok: no read permission — ownership undecidable, no claim */ }
  const warning = unsafeUnpackWarning({
    // A host AppImage's variables, inherited by a plain `deno run` from its
    // terminal, describe the HOST's unpack dir, not ours.
    appImage: appImageOwner(execPath, appImage, appDir) === "own"
      ? appImage
      : undefined,
    appDir,
    expected: dirs.app,
    parentWorldWritable,
  });
  if (!warning) return null;
  // The advice is `TMPDIR=<home>/app <appimage>` — and the AppImage runtime
  // cannot stage into a TMPDIR that does not exist. Nothing else creates it
  // (run.sh does, but this launch did not come through run.sh), so make the
  // advice runnable at the moment it is given.
  try {
    ensureAppPayloadDir(dirs);
  } catch (e) {
    return `${warning}\n  (could not create ${dirs.app}: ${thrownText(e)})`;
  }
  return warning;
}

/** What `meta.json` records: enough for `am restore` to refuse the wrong archive
 *  and to warn when a backup is newer than the binary reading it. */
export type AppMeta = {
  appId: string;
  /** The profile this folder is the home of (`--profile`); absent = none.
   *  Read before the database opens — see {@linkcode homeOwnerError}. */
  profile?: string;
  /** The aio version that last wrote this directory. */
  aio: string;
  /** App version (`config.appVersion`) when known. */
  app?: string;
  createdAt: string;
  updatedAt: string;
  /** The state database's absolute path when `dbPath` put it OUTSIDE
   *  `<data>/` — the one record `am backup` / `am restore` have of where the
   *  database and its journal live. Absent = the database is in `<data>/`. */
  dbPath?: string;
};

/** The suffixes of the files beside a state database that belong to it: the
 *  WAL/SHM, the integrity snapshot, and — with `dbPath` — the action journal
 *  (`<dbPath>.journal`) and its sidecars. What `am backup` copies from an
 *  {@linkcode AppMeta.dbPath} and `am restore` puts back. */
export const DB_FILE_SUFFIXES = [
  "",
  "-wal",
  "-shm",
  ".snapshot",
  ".journal",
  ".journal.base",
  ".journal.wm",
  ".journal.replayed",
] as const;

/** `dbPath` resolved, when it names an on-disk database outside `<data>/`;
 *  else undefined (unset, in-memory, or inside `<data>/` — which a backup of
 *  `<data>/` already covers). Pure. */
export function externalDbPath(
  dirs: Pick<AppDirs, "data">,
  dbPath: string | undefined,
): string | undefined {
  if (!dbPath || dbPath.startsWith(":memory:") || dbPath.startsWith("file:")) {
    return undefined;
  }
  const abs = resolve(dbPath);
  const rel = relative(resolve(dirs.data), abs);
  return rel === ".." || rel.startsWith(".." + SEPARATOR) || isAbsolute(rel)
    ? abs
    : undefined;
}

/** Write/refresh `meta.json`. Best-effort: a read-only home must never fail a
 *  boot — the app runs fine without it, only `am restore` loses a safety check.
 *  A write that did not land is said once, as a warning. */
export function writeAppMeta(
  dirs: AppDirs,
  info: {
    appId: string;
    aio: string;
    app?: string;
    profile?: string;
    dbPath?: string;
  },
): void {
  try {
    const now = new Date().toISOString();
    let createdAt = now;
    try {
      const prev = JSON.parse(Deno.readTextFileSync(dirs.meta)) as AppMeta;
      if (typeof prev.createdAt === "string") createdAt = prev.createdAt;
    } catch { /* first write, or unreadable — treat as new */ }
    const meta: AppMeta = { ...info, createdAt, updatedAt: now };
    // Whole or not at all: a private temp (createNew — never an existing
    // file, never through a planted link) renamed over the name. An in-place
    // rewrite could be read half-written — by `am backup`'s copy, or by the
    // next boot's `createdAt` read — and a `meta.json` symlink was written
    // THROUGH; rename replaces the link itself.
    // A process killed between the write and the rename leaves its tmp:
    // swept here (the boot's only writer runs under the singleton lock), by
    // the shared rule — exact name shape, regular file, ours, and older than
    // this process, so a live writer's tmp is never taken.
    sweepStaleTmps(dirname(dirs.meta), [uuidTmpBefore(basename(dirs.meta))]);
    const tmp = `${dirs.meta}.${crypto.randomUUID()}.tmp`;
    try {
      Deno.writeTextFileSync(tmp, JSON.stringify(meta, null, 2) + "\n", {
        createNew: true,
        mode: 0o600,
      });
      renameOverSync(tmp, dirs.meta);
    } catch (e) {
      try {
        Deno.removeSync(tmp);
      } catch { /* aio-ok: never created, or already renamed */ }
      throw e;
    }
  } catch (e) {
    // Never a reason to fail the boot — and never silent: a stale record
    // makes `am restore` compare against the wrong version.
    log.warn(
      "meta",
      `${dirs.meta} was not updated (${
        e instanceof Error ? e.message : String(e)
      }) — the app runs without it; \`am restore\` checks a backup against ` +
        `what this file says.`,
    );
  }
}

// ── The workspace share ──────────────────────────────────────────────────────
//
// Two apps in one repository want one `shared/` — pure modules, a type
// package, a stylesheet. Browser-reachable imports may not leave the app root
// (it is an HTTP root, and a symlink out of it is refused — correctly), so a
// field app generated `client/src/shared/` by copy and policed it with a test.
//
// `"share": ["../shared"]` in deno.json is the sanctioned spelling. ONE fact,
// read by both worlds: the DEV server serves each share at `/<basename>/…`
// and the BUNDLER resolves the same `/<basename>/…` import to the directory,
// so a single import spelling works everywhere. The declaration is validated
// ONCE, here, and refused loudly: a share that does not exist, or that leaves
// the repository, is a config error, not a 404 at the first import.
//
// What it is NOT: a way to serve arbitrary directories. Never the control
// plane (the trojan and `/__aio/*` never touch a static root), never a
// symlink escape (every containment guard baseDir has applies to a share
// unchanged), never outside the repository root.

export type ShareRoot = {
  /** The URL prefix both worlds use — `/<basename of dir>`. */
  prefix: string;
  /** The absolute, real directory. */
  dir: string;
  /** As written in deno.json, for messages. */
  declared: string;
};

/** The repository root `root` belongs to: the nearest ancestor holding
 *  `.git`, else `root` itself (a project that is not a checkout has no wider
 *  boundary than its own directory). */
export function repoRootOf(
  root: string,
  exists: (p: string) => boolean = existsSyncSafe,
): string {
  let dir = resolve(root);
  for (let i = 0; i < 64; i++) {
    if (exists(join(dir, ".git"))) return dir;
    const up = resolve(dir, "..");
    if (up === dir) break;
    dir = up;
  }
  return resolve(root);
}

function existsSyncSafe(p: string): boolean {
  try {
    Deno.lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

/** Resolve and validate deno.json `share`. Pure given its probes; throws an
 *  Error whose message names the entry, the resolved path and the fix.
 *
 *  `root` is the directory of the deno.json the entries are written in. */
export function resolveShare(
  root: string,
  raw: unknown,
  probe: {
    isDirectory?: (p: string) => boolean;
    realPath?: (p: string) => string;
    repoRoot?: string;
  } = {},
): ShareRoot[] {
  if (raw === undefined || raw === null) return [];
  if (
    !Array.isArray(raw) || raw.some((e) => typeof e !== "string" || !e.trim())
  ) {
    throw new Error(
      `deno.json "share" must be an array of directory paths, relative to ` +
        `deno.json — e.g. "share": ["../shared"] (got ${JSON.stringify(raw)})`,
    );
  }
  const isDirectory = probe.isDirectory ?? ((p: string) => {
    try {
      return Deno.statSync(p).isDirectory;
    } catch {
      return false;
    }
  });
  const realPath = probe.realPath ?? ((p: string) => Deno.realPathSync(p));
  const repo = realPath(probe.repoRoot ?? repoRootOf(root));
  // SEPARATOR, not "/": `resolve`/`realPathSync` answer with `\` on Windows,
  // and a `/`-suffixed prefix made `C:\repo\shared`.startsWith(`C:\repo/`)
  // false — every sub-directory share was refused on Windows. Same rule as
  // paths.ts.
  const repoPfx = repo.endsWith(SEPARATOR) ? repo : repo + SEPARATOR;
  const out: ShareRoot[] = [];
  for (const declared of raw as string[]) {
    const abs = resolve(root, declared);
    if (!isDirectory(abs)) {
      throw new Error(
        `deno.json "share": "${declared}" is not a directory (resolved to ` +
          `${abs}). A share is a directory the app imports from as ` +
          `"/${basename(abs)}/…"; fix the path, or remove the entry.`,
      );
    }
    const real = realPath(abs);
    if (real !== repo && !real.startsWith(repoPfx)) {
      throw new Error(
        `deno.json "share": "${declared}" resolves to ${real}, OUTSIDE the ` +
          `repository root ${repo}. A share may only point inside the ` +
          `repository (through a symlink or not); move the directory in, or ` +
          `vendor it.`,
      );
    }
    const prefix = "/" + basename(abs);
    const dup = out.find((s) => s.prefix === prefix);
    if (dup) {
      throw new Error(
        `deno.json "share": "${declared}" and "${dup.declared}" would both ` +
          `be served as "${prefix}/…" — a share is addressed by its ` +
          `directory name, so two shares need two names.`,
      );
    }
    out.push({ prefix, dir: real, declared });
  }
  return out;
}

/** Which share, if any, an import or URL path belongs to, and the path
 *  inside it. Pure. `/shared/x.ts` → `{ share, rel: "x.ts" }`. */
export function matchShare(
  shares: readonly ShareRoot[],
  path: string,
): { share: ShareRoot; rel: string } | null {
  for (const share of shares) {
    if (path === share.prefix) return { share, rel: "" };
    // aio-ok: path-split — a URL path under a share prefix
    if (path.startsWith(share.prefix + "/")) {
      return { share, rel: path.slice(share.prefix.length + 1) };
    }
  }
  return null;
}
