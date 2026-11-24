// updates-runtime.ts — the server half of the `updates` cell.
//
// This is where the pure decision layer (updates-core), the IO layer
// (updates-check) and the swap primitives (updates-apply) meet. It owns
// exactly one thing: the ORDER in which they run, which is the part that has
// to be right every time.
//
//   check:  fetch → verify claims → pin key (TOFU) → decide → report
//   apply:  download → verify bytes → back up if migrating → swap → mark
//           pending → hand over
//
// Nothing may be reordered. Verifying after downloading is fine; installing
// before verifying is not. Backing up after migrating is useless. Handing over
// before writing the pending marker loses the ability to roll back.
import { basename, dirname, join } from "@std/path";
import { existsSync } from "@std/fs";
import { SHARED_RUNTIME_MARKER } from "../electron/shared-runtime.ts";
import type { Log } from "../diagnostics/logger-api.ts";
import {
  keyFingerprint,
  type ReleaseTarget,
  SAFE_TOKEN,
  type ShipExpectations,
  type ShipManifest,
  verifyManifestClaims,
} from "../build/ship.ts";
import {
  type ApplyOptions,
  type CheckOptions,
  type CheckResult,
  createUpdatesCell,
  type UpdatesCell,
  type UpdatesRuntime,
} from "../state/updates-cell.ts";
import {
  artifactUrl,
  decide,
  decideGit,
  type LocalData,
  manifestUrl,
  type ResolvedUpdates,
  withChannel,
} from "./updates-core.ts";
import {
  cacheCurrentEtag,
  currentCommit,
  downloadArtifact,
  ensureWritable,
  fetchInstallManifest,
  fileSha256,
  forgetInstalledDigest,
  gitLsRemote,
  MB,
  pinKey,
  readTrust,
  recordInstalledSha256,
  verifyDownload,
  writeTrust,
} from "./updates-check.ts";
import { artifactFromPatch } from "./updates-patch.ts";
import { treeFromPatch } from "./updates-tree.ts";
import { prefetchSharedElectron } from "./updates-electron.ts";
import {
  artifactPath,
  clearPending,
  detectTarget,
  exeIdentity,
  failedUpdatePath,
  firstBootPath,
  installableTargets,
  installDir,
  type InstalledTarget,
  installName,
  KEEP_OLD,
  launchArtifactPath,
  macAppUpdateBlocker,
  macBundleExecutable,
  oldCopyPath,
  type PendingMark,
  pruneKeepingNewest,
  pruneOld,
  readPending,
  relaunch,
  replacedExeIdentity,
  sayPruned,
  smokeTestArtifact,
  swapArtifact,
  swapDirectoryDetached,
  unpackAppTarball,
  unpackArchive,
  verifyMacBundle,
  versionedInstall,
  writePending,
  writeRecordAtomic,
  zipLauncher,
} from "./updates-apply.ts";
import {
  assertNotInTheWay,
  claim,
  forget,
  isOwn,
  made,
  setAsideChanged,
} from "./updates-owned.ts";
import {
  dataCompatibility,
  DEFAULT_KEEP_OLD,
  followsPrereleases,
} from "./updates-core.ts";
import { moveSharedUses } from "../electron/shared-runtime.ts";
import { rebuildFromGit } from "./updates-rebuild.ts";
import { retireProfile } from "./updates-retire.ts";
import { isServiceSupervised } from "./aio-lifecycle.ts";
import { splitRuntimeVersion } from "./app-version.ts";
import { thrownText } from "../diagnostics/fmt.ts";

export type UpdatesRuntimeDeps = {
  config: ResolvedUpdates;
  /** The `updates` cell this runtime reports progress, phase and backup path
   *  into. Absent ⇒ the process-wide one; a second app in the process passes
   *  its own (see `UpdatesSlot`). */
  cell?: UpdatesCell;
  /** The app's `data/` directory — the trust store and backups live here. */
  dataDir: string;
  appVersion: string;
  /** The app's own name, as `aio ship` stamped it into the manifest. A release
   *  naming another app is refused before its signature is even looked at —
   *  two apps sharing one release path is a real mistake with a far more
   *  actionable message than "untrusted key". */
  appName?: string;
  /** What is on disk right now, for the data-compatibility gate. */
  local: LocalData;
  exposed: boolean;
  log: Log;
  /** argv to replay into the successor process. */
  argv: string[];
  /** Consistent copy of the state database (SQLite `VACUUM INTO`). Absent for
   *  an app with no persistence — then there is nothing to back up. */
  snapshot?: (path: string) => Promise<void>;
  /** Stop the app cleanly before handing over. */
  shutdown?: () => Promise<void>;
  /** Overridable so tests can assert the handover without ending the process. */
  exit?: (code: number) => void;
  /** The artifact to replace. Defaults to what this process is running from —
   *  injected so a test can drive a real swap against a temp file. */
  artifact?: string;
  /** Install strategies this process can perform. Defaults to what the running
   *  artifact supports. */
  canInstall?: ReleaseTarget[];
  /** What this install IS, as opposed to what it can take. Defaults to the
   *  detected target; injected so a test can be a macOS `.app` on Linux. */
  installedTarget?: InstalledTarget;
  /** Start the successor. Injected so a test can assert the handover without
   *  actually launching anything. */
  relaunch?: (opts: { artifact: string; args: string[] }) => void;
  /** Hand a directory swap to the system shell. Injected in tests. */
  swapDirectory?: typeof swapDirectoryDetached;
  /** `codesign --verify` of a staged `.app` (`electron-app`). Injected in
   *  tests — Linux has no codesign. */
  verifyBundle?: typeof verifyMacBundle;
  /** Where a git rebuild works. Injected in tests; defaults to a temp dir. */
  makeWorkDir?: () => Promise<string>;
  /** The Electron pre-download (`updates-electron.ts`). Injected in tests. */
  prefetchElectron?: typeof prefetchSharedElectron;
  /** Under a service manager (default: {@linkcode isServiceSupervised}).
   *  Injected in tests — the environment is the whole process's. */
  supervised?: boolean;
  /** The shared Electron store (default: its own location). Injected in
   *  tests, so a test never touches the real one. */
  sharedStore?: string;
};

/** `retireData` — see `retireProfile`. Read here through the public
 *  `ApplyOptions`; the field is declared on the cell's type. */
type ApplyOpts = ApplyOptions & { retireData?: boolean };

