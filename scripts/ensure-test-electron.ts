#!/usr/bin/env -S deno run -A
// Puts the Electron runtime the real-window tests drive
// (tests/electron-test-runtime.ts) into the tool cache: aio's
// DEFAULT_ELECTRON_VERSION for this host, downloaded once and checked against
// the release's SHASUMS256 — the same fetch the launcher and builds use.
import {
  DEFAULT_ELECTRON_VERSION,
  electronSlug,
  ensureElectronRuntime,
} from "../src/electron/electron-runtime-fetch.ts";

const dir = await ensureElectronRuntime(
  DEFAULT_ELECTRON_VERSION,
  electronSlug(),
  { log: (m) => console.log(m), warn: (m) => console.warn(m) },
);
console.log(`electron ${DEFAULT_ELECTRON_VERSION}: ${dir}`);

// The npm package of the same version, into Deno's npm cache only (no config,
// no lock, no node_modules): its electron.d.ts is what the permission test
// reads. No install script runs — the runtime above is the binary.
const npm = await new Deno.Command(Deno.execPath(), {
  args: [
    "cache",
    "--no-config",
    "--no-lock",
    `npm:electron@${DEFAULT_ELECTRON_VERSION}`,
  ],
  cwd: dir,
}).output();
if (!npm.success) {
  console.error(
    `could not cache npm:electron@${DEFAULT_ELECTRON_VERSION}:\n` +
      new TextDecoder().decode(npm.stderr),
  );
  Deno.exit(1);
}
