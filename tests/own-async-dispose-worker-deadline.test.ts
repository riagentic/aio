// A WORKER cell's async `own` disposer that outlives the close budget is
// cut off LOUDLY — as the main isolate's "own processes" phase says it.
//
// The worker host races `disposeAll()` against its close deadline (~800 ms)
// and then ends the thread. When the timer won, nothing was logged: the
// disposer (a server draining, a child awaited to exit) was cut off half-done
// in silence, while the same resource on the main isolate is warned.
//
// Real process, real worker: libraryMode runs worker cells in-isolate, so no
// in-process harness reaches the worker host's close handler.
import { assert, assertEquals } from "@std/assert";
import { fromFileUrl, join } from "@std/path";
import { freePort } from "../src/testing/server-test.ts";
import { childEnv } from "./e2e-app-harness.ts";
import { dropTempDir, tempDir } from "../src/testing/temp-dir.ts";
import { spec } from "./module-spec-helper.ts";

const REPO = fromFileUrl(new URL("../", import.meta.url)).replace(/[\\/]$/, "");

function appSource(port: number): string {
  return `import { aio, cell, own } from "${spec(REPO)}/mod.ts";

export const oadw = cell("oadw", {
  worker: true,
  state: { n: 0 },
  methods: {
    arm(s: any) {
      s.$do(own.set("oadw:slow", () => async () => {
        await new Promise((r) => setTimeout(r, 5000));
      }));
      s.n++;
    },
  },
});

const app = await aio.run({
  cells: [oadw],
  appId: "oad-worker-" + crypto.randomUUID().slice(0, 8),
  client: "server-only",
  persist: false,
  port: ${port},
  appDir: Deno.env.get("PROBE_DIR"),
});
await oadw.arm();
await app.close();
console.log("CLOSED");
Deno.exit(0);
`;
}

Deno.test({
  name: "worker close: an async own disposer cut off by the close deadline " +
    "is warned, naming the cell and the key",
  async fn() {
    const dir = await tempDir("aio-oad-worker-");
    try {
      const entry = join(dir, "app.ts");
      await Deno.writeTextFile(entry, appSource(freePort()));
      const out = await new Deno.Command(Deno.execPath(), {
        args: ["run", "-A", "--config", join(REPO, "deno.json"), entry],
        env: childEnv({ PROBE_DIR: join(dir, "home") }),
        stdout: "piped",
        stderr: "piped",
      }).output();
      const all = new TextDecoder().decode(out.stdout) +
        new TextDecoder().decode(out.stderr);
      assertEquals(out.code, 0, all);
      assert(all.includes("CLOSED"), all);
      const line = all.split("\n").find((l) =>
        l.includes("oadw:slow") && /did not finish/.test(l)
      );
      assert(line, `the cut-off disposer was not said:\n${all}`);
      assert(line.includes("oadw"), line);
    } finally {
      await dropTempDir(dir);
    }
  },
});
