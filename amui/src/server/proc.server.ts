// Process + filesystem control for a project — server-side, dynamic-imported.
// Every path operation is confined to the project dir (no traversal), spawns
// are detached so a started app survives amui, and outputs are size-capped.
import {
  fromFileUrl,
  isAbsolute,
  join,
  normalize,
  relative,
  SEPARATOR,
  SEPARATOR_PATTERN,
} from "@std/path";
import { appDirs } from "aio/server";
// THE entry rule and THE home rule, imported rather than restated — see
// `resolveEntry` and `findRepoRoot` below.
import { homedir, resolveEntryPath } from "../../../src/server/paths.ts";
// THE name `am start` tells a child its stdout is a log file by.
import { STDOUT_IS_LOG_ENV } from "../../../src/diagnostics/logger-format.ts";
// THE detached launch and THE reader of what it captured — `am start`'s own.
import {
  childSaid,
  detachedSpawnSpec,
  launchDetached,
  SLOW_START_WAIT_MS,
  slowStartReason,
} from "../../../src/am/am-cmd-process.ts";
// THE command word an app's `dev` task gives its entry (`serve`), and THE
// rule for which flags are Deno's (they go before the entry).
import {
  entryTaskWords,
  isDenoRuntimeFlag,
} from "../../../src/am/am-launch.ts";
// THE launch record `am start` writes and `am restart` replays — read,
// merged, matched to an instance and written by `am`'s own functions.
import {
  instances as instancesSync,
  type LaunchInfo,
  readLaunchInfo,
  writeLaunchInfo,
} from "../../../src/server/single-instance-lock.ts";
import { mergeLaunchFlags } from "../../../src/am/am-cmd-process.ts";
import { restartEntry } from "../../../src/am/am-cmd-start.ts";
import {
  captureLaunchEnv,
  envReplay,
  startedByOf,
  withEnv,
} from "../../../src/am/am-instance.ts";
import { readDenoJsonSync } from "../../../src/server/deno-json.ts";
import { canonDir, pathKey, pathOf, readProjectMeta } from "./scan.server.ts";

type OS = typeof Deno.build.os;

const LOG_MAX = 200_000; // cap captured task output
const VIEW_MAX = 2_000_000; // 2 MB — files larger than this show a size notice

/** Resolve `rel` INSIDE `root`, or null if it escapes (path-traversal guard). */
function safeJoin(root: string, rel: string): string | null {
  const abs = normalize(join(root, rel));
  const r = relative(root, abs);
  if (r.startsWith("..") || isAbsolute(r)) return null;
  return abs;
}

/** Resolve a project's dev entry — literally the rule `am start` applies, by
 *  CALLING it: `resolveEntryPath` (src/server/paths.ts) is the framework's one
 *  answer to "where does this app start", read by `am start`, `am fix` and the
 *  build alike.
 *
 *  amui used to restate the rule: it probed four filenames
 *  (`src/app.ts`, `src/main.ts`, `app.ts`, `main.ts`) and ignored the app's
 *  DECLARED `deno.json` `"entry"`, so the two disagreed on any app that
 *  renamed its entry — `am start` ran it, amui's Start button answered "no
 *  entry (src/app.ts) found", and where a stale `src/app.ts` was still lying
 *  around amui launched the WRONG file. Restating it a second time (declared
 *  first, THEN the four names) only moved the disagreement to an app whose
 *  entry is `main.ts`: still two lists, still able to drift. There is one list
 *  now, and it lives in the framework.
 *
 *  A declared-but-missing entry is a refusal, never a silent fallback: guessing
 *  is what launched the stale file.
 *
 *  Returns a PROJECT-RELATIVE path — the spawn below runs with `cwd: dir`.
 *  `am`'s own `resolveEntry` returns the same file resolved against the project
 *  root; `tests/amui-manager.test.ts` pins the two against each other as
 *  absolute paths, so neither can move alone.
 *
 *  Exported so the agreement with `am` is testable rather than asserted. */
export async function resolveEntry(
  dir: string,
): Promise<{ ok: true; entry: string } | { ok: false; error: string }> {
  const declared = (await readProjectMeta(dir)).entry;
  const entry = resolveEntryPath({ entry: declared ?? undefined });
  try {
    await Deno.stat(join(dir, entry));
    return { ok: true, entry };
  } catch {
    return {
      ok: false,
      error: declared
        ? `deno.json declares "entry": "${declared}", but that file does ` +
          `not exist — fix the entry (amui will not guess another file)`
        : `no entry found — add "entry" to deno.json, or create ${entry}`,
    };
  }
}

/** amui's OWN launcher artifact for `dir`, deliberately still project-local:
 *  writing it to `~/.<appId>/logs/stdout.log` (where `am start` now writes)
 *  would mean inferring the appId from deno.json here, and a second copy of
 *  that rule silently puts the log in the wrong directory when the two
 *  disagree. `am` does it because `resolveAmAppId()` is right there; amui has
 *  no such handle. It is read back by `awaitBoot`, and only until the app
 *  writes its own logs. */
export const startLogPath = (dir: string): string =>
  join(dir, ".aio-amui-start.log");

/** amui's launcher capture for a KNOWN instance (a restart: the lock named
 *  its appId and home) — in that instance's own log dir, beside `am start`'s
 *  `stdout.log`. The per-directory {@link startLogPath} is one file for every
 *  instance run from a directory: a restart of a `--profile=dev` instance
 *  wrote its stdout there, and the DEFAULT instance's Logs tab showed it under
 *  the default instance's name. Null when that home is not there (never
 *  created here: a home is the app's to make) — the per-directory file then. */
export function instanceLogPath(appId: string, home?: string): string | null {
  const dirs = appDirs(appId, home);
  try {
    if (!Deno.statSync(dirs.home).isDirectory) return null;
    Deno.mkdirSync(dirs.logs, { recursive: true });
    return join(dirs.logs, "amui-stdout.log");
  } catch {
    return null; // aio-ok: no home to write into — the per-directory capture
  }
}

/** The recorded launch (`~/.<appId>/launch.json`, what `am start` — or an
 *  earlier amui start — wrote) when it is THIS instance's: same directory,
 *  the default home (the only one the record lives in), and a process the
 *  record names, by `am`'s own decider (`startedByOf`: a record of a
 *  DIFFERENT process — an app later run from a terminal — is not replayed;
 *  an older record without a pid is, exactly as `am restart` does). */
export function launchRecordFor(
  dir: string,
  inst: { appId: string; pid: number; home?: string },
): LaunchInfo | null {
  const info = readLaunchInfo(inst.appId);
  if (!info?.cwd || canonDir(info.cwd) !== canonDir(dir)) return null;
  const home = inst.home ?? appDirs(inst.appId).home;
  if (canonDir(home) !== canonDir(appDirs(inst.appId).home)) return null;
  const lock = instancesSync(inst.appId).find((i) => i.pid === inst.pid);
  if (lock && startedByOf(lock, info) === "other") return null;
  return info;
}

