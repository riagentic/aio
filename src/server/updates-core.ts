// updates-core.ts — the pure half of app updates: config resolution, channel
// precedence, version comparison, and the DATA-COMPATIBILITY gate.
//
// Everything here is a total function over plain data, so the rules that decide
// whether a user is offered an update are unit-testable without a network, a
// filesystem, or a running app. The IO half lives in updates-check.ts.
//
// The load-bearing rule, from which most of this file follows: an update is
// only ever OFFERED when the user's data survives it. A release that cannot
// migrate the data on disk is not a smaller update — it is not an update at
// all, and it is surfaced as information instead.
import type {
  CellContract,
  DataContract,
  ReleaseTarget,
  ShipManifest,
} from "../build/ship.ts";
import type { InstalledTarget } from "./updates-apply.ts";
import { versionStage } from "./app-version.ts";
import { MAX_TIMER_DELAY } from "../state/timer-ceiling.ts";

// ── config ──────────────────────────────────────────────────────────────────

/** What an app writes in `aio.run({ updates })`.
 *
 *  The string shorthand is the intended shape for almost every app: one URL,
 *  everything else defaulted. The object form exists for the three decisions a
 *  default cannot make for you. */
export type UpdatesInput = string | UpdatesConfig;

/** Where updates come from. The mechanism differs; nothing above it does.
 *
 *  - `"manifest"` — a location holding signed `aio ship` artifacts. The strong
 *    form: authenticity, a data contract, and a binary that is already built.
 *  - `"git"` — a repository is the source of truth. This is how apps installed
 *    by the one-line `run.sh` runner already work, so it is the same principle
 *    with the same shape: a new commit on the followed ref is a new version.
 *    Applying one rebuilds from source instead of downloading a binary. */
export type UpdateSourceKind = "manifest" | "git";

/** The full form. Every field but `source` is optional and has a defensible
 *  default — this is deliberately a handful of switches, not a subsystem. */
export type UpdatesConfig = {
  /** Where the new version comes from — agnostic by design:
   *  - `https://releases.example.com/wallet` — published artifacts
   *  - `file:///mnt/releases/wallet` — a share, a volume, a USB stick
   *  - `https://github.com/you/app` — the repository itself
   *  - `github:you/app` — the repository's GitHub releases (`am publish`'s
   *    files attached to a release)
   *
   *  `<channel>` is interpreted by the source: a directory under a manifest
   *  source, a branch or tag under a git source, a release under `github:`
   *  (`prod` = the latest release, any other channel = the release tagged with
   *  its name). */
  source: string;
  /** Override the inferred source kind. Inference is refused rather than
   *  guessed when a URL could plausibly be either. */
  kind?: UpdateSourceKind;
  /** `false` (default) — never install without being told: the app shows its
   *  own dialog, or an interactive terminal asks y/n.
   *  `true` — detect, install and restart unattended. For services with no one
   *  to ask. Still refuses anything that fails verification or the data gate. */
  auto?: boolean;
  /** `true` (default) poll on the channel's schedule · `false` never poll,
   *  `check()` only · a number sets the interval in ms. */
  check?: boolean | number;
  /** Override the channel this install follows. Default: the channel stamped
   *  into the artifact at build time. */
  channel?: string;
  /** The trusted signing key. Omitted ⇒ trust-on-first-use: the first verified
   *  manifest's key is pinned, loudly, and every later release must match it. */
  key?: JsonWebKey;
  /** Additional keys this install accepts, for a rotation: publish the next
   *  release signed by the NEW key while the old one is still listed, then drop
   *  the old one. Without a roster, losing a key bricks every install forever.
   *  A roster replaces the first-use pin: while it is set, no key is pinned,
   *  and a key pinned earlier is trusted only if the roster (or `key`) lists
   *  it. */
  keys?: JsonWebKey[];
  /** May an update be applied RIGHT NOW? Consulted before every apply — the
   *  manual one and the `auto` one — and a `false` refuses the install and says
   *  so, leaving the offer standing for the next check.
   *
   *  This is the one hook that cannot be defaulted, because only the app knows
   *  what it is in the middle of: a signature being collected, an unsaved
   *  editor, a transaction that has not committed. Without it `auto: true` has
   *  no guard of any kind.
   *
   *  WORK BELONGS HERE. It is `await`ed, it runs before a byte is downloaded,
   *  and a throw fails CLOSED with the hook's own message in the refusal — so
   *  something that must succeed before an install (archive the data, flush a
   *  queue, close a device) can happen here, and "it failed" and "no update
   *  happens" are one event rather than two facts that have to be kept in
   *  step. This is the only seam that covers all three doors — the button,
   *  `auto: true`, and the terminal prompt — so work done anywhere else is a
   *  promise the other two paths break in silence. */
  canApply?: () => boolean | Promise<boolean>;
  /** Install unsigned releases (a private LAN build). Says so at every step. */
  allowUnsigned?: boolean;
  /** Follow prerelease versions (`2.1.0-rc.1`) on this channel. Default:
   *  `true` on the `dev` channel — the one you are shipping into right now —
   *  and `false` everywhere else, where a prerelease is reported as
   *  "current" with the reason, never offered. */
  prerelease?: boolean;
  /** How many replaced versions an update keeps in `old/` beside the install
   *  — the copies a rollback puts back. Default `1`: the rollback needs one.
   *  An integer >= 1; anything else refuses to boot. */
  keepOld?: number;
};

/** {@linkcode UpdatesConfig.keepOld} when the app does not say. */
export const DEFAULT_KEEP_OLD = 1;

/** `keepOld` as the runtime uses it — the default when absent, a boot-time
 *  error for anything that is not a whole number of copies (a rollback needs
 *  one: `0` would leave an update with no way back). */
export function resolveKeepOld(input: UpdatesInput | undefined): number {
  const n = typeof input === "object" ? input.keepOld : undefined;
  if (n === undefined) return DEFAULT_KEEP_OLD;
  if (!Number.isInteger(n) || n < 1) {
    throw new Error(
      `[updates] keepOld: ${JSON.stringify(n)} is not a number of old ` +
        `versions to keep. Use a whole number >= 1 (default ` +
        `${DEFAULT_KEEP_OLD}: the copy a rollback puts back).`,
    );
  }
  return n;
}

/** `keepOld` for the boot's judge, which must run whatever the config says:
 *  an invalid value is said and the default used — the boot refuses it right
 *  after (`resolveKeepOld`), once the attempt is counted, so a shipped bad
 *  value is a failed start the judge rolls back, never a boot that refuses
 *  before it. */
