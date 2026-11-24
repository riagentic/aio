// A release refused because its binary reports another version than it was
// signed as is remembered — by digest — so it is not downloaded again.
//
// The smoke test refused it and recorded nothing. With `updates.auto: true`
// every check (after the in-memory backoff, which a restart resets) offered it
// again and downloaded the whole artifact again, forever: on a target with no
// installed-digest record, and on a folder or Android install, whose digest is
// never measured.
import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { join } from "@std/path";
import { buildShipManifest, type ShipManifest } from "../src/build/ship.ts";
import { createUpdatesRuntime } from "../src/server/updates-runtime.ts";
import { resolveUpdates } from "../src/server/updates-core.ts";
import { readTrust, writeTrust } from "../src/server/updates-check.ts";
import { writePending } from "../src/server/updates-apply.ts";
import { _confirm, confirmPendingUpdate } from "../src/server/updates-boot.ts";
import { freePort } from "../src/testing/server-test.ts";
import { dropTempDir, tempDir } from "../src/testing/temp-dir.ts";
import type { Log } from "../src/diagnostics/logger.ts";
import { programBytes, writeProgram } from "./fake-program-helper.ts";
import { zipTree } from "./zip-helper.ts";

const warned: string[] = [];
const log = {
  info: () => {},
  warn: (_: string, msg: string) => void warned.push(msg),
  error: () => {},
  debug: () => {},
} as unknown as Log;

const platform = { os: Deno.build.os, arch: Deno.build.arch };
const MIS_SIGNED = "signed with a version its binary does not carry";

/** Serves `release()`'s manifest and artifact; counts artifact downloads. */
function serve(release: () => { manifest: ShipManifest; bytes: Uint8Array }) {
  const port = freePort();
  const hits = { downloads: 0 };
  const server = Deno.serve(
    { port, hostname: "127.0.0.1", onListen: () => {} },
    (req) => {
      const r = release();
      if (new URL(req.url).pathname.endsWith(".json")) {
        return new Response(JSON.stringify(r.manifest));
      }
      hits.downloads++;
      return new Response(r.bytes as Uint8Array<ArrayBuffer>);
    },
  );
  return { port, hits, server };
}

function runtime(opts: {
  port: number;
  dataDir: string;
  artifact: string;
  target: "binary" | "electron-zip";
}) {
  return createUpdatesRuntime({
    config: resolveUpdates({
      source: `http://127.0.0.1:${opts.port}`,
      channel: "prod",
      allowUnsigned: true,
    }),
    dataDir: opts.dataDir,
    appName: "app",
    appVersion: "1.0.0",
    local: { schema: 1, cells: {} },
    exposed: false,
    log,
    argv: [],
    artifact: opts.artifact,
    canInstall: [opts.target],
    exit: () => {},
    relaunch: () => {},
    swapDirectory: () => {
      throw new Error("a refused release must never reach the swap");
    },
    shutdown: () => Promise.resolve(),
  });
}

/** Three boots, each one check + apply-if-offered (what `auto: true` does). */
async function threePasses(opts: Parameters<typeof runtime>[0]) {
  const kinds: string[] = [];
  for (let boot = 0; boot < 3; boot++) {
    const rt = runtime(opts);
    const got = await rt.check({ dismissed: null });
    kinds.push(got.kind);
    if (got.kind === "offer") {
      const e = await rt.apply().then(() => null, (e: Error) => e);
      assert(e, "the mis-signed release must be refused");
      assertStringIncludes(e.message, "signed as 2.0.0");
    } else {
      assertEquals(got.kind, "current", JSON.stringify(got));
      if (got.kind === "current") assertStringIncludes(got.reason, MIS_SIGNED);
    }
  }
  return kinds;
}

const REPORTS_OLD = `#!/bin/sh\necho app 1.0.0\n`;

