// amui: a project found through a SYMLINKED scan root (AMUI_ROOTS, or a
// symlinked ~/aio-apps) was started fine — but amui said it "failed to start",
// and listed the project twice (an idle entry with a Start button AND a
// running one). The lock records the child's Deno.cwd(), the PHYSICAL path;
// amui compared it with the scanned (symlink) path by string. Every directory
// amui compares is now its physical spelling (scan.server.ts `canonDir`).
//
// The "app" is a stand-in that registers its lock exactly as an aio app does
// (cwd: Deno.cwd()) and stays up.
import { assert } from "@std/assert";
import { fromFileUrl } from "@std/path";
import { testCell } from "../src/testing/cell-test.ts";
import { manager } from "../amui/src/manager.ts";
import {
  instances,
  lockKey,
  removeLock,
} from "../src/server/single-instance-lock.ts";
import { _resetInstanceVerify } from "../src/am/am-http.ts";
import { dropTempDir, tempDir } from "../src/testing/temp-dir.ts";

const APP = "amui-symroot-fixture";
const REPO_URL = new URL("../", import.meta.url);
const REPO = fromFileUrl(REPO_URL);
// URLs, not paths: `C:\…` is no import specifier on Windows.
const LOCK_MOD = new URL("src/server/single-instance-lock.ts", REPO_URL).href;

/** The repo's import map with its local entries made absolute — what lets the
 *  stand-in app import the lock module from a project outside the repo. */
async function repoImports(): Promise<Record<string, string>> {
  const repo = JSON.parse(await Deno.readTextFile(`${REPO}deno.json`));
  return Object.fromEntries(
    Object.entries(repo.imports as Record<string, string>).map(([k, v]) => [
      k,
      v.startsWith("./") ? new URL(v, REPO_URL).href : v,
    ]),
  );
}

/** The Deno cache this process uses — kept for the child when HOME moves, so
 *  it does not re-download its modules into the sandbox. */
async function denoDir(): Promise<string> {
  const out = await new Deno.Command(Deno.execPath(), {
    args: ["info", "--json"],
    stdout: "piped",
    stderr: "null",
  }).output();
  return JSON.parse(new TextDecoder().decode(out.stdout)).denoDir;
}

testCell(
  manager,
  "amui: start of a project under a symlinked scan root reports success and lists it once",
  async (t) => {
    const sandbox = await tempDir("amui-symroot-");
    const real = `${sandbox}/real`;
    const proj = `${real}/proj`;
    const link = `${sandbox}/link`;
    await Deno.mkdir(`${proj}/src`, { recursive: true });
    await Deno.mkdir(`${sandbox}/home`);
    await Deno.symlink(real, link);
    await Deno.writeTextFile(
      `${proj}/deno.json`,
      JSON.stringify({
        title: "symproj",
        lock: false,
        entry: "src/app.ts",
        imports: await repoImports(),
      }),
    );
    // The stand-in lives only while this file does: a start that came up
    // AFTER the test gave up on it (a cold compile on a loaded laptop) was
    // past the finally's kill, held its lock into the next run, and failed
    // that run's start. Removing the file ends it, late or not.
    const alive = `${sandbox}/alive`;
    await Deno.writeTextFile(alive, "");
    await Deno.writeTextFile(
      `${proj}/src/app.ts`,
      `import * as lock from ${JSON.stringify(LOCK_MOD)};
const home = ${JSON.stringify(`${sandbox}/apphome`)};
const ALIVE = ${JSON.stringify(alive)};
const gone = () => {
  try {
    Deno.statSync(ALIVE);
    return false;
  } catch {
    return true;
  }
};
if (gone()) Deno.exit(0);
lock.writeLock({ appId: "${APP}", pid: Deno.pid, port: 0, startedAt: Date.now(),
  status: "started", cwd: Deno.cwd(), home });
setInterval(() => {
  if (!gone()) return;
  lock.removeLock(lock.lockKey("${APP}", home));
  Deno.exit(0);
}, 300);
`,
    );
    // Compile the stand-in first (as tests/amui-manager.test.ts does): this
    // test is about the symlinked path, not a cold compile of the lock
    // module's graph, which outran amui's 10 s start bound on a loaded
    // Windows laptop (1 run in 3).
    const warm = await new Deno.Command(Deno.execPath(), {
      args: ["cache", "src/app.ts"],
      cwd: proj,
      stdout: "null",
      stderr: "piped",
    }).output();
    assert(warm.success, new TextDecoder().decode(warm.stderr));
    const keys = ["AMUI_ROOTS", "HOME", "DENO_DIR"] as const;
    const prev = keys.map((k) => Deno.env.get(k));
    Deno.env.set("DENO_DIR", await denoDir());
    Deno.env.set("AMUI_ROOTS", link);
    Deno.env.set("HOME", `${sandbox}/home`);
    _resetInstanceVerify();
    try {
      await t.send.discover();
      const idle = t.getState().projects.find((p) => p.name === "symproj");
      assert(idle, "fixture not discovered through the symlinked root");
      await t.send.start(idle.id);
      const s = t.getState();
      const up = instances(APP).filter((i) => i.alive);
      assert(up.length === 1, `the app did not come up: ${s.actionMsg}`);
      const rows = s.projects.filter((p) => p.name.startsWith("symproj"));
      const report = JSON.stringify({
        actionMsg: s.actionMsg,
        rows: rows.map((r) => [r.path, r.running ? "running" : "stopped"]),
      });
      assert(
        s.actionMsg === "started proj" && rows.length === 1 &&
          rows[0]!.running !== null,
        `expected "started proj" and one running row; got ${report}`,
      );
    } finally {
      await Deno.remove(alive);
      for (const i of instances(APP)) {
        try {
          Deno.kill(i.pid, "SIGKILL");
        } catch { /* gone */ }
        removeLock(lockKey(APP, i.home, i.profile));
      }
      keys.forEach((k, i) => {
        const v = prev[i];
        if (v === undefined) Deno.env.delete(k);
        else Deno.env.set(k, v);
      });
      _resetInstanceVerify();
      await dropTempDir(sandbox);
    }
  },
);