/** The environment a process amui launches for a project runs with: amui's
 *  own, minus what describes AMUI's process. After a dev restart amui is a
 *  supervised child whose env carries its port (`AIO_PORT`), its supervisor's
 *  pid and the supervised flag — inherited, the app bound amui's port (and
 *  was refused) and would die with amui's supervisor. */
function projectEnv(): Record<string, string> {
  const env = Deno.env.toObject();
  delete env.AIO_PORT;
  delete env.AIO_PARENT_PID;
  delete env.AIO_DEV_SUPERVISED;
  return env;
}

/** Start a project's app (detached — survives amui). Returns { ok, pid?, error? }.
 *  `client` picks the shell (browser is safe/instant; others as-is). */
export async function startApp(
  dir: string,
  client: ReturnType<typeof launchClient> = "browser",
  /** The profile to boot under (`--profile=<name>`) — a restart of a
   *  profile instance must come back as that instance. */
  profile?: string,
  /** The instance's data home and app id: a `--home=<dir>` instance records
   *  its home but no profile, and a restart without it booted the DEFAULT
   *  instance — another state.db under the same row. Passed as `--home` when
   *  it is not the app's default home (the rule `am`'s stopCommandFor uses). */
  instance?: { home?: string; appId?: string },
  /** The launch this instance was started with ({@link launchRecordFor}) —
   *  its flags (`--env-file`, `--port`, `--expose`, …), entry and start env
   *  are replayed, as `am restart` replays them. A restart that dropped them
   *  came back on another port, unexposed, without its env file. */
  recorded?: LaunchInfo | null,
): Promise<{
  ok: boolean;
  pid?: number;
  error?: string;
  /** Where the child's stdout went — what `awaitBoot` reads back. */
  logFile?: string;
  /** What was launched, as a launch record states it (see recordLaunch). */
  launch?: { flags: string[]; entry: string; env: Record<string, string> };
  /** What the replay could not honour — said to the user, never dropped. */
  notes?: string[];
}> {
  const notes: string[] = [];
  const re = restartEntry(undefined, recorded ?? null, dir, (p) => {
    try {
      return Deno.statSync(p).isFile;
    } catch {
      return false; // aio-ok: missing — said below as `gone`
    }
  });
  if (re.gone) {
    notes.push(`the recorded entry ${re.gone} is gone — the default entry`);
  }
  const resolved = re.entry !== undefined
    ? { ok: true as const, entry: re.entry }
    : await resolveEntry(dir);
  if (!resolved.ok) return { ok: false, error: resolved.error };
  const entry = resolved.entry;
  const logFile = (instance?.appId &&
    instanceLogPath(instance.appId, instance.home)) || startLogPath(dir);
  const home = !profile && instance?.home && instance.appId &&
      normalize(instance.home) !== normalize(appDirs(instance.appId).home)
    ? instance.home
    : undefined;
  // amui's own flags win over a recorded one of the same name (they name THIS
  // instance); every other recorded flag is replayed — `am`'s merge rule.
  const own = [
    `--client=${client}`,
    ...(profile ? [`--profile=${profile}`] : []),
    ...(home ? [`--home=${home}`] : []),
  ];
  const flags = recorded?.flags.length
    ? mergeLaunchFlags(recorded.flags, own).launch
    : own;
  // Deno's own flags (`--env-file`, …) before the entry, where Deno reads
  // them; everything after a bare `--` is the app's, verbatim.
  const end = flags.indexOf("--");
  const head = end === -1 ? flags : flags.slice(0, end);
  const tail = end === -1 ? [] : flags.slice(end);
  const env = envReplay(recorded?.env, projectEnv());
  if (env.notReplayed.length) {
    notes.push(`start env not replayed: ${env.notReplayed.join(", ")}`);
  }
  const childEnv = withEnv(projectEnv(), env.set);
  // THE launcher `am start` uses, called rather than restated: amui built its
  // own `sh -c "nohup … & echo $!"` line here, and there is no `sh` on
  // Windows — Start and Restart failed outright there. `"deno"` from PATH, not
  // the default `Deno.execPath()`: a compiled amui's execPath is amui itself.
  const spec = detachedSpawnSpec(
    Deno.build.os,
    [
      "run",
      "-A",
      "--unstable-kv",
      ...head.filter(isDenoRuntimeFlag),
      entry,
      // The cli scaffold routes on `Deno.args[0]`: without its dev task's
      // `serve` it exited "missing command" and Start never came up.
      ...entryTaskWords(devTaskOf(dir), join(dir, entry), dir),
      ...head.filter((a) => !isDenoRuntimeFlag(a)),
      ...tail,
    ],
    logFile,
    "deno",
  );
  try {
    const pid = await launchDetached(spec, logFile, {
      cwd: dir,
      // Told, exactly as `am start` tells it, that its stdout is a log FILE:
      // without this an `--expose` banner's share-link token and pair code
      // were written to `.aio-amui-start.log` in clear.
      env: { ...childEnv, [STDOUT_IS_LOG_ENV]: "1" },
      clearEnv: true,
    });
    return {
      ok: true,
      pid,
      logFile,
      launch: { flags, entry, env: childEnv },
      ...(notes.length ? { notes } : {}),
    };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

/** Leave a launch record for the instance amui just booted from `dir`, as
 *  `am start` does — so a later Restart (amui's or `am restart`) replays
 *  what it was started with. Only for a default-home instance: that is the
 *  one home the record lives in, and writing it for a profile instance would
 *  replace the default instance's. Returns `writeLaunchInfo`'s refusal, said
 *  by the caller, or null. */
export function recordLaunch(
  dir: string,
  before: readonly number[],
  launch: { flags: string[]; entry: string; env: Record<string, string> },
): string | null {
  const cd = canonDir(dir);
  const inst = instancesSync().find((i) =>
    i.alive && i.status === "started" && canonDir(i.cwd) === cd &&
    !before.includes(i.pid)
  );
  if (!inst) return null;
  if (canonDir(inst.home ?? "") !== canonDir(appDirs(inst.appId).home)) {
    return null;
  }
  return writeLaunchInfo(inst.appId, {
    flags: launch.flags,
    entry: launch.entry,
    cwd: cd,
    env: captureLaunchEnv(launch.env),
    // The lock's own identity — what `startedByOf` matches a record to.
    pid: inst.pid,
    ...(inst.startToken !== undefined ? { startToken: inst.startToken } : {}),
    ...(inst.startEpoch !== undefined ? { startEpoch: inst.startEpoch } : {}),
  });
}

/** The project's `dev` task line, if it declares one. */
function devTaskOf(dir: string): string | undefined {
  try {
    const tasks = readDenoJsonSync(dir)?.config.tasks as
      | Record<string, unknown>
      | undefined;
    return typeof tasks?.dev === "string" ? tasks.dev : undefined;
  } catch {
    return undefined; // aio-ok: an unreadable deno.json — resolveEntry said it
  }
}

/** Stop a running app: trojan shutdown first (graceful), SIGTERM as fallback. */
export async function stopApp(
  port: number,
  appId: string,
  pid: number,
): Promise<{ ok: boolean; error?: string }> {
  try {
    const { trojanPost } = await import("./control.server.ts");
    // By pid: a zero-port profile instance's Stop otherwise reached the
    // DEFAULT instance's socket and shut the sibling down, reporting success.
    const r = await trojanPost(
      port,
      "shutdown",
      undefined,
      appId,
      undefined,
      pid,
    );
    if (r.ok) return { ok: true };
  } catch { /* fall through to signal */ }
  // Only a pid a live lock of THIS app still names: `instances()` judges the
  // owner by its recorded start identity, so a row whose instance died after
  // it was listed — its pid since reused by an unrelated process — is not
  // signalled. SIGTERM on the bare pid killed that stranger.
  const { instances } = await import("./control.server.ts");
  if (!instances(appId).some((i) => i.alive && i.pid === pid)) {
    return {
      ok: false,
      error: `pid ${pid} is no longer a running ${appId} instance — ` +
        `nothing was signalled`,
    };
  }
  try {
    Deno.kill(pid, "SIGTERM");
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

// ── boot / shutdown verification ─────────────────────────────────────────────
//
// "started" has to MEAN started, and "stopped" has to mean stopped. amui used
// to spawn (or signal), sleep a fixed 2.5s/0.6s, rescan, and then report
// success unconditionally — so an app that died on boot (port taken, bad
// import, a throw in a cell) painted a green "started <app>" next to a stopped
// dot, and an app that ignored SIGTERM reported "stopped <app>" while still
// serving. The lock registry is the SAME decider `discoverProjects` uses, so
// polling it can never disagree with the list the user is looking at — and it
// is cheap (no disk walk), which is what makes waiting for the real answer
// affordable where a fixed sleep was not.
const BOOT_TIMEOUT_MS = 10_000; // same budget as `am start --wait`'s default
const DOWN_TIMEOUT_MS = 5_000;
const REGISTRY_POLL_MS = 150;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The pids registered as running from `dir`. */
export async function pidsAt(dir: string): Promise<number[]> {
  const { instances } = await import(
    "./control.server.ts"
  );
  // Physical paths on both sides: the lock records `Deno.cwd()`, and `dir`
  // may be spelled through a symlink (see canonDir).
  const cd = canonDir(dir);
  return instances().filter((i) => i.alive && canonDir(i.cwd) === cd).map((
    i,
  ) => i.pid);
}

/** Is an app registered as running from `dir` — `pid` when given (one
 *  instance of several in a directory), else any, and never one of
 *  `except` (the instances that were already there before a start).
 *  `served`: only a lock that reached `started`. An app takes its lock at
 *  `starting`, BEFORE its config is checked — so a boot that was then refused
 *  (no App.tsx, a bad option) read as up, and amui said "started" over an app
 *  that had already exited. */
async function registeredAt(
  dir: string,
  pid?: number,
  except?: readonly number[],
  served = false,
): Promise<boolean> {
  const { instances } = await import("./control.server.ts");
  const cd = canonDir(dir);
  return instances().some((i) =>
    i.alive && canonDir(i.cwd) === cd && (!served || i.status === "started") &&
    (pid === undefined || i.pid === pid) && !except?.includes(i.pid)
  );
}

/** The client a launch boots: on a restart, the instance's RECORDED one (a
 *  server-only service restarted as `browser` was refused for having no
 *  App.tsx, and an electron app came back as a browser tab); on a start, a
 *  headless client the project declares; else `browser` — amui never opens a
 *  window on its own. Pure. */
export function launchClient(
  recorded: string | undefined,
  declared: string | null | undefined,
): "browser" | "electron" | "server-only" | "cli" {
  // The runtime's own reading of deno.json `client`: "server" (what
  // `am create --target=server` writes) and "server-only" are no UI.
  const c = recorded ??
    (declared === "server" || declared === "server-only"
      ? "server-only"
      : declared === "cli"
      ? "cli"
      : undefined);
  return c === "electron" || c === "server-only" || c === "cli" ? c : "browser";
}

/** The reason a boot failed, out of the launcher's captured output — pure.
 *
 *  It was simply the last `n` lines, and the last lines of a crash are its
 *  STACK: `error: Uncaught (in promise) AddrInUse: Address already in use`
 *  followed by six `    at …` frames came out as six frames, and the one line
 *  that said what happened was cut off above them. So: the lines that name an
 *  error (`error:` / `TypeError:` and kin, an `ERROR` log level, `not found`,
 *  `Uncaught`) win, the last `n` of them; failing that, the last `n` lines that
 *  are not stack frames; failing that, the last `n` lines. */
export function startFailureReason(text: string, n = 6): string {
  const lines = logLinesOf(text);
  const frame = /^\s+at\s/;
  const named = lines.filter((l) =>
    !frame.test(l) &&
    (/error:|not found|uncaught/i.test(l) || /\bERROR\b/.test(l))
  );
  const prose = lines.filter((l) => !frame.test(l));
  const pick = named.length ? named : prose.length ? prose : lines;
  return pick.slice(-n).join(" · ").slice(0, 600);
}

/** Why the app amui launched from `dir` failed to boot — see
 *  {@link startFailureReason}. The launcher's capture is the only place that
 *  reason exists (the app died before it could write its own logs). Empty when
 *  nothing was captured. */
export function startLogTail(
  dir: string,
  n = 6,
  /** The capture this launch wrote (`startApp`'s `logFile`). */
  logFile = startLogPath(dir),
): Promise<string> {
  // Both files: on Windows the launcher splits stderr into `<log>.err`, and
  // the reason a boot failed is there.
  return Promise.resolve(
    startFailureReason(childSaid(logFile).text, n),
  );
}

/** Wait for a freshly-spawned app to REGISTER as running. Resolves as soon as
 *  it does; gives up early when its process is already gone.
 *
 *  A child whose log says it is still fetching (Deno downloading the app's
 *  modules on a first run, the Electron runtime) has not begun to boot: it
 *  gets `am start`'s longer bound, by `am start`'s own rule
 *  (`slowStartReason`) — the default bound read such a start as failed and
 *  left the app coming up behind a "failed to start". */
export async function awaitBoot(
  dir: string,
  pid?: number,
  timeoutMs = BOOT_TIMEOUT_MS,
  /** Pids already registered from `dir` before the spawn — a sibling that
   *  was up all along is not this boot succeeding. */
  before?: readonly number[],
  /** The bound for a start whose log says it is still fetching. */
  slowWaitMs = SLOW_START_WAIT_MS,
  /** The capture this launch wrote (`startApp`'s `logFile`). */
  logFile = startLogPath(dir),
): Promise<{ up: true } | { up: false; reason: string }> {
  const { isProcessAlive } = await import(
    "./control.server.ts"
  );
  const startedAt = Date.now();
  let deadline = startedAt + timeoutMs;
  let slow = false;
  let died = false;
  while (Date.now() < deadline) {
    await sleep(REGISTRY_POLL_MS);
    if (await registeredAt(dir, undefined, before, true)) return { up: true };
    if (pid !== undefined && !isProcessAlive(pid)) {
      died = true;
      break;
    }
    if (!slow && slowStartReason(childSaid(logFile).text)) {
      slow = true;
      timeoutMs = Math.max(timeoutMs, slowWaitMs);
      deadline = startedAt + timeoutMs;
    }
  }
  const tail = await startLogTail(dir, 6, logFile);
  const why = died
    ? "the process exited before the app came up"
    : `no app came up from this directory within ${
      Math.round(timeoutMs / 1000)
    }s`;
  return {
    up: false,
    reason: tail ? `${why} — ${tail}` : `${why} (check ${logFile})`,
  };
}

/** Wait for a running app to DEREGISTER. `false` = still up at the deadline. */
export async function awaitDown(
  dir: string,
  timeoutMs = DOWN_TIMEOUT_MS,
  /** The ONE instance being stopped. Without it, any instance from `dir`
   *  counts — and a sibling that stays up reads as a stop that failed. */
  pid?: number,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!(await registeredAt(dir, pid))) return true;
    await sleep(REGISTRY_POLL_MS);
  }
  return !(await registeredAt(dir, pid));
}

const TASK_TIMEOUT = 300_000; // 5 min hard cap — no task hangs amui forever

/** Run `deno task <task>` in the project; capture combined output (capped).
 *  ALWAYS terminates: killed on `signal` abort (user cancel) or after
 *  TASK_TIMEOUT. `ended` says why ("" = ran to completion). This is what keeps
 *  a long-running task (dev/watch/live) from wedging the runner forever. */
export async function runTask(
  dir: string,
  task: string,
  signal?: AbortSignal,
  timeoutMs = TASK_TIMEOUT,
): Promise<
  {
    ok: boolean;
    code: number;
    output: string;
    ended: "" | "cancelled" | "timeout";
  }
> {
  let child: Deno.ChildProcess;
  try {
    child = new Deno.Command("deno", {
      args: ["task", task],
      cwd: dir,
      env: projectEnv(),
      clearEnv: true,
      stdout: "piped",
      stderr: "piped",
      stdin: "null",
    }).spawn();
  } catch (e) {
    return {
      ok: false,
      code: -1,
      output: `failed to spawn: ${e instanceof Error ? e.message : e}`,
      ended: "",
    };
  }
  let ended: "" | "cancelled" | "timeout" = "";
  let sigkillTimer: ReturnType<typeof setTimeout> | undefined;
  const kill = () => {
    try {
      child.kill("SIGTERM");
    } catch { /* already gone */ }
    // Escalate if it ignores SIGTERM (timer cleared in finally once it exits).
    sigkillTimer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch { /* gone */ }
    }, 2000);
  };
  const onAbort = () => {
    ended = "cancelled";
    kill();
  };
  signal?.addEventListener("abort", onAbort);
  const timer = setTimeout(() => {
    ended = "timeout";
    kill();
  }, timeoutMs);
  try {
    const out = await child.output();
    const text = new TextDecoder().decode(out.stdout) +
      new TextDecoder().decode(out.stderr);
    return {
      ok: !ended && out.code === 0,
      code: ended ? -1 : out.code,
      output: text.length > LOG_MAX ? text.slice(-LOG_MAX) : text,
      ended,
    };
  } finally {
    clearTimeout(timer);
    if (sigkillTimer !== undefined) clearTimeout(sigkillTimer);
    signal?.removeEventListener("abort", onAbort);
  }
}

