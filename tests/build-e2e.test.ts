// Build reliability E2E — the gate that proves SHIPPED ARTIFACTS work.
//
// Unit tests prove the build's argv is assembled correctly; only running the
// real thing proves the binary a user downloads actually boots. Every bug that
// reached a user so far (WASM missing from the AppImage, a binary that crashed
// unless launched from its own build dir) built and "succeeded" — the artifact
// was broken, not the build. So these tests assert on ARTIFACTS:
//
//   exists → is executable → boots FROM A FOREIGN CWD → serves → exits clean
//
// The foreign cwd is not incidental: running artifacts from their build dir
// (where dist/ happens to exist) is exactly what hid the portability bug.
//
// REAL builds (esbuild + deno compile, ~1min each), so gated behind
// AIO_BUILD_E2E=1 — run with `deno task test:build`. Electron adds a ~100MB
// download, so its real build is a second opt-in (AIO_BUILD_ELECTRON=1);
// without it the AppImage path is still asserted to be wired.

import { fusesAreOff } from "../src/electron/electron-fuses.ts";
import {
  assert,
  assertEquals,
  assertMatch,
  assertStringIncludes,
} from "@std/assert";
import { basename, join } from "@std/path";
import {
  assertServesApp,
  buildFlags,
  childEnv,
  freePort,
  isPlacedBinary,
  kill,
  makeApp,
  placedBinary,
  REPO_ROOT,
  spawn,
  task,
  waitForHttp,
} from "./e2e-app-harness.ts";
import { versionStamp } from "../src/build/build-bundle.ts";
import { pngFromRgba } from "../src/build/app-icon.ts";
import {
  boxDownscale,
  decodePng,
  icoFromLargePng,
} from "../src/build/png-scale.ts";
import { icoImages, peIcon, peIconMismatch } from "../src/build/pe-icon.ts";
import { readSfxTrailerOfFile } from "../src/build/sfx-trailer.ts";
import { UntarStream } from "@std/tar";
import zlib from "node:zlib";
import { VERSION } from "../src/server/aio-cli.ts";
import { MOUNT_LINE } from "../src/electron/electron-renderer-log.ts";
import { testDisplayEnv } from "../src/testing/test-display.ts";
import {
  embeddedFilesOf,
  needlePackage,
  scanArtifactForBuildTools,
  scanArtifactForForeignPackages,
} from "../src/build/artifact-audit.ts";
import { isTrimmedFile } from "../src/build/build-compile.ts";

const GATE = Deno.env.get("AIO_BUILD_E2E") === "1";
const ELECTRON = Deno.env.get("AIO_BUILD_ELECTRON") === "1";

/** Files sitting in the project root — build artifacts land there. */
function rootFiles(dir: string): string[] {
  return [...Deno.readDirSync(dir)].filter((e) => e.isFile).map((e) => e.name);
}

/** The compiled binary — the one the fleet PLACED in `dist/`.
 *
 *  It used to be "the extension-less file in the project root", which was true
 *  of the single-target builder and of nothing else. Every route through the
 *  build now ends in the fleet, so the artifact is in `dist/` and its name
 *  carries the version — `placedBinary` is the shared helper that knows both
 *  facts, and `isPlacedBinary` encodes the version rule directly (a name with
 *  no version token is not a placed artifact). */
function findBinary(dir: string): string {
  return placedBinary(dir);
}

/** Boot an artifact from a THROWAWAY cwd and prove it serves. Returns the body
 *  of `/` plus the parsed `/__aio/health` payload. */
async function bootFromForeignCwd(
  bin: string,
  args: string[],
  opts: { tls?: boolean; timeoutMs?: number } = {},
): Promise<{ body: string; health: string; appJs: string }> {
  const timeoutMs = opts.timeoutMs ?? 45_000;
  await Deno.chmod(bin, 0o755);
  const runCwd = await Deno.makeTempDir({ prefix: "foreign-cwd-" });
  const port = freePort();
  const { proc, log } = spawn(bin, [...args, `--port=${port}`], runCwd);
  let client: Deno.HttpClient | undefined;
  try {
    // `--expose` refuses to serve plaintext: it generates a self-signed cert and
    // serves HTTPS. Probing it means trusting the cert the server just made —
    // which also proves the cert it generated is actually usable.
    let headers: Record<string, string> | undefined;
    if (opts.tls) {
      const certPath = await waitFor(
        () => log().match(/tls: (?:self-signed cert at|using cert) (\S+)/)?.[1],
        timeoutMs,
      ).catch(() => {
        throw new Error(`server never reported a TLS cert:\n${log()}`);
      });
      client = Deno.createHttpClient({
        caCerts: [await Deno.readTextFile(certPath)],
      });
      // An exposed app is KEYED by default (alpha52): every route — health
      // included (docs/state/lifecycle.md) — sits behind the generated shared
      // key. Read the key the binary just persisted and present it, which
      // also proves the keyed default really engages in a compiled artifact
      // and that the persisted key file is the working credential.
      const keyPath = await waitFor(
        () => log().match(/shared app key \(persisted at (\S+),/)?.[1],
        timeoutMs,
      ).catch(() => {
        throw new Error(
          `exposed artifact never reported its generated app key ` +
            `(alpha52 keyed-by-default):\n${log()}`,
        );
      });
      headers = {
        Authorization: `Bearer ${(await Deno.readTextFile(keyPath)).trim()}`,
      };
    }
    const base = `${opts.tls ? "https" : "http"}://127.0.0.1:${port}`;
    const health = await waitForHttp(
      `${base}/__aio/health`,
      timeoutMs,
      client,
      headers,
    ).catch((e) => {
      throw new Error(`${e}\n--- artifact log ---\n${log()}`);
    });
    const body = await waitForHttp(`${base}/`, 10_000, client, headers)
      .catch(() => "");
    // The bundle AS SHIPPED. `dist/app.js` used to be read off disk after a
    // build — but `dist/` is one release, assembled clean (build-all.ts wipes
    // and refills it with the placed artifacts), so the bundle a compiled
    // binary serves lives INSIDE the binary. Reading it from the running
    // artifact is also the stronger assertion: it proves what the binary
    // hands a browser, not what a build step happened to leave on disk.
    const appJs = await waitForHttp(`${base}/app.js`, 10_000, client, headers)
      .catch(() => "");
    // A binary that fell back to dev mode is the portability bug resurfacing.
    assert(
      !/App\.tsx|dev lint|not found/i.test(log()) || !log().includes("✗"),
      `artifact logged a dev-mode failure:\n${log()}`,
    );
    return { body, health, appJs };
  } finally {
    client?.close();
    await kill(proc);
    await Deno.remove(runCwd, { recursive: true }).catch(() => {});
  }
}

/** Poll a synchronous probe until it yields a value, or the deadline passes. */
async function waitFor<T>(probe: () => T | undefined, ms: number): Promise<T> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const v = probe();
    if (v !== undefined) return v;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error("timed out");
}

// ── 0. the binary carries THIS app, and needs nothing else on the machine ────
//
// "It boots" is the weakest thing an artifact can prove, and it is all the rest
// of this file asks for. Two failures walk straight past it:
//
//   WRONG APP — every target bundles to the same `dist/app.js`, and one repo can
//   hold two apps (per-target `entry`). A binary serving the OTHER app's UI
//   boots, serves HTML and exits clean. The cache key was `out` alone once, and
//   that is exactly what shipped.
//
//   NEEDS THE BUILD TREE — a user downloads the binary and nothing else. Booting
//   from a foreign cwd while the project still sits on the same disk cannot tell
//   an embedded asset from one that was read back out of the source tree.
//
// So: mark the UI, delete the ENTIRE project after building, and read the
// marker back out of what the running binary serves.
Deno.test({
  name:
    "artifact: the binary serves THIS app's UI with the source tree DELETED",
  ignore: !GATE,
  fn: async () => {
    const dir = await makeApp("counter", "build-e2e-identity-");
    const keep = await Deno.makeTempDir({ prefix: "artifact-only-" });
    try {
      const marker = `UI_MARKER_${crypto.randomUUID().slice(0, 8)}`;
      const app = await Deno.readTextFile(join(dir, "src", "App.tsx"));
      await Deno.writeTextFile(
        join(dir, "src", "App.tsx"),
        app.replace("AIO Counter", marker),
      );
      assertEquals((await buildFlags(dir, "--compile")).code, 0);

      // Move the artifact somewhere else, then destroy the project — sources,
      // dist/, deno.json, node_modules, the framework symlink, all of it.
      const bin = join(keep, "app");
      await Deno.copyFile(findBinary(dir), bin);
      await Deno.remove(dir, { recursive: true });

      const { body, health } = await bootFromForeignCwd(bin, [
        "--client=browser",
      ]);
      assert(health.length > 0, "artifact did not serve health");
      assertServesApp(body);

      // The decisive read: the JS the binary hands a browser is THIS app's
      // bundle, stamped by THIS aio — not a leftover from another app or an
      // older framework that happened to be sitting in dist/.
      const port = freePort();
      const { proc, log } = spawn(bin, [`--port=${port}`], keep);
      try {
        const js = await waitForHttp(
          `http://127.0.0.1:${port}/app.js`,
          45_000,
        ).catch((e) => {
          throw new Error(`${e}\n--- artifact log ---\n${log()}`);
        });
        assertStringIncludes(
          js,
          marker,
          "the binary serves a bundle that is not this app's UI",
        );
        assertStringIncludes(js, versionStamp(VERSION).trim());
      } finally {
        await kill(proc);
      }
    } finally {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
      await Deno.remove(keep, { recursive: true }).catch(() => {});
    }
  },
});

