// Under `--no-persist`, a state.db ON DISK is still data an update must judge.
//
// The gate was told `store: asyncDb !== null` — "this run opened a store", not
// "a store exists". A `--no-persist` run opens none, so with the app's
// state.db sitting in its data dir a release with an OLDER persistence schema
// was offered (no downgrade block), and a schema bump took no backup.
//
// A child process, like updates-gate-first-run.test.ts and for the same
// reason: `aio.run` turns updates off under `libraryMode`.
import { assertEquals, assertStringIncludes } from "@std/assert";
import { fromFileUrl, join, toFileUrl } from "@std/path";
// @ts-ignore node:sqlite types unavailable when an old @types/node shadows them
import { DatabaseSync } from "node:sqlite";
import { buildShipManifest, generateSigningKey } from "../src/build/ship.ts";
import { PERSIST_SCHEMA_VERSION } from "../src/server/persist-schema.ts";
import { SKV_SCHEMA } from "../src/server/skv-sqlite.ts";
import { freePort } from "../src/testing/server-test.ts";
import { dropTempDir, tempDir } from "../src/testing/temp-dir.ts";
import { spec } from "./module-spec-helper.ts";

const ROOT = fromFileUrl(new URL("..", import.meta.url));
const platform = { os: Deno.build.os, arch: Deno.build.arch };
const APP = "updates-no-persist-store";

Deno.test({
  name:
    "updates gate: --no-persist with state.db on disk still blocks a persistence-schema downgrade",
  fn: async () => {
    const root = await tempDir("aio-upd-no-persist-");
    const releases = join(root, "releases");
    await Deno.writeTextFile(
      join(root, "app.ts"),
      `
import { aio } from "${spec(ROOT)}mod.ts";
await aio.run({
  appId: "${APP}",
  client: "server-only",
  updates: { source: "${
        toFileUrl(releases).href
      }", channel: "prod", auto: false },
});
`,
    );
    await Deno.writeTextFile(
      join(root, "deno.json"),
      JSON.stringify({ title: APP, version: "1.0" }),
    );
    // The store an earlier (persisting) run of this app left behind.
    const data = join(root, "apps", APP, "data");
    await Deno.mkdir(data, { recursive: true });
    const db = new DatabaseSync(join(data, "state.db"));
    db.exec(SKV_SCHEMA);
    db.close();

    // A release whose store format is OLDER than the one on disk.
    const version = "1.0.9";
    const dir = join(releases, "prod");
    await Deno.mkdir(dir, { recursive: true });
    const bytes = new TextEncoder().encode(`#!/bin/sh\necho ${version}\n`);
    const manifest = await buildShipManifest({
      name: APP,
      version,
      buildNumber: 9,
      binary: bytes,
      sources: [],
      sign: await generateSigningKey(),
      channel: "prod",
      target: "binary",
      platform,
      url: `app-${version}`,
      data: { schema: PERSIST_SCHEMA_VERSION - 1, cells: {} },
    });
    await Deno.writeFile(join(dir, `app-${version}`), bytes);
    await Deno.writeTextFile(
      join(dir, `${platform.os}-${platform.arch}.json`),
      JSON.stringify(manifest),
    );

    const port = freePort();
    const child = new Deno.Command(Deno.execPath(), {
      args: [
        "run",
        "-A",
        "-c",
        `${ROOT}deno.json`,
        join(root, "app.ts"),
        `--port=${port}`,
        "--no-persist",
      ],
      cwd: root,
      env: { AIO_APPS_DIR: join(root, "apps"), NO_COLOR: "1" },
      stdout: "piped",
      stderr: "piped",
    }).spawn();
    let out = "";
    const pump = async (s: ReadableStream<Uint8Array>) => {
      const dec = new TextDecoder();
      for await (const c of s) out += dec.decode(c);
    };
    const pumps = Promise.all([pump(child.stdout), pump(child.stderr)]);
    const base = `http://127.0.0.1:${port}/__aio/trojan`;
    try {
      let exited = false;
      child.status.then(() => exited = true);
      let up = false;
      for (let i = 0; i < 300 && !up && !exited; i++) {
        try {
          const r = await fetch(`http://127.0.0.1:${port}/__aio/health`);
          await r.body?.cancel();
          up = r.ok;
        } catch { /* not listening yet */ }
        if (!up) await new Promise((r) => setTimeout(r, 100));
      }
      if (exited) await pumps;
      assertEquals(up, true, `the app never served\n${out}`);

      const r = await fetch(`${base}/dispatch`, {
        method: "POST",
        headers: { "X-AIO": "1" },
        body: JSON.stringify({ type: "updates:check" }),
      });
      await r.body?.cancel();
      let u: Record<string, unknown> = {};
      for (let i = 0; i < 200; i++) {
        const st = await (await fetch(`${base}/state`)).json();
        u = st.updates;
        if (u.status !== "checking" && u.status !== "idle") break;
        await new Promise((res) => setTimeout(res, 50));
      }
      assertEquals(
        u.status,
        "blocked",
        `offered over a store it cannot read: ${JSON.stringify(u)}\n${out}`,
      );
      assertStringIncludes(
        JSON.stringify(u.blocked),
        "persistence schema goes backwards",
      );
    } finally {
      try {
        child.kill("SIGTERM");
      } catch { /* already gone */ }
      const t = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch { /* already gone */ }
      }, 5000);
      await child.status;
      clearTimeout(t);
      await pumps;
      await dropTempDir(root);
    }
  },
});