Deno.test({
  name:
    "updates: a single-file release refused for its version is downloaded once, not every check",
  fn: async () => {
    const root = await tempDir("aio-refused-release-");
    let rel = {
      bytes: await programBytes(REPORTS_OLD),
      manifest: null as unknown as ShipManifest,
    };
    const build = async (bytes: Uint8Array) => ({
      bytes,
      manifest: await buildShipManifest({
        name: "app",
        version: "2.0.0",
        binary: bytes,
        sources: [],
        channel: "prod",
        target: "binary",
        platform,
        url: "app-2.0.0",
      }),
    });
    rel = await build(rel.bytes);
    const { port, hits, server } = serve(() => rel);
    try {
      const dataDir = join(root, "data");
      await Deno.mkdir(dataDir);
      const artifact = join(root, "app");
      await writeProgram(artifact, `#!/bin/sh\necho app 1.0.0 installed\n`);
      warned.length = 0;
      const kinds = await threePasses({
        port,
        dataDir,
        artifact,
        target: "binary",
      });
      assertEquals(kinds, ["offer", "current", "current"]);
      assertEquals(hits.downloads, 1);
      assertEquals(
        readTrust(dataDir).refusedRelease,
        { version: "2.0.0", sha256: rel.manifest.sha256! },
      );
      // Said, not silent: `am logs` shows why the release is not taken.
      assert(warned.some((w) => w.includes(MIS_SIGNED)), warned.join("\n"));
      // The same digest in other case is the same release.
      writeTrust(dataDir, {
        refusedRelease: {
          version: "2.0.0",
          sha256: rel.manifest.sha256!.toUpperCase(),
        },
      });
      assertEquals(
        (await runtime({ port, dataDir, artifact, target: "binary" }).check({
          dismissed: null,
        })).kind,
        "current",
      );
      // A re-published 2.0.0 with other bytes is offered normally.
      rel = await build(
        await programBytes(`#!/bin/sh\necho app 2.0.0\n`),
      );
      assertEquals(
        (await runtime({ port, dataDir, artifact, target: "binary" }).check({
          dismissed: null,
        })).kind,
        "offer",
      );
    } finally {
      await server.shutdown();
      await dropTempDir(root);
    }
  },
});

Deno.test({
  name:
    "updates: a .zip release refused for its version is downloaded once, not every check",
  ignore: Deno.build.os === "windows", // run.sh is what the swap smoke-tests
  fn: async () => {
    const root = await tempDir("aio-refused-release-zip-");
    try {
      const stage = join(root, "stage");
      await Deno.mkdir(join(stage, "electron"), { recursive: true });
      await writeProgram(join(stage, "run.sh"), REPORTS_OLD);
      await Deno.writeTextFile(join(stage, "electron", "electron"), "");
      const zipPath = join(root, "app-2.0.0.zip");
      await zipTree(stage, zipPath);
      const bytes = await Deno.readFile(zipPath);
      const manifest = await buildShipManifest({
        name: "app",
        version: "2.0.0",
        binary: bytes,
        sources: [],
        channel: "prod",
        target: "electron-zip",
        platform,
        url: "app-2.0.0.zip",
      });
      const { port, hits, server } = serve(() => ({ manifest, bytes }));
      try {
        const dataDir = join(root, "data");
        await Deno.mkdir(dataDir);
        const artifact = join(root, "MyApp");
        await Deno.mkdir(artifact);
        const kinds = await threePasses({
          port,
          dataDir,
          artifact,
          target: "electron-zip",
        });
        assertEquals(kinds, ["offer", "current", "current"]);
        assertEquals(hits.downloads, 1);
      } finally {
        await server.shutdown();
      }
    } finally {
      await dropTempDir(root);
    }
  },
});

Deno.test("updates: a confirmed update clears the refused-release record", async () => {
  const data = await tempDir("aio-refused-release-confirm-");
  try {
    writeTrust(data, {
      refusedRelease: { version: "2.0.0", sha256: "ab".repeat(32) },
    });
    writePending(data, {
      from: "1.0.0",
      to: "2.0.1",
      previous: join(data, "app.old-1.0.0"),
      attempts: 1,
      startedAt: "2026-11-01T00:00:00.000Z",
    });
    confirmPendingUpdate(data, log);
    await _confirm.pruned;
    assertEquals(readTrust(data).refusedRelease, undefined);
  } finally {
    await dropTempDir(data);
  }
});

Deno.test("updates: the same bytes re-shipped under the version they report are offered", async () => {
  const root = await tempDir("aio-refused-release-relabel-");
  try {
    const bytes = await programBytes(`#!/bin/sh\necho app 2.0.1\n`);
    const manifest = await buildShipManifest({
      name: "app",
      version: "2.0.1",
      binary: bytes,
      sources: [],
      channel: "prod",
      target: "binary",
      platform,
      url: "app-2.0.1",
    });
    const dataDir = join(root, "data");
    await Deno.mkdir(dataDir);
    // Refused earlier when the publisher signed these bytes as 2.0.0.
    writeTrust(dataDir, {
      refusedRelease: { version: "2.0.0", sha256: manifest.sha256 },
    });
    const { port, server } = serve(() => ({ manifest, bytes }));
    try {
      const got = await runtime({
        port,
        dataDir,
        artifact: join(root, "app"),
        target: "binary",
      }).check({ dismissed: null });
      assertEquals(got.kind, "offer", JSON.stringify(got));
    } finally {
      await server.shutdown();
    }
  } finally {
    await dropTempDir(root);
  }
});