export function createUpdatesRuntime(deps: UpdatesRuntimeDeps): UpdatesRuntime {
  const { config, log } = deps;
  let channel = config.channel;
  // The manifest that produced the current offer. `apply` installs THIS, never
  // a freshly-fetched one: re-fetching between the user seeing a version and
  // agreeing to it would install something they were never shown.
  let offered: ShipManifest | null = null;
  /** Where each fetched manifest's relative URLs resolve (`base` of the
   *  fetch: the tag's own folder behind a `github:` "latest" redirect). */
  const bases = new WeakMap<ShipManifest, string>();
  /** The prerelease last said to be skipped — said once, not every poll. */
  let saidSkipped: string | null = null;
  /** The refused release last warned about — said once, not every poll. */
  let saidRefused: string | null = null;
  // The release the DATA GATE refused, kept for the one-way door
  // (`apply({ acceptDataLoss: true })`). Same rule as `offered`: the operator
  // installs the release they were shown the blockers for.
  let blocked: { manifest: ShipManifest; blockers: string[] } | null = null;
  // The restart, once it has been scheduled. Awaited by tests and by anything
  // that wants to know the handover actually ran — see `deferHandOver`.
  let handover: Promise<void> | null = null;

  const platform = { os: Deno.build.os, arch: Deno.build.arch };
  const targetOf = () => deps.artifact ?? artifactPath();
  const keepOld = config.keepOld ?? DEFAULT_KEEP_OLD;
  const supervised = () => deps.supervised ?? isServiceSupervised();
  const canInstall = () => deps.canInstall ?? installableTargets();
  const installedTarget = () => deps.installedTarget ?? detectTarget();

  function expectations(): ShipExpectations {
    const trust = readTrust(deps.dataDir);
    return {
      name: deps.appName,
      channel,
      platform,
      // A configured roster is the whole statement of trust: dropping a key
      // from `keys` (the last step of a rotation) must retire it even when it
      // was pinned on first use — an explicit `key` already replaces the pin.
      key: config.key ?? (config.keys?.length ? undefined : trust.key),
      keys: config.keys,
      allowUnsigned: config.allowUnsigned,
    };
  }

  /** How a release is described to the user, once it has been verified. */
  function transparency(m: ShipManifest): {
    signed: boolean;
    keyFingerprint: string | null;
  } {
    const signed = !!m.signature && !!m.publicKey;
    return {
      signed,
      keyFingerprint: signed ? keyFingerprint(m.publicKey!) : null,
    };
  }

  /** The digest of the artifact this install is RUNNING.
   *
   *  Without it "I re-published 1.2.3 with new bytes" is undetectable: the
   *  versions compare equal and nothing else distinguishes the two builds. It
   *  is recorded at swap time (the digest that was VERIFIED, never re-read from
   *  disk), and measured ONCE for an install that arrived some other way — the
   *  one-line runner, a package manager, a copied file — because otherwise the
   *  feature would only ever work for an app that had already updated itself.
   *
   *  Measured only for single-file targets: an unpacked directory has no digest
   *  the manifest could be compared against (the manifest hashes the archive it
   *  came in). Unknown stays unknown, and unknown is never an offer.
   *
   *  A SOURCE run has no artifact of its own: `artifactPath()` is the `deno`
   *  executable, whose digest never matches a manifest — so every check offered
   *  the version already running, and recorded deno's digest as the install's.
   *  Its digest is unknown, and a record an older aio left is not read. */
  async function installedDigest(m: ShipManifest): Promise<string | undefined> {
    if (deps.artifact === undefined && installedTarget() === "source") {
      return undefined;
    }
    const known = readTrust(deps.dataDir).installedSha256;
    // A record that says this install IS the release while the versions
    // differ is the one case `decide()` stops an offer on the digest alone
    // (a binary that does not report its signed version). The record is a
    // cache, though — a build put back by hand over the same data dir keeps
    // the digest of the one it replaced, and would never be offered anything
    // again. So that verdict is re-measured where it can be, never trusted:
    // where it cannot (a folder or APK install, an unreadable file), the
    // digest is UNKNOWN — the newer version is offered as it was before the
    // record existed, and the applier's `--version` check still refuses a
    // release that really is mis-signed.
    const claimsRelease = !!known && !!m.sha256 &&
      known.toLowerCase() === m.sha256.toLowerCase() &&
      m.version !== deps.appVersion;
    if (known && !claimsRelease) return known;
    if (!m.sha256) return undefined;
    const t = releaseTarget(m);
    if (t === "electron-zip" || t === "electron-app" || t === "android") {
      return undefined;
    }
    const path = targetOf();
    try {
      if (!(await Deno.stat(path)).isFile) return undefined;
      const sha = await fileSha256(path);
      if (known && sha === known.toLowerCase()) return known;
      recordInstalledSha256(deps.dataDir, sha);
      log.info(
        "updates",
        `recorded this install's artifact digest (${
          sha.slice(0, 12)
        }…) — a re-published build of ${deps.appVersion} is detectable from now on`,
      );
      return sha;
    } catch (e) {
      // An unverifiable claim is unknown (above), not a reason to warn.
      if (known) return undefined;
      // Loud, not silent: the consequence is a whole class of update this
      // install can no longer see, and the user would otherwise be told
      // "you are the latest" forever.
      log.warn(
        "updates",
        `cannot read the running artifact at ${path} (${e}) — a re-published ` +
          `build of ${deps.appVersion} cannot be detected on this install. ` +
          `Fix: run the app from its installed artifact, or update through a ` +
          `release that bumps the version.`,
      );
      return undefined;
    }
  }

  /** Why this install cannot take `m` where it runs, or null when it can —
   *  asked BEFORE the offer is shown (`.katana/updates.md`: every layout
   *  "either applies updates or says exactly why it cannot, before the offer
   *  is shown — including when the install directory is not writable"). The
   *  same two refusals `apply` makes before a byte is downloaded; asked only
   *  there, a binary in a folder its user cannot write was OFFERED, and the
   *  button answered "cannot stage an update". A source run has no artifact
   *  to replace (`apply` refuses it on its own). `m` null: a git rebuild,
   *  which stages beside the running file. */
  async function installBlocker(m: ShipManifest | null): Promise<
    string | null
  > {
    if (deps.artifact === undefined && installedTarget() === "source") {
      return null;
    }
    const isMacApp = m !== null && releaseTarget(m) === "electron-app";
    const isDirectory = m?.target === "electron-zip" || isMacApp;
    const current = isDirectory ? (deps.artifact ?? installDir()) : targetOf();
    // No folder to replace: `apply` names that itself.
    if (!current) return null;
    if (isMacApp) return macAppUpdateBlocker(current);
    const w = await ensureWritable(dirname(current));
    return w.ok ? null : w.error;
  }

  /** The smoke test refused `m`: its binary does not report the version it
   *  was signed as. Recorded by digest, so the next check — this process or
   *  the next boot — does not offer and download it again. */
  function recordRefused(m: ShipManifest): void {
    if (m.sha256) {
      writeTrust(deps.dataDir, {
        refusedRelease: { version: m.version, sha256: m.sha256 },
      });
    }
  }

  /** Said once per release per process: left unsaid, a skipped prerelease
   *  reads exactly like "up to date" (a field report lost a debugging round). */
  function saySkipped(version: string): void {
    if (saidSkipped === version) return;
    saidSkipped = version;
    log.info(
      "updates",
      `skipped ${version} — a prerelease; channel "${channel}" follows ` +
        `releases only (updates: { prerelease: true } to follow them)`,
    );
  }

  async function checkManifest(opts: CheckOptions): Promise<CheckResult> {
    const trust = readTrust(deps.dataDir);
    // Sent only for the verdict it was cached under — see `etagCurrentFor`.
    const cachedFor = trust.etagCurrentFor;
    // …and the SETTING it was judged under: "X is a prerelease" is current
    // only while prereleases are not followed — cached across turning
    // `prerelease: true` on, the 304 kept the release hidden for good.
    const pre = followsPrereleases(config, deps.appVersion);
    // A zip install reads its own kind's manifest when the channel has one.
    const { url, got } = await fetchInstallManifest(
      manifestUrl(config.source, channel, platform),
      installedTarget(),
      (at) =>
        cachedFor?.version === deps.appVersion && cachedFor.url === at &&
          cachedFor.prerelease === pre
          ? trust.etagCurrent
          : undefined,
    );
    if (got.kind === "error") return { kind: "error", error: got.error };
    if (got.kind === "not-modified") {
      if (cachedFor?.skipped) saySkipped(cachedFor.skipped);
      return { kind: "current", reason: `${deps.appVersion} is the latest` };
    }

    const m = got.manifest;
    bases.set(m, got.base);
    const expect = expectations();
    const claims = await verifyManifestClaims(m, expect);
    if (!claims.ok) {
      // A verification failure is never "no update available". Saying nothing
      // here is how a misconfigured or attacked channel looks exactly like a
      // healthy one.
      return { kind: "error", error: claims.reason };
    }

    // Trust on first use: the first release that verifies under its own key
    // pins that key, loudly, and every release afterwards must match it.
    //
    // WITH THE TRANSPORT, which is the whole guard. `pinKey` refuses a key
    // learned over a transport that does not authenticate the host — and it
    // takes `from` as OPTIONAL, so calling it with two arguments meant the
    // check never ran. `fetchManifest` even computes `pinnable` for this and
    // nothing read it. Over plain http to anything but loopback, whatever the
    // first responder on the path handed over was pinned to
    // `data/update-trust.json` FOREVER, and every genuine release afterwards
    // refused. The tests exercised `pinKey` directly with a URL, so the gate
    // could not see the one caller that actually uses it.
    //
    // Only with NO configured trust: a `keys` roster replaces the first-use pin
    // (see `expectations`), so pinning under one rewrote update-trust.json and
    // warned "on first use" on EVERY check — and over plain http to a LAN host,
    // `pinKey`'s transport refusal turned every check into an error.
    if (!expect.key && !expect.keys?.length && m.publicKey && m.signature) {
      try {
        // `pinFrom`, not `url`: the manifest may have come over a redirect,
        // and the leg that served it is the one that must authenticate.
        pinKey(deps.dataDir, m.publicKey, got.pinFrom);
      } catch (e) {
        // A refusal to pin is a refusal to CHECK — never "no update
        // available". Same rule as a failed claim above.
        return {
          kind: "error",
          error: e instanceof Error ? e.message : String(e),
        };
      }
      log.warn(
        "updates",
        `trusting the release signing key on first use (${
          String(m.publicKey.x).slice(0, 12)
        }…) — every future update for this app must be signed by it`,
      );
    }
    if (!m.signature) {
      log.warn(
        "updates",
        `${url} is UNSIGNED — its contents are not authenticated ` +
          `(allowUnsigned is on)`,
      );
    }
    // A release this install already downloaded and refused for its version
    // (see `recordRefused`): the same bytes would be refused again. Not
    // cached as current — a re-published release must be fetched to be seen.
    const refused = readTrust(deps.dataDir).refusedRelease;
    if (
      refused && m.sha256 && refused.version === m.version &&
      refused.sha256.toLowerCase() === m.sha256.toLowerCase()
    ) {
      offered = null;
      blocked = null;
      const reason = `${m.channel}'s ${m.version} artifact (digest ` +
        `${m.sha256.slice(0, 12)}…) was downloaded and refused: its binary ` +
        `does not report ${m.version} — the release was signed with a ` +
        `version its binary does not carry, so installing it changes ` +
        `nothing. Fix (publisher): re-ship it with \`aio ship\` from the ` +
        `build that reports ${m.version} (ship now refuses the mismatch).`;
      if (saidRefused !== m.sha256) {
        saidRefused = m.sha256;
        log.warn("updates", reason);
      }
      return { kind: "current", reason };
    }
    const d = decide({
      current: deps.appVersion,
      manifest: m,
      // The digest of what is INSTALLED rides in beside the persisted cell
      // versions: it is the same kind of fact (what this machine is holding
      // right now) and it is what makes a same-version rebuild detectable.
      local: {
        ...deps.local,
        installedSha256: await installedDigest(m),
        // Read after the digest: measuring one records it without a date.
        installedReleasedAt: readTrust(deps.dataDir).installedReleasedAt,
      },
      canInstall: canInstall(),
      // What this install IS — so a refusal it cannot act on can still name
      // the thing the user should do instead (a macOS bundle is replaced by
      // hand; nothing can replace it from inside).
      installedTarget: installedTarget(),
      // Not `config.prerelease`: an install whose OWN version carries a stage
      // is already on a prerelease line, and the release-channel rule would
      // otherwise switch its updates off the moment it said so.
      prerelease: followsPrereleases(config, deps.appVersion),
      source: config.source,
      // What apply downloads: the tag-specific URL for a `github:` release.
      artifactUrl: artifactUrl(bases.get(m) ?? url, m),
      // Without this the cell's "Not now" lasted exactly one poll: the cell
      // persisted the dismissal and `decide` honoured it, but nothing carried
      // the one to the other.
      dismissed: opts.dismissed,
    });

    if (d.kind === "offer") {
      const blocker = await installBlocker(m);
      // An error like any failed check: what an earlier check offered is
      // left as it was, and its apply names the same refusal.
      if (blocker) {
        return {
          kind: "error",
          error: `${m.version} is available, but this install cannot apply ` +
            `it: ${blocker}`,
        };
      }
      offered = m;
      blocked = null;
      return {
        kind: "offer",
        update: {
          version: m.version,
          reason: d.reason,
          notes: m.notes ?? null,
          size: m.size,
          releasedAt: m.releasedAt,
          migrates: d.migrates,
          ...transparency(m),
          warnings: d.warnings,
        },
      };
    }
    offered = null;
    // Cache the ETag only for "nothing to do" — an offer, a block or a refusal
    // is unresolved and must re-evaluate on every check, not be short-circuited
    // by a 304 into "you are the latest". A DISMISSAL is "current" too and must
    // not be cached either: the release is still there, the user just said no,
    // and caching that answer turns the next honest check into a 304 that
    // reports "you are the latest" — false, and permanent.
    if (d.kind === "current" && d.skippedPrerelease) {
      saySkipped(d.skippedPrerelease);
    }
    if (d.kind === "current") {
      cacheCurrentEtag(deps.dataDir, got.etag, {
        dismissed: d.reason.includes("was dismissed"),
        for: {
          version: deps.appVersion,
          url,
          prerelease: pre,
          ...(d.skippedPrerelease ? { skipped: d.skippedPrerelease } : {}),
        },
      });
    }
    if (d.kind === "incompatible") {
      // Kept so `apply({ acceptDataLoss: true })` has something to install:
      // the operator's override must install the release they were SHOWN the
      // blockers for, never a freshly-fetched one.
      blocked = { manifest: m, blockers: d.blockers };
      return {
        kind: "blocked",
        blocked: { version: d.version, blockers: d.blockers },
      };
    }
    blocked = null;
    if (d.kind === "refused") return { kind: "error", error: d.reason };
    return { kind: "current", reason: d.reason };
  }

  async function checkGit(opts: CheckOptions): Promise<CheckResult> {
    const got = await gitLsRemote(config.source, channel);
    if (!got.ok) return { kind: "error", error: got.error };
    const sha = currentCommit(deps.dataDir);
    // The installer passes the built commit in the environment. Persist it the
    // first time it is seen: an app relaunched by a service manager, or by the
    // update handover, has no installer around to set it again, and losing it
    // would turn every later check into "nothing to compare against".
    if (sha && !readTrust(deps.dataDir).commit) {
      writeTrust(deps.dataDir, { commit: sha });
    }
    const d = decideGit({
      currentSha: sha,
      head: got.head,
      dismissed: opts.dismissed,
    });
    if (d.kind === "offer") {
      const blocker = await installBlocker(null);
      if (blocker) {
        return {
          kind: "error",
          error: `${d.version} is available, but this install cannot apply ` +
            `it: ${blocker}`,
        };
      }
      return {
        kind: "offer",
        update: {
          version: d.version,
          reason: d.reason,
          notes: null,
          size: null,
          releasedAt: null,
          migrates: d.migrates,
          // A repository has no manifest and nothing to sign. Saying so is the
          // point of the field: this update is trusted because you trust the
          // repository, not because anything was verified.
          signed: false,
          keyFingerprint: null,
          warnings: d.warnings,
        },
      };
    }
    if (d.kind === "incompatible") {
      return {
        kind: "blocked",
        blocked: { version: d.version, blockers: d.blockers },
      };
    }
    if (d.kind === "refused") return { kind: "error", error: d.reason };
    return { kind: "current", reason: d.reason };
  }

  /** Back up the store before a migrating update.
   *
   *  Putting the old binary back cannot un-migrate data, so this is the only
   *  thing that makes a rollback complete. It runs BEFORE the swap: a backup
   *  taken after the new build has touched the store is a backup of the
   *  problem. */
  async function backupBeforeMigration(
    version: string,
    required = false,
  ): Promise<string | undefined> {
    if (!deps.snapshot) {
      // The UI says "a backup is taken first" on every migrating offer. Taking
      // none, quietly, while that sentence is on screen is the exact shape of
      // failure this project refuses — so it is said, at the level that matches
      // what is at stake.
      const why =
        `this app has no state snapshot available (no persistence is ` +
        `open), so NO backup can be taken before the migration`;
      if (required) {
        throw new Error(
          `refusing to install: ${why} — and this install was asked to accept ` +
            `data loss, which is only allowed when the data can be put back. ` +
            `Fix: run the app with its normal persistence open, or take a copy ` +
            `of the data directory by hand first.`,
        );
      }
      log.warn(
        "updates",
        `${why}. The update still migrates your data; a rollback will put the ` +
          `old build back but cannot un-migrate the store.`,
      );
      return undefined;
    }
    const dir = join(deps.dataDir, "backups");
    await Deno.mkdir(dir, { recursive: true });
    const path = join(dir, `pre-${version}-state.db`);
    await deps.snapshot(path);
    // Same retention as the superseded artifacts, and for the same reason: a
    // rollback needs the LAST one, not every one ever taken. Pruned after the
    // new snapshot exists, so the count never dips below what a rollback needs.
    await pruneKeepingNewest(dir, "pre-", KEEP_OLD);
    log.info("updates", `backed up the store before migrating → ${path}`);
    return path;
  }

  async function applyManifest(opts: ApplyOpts): Promise<void> {
    const accepted = opts.acceptDataLoss === true;
    const retire = opts.retireData === true;
    const m = offered ??
      (accepted || retire ? blocked?.manifest ?? null : null);
    if (!m) {
      throw new Error(
        "no verified update is staged to apply — run updates.check() first, " +
          "and apply the release it offers",
      );
    }
    // The one-way door, opened. Everything about it is loud on purpose: this
    // is an operator overriding the gate that exists to protect their data.
    let forcedBackup: string | undefined;
    if (retire && !offered && blocked) {
      // The OTHER door: the data is not migrated, so it needs no snapshot —
      // the whole profile is moved aside, intact, at handover. Loud all the
      // same: this is an operator choosing to start over.
      for (const b of blocked.blockers) {
        log.error(
          `retireData: installing ${m.version} OVER a blocker — ${b}`,
        );
      }
      log.error(
        `retireData: proceeding with ${m.version}. The current profile will ` +
          `be RETIRED (moved, never deleted) to <home>/archive/ when the app ` +
          `restarts, and ${m.version} starts on an empty one.`,
      );
    } else if (accepted && !offered && blocked) {
      for (const b of blocked.blockers) {
        log.error(
          `acceptDataLoss: installing ${m.version} OVER a blocker — ${b}`,
        );
      }
      // Taken BEFORE the download, not before the swap: refusing after 156MB
      // has crossed somebody's network is a refusal in the wrong place.
      forcedBackup = await backupBeforeMigration(deps.appVersion, true);
      log.error(
        `acceptDataLoss: proceeding with ${m.version}. The store as it is now ` +
          `is backed up at ${forcedBackup}; if the new build cannot read your ` +
          `data, stop the app and copy that file back over <data>/state.db.`,
      );
    }

    const isMacApp = releaseTarget(m) === "electron-app";
    const isDirectory = m.target === "electron-zip" || isMacApp;
    const current = isDirectory ? (deps.artifact ?? installDir()) : targetOf();
    if (!current) {
      throw new Error(
        isMacApp
          ? "this is a macOS .app release, but the running app is not inside " +
            "a .app bundle — nothing to replace"
          : "this is a .zip release, but the running app is not inside an " +
            "unpacked Electron install (no launcher + electron/ above it) — " +
            "nothing to replace",
      );
    }
    // Translocated / unwritable: refused BEFORE a byte is downloaded, with
    // the one move that fixes it.
    const stuck = isMacApp ? macAppUpdateBlocker(current) : null;
    if (stuck) throw new Error(stuck);
    const staged = isDirectory
      ? `${current}.staged-${m.version}`
      : `${current}.new-${m.version}`;
    const download = isDirectory ? `${current}.zip-${m.version}` : staged;
    // A single file whose name carries this version (the release's own name,
    // `app-1.0.0-x86_64.AppImage`) is installed under the new release's own
    // name beside it, and this one moves into `old/`. Not under a supervisor:
    // its unit names the path, and nothing here can follow that.
    const next = !isDirectory && !supervised() &&
        !(await versionedInstall(current))
      ? join(
        dirname(current),
        installName(basename(current), deps.appVersion, m.version),
      )
      : current;
    // What this update makes beside the install goes on record first, and a
    // leftover of an earlier try is removed — only one the record proves is
    // the updater's. Anything else under one of these names refuses the
    // update here, before a byte is downloaded.
    // A download of ours that was kept and no longer holds the bytes it was
    // made with is in nobody's way: moved aside, said, downloaded again.
    const damaged = setAsideChanged(deps.dataDir, download);
    if (damaged) {
      log.warn(
        "updates",
        `${download} — the download of ${m.version} this app's updater kept ` +
          `— no longer holds the bytes it was made with (damaged, or ` +
          `changed by something else). It is not used and not removed: ` +
          `moved to ${damaged}, which can be deleted by hand. ${m.version} ` +
          `is downloaded again.`,
      );
    }
    // Every name checked before any is written down: a refusal leaves no
    // entry for something that was never made.
    for (
      const p of [
        download,
        staged,
        oldCopyPath(current, deps.appVersion),
        ...(next !== current ? [next] : []),
      ]
    ) {
      assertNotInTheWay(deps.dataDir, p);
    }
    // The download of this very release, kept from a try whose swap was
    // never made (the install folder was held; the running file could not be
    // set aside): not downloaded again — when the record proves it the
    // updater's AND its bytes still verify against the signed manifest,
    // under today's expectations. Anything less is a leftover: removed by
    // `claim`, and downloaded.
    const kept = isOwn(deps.dataDir, download) &&
      (await verifyDownload(download, m, expectations())).ok;
    if (!kept) claim(deps.dataDir, download, "file");
    if (isDirectory) claim(deps.dataDir, staged, "dir");
    const base = bases.get(m) ?? manifestUrl(config.source, channel, platform);
    const url = artifactUrl(base, m);

    if (kept) {
      log.info(
        "updates",
        `${m.name} ${m.version} is not downloaded again: ${download} was ` +
          `kept from the last try, and verifies`,
      );
    }
    // The cell already said "downloading" optimistically; this is the applier
    // confirming that bytes are actually being asked for, and it is what makes
    // the phase true rather than hopeful.
    phase("downloading");
    progressOf("app");
    // A `.zip` install is made file by file from the folder installed here
    // and a tree patch (updates-tree.ts), every file checked against the
    // patch's signed list; any miss empties the staged folder and downloads
    // the whole release.
    const fromTree =
      !kept && m.target === "electron-zip" && m.patches !== undefined
        ? await (async () => {
          await Deno.mkdir(staged);
          made(deps.dataDir, staged);
          const got = await treeFromPatch({
            manifest: m,
            manifestUrl: base,
            installed: current,
            installedSha256: readTrust(deps.dataDir).installedSha256,
            staged,
            dataDir: deps.dataDir,
          });
          if (got === null || "why" in got) {
            await Deno.remove(staged, { recursive: true });
          }
          return got;
        })()
        : null;
    const treeMade = fromTree !== null && "patch" in fromTree;
    // A single-file install first tries the release's patch against the file
    // installed here (updates-patch.ts). What a patch makes goes through the
    // same size and digest check as a download, and ANY miss — said in one
    // line — ends in the whole release being downloaded, as before.
    const fromPatch = kept || isDirectory ? null : await artifactFromPatch({
      manifest: m,
      manifestUrl: base,
      installed: current,
      dataDir: deps.dataDir,
    });
    const patched = fromPatch && "bytes" in fromPatch
      ? await downloadArtifact({
        url: `the patch ${fromPatch.patch.url}`,
        dest: download,
        expectSha256: m.sha256,
        expectSize: m.size,
        owner: deps.dataDir,
        bytes: fromPatch.bytes,
      })
      : null;
    const miss = fromTree && "why" in fromTree
      ? fromTree.why
      : fromPatch && "why" in fromPatch
      ? fromPatch.why
      : patched && !patched.ok
      ? patched.error
      : null;
    if (miss) {
      log.info(
        "updates",
        `${m.version} is not installed from a patch (${miss}) — ` +
          `downloading the whole release`,
      );
    } else if (patched && fromPatch && "bytes" in fromPatch) {
      log.info(
        "updates",
        `made ${m.name} ${m.version} from the installed build and a ` +
          `${MB(fromPatch.patch.size)} patch — the whole release (${
            MB(m.size)
          }) was not downloaded`,
      );
    } else if (fromTree && "patch" in fromTree) {
      log.info(
        "updates",
        `made ${m.name} ${m.version} from the installed files and a ` +
          `${MB(fromTree.patch.size)} patch — the whole release (${
            MB(m.size)
          }) was not downloaded`,
      );
    }
    if (!kept && !patched?.ok && !treeMade) {
      log.info("updates", `downloading ${m.name} ${m.version} from ${url}`);
    }
    const dl = kept || patched?.ok || treeMade
      ? { ok: true as const }
      : await downloadArtifact({
        url,
        dest: download,
        expectSha256: m.sha256,
        expectSize: m.size,
        owner: deps.dataDir,
        // Progress rides the normal state channel: the applier dispatches into
        // the same cell the UI is bound to, so a progress bar is an ordinary
        // reactive read rather than a second transport.
        //
        // Best-effort, and deliberately so. Progress is observe-only; if the
        // cell is not bound (an applier driven outside a booted app) a failed
        // dispatch must not abort a download that is otherwise fine. Reporting
        // never breaks the thing it reports on.
        onProgress: (f) => {
          try {
            void Promise.resolve(
              (deps.cell ?? createUpdatesCell()).setProgress(f),
            )
              .catch(() => {});
          } catch {
            // aio-ok: not bound — the download continues either way
          }
        },
      });
    if (!dl.ok) throw new Error(dl.error);

    // Verify the BYTES on disk, not the ones we think we downloaded, and under
    // the same expectations as the check — a channel or key that changed in
    // between must not slip through. For a .zip this checks the ARCHIVE, which
    // is what the manifest hashes, and it happens before a single file is
    // unpacked anywhere near the install.
    // A folder made from a tree patch has no archive: its files were each
    // checked against the patch's list, which the manifest's signed patch
    // list vouches for — the manifest's own claims are checked here as for
    // a download.
    const verified = treeMade
      ? await verifyManifestClaims(m, expectations())
      : await verifyDownload(download, m, expectations());
    if (!verified.ok) {
      await Deno.remove(download).catch(() => {});
      if (treeMade) await Deno.remove(staged, { recursive: true });
      throw new Error(`refusing to install: ${verified.reason}`);
    }
    // No archive was downloaded: none stays on the record for a retry.
    if (treeMade) forget(deps.dataDir, download);
    log.info("updates", `verified ${m.version} — ${verified.reason}`);

    if (isDirectory) {
      // Made empty and put on record as that very folder, then filled.
      if (!treeMade) {
        await Deno.mkdir(staged);
        made(deps.dataDir, staged);
      }
      const unpacked = treeMade
        ? { ok: true as const }
        : isMacApp
        ? await unpackAppTarball(download, staged)
        : await unpackArchive(download, staged);
      // The archive stays, on the record, until this update is confirmed or
      // given up: a swap that cannot be made (the folder is held) is tried
      // again, and the next try must not download it again. One that does
      // not unpack, or does not run here, goes at once.
      if (!unpacked.ok) {
        await Deno.remove(download).catch(() => {});
        await Deno.remove(staged, { recursive: true }).catch(() => {});
        throw new Error(unpacked.error);
      }
      // …and SHOW IT RUNS. `updates-apply.ts`'s own header states the rule —
      // "nothing is swapped that has not been verified against a trusted key
      // AND shown to actually RUN on this machine" — and `smokeTestArtifact`
      // was called from exactly one place, the single-file swap. The
      // directory ending skipped it, and it is the ending that can least
      // afford to: `judgePendingUpdate` runs INSIDE the new build, so a build
      // that never boots never increments `attempts` and the two-boot
      // auto-rollback never fires. The detached swap script's final
      // `exec "$launch"` has no restore path either. A dead app, marker
      // untouched.
      //
      // The launcher is the right thing to run: it is generated by
      // `build-electron.ts` as `exec "$HERE/<binary>" "$@"`, so `--version`
      // reaches the aio CLI and returns without opening a window.
      // A `.app`: its seal FIRST (every file, symlink and exec bit), then the
      // bundle executable runs `--version` like any launcher. Nothing inside
      // the bundle is touched after unpacking.
      const sealed = isMacApp
        ? await (deps.verifyBundle ?? verifyMacBundle)(staged)
        : { ok: true as const };
      // On Windows the folder's own `.exe`: `run.bat` hands off with `start ""`
      // and exits 0 at once, so smoke-testing it proved nothing about the
      // build it was meant to test.
      const exe = isMacApp
        ? macBundleExecutable(staged)
        : Deno.build.os === "windows"
        ? await folderExe(staged)
        : zipLauncher(staged);
      const smoked = !sealed.ok ? sealed : exe === null
        ? {
          ok: false as const,
          error: (isMacApp
            ? `the downloaded app has no readable Contents/Info.plist ` +
              `CFBundleExecutable`
            : `the downloaded package has no .exe at its top level`) +
            ` — the update was NOT installed; the running version is ` +
            `untouched.`,
        }
        : await smokeTestArtifact(exe, { expectVersion: m.version });
      if (!smoked.ok) {
        if ("versionMismatch" in smoked) recordRefused(m);
        await Deno.remove(download).catch(() => {
          // aio-ok: the throw below carries the reason. An archive that
          // stays is on the record — a start with no update in flight
          // removes it.
        });
        await Deno.remove(staged, { recursive: true }).catch(() => {
          // aio-ok: the throw below carries the reason the update was
          // refused. Failing to tidy the staged copy leaves a directory
          // behind — `pruneOld` reclaims it — and must not replace the real
          // message with a cleanup error.
        });
        throw new Error(smoked.error);
      }
    }

    // A shared-runtime build may need an Electron the store does not have
    // yet: fetched now, while this version still runs, so the new one never
    // waits on a download at its first start (updates-electron.ts). A
    // single-file artifact is asked as it was downloaded (made executable
    // first, as its smoke test does); a folder through its launcher.
    {
      // Windows' `run.bat` hands off with `start ""` and returns at once, so
      // it is the folder's own `.exe` that is asked.
      const runnable = !isDirectory
        ? staged
        : isMacApp
        ? macBundleExecutable(staged)
        : Deno.build.os === "windows"
        ? await folderExe(staged)
        : zipLauncher(staged);
      if (runnable) {
        try {
          await (deps.prefetchElectron ?? prefetchSharedElectron)(runnable, {
            log: (msg) => log.info("updates", msg),
            // The name a start records too, so the two are one app's record
            // — the new version's own, when it gets one.
            installed: next !== current ? next : launchArtifactPath(),
            // A folder carries the marker at its top, a .app in Resources/.
            markedShared: isDirectory &&
              existsSync(
                isMacApp
                  ? join(staged, "Contents", "Resources", SHARED_RUNTIME_MARKER)
                  : join(staged, SHARED_RUNTIME_MARKER),
              ),
            onProgress: (f) => {
              try {
                void Promise.resolve(
                  (deps.cell ?? createUpdatesCell()).setProgress(f),
                ).catch(() => {});
              } catch {
                // aio-ok: not bound — observe-only
              }
            },
            onDownload: () => progressOf("runtime"),
            onTotal: (bytes) => runtimeBytes(bytes),
          });
        } catch (e) {
          // The verified download stays for a retry; the unpacked copy goes —
          // a retry unpacks again.
          if (isDirectory) {
            await Deno.remove(staged, { recursive: true }).catch(() => {
              // aio-ok: the throw below carries the reason; `pruneOld`
              // reclaims a staged copy that stays
            });
          }
          throw e;
        }
      }
    }

    progressOf(null);

    // THE verdict's `migrates`, from the one decider `decide()` used — not a
    // second, narrower recomputation over cell versions. That copy missed a
    // persistence-schema bump (`dataCompatibility` weighs it), so the release
    // that rewrites the store format was the one installed with no backup.
    const migrates = dataCompatibility(deps.local, m.data).migrates;
    const backup = forcedBackup ??
      (migrates ? await backupBeforeMigration(deps.appVersion) : undefined);
    noteBackup(backup);

    // The swap is the point of no return, and it is the phase a person watching
    // a progress bar sees stop moving. Say what is happening.
    phase("applying");

    const pending: PendingMark = {
      dataDir: deps.dataDir,
      from: deps.appVersion,
      to: m.version,
      backup,
      exe: replacedExeIdentity(current),
      // What is installed is recorded when the new build is confirmed, from
      // here: a directory swap is made after this process has gone, and a
      // single-file one can be cut off between its renames and the record —
      // the new build then ran under the old one's digest, and every check
      // offered it to itself.
      sha256: m.sha256,
      releasedAt: m.releasedAt,
    };

    if (isDirectory) {
      // A directory cannot be replaced from inside itself, so the marker is
      // written first (inside swapDirectoryDetached) and the move is handed to
      // the system shell.
      log.info(
        "updates",
        `installed ${deps.appVersion} → ${m.version}; restarting`,
      );
      // Not the new build's digest yet: the swap has not happened, and when
      // it fails the old version runs on under a record naming a release
      // that never went in. Not the old one's either — the new build's first
      // check would read itself as "another build of this version".
      forgetInstalledDigest(deps.dataDir);
      // The helper sets this version aside after this process has gone, and
      // the confirm prunes only once the new one is up: room is made NOW,
      // for the copy about to go in — so old/ holds keepOld at every point,
      // as a single-file install's does.
      await prune(
        current,
        oldCopyPath(current, deps.appVersion, staged),
        keepOld - 1,
      );
      deferHandOver(
        () => {
          try {
            (deps.swapDirectory ?? swapDirectoryDetached)({
              current,
              staged,
              fromVersion: deps.appVersion,
              // A `.app` comes back through LaunchServices, like a Dock
              // click; `-n` so a still-closing old window is never merely
              // re-focused.
              ...(isMacApp
                ? {
                  launcher: "/usr/bin/open",
                  args: ["-n", current, "--args", ...deps.argv],
                }
                : { args: deps.argv }),
              pending,
            });
          } catch (e) {
            // The swap never began — the helper refused by a policy such as
            // AppLocker, or the copy kept aside could not even be looked at:
            // NOTHING was swapped. Undo what was written for the swap, say
            // so, and start this version again.
            //
            // Said in the FAILED record, not only the log: this runs after
            // `shutdown()`, whose logger is gone — a line logged here reached
            // no file (VM-measured, Windows under Constrained Language), and
            // the relaunched app showed no trace of the update it refused.
            // The record is what the next boot names and dismisses, as for
            // every other update put back.
            const why = `the swap could not be started (${e})`;
            try {
              writeRecordAtomic(failedUpdatePath(deps.dataDir), {
                ...(readPending(deps.dataDir) ?? {
                  from: deps.appVersion,
                  to: m.version,
                  previous: "",
                  artifact: current,
                  attempts: 0,
                  startedAt: new Date().toISOString(),
                }),
                // This very build relaunches: the boot reads "nothing was
                // swapped" off it and counts a failed attempt, as for a move
                // the helper could not make — the release stays on offer,
                // never dismissed after one try at a bad moment.
                fromExe: exeIdentity(),
                swapFailed: why,
              });
            } catch (w) {
              log.error(
                "updates",
                `could not keep the failed-update record: ${w}`,
              );
            }
            clearPending(deps.dataDir);
            for (
              const [path, recursive] of [
                [firstBootPath(deps.dataDir), false],
                [staged, true],
              ] as const
            ) {
              try {
                Deno.removeSync(path, { recursive });
              } catch { /* aio-ok: absent, or left for pruneOld to reclaim */ }
            }
            forgetInstalledDigest(deps.dataDir);
            log.error(
              "updates",
              `${m.version} was NOT installed: ${why}. ${deps.appVersion} ` +
                `is starting again.`,
            );
            if (!supervised()) {
              (deps.relaunch ?? relaunch)({
                artifact: Deno.execPath(),
                args: deps.argv,
              });
            }
          }
        },
        retire,
      );
      return;
    }

    let swapped: Awaited<ReturnType<typeof swapArtifact>>;
    try {
      swapped = await swapArtifact({
        current,
        staged,
        next,
        fromVersion: deps.appVersion,
        // Names the new file when this app was installed by `run.sh`
        // (~/app/<name>/<name>-<version>) — without it the swap would flatten
        // that layout into a single file and lose every earlier version.
        toVersion: m.version,
        // …and the smoke test holds the artifact to it: a binary that does
        // not report the version it was signed as would be offered again on
        // every check after it installs.
        expectVersion: m.version,
        // The marker goes down BEFORE the first rename — the swap owns that
        // ordering, so nothing here can get it wrong.
        pending,
      });
    } catch (e) {
      if (
        e instanceof Error &&
        (e.cause as { versionMismatch?: true } | undefined)?.versionMismatch
      ) {
        recordRefused(m);
      }
      // The verified download the swap left on the record outlives this run
      // too: counted on the trust record like a directory swap that could not
      // be made, which is what a start reads before it removes leftovers — a
      // try after a restart does not download the release again.
      try {
        if (isOwn(deps.dataDir, staged)) {
          const prior = readTrust(deps.dataDir).failedSwaps;
          writeTrust(deps.dataDir, {
            failedSwaps: {
              to: m.version,
              count: (prior?.to === m.version ? prior.count : 0) + 1,
            },
          });
        }
      } catch (w) {
        log.warn(
          "updates",
          `could not count the failed install (${w}) — ${staged} is removed ` +
            `at the next start, and downloaded again`,
        );
      }
      throw e;
    }
    for (const note of swapped.notes) log.info("updates", note);
    if (swapped.installed !== current) {
      // The records that keep this app's Electron from `am prune` follow it.
      await moveSharedUses(current, swapped.installed, deps.sharedStore)
        .catch((e) =>
          log.warn(
            "updates",
            `could not move this app's records in the shared Electron store ` +
              `to ${swapped.installed} (${e}) — \`am prune\` may offer to ` +
              `delete the Electron the previous version starts from`,
          )
        );
    }
    await prune(swapped.installed, swapped.previous);
    // What is installed now, by digest. This is the fact that makes the NEXT
    // "same version, re-published" detectable, and it is the digest that was
    // verified above — never one re-read from the file that was just written.
    recordInstalledSha256(deps.dataDir, m.sha256, m.releasedAt);

    log.info(
      "updates",
      `installed ${deps.appVersion} → ${m.version}` +
        (swapped.installed !== current
          ? ` as ${swapped.installed} (${deps.appVersion} is kept in ` +
            `${dirname(swapped.previous)})`
          : "") +
        `; restarting`,
    );
    startHandOver(swapped.installed, retire);
  }

  /** Take an update from a repository: clone, build, gate, swap.
   *
   *  The order differs from a manifest install in exactly one place, and it is
   *  forced: a commit cannot say what it does to persisted data until it has
   *  been BUILT, so the data gate runs after the build instead of before the
   *  download. Everything the gate protects is still protected — nothing has
   *  been swapped at that point, and a blocked build is thrown away. */
  async function applyGit(opts: ApplyOpts): Promise<void> {
    const workDir = await (deps.makeWorkDir ??
      (() => Deno.makeTempDir({ prefix: "aio-rebuild-" })))();
    try {
      const built = await rebuildFromGit({
        source: config.source,
        ref: channel,
        workDir,
        log,
      });
      if (!built.ok) throw new Error(built.error);

      // The same gate a published release passes, asked of the binary that was
      // just built. A repository has no signature to carry the answer, so this
      // is the only place it can be asked — and it is asked before anything is
      // installed, which is what matters.
      const compat = dataCompatibility(deps.local, built.contract);
      if (!compat.ok) {
        throw new Error(
          `refusing to install ${built.sha.slice(0, 8)}: ${
            compat.blockers.join("; ")
          }`,
        );
      }

      const backup = compat.migrates
        ? await backupBeforeMigration(deps.appVersion)
        : undefined;
      noteBackup(backup);

      // Move the artifact next to the one it replaces before swapping: the
      // build happened in a temp directory, which is very often a different
      // filesystem, and `rename` across filesystems is not atomic (or even
      // possible). Copy first, swap second.
      const current = targetOf();
      const staged = `${current}.new-${built.sha.slice(0, 8)}`;
      claim(deps.dataDir, staged, "file");
      await Deno.copyFile(built.artifact, staged);
      made(deps.dataDir, staged);

      phase("applying");
      const swapped = await swapArtifact({
        current,
        staged,
        fromVersion: deps.appVersion,
        toVersion: built.sha.slice(0, 8),
        pending: {
          dataDir: deps.dataDir,
          from: deps.appVersion,
          to: built.sha.slice(0, 8),
          backup,
          exe: replacedExeIdentity(current),
        },
      });
      await prune(current, swapped.previous);

      // Record the commit this install now runs, so the next check compares
      // against what was actually built rather than what was last downloaded.
      // The artifact digest is cleared with it: a rebuild produces bytes no
      // manifest ever described, and a stale digest would be a lie about what
      // is installed.
      writeTrust(deps.dataDir, {
        commit: built.sha,
        installedSha256: undefined,
      });

      log.info(
        "updates",
        `rebuilt ${config.source} @ ${built.sha.slice(0, 8)}; restarting`,
      );
      startHandOver(current, opts.retireData === true);
    } finally {
      await Deno.remove(workDir, { recursive: true }).catch(() => {});
    }
  }

  /** Bound `old/` to `keepOld` after a swap — said, and never a reason the
   *  update that is already in place does not hand over. */
  async function prune(
    install: string,
    previous: string,
    keep = keepOld,
  ): Promise<void> {
    await pruneOld(install, keep, deps.dataDir, previous).then(
      (res) => sayPruned(log, keepOld, res),
      (e) => log.warn("updates", `could not prune old installs: ${e}`),
    );
  }

  /** Tell the cell (and every client bound to it) which phase this is.
   *
   *  Best-effort for the same reason progress is: an applier driven outside a
   *  booted app has no cell to talk to, and reporting must never break the
   *  thing it reports on. */
  function phase(next: "downloading" | "applying"): void {
    report((c) => c.setPhase(next));
  }

  /** Which download `progress` measures, reported the way `phase` is. */
  function progressOf(of: "app" | "runtime" | null): void {
    report((c) => c.setProgressOf?.(of));
  }

  /** The runtime leg's size, reported the way `phase` is. */
  function runtimeBytes(bytes: number): void {
    report((c) => c.setRuntimeBytes?.(bytes));
  }

  /** One report to the updates cell: observe-only, never awaited. */
  function report(
    call: (c: ReturnType<typeof createUpdatesCell>) => unknown,
  ): void {
    try {
      void Promise.resolve(call(deps.cell ?? createUpdatesCell()))
        .catch(() => {});
    } catch {
      // aio-ok: not bound — the install continues either way
    }
  }

  /** Report the pre-migration backup into the cell, the same way `phase` does.
   *
   *  The path was already computed, logged and written into the pending marker
   *  so a rollback could name it — and it stopped there, so no UI could show
   *  it. Reported the moment it exists, which is before the swap: an install
   *  that then fails and rolls back still leaves the path on screen, which is
   *  exactly when someone needs it. */
  function noteBackup(path: string | undefined): void {
    if (!path) return;
    try {
      void Promise.resolve(
        (deps.cell ?? createUpdatesCell()).setBackupPath(path),
      ).catch(
        () => {},
      );
    } catch {
      // aio-ok: reporting the backup to the cell is observation, and the cell
      // may not be bound at all (a headless install, a test driving the
      // runtime directly). The backup itself is already taken, logged, and
      // written into the pending marker a rollback reads — failing the install
      // because the UI could not be told about it would trade a real guarantee
      // for a cosmetic one. The same shape as `phase()` above.
    }
  }

  /** Every refusal and failure of an install is LOGGED, once. It was only
   *  handed back to the cell as `error` — which the next poll's check clears —
   *  so a tampered download refused on a real machine left no trace, in the UI
   *  or in the logs. The boot's own unattended install says it in ITS line,
   *  with the retry it schedules ({@link unattendedInstall}), so the runtime
   *  keeps quiet for that one call: one refusal, one line. */
  function loggingFailure(
    apply: (opts?: ApplyOpts) => Promise<void>,
  ): (opts?: ApplyOpts) => Promise<void> {
    return async (opts) => {
      try {
        await apply(opts);
      } catch (e) {
        if (unattended.has(self)) throw e;
        log.error(
          "updates",
          // The boot's unattended line has the same shape, plus its retry.
          `${
            offered?.version ?? "the update"
          } was NOT installed (${deps.appVersion} keeps running): ${
            e instanceof Error ? e.message : e
          }`,
        );
        throw e;
      }
    };
  }

  /** Stop cleanly, start the successor, and get out of its way.
   *
   *  The successor is launched with this process's pid and waits for it to
   *  disappear before booting, because aio refuses to start while another
   *  instance holds the app lock. Under a supervisor there is nothing to
   *  launch — exiting IS the restart, and launching would fight the unit. */
  function startHandOver(artifact: string, retire = false): void {
    // ONE decider for "under a service manager", shared with aio.restart().
    const underSupervisor = supervised();
    // Said NOW: inside the handover the logger is already shut down.
    if (underSupervisor) {
      log.info(
        "updates",
        "under a supervisor — exiting so it starts the new version",
      );
    }
    deferHandOver(() => {
      if (!underSupervisor) {
        (deps.relaunch ?? relaunch)({ artifact, args: deps.argv });
      }
    }, retire);
  }

  /** Run the shutdown + restart OUTSIDE the cell method that asked for it.
   *
   *  `apply()` is an async cell method. Calling `shutdown()` from inside it put
   *  the app in the position of waiting for its own caller: `settlePending`
   *  held for its full 3s grace on the very method driving the shutdown, timed
   *  out, and logged "writes are lost" — on every SUCCESSFUL update. Deferring
   *  by one macrotask lets the dispatch settle first, so the shutdown sees a
   *  quiet cell and the log tells the truth.
   *
   *  The promise is kept so a test (and anything else that cares) can await the
   *  restart it scheduled; nothing in production awaits it, because by then
   *  this process is gone. */
  function deferHandOver(run: () => void, retire = false): void {
    handover = new Promise<void>((resolve) => {
      setTimeout(() => {
        void (async () => {
          try {
            await deps.shutdown?.();
            // `retireData`: persistence is closed NOW and the successor has
            // not started — the one moment a profile can be moved whole. A
            // failed step is named, the previous data stays put, and the
            // handover still happens: the new build is already installed, so
            // it starts against the previous profile under the ordinary
            // rollback net (two boots to serve, or the old build comes back).
            if (retire) {
              try {
                await retireProfile({
                  dataDir: deps.dataDir,
                  appName: deps.appName,
                  appVersion: deps.appVersion,
                  log,
                });
              } catch (e) {
                lateError(
                  `${e instanceof Error ? e.message : e}. The app restarts ` +
                    `against the previous data; retire it by hand (stop the ` +
                    `app, move <data> aside) or try again.`,
                );
              }
            }
            run();
          } catch (e) {
            // Nothing is left to catch this: the method that started the
            // update has long since returned.
            lateError(
              `update handover FAILED (${e}) — the new version is installed ` +
                `but this process could not hand over to it. Restart the app ` +
                `by hand; the update is already in place.`,
            );
          } finally {
            (deps.exit ?? Deno.exit)(0);
            resolve();
          }
        })();
      }, 0);
    });
  }

  /** An error AFTER `shutdown()`: logged (reaching a console at most — the
   *  logger is gone), and carried on the pending marker, which the next boot
   *  judges and says it from (`PendingUpdate.handoverError`). */
  function lateError(msg: string): void {
    log.error("updates", msg);
    try {
      const p = readPending(deps.dataDir);
      if (p) {
        writePending(deps.dataDir, {
          ...p,
          handoverError: p.handoverError ? `${p.handoverError}\n${msg}` : msg,
        });
      }
    } catch (e) {
      log.error("updates", `could not keep that on the update marker: ${e}`);
    }
  }

  /** Ask the app whether NOW is a moment it can be restarted.
   *
   *  The only guard `auto: true` has ever had. A `false` is not an error — it
   *  is the app saying "not while I am doing this" — but it IS a refusal, and
   *  it says so rather than pretending the update was applied. */
  async function vetoed(): Promise<string | null> {
    if (!config.canApply) return null;
    let ok: boolean;
    try {
      ok = await config.canApply();
    } catch (e) {
      // A hook that throws is not permission. Fail closed.
      return `the app's updates.canApply hook threw (${
        thrownText(e)
      }) — refusing to ` +
        `install, because a guard that cannot answer is not a yes`;
    }
    if (ok) return null;
    return "the app refused this moment (updates.canApply returned false) — " +
      "something is in flight that must not be interrupted. The release is " +
      "still there; it will be offered again on the next check.";
  }

  // `auto` restarts the app under whoever is using it. On a service that is the
  // whole point; on something with a window it is a surprise, and there is no
  // default that can tell the difference — so it is said, once, at boot, with
  // the two ways out named.
  if (config.auto && !config.canApply && isDesktopTarget()) {
    log.warn(
      "updates",
      `updates.auto is ON for a desktop install (${detectTarget()}) — this ` +
        `app will download a release and RESTART ITSELF while somebody is ` +
        `using it, with nothing to interrupt it. Either render ` +
        `\`updates.available\` and let the user press the button ` +
        `(auto: false), or supply updates.canApply so the app can refuse a ` +
        `bad moment.`,
    );
  }

  const self: UpdatesRuntime = {
    exposed: deps.exposed,
    kind: config.kind,
    get channel() {
      return channel;
    },
    // Split at the boundary the client can see. `deps.appVersion` carries the
    // WHOLE refusal paragraph when the version could not be derived (the boot
    // report's `version` line wants exactly that sentence) — and it used to
    // reach the client verbatim as `updates.current`, so `examples/updates`
    // rendered 200 characters of framework diagnostics where its UI says
    // "Running <version>".
    get current() {
      return splitRuntimeVersion(deps.appVersion).version;
    },
    get currentUnknown() {
      return splitRuntimeVersion(deps.appVersion).unresolved;
    },
    /** The scheduled restart, for a caller that must observe it (tests, and the
     *  boot path when it wants to know the handover ran). Null until an apply
     *  has staged something. */
    get handover() {
      return handover;
    },
    check: (opts) =>
      config.kind === "git" ? checkGit(opts) : checkManifest(opts),
    apply: loggingFailure(async (opts: ApplyOpts = {}) => {
      const next = offered ?? blocked?.manifest ?? null;
      if (
        !deps.canInstall && installedTarget() === "macos-app" &&
        (config.kind === "git" || !next ||
          releaseTarget(next) !== "electron-app")
      ) {
        // Belt AND braces: `decide` refuses every non-bundle release for a
        // `.app`, so the button is never offered. This is the other door —
        // `apply` called directly, by `updates.auto`, or over a blocker. A
        // bundle that swapped a file inside itself would break its own code
        // signature and never launch again, so only a whole signed bundle
        // (`electron-app`) gets past here.
        throw new Error(
          "this is a macOS .app, and an app cannot replace a file inside its " +
            "signed bundle — every file in it is covered by the signature. " +
            "Only a signed-bundle release (.app.tar.gz, target " +
            '"electron-app") installs itself; otherwise download the new ' +
            "release and drag it into /Applications, replacing this one; your " +
            "data lives in ~/Library/Application Support and is kept.",
        );
      }
      if (!deps.canInstall && detectTarget() === "source") {
        // Dev and prod run the SAME detect path — this is the only divergence,
        // and it is a refusal rather than a silent no-op so the update UI can
        // be developed against a real source.
        throw new Error(
          "running from source — there is no artifact to swap. Build and " +
            "ship a release, then run that artifact.",
        );
      }
      // Asked HERE, once, so it covers both callers: the button and the
      // unattended `auto` path both reach the applier through this method.
      const veto = await vetoed();
      if (veto) throw new Error(veto);
      if (config.kind === "git") {
        await applyGit(opts);
        return;
      }
      await applyManifest(opts);
    }),
    setChannel: async (next: string) => {
      // Crossing channels can legitimately move the version backwards, and a
      // dismissal on one channel says nothing about another — so everything
      // derived from the old channel is dropped, and the pinned ETag with it.
      const why = channelNameReason(config.kind, next);
      if (why) throw new Error(`[updates] setChannel: ${why}`);
      channel = next;
      // The derived settings follow the channel too (see `withChannel`). In
      // place, because this object IS the live config: the poller in
      // updates-boot.ts reads `intervalMs` from it on every reschedule, and
      // `check` reads `prerelease` from it on every check.
      Object.assign(config, withChannel(config, next));
      offered = null;
      blocked = null;
      // `etagCurrent` is the field that is READ. Clearing the legacy `etag`
      // instead left the old channel's cached validator in place, so the first
      // check after a channel change could answer 304 — "you are the latest" —
      // against a manifest from the channel the user just left.
      writeTrust(deps.dataDir, {
        channel: next,
        channelBy: "setChannel",
        etag: undefined,
        etagCurrent: undefined,
      });
      log.info("updates", `following channel "${next}"`);
      await Promise.resolve();
    },
  } as UpdatesRuntime;
  return self;
}