// ── the artifact serves the app's ASSETS, not just its bundle ───────────────
//
// The gap this closes: `distCandidates` gave a compiled binary an entry-relative
// ladder so it finds its bundle from any cwd, and `/__aio/icon` got a two-dir
// ladder so the icon survives — while every OTHER app asset was resolved from
// `<cwd>/src` alone, a directory that exists on no user's machine. So
// `<img src="/assets/logo.svg">` was a real URL in dev (the dev server serves
// the app dir, and the file really is in the repo) and a broken-image glyph in
// the shipped AppImage, on a first-run screen, with typecheck, lint and 1283
// tests green. Nothing in that stack ever fetched an asset URL FROM THE
// ARTIFACT — which is the only place the two roots disagree.
Deno.test({
  name: "artifact: an embedded asset is SERVED, with the source tree DELETED",
  ignore: !GATE,
  fn: async () => {
    const dir = await makeApp("counter", "build-e2e-assets-");
    const keep = await Deno.makeTempDir({ prefix: "artifact-assets-" });
    try {
      const marker = `ASSET_MARKER_${crypto.randomUUID().slice(0, 8)}`;
      const svg =
        `<svg xmlns="http://www.w3.org/2000/svg"><!--${marker}--></svg>`;
      await Deno.mkdir(join(dir, "src", "assets"), { recursive: true });
      await Deno.writeTextFile(join(dir, "src", "assets", "logo.svg"), svg);
      // Declared exactly the way an app declares one — deno.json compile.include.
      const djPath = join(dir, "deno.json");
      const dj = JSON.parse(await Deno.readTextFile(djPath));
      dj.compile = { ...dj.compile, include: ["src/assets"] };
      await Deno.writeTextFile(djPath, JSON.stringify(dj, null, 2));
      // …and referenced the way an app references one: an absolute URL in the
      // markup, which is what makes it the browser's request and not a module.
      const app = await Deno.readTextFile(join(dir, "src", "App.tsx"));
      await Deno.writeTextFile(
        join(dir, "src", "App.tsx"),
        app.replace("<div", `<img src="/assets/logo.svg" /><div`),
      );
      assertEquals((await buildFlags(dir, "--compile")).code, 0);

      const bin = join(keep, "app");
      await Deno.copyFile(findBinary(dir), bin);
      // Destroy the project. Everything left is inside the binary — so a pass
      // here cannot be the source tree answering on the artifact's behalf.
      await Deno.remove(dir, { recursive: true });
      await Deno.chmod(bin, 0o755);

      const port = freePort();
      const runCwd = await Deno.makeTempDir({ prefix: "foreign-cwd-" });
      const { proc, log } = spawn(
        bin,
        [`--port=${port}`, "--client=browser"],
        runCwd,
      );
      try {
        const base = `http://127.0.0.1:${port}`;
        await waitForHttp(`${base}/__aio/health`, 45_000).catch((e) => {
          throw new Error(`${e}\n--- artifact log ---\n${log()}`);
        });
        const served = await waitForHttp(`${base}/assets/logo.svg`, 10_000)
          .catch((e) => {
            throw new Error(
              `the artifact did not serve an asset it embedded — the app dir ` +
                `ladder is broken (${e})\n--- artifact log ---\n${log()}`,
            );
          });
        assertStringIncludes(
          served,
          marker,
          "the artifact answered /assets/logo.svg with something that is not " +
            "the file it embedded",
        );
      } finally {
        await kill(proc);
        await Deno.remove(runCwd, { recursive: true }).catch(() => {});
      }
    } finally {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
      await Deno.remove(keep, { recursive: true }).catch(() => {});
    }
  },
});

// The bundle is REPRODUCIBLE: same sources in, same bytes out. A build that
// varies run to run makes every freshness/cache question unanswerable — you can
// never tell a stale artifact from a differently-ordered fresh one — and it is
// what lets a signed release manifest (`aio ship`) mean anything.
Deno.test({
  name: "artifact: two builds of the same sources produce the same bundle",
  ignore: !GATE,
  fn: async () => {
    const dir = await makeApp("counter", "build-e2e-repro-");
    try {
      const build = () =>
        new Deno.Command("deno", {
          args: ["run", "-A", "./dep/aio/src/build.ts", "--force"],
          cwd: dir,
          stdout: "piped",
          stderr: "piped",
        }).output();
      assertEquals((await build()).code, 0);
      const first = await Deno.readFile(join(dir, "dist", "app.js"));
      assertEquals((await build()).code, 0);
      const second = await Deno.readFile(join(dir, "dist", "app.js"));
      assertEquals(
        [first.length, ...first].join(),
        [second.length, ...second].join(),
        "dist/app.js is not reproducible — rebuilding the same sources " +
          "changed the bytes",
      );
    } finally {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    }
  },
});

// The version is an identity of the SOURCES, so building is not a change.
// With `--out=<dir>` a build writes to two places — the release dir and its
// staging in dist/ — and only the first was left out of the tree hash: in a
// project with no repository (nothing is ignored there) every build of the
// same sources carried a new version.
Deno.test({
  name:
    "artifact: a second build to `--out=<dir in the project>` of a project with no repository carries the same version",
  ignore: !GATE,
  fn: async () => {
    const dir = await makeApp("counter", "build-e2e-out-version-");
    try {
      // The project DECLARES an out dir; the flag names another.
      const cfgPath = join(dir, "deno.json");
      const cfg = JSON.parse(await Deno.readTextFile(cfgPath));
      cfg.build = { ...cfg.build, out: "kept" };
      await Deno.writeTextFile(cfgPath, JSON.stringify(cfg, null, 2) + "\n");
      const build = async (out: string, ...flags: string[]) => {
        const b = await buildFlags(dir, "--web", ...flags);
        assertEquals(b.code, 0, `web build failed:\n${b.out}\n${b.err}`);
        return JSON.parse(
          await Deno.readTextFile(join(dir, out, "manifest.json")),
        ).version as string;
      };
      const first = await build("kept");
      assertMatch(
        first,
        /-nogit\.[0-9a-f]{8}$/,
        "a project with no repository",
      );
      // What that build left in the project: its release, and its staging.
      const left = (d: string) =>
        [...Deno.readDirSync(join(dir, d))].map((e) => e.name);
      assert(left("dist").includes("app.js"), `no staging: ${left("dist")}`);
      assert(left("kept").length > 1, `no release: ${left("kept")}`);
      // The flag's dir, with the declared one's release still in the project…
      assertEquals(await build("release", "--out=release"), first);
      // …and again, with the flag's own previous release there too.
      assert(left("kept").length > 1 && left("release").length > 1);
      assertEquals(await build("release", "--out=release"), first);
      // …and to a third dir: `release/` is now a release in the project
      // that neither this build's flag nor deno.json names.
      assertEquals(await build("other", "--out=other"), first);
      assert(left("release").length > 1, "the unnamed release is still there");
    } finally {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    }
  },
});

// `am publish` stages the release into `release/` — a directory of the
// project, and one a scaffold made before this version does not ignore. It
// was read as a change: every publish named a new version from unchanged
// sources, and in a clean checkout the SECOND publish was refused as a
// dirty-tree build. What a command of the project wrote is output — by the
// record that command left, not by what the directory looks like.
Deno.test({
  name:
    "artifact: publishing unchanged sources again — from a clean checkout that does not ignore release/ — is the same version, never a dirty tree",
  ignore: !GATE,
  fn: async () => {
    const dir = await makeApp("counter", "build-e2e-publish-again-");
    try {
      // The new scaffold ignores it…
      const ignore = join(dir, ".gitignore");
      const ignored = await Deno.readTextFile(ignore);
      assertMatch(ignored, /^release\/$/m);
      // …an app made before does not.
      await Deno.writeTextFile(ignore, ignored.replace(/^release\/\n/m, ""));
      const run = async (cmd: string, ...args: string[]) => {
        const r = await new Deno.Command(cmd, {
          args,
          cwd: dir,
          stdout: "piped",
          stderr: "piped",
        }).output();
        const text = new TextDecoder().decode(r.stdout) +
          new TextDecoder().decode(r.stderr);
        return { code: r.code, text, out: new TextDecoder().decode(r.stdout) };
      };
      const git = async (...args: string[]) => {
        const r = await run(
          "git",
          "-c",
          "user.name=t",
          "-c",
          "user.email=t@e.x",
          ...args,
        );
        assertEquals(r.code, 0, r.text);
        return r.out;
      };
      assertEquals((await run("deno", "cache", "src/app.ts")).code, 0);
      await git("init", "-q", "-b", "main");
      await git("add", "-A");
      await git("commit", "-q", "-m", "app");
      const versions: string[] = [];
      for (const nth of ["first", "second", "third"]) {
        const r = await run("deno", "task", "publish");
        assertEquals(r.code, 0, `the ${nth} publish failed:\n${r.text}`);
        assertEquals(r.text.includes("dirty"), false, r.text);
        const channel = join(dir, "release", "prod");
        const manifests = [...Deno.readDirSync(channel)]
          .filter((e) => e.name.endsWith(".json"));
        assert(manifests.length > 0, `no manifest in ${channel}`);
        versions.push(
          JSON.parse(
            await Deno.readTextFile(join(channel, manifests[0]!.name)),
          ).version,
        );
        // The staged release is the only thing git sees — and it is not
        // what the version is made of.
        assertEquals(await git("status", "--porcelain"), "?? release/\n");
      }
      assertMatch(versions[0]!, /^\d+\.\d+\.\d+$/);
      assertEquals(versions, [versions[0], versions[0], versions[0]]);
      // A file of the project's own that git tracks there IS source.
      await Deno.writeTextFile(join(dir, "release", "NOTES.md"), "v1\n");
      await git("add", "-f", "release/NOTES.md");
      await git("commit", "-q", "-m", "notes");
      await Deno.writeTextFile(join(dir, "release", "NOTES.md"), "v2\n");
      const refused = await run("deno", "task", "publish");
      assertEquals(refused.code, 1, refused.text);
      assertStringIncludes(refused.text, "dirty-tree build");
    } finally {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    }
  },
});

// A GREEN BUILD MUST NOT SHIP A BINARY THAT CANNOT BOOT.
//
// The gate above proves artifacts boot from a foreign CWD — but every temp dir
// it builds in is space-free, and the one place that DOES use a spaced
// directory (`build.test.ts`) deliberately makes the compile fail and only
// checks the chosen binary NAME. So this held: a project path containing a
// space made `deno compile` embed the npm module paths percent-encoded TWICE
// (`%2520` where the importer says `%20`), nothing resolved, and every flag —
// `--version` included — died with ERR_MODULE_NOT_FOUND. 100% dud, never
// intermittent. `deno task dev` in the same directory worked fine, the build
// printed ✓ with an exit code of 0, and `deno task doctor` said "15 checks
// passed, 0 failed".
//
// The assertion is the INVARIANT, not the failure: either the build refuses,
// or what it produced runs. That stays true if a future Deno fixes the
// encoding — the build simply starts passing this from the other side.
Deno.test({
  name:
    "artifact: a build in a path with a space either FAILS or produces a binary that runs",
  ignore: !GATE,
  fn: async () => {
    // NB: no word here that the assertion below could match — the refusal
    // must be recognised by what it SAYS, not by the path echoed back in it.
    const dir = await makeApp("counter", "build e2e gap ");
    assert(dir.includes(" "), `temp dir has no space: ${dir}`);
    try {
      const r = await buildFlags(dir, "--compile");
      if (r.code !== 0) {
        // Refused — which is the whole point. It must say WHY, not just fail.
        assert(
          /compiled, but does not run|BROKEN BUILD/.test(r.out + r.err),
          `the build failed without naming the reason:\n${r.out}\n${r.err}`,
        );
        return;
      }
      const bin = findBinary(dir);
      await Deno.chmod(bin, 0o755);
      const out = await new Deno.Command(bin, {
        args: ["--version"],
        stdout: "piped",
        stderr: "piped",
      }).output();
      assertEquals(
        out.code,
        0,
        `the build reported success and shipped a binary that cannot run:\n` +
          new TextDecoder().decode(out.stderr),
      );
    } finally {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    }
  },
});

// ── 1. every server-ish compile target ships a binary that boots elsewhere ────

