// THE Electron the real-window tests drive: the runtime aio ships
// (`DEFAULT_ELECTRON_VERSION`), from the tool cache the launcher and every
// build use — fetched and hash-checked by `scripts/ensure-test-electron.ts`.
//
// These tests used to drive `node_modules/.bin/electron` in this checkout: an
// install no `deno.lock` records, so any re-sync of `node_modules` deletes it.
// One did, in the middle of a release check, and 28 real-Electron tests went
// "ignored" while the gate said ok. Now an opted-in run with no runtime is a
// red at import, never a quiet skip.
import { join } from "@std/path";
import {
  DEFAULT_ELECTRON_VERSION,
  electronBinIn,
  electronRuntimeDir,
  electronSlug,
} from "../src/electron/electron-runtime-fetch.ts";

/** The unpacked runtime directory (Electron's own `dist/` layout). */
export const ELECTRON_DIST = electronRuntimeDir(
  DEFAULT_ELECTRON_VERSION,
  electronSlug(),
);

/** The runtime's executable — the binary itself, never a node shim. */
export const ELECTRON_BIN = electronBinIn(ELECTRON_DIST);

/** The skip reason when the runtime is absent. */
export const ELECTRON_MISSING =
  `Electron ${DEFAULT_ELECTRON_VERSION} not in the tool cache — run: deno run -A scripts/ensure-test-electron.ts`;

const present = (() => {
  try {
    return Deno.statSync(ELECTRON_BIN).isFile;
  } catch {
    return false;
  }
})();

/** True when the runtime is there to drive. */
export const hasElectron = present;

/** `electron.d.ts` of the same version's npm package, from Deno's npm cache
 *  (`scripts/ensure-test-electron.ts` puts it there) — the types the
 *  permission names are checked against. */
export async function electronTypesPath(): Promise<string> {
  const out = await new Deno.Command(Deno.execPath(), {
    args: ["info", "--json"],
    stdout: "piped",
    stderr: "null",
  }).output();
  const { npmCache } = JSON.parse(new TextDecoder().decode(out.stdout)) as {
    npmCache: string;
  };
  return join(
    npmCache,
    "registry.npmjs.org",
    "electron",
    DEFAULT_ELECTRON_VERSION,
    "electron.d.ts",
  );
}

// Opted in (ELECTRON_E2E=1) and nothing to run: fail the file, loudly.
if (!present && Deno.env.get("ELECTRON_E2E")) {
  throw new Error(`ELECTRON_E2E is set but ${ELECTRON_MISSING}`);
}