export function judgeKeepOld(
  input: UpdatesInput | undefined,
  say: (m: string) => void,
): number {
  try {
    return resolveKeepOld(input);
  } catch (e) {
    say(
      `${e instanceof Error ? e.message : e} — the pending update is judged ` +
        `with the default (${DEFAULT_KEEP_OLD})`,
    );
    return DEFAULT_KEEP_OLD;
  }
}

/** Config after defaults are applied — what the runtime actually uses. */
export type ResolvedUpdates = {
  source: string;
  kind: UpdateSourceKind;
  channel: string;
  /** 0 = never poll (manual `check()` only). */
  intervalMs: number;
  auto: boolean;
  key?: JsonWebKey;
  keys?: JsonWebKey[];
  allowUnsigned: boolean;
  prerelease: boolean;
  /** Old versions kept in `old/` (absent on a hand-built config: the
   *  default). */
  keepOld?: number;
  canApply?: () => boolean | Promise<boolean>;
  /** What the app itself wrote for the two channel-derived settings, so a
   *  channel change (`setChannel`) can re-derive the ones it left to the
   *  channel and keep the ones it pinned. Absent on a hand-built config, which
   *  then keeps its values across a channel change. */
  declared?: { check?: boolean | number; prerelease?: boolean };
};

/** Poll intervals by channel.
 *
 *  A one-minute poll is right where you are iterating and wrong where users
 *  live: on a production install it is 1440 requests a day, on someone else's
 *  machine and bandwidth, for something that changes weekly. Checks are
 *  conditional (ETag), so an unchanged manifest costs a 304 and no body — but
 *  the request still happens, so the interval still matters. */
export const CHANNEL_INTERVAL_MS: Record<string, number> = {
  dev: 60_000, // 1m — you are shipping into it right now
  test: 300_000, // 5m — a tester wants the build promptly
  prod: 21_600_000, // 6h — users, not developers
};

/** Interval for a channel; unknown channel names get the prod cadence, because
 *  a custom channel is far more likely to be a release channel than a dev one. */
export function defaultInterval(channel: string): number {
  return CHANNEL_INTERVAL_MS[channel] ?? CHANNEL_INTERVAL_MS.prod!;
}

/** THE reading of deno.json `build.channel` — the channel stamped into an
 *  artifact. `aio ship`, `am publish` and the running app each read it
 *  themselves, three ways for a value that is not a channel name (`5`, `""`):
 *  ship published to "prod", publish wrote into `<dir>/5/` (or the dir's
 *  root), and the app followed the raw value. A non-empty string is the
 *  channel; anything else is no stamp (build-shape.ts warns at build time),
 *  and each reader's own default applies — "prod" for the publishers,
 *  {@linkcode resolveChannel}'s chain for the app. @internal */
export function buildChannel(build: unknown): string | undefined {
  const c = (build as { channel?: unknown } | null | undefined)?.channel;
  return typeof c === "string" && c !== "" ? c : undefined;
}

/** Where the channel default comes from, most specific first.
 *
 *  The artifact's own STAMP is the default rather than a constant, and that is
 *  the whole reason the stamp exists: a test build that followed the prod
 *  channel would update itself into the prod release and vanish — the tester
 *  loses the build they were testing and never learns why. A prod build that
 *  followed dev would push unreviewed code to end users. Both are silent, and
 *  the correct default is knowable at build time, so it is decided there. */
export function resolveChannel(src: {
  /** `--channel=` on this run. */
  flag?: string;
  /** `AIO_UPDATE_CHANNEL` in this environment. */
  env?: string;
  /** Pinned in this install's trust store (`data/update-trust.json`) — written
   *  only by `updates.setChannel()`. */
  pinned?: string;
  /** Stamped into the artifact at build time (deno.json `build.channel`). */
  stamp?: string;
  /** Explicit `updates.channel` in the app's own config. */
  config?: string;
}): string {
  // The STAMP outranks the config literal, and that is the whole point of the
  // paragraph above: the stamp says what this ARTIFACT is, while the literal
  // says what the source tree defaults to. A test build carries a test stamp
  // and a prod config line, and letting the literal win is exactly the silent
  // "the tester's build updated itself into prod" this mechanism exists to
  // prevent. An operator who wants something else says so per run (--channel,
  // AIO_UPDATE_CHANNEL) or per install (setChannel → pinned).
  return src.flag || src.env || src.pinned || src.stamp || src.config || "prod";
}

/** Decide what kind of source a URL is.
 *
 *  Deliberately narrow. A wrong guess here is not a cosmetic error — it points
 *  an app at a location that will never answer, and the failure surfaces as
 *  "no updates available", which is indistinguishable from being up to date.
 *  So only unambiguous shapes are inferred, and everything else throws asking
 *  for `kind:` rather than picking one. */
