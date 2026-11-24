#!/usr/bin/env -S deno run -A
/**
 * @module
 * am — aio manager: process management and runtime inspection CLI.
 *
 * Thin facade — delegates to split command modules:
 * - am-cmd-process.ts: start, stop, restart, watch, status, instances, ui
 * - am-cmd-inspect.ts: clients, sql, log, errors, metrics, health, config
 * - am-cmd-meta.ts:    version, add, help
 * - am-cmd-state.ts:   state (+--ui), dispatch, actions, tt, persist, snapshot
 * - am-cmd-auth.ts:    auth (users, create, unlock, revoke, …)
 *
 * ```sh
 * deno task am status
 * deno task am state --app counter
 * deno task am surface --app counter
 * ```
 */

// Pure CLI script — no library exports (roadmap A1). Internals live in
// am-utils.ts / am-output.ts / am-http.ts / single-instance-lock.ts.

// ── Command imports ────────────────────────────────────────

import { fromFileUrl, resolve } from "@std/path";
import {
  instanceAppsDir,
  instanceNameError,
  instanceNameWarning,
} from "./server/app-dirs.ts";
import { freshHome } from "./am/am-instance.ts";
import {
  cmdInstances,
  cmdKill,
  cmdRestart,
  cmdStart,
  cmdStatus,
  cmdStop,
  cmdUi,
  cmdWatch,
} from "./am/am-cmd-process.ts";

import {
  cmdClient,
  cmdClients,
  cmdConfig,
  cmdDiscover,
  cmdErrors,
  cmdHealth,
  cmdHeap,
  cmdLog,
  cmdMetrics,
  cmdOpen,
  cmdPair,
  cmdProfile,
  cmdSchedules,
  cmdSql,
  cmdSurface,
  cmdTables,
  cmdTop,
  cmdTrigger,
} from "./am/am-cmd-inspect.ts";

import { cmdAdd, cmdHelp, cmdUninstall, cmdVersion } from "./am/am-cmd-meta.ts";
import { cmdAgent } from "./am/am-cmd-agent.ts";
import { cmdCreate } from "./am/am-cmd-create.ts";
import { cmdBuild, cmdCompile, cmdDev } from "./am/am-cmd-build.ts";
import { cmdPublish } from "./am/am-cmd-publish.ts";
import { cmdTrust } from "./am/am-cmd-trust.ts";
import { cmdLink } from "./am/am-cmd-link.ts";
import { cmdFix } from "./am/am-cmd-fix.ts";
import { cmdPrune } from "./am/am-cmd-prune.ts";
import { cmdDoctor } from "./am/am-cmd-doctor.ts";
import { cmdAuth } from "./am/am-cmd-auth.ts";

import { cmdRecord } from "./am/record.ts";
import { cmdReplay, cmdTimeline } from "./am/am-cmd-timeline.ts";
import { cmdReport } from "./am/am-cmd-report.ts";
import {
  cmdActions,
  cmdDispatch,
  cmdExpect,
  cmdMigrations,
  cmdPersist,
  cmdSnapshot,
  cmdState,
  cmdTT,
} from "./am/am-cmd-state.ts";

import type { CmdHandler } from "./am/am-types.ts";
import { detectMode, outError, sayErr } from "./am/am-output.ts";
import { cmdInstalled, cmdRemove, cmdUpgrade } from "./am/am-cmd-remove.ts";
import { cmdBackup, cmdData, cmdRestore } from "./am/am-cmd-data.ts";
import { cmdPin } from "./am/am-cmd-pin.ts";
import { cmdTheme } from "./am/am-cmd-theme.ts";
import { cmdCost } from "./am/am-cmd-cost.ts";
import { cmdShot } from "./am/am-cmd-shot.ts";
import { cmdEval } from "./am/am-cmd-eval.ts";
import { cmdLab } from "./am/am-cmd-lab.ts";
import {
  adoptRunningHome,
  ambiguousHomeError,
  amProfileHome,
  appIsAmbiguous,
  argsForHandler,
  componentLabels,
  parseGlobalFlags,
  resolveAmAppId,
  splitAppProfile,
  targetHome,
} from "./am/am-utils.ts";
import { cmdWhere } from "./am/am-cmd-where.ts";
import { cmdPeer } from "./am/am-cmd-peer.ts";
import { cmdFeedback } from "./am/am-cmd-feedback.ts";
import { cmdCheck } from "./am/am-cmd-check.ts";
import { cmdMigrate } from "./am/am-cmd-migrate.ts";
import { cmdTestgen } from "./am/am-cmd-testgen.ts";
import { cmdPreview } from "./am/am-cmd-preview.ts";
import { PATH_PIN_PREFIX } from "./am/am-versions.ts";
import { removedAmVerb, retiredSpellingLine } from "./state/removals.ts";
import { readDenoJsonSync, readLocalPinSync } from "./server/deno-json.ts";
import { routeAmLogsToStderr } from "./am/am-log.ts";
import {
  misplacedFlagError,
  PASSTHROUGH,
  strayArgsWarning,
  unknownFlagError,
} from "./am/am-flags.ts";