const SERVER_TARGETS = [
  // target label, single-target build flags, runtime flags (as the target is
  // meant to be launched), serves HTML, and whether it exposes HTTPS
  {
    target: "browser",
    build: ["--compile"],
    flags: ["--client=browser"],
    html: true,
  },
  {
    // The SAME artifact as `server`, launched without `--expose`. A local
    // service is a runtime choice, not a build variant — it used to be built
    // with `--compile --service --headless` (no `--remote`), a flag set that
    // names no fleet target, so it was the one row that reached the old
    // single-target path. Every build is now one of the fleet's targets.
    target: "server (local)",
    build: ["--compile", "--service", "--headless", "--remote"],
    flags: ["--client=server-only"],
    html: false,
  },
  // --expose serves HTTPS with a self-signed cert (it refuses plaintext).
  {
    target: "server",
    build: ["--compile", "--service", "--headless", "--remote"],
    flags: ["--client=server-only", "--expose"],
    html: false,
    tls: true,
  },
  // `server-app` is `server` WITHOUT --headless: the same exposed binary and
  // systemd unit, plus its own page (a status UI, a download shelf, a
  // dashboard). It is the one server-ish target this table never built, and it
  // is exactly the combination the others cannot stand in for — `browser`
  // proves the bundle is embedded but never exposes; `server` exposes but has
  // no page to serve. A build that shipped one without the other would pass
  // every row above it.
  {
    target: "server-app",
    build: ["--compile", "--service", "--remote"],
    flags: ["--expose"],
    html: true,
    tls: true,
  },
] as const;

for (const t of SERVER_TARGETS) {
  Deno.test({
    name: `artifact: \`${t.target}\` binary boots + serves from a foreign cwd`,
    ignore: !GATE,
    fn: async () => {
      const dir = await makeApp("counter", "build-e2e-");
      try {
        const r = await buildFlags(dir, ...t.build);
        assertEquals(r.code, 0, `${t.target} failed:\n${r.out}\n${r.err}`);

        const bin = findBinary(dir);
        assert(
          (await Deno.stat(bin)).size > 1_000_000,
          "binary is suspiciously small",
        );

        const { body, health, appJs } = await bootFromForeignCwd(
          bin,
          [...t.flags],
          { tls: "tls" in t ? t.tls : false },
        );
        assert(health.length > 0, "health endpoint returned nothing");
        // A bundling target's bundle must carry THIS aio's version stamp: it
        // is what makes a bundle left over from an older framework detectable
        // (and what lets the client name its build in the protocol handshake).
        // Read from the SERVING BINARY — `dist/` holds the release, not the
        // build's intermediates.
        if (t.html) {
          assertServesApp(body);
          assertStringIncludes(
            appJs,
            versionStamp(VERSION).trim(),
            "the bundle the artifact serves carries no aio version stamp",
          );
        }
      } finally {
        await Deno.remove(dir, { recursive: true }).catch(() => {});
      }
    },
  });
}

// ── 2. the systemd unit we ship actually launches the binary ─────────────────
// The server target's build writes a .service file users copy verbatim into
// /etc/systemd/system. If its ExecStart flags don't match the binary's CLI, the
// app dies on `systemctl start` — on the user's server, not here. So: parse the
// unit we generated and boot the binary with EXACTLY those flags.

Deno.test({
  name: "artifact: the generated systemd unit's ExecStart flags really boot it",
  ignore: !GATE,
  fn: async () => {
    const dir = await makeApp("counter", "build-e2e-");
    try {
      const r = await buildFlags(
        dir,
        "--compile",
        "--service",
        "--headless",
        "--remote",
      );
      assertEquals(r.code, 0, `server build failed:\n${r.err}`);

      // The unit is an ARTIFACT: the fleet places it in dist/ beside the
      // binary it launches (it used to be read from the project root, which
      // is where the old single-target path left it).
      const distFiles = [...Deno.readDirSync(join(dir, "dist"))]
        .filter((e) => e.isFile).map((e) => e.name);
      const unitName = distFiles.find((n) => n.endsWith(".service"));
      assert(
        unitName,
        `the server build wrote no .service unit — dist/: ${
          distFiles.join(", ")
        }`,
      );
      const unit = await Deno.readTextFile(join(dir, "dist", unitName));
      const exec = unit.match(/^ExecStart=(.*)$/m)?.[1];
      assert(exec, "unit has no ExecStart");

      // Take the flags, drop the (install-path) binary and the trailing comment
      // — the port is supplied by the harness.
      const flags = exec.split("#")[0]!.trim().split(/\s+/).slice(1)
        .filter((f) => f.startsWith("--") && !f.startsWith("--port"));
      // The runtime spelling of "server, no UI" — NOT the build flag
      // `--headless`, which the binary does not parse (it shipped that once).
      assert(
        flags.includes("--client=server-only"),
        `unit does not put the binary in server-only mode: ${exec}`,
      );

      // The unit for the `server` target carries `--expose`, and an exposed
      // app refuses plaintext: it generates a self-signed cert and serves
      // HTTPS. Probe it the way the target is actually launched — which also
      // proves the unit's own flags produce a reachable server, not just a
      // running process.
      const { health } = await bootFromForeignCwd(findBinary(dir), flags, {
        tls: flags.includes("--expose"),
      });
      assert(health.length > 0, "unit flags produced a non-serving process");
    } finally {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    }
  },
});

// ── 3. the CLI target ships a runnable binary ────────────────────────────────

Deno.test({
  name: "artifact: `cli` binary runs from a foreign cwd",
  ignore: !GATE,
  fn: async () => {
    const dir = await makeApp("counter", "build-e2e-");
    try {
      const r = await buildFlags(dir, "--compile", "--cli");
      assertEquals(r.code, 0, `cli build failed:\n${r.out}\n${r.err}`);

      const bin = findBinary(dir);
      await Deno.chmod(bin, 0o755);
      const runCwd = await Deno.makeTempDir({ prefix: "foreign-cwd-" });
      try {
        // --help is the one CLI path guaranteed to terminate; it proves the
        // binary loads its whole module graph (a missing include crashes here).
        const p = await new Deno.Command(bin, {
          // A compiled binary resolves its home as `~/.<appId>` unless this is set.
          env: { AIO_APPS_DIR: join(dir, ".aio-home") },
          args: ["--help"],
          cwd: runCwd,
          stdout: "piped",
          stderr: "piped",
        }).output();
        const out = new TextDecoder().decode(p.stdout) +
          new TextDecoder().decode(p.stderr);
        assertEquals(p.code, 0, `cli binary failed to run:\n${out}`);
        assertStringIncludes(
          out,
          "Usage:",
          "the cli binary must print its own help, not merely some output",
        );
      } finally {
        await Deno.remove(runCwd, { recursive: true }).catch(() => {});
      }
    } finally {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    }
  },
});

// ── 4. data assets (.wasm) survive the REAL pipeline into a running binary ────
// The reported bug: an app compiled fine, the AppImage shipped, and at runtime
// it reported "wasm not available" — `deno compile` can't see files read via
// `new URL(…, import.meta.url)`. tests/build.test.ts covers the discovery
// (assetIncludes) and the argv (compileArgs) in isolation; this proves the
// whole chain end to end — scaffolded app → `deno task compile` → binary run
// from elsewhere → the WASM actually instantiates.

Deno.test({
  name:
    "artifact: a .wasm asset is embedded by `deno task compile` and loads " +
    "at runtime (foreign cwd)",
  ignore: !GATE,
  fn: async () => {
    const dir = await makeApp("counter", "build-e2e-wasm-");
    try {
      // A minimal valid module: magic ("\0asm") + version 1.
      await Deno.writeFile(
        join(dir, "src", "probe.wasm"),
        new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]),
      );
      // Load it during boot, the way an app would, and report on the health
      // surface via stdout so the assertion doesn't need app plumbing.
      const app = await Deno.readTextFile(join(dir, "src", "app.ts"));
      await Deno.writeTextFile(
        join(dir, "src", "app.ts"),
        `const _wasmBytes = await Deno.readFile(\n` +
          `  new URL("./probe.wasm", import.meta.url),\n` +
          `);\n` +
          `await WebAssembly.compile(_wasmBytes);\n` +
          `console.log("WASM_OK");\n` + app,
      );

      const r = await task(dir, "compile");
      assertEquals(r.code, 0, `compile failed:\n${r.out}\n${r.err}`);
      // The build must SAY it embedded the asset — silence here means the
      // discovery step regressed even if a stale binary still works.
      assertStringIncludes(r.out + r.err, "probe.wasm");

      // `compile` is the fleet pipeline narrowed to the default target: the
      // binary lands in dist/ (flat), beside manifest.json.
      const distFiles = [...Deno.readDirSync(join(dir, "dist"))]
        .filter((e) => e.isFile && isPlacedBinary(e.name))
        .map((e) => e.name);
      assertEquals(
        distFiles.length,
        1,
        `expected exactly one compiled binary in dist/, got: ${
          distFiles.join(", ") || "none"
        }`,
      );
      const bin = join(dir, "dist", distFiles[0]!);
      await Deno.chmod(bin, 0o755);
      const runCwd = await Deno.makeTempDir({ prefix: "foreign-cwd-" });
      const port = freePort();
      const { proc, log } = spawn(
        bin,
        ["--client=browser", `--port=${port}`],
        runCwd,
      );
      try {
        await waitForHttp(`http://127.0.0.1:${port}/__aio/health`, 45_000)
          .catch((e) => {
            throw new Error(`${e}\n--- artifact log ---\n${log()}`);
          });
        // Without the asset embedded this is a NotFound crash, not a warning.
        assertStringIncludes(
          log(),
          "WASM_OK",
          "the .wasm did not load inside the compiled binary",
        );
      } finally {
        await kill(proc);
        await Deno.remove(runCwd, { recursive: true }).catch(() => {});
      }
    } finally {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    }
  },
});

// ── 5. the fleet build: dist/ + manifest describe REAL, working artifacts ─────