export function classifySource(
  source: string,
  explicit?: UpdateSourceKind,
): UpdateSourceKind {
  if (source.startsWith("github:")) {
    if (!GITHUB_SOURCE.test(source) || explicit === "git") {
      throw new Error(
        `[updates] "${source}" is not a GitHub release source — write ` +
          `github:OWNER/REPO (its releases, a manifest source), or ` +
          `https://github.com/OWNER/REPO with kind: "git" to rebuild from ` +
          `the repository.`,
      );
    }
    return "manifest";
  }
  if (explicit) return explicit;
  if (/^git[+@]/.test(source) || /^ssh:\/\//.test(source)) return "git";
  if (/\.git\/?$/.test(source)) return "git";
  let url: URL;
  try {
    url = new URL(source);
  } catch {
    throw new Error(
      `[updates] source is not a URL: "${source}". Use https://…, file:///…, ` +
        `or a git remote.`,
    );
  }
  // A forge URL with exactly owner/repo is a repository; anything deeper is a
  // path someone is publishing artifacts under.
  const forge = /(^|\.)(github\.com|gitlab\.com|bitbucket\.org|codeberg\.org)$/;
  // aio-ok: path-split — a URL pathname
  const segments = url.pathname.split("/").filter(Boolean);
  if (forge.test(url.hostname)) {
    if (segments.length === 2) return "git";
    throw new Error(
      `[updates] cannot tell whether "${source}" is a git repository or a ` +
        `location holding published artifacts — say which with ` +
        `updates: { source, kind: "git" | "manifest" }.`,
    );
  }
  return "manifest";
}

/** `github:OWNER/REPO` — a repository's GitHub releases, read as a manifest
 *  source: the release assets are `am publish`'s files, flat. `_` in the
 *  owner: Enterprise Managed Users (`name_shortcode`). */
const GITHUB_SOURCE = /^github:([A-Za-z0-9_-]+)\/([A-Za-z0-9._-]+)$/;

/** Where `github:` sources live. @internal — a test points it at a local
 *  server. */
export const _githubHost = { base: "https://github.com" };

/** The release folder a `github:` source reads for `channel`, or null for any
 *  other source. `prod` is the latest release (GitHub's `latest`: newest, not
 *  a draft, not a prerelease); any other channel is the release TAGGED with
 *  the channel's name. Its assets are reached by name; GitHub redirects each to
 *  its asset host, and the downloads follow that redirect. */
function githubReleaseDir(source: string, channel: string): string | null {
  const m = GITHUB_SOURCE.exec(source);
  if (!m) return null;
  const at = channel === "prod"
    ? "latest/download"
    : `download/${encodeURIComponent(channel)}`;
  return `${_githubHost.base}/${m[1]}/${m[2]}/releases/${at}`;
}

/** Where a person finds `channel`'s releases — named in messages that send
 *  them to fetch one by hand. */
export function channelLocation(source: string, channel: string): string {
  const m = GITHUB_SOURCE.exec(source);
  return m
    ? `${_githubHost.base}/${m[1]}/${m[2]}/releases`
    : `${source}/${channel}/`;
}

/** Turn `check` into a poll interval, refusing what cannot be one.
 *
 *  Both of the values this rejects used to be accepted silently and both are
 *  worse than a crash: a negative or sub-second number set `intervalMs` to
 *  something the scheduler treats as "never" (an app that believes it polls and
 *  does not), and `NaN` reached `setTimeout` as 0 — a tight loop hammering
 *  somebody's release host from every install that shipped with it. A config
 *  value that cannot mean anything is a boot-time error, at the site, naming
 *  what was written. */
function resolveInterval(check: boolean | number, channel: string): number {
  if (check === true) return defaultInterval(channel);
  if (check === false) return 0;
  if (typeof check !== "number" || !Number.isFinite(check) || check < 1000) {
    throw new Error(
      `[updates] check: ${
        typeof check === "number" ? check : JSON.stringify(check)
      } is not a poll interval. ` +
        `Use \`true\` (the channel's cadence — ${
          defaultInterval(channel)
        }ms on "${channel}"), \`false\` (never poll; \`updates.check()\` ` +
        `only), or a number of milliseconds >= 1000.`,
    );
  }
  // setTimeout truncates a delay past 2^31-1 ms to ~1 ms: a 30-day poll became
  // a tight loop against the release host. Clamped (not refused — it booted
  // before); `startUpdates` says so in the log.
  return Math.min(check, MAX_TIMER_DELAY);
}

/** Apply defaults to whatever the app declared. */
export function resolveUpdates(
  input: UpdatesInput,
  ctx: { flag?: string; env?: string; pinned?: string; stamp?: string } = {},
): ResolvedUpdates {
  const cfg: UpdatesConfig = typeof input === "string"
    ? { source: input }
    : input;
  const kind = classifySource(cfg.source, cfg.kind);
  // A git source follows a REF, and there is no universal ref named "prod".
  // Defaulting it to the stamp/prod chain would silently follow a branch that
  // does not exist, which reads to the user as "no updates, ever".
  const channel = kind === "git"
    ? (ctx.flag || ctx.env || ctx.pinned || cfg.channel || "main")
    : resolveChannel({ ...ctx, config: cfg.channel });
  return {
    source: cfg.source.replace(/\/+$/, ""),
    kind,
    channel,
    intervalMs: resolveInterval(cfg.check ?? true, channel),
    auto: cfg.auto ?? false,
    key: cfg.key,
    keys: cfg.keys,
    canApply: cfg.canApply,
    allowUnsigned: cfg.allowUnsigned ?? false,
    // The dev channel exists to be shipped into, and what gets shipped into it
    // is alphas and rcs; every other channel is a release channel, where a
    // prerelease is an accident until somebody says otherwise.
    prerelease: cfg.prerelease ?? channel === "dev",
    keepOld: resolveKeepOld(cfg),
    declared: { check: cfg.check, prerelease: cfg.prerelease },
  };
}

/** The same config, following `channel` instead.
 *
 *  `intervalMs` and `prerelease` are DERIVED from the channel when the app did
 *  not pin them (`check: true`, no `prerelease`). A `setChannel("dev")` that
 *  only swapped the name kept prod's 6h poll and its "a prerelease is not
 *  offered" rule — so the dev channel, which exists to be shipped alphas into,
 *  never offered one until the app restarted and resolved the pin afresh.
 *  Re-deriving here makes the running app and the next boot agree. */
export function withChannel(
  config: ResolvedUpdates,
  channel: string,
): ResolvedUpdates {
  const d = config.declared;
  return {
    ...config,
    channel,
    intervalMs: d
      ? resolveInterval(d.check ?? true, channel)
      : config.intervalMs,
    prerelease: d ? d.prerelease ?? channel === "dev" : config.prerelease,
  };
}

/** The manifest URL for a channel and platform.
 *
 *  Platform is in the PATH as well as inside the signed manifest: the path
 *  keeps a mac client from ever downloading a linux build, and the signed field
 *  catches the case where the paths were populated wrongly. Neither alone is
 *  enough — one prevents the mistake, the other detects it. */
export function manifestUrl(
  source: string,
  channel: string,
  platform: { os: string; arch: string },
): string {
  const file = `${platform.os}-${platform.arch}.json`;
  const github = githubReleaseDir(source, channel);
  if (github) return `${github}/${file}`;
  return `${source.replace(/\/+$/, "")}/${channel}/${file}`;
}

/** Resolve a manifest's `url` against the manifest's own location, so a release
 *  published beside its manifest needs no absolute URLs. */
export function artifactUrl(manifestUrlStr: string, m: ShipManifest): string {
  return new URL(m.url ?? "", manifestUrlStr).href;
}

// ── versions ────────────────────────────────────────────────────────────────

type Parsed = { nums: number[]; pre: string[] };

/** A string this comparator can actually order: an optional leading `v`, one to
 *  three numeric components, an optional `-prerelease`, an optional `+build`.
 *
 *  Anything else is UNORDERABLE and must be refused rather than parsed. The old
 *  parser ran everything through `Number.parseInt(n, 10) || 0`, so every string
 *  it could not read became `0.0.0` — and a compiled binary whose version could
 *  not be determined reports itself as `"unknown (compiled binary …)"`. That
 *  compared as `0.0.0`, which is older than every release ever published, so an
 *  app with `auto: true` downloaded, swapped, restarted, still could not read
 *  its version, and did it again: an infinite update loop, caused entirely by a
 *  fallback that looked harmless. */
const ORDERABLE =
  /^v?\d+(?:\.\d+){0,2}(?:-[0-9A-Za-z][0-9A-Za-z.-]*)?(?:\+[0-9A-Za-z][0-9A-Za-z.-]*)?$/;

/** Can `compareVersions` order this string? Callers that must not throw — the
 *  update decision, which turns it into a refusal the user can read — ask
 *  first. */
export function isComparableVersion(v: string): boolean {
  return ORDERABLE.test(v.trim());
}

/** The version tokens a `--version` answer names. Pure.
 *
 *  The answer is `versionLine()`'s `<appId> <version> (aio <x>)`; the
 *  framework's own `(aio …)` is left out, so an app whose version happens to
 *  equal aio's cannot pass on aio's. Whole tokens: `1.2.3` is not `1.2.30`.
 *  A line of that shape is read by position — the token after the app id —
 *  so an app id that looks like a version (`2048`) is not reported as one.
 *  An answer with no such line falls back to every version-shaped token. */
export function reportedVersions(stdout: string): string[] {
  const lines = [
    ...stdout.matchAll(
      /^[ \t]*\S+(?:[ \t]+(\S+))?[ \t]+\(aio [^)]*\)[ \t\r]*$/gm,
    ),
  ];
  if (lines.length) {
    return lines.map((m) => m[1] ?? "").filter(isComparableVersion);
  }
  return stdout.replace(/\(aio [^)]*\)/g, " ").split(/\s+/)
    .filter((t) => t !== "" && isComparableVersion(t));
}

