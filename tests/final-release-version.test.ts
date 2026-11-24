// Every release before 1.0.28 carried a `-beta` suffix, so no tool had met a
// suffix-less aio version. The final one is `1.0.28` (tag `v1.0.28`): each
// place that orders, picks, filters or validates aio versions is held to it
// here — the comparator, the release `am` treats as newest (from
// `git tag -l "v*" --merged origin/main`), the installers' pick, an app's
// update channels, `am migrate --from`, the pin, and aiol's banner.
//
// Throwaway git repos (a local "origin" and a clone) under tempDir(): no
// network, never the aio repo.
import "./store-sandbox.ts";
import { assert, assertEquals } from "@std/assert";
import { fromFileUrl, join } from "@std/path";
import { compareVersions } from "../src/server/updates-core.ts";
import {
  decide,
  followsPrereleases,
  resolveUpdates,
} from "../src/server/updates-core.ts";
import type { ShipManifest } from "../src/build/ship.ts";
import {
  knownTags,
  latestTag,
  parseVersion,
  sortVersions,
} from "../src/am/am-versions.ts";
import { upgradeTarget } from "../src/am/am-cmd-meta.ts";
import { pinInfo, tagForRef } from "../src/am/am-cmd-pin.ts";
import { removalsAfter, seriesRank } from "../src/am/am-cmd-migrate.ts";
import { breakagesAfter } from "../src/am/am-test-breakage.ts";
import { readFrameworkPinSync } from "../src/server/deno-json.ts";
import {
  _withVersionsDir,
  linkSatisfiesPin,
  versionPath,
} from "../src/server/framework-pin.ts";
import { dropTempDir, tempDir } from "../src/testing/temp-dir.ts";

const REPO = fromFileUrl(new URL("..", import.meta.url)).replace(/[\\/]$/, "");
const posix = Deno.build.os !== "windows";

async function git(cwd: string, ...args: string[]): Promise<string> {
  const r = await new Deno.Command("git", {
    args: ["-C", cwd, ...args],
    env: {
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.invalid",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.invalid",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
    },
    stdout: "piped",
    stderr: "piped",
  }).output();
  if (!r.success) {
    throw new Error(
      `git ${args.join(" ")}: ${new TextDecoder().decode(r.stderr)}`,
    );
  }
  return new TextDecoder().decode(r.stdout).trim();
}

/** An origin whose main carries the beta line and the final release, a
 *  never-released v1.0.29 on a side branch, and a clone of it. */
async function releaseRepos(base: string): Promise<string> {
  const origin = join(base, "origin");
  const clone = join(base, "clone");
  await Deno.mkdir(origin);
  await git(origin, "init", "-q", "-b", "main");
  for (const tag of ["v1.0.26-beta", "v1.0.27-beta", "v1.0.28"]) {
    await git(origin, "commit", "-q", "--allow-empty", "-m", tag);
    await git(origin, "tag", tag);
  }
  await git(origin, "checkout", "-q", "-b", "side");
  await git(origin, "commit", "-q", "--allow-empty", "-m", "side");
  await git(origin, "tag", "v1.0.29");
  await git(origin, "checkout", "-q", "main");
  await git(base, "clone", "-q", origin, clone);
  return clone;
}

Deno.test("final version: a suffix-less release orders above the beta line", () => {
  assert(compareVersions("1.0.28", "1.0.27-beta") > 0);
  assert(compareVersions("1.0.27-beta", "1.0.0-beta") > 0);
  assert(compareVersions("1.0.28", "1.0.0-beta") > 0);
  // Both spellings of one triple: the final outranks its prerelease.
  assert(compareVersions("v1.0.28", "v1.0.28-beta") > 0);
  assert(compareVersions("v1.0.28-beta", "v1.0.27-beta") > 0);
  assertEquals(
    sortVersions(["v1.0.0-beta", "v1.0.28-beta", "v1.0.28", "v1.0.27-beta"])
      .map((v) => v.raw),
    ["v1.0.28", "v1.0.28-beta", "v1.0.27-beta", "v1.0.0-beta"],
  );
  const v = parseVersion("v1.0.28")!;
  assertEquals([v.major, v.minor, v.patch, v.pre], [1, 0, 28, ""]);
});

Deno.test("final version: am picks v1.0.28 as the newest release on origin/main", async () => {
  const base = await tempDir("final-version-am-");
  try {
    const clone = await releaseRepos(base);
    assertEquals(await knownTags(clone), [
      "v1.0.28",
      "v1.0.27-beta",
      "v1.0.26-beta",
    ]);
    assertEquals(await latestTag(clone), "v1.0.28");
    assertEquals(await latestTag(clone, { major: 1 }), "v1.0.28");
    // `am upgrade` checks out the same tag.
    assertEquals(await upgradeTarget(clone), "v1.0.28");
    // `am pin 1.0.28` (bare, as an upgrade guide writes it) names the tag.
    assertEquals(tagForRef("1.0.28", await knownTags(clone)), "v1.0.28");

    // `am pin`'s report for an app on the last beta.
    const app = join(base, "app");
    await Deno.mkdir(app);
    await Deno.writeTextFile(
      join(app, "deno.json"),
      JSON.stringify({ aioVersion: "v1.0.27-beta" }),
    );
    await _withVersionsDir(join(base, "versions"), async () => {
      const info = await pinInfo(app, clone);
      assertEquals(info.latest, "v1.0.28");
      assertEquals(info.behind, 1);
    });
  } finally {
    await dropTempDir(base);
  }
});