Deno.test({
  name:
    "fleet: `deno task build` assembles dist/ + an accurate manifest, and " +
    "the artifacts boot",
  ignore: !GATE,
  fn: async () => {
    const dir = await makeApp("counter", "build-e2e-fleet-");
    try {
      const r = await task(dir, "build", "--targets=browser,cli");
      assertEquals(r.code, 0, `fleet build failed:\n${r.out}\n${r.err}`);

      const dist = join(dir, "dist");
      const manifest = JSON.parse(
        await Deno.readTextFile(join(dist, "manifest.json")),
      ) as {
        targets: Array<{
          target: string;
          ok: boolean;
          error?: string;
          artifacts: Array<{ file: string; bytes: number }>;
        }>;
      };

      assertEquals(
        manifest.targets.map((t) => t.target).sort(),
        ["browser", "cli"],
        "manifest must list exactly the requested targets",
      );

      // Every manifest entry must be a real file of the stated size — a
      // manifest that describes artifacts that aren't there is worse than none.
      for (const t of manifest.targets) {
        assert(t.ok, `${t.target} failed: ${t.error ?? "unknown"}`);
        assert(t.artifacts.length > 0, `${t.target} recorded no artifact`);
        for (const a of t.artifacts) {
          const st = await Deno.stat(join(dist, a.file));
          assert(st.isFile, `${t.target}: ${a.file} missing from dist/`);
          assertEquals(st.size, a.bytes, `${t.target}: manifest size is stale`);
        }
      }

      // Collisions are disambiguated, never overwritten: distinct files.
      const files = manifest.targets.flatMap((t) =>
        t.artifacts.map((a) => a.file)
      );
      assertEquals(new Set(files).size, files.length, "artifacts collided");

      // The build cleans up after itself: no artifacts stranded in the project
      // root, no staging dir left behind.
      const stray = rootFiles(dir).filter((n) => !n.includes("."));
      assertEquals(stray, [], `artifacts left in the project root: ${stray}`);
      const aioDir = join(dir, ".aio");
      const staging = await Array.fromAsync(Deno.readDir(aioDir))
        .catch(() => [] as Deno.DirEntry[]);
      for (const e of staging) {
        assert(
          !e.name.startsWith("build-staging-"),
          `staging dir not cleaned: ${e.name}`,
        );
      }
      // `.aio/build/` is the OTHER kind of scratch and is deliberately kept:
      // the AppImage `AppDir` and the generated Gradle project used to live in
      // `dist/`, where `dist/AppDir/` held a whole copied Electron runtime and
      // was never removed. They moved here so `dist/` is exactly the release —
      // and they are KEPT rather than deleted so Gradle's incremental state
      // survives, which is why flattening `dist/` costs no build time.
      const distEntries = [...Deno.readDirSync(dist)];
      assertEquals(
        distEntries.filter((e) => e.isDirectory && e.name !== "ios").map((e) =>
          e.name
        ),
        [],
        "dist/ must hold the release and nothing else — no staging directories",
      );

      // …and the fleet's server artifact genuinely runs.
      const browser = manifest.targets.find((t) => t.target === "browser")!;
      const { body, health } = await bootFromForeignCwd(
        join(dist, browser.artifacts[0]!.file),
        ["--client=browser"],
      );
      assert(health.length > 0, "fleet artifact did not serve health");
      assertServesApp(body);
    } finally {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    }
  },
});

// ── 6. AppImage packaging — DUAL MODE ────────────────────────────────────────
// The FUSE fix (appimageEnv) is unit-asserted in build.test.ts; here we prove
// the packaged AppImage is COMPLETE. Its payload is inspected by extraction
// rather than execution because Electron needs a display — extraction still
// catches the failure that shipped (assets missing from the image).

// The download a Windows user double-clicks showed Windows' blank default
// icon, and the app inside it a generated letter — for an app that ships the
// 1024 px icon.png every other target uses. Both now wear that picture.
Deno.test({
  name:
    "artifact: electron for Windows — a 1024 px icon.png is the icon of the " +
    "one-click exe and of the app's exe (AIO_BUILD_ELECTRON=1)",
  ignore: !GATE || !ELECTRON,
  fn: async () => {
    const dir = await makeApp("counter", "build-e2e-electron-win-icon-");
    try {
      // Four quadrants — red, green, blue, transparent — so a wrong picture,
      // a flipped one and a lost alpha channel each read differently.
      const N = 1024;
      const px = new Uint8Array(N * N * 4);
      const colours = [[255, 0, 0, 255], [0, 255, 0, 255], [0, 0, 255, 255]];
      for (let y = 0; y < N; y++) {
        for (let x = 0; x < N; x++) {
          const c = colours[(x < N / 2 ? 0 : 1) + (y < N / 2 ? 0 : 2)];
          if (c) px.set(c, (y * N + x) * 4);
        }
      }
      const iconPng = await pngFromRgba(px, N);
      await Deno.writeFile(join(dir, "src", "icon.png"), iconPng);
      const want = await icoFromLargePng(iconPng);
      assert(typeof want !== "string", `the icon was not cut: ${want}`);
      const want256 = boxDownscale(px, N, N, 256);

      const r = await task(
        dir,
        "build",
        "--targets=electron",
        "--platforms=windows",
      );
      assertEquals(r.code, 0, `windows build failed:\n${r.out}\n${r.err}`);
      const said = r.out + r.err;
      assert(!said.includes("monogram"), `the icon.png was refused:\n${said}`);
      assert(!said.includes("has no icon of its own"), said);

      const dist = join(dir, "dist");
      const exeName = [...Deno.readDirSync(dist)].map((e) => e.name)
        .find((n) => n.endsWith(".exe"));
      assert(exeName, "no one-click .exe in dist/");
      const exe = join(dist, exeName);
      const trailer = await readSfxTrailerOfFile(exe);
      assert(trailer, "the one-click exe has no SFX trailer");
      const bytes = await Deno.readFile(exe);

      // The one-click exe: exactly one icon group, holding the cut icon.
      assertEquals(
        peIconMismatch(bytes.subarray(0, trailer.payloadOffset), want),
        null,
      );

      // The app's exe inside it. `deno compile` re-cuts the .ico into its own
      // sizes, so its 256 px image is compared as pixels.
      assertEquals(trailer.header.format, "tar.zstd");
      let inner: Uint8Array | null = null;
      for await (
        const entry of ReadableStream.from([
          new Uint8Array(zlib.zstdDecompressSync(
            bytes.subarray(
              trailer.payloadOffset,
              trailer.payloadOffset + trailer.payloadLength,
            ),
          )),
        ]).pipeThrough(new UntarStream())
      ) {
        if (entry.path === `${trailer.header.binary}.exe` && entry.readable) {
          inner = new Uint8Array(
            await new Response(entry.readable).arrayBuffer(),
          );
        } else await entry.readable?.cancel();
      }
      assert(inner, "the payload holds no app exe");
      const innerIcon = peIcon(inner);
      assertEquals(innerIcon?.groups, 1, "the app's exe: one icon group");
      const images = icoImages(innerIcon!.ico!);
      assert(typeof images !== "string", String(images));
      const big = images.find((i) => i.entry[0] === 0);
      assert(big, "the app's exe has no 256 px icon image");
      const got = await decodePng(big.data);
      assert(typeof got !== "string", `the app's 256 px image: ${got}`);
      assertEquals([got.w, got.h], [256, 256]);
      let worst = 0;
      for (let i = 0; i < want256.length; i++) {
        worst = Math.max(worst, Math.abs(got.rgba[i]! - want256[i]!));
      }
      assert(worst <= 2, `the app's exe icon is off by ${worst} of 255`);
    } finally {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    }
  },
});

Deno.test({
  name: "artifact: `electron` packages a complete AppImage, and its window " +
    "mounts the App over aio:// (AIO_BUILD_ELECTRON=1)",
  ignore: !GATE || !ELECTRON,
  fn: async () => {
    const dir = await makeApp("counter", "build-e2e-electron-");
    try {
      // The COMPLETE package: Electron inside. `am create` writes "online"
      // (Electron fetched at first start, tests/updates-shared-electron-e2e).
      const cfgPath = join(dir, "deno.json");
      const cfg = JSON.parse(await Deno.readTextFile(cfgPath));
      cfg.build = { ...cfg.build, electronRuntime: "offline" };
      await Deno.writeTextFile(cfgPath, JSON.stringify(cfg, null, 2));
      const r = await buildFlags(dir, "--compile", "--electron");
      assertEquals(r.code, 0, `electron build failed:\n${r.out}\n${r.err}`);

      // In `dist/`, like every other placed artifact — this looked in the
      // project ROOT, which was true of the pre-alpha52 single-target builder
      // and of nothing since: `build.ts --compile --electron` resolves its
      // target and runs the FLEET, which places `<name>-<version>-<arch>-
      // electron.AppImage` in dist/. The binary lookup beside this one
      // (`placedBinary`) was moved when that changed and the AppImage lookup
      // was not, so this gate asserted "no AppImage produced" about a build
      // that had just produced one.
      const distDir = join(dir, "dist");
      const image = [...Deno.readDirSync(distDir)]
        .filter((e) => e.isFile)
        .map((e) => e.name)
        .find((n) => n.toLowerCase().endsWith(".appimage"));
      assert(
        image,
        `no AppImage in dist/ — it holds: ${
          [...Deno.readDirSync(distDir)].map((e) => e.name).join(", ") ||
          "(nothing)"
        }`,
      );
      const imagePath = join(distDir, image);
      await Deno.chmod(imagePath, 0o755);

      // Extract (never mounts → works on FUSE-less hosts, same reason the build
      // itself sets APPIMAGE_EXTRACT_AND_RUN).
      const outDir = await Deno.makeTempDir({ prefix: "appimage-extract-" });
      const x = await new Deno.Command(imagePath, {
        // A compiled binary resolves its home as `~/.<appId>` unless this is set.
        env: { AIO_APPS_DIR: join(dir, ".aio-home") },
        args: ["--appimage-extract"],
        cwd: outDir,
        stdout: "null",
        stderr: "piped",
      }).output();
      assertEquals(
        x.code,
        0,
        `--appimage-extract failed:\n${new TextDecoder().decode(x.stderr)}`,
      );

      const squash = join(outDir, "squashfs-root");
      const present = [...Deno.readDirSync(squash)].map((e) => e.name);
      assert(present.includes("AppRun"), "AppImage has no AppRun");
      // `-p`: a non-interactive bash sources `$BASH_ENV` first, and a script
      // there that exits ended every launch before the app ran (measured).
      assertEquals(
        (await Deno.readTextFile(join(squash, "AppRun"))).split("\n")[0],
        "#!/bin/bash -p",
      );
      assert(
        present.some((n) => n.endsWith(".desktop")),
        "AppImage has no .desktop entry",
      );
      // The Electron runtime and the app's browser bundle must both be inside —
      // an AppImage missing either starts and then shows nothing.
      assert(
        (await Deno.stat(join(squash, "electron", "electron"))).isFile,
        "Electron runtime missing from the AppImage",
      );
      // Fused: it cannot be started as plain Node, with NODE_OPTIONS code, or
      // under a debugger (electron-fuses.ts; the real-binary proof is in
      // electron-fuses.test.ts).
      assert(
        fusesAreOff(await Deno.readFile(join(squash, "electron", "electron"))),
        "the AppImage ships Electron with its fuses on",
      );
      assert(
        (await Deno.stat(join(squash, "dist", "app.js"))).size > 0,
        "dist/app.js missing from the AppImage",
      );
      await Deno.remove(outDir, { recursive: true }).catch(() => {});

      // ── and it PAINTS: the window over aio:// mounts the App ──────────────
      // A complete AppImage that starts, serves, logs `errors=0` and shows a
      // blank window is the field report this phase exists for. Nothing but
      // running the artifact exercises `aio://` (the privileged scheme, the
      // preload bridge as the only transport, dist/ served by the main
      // process): `deno task dev` takes it only when zero-port, and no unit
      // test can. The proof is the renderer's own mount line, forwarded
      // through the shell to the framework log — so this also proves the
      // renderer→log pipe, the one that carries a thrown `ReferenceError`.
      const display = await displayFor();
      if (!display) {
        console.warn(
          "\n  ⚠ electron AppImage RUN phase skipped: no DISPLAY/WAYLAND_DISPLAY " +
            "and no xvfb-run on PATH — the aio:// window path was NOT exercised " +
            "(install xvfb, or run on a desktop).\n",
        );
        return;
      }
      await runAppImageAndAssertMounted(imagePath, display);
    } finally {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    }
  },
});

/** How to put a window somewhere: the suite's contained display, else the
 *  real one, else a virtual one. */