function requireComparable(v: string): void {
  if (isComparableVersion(v)) return;
  throw new Error(
    `[updates] cannot order the version "${v}" — it is not a version number ` +
      `(expected 1.2.3, optionally -rc.1 and +build). Nothing may be compared ` +
      `against it: treating an unreadable version as 0.0.0 is how an app ` +
      `updates itself in a loop. Fix: give the build a real \`version\` in ` +
      `deno.json, or re-publish the release with \`aio ship\`.`,
  );
}

function parseVersion(v: string): Parsed {
  // Build metadata is stripped FIRST, before the prerelease split, because
  // SemVer §10 says it takes no part in precedence — and splitting the other
  // way round is what made `1.2.3+build-1` a "prerelease" of `1.2.3` (the `-`
  // inside the build tag became the prerelease separator). It sorted BELOW the
  // release it was a build of, and `isPrerelease` reported it as one, so a
  // publisher stamping the commit into the version had their releases silently
  // filtered out on every non-dev channel.
  const noBuild = v.trim().replace(/^v/, "").split("+", 1)[0]!;
  const dash = noBuild.indexOf("-");
  const core = dash === -1 ? noBuild : noBuild.slice(0, dash);
  const pre = dash === -1 ? "" : noBuild.slice(dash + 1);
  const nums = core.split(".").map((n) => Number.parseInt(n, 10) || 0);
  while (nums.length < 3) nums.push(0);
  return { nums, pre: pre.split(".").filter(Boolean) };
}

function comparePre(a: string[], b: string[]): number {
  // No prerelease outranks any prerelease: 1.0.0 > 1.0.0-alpha.
  if (!a.length && !b.length) return 0;
  if (!a.length) return 1;
  if (!b.length) return -1;
  return comparePieces(pieces(a), pieces(b));
}

/** A prerelease as the sequence of letter-runs and digit-runs it is made of,
 *  dots or no dots: `alpha62` and `alpha.62` are both `["alpha", "62"]`.
 *
 *  SemVer compares alphanumeric identifiers as ASCII strings, which puts
 *  `alpha9` AFTER `alpha62` — "9" > "6" — and this project's own tags are
 *  exactly that shape (`v1.0.0-alpha62`, `v1.0.0-alpha63`). Read literally, the
 *  updater told an app on `alpha9` that it was newer than the published
 *  `alpha62` and never offered the release; `am`, which parses the number out,
 *  ordered the same pair the other way. Two comparators, two answers, one repo.
 *
 *  So the order is PIECEWISE: letters as letters, digit runs as numbers, and a
 *  dot is just a boundary (`rc1` ≡ `rc.1`). Every ordering SemVer's own spec
 *  lists still holds (`alpha < alpha.1 < alpha.beta < beta < beta.2 < beta.11
 *  < rc.1 < release`) — the two differ only where a digit run sits inside an
 *  identifier, and there this is the order every human and the rest of the
 *  toolchain already assume. */
function pieces(ids: string[]): string[] {
  return ids.flatMap((id) => id.match(/\d+|\D+/g) ?? []);
}

/** Exported for the one place that must agree with it byte-for-byte: `am`. */
export function comparePieces(pa: string[], pb: string[]): number {
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const a = pa[i], b = pb[i];
    if (a === undefined) return -1; // the shorter sequence is the earlier one
    if (b === undefined) return 1;
    const an = /^\d+$/.test(a), bn = /^\d+$/.test(b);
    if (an && bn) {
      const d = Number(a) - Number(b);
      if (d) return d < 0 ? -1 : 1;
    } else if (an !== bn) {
      return an ? -1 : 1; // numeric pieces rank below alphabetic ones
    } else if (a !== b) {
      return a < b ? -1 : 1;
    }
  }
  return 0;
}

/** Semver comparison with prerelease ordering. -1 · 0 · 1.
 *
 *  THROWS on a string it cannot order — see `isComparableVersion`. Build
 *  metadata is ignored, so `1.2.3+a` and `1.2.3+b` compare equal (they are the
 *  same version; whether they are the same BUILD is a digest question, and
 *  `decide` asks it separately). */
export function compareVersions(a: string, b: string): number {
  requireComparable(a);
  requireComparable(b);
  const pa = parseVersion(a), pb = parseVersion(b);
  for (let i = 0; i < 3; i++) {
    const d = (pa.nums[i] ?? 0) - (pb.nums[i] ?? 0);
    if (d) return d < 0 ? -1 : 1;
  }
  return comparePre(pa.pre, pb.pre);
}

/** Does this install follow prereleases?
 *
 *  The app's own word when it gave one. When it did not, a release channel
 *  does not offer prereleases — EXCEPT to an install that is already on a
 *  staged line. `"version": "1.2-beta"` makes every build of that app a
 *  prerelease, so the "a prerelease is an accident here" rule would have
 *  switched the app's own updates off the moment it said how finished it was,
 *  and reported that as `kind: "current"`: the quiet arm, on the default
 *  channel, for exactly the apps that asked for the feature.
 *
 *  A `-dirty` / `-nogit` mark does NOT count. It says a build is not
 *  reproducible, not that it is on a prerelease line, and an unreproducible
 *  build is one nobody published. Pure. */