export interface FileNode {
  path: string; // relative to project root
  name: string;
  dir: boolean;
}

const FILE_CAP = 1200; // max nodes surfaced (keeps the tree responsive)
const FILE_DEPTH = 6; // max recursion depth

/** Directories amui must never list, read, or copy into cell state — whatever
 *  root it is pointed at. Not "not worth showing": these hold the machine
 *  owner's private keys and cloud credentials, and amui's file viewer reads a
 *  file's TEXT into synced cell state and from there into the DOM. A tree walk
 *  that can reach them is an exfiltration path, so the refusal lives next to
 *  the walk AND next to the read (`readFile`), not in the caller. */
const SECRET_DIRS = new Set([".ssh", ".aws", ".gnupg"]);

// Directories never worth showing a developer: VCS, deps, build output, caches.
const IGNORE_DIRS = new Set([
  ...SECRET_DIRS,
  "node_modules",
  "dist",
  "build",
  "out",
  ".git",
  ".aio",
  ".cache",
  ".venv",
  "venv",
  "vendor",
  "dep", // aio apps mirror the framework into dep/ — huge, not their code
  "target", // rust
  "coverage",
  "cov_profile",
  "pkg-web",
  ".next",
  ".turbo",
]);
const isJunkFile = (n: string) =>
  n === "data.db" || n.endsWith(".db-wal") || n.endsWith(".db-shm") ||
  n.endsWith(".lock") || n.endsWith(".log");