Deno.test({
  name:
    "final version: install.sh's release pick checks out v1.0.28 from a clone",
  ignore: !posix,
  fn: async () => {
    const sh = await Deno.readTextFile(join(REPO, "install.sh"));
    const fn = /^newest_version\(\) \{\n[\s\S]*?\n\}\n/m.exec(sh)?.[0];
    const pick = /^AIO_TAG=\$\(\{ git [\s\S]*?\| newest_version\)$/m.exec(sh)
      ?.[0];
    assert(fn && pick, "install.sh lost newest_version() or its AIO_TAG pick");
    const base = await tempDir("final-version-install-");
    try {
      const clone = await releaseRepos(base);
      const o = await new Deno.Command("sh", {
        args: ["-c", `${fn}\n${pick}\nprintf '%s\\n' "$AIO_TAG"`],
        env: {
          PATH: "/usr/bin:/bin",
          HOME: base,
          AIO_HOME: clone,
          AIO_BRANCH: "main",
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_CONFIG_NOSYSTEM: "1",
        },
        clearEnv: true,
        stdout: "piped",
        stderr: "piped",
      }).output();
      assertEquals(o.code, 0, new TextDecoder().decode(o.stderr));
      assertEquals(new TextDecoder().decode(o.stdout).trim(), "v1.0.28");
    } finally {
      await dropTempDir(base);
    }
  },
});

const manifest = (version: string, channel: string): ShipManifest => ({
  manifestVersion: 3,
  name: "app",
  version,
  sha256: "0".repeat(64),
  size: 10,
  capabilities: {
    net: true,
    read: true,
    write: true,
    ffi: false,
    env: false,
    run: false,
    sys: false,
  },
  runFlags: [],
  channel,
  target: "appimage",
  platform: { os: "linux", arch: "x86_64" },
  releasedAt: "2026-11-23T00:00:00.000Z",
  data: { schema: 1, cells: { todos: { version: 1, migratesFrom: 1 } } },
});

Deno.test("final version: an app on prod or on a beta channel is offered 1.0.28", () => {
  const local = { schema: 1, cells: { todos: 1 } };
  for (const channel of ["prod", "beta"]) {
    const cfg = resolveUpdates({ source: "https://example.invalid", channel });
    assertEquals(cfg.channel, channel);
    assertEquals(cfg.prerelease, false);
    const d = decide({
      current: "1.0.27-beta",
      manifest: manifest("1.0.28", channel),
      local,
      canInstall: ["appimage"],
      prerelease: followsPrereleases(cfg, "1.0.27-beta"),
    });
    assertEquals(d.kind, "offer", `${channel}: ${JSON.stringify(d)}`);
    // Once on the final, the prerelease filter is the release channel's
    // usual one: a later beta is reported, not installed.
    const later = decide({
      current: "1.0.28",
      manifest: manifest("1.0.29-beta", channel),
      local,
      canInstall: ["appimage"],
      prerelease: followsPrereleases(cfg, "1.0.28"),
    });
    assertEquals(later.kind, "current");
  }
});

Deno.test("final version: am migrate --from and --tests read a suffix-less release", () => {
  assert(seriesRank("1.0.28") > seriesRank("1.0.27-beta"));
  assert(seriesRank("v1.0.28") > seriesRank("1.0.28-beta"));
  assertEquals(seriesRank("v1.0.28"), seriesRank("1.0.28"));
  assert(seriesRank("1.0.28") < Number.MAX_SAFE_INTEGER);
  // Nothing was removed and no test shape broke after the final.
  assertEquals(removalsAfter("1.0.28"), []);
  assertEquals(breakagesAfter("1.0.28"), []);
  // An app still on 1.0.23-beta is shown the 1.0.24 test shapes.
  assert(breakagesAfter("1.0.23-beta").some((b) => b.since === "1.0.24-beta"));
});

Deno.test("final version: a v1.0.28 pin is read and satisfied by its store link", async () => {
  const base = await tempDir("final-version-pin-");
  try {
    await Deno.writeTextFile(
      join(base, "deno.json"),
      JSON.stringify({ aioVersion: "v1.0.28" }),
    );
    assertEquals(readFrameworkPinSync(base), {
      pin: "v1.0.28",
      source: "deno.json",
    });
    _withVersionsDir(join(base, "versions"), () => {
      assert(linkSatisfiesPin("v1.0.28", versionPath("v1.0.28")));
      assert(!linkSatisfiesPin("v1.0.28", versionPath("v1.0.28-beta")));
    });
  } finally {
    await dropTempDir(base);
  }
});

Deno.test("final version: aiol's banner is the package version, unsuffixed", async () => {
  const { version } = JSON.parse(
    await Deno.readTextFile(join(REPO, "deno.json")),
  ) as { version: string };
  const o = await new Deno.Command(Deno.execPath(), {
    args: ["run", "-A", join(REPO, "aiol", "mod.ts"), "--version"],
    stdout: "piped",
    stderr: "piped",
  }).output();
  assertEquals(o.code, 0, new TextDecoder().decode(o.stderr));
  assertEquals(new TextDecoder().decode(o.stdout).trim(), `aiol v${version}`);
});