export function followsPrereleases(
  resolved: { prerelease: boolean; declared?: { prerelease?: boolean } },
  current: string,
): boolean {
  // An absent `declared` means nothing was said — the same as a `declared`
  // that carries no `prerelease`.
  const said = resolved.declared?.prerelease;
  if (said !== undefined) return said;
  return resolved.prerelease || versionStage(current) !== null;
}

/** Is `candidate` a prerelease (`1.2.0-rc.1`)? Build metadata is not a
 *  prerelease: `1.2.3+build-1` is the release `1.2.3`. */
export function isPrerelease(v: string): boolean {
  return parseVersion(v).pre.length > 0;
}

// ── data compatibility ──────────────────────────────────────────────────────

/** What the RUNNING app has on disk right now: the persisted schema version of
 *  each cell, plus aio's own persistence schema. */
export type LocalData = {
  schema: number;
  /** False when this install has no store open (`persist: false`): `schema`
   *  is the build's constant, not a format anything was written in, so a
   *  store-format change has nothing to migrate or to be unreadable. Absent
   *  is read as a store. */
  store?: boolean;
  /** cellId → the version currently persisted. */
  cells: Record<string, number>;
  /** SHA-256 of the artifact this install is RUNNING, when it is known.
   *
   *  The whole reason "I republished 1.2.3 with new bytes" can be detected at
   *  all. A version string cannot answer it — two different builds carry the
   *  same one — so the digest is the only fact that separates them. Recorded by
   *  the runtime (the digest that was verified at the last swap, or one
   *  measured from the running artifact once), never guessed.
   *
   *  Absent means UNKNOWN, and unknown is never an offer: an install that
   *  cannot say what it is running must not be told it is running the wrong
   *  thing. */
  installedSha256?: string;
  /** The signed `releasedAt` of the release that installed that artifact, when
   *  known. A same-version manifest released BEFORE it is an older build — a
   *  stale CDN copy or a replay — never a rebuild to install. */
  installedReleasedAt?: string;
};

/** The verdict on whether a release can be installed over this data. */
export type CompatVerdict = {
  /** Safe to install. When false the release is NEVER offered as an update. */
  ok: boolean;
  /** Installing it will run migrations — so a backup is taken first, and a
   *  rollback afterwards must restore that backup rather than just the binary. */
  migrates: boolean;
  /** Why it cannot be installed. Shown verbatim; each line names a cell. */
  blockers: string[];
  /** Survivable, but the user should know (a cell disappeared, say). */
  warnings: string[];
};

/** Is this actually a data contract, or just an object that reached us?
 *
 *  Checked rather than trusted because nothing else checks it: the manifest is
 *  cast, not parsed, and this gate is the last thing between a release and an
 *  app's data. */
function isDataContract(c: unknown): c is DataContract {
  if (typeof c !== "object" || c === null) return false;
  const o = c as Record<string, unknown>;
  if (typeof o.schema !== "number" || !Number.isFinite(o.schema)) return false;
  if (typeof o.cells !== "object" || o.cells === null) return false;
  return Object.values(o.cells as Record<string, unknown>).every((v) => {
    if (typeof v !== "object" || v === null) return false;
    const cell = v as Record<string, unknown>;
    return typeof cell.version === "number" &&
      typeof cell.migratesFrom === "number";
  });
}

/** What is wrong with it, in the blocker line — "malformed" alone sends
 *  someone to read a manifest by hand. */
function describeContract(c: unknown): string {
  if (typeof c !== "object" || c === null) return `it is ${typeof c}`;
  const o = c as Record<string, unknown>;
  if (typeof o.schema !== "number") return "no `schema` version";
  if (typeof o.cells !== "object" || o.cells === null) return "no `cells` map";
  return "a cell entry without `version`/`migratesFrom`";
}

/** Decide whether a published build can take over this app's data.
 *
 *  This is the gate behind the project's hardest rule: an update never breaks
 *  the app or its data. Anything it cannot prove safe becomes a blocker, and a
 *  blocked release is reported as "a newer version exists that cannot migrate
 *  your data" — never offered as something to click Yes on. */
export function dataCompatibility(
  local: LocalData,
  contract: DataContract | undefined,
): CompatVerdict {
  const blockers: string[] = [];
  const warnings: string[] = [];
  let migrates = false;

  const persisted = Object.entries(local.cells);

  // A contract that is PRESENT but not a contract is not a pass. The manifest
  // arrives as `JSON.parse(text) as ShipManifest` — a cast, not a validation —
  // so a mis-published or older-format release could hand this gate `{}` (a
  // TypeError from inside the thing whose contract is "anything it cannot prove
  // safe becomes a blocker") or `{cells:{…}}` with no `schema`, where
  // `undefined < local.schema` is false and the backwards-schema blocker simply
  // could not fire. Both are now what they always should have been: a refusal.
  if (contract && !isDataContract(contract)) {
    return {
      ok: false,
      migrates,
      blockers: [
        `the release's data contract is malformed (${
          describeContract(contract)
        }) ` +
        `— it cannot be checked against your data, so it is not offered. ` +
        `Re-publish with \`aio ship\`, which derives the contract from the ` +
        `cells the build actually runs.`,
      ],
      warnings,
    };
  }

  if (!contract) {
    // Nothing on disk to protect — an app with no persisted cell versions
    // cannot have its data broken by a schema it does not have.
    if (persisted.length === 0) {
      return { ok: true, migrates, blockers, warnings };
    }
    return {
      ok: false,
      migrates,
      blockers: [
        "the release does not declare what it does with persisted data — " +
        "re-publish it with `aio ship` so the data contract is signed",
      ],
      warnings,
    };
  }

  if (local.store === false) {
    // No store — nothing a store-format change could migrate or strand.
  } else if (contract.schema < local.schema) {
    blockers.push(
      `persistence schema goes backwards (on disk v${local.schema} → ` +
        `release v${contract.schema}); an older store format cannot read ` +
        `data this one wrote`,
    );
  } else if (contract.schema > local.schema) {
    // A store-format bump IS a migration: the new build rewrites the store at
    // boot (`migrateSchema`), and the old build refuses a newer-schema store
    // (the blocker above, from its side). This verdict only weighed per-cell
    // versions, so a PERSIST_SCHEMA_VERSION bump with no cell bump reported
    // `migrates: false` — no backup was taken, and a rollback then put back a
    // build that could not read the store it left behind.
    migrates = true;
  }

  for (const [id, onDisk] of persisted) {
    const c = contract.cells[id];
    if (!c) {
      // Deliberate on the author's part, and not destructive by itself: the
      // rows stay on disk, they just stop being read. Worth saying out loud.
      warnings.push(
        `cell "${id}" no longer exists in the release — its stored data will ` +
          `stop being loaded (it is not deleted)`,
      );
      continue;
    }
    if (c.version < onDisk) {
      blockers.push(
        `cell "${id}" goes backwards (on disk v${onDisk} → release ` +
          `v${c.version}) — the release is older than your data`,
      );
      continue;
    }
    if (c.version === onDisk) continue;
    if (c.migratesFrom > onDisk) {
      blockers.push(
        `cell "${id}" cannot migrate your data (on disk v${onDisk}, release ` +
          `writes v${c.version} and migrates only from v${c.migratesFrom}) — ` +
          `the release has no onMigrate covering your version`,
      );
      continue;
    }
    migrates = true;
  }

  return { ok: blockers.length === 0, migrates, blockers, warnings };
}