/** Runtimes whose current install is the boot's unattended one — see
 *  `loggingFailure`. */
const unattended = new WeakSet<UpdatesRuntime>();

/** Run the boot's unattended install of `rt`: its refusal is said once, by the
 *  caller, together with the retry it schedules — not a second time here.
 *  @internal */
export async function unattendedInstall(
  rt: UpdatesRuntime,
  run: () => Promise<void>,
): Promise<void> {
  unattended.add(rt);
  try {
    await run();
  } finally {
    unattended.delete(rt);
  }
}

/** Why `next` cannot be followed as a channel, or `null` when it can.
 *
 *  A manifest channel is a PATH segment (`<source>/<channel>/<os-arch>.json`),
 *  so `"../prod"` pointed the install at a directory outside the source and
 *  `""` at the source root — and both were pinned into the trust store, where
 *  they outlived the restart. `aio ship` only ever publishes a channel matching
 *  SAFE_TOKEN, so nothing else can verify anyway: refusing here says so at the
 *  call instead of as a check that fails forever. A git channel is a REF, where
 *  `/` is ordinary (`release/2.x`), so it gets git's own shape instead. */
function channelNameReason(
  kind: ResolvedUpdates["kind"],
  next: unknown,
): string | null {
  const shown = JSON.stringify(next);
  if (typeof next !== "string" || next === "") {
    return `${shown} is not a channel name — pass one, e.g. "prod".`;
  }
  if (kind === "manifest") {
    return SAFE_TOKEN.test(next) ? null : `${shown} is not a channel \`aio ` +
      `ship\` can publish — a manifest channel is a path segment, so it must ` +
      `match ${SAFE_TOKEN.source} (letters, digits and . _ + -, starting ` +
      `alphanumeric, at most 64 characters).`;
  }
  // git check-ref-format, the parts that matter: no leading `-` (an option),
  // no `..`, no control/space/`~^:?*[\\`, no `//`, no trailing `/` or `.lock`.
  const bad = next.startsWith("-") || next.includes("..") ||
    next.includes("//") || next.endsWith("/") || next.endsWith(".lock") ||
    next.startsWith("/") || /[~^:?*[\\]/.test(next) ||
    [...next].some((ch) => ch.charCodeAt(0) <= 0x20 || ch === "\x7f");
  return bad
    ? `${shown} is not a git ref — pass a branch or tag name, e.g. "main".`
    : null;
}

/** Does this install put a window in front of a person?
 *
 *  Used for one warning, and deliberately conservative: a plain binary can be a
 *  service or a CLI, so it is not counted. An Electron install always has a UI. */
/** A manifest's target as a {@linkcode ReleaseTarget}. The public
 *  `ShipManifest.target` is typed with the FROZEN `UpdateTarget`; a release
 *  made after the freeze (`"electron-app"`) carries a newer member at run
 *  time, and this is the one place that says so (an upcast, never a guess). */
function releaseTarget(m: ShipManifest): ReleaseTarget {
  return m.target;
}

function isDesktopTarget(): boolean {
  const t = detectTarget();
  return t === "electron-appimage" || t === "electron-zip" ||
    t === "macos-app";
}

/** The app's executable at the top of an unpacked Windows package (the zip
 *  holds `<bin>.exe` beside `run.bat`; Electron's sits in `electron\\`), or
 *  null. */
async function folderExe(dir: string): Promise<string | null> {
  for await (const e of Deno.readDir(dir)) {
    if (e.isFile && e.name.toLowerCase().endsWith(".exe")) {
      return join(dir, e.name);
    }
  }
  return null;
}