// ── Command map ────────────────────────────────────────────

const COMMANDS: Record<string, CmdHandler> = {
  // Process
  start: cmdStart,
  stop: cmdStop,
  kill: cmdKill,
  restart: cmdRestart,
  status: cmdStatus,
  watch: cmdWatch,
  instances: cmdInstances,
  // State
  state: cmdState,
  expect: cmdExpect,
  record: cmdRecord,
  timeline: cmdTimeline,
  replay: cmdReplay,
  ui: cmdUi, // opens amui (the visual manager); the projection is `state --ui`
  open: cmdOpen, // opens THIS app — the thing `ui` does not do
  dispatch: cmdDispatch,
  actions: cmdActions,
  timetravel: cmdTT,
  persist: cmdPersist,
  snapshot: cmdSnapshot,
  // Data — the files, not the state (see am-cmd-data.ts)
  data: cmdData,
  backup: cmdBackup,
  restore: cmdRestore,
  migrations: cmdMigrations,
  report: cmdReport,
  // Inspect
  clients: cmdClients,
  client: cmdClient,
  surface: cmdSurface,
  trigger: cmdTrigger,
  where: cmdWhere, // which execution context a file runs in, from the graph
  peer: cmdPeer, // what another running app lets a caller do, and its types
  feedback: cmdFeedback, // where findings about aio go — outside the version store
  check: cmdCheck, // does the client graph BUILD? (deno check cannot answer this)
  migrate: cmdMigrate, // which retired spellings THIS app still uses
  testgen: cmdTestgen, // a TYPED test client from what the app renders
  preview: cmdPreview, // render ONE component, with props you choose
  shot: cmdShot,
  eval: cmdEval,
  sql: cmdSql,
  tables: cmdTables,
  schedules: cmdSchedules,
  logs: cmdLog,
  errors: cmdErrors,
  metrics: cmdMetrics,
  heap: cmdHeap, // what the process HOLDS (am state says what it serves)
  cost: cmdCost, // what aio moves on your behalf, and where it comes from
  top: cmdTop,
  health: cmdHealth,
  doctor: cmdDoctor, // is the RUNNING app on the aio that is on disk?
  discover: cmdDiscover,
  profile: cmdProfile,
  pair: cmdPair, // a fresh single-use pairing PIN, without restarting the app
  config: cmdConfig,
  // Auth — operator console for auth: true (users, lockouts, sessions)
  auth: cmdAuth,
  // Meta
  create: cmdCreate,
  // Build & run — the app's OWN `deno task build` / `compile` / `dev`, run
  // for you (am-cmd-build.ts). One command line, two spellings: `am build`
  // and `deno task build` cannot drift because they are the same process.
  build: cmdBuild,
  compile: cmdCompile,
  dev: cmdDev, // foreground; `start` is the supervised background form
  // build → ship → the channel directory a client actually fetches. The one
  // step of the release that lived only in prose (see am-cmd-publish.ts).
  publish: cmdPublish,
  add: cmdAdd,
  pin: cmdPin, // which aio version this app builds against
  lab: cmdLab, // a REAL Windows/macOS desktop in a container, driven by hand
  theme: cmdTheme, // adopt aio's stylesheet INTO the app, as a file it owns
  link: cmdLink, // just the dep/aio symlink
  fix: cmdFix, // full clone repair (symlink + env + electron + config + …)
  // The shared Electron runtime cache, which nothing ever shrank: report
  // first, delete only with --yes. Machine-wide, so it can never be a
  // side effect of `fix` — see am-cmd-prune.ts.
  prune: cmdPrune,
  uninstall: cmdUninstall,
  remove: cmdRemove, // an installed APP; `uninstall` is am itself
  installed: cmdInstalled,
  upgrade: cmdUpgrade, // am itself / an installed app / a dev checkout
  version: cmdVersion,
  trust: cmdTrust,
  // The one command a model runs FIRST: the whole contract for working on
  // an aio app, printed, so it never has to decide to open a doc.
  agent: cmdAgent,
  help: (args, flags) => {
    if (cmdHelp(args, flags, Object.keys(COMMANDS)) === 1) Deno.exit(1);
  },
};