/** Derive this build's data contract from the cells it actually runs.
 *
 *  Measured, never declared twice: the same `version`/`onMigrate` the runtime
 *  uses to migrate at boot is what gets published, so a manifest cannot promise
 *  something the binary does not do.
 *
 *  `onMigrate` present ⇒ migrates from 1, because that hook's contract already
 *  is "called when the persisted version is older". Absent ⇒ this build can
 *  only read what it wrote, so an older store is unreadable and the update is
 *  never offered to anyone holding one. */
export function deriveDataContract(
  cells: Iterable<readonly [string, { version: number; onMigrate?: unknown }]>,
  schema: number,
): DataContract {
  const out: Record<string, CellContract> = {};
  for (const [id, info] of cells) {
    // version 0 is "unversioned" — no schema promise to make, and nothing that
    // can block. Publishing it as v0/from-0 keeps the gate a no-op for it.
    out[id] = {
      version: info.version,
      migratesFrom: info.onMigrate ? 1 : info.version,
    };
  }
  return { schema, cells: out };
}

// ── what a probe reads off `<binary> --aio-data-contract` ───────────────────
//
// stdout is the contract "and nothing else" only as far as aio decides it: an
// app's own module-level `console.log` lands there too, before aio runs a
// line, and a reader that parsed stdout whole refused that app's every publish
// with "is not JSON". So each fact is ALSO printed on a marked line of its own
// (stderr), found whatever else was printed. stdout keeps the bare JSON, for
// whoever reads that.
//
// A fixed marker can be printed by anyone — a line of that shape in the app's
// own output read as the framework's. The reader therefore hands the binary a
// value nobody else has (`AIO_PROBE_NONCE`), and the lines that carry it are
// the framework's: `[aio:<nonce>] app-id: notes`. Without one (a person at a
// terminal, a reader older than this) the plain `[aio] …` lines are printed.

/** The env var a probing reader sets to a value of its own. */
export const PROBE_NONCE_ENV = "AIO_PROBE_NONCE";

/** The facts a probe line can carry. */
export type ProbeFact = "data-contract" | "persisting-cells" | "app-id";

/** A probe nonce as the binary accepts it, or undefined — a value that could
 *  not be told from line content (a space, a bracket) is no nonce. Pure. */
export function probeNonce(value: string | undefined): string | undefined {
  return value && /^[A-Za-z0-9-]{8,64}$/.test(value) ? value : undefined;
}

/** What opens the line that carries `fact`. */
const probeMark = (fact: ProbeFact, nonce?: string) =>
  `[aio${nonce ? `:${nonce}` : ""}] ${fact}: `;

/** The one line `fact` is printed on. Pure. */
export function probeLine(
  fact: ProbeFact,
  value: string,
  nonce?: string,
): string {
  return probeMark(fact, nonce) + value;
}

/** What the binary said about `fact`, or null when it said nothing.
 *
 *  ONE rule for every fact. With `nonce`: the line that carries it — and once
 *  ANY line of the output carries it, the binary speaks it, so a plain line is
 *  never the answer (a fact it left out is left out). Otherwise the plain
 *  line, and the LAST one: aio prints its lines at the end of the boot, after
 *  anything the app's own modules printed. Pure. */
export function probedFact(
  output: string,
  fact: ProbeFact,
  nonce?: string,
): string | null {
  const lines = output.split("\n");
  const speaks = nonce !== undefined &&
    lines.some((l) => l.startsWith(`[aio:${nonce}] `));
  const mark = probeMark(fact, speaks ? nonce : undefined);
  let found: string | null = null;
  for (const line of lines) {
    if (line.startsWith(mark)) found = line.slice(mark.length).trim();
  }
  return found;
}

/** What opens the plain data-contract line. */
export const DATA_CONTRACT_MARK = probeMark("data-contract");

/** The contract text a plain marker line in `output` carries, or null when
 *  there is none (a build older than the marker: its stdout is the contract). */
export function markedDataContract(output: string): string | null {
  return probedFact(output, "data-contract");
}

// ── the decision ────────────────────────────────────────────────────────────

/** Why a fetched manifest is not something to offer. */
export type UpdateDecision =
  | {
    kind: "current";
    reason: string;
    /** A newer release left out because it is a prerelease this install does
     *  not follow — the checker says so once (it would read as up to date). */
    skippedPrerelease?: string;
  }
  | {
    kind: "offer";
    version: string;
    /** Why this is being offered, in the words the user sees. Load-bearing for
     *  the same-version case: "2.0.0 is available" while the app IS 2.0.0 reads
     *  as a bug unless it says "same version, new build". */
    reason: string;
    migrates: boolean;
    warnings: string[];
  }
  | { kind: "incompatible"; version: string; blockers: string[] }
  | { kind: "refused"; reason: string };

/** The tip of the followed ref, as `git ls-remote` reports it — one cheap
 *  network round-trip, no clone. */
export type GitHead = {
  sha: string;
  ref: string;
  /** `version` from the repo's deno.json, when the checker could read it. */
  version?: string;
};

/** Decide against a git source.
 *
 *  A repository has no signed manifest and no version ordering — a ref moves,
 *  and where it moves is the new version. So the comparison is identity, not
 *  order, and the DATA GATE CANNOT RUN YET: what the new commit does to the
 *  store is only knowable once it has been built. That check therefore happens
 *  after the build and before the restart, and `migrates` is reported unknown
 *  here rather than assumed false. */
