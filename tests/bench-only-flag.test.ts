// `deno task bench --only=…` measures those metrics alone. The bench's
// aio.run() calls parse the process's own flags, so an undeclared `--only=`
// was refused as "unknown flag" unless a bare `--` happened to precede it, and
// a first `--only` run with no results file yet crashed on the read.
// Results go to a temp file (AIO_BENCH_RESULTS), never the repo root.
import { assert, assertEquals } from "@std/assert";
import { dropTempDir, tempDir } from "../src/testing/temp-dir.ts";

Deno.test({
  name:
    "bench — its apps use a runtime dir of their own, never the account's shared lock dir",
  ignore: Deno.build.os === "windows", // the runtime dir is %TEMP% there
  fn: async () => {
    const dir = await tempDir("aio-bench-run-");
    try {
      const shared = `${dir}/run`;
      await Deno.mkdir(shared, { mode: 0o700 });
      const out = await new Deno.Command(Deno.execPath(), {
        args: ["run", "-A", "scripts/bench.ts", "--only=boot"],
        cwd: new URL("../", import.meta.url),
        env: {
          AIO_BENCH_RESULTS: `${dir}/bench-results.json`,
          XDG_RUNTIME_DIR: shared,
          TMPDIR: dir,
          // A scoped lock dir would hide which runtime dir was used.
          AIO_APPS_DIR: "",
        },
        stdout: "piped",
        stderr: "piped",
      }).output();
      assertEquals(out.code, 0, new TextDecoder().decode(out.stderr));
      assertEquals(
        [...Deno.readDirSync(shared)].map((e) => e.name),
        [],
        "the bench wrote into the shared runtime dir",
      );
      assertEquals(
        [...Deno.readDirSync(dir)].map((e) => e.name).filter((n) =>
          n.startsWith("aio-bench-")
        ),
        [],
        "its own dir is removed at the end",
      );
    } finally {
      await dropTempDir(dir);
    }
  },
});

Deno.test("bench — --only=dispatch-sync runs without a bare --, and with no results file yet", async () => {
  const dir = await tempDir("aio-bench-only-");
  try {
    const results = `${dir}/bench-results.json`;
    const out = await new Deno.Command(Deno.execPath(), {
      args: [
        "run",
        "-A",
        "--v8-flags=--expose-gc",
        "scripts/bench.ts",
        "--only=dispatch-sync",
      ],
      cwd: new URL("../", import.meta.url),
      env: { AIO_BENCH_RESULTS: results },
      stdout: "piped",
      stderr: "piped",
    }).output();
    assertEquals(out.code, 0, new TextDecoder().decode(out.stderr));
    const got = JSON.parse(await Deno.readTextFile(results)) as {
      metrics: Record<string, unknown>;
    };
    assert("dispatch-sync" in got.metrics);
    assert(!("boot" in got.metrics), "--only measured every metric");
  } finally {
    await dropTempDir(dir);
  }
});