/** What `am <verb>` says for a verb it does not have. A verb that USED to
 *  exist (alpha70 kept one spelling per command: `instances` not `ls`,
 *  `logs` not `log`, `timetravel` not `tt`, `publish` not `release`,
 *  `upgrade` not `update`, `add` not `new`) answers with the new spelling in
 *  one line — read from the removals registry, never forwarded silently.
 *  Pure. @internal */
export function unknownCommandLine(command: string): string {
  const r = removedAmVerb(command);
  return r
    ? retiredSpellingLine(r)
    : `unknown command: ${command} — run "am help" for usage`;
}

// ── Main entry ─────────────────────────────────────────────

/** A path-pinned app (`aioVersion: "path:<checkout>"`) uses THE PINNED
 *  CHECKOUT'S am, not the installed one — the whole point of a local-dev pin
 *  is toolchain coherence with unpushed framework+am changes (the installed
 *  am may not even know the commands the pinned framework's docs describe).
 *  Loud on stderr, opt-out via AIO_AM_NO_DELEGATE=1; version pins keep the
 *  installed am (least surprise — old checkouts may lack current commands). */
async function delegateToPathPin(): Promise<boolean> {
  if (Deno.env.get("AIO_AM_NO_DELEGATE")) return false;
  const { isPathPin, pathPinTarget } = await import("./am/am-versions.ts");
  // QUIET read. `readPin` goes through the framework's pin reader, which
  // announces "local path pin → …" once per PROCESS — and delegation is a
  // second process, so a delegated command printed the line twice (parent,
  // then child). The decision to hand off needs the value, not the
  // announcement; the am that does the work says it, once.
  const pin = readPinQuiet(Deno.cwd());
  if (!pin || !isPathPin(pin)) return false;
  const target = pathPinTarget(pin);
  const entry = `${target}/src/am.ts`;
  try {
    await Deno.stat(entry);
  } catch {
    return false; // dangling pin — the normal flow reports it properly
  }
  // Already running from that checkout? (deno task am, or a re-exec.) By REAL
  // path: `deno task am` runs `./dep/aio/src/am.ts`, and in a repaired app
  // dep/aio is a symlink to the pinned checkout — the same file under two
  // spellings. Comparing the spellings re-exec'd the identical am on every
  // invocation, with the hand-off note (and the pin line) printed each time.
  //
  // `fromFileUrl`, not `.pathname`: pathname keeps percent-encoding, so a
  // checkout under a path with a space (routine on macOS) compared
  // `…/My%20App/…` against `…/My App/…`, never matched, and re-exec'd itself
  // on every command; on Windows it also keeps the `/C:/…` shape. The same
  // rule as build-compile.ts.
  if (runsFrom(import.meta.url, entry)) return false;
  // A checkout from before the per-machine override (`.aio/pin.local`)
  // cannot read the pin that just selected it — its am would see an unpinned
  // app and re-seal it. Stay on the installed am and say so, rather than
  // hand off to a tool that will undo the setup.
  try {
    const dj = await Deno.readTextFile(`${target}/src/server/deno-json.ts`);
    if (!dj.includes("LOCAL_PIN_FILE")) {
      console.error(
        `am: note: path pin — the pinned checkout (${target}) predates ` +
          `.aio/pin.local, so the installed am runs instead of its own.`,
      );
      return false;
    }
  } catch {
    // No src/server/deno-json.ts at all: not a layout we can date (a marker
    // checkout, a trimmed one) — nothing there can re-seal the app, delegate.
  }
  console.error(
    `am: note: path pin — using the pinned checkout's am (${target}). ` +
      `AIO_AM_NO_DELEGATE=1 uses the installed am instead.`,
  );
  const p = new Deno.Command(Deno.execPath(), {
    args: ["run", "-A", "--config", `${target}/deno.json`, entry, ...Deno.args],
    env: { ...Deno.env.toObject(), AIO_AM_NO_DELEGATE: "1" },
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  }).spawn();
  Deno.exit((await p.status).code);
}