export function decideGit(opts: {
  currentSha: string | null;
  head: GitHead;
  dismissed?: string | null;
}): UpdateDecision {
  const { head } = opts;
  if (!opts.currentSha) {
    return {
      kind: "refused",
      reason:
        "this install does not record the commit it was built from, so a git " +
        "source has nothing to compare against — reinstall with the one-line " +
        "runner, or publish artifacts and use a manifest source",
    };
  }
  if (opts.currentSha === head.sha) {
    return { kind: "current", reason: `${head.ref} is at ${short(head.sha)}` };
  }
  // The label is what the cell stores in `available.version` — and therefore
  // what `dismiss()` writes back. Comparing the dismissal against the full sha
  // alone made a git-source dismissal unmatchable: the cell never holds it.
  const version = head.version
    ? `${head.version} (${short(head.sha)})`
    : short(head.sha);
  if (opts.dismissed === head.sha || opts.dismissed === version) {
    return { kind: "current", reason: `${short(head.sha)} was dismissed` };
  }
  return {
    kind: "offer",
    version,
    reason: `${head.ref} moved to ${short(head.sha)}`,
    // Unknown until the commit is built and asked. The applier re-checks.
    migrates: false,
    warnings: [
      "a git source is rebuilt from the repository — its data compatibility " +
      "is verified after the build and before anything is restarted",
    ],
  };
}

function short(sha: string): string {
  return sha.slice(0, 8);
}

/** Turn a verified manifest into what the user is told.
 *
 *  Ordering matters, and it is: can these two versions be ORDERED at all →
 *  which is newer (or is it the same version rebuilt) → is it a prerelease this
 *  install follows → can this install perform that kind of install → does the
 *  release demand a stepping stone → does the user's data survive it → did the
 *  user already say no.
 *
 *  The installability check moved BELOW the comparison deliberately. Asked
 *  first, an Android manifest made every up-to-date Android app show a
 *  permanent "cannot install" notice; asked here, it is only raised about a
 *  release that would otherwise have been an offer.
 *
 *  `"incompatible"` is a distinct outcome from `"refused"` on purpose — the
 *  user is told a newer version exists and why they cannot take it, rather
 *  than being shown nothing (which reads as "I am up to date"). */