async function displayFor(): Promise<
  { wrap: string[]; env: Record<string, string> } | null
> {
  // `testDisplayEnv` first, as every other real-window test: with `$DISPLAY`
  // taken as-is the packaged window opened on the developer's own desktop and
  // took focus (measured — `deno task test:electron` on a workstation).
  const contained = testDisplayEnv();
  if (contained["DISPLAY"]) return { wrap: [], env: contained };
  const real = Deno.env.get("DISPLAY") || Deno.env.get("WAYLAND_DISPLAY");
  if (real) return { wrap: [], env: {} };
  const which = await new Deno.Command("sh", {
    args: ["-c", "command -v xvfb-run"],
    stdout: "null",
    stderr: "null",
  }).output().catch(() => ({ code: 1 }));
  return which.code === 0
    ? { wrap: ["xvfb-run", "-a", "-s", "-screen 0 1280x800x24"], env: {} }
    : null;
}

/** Launch the packaged app (electron client, NO port — the shipped shape), in
 *  its own home, and wait for the renderer's mount line in the FRAMEWORK log:
 *  on the process's stderr and in the app's log file on disk (what `am logs`
 *  reads). Any renderer ERROR line fails the run, with the log attached. */
async function runAppImageAndAssertMounted(
  imagePath: string,
  display: { wrap: string[]; env: Record<string, string> },
): Promise<void> {
  const home = await Deno.makeTempDir({ prefix: "appimage-home-" });
  const runCwd = await Deno.makeTempDir({ prefix: "foreign-cwd-" });
  const mountRe = new RegExp(
    `INFO\\s+renderer\\s+${MOUNT_LINE[0]}(\\d+)${
      MOUNT_LINE[1].replace(/[()]/g, "\\$&")
    }`,
  );
  // The window needs a display: the real one, or xvfb-run wrapping the launch.
  const cmd = display.wrap[0] ?? imagePath;
  const args = display.wrap.length
    ? [...display.wrap.slice(1), imagePath, "--client=electron"]
    : ["--client=electron"];
  const proc = new Deno.Command(cmd, {
    args,
    cwd: runCwd,
    env: childEnv({
      ...display.env,
      AIO_APPS_DIR: home,
      AIO_PARENT_PID: String(Deno.pid),
      // Never mount FUSE in CI; the build sets the same for itself.
      APPIMAGE_EXTRACT_AND_RUN: "1",
      // Keep the sandbox helper question out of this test's verdict.
      TMPDIR: home,
      // The window's profile lands under the config home: keep it out of the
      // developer's real ~/.config.
      XDG_CONFIG_HOME: join(home, ".config"),
    }),
    stdout: "piped",
    stderr: "piped",
  }).spawn();
  let out = "";
  const drain = async (s: ReadableStream<Uint8Array>) => {
    for await (const c of s) out += new TextDecoder().decode(c);
  };
  drain(proc.stdout).catch(() => {});
  drain(proc.stderr).catch(() => {});
  try {
    const m = await waitFor(() => mountRe.exec(out) ?? undefined, 90_000)
      .catch(() => {
        throw new Error(
          "the packaged window never reported a mounted UI (aio:// path):\n" +
            out.slice(-6000),
        );
      });
    assert(Number(m[1]) > 0, `mount line reports ${m[1]} elements:\n${out}`);
    const rendererErrors = out.split("\n").filter((l) =>
      /ERROR\s+renderer\s/.test(l)
    );
    assertEquals(
      rendererErrors,
      [],
      `the renderer reported errors:\n${rendererErrors.join("\n")}`,
    );
    // The same line in the app's log FILE — the pipe `am logs` reads.
    const logFile = await waitFor(() => {
      for (const e of Deno.readDirSync(home)) {
        const f = join(home, e.name, "logs", "app.log");
        try {
          const t = Deno.readTextFileSync(f);
          if (mountRe.test(t)) return f;
        } catch { /* not yet */ }
      }
      return undefined;
    }, 15_000).catch(() => {
      throw new Error(
        `mount line reached stderr but not the app log under ${home}`,
      );
    });
    assert(logFile, "app.log with the mount line");
  } finally {
    try {
      proc.kill("SIGTERM");
    } catch { /* already gone */ }
    await proc.status.catch(() => {});
    await Deno.remove(home, { recursive: true }).catch(() => {});
    await Deno.remove(runCwd, { recursive: true }).catch(() => {});
  }
}

// Always-on guard so this file is never a silent no-op: the electron target
// must stay wired to the AppImage packager.
Deno.test("build-e2e: the electron target is wired to AppImage packaging", async () => {
  const src = await Deno.readTextFile(
    join(import.meta.dirname ?? ".", "..", "src", "build", "build-electron.ts"),
  );
  assertStringIncludes(src, "ensureAppimagetool");
  // The pinned runtime, never the rolling one appimagetool would fetch.
  assertStringIncludes(src, "ensureAppimageRuntime(");
  assertStringIncludes(src, "runAppimagetool(");
});

// ── worker cells survive compilation ─────────────────────────────────────────
// `worker: true` runs a cell's methods on their own Deno worker, and the worker
// boots by RE-IMPORTING the app entry. That was believed impossible in a
// compiled binary — the pool's fallback still says "Compiled binaries don't
// support cell workers yet" — so the constraint went into the roadmap and was
// never re-checked. It is checkable: Deno embeds the entry in the binary, and
// the entry is exactly the module a cell worker needs.
//
// The property is ISOLATION, so the test measures it rather than trusting a log
// line: a method that blocks its thread for over a second must not stop the
// main isolate's timer from firing. In-isolate execution cannot pass this.
Deno.test({
  name:
    "artifact: a `worker: true` cell still runs off-isolate in a compiled binary",
  ignore: !GATE,
  fn: async () => {
    const dir = await makeApp("counter", "build-e2e-worker-");
    try {
      await Deno.writeTextFile(
        `${dir}/src/app.ts`,
        `import { aio, cell } from "aio";

export const heavy = cell("heavy", {
  worker: true,
  state: { runs: 0 },
  methods: {
    burn(s: { runs: number }, ms: number) {
      const end = performance.now() + ms;
      while (performance.now() < end) { /* busy */ }
      s.runs++;
      return "burned";
    },
  },
});

const app = await aio.run({
  appId: "worker-compiled-probe",
  client: "server-only",
  persist: false,
});
let ticks = 0;
const t = setInterval(() => ticks++, 20);
await heavy.burn(1200);
clearInterval(t);
// >20 ticks means the main isolate kept running while the cell burned.
console.log("PROBE ticks=" + ticks + " runs=" + heavy.runs);
await app.close();
Deno.exit(0);
`,
      );

      const r = await buildFlags(dir, "--compile", "--cli");
      assertEquals(r.code, 0, `cli build failed:\n${r.out}\n${r.err}`);
      const bin = findBinary(dir);
      await Deno.chmod(bin, 0o755);

      const runCwd = await Deno.makeTempDir({ prefix: "foreign-cwd-" });
      try {
        const p = await new Deno.Command(bin, {
          // A compiled binary resolves its home as `~/.<appId>` unless this is set.
          env: { AIO_APPS_DIR: join(dir, ".aio-home") },
          args: ["--client=server-only"],
          cwd: runCwd,
          stdout: "piped",
          stderr: "piped",
        }).output();
        const out = new TextDecoder().decode(p.stdout) +
          new TextDecoder().decode(p.stderr);
        const m = out.match(/PROBE ticks=(\d+) runs=(\d+)/);
        assert(m, `probe never reported:\n${out}`);
        assertEquals(m[2], "1", "the worker cell committed its state home");
        assert(
          Number(m[1]) > 20,
          `main isolate stalled during the burn (${m[1]} ticks) — the cell ` +
            `ran in-isolate:\n${out}`,
        );
        assert(
          !out.includes("cannot host worker cells"),
          `the pool refused to host the worker:\n${out}`,
        );
      } finally {
        await Deno.remove(runCwd, { recursive: true }).catch(() => {});
      }
    } finally {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    }
  },
});

// ── the compiled binary can still read its own deno.json ─────────────────────
// `resolveTitle` reads deno.json from the cwd, inside a catch-all `try` that
// turns ANY failure into the "AIO App" fallback — a title that silently
// degrades looks identical to a deno.json with no `title` field, so nothing
// about it would ever be noticed.
//
// This started as a regression test for a suspected compiled-binary failure
// (`resolveTitle` used to reach for `join` via `await import("@std/path")`, a
// bare specifier `deno compile` cannot trace). The suspicion was WRONG, and
// this test is what proved it: the binary resolves that import fine, because
// @std/path is in the graph via other static imports. It earns its place
// anyway — the swallowing catch is real, and this is the only check that the
// title survives compilation at all. Run the binary WHERE ITS deno.json IS,
// which is what a user compiling in their own project does, and read the title
// off the page it serves.
Deno.test({
  name: "artifact: a compiled binary reads `title` from deno.json beside it",
  ignore: !GATE,
  fn: async () => {
    const dir = await makeApp("counter", "build-e2e-title-");
    try {
      const declared = JSON.parse(
        await Deno.readTextFile(`${dir}/deno.json`),
      ).title as string;
      assert(declared, "the scaffold declares a title");

      const r = await buildFlags(dir, "--compile");
      assertEquals(r.code, 0, `browser build failed:\n${r.out}\n${r.err}`);
      const bin = findBinary(dir);
      await Deno.chmod(bin, 0o755);

      const port = freePort();
      // cwd is the APP dir — the case a foreign-cwd boot cannot cover, since
      // there is no deno.json there to read at all.
      const { proc, log } = spawn(bin, [`--port=${port}`], dir);
      try {
        const body = await waitForHttp(`http://127.0.0.1:${port}/`, 45_000)
          .catch((e) => {
            throw new Error(`${e}\n--- artifact log ---\n${log()}`);
          });
        const title = body.match(/<title>([^<]*)<\/title>/)?.[1];
        assertEquals(
          title,
          declared,
          `served title should come from deno.json, not the fallback:\n${log()}`,
        );
      } finally {
        await kill(proc);
      }

      // The app's VERSION travelling inside the binary is proven
      // without a second boot of this same artifact, which would contend for
      // its singleton lock: `tests/build.test.ts` asserts deno.json is in the
      // compile includes, and `tests/app-version-identity.test.ts` asserts the
      // runtime resolves it from the entry module and never from the cwd.
    } finally {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    }
  },
});

