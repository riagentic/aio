// check:home-clean — two leak shapes the install gate could not see.
//
// MEASURED 2026-10-08 on a developer's workstation, with the gate GREEN:
//   - 6 installs `~/app/app-<id>-0.1.0-nogit.<hash>` and their 6 links in
//     `~/.local/bin` — a built artifact's name carries its version, and the
//     gate matched the bare `app-<id>` only;
//   - 73 `~/.config/app-<id>@<hash>` — the profile directory of an Electron
//     test app that was launched with the developer's own config home.
//
// Every control runs against a TEMP home. Never the real one.
import { assert, assertEquals } from "@std/assert";
import { fromFileUrl, join } from "@std/path";
import { dropTempDir, tempDir } from "../src/testing/temp-dir.ts";
import {
  aioHomes,
  homeStrays,
  installStrays,
  isAioHome,
  isInstallStray,
  isStubProfile,
  testAppIds,
} from "../scripts/check-home-clean.ts";

Deno.test("check:home-clean: a versioned test install and an Electron test profile are test shapes; near-misses are not", () => {
  for (
    const n of [
      "app-07f6b93d-0.1.0-nogit.32ade896", // measured
      "app-07f6b93d-0.1.0",
      "e2e-07f6b93d-1.0",
      "ver-probe-07f6b93d-1.0.19-beta",
      "app-07f6b93d-0.1.0.desktop",
      "app-07f6b93d", // what it always caught
      "e2e-0f9e8d7c.desktop",
      "app-07f6b93d@1a2b3c4d", // measured
    ]
  ) assert(isInstallStray(n), `${n} was not flagged`);
  for (
    const n of [
      "quant",
      "app-store",
      "app-store-1.2.0",
      "app-1a2b3c4-0.1.0", // 7 hex
      "app-1a2b3c4g-0.1.0", // not hex
      "app-07f6b93d-tools",
      "app-07f6b93d-0.1.0_x", // not a version tail
      "app-07f6b93d@1a2b3c4", // 7 hex
      "app-07f6b93d@home",
      "e2e-07f6b93d@1a2b3c4d", // only makeApp()'s name is a profile's
      "myapp-07f6b93d@1a2b3c4d",
    ]
  ) assert(!isInstallStray(n), `${n} is the user's own`);
});

Deno.test("check:home-clean: both shapes are found in the directories an install occupies, named by full path", async () => {
  const home = await tempDir("aio-fakehome-");
  try {
    const mine = ["app/quant", ".local/bin", ".config/apple@1a2b3c4d"];
    const strays = [
      ".config/app-07f6b93d@1a2b3c4d",
      ".local/bin/app-07f6b93d-0.1.0-nogit.32ade896",
      "app/app-07f6b93d-0.1.0-nogit.32ade896",
    ];
    for (const d of mine) await Deno.mkdir(join(home, d), { recursive: true });
    assertEquals(installStrays({ HOME: home }), []);
    for (const d of strays) {
      await Deno.mkdir(join(home, d), { recursive: true });
    }
    assertEquals(
      installStrays({ HOME: home }).sort(),
      strays.map((s) => join(home, s)).sort(),
    );
  } finally {
    await dropTempDir(home);
  }
});

// The DEFAULT appId's profile, `aio-app@<hash>`, is a name a person's own app
// has too — no shape can claim it. MEASURED 2026-10-10 with this gate green:
// 178 of them in one `~/.config`, each holding nothing but `aio-main/` — a
// launch whose "Electron" was a test's stand-in. The content is the tell.
Deno.test("check:home-clean: a profile holding only aio-main/ is a window that never ran — flagged under ANY name, on every OS's profile parent; a real profile is not", async () => {
  const home = await tempDir("aio-fakehome-");
  try {
    const parents = [".config", join("Library", "Application Support")];
    for (const p of parents) {
      // Stand-in launches: the script dir alone, with or without a leftover.
      await Deno.mkdir(join(home, p, "aio-app@0029a875", "aio-main"), {
        recursive: true,
      });
      await Deno.mkdir(join(home, p, "profiled", "aio-main"), {
        recursive: true,
      });
      await Deno.writeTextFile(
        join(home, p, "profiled", "aio-main", "1-ab.cjs"),
        "",
      );
      // A window that ran: Chromium's files beside it. And someone's own.
      await Deno.mkdir(join(home, p, "aio-app@1ab1d0b5", "aio-main"), {
        recursive: true,
      });
      await Deno.mkdir(join(home, p, "aio-app@1ab1d0b5", "Cache"));
      await Deno.mkdir(join(home, p, "gimp"));
      await Deno.writeTextFile(join(home, p, "mimeapps.list"), "");
    }
    assert(isStubProfile(join(home, ".config", "profiled")));
    assert(!isStubProfile(join(home, ".config", "aio-app@1ab1d0b5")));
    assert(!isStubProfile(join(home, ".config", "gimp")), "an empty dir");
    assert(!isStubProfile(join(home, ".config", "mimeapps.list")), "a file");
    assertEquals(
      installStrays({ HOME: home }),
      parents.flatMap((p) => [
        join(home, p, "aio-app@0029a875"),
        join(home, p, "profiled"),
      ]),
    );
    // Windows keeps the profile in %APPDATA%.
    assertEquals(
      installStrays({ APPDATA: join(home, ".config") }),
      [
        join(home, ".config", "aio-app@0029a875"),
        join(home, ".config", "profiled"),
      ],
    );
  } finally {
    await dropTempDir(home);
  }
});