/** The pin as {@linkcode readFrameworkPinSync} resolves it, without its
 *  one-line announcement: `.aio/pin.local` first, then deno.json's
 *  `aioVersion`. Same precedence, no side effect — pure over the two files.
 *  @internal */
export function readPinQuiet(dir: string): string | null {
  const local = readLocalPinSync(dir);
  if (local !== null) return `${PATH_PIN_PREFIX}${local}`;
  try {
    const v = readDenoJsonSync(dir)?.config.aioVersion;
    return typeof v === "string" && v !== "" ? v : null;
  } catch {
    return null;
  }
}

/** Is the module at `moduleUrl` (an `import.meta.url`) the file `entry`?
 *
 *  Only a `file:` URL can be: an am run from the registry (`deno run -A
 *  jsr:@riagentic/aio/am` — `https://jsr.io/…/src/am.ts`) is never the pinned
 *  checkout's, so it hands off, as it did when this compared `.pathname`.
 *  `fromFileUrl` THROWS on anything else ("URL must be a file URL"), which
 *  took every `am` command down in a path-pinned app.
 *  @internal */
export function runsFrom(moduleUrl: string, entry: string): boolean {
  return moduleUrl.startsWith("file:") &&
    sameFile(fromFileUrl(moduleUrl), entry);
}

/** Two paths name one file — through symlinks. A path that does not exist
 *  is compared as spelled.
 *  @internal */
export function sameFile(a: string, b: string): boolean {
  const real = (p: string) => {
    try {
      return Deno.realPathSync(p);
    } catch {
      return p;
    }
  };
  return a === b || real(a) === real(b);
}

/** The process verbs whose first positional names a COMPONENT (`processPlan`). */
const PLAN_VERBS: ReadonlySet<string> = new Set([
  "start",
  "stop",
  "restart",
  "status",
]);

/** Verbs whose first positional may name the target as `myapp@dev`. */
const PROFILE_POSITIONAL_VERBS: ReadonlySet<string> = new Set([
  "start",
  "stop",
  "restart",
  "status",
  "kill",
  "logs",
  "log",
]);