// ── cross-platform: one machine, one command, every OS ────────────────────
//
// The failure mode a unit test cannot catch is a build that SUCCEEDS while
// emitting the host's binary under a foreign platform's name. Only the file's
// own format can settle it, so this reads the artifact's magic bytes: a PE
// executable starts "MZ" and carries a "PE\0\0" header; an ELF starts \x7fELF;
// a Mach-O has its own magic. A mislabeled host binary fails here.
Deno.test({
  name: "artifact: `deno task build` cross-compiles a real foreign binary",
  ignore: !GATE,
  fn: async () => {
    const dir = await makeApp("counter", "build-e2e-xplat-");
    try {
      const { hostPlatform } = await import("../src/build/platforms.ts");
      // Pick a platform that is definitely NOT this machine.
      const foreign = hostPlatform() === "windows" ? "linux" : "windows";
      const r = await task(
        dir,
        "build",
        "--targets=cli",
        // macOS is always in the set: its Mach-O magic is the third format
        // this test claims to settle, and nothing in the repo had ever
        // compiled for darwin — the platform table was unit-tested, the
        // artifact never produced. `--platforms=macos` was offered in help
        // and docs on the strength of a lookup table.
        `--platforms=host,${foreign},macos-arm64`,
      );
      assertEquals(r.code, 0, `cross build failed:\n${r.out}\n${r.err}`);

      const dist = join(dir, "dist");
      const manifest = JSON.parse(
        await Deno.readTextFile(join(dist, "manifest.json")),
      ) as {
        builtOn: string;
        platforms: string[];
        targets: Array<{
          target: string;
          platform: string;
          host: boolean;
          triple: string | null;
          ok: boolean;
          artifacts: Array<{ file: string; bytes: number }>;
        }>;
      };

      assertEquals(manifest.builtOn, hostPlatform(), "manifest names the host");
      assertEquals(
        manifest.targets.map((t) => t.platform).sort(),
        [foreign, hostPlatform(), "macos-arm64"].sort(),
        "one entry per platform",
      );

      for (const platform of [foreign, "macos-arm64"]) {
        const cross = manifest.targets.find((t) => t.platform === platform)!;
        assertEquals(cross.ok, true, `${platform} built`);
        assertEquals(
          cross.host,
          false,
          `${platform} is flagged as NOT runnable here`,
        );
        assert(cross.triple, `${platform} records the triple it was built for`);
        const file = cross.artifacts[0]?.file;
        assert(file, `the ${platform} cross build produced an artifact`);
        assert(
          file!.includes(platform),
          `a cross artifact must name its platform: ${file}`,
        );

        // The decisive check: the bytes are the FOREIGN platform's format.
        const bytes = await Deno.readFile(join(dist, file!));
        if (platform === "windows") {
          assertEquals([bytes[0], bytes[1]], [0x4d, 0x5a], "PE files start MZ");
          const peOff = new DataView(bytes.buffer).getUint32(0x3c, true);
          assertEquals(
            [
              bytes[peOff],
              bytes[peOff + 1],
              bytes[peOff + 2],
              bytes[peOff + 3],
            ],
            [0x50, 0x45, 0x00, 0x00],
            "…and carry a PE\\0\\0 header — this is not a renamed host binary",
          );
        } else if (platform === "macos-arm64") {
          // Measured on a real cross build, not recalled: MH_MAGIC_64 stored
          // little-endian, then cputype CPU_TYPE_ARM64 (0x0100000C). An x86_64
          // Mach-O carries 0x01000007 there, so this also refuses a Mach-O
          // built for the wrong ARCH — which a magic-only check would pass.
          assertEquals(
            [bytes[0], bytes[1], bytes[2], bytes[3]],
            [0xcf, 0xfa, 0xed, 0xfe],
            "Mach-O 64-bit magic — this is not a renamed host binary",
          );
          assertEquals(
            [bytes[4], bytes[5], bytes[6], bytes[7]],
            [0x0c, 0x00, 0x00, 0x01],
            "…and its cputype is arm64, not the x86_64 Mac target",
          );
        } else {
          assertEquals(
            [bytes[0], bytes[1], bytes[2], bytes[3]],
            [0x7f, 0x45, 0x4c, 0x46],
            "ELF magic — this is not a renamed host binary",
          );
        }
      }

      // The host artifact is still the bare name, and still runs.
      const hostEntry = manifest.targets.find((t) => t.host)!;
      const hostFile = hostEntry.artifacts[0]!.file;
      assert(
        !hostFile.includes(foreign),
        "the host artifact keeps its plain name",
      );
      const bin = join(dist, hostFile);
      await Deno.chmod(bin, 0o755);
      const run = await new Deno.Command(bin, {
        // A compiled binary resolves its home as `~/.<appId>` unless this is set.
        env: { AIO_APPS_DIR: join(dir, ".aio-home") },
        args: ["--help"],
        stdout: "piped",
        stderr: "piped",
      }).output();
      assertStringIncludes(
        new TextDecoder().decode(run.stdout) +
          new TextDecoder().decode(run.stderr),
        "aio",
        "the host binary still boots",
      );
    } finally {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    }
  },
});

Deno.test({
  name: "artifact: a platform that cannot cross-compile is refused, not faked",
  ignore: !GATE,
  fn: async () => {
    const dir = await makeApp("counter", "build-e2e-xplat-skip-");
    try {
      const { hostPlatform } = await import("../src/build/platforms.ts");
      // Electron cross-builds to Windows/macOS from any host now (the runtime
      // is a download — see platforms.ts), so "another OS" is no longer the
      // refused case. The refusal that REMAINS is a tool constraint: a Linux
      // Electron package is an AppImage, and appimagetool is a native binary
      // for the arch it assembles — so a Linux host is refused the OTHER
      // Linux arch, and a non-Linux host is refused Linux entirely.
      const host = hostPlatform();
      const foreign = host === "linux"
        ? "linux-arm64"
        : host === "linux-arm64"
        ? "linux"
        : "linux";
      const r = await task(
        dir,
        "build",
        "--targets=electron",
        `--platforms=${foreign}`,
      );
      assertStringIncludes(
        r.out + r.err,
        "skipped",
        "the refusal is reported, not silent",
      );
      const leaked = [...Deno.readDirSync(dir)].some((e) =>
        e.name.includes(foreign)
      );
      assertEquals(leaked, false, "no artifact wearing the foreign platform");
    } finally {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    }
  },
});

// ── a cross build is the same on every run ──────────────────────────────────
//
// The first cross build of a project installs the target's platform packages
// (`@esbuild/win32-x64` on a Linux host). Every build after it found that
// package on disk, held its link aside — and `deno compile` wrote the link
// again and followed it: each Windows and macOS binary after the first
// carried 10 MB of esbuild. One build can never show it.
//
// The app has a native dependency (`@node-rs/crc32`: one optional package per
// system) because that is where "what is installed" and "what the target
// needs" part ways: the host's `.node` is on disk, the target's is not, and a
// later build finds whatever the earlier ones installed. The binary must hold
// the target's native and no other, and the same list on every build.
Deno.test({
  name:
    "artifact: a cross build carries the target's native package only, and the SECOND build carries what the first did",
  ignore: !GATE,
  fn: async () => {
    const dir = await makeApp("counter", "build-e2e-xplat-twice-");
    try {
      const { hostPlatform, npmSystemOf, PLATFORMS } = await import(
        "../src/build/platforms.ts"
      );
      const cfgPath = join(dir, "deno.json");
      const cfg = JSON.parse(await Deno.readTextFile(cfgPath));
      const aioHappyDom = String(
        JSON.parse(await Deno.readTextFile(join(REPO_ROOT, "deno.json")))
          .imports["happy-dom"],
      ).split("@").at(-1)!;
      cfg.imports = {
        ...(cfg.imports ?? {}),
        "@node-rs/crc32": "npm:@node-rs/crc32@1.10.6",
        // NOT the version aio pins for itself: a compile that reached aio's
        // pin (a minified computed import did) installed it beside this one,
        // mid-compile — after what stays out of the binary was decided.
        "happy-dom": `npm:happy-dom@${
          aioHappyDom === "20.14.6" ? "20.14.5" : "20.14.6"
        }`,
      };
      await Deno.writeTextFile(cfgPath, JSON.stringify(cfg, null, 2));
      // Loaded and CALLED at start: a binary without its native never serves.
      const entry = join(dir, "src", "app.ts");
      await Deno.writeTextFile(
        entry,
        `import { crc32 } from "@node-rs/crc32";\n` +
          `if (crc32("hello") !== 907060870) throw new Error("crc32");\n` +
          await Deno.readTextFile(entry),
      );

      const foreign = hostPlatform() === "windows" ? "linux" : "windows";
      const built = async (platform: string, nth: string) => {
        const r = await task(
          dir,
          "build",
          "--targets=browser",
          `--platforms=${platform}`,
        );
        assertEquals(r.code, 0, `${nth} build failed:\n${r.out}\n${r.err}`);
        const manifest = JSON.parse(
          await Deno.readTextFile(join(dir, "dist", "manifest.json")),
        ) as {
          version: string;
          targets: Array<{ artifacts: Array<{ file: string }> }>;
        };
        const bin = join(dir, "dist", manifest.targets[0]!.artifacts[0]!.file);
        // A build writes its outputs and NOTHING the project tracks: the lock
        // is the bytes it was, whatever was installed for the target.
        assertEquals(
          await Deno.readTextFile(join(dir, "deno.lock")),
          lock,
          `the ${nth} ${platform} build rewrote the project's deno.lock`,
        );
        assertEquals(
          await scanArtifactForBuildTools(bin),
          [],
          `the ${nth} ${platform} build embeds a build tool`,
        );
        assertEquals(
          await scanArtifactForForeignPackages(
            bin,
            npmSystemOf(PLATFORMS[platform]!),
          ),
          [],
          `the ${nth} ${platform} build embeds another system's package`,
        );
        const noise = r.out + r.err;
        for (const said of ["still embeds", "built for another system"]) {
          assertEquals(noise.includes(said), false, `${nth} build:\n${noise}`);
        }
        const files = await embeddedFilesOf(bin);
        // What the trim holds aside for the compile is not in the FINISHED
        // binary either: the rules were asserted on disk during the window,
        // never on the artifact a user downloads.
        assertEquals(
          files.filter((f) =>
            f.includes("node_modules/") &&
            isTrimmedFile(f.slice(f.lastIndexOf("/") + 1))
          ).slice(0, 10),
          [],
          `the ${nth} ${platform} build embeds source maps or package docs:\n${noise}`,
        );
        return {
          bin,
          files,
          out: noise,
          version: manifest.version,
          natives: files.filter((f) => f.endsWith(".node")),
        };
      };
      // The project as a first `deno task dev` leaves it: its lock complete,
      // the HOST's packages installed.
      const warm = await new Deno.Command("deno", {
        args: ["cache", "src/app.ts"],
        cwd: dir,
        stdout: "piped",
        stderr: "piped",
      }).output();
      assertEquals(warm.code, 0, new TextDecoder().decode(warm.stderr));
      const lock = await Deno.readTextFile(join(dir, "deno.lock"));
      const hostNative = () =>
        [...Deno.readDirSync(join(dir, "node_modules", ".deno"))]
          .map((e) => e.name).filter((n) => n.includes("crc32-")).sort();
      const installed = hostNative();
      assert(installed.length > 0, "the host's native package is installed");
      const first = await built(foreign, "first");
      // No repository yet: the version says so, and the lock did not move.
      assertMatch(first.version, /-nogit\.[0-9a-f]{8}$/);
      // The host's packages are still there — the target's were ADDED.
      assertEquals(
        hostNative().filter((n) => installed.includes(n)),
        installed,
      );
      // From here on, a clean checkout with one commit: every build must
      // leave it clean, or the next one is `-dirty` and cannot be published.
      const git = async (...args: string[]) => {
        const r = await new Deno.Command("git", {
          args: ["-c", "user.name=t", "-c", "user.email=t@e.x", ...args],
          cwd: dir,
          stdout: "piped",
          stderr: "piped",
        }).output();
        assertEquals(r.code, 0, new TextDecoder().decode(r.stderr));
        return new TextDecoder().decode(r.stdout);
      };
      await git("init", "-q", "-b", "main");
      await git("add", "-A");
      await git("commit", "-q", "-m", "app");
      const clean = async (after: string) =>
        assertEquals(
          await git("status", "--porcelain"),
          "",
          `the tree is dirty after the ${after} build`,
        );
      await clean("first");
      assertEquals(first.natives.length, 1, first.natives.join("\n"));
      assertStringIncludes(
        first.natives[0]!,
        foreign === "windows" ? "win32-x64" : "linux-x64-gnu",
      );
      // aio's own happy-dom is never reached: build.minify folded aio's
      // computed `import(spec)` into `import("happy-dom")`, the compile
      // installed aio's pin and embedded all 13 MB of it. Nothing is
      // installed late, and no binary carries any happy-dom.
      assertEquals(first.out.includes("Compiling once more"), false);
      assertEquals(
        first.files.filter((f) => f.includes("happy-dom")),
        [],
        "the first build embeds the dev-only package the compile installed",
      );
      const second = await built(foreign, "second");
      assertEquals(second.out.includes("Compiling once more"), false);
      assertEquals(second.files, first.files);
      await clean("second");
      assertMatch(second.version, /^\d+\.\d+\.\d+$/, "publishable");

      // The host build after them: its own native only, and it LOADS it.
      const host = await built(hostPlatform(), "host");
      await clean("host");
      assertEquals(host.version, second.version);
      assertEquals(host.natives.length, 1, host.natives.join("\n"));
      // Not even a link to the one the earlier builds installed.
      const other = foreign === "windows" ? "win32" : "linux-x64";
      assertEquals(host.files.filter((f) => f.includes(`crc32-${other}`)), []);
      const { health } = await bootFromForeignCwd(host.bin, []);
      assertStringIncludes(health, "ok");
      // …and a cross build after the host one is still the first one's list.
      const third = await built(foreign, "third");
      assertEquals(third.files, first.files);
      await clean("third");
      assertEquals(third.version, second.version);
      // Nothing embedded is an empty directory left by the excludes.
      assertEquals(first.files.filter((f) => f.endsWith("/")), []);
      assertEquals(host.files.filter((f) => f.endsWith("/")), []);
    } finally {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    }
  },
});