Deno.test("check:home-clean: an aio app home is found by its CONTENT, whatever its name; a look-alike is not", async () => {
  const home = await tempDir("aio-fakehome-");
  try {
    // Measured names (2026-10-25): no shape claims them.
    await Deno.mkdir(join(home, ".counter-app", "logs"), { recursive: true });
    await Deno.writeTextFile(join(home, ".counter-app", "logs", "app.log"), "");
    await Deno.mkdir(join(home, ".p1a", "data"), { recursive: true });
    await Deno.writeTextFile(join(home, ".p1a", "data", "meta.json"), "{}");
    // Not aio's: empty, a dir named like the file, no dot, a file.
    await Deno.mkdir(join(home, ".hzq9"));
    await Deno.mkdir(join(home, ".cache", "logs", "app.log"), {
      recursive: true,
    });
    await Deno.mkdir(join(home, "proj", "data"), { recursive: true });
    await Deno.writeTextFile(join(home, "proj", "data", "meta.json"), "{}");
    await Deno.writeTextFile(join(home, ".bashrc"), "");
    assertEquals(aioHomes({ HOME: home }), [
      join(home, ".counter-app"),
      join(home, ".p1a"),
    ]);
    assert(!isAioHome(join(home, ".missing")));
    assertEquals(aioHomes({}), []);
  } finally {
    await dropTempDir(home);
  }
});

// MEASURED (todo.md §4): `~/.test-app-modes` — tests/app-modes.test.ts's
// literal appId, left by a bare `deno test` — sat in the real home with the
// gate green: no shape claims the name, and the runner's content diff saw it
// only as "already there" on every later run.
Deno.test("check:home-clean: an aio home named after a test's literal appId is a stray", async () => {
  const home = await tempDir("aio-fakehome-");
  try {
    const ids = testAppIds();
    assert(ids.includes("test-app-modes"), "ids not collected");
    assert(!ids.some((id) => id.includes("${")), "a template id was taken");
    await Deno.mkdir(join(home, ".test-app-modes", "data"), {
      recursive: true,
    });
    await Deno.writeTextFile(
      join(home, ".test-app-modes", "data", "meta.json"),
      "{}",
    );
    // A test id's name that holds no aio home: not flagged.
    await Deno.mkdir(join(home, ".wallet-migrate-test"));
    // Real homes a test id can share: the framework's own `~/.aio` (dev CA)
    // and an example's (`ex-*`) — never flagged.
    assert(ids.includes("aio") && ids.includes("ex-counter"), "fixture ids");
    for (const own of [".aio", ".ex-counter"]) {
      await Deno.mkdir(join(home, own, "logs"), { recursive: true });
      await Deno.writeTextFile(join(home, own, "logs", "app.log"), "");
    }
    assertEquals(homeStrays({ HOME: home }), [
      join(home, ".test-app-modes"),
    ]);
  } finally {
    await dropTempDir(home);
  }
});

/** The standalone gate, run with `home` as its only home. */
async function gate(home: string): Promise<{ code: number; out: string }> {
  const env: Record<string, string> = { HOME: home };
  for (const k of ["PATH", "DENO_DIR", "XDG_CACHE_HOME"]) {
    const v = Deno.env.get(k);
    if (v) env[k] = v;
  }
  if (!env.DENO_DIR && !env.XDG_CACHE_HOME) {
    const real = Deno.env.get("HOME");
    if (real) env.DENO_DIR = join(real, ".cache", "deno");
  }
  const r = await new Deno.Command(Deno.execPath(), {
    args: [
      "run",
      "--allow-read",
      "--allow-env",
      "--allow-write",
      fromFileUrl(new URL("../scripts/check-home-clean.ts", import.meta.url)),
    ],
    env,
    clearEnv: true,
    stdout: "piped",
    stderr: "piped",
  }).output();
  const dec = new TextDecoder();
  return { code: r.code, out: dec.decode(r.stdout) + dec.decode(r.stderr) };
}

async function aioHome(home: string, name: string): Promise<void> {
  await Deno.mkdir(join(home, name, "data"), { recursive: true });
  await Deno.writeTextFile(join(home, name, "data", "meta.json"), "{}");
}

// `notes`, `todo`, `demo`, `my-app` are test appIds AND the names the docs
// give `am create` — a developer's real app home under one is no proof of a
// leak, and the folder holds its app.key and state. The standalone gate warns
// (green); the runner's before/after diff still fails on a home a run ADDS.
Deno.test("check:home-clean (standalone): an aio home named like a test appId is a warning, not a failure", async () => {
  const home = await tempDir("aio-fakehome-");
  try {
    assert(testAppIds().includes("notes"), "fixture id");
    await aioHome(home, ".notes");
    const r = await gate(home);
    assertEquals(r.code, 0, r.out);
    assert(r.out.includes(join(home, ".notes")), r.out);
    assert(r.out.includes("may be a real app of yours"), r.out);
    assert(!r.out.includes("review, then delete"), r.out);
  } finally {
    await dropTempDir(home);
  }
});

Deno.test("check:home-clean (standalone): a test-shaped home still fails — `.test-app-modes` by its name", async () => {
  for (const name of [".test-app-modes", ".app-1a2b3c4d"]) {
    const home = await tempDir("aio-fakehome-");
    try {
      await aioHome(home, name);
      const r = await gate(home);
      assertEquals(r.code, 1, r.out);
      assert(r.out.includes(join(home, name)), r.out);
    } finally {
      await dropTempDir(home);
    }
  }
});

Deno.test("check:home-clean (standalone): a user's own `~/.test-*` folder is not a stray", async () => {
  const home = await tempDir("aio-fakehome-");
  try {
    // Not an aio home at all, and an aio home no test names.
    await Deno.mkdir(join(home, ".test-results"));
    await aioHome(home, ".test-mine-zz9");
    const r = await gate(home);
    assertEquals(r.code, 0, r.out);
    assert(!r.out.includes(".test-results"), r.out);
  } finally {
    await dropTempDir(home);
  }
});