export function decide(opts: {
  current: string;
  manifest: ShipManifest;
  local: LocalData;
  /** Install targets this client can actually perform. */
  canInstall: ReleaseTarget[];
  /** Follow prerelease versions within the channel (`updates.prerelease`). */
  prerelease?: boolean;
  /** The version the user already said no to. */
  dismissed?: string | null;
  /** Where releases for this app are published — named in the blockers that
   *  ask the user to go and get something (a stepping stone, an APK). */
  source?: string;
  /** The resolved URL of THIS release's artifact, for the targets a running app
   *  cannot install for itself. */
  artifactUrl?: string;
  /** What the RUNNING install is. `canInstall` says what it can take; this
   *  says what it IS, which is a different fact and the one that decides
   *  whether a refusal can name a remedy. A macOS `.app` can install nothing
   *  at all, and "it can apply: nothing" is not an answer anybody can act
   *  on. Optional, so every existing caller keeps its exact behaviour. */
  installedTarget?: InstalledTarget;
}): UpdateDecision {
  const { manifest: m, current } = opts;

  // Before anything is compared: both strings must be orderable. A refusal
  // naming the string is the only honest answer — the alternative, which this
  // replaced, was to read both as 0.0.0 and report "current".
  if (!isComparableVersion(current)) {
    return {
      kind: "refused",
      reason:
        `this install cannot tell what version it is running ("${current}"), ` +
        `so it cannot tell whether ${m.version} is newer. Nothing is offered ` +
        `until it can. Fix: rebuild it from a deno.json that has a ` +
        `\`version\`, or reinstall from a published release.`,
    };
  }
  if (!isComparableVersion(m.version)) {
    return {
      kind: "refused",
      reason:
        `the release on "${m.channel}" declares version "${m.version}", which ` +
        `is not a version number — it cannot be ordered against ${current}. ` +
        `Fix: re-publish it with \`aio ship\` from a build whose deno.json ` +
        `\`version\` is a version (1.2.3, optionally -rc.1 and +build).`,
    };
  }

  const cmp = compareVersions(m.version, current);

  // ── the same version, rebuilt ──────────────────────────────────────────
  //
  // "I republished 1.2.3 with new bytes" is the update people actually ship
  // most often, and until this it was undetectable: `cmp === 0` returned
  // "you are the latest" and no digest of the INSTALLED artifact existed
  // anywhere to contradict it.
  //
  // Both digests must be known. An install that never recorded one stays
  // quiet — offering on ignorance would mean every install that predates this
  // re-downloading its own bytes once, forever, on every channel that does not
  // bump a version.
  const localSha = opts.local.installedSha256;
  // Case-blind: a manifest may state its digest in UPPERCASE (the validator
  // accepts it), while a digest measured from the installed file is lowercase
  // — an exact compare offered the running build back as a "rebuild" on
  // every check.
  const otherBuild = cmp === 0 && !!m.sha256 && !!localSha &&
    localSha.toLowerCase() !== m.sha256.toLowerCase();
  // …and released no earlier than the one installed: a CDN edge still caching
  // the manifest of the build that was re-published over (or a replay of it —
  // its signature is genuine) offered that build back, and the next fresh
  // edge the newer one: an install flip-flopping between two builds.
  const olderBuild = otherBuild &&
    Date.parse(m.releasedAt) < Date.parse(opts.local.installedReleasedAt ?? "");
  const rebuild = otherBuild && !olderBuild;
  if (olderBuild) {
    return {
      kind: "current",
      reason: `${current} is the latest (${m.channel} is serving an older ` +
        `build of it, released ${m.releasedAt} — a stale or replayed manifest)`,
    };
  }

  // ── the same bytes, a different version ────────────────────────────────
  //
  // The installed artifact IS the release (digests agree), but its signed
  // version is not the one the binary reports — `aio ship` stamped the version
  // from the repo, not from the artifact (a commit later, or `--version=`).
  // Offering it installed the identical bytes, which booted reporting the
  // same old version, which was offered again: with `auto: true` a
  // download→swap→restart loop forever. Not an offer — there is nothing to
  // install — and said by name, because the release itself is mis-signed.
  if (
    cmp !== 0 && !!m.sha256 && !!localSha &&
    localSha.toLowerCase() === m.sha256.toLowerCase()
  ) {
    return {
      kind: "current",
      reason: `this install already runs ${m.channel}'s ${m.version} ` +
        `artifact (same digest ${m.sha256.slice(0, 12)}…), but that build ` +
        `reports itself as ${current} — the release was signed with a ` +
        `version its binary does not carry, so installing it again changes ` +
        `nothing. Fix (publisher): re-ship it with \`aio ship\` from the ` +
        `build that reports ${m.version} (ship now refuses the mismatch).`,
    };
  }

  if (cmp < 0) {
    // Not an error worth alarming anyone about: it is what a channel switch
    // looks like from the old side, and what a rolled-back release looks like.
    return {
      kind: "current",
      reason: `${current} is newer than ${m.channel}'s ${m.version}`,
    };
  }
  if (cmp === 0 && !rebuild) {
    return {
      kind: "current",
      reason: localSha || !m.sha256
        ? `${current} is the latest`
        // Say WHY a same-version rebuild cannot be seen, once the manifest
        // carries a digest and this install does not. Silence here is the
        // difference between "up to date" and "unable to tell".
        : `${current} is the latest (this install has no recorded artifact ` +
          `digest, so a re-published build of ${current} cannot be detected)`,
    };
  }

  // A rebuild of the version already running is not a prerelease decision:
  // whatever this app is, it is already that. Filtering it here would refuse
  // to repair the very build the user is on.
  if (!rebuild && !opts.prerelease && isPrerelease(m.version)) {
    return {
      kind: "current",
      reason: `${m.version} is a prerelease — set ` +
        `updates: { prerelease: true } to follow it`,
      skippedPrerelease: m.version,
    };
  }

  if (!opts.canInstall.includes(m.target)) {
    if (opts.installedTarget === "macos-app") {
      // Information, not an error — the same shape as Android, and for the
      // same reason: the OS owns the install step. Every file in a `.app` is
      // covered by its code signature, so there is no way for the app to
      // replace itself in place and still be launchable; the user replaces
      // the bundle. What makes that actionable is the LINK, so it is here.
      const where = opts.artifactUrl ?? opts.source;
      return {
        kind: "incompatible",
        version: m.version,
        blockers: [
          `${m.version} is available, and a macOS app cannot install it ` +
          `over itself: this release is a "${m.target}", not a signed .app ` +
          `(.app.tar.gz, "electron-app"), and every file inside a .app is ` +
          `covered by the bundle's code signature, so replacing one leaves an ` +
          `app macOS will not open. ` +
          (where
            ? `Download ${where}, then drag the new app into /Applications, ` +
              `replacing this one. Your data is kept — it lives in ` +
              `~/Library/Application Support, not in the bundle.`
            : `Download the new release for macOS, then drag the new app ` +
              `into /Applications, replacing this one. Your data is kept — ` +
              `it lives in ~/Library/Application Support, not in the bundle.`),
        ],
      };
    }
    if (m.target === "android") {
      // Information, not an error. An APK is installed by the OS package
      // installer, and the one thing that makes that actionable is the LINK —
      // which the old refusal did not carry, so the user was told to "open the
      // release page" and never told which one.
      const where = opts.artifactUrl ?? opts.source;
      return {
        kind: "incompatible",
        version: m.version,
        blockers: [
          `${m.version} is available as an Android package, and Android ` +
          `installs those through the system installer — an app cannot ` +
          `replace its own APK. ` +
          (where
            ? `Open ${where} on the device and tap it to update.`
            : `Open the release location for this app on the device to update.`),
        ],
      };
    }
    if (opts.installedTarget === "electron-zip" && m.target === "binary") {
      // An unpacked desktop install (the Windows one-click .exe makes one, and
      // so does the .zip) updates from the release's .zip. The channel has
      // the program and not the zip: "reinstall from what this channel
      // serves" would install this same kind again, and be refused again.
      return {
        kind: "refused",
        reason: `${m.version} was published to "${m.channel}" without its ` +
          `.zip, and this install updates from the .zip ` +
          `(<os>-<arch>.electron-zip.json) — a publishing mistake, not ` +
          `something wrong with this install: there is nothing to reinstall ` +
          `here. Fix (publisher): publish the build's .zip beside its .exe ` +
          `(am publish does both from one build).`,
      };
    }
    return {
      kind: "refused",
      reason: `this install cannot apply a "${m.target}" release (it can ` +
        `apply: ${opts.canInstall.join(", ") || "nothing"}) — the release ` +
        `location is serving a different kind of artifact than this install ` +
        `was made from. Fix: publish a "${
          opts.canInstall[0] ?? "matching"
        }" artifact to "${m.channel}", or reinstall from the artifact this ` +
        `channel actually serves.`,
    };
  }

  if (m.minFrom) {
    if (!isComparableVersion(m.minFrom)) {
      return {
        kind: "refused",
        reason:
          `the release declares minFrom: "${m.minFrom}", which is not a ` +
          `version number, so it cannot be checked against ${current}. Fix: ` +
          `re-publish with \`aio ship\`.`,
      };
    }
    if (compareVersions(current, m.minFrom) < 0) {
      return {
        kind: "incompatible",
        version: m.version,
        blockers: [
          `${m.version} can only be installed over ${m.minFrom} or newer, and ` +
          `this install is ${current}. Install ${m.minFrom} first, from ` +
          `${
            opts.source
              ? channelLocation(opts.source, m.channel)
              : "the location this app publishes releases to"
          } (the same channel this update came from — a stepping-stone release ` +
          `is kept there for exactly this), then update again.`,
        ],
      };
    }
  }

  const compat = dataCompatibility(opts.local, m.data);
  if (!compat.ok) {
    return {
      kind: "incompatible",
      version: m.version,
      blockers: compat.blockers,
    };
  }

  // A dismissal is by VERSION, so it covers a rebuild of that version too —
  // the user said no to `2.0.0`, and a differently-built `2.0.0` is still
  // `2.0.0`. `undismiss()` is the way back; there is no version string that
  // could distinguish the two for a human anyway.
  if (
    opts.dismissed && isComparableVersion(opts.dismissed) &&
    compareVersions(m.version, opts.dismissed) <= 0
  ) {
    return { kind: "current", reason: `${m.version} was dismissed` };
  }

  return {
    kind: "offer",
    version: m.version,
    reason: rebuild
      ? `same version, new build — ${m.channel} is serving a different ` +
        `${m.version} (${m.sha256.slice(0, 12)}…) than the one installed ` +
        `(${localSha!.slice(0, 12)}…)`
      : `${m.version} is newer than ${current}`,
    migrates: compat.migrates,
    warnings: compat.warnings,
  };
}