// ── aio.restart(): a compiled binary comes back, on the same port, with its
// state intact. The dev-supervisor and refusal rows of the same matrix are
// in-process tests (tests/lifecycle-restart.test.ts); this is the row that
// only a real artifact can prove — a process re-executing ITSELF, waiting out
// its predecessor's lock, and serving again.
Deno.test({
  name:
    "artifact: aio.restart() from a cell method — the binary re-execs itself and serves again with state intact",
  ignore: !GATE,
  // aio-ok: the compiled binary re-execs ITSELF via aio.restart(); the successor is not a child the test can await
  sanitizeResources: false,
  sanitizeOps: false, // aio-ok: see above
  fn: async () => {
    const dir = await makeApp("counter", "build-e2e-restart-");
    const keep = await Deno.makeTempDir({ prefix: "restart-install-" });
    const home = await Deno.makeTempDir({ prefix: "restart-home-" });
    const bin = join(keep, "app");
    let proc: Deno.ChildProcess | null = null;
    try {
      // One method that asks the framework to restart the app. `aio.restart()`
      // is deferred, so a sync method can call it and return normally.
      const cell = await Deno.readTextFile(join(dir, "src", "cell.ts"));
      assertStringIncludes(cell, "reset(s)", "the scaffold changed shape");
      await Deno.writeTextFile(
        join(dir, "src", "cell.ts"),
        cell
          .replace(
            'import { cell } from "aio";',
            'import { aio, cell } from "aio";',
          )
          .replace(
            /(\s+)reset\(s\) \{/,
            `$1restart() {$1  void aio.restart();$1},$1reset(s) {`,
          ),
      );
      const built = await buildFlags(dir, "--compile");
      assertEquals(built.code, 0, `build failed:\n${built.err}`);
      await Deno.copyFile(findBinary(dir), bin);
      await Deno.chmod(bin, 0o755);

      const port = freePort();
      const health = async () =>
        (await (await fetch(`http://127.0.0.1:${port}/__aio/health`))
          .json()) as Record<string, unknown>;
      const send = async (type: string, settleMs: number) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
        let state: Record<string, Record<string, unknown>> = {};
        ws.addEventListener("message", (e) => {
          try {
            const f = JSON.parse(String(e.data));
            if (f?.t === "state" && f.d) state = f.d;
          } catch { /* not a JSON frame */ }
        });
        await new Promise<void>((res, rej) => {
          ws.addEventListener("open", () => res());
          ws.addEventListener("error", () => rej(new Error("ws failed")));
        });
        await new Promise((r) => setTimeout(r, 300));
        ws.send(JSON.stringify({ v: 2, t: "action", d: { type } }));
        await new Promise((r) => setTimeout(r, settleMs));
        ws.close();
        return state;
      };

      // The profile lives in a throwaway home, and the successor inherits it.
      // Put back, not deleted: the environment is the PROCESS's, and
      // `deno task test:build` runs the files after this one in it — they
      // lost the runner's sandbox and fell back to one of their own.
      const prevApps = Deno.env.get("AIO_APPS_DIR");
      Deno.env.set("AIO_APPS_DIR", home);
      const s = spawn(bin, [`--port=${port}`], keep);
      if (prevApps === undefined) Deno.env.delete("AIO_APPS_DIR");
      else Deno.env.set("AIO_APPS_DIR", prevApps);
      proc = s.proc;
      await waitForHttp(`http://127.0.0.1:${port}/__aio/health`, 60_000)
        .catch((e) => {
          throw new Error(`never served: ${e}\n--- log ---\n${s.log()}`);
        });
      await send("counter:increment", 800);
      const before = await send("counter:increment", 800);
      assertEquals(before.counter?.count, 2, JSON.stringify(before));
      const h1 = await health();
      const cells1 = h1.cells as Record<string, Record<string, unknown>>;
      assertEquals(cells1.counter?.lastAction, "counter:increment");

      // Ask the RUNNING binary to restart. The original process exits; the
      // successor is a different pid on the same port.
      await send("counter:restart", 1500);
      const exited = await Promise.race([
        proc.status.then(() => true),
        new Promise<boolean>((r) => setTimeout(() => r(false), 30_000)),
      ]);
      assert(
        exited,
        `the process never exited after aio.restart():\n${s.log()}`,
      );
      proc = null;

      let h2: Record<string, unknown> | null = null;
      for (let i = 0; i < 60 && !h2; i++) {
        await new Promise((r) => setTimeout(r, 1000));
        try {
          const h = await health();
          // A NEW process: the cell has run nothing yet in this one.
          const cells = h.cells as Record<string, Record<string, unknown>>;
          if (h.appId && cells?.counter && !cells.counter.lastAction) h2 = h;
        } catch { /* between processes */ }
      }
      assert(h2, `nothing served on :${port} after the restart\n${s.log()}`);
      assertStringIncludes(s.log(), "aio.restart(): compiled");

      // State intact: the two increments survived the restart.
      const after = await send("counter:increment", 800);
      assertEquals(
        after.counter?.count,
        3,
        `state did not survive the restart: ${
          JSON.stringify(after)
        }\n${s.log()}`,
      );
    } finally {
      if (proc) await kill(proc).catch(() => {});
      // The successor is not `proc`: reap it by path so it cannot outlive
      // the test (it would also die with this runner — AIO_PARENT_PID).
      await new Deno.Command("pkill", { args: ["-f", bin] }).output()
        .catch(() => {});
      await Deno.remove(dir, { recursive: true }).catch(() => {});
      await Deno.remove(keep, { recursive: true }).catch(() => {});
      await Deno.remove(home, { recursive: true }).catch(() => {});
    }
  },
});

// ── THE build version, end to end ───────────────────────────────────────────
//
// `major.minor.<commit count>`: the same code builds to the same artifact
// name twice, a commit bumps it by one, and the binary REPORTS the version it
// was named with — from `--version` and from `/__aio/health`. Anything less
// and "which build is this?" has two answers (docs/build/versioning.md).
async function gitIn(dir: string, ...args: string[]): Promise<void> {
  const r = await new Deno.Command("git", {
    args: ["-C", dir, ...args],
    stdout: "null",
    stderr: "piped",
  }).output();
  if (r.code !== 0) throw new Error(new TextDecoder().decode(r.stderr));
}

Deno.test({
  name:
    "version: two builds of one commit name one artifact; a commit bumps it; the binary reports it",
  ignore: !GATE,
  fn: async () => {
    const dir = await makeApp("counter", "build-e2e-version-");
    try {
      // The scaffold writes `"version": "0.1"`; make it a repository at one
      // commit so the build number is DERIVED (the scaffold's .gitignore
      // already keeps dep/, dist/ and .aio/ out of the dirty set).
      await gitIn(dir, "init", "-q");
      await gitIn(dir, "config", "user.email", "t@example.com");
      await gitIn(dir, "config", "user.name", "t");
      await gitIn(dir, "config", "commit.gpgsign", "false");
      await gitIn(dir, "add", "-A");
      await gitIn(dir, "commit", "-q", "-m", "one");

      const built = async (): Promise<{ name: string; manifest: string }> => {
        const r = await task(dir, "compile");
        assertEquals(r.code, 0, `compile failed:\n${r.out}\n${r.err}`);
        const bin = placedBinary(dir);
        return {
          name: bin.slice(bin.lastIndexOf("/") + 1),
          manifest: await Deno.readTextFile(join(dir, "dist", "manifest.json")),
        };
      };

      const first = await built();
      assertMatch(
        first.name,
        /-0\.1\.1$/,
        `clean build at commit 1: ${first.name}`,
      );
      const m1 = JSON.parse(first.manifest);
      assertEquals(m1.version, "0.1.1");
      assertEquals(m1.buildNumber, 1);
      assertEquals(m1.dirty, false);
      assertMatch(m1.commit, /^[0-9a-f]{8}$/);

      // Same code, built again: the SAME name (the stamp and dist/ the first
      // build wrote must not have dirtied the tree).
      const again = await built();
      assertEquals(
        again.name,
        first.name,
        "a rebuild of one commit renamed the artifact",
      );

      // An edit → dirty, visibly; a commit → +1, clean.
      await Deno.writeTextFile(join(dir, "NOTE.md"), "two\n");
      const dirtyBuild = await built();
      assertMatch(
        dirtyBuild.name,
        /-0\.1\.1-dirty\.[0-9a-f]{8}$/,
        dirtyBuild.name,
      );
      await gitIn(dir, "add", "-A");
      await gitIn(dir, "commit", "-q", "-m", "two");
      const second = await built();
      assertMatch(second.name, /-0\.1\.2$/, `after a commit: ${second.name}`);

      // The binary REPORTS the version it is named with — from a foreign cwd,
      // so it is the embedded stamp answering, not the project on disk.
      const bin = placedBinary(dir);
      await Deno.chmod(bin, 0o755);
      const foreign = await Deno.makeTempDir({ prefix: "foreign-cwd-" });
      const v = await new Deno.Command(bin, {
        // A compiled binary resolves its home as `~/.<appId>` unless this is set.
        env: { AIO_APPS_DIR: join(dir, ".aio-home") },
        args: ["--version"],
        cwd: foreign,
        stdout: "piped",
        stderr: "piped",
      }).output();
      const vOut = new TextDecoder().decode(v.stdout) +
        new TextDecoder().decode(v.stderr);
      assertStringIncludes(vOut, " 0.1.2 ", `--version:\n${vOut}`);

      const { health } = await bootFromForeignCwd(bin, ["--client=browser"]);
      assertEquals(JSON.parse(health).appVersion, "0.1.2");
    } finally {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    }
  },
});