async function main(): Promise<void> {
  // FIRST: stdout belongs to the command's own document (see am-log.ts).
  routeAmLogsToStderr();
  await delegateToPathPin();
  const { command, args, flags } = parseGlobalFlags(Deno.args);
  if (flags.error) {
    outError(flags.error, detectMode(flags));
    Deno.exit(1);
  }
  // `--instance=<name>` — a PRIVATE copy of the app, beside anyone else's.
  //
  // The singleton lock is on the appId and the appId picks the data home, so an
  // agent could not run its own copy next to a human's: every `am dispatch`
  // landed in the human's session and their clicks landed in the agent's
  // measurements (report 6 §4). `--takeover` steals the lock; it never gave an
  // isolated one.
  //
  // Not a new isolation mechanism — a NAME for the one aio already has.
  // `single-instance-lock.ts` says it outright: "AIO_APPS_DIR relocates the
  // apps' DATA root — the lock/socket dir scopes with it, so ONE env var
  // isolates an instance completely." Setting it HERE, before any command
  // resolves a lock, means the `am` process and the child it starts (which
  // inherits the environment) land in the same private world without either
  // one having to know about the flag.
  //
  // An explicit AIO_APPS_DIR wins: it is the more specific instruction, and
  // silently relocating someone who set it by hand is the surprise this flag
  // exists to prevent for everyone else.
  if (flags.instance !== undefined) {
    const bad = instanceNameError(flags.instance);
    if (bad) {
      outError(bad, detectMode(flags));
      Deno.exit(1);
    }
    const nameWarning = instanceNameWarning(flags.instance);
    if (nameWarning) sayErr(`warning: ${nameWarning}`);
    const wanted = instanceAppsDir(flags.instance);
    const explicit = Deno.env.get("AIO_APPS_DIR");
    if (!explicit) {
      Deno.env.set("AIO_APPS_DIR", wanted);
    } else if (resolve(explicit) !== resolve(wanted)) {
      // `--fresh` throws its data away on stop — only ever inside the
      // instance it names, never in a scope some variable picked instead.
      if (flags.fresh) {
        outError(
          `--fresh needs --instance to pick the scope, and AIO_APPS_DIR ` +
            `(${explicit}) overrides it — unset AIO_APPS_DIR`,
          detectMode(flags),
        );
        Deno.exit(1);
      }
      // Winning is fine; winning SILENTLY is not. `--instance=agent1` is a
      // request for a private copy, and a shell that happens to export
      // AIO_APPS_DIR turned it into "whatever that scope is" — possibly the
      // human's — with nothing on any stream saying the flag did nothing.
      console.error(
        `am: warning: --instance=${flags.instance} is ignored — AIO_APPS_DIR ` +
          `is set (${explicit}) and wins, so this runs in that scope, not ` +
          `${wanted}. Unset AIO_APPS_DIR to use --instance.`,
      );
    }
  }
  // `myapp@dev` — the PROFILE spelling of a target, in `--app` and in a
  // process verb's positional (`am stop myapp@dev`). am's parser only: the
  // runtime's appId rules are untouched.
  {
    const fail = (m: string): never => {
      outError(m, detectMode(flags));
      Deno.exit(1);
    };
    const take = (v: string) => {
      const { app, profile } = splitAppProfile(v);
      if (profile === undefined) return false;
      if (flags.app !== undefined && flags.app !== app && flags.app !== v) {
        fail(`"${v}" and --app=${flags.app} name two apps — pass one`);
      }
      if (flags.profile !== undefined && flags.profile !== profile) {
        fail(
          `"${v}" and --profile=${flags.profile} name two profiles — ` +
            `pass one`,
        );
      }
      flags.app = app;
      flags.profile = profile;
      return true;
    };
    if (flags.app !== undefined) take(flags.app);
    if (PROFILE_POSITIONAL_VERBS.has(command)) {
      const i = args.findIndex((a) => !a.startsWith("-"));
      if (i !== -1 && /^[^@\s]+@[^@\s]+$/.test(args[i]!) && take(args[i]!)) {
        args.splice(i, 1);
      }
    }
  }
  // `am start --instance=X --fresh` — a run that starts from EMPTY data and
  // throws it away on `am stop` (demos, tests, agents: studio §3). The data
  // home is a directory of the instance's own (`freshHome`), bound here as
  // `--home` so every later step — the lock key, launch.json, the logs, a
  // restart — follows it like any other requested home. Only ever inside a
  // named instance: never the shared scope a person's copy lives in.
  if (flags.fresh) {
    const fail = (m: string): never => {
      outError(m, detectMode(flags));
      Deno.exit(1);
    };
    if (command !== "start") {
      fail(
        `--fresh is am start's (am start --instance=<name> --fresh); ` +
          `\`am stop --instance=<name>\` throws the fresh data away`,
      );
    }
    if (flags.instance === undefined) {
      fail(
        "--fresh needs --instance=<name>: a fresh run's data is thrown away " +
          "on stop, so it only ever lives in a private instance — " +
          "am start --instance=demo --fresh",
      );
    }
    if (flags.home !== undefined || flags.profile !== undefined) {
      fail("--fresh picks its own data home — drop --home/--profile");
    }
    const oneApp = !appIsAmbiguous(flags.app);
    if (!oneApp) fail("--fresh starts ONE app — name it: --app=<id>");
    flags.home = freshHome(flags.instance!, resolveAmAppId(flags.app));
  }
  // `help` / `--version` act on no app, so they bind no home: in a project
  // that declares components there is no ONE app to bind it for, and asking
  // refused them (remote-desktop field report §2).
  const meta = flags.help || command === "help" ||
    /^--?(version|V)$/i.test(command) || command === "version";
  // `--profile=<name|path>` (and its path-only alias `--home=<dir>`) target
  // that instance's data home. Bound here, once, before any command resolves
  // a lock — see `targetHome`.
  if (meta) {
    // nothing to bind — see above
  } else if (flags.home !== undefined || flags.profile !== undefined) {
    if (flags.home === "") {
      outError("--home needs a directory: --home=<dir>", detectMode(flags));
      Deno.exit(1);
    }
    // A profile is ONE app's instance. A process verb whose positional names
    // a component (`am stop agent --profile=dev`) has named it — the same
    // target as `agent@dev`. With no component named in a project of several,
    // there is no one app: refused HERE with the fix, never through
    // `resolveAmAppId`'s refusal, which recommends `am stop | am status` —
    // the very commands being refused.
    if (appIsAmbiguous(flags.app) && PLAN_VERBS.has(command)) {
      const labels = componentLabels();
      const i = args.findIndex((a) => !a.startsWith("-"));
      if (i !== -1 && labels.includes(args[i]!)) {
        flags.app = args[i]!;
        args.splice(i, 1);
      }
    }
    if (appIsAmbiguous(flags.app)) {
      outError(
        ambiguousHomeError(flags, componentLabels()),
        detectMode(flags),
      );
      Deno.exit(1);
    }
    const appId = resolveAmAppId(flags.app);
    const t = amProfileHome(appId, {
      profile: flags.profile,
      home: flags.home,
    });
    if (t.error) {
      outError(t.error, detectMode(flags));
      Deno.exit(1);
    }
    targetHome(appId, t.home!, t.profile);
  } else if (!appIsAmbiguous(flags.app)) {
    // No `--home`: follow the instance that is actually running, if there is
    // exactly one. Bound in the same place and for the same reason — before
    // any command resolves a lock or a directory. See `adoptRunningHome`.
    //
    // LAZY in a project that declares components and got no `--app`: there is
    // no one app to follow, and resolving one here refused EVERY command —
    // `help`, and the project-wide `am start | stop | restart | status` the
    // refusal itself recommends (remote-desktop field report §2). A verb that acts on one
    // app still resolves it itself, and is refused there with the named fix.
    adoptRunningHome(resolveAmAppId(flags.app));
  }
  // `am <anything> --help` answers with usage, never with a command result.
  if (flags.help) {
    await COMMANDS.help!(command === "help" ? args : [command, ...args], flags);
    Deno.exit(0);
  }
  // `--version` / `-v` / `-V` are what every other CLI answers to, and they are
  // the FIRST thing anyone types to check an install worked. `am` answered
  // `{"error":"unknown command: --version"}` — a JSON error, in the first
  // sixty seconds, to a question that has an obvious answer. The onboarding lab
  // caught it because the installer verifies `am` by asking it its version.
  const cmd = /^--?(version|V)$/i.test(command) ? "version" : command;
  const handler = COMMANDS[cmd];
  if (!handler) {
    outError(unknownCommandLine(command), detectMode(flags));
    Deno.exit(1);
  }
  // ONE answer to a mistyped flag, for every verb (see am-flags.ts). It runs
  // here rather than inside each command so the three behaviours it replaces —
  // refuse / ignore / read it as an argument — cannot come back one command at
  // a time.
  const flagError = unknownFlagError(cmd, args);
  if (flagError) {
    outError(flagError, detectMode(flags));
    Deno.exit(1);
  }
  // A known global flag on a verb that does not read it is WARNED about, not
  // refused: it was accepted (and silently ignored) through every release so
  // far, so a script passing `am status --all` must keep running — the surface
  // is frozen. What it must not do any more is look like a flag that worked.
  // stderr, so `--json` on stdout still parses.
  const misplaced = misplacedFlagError(cmd, Deno.args);
  if (misplaced) console.error(`warning: ${misplaced}`);
  const stray = strayArgsWarning(cmd, args);
  if (stray) console.error(`warning: ${stray}`);
  try {
    await handler(argsForHandler(args, cmd in PASSTHROUGH), flags);
  } catch (e) {
    outError(e instanceof Error ? e.message : String(e), detectMode(flags));
    Deno.exit(1);
  }
}

// Run if executed directly (not imported for testing)
if (import.meta.main) main();