export interface RuntimeInfo {
  kind: "dev" | "compiled" | "appimage" | "unknown";
  root: string; // the dir whose files ARE the runtime (what App Files lists)
  exe: string | null; // the running executable
  label: string; // human summary for the header
}

/** A running app's RUNTIME (what's actually executing), from its executable
 *  and cwd: dev = deno running source (runtime = its cwd), AppImage = the
 *  mounted squashfs (unpacked contents + location), a `deno compile` binary =
 *  the binary's dir. No executable known → the project dir. Pure; `os` is the
 *  OS the paths come from. */
export function runtimeOf(
  os: OS,
  exe: string | null,
  cwd: string | null,
  projectDir: string,
): RuntimeInfo {
  if (!exe) {
    return {
      kind: "unknown",
      root: projectDir,
      exe: null,
      label: "runtime = project dir",
    };
  }
  // AppImage: the exe lives under a /tmp/.mount_XXXX squashfs mount.
  const mount = exe.match(/^(.*\/\.mount_[^/]+)\//);
  if (mount) {
    return {
      kind: "appimage",
      root: mount[1]!,
      exe,
      label: `AppImage — unpacked at ${mount[1]}`,
    };
  }
  const P = pathOf(os);
  if (P.basename(exe).startsWith("deno")) {
    return {
      kind: "dev",
      root: cwd ?? projectDir,
      exe,
      label: "dev — deno running from source",
    };
  }
  // Standalone compiled binary — its own directory is the runtime root.
  return {
    kind: "compiled",
    root: P.dirname(exe),
    exe,
    label: `compiled binary — ${exe}`,
  };
}

/** The executable and cwd of `pid`, asked the way each OS answers: `/proc` on
 *  Linux; kernel32 on Windows and `ps -o comm=` on macOS, neither of which
 *  gives the cwd away (the caller's project dir stands in — for a dev app that
 *  IS the cwd its lock recorded). */
async function processPaths(
  pid: number,
): Promise<{ exe: string | null; cwd: string | null }> {
  if (Deno.build.os === "windows") {
    const { winProcExe } = await import("./win-proc.server.ts");
    return { exe: winProcExe(pid), cwd: null };
  }
  if (Deno.build.os === "darwin") {
    const out = await new Deno.Command("ps", {
      args: ["-o", "comm=", "-p", String(pid)],
      stdout: "piped",
      stderr: "null",
    }).output();
    return {
      exe: new TextDecoder().decode(out.stdout).trim() || null,
      cwd: null,
    };
  }
  const readLink = async (p: string) => {
    try {
      return await Deno.readLink(p);
    } catch {
      return null;
    }
  };
  return {
    exe: await readLink(`/proc/${pid}/exe`),
    cwd: await readLink(`/proc/${pid}/cwd`),
  };
}

/** Inspect a running app's process to describe its RUNTIME — see
 *  {@linkcode runtimeOf}. Falls back to the project dir. */
export async function runtimeInfo(
  pid: number,
  projectDir: string,
): Promise<RuntimeInfo> {
  const { exe, cwd } = await processPaths(pid);
  return runtimeOf(Deno.build.os, exe, cwd, projectDir);
}

/** How far above the app amui will look for an enclosing repo. A monorepo puts
 *  an app a handful of directories under its root; twelve levels was not a
 *  bound, it was "keep going". */
const REPO_WALK_MAX = 6;

/** The directories {@linkcode findRepoRoot} may accept, nearest first: `dir`
 *  and its ancestors, at most `max` of them, never the home directory or
 *  anything above it, never the filesystem root. Pure — `os` decides what a
 *  parent is and whether case tells two paths apart. */
export function repoCandidates(
  os: OS,
  dir: string,
  home: string,
  max = REPO_WALK_MAX,
): string[] {
  const P = pathOf(os);
  const out: string[] = [];
  let cur = dir;
  for (let i = 0; i < max; i++) {
    if (home && pathKey(os, cur) === pathKey(os, home)) break;
    out.push(cur);
    const parent = P.dirname(cur);
    if (parent === cur || parent === P.parse(parent).root) break;
    cur = parent;
  }
  return out;
}

/** Walk up from `dir` to the enclosing git repository root (first ancestor with
 *  a `.git`). Returns null when the app isn't inside a repo. Lets the Codebase
 *  tab show the whole repo when the app is a subdir of a larger monorepo.
 *
 *  It STOPS at the home directory, and never accepts it (or anything above it)
 *  as a repo root. Plenty of people keep their dotfiles in git, and for them
 *  this walked twelve levels up, found `~/.git`, and made the Codebase tab a
 *  browser of the entire home directory — `.ssh/id_rsa` and `.aws/credentials`
 *  listed in the tree, readable in the viewer, and copied into amui's cell
 *  state (and from there into the DOM, and into every synced client). "The
 *  repo that contains the app" is never the home directory; treating it as one
 *  is not a wider view, it is a different thing entirely. */
export async function findRepoRoot(
  dir: string,
  homeDir?: string,
): Promise<string | null> {
  // Taken as an argument (defaulting to the framework's home rule) so a test
  // can pin a fake home WITHOUT mutating `Deno.env` — that is process-global,
  // and this module runs in the same process as every other amui test.
  for (const cur of repoCandidates(Deno.build.os, dir, homeDir ?? homedir())) {
    try {
      const st = await Deno.stat(join(cur, ".git"));
      if (st.isDirectory || st.isFile) return cur; // .git dir or worktree file
    } catch { /* keep walking up */ }
  }
  return null;
}

/** List the project's source tree (whole codebase minus deps/build/VCS junk,
 *  capped). Lets a developer browse everything, not just src/. `truncated` is
 *  true when the cap was hit. */
export async function listFiles(
  dir: string,
): Promise<{ nodes: FileNode[]; truncated: boolean }> {
  const nodes: FileNode[] = [];
  let count = 0;
  let truncated = false;
  async function walk(rel: string, depth: number): Promise<void> {
    if (depth > FILE_DEPTH) return;
    const abs = join(dir, rel);
    let entries: Deno.DirEntry[];
    try {
      entries = [];
      for await (const e of Deno.readDir(abs)) entries.push(e);
    } catch {
      return; // unreadable
    }
    entries.sort((a, b) =>
      (a.isDirectory === b.isDirectory)
        ? a.name.localeCompare(b.name)
        : (a.isDirectory ? -1 : 1)
    );
    for (const e of entries) {
      if (e.isDirectory && IGNORE_DIRS.has(e.name)) continue;
      if (!e.isDirectory && isJunkFile(e.name)) continue;
      if (count >= FILE_CAP) {
        truncated = true;
        return;
      }
      const childRel = rel ? `${rel}/${e.name}` : e.name;
      count++;
      nodes.push({ path: childRel, name: e.name, dir: e.isDirectory });
      if (e.isDirectory) await walk(childRel, depth + 1);
    }
  }
  await walk("", 0);
  return { nodes, truncated };
}

/** Does any segment of `rel` (or of `dir` itself) name a secret directory? */
export function touchesSecretDir(dir: string, rel: string): boolean {
  return `${dir}/${rel}`.split(SEPARATOR_PATTERN).some((seg) =>
    SECRET_DIRS.has(seg)
  );
}

/** The first dot-folder on `rel` (below `root`) that is an aio app home —
 *  it holds `app.key` or the files only aio's boot writes there
 *  (`data/meta.json`, `logs/app.log`) — or null. */
async function appHomeOn(root: string, rel: string): Promise<string | null> {
  let dir = root;
  for (const seg of rel.split(SEPARATOR_PATTERN).slice(0, -1)) {
    dir = join(dir, seg);
    if (!seg.startsWith(".")) continue;
    for (const f of ["app.key", "data/meta.json", "logs/app.log"]) {
      try {
        await Deno.lstat(join(dir, f));
        return dir;
      } catch (e) {
        // Unreadable is not "absent": fail closed. A FILE where a folder on
        // the path should be (`.vscode/data`) is absent.
        if (
          !(e instanceof Deno.errors.NotFound ||
            e instanceof Deno.errors.NotADirectory)
        ) return dir;
      }
    }
  }
  return null;
}

/** Read a file's content (text; oversized/binary files are refused with a
 *  message, not opened; traversal-, symlink- and secret-guarded). */
export async function readFile(
  dir: string,
  rel: string,
): Promise<{
  ok: boolean;
  content?: string;
  truncated?: boolean;
  tooLarge?: boolean;
  binary?: boolean;
  error?: string;
}> {
  const abs = safeJoin(dir, rel);
  if (!abs) return { ok: false, error: "path outside project" };
  // The listing already hides these (SECRET_DIRS), but a path can arrive here
  // from a dispatch amui did not draw — and the whole point is that this file's
  // TEXT ends up in synced cell state and in the DOM. Refused at the read, by
  // name, so the two cannot drift apart.
  if (touchesSecretDir(dir, rel)) {
    return {
      ok: false,
      error:
        `refusing to read ${rel}: amui never opens ${
          [...SECRET_DIRS].join("/")
        } — those hold private keys and cloud credentials, and this viewer copies ` +
        `a file's contents into cell state and into every connected client. ` +
        `Open it in your editor if you need it.`,
    };
  }
  try {
    // Resolve symlinks and re-check containment — safeJoin is lexical, so a
    // symlink INSIDE the project pointing at /etc/passwd would otherwise be
    // readable through the viewer.
    const real = await Deno.realPath(abs);
    const root = await Deno.realPath(dir);
    if (real !== root && !real.startsWith(root + SEPARATOR)) {
      return { ok: false, error: "path outside project" };
    }
    const home = await appHomeOn(root, relative(root, real));
    if (home) {
      return {
        ok: false,
        error: `refusing to read ${rel}: ${home} is an app's data home ` +
          `(app.key, state, logs) — amui never copies those into cell state.`,
      };
    }
    const info = await Deno.stat(real);
    if (info.isDirectory) return { ok: false, error: "is a directory" };
    // Too large to view — refuse with a message rather than freezing the pane
    // (check size via stat, before reading the file into memory).
    if (info.size > VIEW_MAX) {
      return {
        ok: false,
        tooLarge: true,
        error: `too large to view — ${(info.size / 1_048_576).toFixed(1)} MB ` +
          `(limit ${
            (VIEW_MAX / 1_048_576).toFixed(0)
          } MB). Open it in your editor.`,
      };
    }
    const bytes = await Deno.readFile(real);
    // Binary sniff: a NUL byte in the first 8KB → not a text file. Showing it
    // as garbled replacement chars helps no one.
    const probe = bytes.subarray(0, 8192);
    if (probe.includes(0)) {
      return {
        ok: false,
        binary: true,
        error: `binary file (${
          (bytes.length / 1024).toFixed(1)
        } KB) — not shown`,
      };
    }
    const content = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
    const truncated = false;
    return { ok: true, content, truncated };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

/** How `createApp` runs `am create`, from where amui itself was loaded
 *  (`moduleUrl` — this module's `import.meta.url`). From a checkout: that
 *  checkout's `src/am.ts`, mirrored into the new app. From JSR
 *  (`jsr:@riagentic/aio/amui` resolves to `https://jsr.io/@scope/pkg/<ver>/…`):
 *  the SAME release's `am` export — fromFileUrl threw on that URL, so Create
 *  failed with a URL error. Anything else is refused with what to run
 *  instead, rather than guessed. Pure. */
export function amCommand(
  moduleUrl: string,
): { args: (name: string) => string[] } | { error: string } {
  const url = new URL(moduleUrl);
  if (url.protocol === "file:") {
    // decodeURIComponent: a repo path with spaces arrives as %20 in
    // .pathname; passed raw as CLI args it would resolve to a non-existent
    // path.
    const amPath = decodeURIComponent(
      fromFileUrl(new URL("../../../src/am.ts", url)),
    );
    const repoPath = decodeURIComponent(
      fromFileUrl(new URL("../../../", url)),
    );
    return { args: (name) => [amPath, "create", name, `--mirror=${repoPath}`] };
  }
  const jsr = /^https:\/\/jsr\.io\/(@[^/]+\/[^/]+)\/([^/]+)\//.exec(
    url.href,
  );
  if (jsr) {
    // `--jsr`: without it (or `--mirror`) am create needs repoRoot(), which a
    // remote module has no directory for.
    return {
      args: (name) => [`jsr:${jsr[1]}@${jsr[2]}/am`, "create", name, "--jsr"],
    };
  }
  return {
    error: `amui is running from ${url.origin}, not a local checkout or ` +
      `JSR, so it cannot locate \`am\` — create the app from a shell: ` +
      `\`deno run -A jsr:@riagentic/aio/am create <name>\` (or \`am create ` +
      `<name>\` where am is installed)`,
  };
}

/** Scaffold a new aio app via `am create` in ~/aio-apps/<name>. `name` must be
 *  a pre-sanitized slug. Server-only (spawns a process) — dynamic-imported from
 *  the cell so no Deno.* lands in the browser bundle. */
export async function createApp(
  name: string,
): Promise<{ ok: boolean; dir?: string; error?: string }> {
  try {
    const am = amCommand(import.meta.url);
    if ("error" in am) return { ok: false, error: am.error };
    const workspace = join(homedir(), "aio-apps");
    await Deno.mkdir(workspace, { recursive: true });
    const out = await new Deno.Command("deno", {
      args: ["run", "-A", ...am.args(name)],
      cwd: workspace,
      stdout: "piped",
      stderr: "piped",
    }).output();
    if (out.code === 0) return { ok: true, dir: join(workspace, name) };
    // `am` piped answers in JSON on STDOUT (`{"error":…}`); reading stderr
    // alone showed "create failed: " with no reason at all.
    // The JSON reason first: stderr can hold anything else at the same time
    // (deno's "Download …" lines, an undo note) and won over it.
    const dec = new TextDecoder();
    const stdout = dec.decode(out.stdout).trim();
    let error = "";
    try {
      const j = JSON.parse(stdout);
      if (typeof j?.error === "string") error = j.error;
    } catch { /* not JSON */ }
    if (!error) error = dec.decode(out.stderr).trim() || stdout;
    return {
      ok: false,
      error: (error || `am create exited with code ${out.code}`).slice(0, 200),
    };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

/** CPU% + RSS(MB) for a pid (server-side `ps`). Null on failure. */
/** The last cumulative cpu reading per pid — what makes the NEXT sample of that
 *  pid a rate over the interval between them. */
const lastCpu = new Map<number, { cpuSec: number; at: number }>();

/** Cumulative cpu seconds of `pid`: `/proc/<pid>/stat` utime+stime (USER_HZ is
 *  100 in the Linux ABI) where it exists, else `ps -o time=` (`[dd-][hh:]mm:ss.cc`
 *  on macOS/BSD). NaN when neither answers to the centisecond. */
/** The cumulative cpu seconds of `pid` and WHEN they were read (`psAt`: when
 *  `ps` answered, for its own field). The time is the counter's: `/proc` is
 *  read after `ps` exits, and on a loaded box that await is anywhere from
 *  milliseconds to a third of a second — timed at `ps`, a one-second rate
 *  moved by as much, and two processes spinning alike read 40% apart. */
async function cpuSeconds(
  pid: number,
  psTime: string,
  psAt: number,
): Promise<{ sec: number; at: number }> {
  try {
    const stat = await Deno.readTextFile(`/proc/${pid}/stat`);
    const at = performance.now();
    // Fields after the parenthesised comm (which may itself hold spaces):
    // [0] is field 3 (state), so utime/stime (fields 14/15) are [11]/[12].
    const f = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    return { sec: (Number(f[11]) + Number(f[12])) / 100, at };
  } catch { /* no procfs — the ps field below */ }
  const m = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+\.\d+)$/.exec(psTime);
  // whole seconds only (procps) — too coarse for a 1 s rate
  if (!m) return { sec: NaN, at: psAt };
  return {
    sec: Number(m[1] ?? 0) * 86400 + Number(m[2] ?? 0) * 3600 +
      Number(m[3]) * 60 + Number(m[4]),
    at: psAt,
  };
}

/** One reading of `pid`: the lifetime-average cpu%, RSS, the cumulative cpu
 *  seconds, and when it was taken. `ps` everywhere it exists (the flags are
 *  POSIX; macOS's `ps` takes them too); kernel32 on Windows. */
async function procSample(
  pid: number,
): Promise<{ cpuPct: number; rssKb: number; cpuSec: number; at: number }> {
  if (Deno.build.os === "windows") {
    const { winProcSample } = await import("./win-proc.server.ts");
    const w = winProcSample(pid);
    return {
      ...(w ?? { cpuPct: NaN, rssKb: NaN, cpuSec: NaN }),
      at: performance.now(),
    };
  }
  const out = await new Deno.Command("ps", {
    args: ["-o", "%cpu=,rss=,time=", "-p", String(pid)],
    stdout: "piped",
    stderr: "null",
  }).output();
  const psAt = performance.now();
  const line = new TextDecoder().decode(out.stdout).trim();
  const [cpu, rss, time] = line.split(/\s+/);
  const { sec, at } = line
    ? await cpuSeconds(pid, time ?? "", psAt)
    : { sec: NaN, at: psAt };
  return { cpuPct: Number(cpu), rssKb: Number(rss), cpuSec: sec, at };
}

/** cpu% and RSS of `pid`. The cpu% is the rate SINCE THE PREVIOUS SAMPLE of the
 *  same pid — `ps -o %cpu` is the lifetime average (cpu time / elapsed), so a
 *  chart of it could not show what the app is doing now: idle after a busy
 *  boot read ~66%, pegged after an idle stretch read a fraction. The first
 *  sample of a pid has no interval yet and reports that lifetime average. */
export async function psStats(
  pid: number,
): Promise<{ cpuPct: number; memMb: number } | null> {
  try {
    const { rssKb, cpuSec, at, ...s } = await procSample(pid);
    let cpuPct = s.cpuPct;
    const prev = lastCpu.get(pid);
    if (Number.isFinite(cpuSec)) {
      lastCpu.set(pid, { cpuSec, at });
      // A counter that went BACKWARDS is a reused pid — its first sample.
      if (prev && cpuSec >= prev.cpuSec && at > prev.at) {
        cpuPct = Math.round(
          (cpuSec - prev.cpuSec) / ((at - prev.at) / 1000) * 1000,
        ) / 10;
      }
    } else lastCpu.delete(pid);
    // Reject non-finite samples — a NaN would poison the chart history
    // (peak/ceil → NaN → the whole area path blanks + "NaN %" in the header).
    if (!Number.isFinite(cpuPct) || !Number.isFinite(rssKb)) return null;
    return { cpuPct, memMb: Math.round(rssKb / 1024) };
  } catch {
    return null;
  }
}

/** Locate the file that defines `cell("<name>", …)` under `root`. Scans source
 *  files (reusing listFiles' bounded, junk-ignoring walk), returns the first
 *  match's project-relative path + 1-based line, or null when not found (e.g. a
 *  compiled binary with no source alongside it). */
export async function findCellSource(
  root: string,
  cellName: string,
): Promise<{ rel: string; line: number } | null> {
  const esc = cellName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // cell( <ws> "name" | 'name' | `name`
  const re = new RegExp("\\bcell\\s*\\(\\s*[\"'`]" + esc + "[\"'`]");
  const { nodes } = await listFiles(root);
  const srcFiles = nodes.filter((n) => !n.dir && /\.(tsx?|jsx?)$/.test(n.name));
  for (const f of srcFiles) {
    try {
      const p = join(root, f.path);
      const st = await Deno.stat(p);
      // Only regular files under the size cap — a `.ts` symlink pointing at a
      // FIFO/char-device (e.g. /dev/zero) reports size 0 and would never EOF.
      if (!st.isFile || st.size > 1_000_000) continue;
      const text = await Deno.readTextFile(p);
      const idx = text.search(re);
      if (idx >= 0) {
        return { rel: f.path, line: text.slice(0, idx).split("\n").length };
      }
    } catch { /* unreadable — next */ }
  }
  return null;
}

// ── logs ─────────────────────────────────────────────────────────────────────
// aio writes plain-text logs to `~/.<appId>/logs/{app,error,warning,client}.log`
// (framework + log.* app lines) — one place per app, whatever directory it was
// launched from. The single <cwd>/.aio.log (or amui's own .aio-amui-start.log)
// additionally captures raw stdout+stderr — cell console.log + stack traces —
// but only when the launcher redirected output, so it stays cwd-relative.
// The pre-alpha38 `<cwd>/.aio/log/` is still searched, so amui can read the logs
// of an app that hasn't been restarted onto the new layout yet.
// No streaming endpoint exists, so we tail the file (offset-free: read the last
// LOG_TAIL_MAX bytes and keep the final N lines).
export type LogSource = "combined" | "app" | "error" | "client";

export interface RawLog {
  lines: string[];
  path: string | null; // the file actually read (null = none found)
  truncated: boolean; // older lines/bytes were dropped
  missing: boolean; // no candidate file existed
}

const LOG_TAIL_MAX = 512 * 1024; // read at most the last 512 KB of a log

/** ANSI-stripped, blank-free lines of a captured log blob. ONE decider for
 *  "what a displayable log line is" — shared by the Logs tab tail and the
 *  boot-failure reason, which must quote the app exactly as the tab does. */
export function logLinesOf(text: string): string[] {
  return text
    // deno-lint-ignore no-control-regex -- intentional: strip ANSI SGR escapes
    .replace(/\x1b\[[0-9;]*m/g, "")
    .split("\n")
    .filter((l) => l.length > 0);
}

/** Absolute candidates first (the app's own `~/.<appId>/logs/`), then the
 *  cwd-relative ones (the stdout capture, and the pre-alpha38 layout). */
function logCandidates(
  source: LogSource,
  appId: string | null,
  home: string | null,
  sharedCwd = false,
): string[] {
  const file = source === "combined" ? "app.log" : `${source}.log`;
  // The INSTANCE's home, not the appId's default one: a profile instance
  // (`--profile=dev` → `~/.<appId>-dev`) logs under its own home, and
  // `appDirs(appId)` alone named the default instance's — the Logs tab of
  // the dev instance showed its sibling's log, under the dev instance's name.
  const logs = appId ? appDirs(appId, home ?? undefined).logs : null;
  const own = logs ? [join(logs, file)] : [];
  // A cwd-relative file is ONE per directory, whichever instance wrote it:
  // with two instances running from this cwd it is nobody's in particular,
  // and the default instance's Logs tab showed its sibling's stdout under its
  // own name. Never attributed then — only the instance's own files are read.
  const cwdRel = (rel: string[]) => sharedCwd ? [] : rel;
  switch (source) {
    case "app":
    case "error":
    case "client":
      return [...own, ...cwdRel([`.aio/log/${file}`])];
    default: // combined — the merged stdout capture is richer when it exists
      // Richest first: the stdout capture (cell console.log + pre-logger
      // stack traces), then the framework log. The two cwd-relative names are
      // the pre-alpha38 locations, kept so an app still running from before the
      // move is readable.
      // amui's per-instance capture (`instanceLogPath`, a restart's) sits
      // beside `am start`'s; freshness ranks the two.
      return [
        ...(logs
          ? [join(logs, "stdout.log"), join(logs, "amui-stdout.log")]
          : []),
        ...own,
        ...cwdRel([".aio.log", ".aio-amui-start.log", ".aio/log/app.log"]),
      ];
  }
}

/** The last LOG_TAIL_MAX bytes of the file at `p` (`size` bytes long), from
 *  the first whole line. */
async function tailText(
  p: string,
  size: number,
): Promise<{ text: string; bytesDropped: boolean }> {
  if (size <= LOG_TAIL_MAX) {
    return { text: await Deno.readTextFile(p), bytesDropped: false };
  }
  using f = await Deno.open(p, { read: true });
  // One byte EARLIER than the window: if it is a newline, the window
  // starts on a whole line and that line is kept (see below).
  await f.seek(size - LOG_TAIL_MAX - 1, Deno.SeekMode.Start);
  const buf = new Uint8Array(LOG_TAIL_MAX + 1);
  let off = 0;
  while (off < buf.length) {
    const n = await f.read(buf.subarray(off));
    if (n === null) break;
    off += n;
  }
  // The seek lands mid-line (and possibly mid-UTF-8-sequence): the
  // first line of the window is a FRAGMENT. It used to be shown as a
  // raw, unparseable line at the top of the tail — a half timestamp or
  // a word cut in two, with replacement characters. Start at the first
  // whole line. (No newline in the whole window = one giant line: show
  // what there is rather than nothing.)
  const firstNl = buf.subarray(0, off).indexOf(0x0a);
  return {
    text: new TextDecoder().decode(
      buf.subarray(firstNl === -1 ? 0 : firstNl + 1, off),
    ),
    bytesDropped: true,
  };
}

/** How far a stdout capture may trail the framework log and still be this
 *  process's: both are written line by line together, so a gap means the
 *  capture is a PREVIOUS run's (launched by another launcher, or by none). */
const CAPTURE_SLACK_MS = 5_000;

/** Combined-source order by FRESHNESS, not by name. There are three stdout
 *  captures — `am start`'s `stdout.log`, amui's `.aio-amui-start.log`, the
 *  legacy `.aio.log` — and whichever launcher started the CURRENT process
 *  writes only its own. The fixed order read `stdout.log` first whenever it
 *  existed, so an app `am start`ed once and restarted from amui showed the
 *  dead process's output forever. Newest capture first; a capture older than
 *  the framework log (an app now run from a terminal) goes behind it. */
async function freshCaptureFirst(
  paths: string[],
  appId: string | null,
  home: string | null,
): Promise<string[]> {
  const mtime = async (p: string) => {
    try {
      return (await Deno.stat(p)).mtime?.getTime() ?? 0;
    } catch {
      return 0; // absent — ranks last, and the read loop skips it
    }
  };
  const fw = appId
    ? join(appDirs(appId, home ?? undefined).logs, "app.log")
    : null;
  const fwTime = fw ? await mtime(fw) : 0;
  const isCapture = (p: string) =>
    p !== fw && !p.endsWith(join(".aio", "log", "app.log"));
  const ranked = await Promise.all(
    paths.map(async (p, i) => ({ p, i, t: await mtime(p) })),
  );
  const captures = ranked.filter((r) => isCapture(r.p) && r.t > 0)
    .sort((a, b) => b.t - a.t || a.i - b.i);
  const fresh = captures.filter((r) => r.t >= fwTime - CAPTURE_SLACK_MS);
  const stale = captures.filter((r) => r.t < fwTime - CAPTURE_SLACK_MS);
  const rest = ranked.filter((r) => !captures.includes(r));
  return [...fresh, ...rest, ...stale].map((r) => r.p);
}

/** Tail an app's logs. `cwd` is the app's working dir (== project path for a
 *  dev app; the lock cwd for a running instance); `appId` (when known) unlocks
 *  the app's own log directory, under `home` (the running instance's data
 *  home, from its lock) when given. Reads the last LOG_TAIL_MAX
 *  bytes, strips ANSI, and returns the final `tailLines` non-empty lines. */
export async function readLogs(
  cwd: string,
  source: LogSource = "combined",
  tailLines = 500,
  appId: string | null = null,
  home: string | null = null,
  /** More than one instance runs from `cwd` — its per-directory files are
   *  then nobody's in particular (see logCandidates). */
  sharedCwd = false,
): Promise<RawLog> {
  // `own` candidates are already absolute; join() leaves those untouched.
  let paths = logCandidates(source, appId, home, sharedCwd).map((rel) =>
    isAbsolute(rel) ? rel : join(cwd, rel)
  );
  if (source === "combined") {
    paths = await freshCaptureFirst(paths, appId, home);
  }
  for (const p of paths) {
    let stat: Deno.FileInfo;
    try {
      stat = await Deno.stat(p);
    } catch {
      continue; // not present — try the next candidate
    }
    if (!stat.isFile) continue;
    let text: string;
    let bytesDropped = false;
    try {
      ({ text, bytesDropped } = await tailText(p, stat.size));
    } catch {
      continue;
    }
    // A launcher capture on Windows is TWO files — stderr is split into
    // `<log>.err` (`detachedSpawnSpec`), and that is where stack traces go.
    // Absent everywhere else.
    try {
      const err = await tailText(
        `${p}.err`,
        (await Deno.stat(`${p}.err`)).size,
      );
      text += (text && !text.endsWith("\n") ? "\n" : "") + err.text;
      bytesDropped ||= err.bytesDropped;
    } catch { /* no stderr split beside this log */ }
    const all = logLinesOf(text);
    const lines = all.slice(-tailLines);
    return {
      lines,
      path: p,
      truncated: bytesDropped || all.length > tailLines,
      missing: false,
    };
  }
  return { lines: [], path: null, truncated: false, missing: true };
}