// ── ONE BUILD PATH ──────────────────────────────────────────────────
//
// `deno task build` (the fleet) and a direct `deno run build.ts --compile …`
// used to be two code paths: the fleet placed `dist/<name>-<version>` and the
// direct one wrote `<name>` into the project root, unversioned — and only the
// fleet was covered by this file. The pre-alpha52 scaffold emitted a whole
// `compile:*` matrix that took the untested one, so `am build` and
// `deno task compile:electron` produced differently-named artifacts from one
// source tree.
//
// Now a direct invocation resolves its target from its own flags and runs the
// fleet. These three pin the result, because "one path" is a claim that decays
// the moment someone adds a second entry point.
Deno.test({
  name: "one path: a direct build.ts invocation lands in dist/, versioned",
  ignore: !GATE,
  fn: async () => {
    const dir = await makeApp("counter", "build-e2e-onepath-");
    try {
      // The SINGLE-TARGET spelling — what the legacy `compile:*` tasks run.
      assertEquals((await buildFlags(dir, "--compile")).code, 0);

      // It did not write an artifact into the project root.
      const strays = rootFiles(dir).filter((n) => !n.includes("."));
      assertEquals(
        strays,
        [],
        `a direct build left an artifact in the project root: ${
          strays.join(", ")
        } — that is the second path this test exists to keep closed`,
      );

      // …and the version is in the name, wherever the caller entered from.
      const bin = findBinary(dir);
      const version = JSON.parse(
        await Deno.readTextFile(join(dir, "deno.json")),
      ).version as string;
      assertStringIncludes(
        basename(bin),
        version,
        "every artifact name carries its build version",
      );
    } finally {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    }
  },
});

Deno.test({
  name: "one path: dist/ is FLAT — artifacts and assets, no nested directories",
  ignore: !GATE,
  fn: async () => {
    const dir = await makeApp("counter", "build-e2e-flatdist-");
    try {
      assertEquals((await buildFlags(dir, "--compile")).code, 0);
      const nested = [...Deno.readDirSync(join(dir, "dist"))]
        .filter((e) => e.isDirectory)
        .map((e) => e.name);
      assertEquals(
        nested,
        [],
        `dist/ holds nested directories: ${nested.join(", ")}. dist/ is the ` +
          `answer to "what did this build produce" — staging belongs in ` +
          `.aio/build/, which is what BUILD_SCRATCH_DIR is for`,
      );
    } finally {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    }
  },
});

Deno.test({
  name: "one path: the fleet's own child does not recurse",
  ignore: !GATE,
  fn: async () => {
    // The delegation is skipped when AIO_BUILD_VERSION is set, because that is
    // exactly what the fleet passes its per-target children (and what a parent
    // build passes when it hands a version down). If that marker ever stops
    // being set, a build forks forever instead of failing — so assert the
    // fleet spelling still terminates and produces one artifact.
    const dir = await makeApp("counter", "build-e2e-norecurse-");
    try {
      const r = await task(dir, "build", "--targets=browser");
      assertEquals(r.code, 0, `${r.out}\n${r.err}`);
      assert(findBinary(dir), "the fleet produced no artifact");
    } finally {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    }
  },
});

// ── build.css — the CSS toolchain runs, and its output is what ships ─────
//
// Two field reports said the same thing about Tailwind: for a large share of
// new projects it is the assumed default, and aio's total silence about it
// ("`grep -ril tailwind docs/ src/` → zero hits") reads as "unsupported" even
// though nothing was blocked. The architecture already accommodated it — the
// generated theme steps fully aside the moment `style.css` exists, and
// Tailwind's output IS a `style.css` — so only the ergonomics were missing.
//
// The unit tests prove the helper. Only a real build proves the WIRING, and the
// wiring is the whole feature: a step that runs AFTER the stylesheet is copied
// ships the previous run's CSS with every gate green, which is precisely the
// "pretends to work" failure this project refuses. So this asserts ordering by
// consequence — the app ships a stylesheet that did not exist before the build.
Deno.test({
  name: "build.css: the step runs BEFORE the stylesheet is read",
  ignore: !GATE,
  fn: async () => {
    const dir = await makeApp("counter", "build-e2e-css-");
    try {
      const marker = `TW_PROOF_${crypto.randomUUID().slice(0, 8)}`;
      // A stand-in for `tailwindcss`: the framework's half is running the
      // command and picking up what it wrote, and that is what is under test.
      // (Real Tailwind v4 was measured through this path at 28ms; the recipe
      // is docs/ui/tailwind.md.)
      const tool = join(dir, "make-css.sh");
      await Deno.writeTextFile(
        tool,
        `#!/bin/sh\nprintf '.${marker}{color:#123456}' > src/style.css\n`,
      );
      await Deno.chmod(tool, 0o755);
      const cfgPath = join(dir, "deno.json");
      const cfg = JSON.parse(await Deno.readTextFile(cfgPath));
      cfg.build = { ...(cfg.build ?? {}), css: "./make-css.sh" };
      await Deno.writeTextFile(cfgPath, JSON.stringify(cfg, null, 2));

      // The test is only meaningful if there is nothing to find beforehand.
      let pre = true;
      try {
        await Deno.stat(join(dir, "src", "style.css"));
      } catch {
        pre = false;
      }
      assertEquals(pre, false, "the scaffold must ship no stylesheet here");

      const built = await task(dir, "build", "--targets=browser");
      assertEquals(built.code, 0, built.out + built.err);
      assertStringIncludes(
        built.out + built.err,
        "css ./make-css.sh",
        "the build must SAY it ran the app's CSS step",
      );
      assertStringIncludes(
        await Deno.readTextFile(join(dir, "src", "style.css")),
        marker,
        "the step wrote the app's stylesheet",
      );
      assertStringIncludes(
        built.out + built.err,
        "style.css",
        "…and the build then picked it up — ordering, asserted by consequence",
      );
    } finally {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    }
  },
});

Deno.test({
  name: "build.css: a FAILING step fails the build",
  ignore: !GATE,
  fn: async () => {
    // The half that makes the feature safe. An unstyled artifact must not be
    // shippable: a build that carried on past a broken Tailwind run would ship
    // the last good stylesheet, or none, and say nothing.
    const dir = await makeApp("counter", "build-e2e-cssfail-");
    try {
      const cfgPath = join(dir, "deno.json");
      const cfg = JSON.parse(await Deno.readTextFile(cfgPath));
      cfg.build = {
        ...(cfg.build ?? {}),
        css: ["sh", "-c", "echo 'unknown utility class' >&2; exit 3"],
      };
      await Deno.writeTextFile(cfgPath, JSON.stringify(cfg, null, 2));
      const built = await task(dir, "build", "--targets=browser");
      assert(
        built.code !== 0,
        `the build must refuse:\n${built.out}${built.err}`,
      );
      assertStringIncludes(built.out + built.err, "unknown utility class");
    } finally {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    }
  },
});

// ── Task2 Step A: the TypeScript compiler is NOT in the shipped binary ──────
//
// A real host desktop build carried the whole compiler (~152 MB of `tsc`,
// `typescript.js` and `lib.*.d.ts`) inside its Deno PE, because the app's graph
// reached `typescript`. aio now leaves the build-only package out of the
// artifact — and, because dropping something the binary can reach is a real
// (if rare) behavior change, SAYS SO and names the `build.keepPackages` opt-in.
// This test makes `typescript` reachable through a literal dynamic import, then
// asserts both halves on the artifact: no compiler files, and a warning.
Deno.test({
  name: "artifact: the TypeScript compiler is left out, and the drop is said",
  ignore: !GATE,
  fn: async () => {
    const dir = await makeApp("counter", "build-e2e-typescript-");
    try {
      const cfgPath = join(dir, "deno.json");
      const cfg = JSON.parse(await Deno.readTextFile(cfgPath));
      cfg.imports = {
        ...(cfg.imports ?? {}),
        typescript: "npm:typescript@5.6.3",
      };
      await Deno.writeTextFile(cfgPath, JSON.stringify(cfg, null, 2));
      // A literal specifier inside an arrow that is never called: enough for
      // deno's graph to reach the package (exactly the host's situation), with
      // no runtime import on the boot path.
      const entry = join(dir, "src", "app.ts");
      await Deno.writeTextFile(
        entry,
        (await Deno.readTextFile(entry)) +
          `\nconst _fixtureTs = () => import("typescript");\nvoid _fixtureTs;\n`,
      );

      const built = await task(dir, "build", "--targets=browser");
      assert(built.code === 0, `build failed:\n${built.out}${built.err}`);
      const noise = built.out + built.err;
      assertStringIncludes(noise, "typescript");
      assertStringIncludes(noise, "keepPackages");
      // …and NOT for the framework's own esbuild reach: a warning nobody can
      // act on (every scaffold declares esbuild) would bury this one.
      assertEquals(
        noise.includes('keepPackages": ["esbuild"]'),
        false,
        "the build must not warn about aio's own build-tool reachability",
      );
      assertEquals(
        await scanArtifactForBuildTools(findBinary(dir)),
        [],
        "the TypeScript compiler must not be in the artifact",
      );

      // The other half of the audit, and the one a field report was
      // about: the reader found NOTHING even when the tools WERE embedded, so
      // the gate above meant nothing. Ask for `typescript` back by name and the
      // same reader must now SEE it.
      const cfg2 = JSON.parse(await Deno.readTextFile(cfgPath));
      cfg2.build = { ...(cfg2.build ?? {}), keepPackages: ["typescript"] };
      await Deno.writeTextFile(cfgPath, JSON.stringify(cfg2, null, 2));
      const kept = await task(dir, "build", "--targets=browser");
      assert(kept.code === 0, `kept build failed:\n${kept.out}${kept.err}`);
      const hits = await scanArtifactForBuildTools(findBinary(dir));
      assert(
        hits.some((h) => needlePackage(h) === "typescript"),
        `the audit must SEE a kept compiler (it read the VFS tree); got: ${
          hits.join(", ") || "(none)"
        }`,
      );
    } finally {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    }
  },
});
