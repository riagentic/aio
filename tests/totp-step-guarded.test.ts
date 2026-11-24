// Ratchet: every test that computes the TOTP step by hand first waits out an
// imminent window edge (`awaitStableTotpWindow`, ./totp-window-helper.ts).
//
// A code for `step - 1` computed just before a 30-second boundary is two
// windows stale when the server checks it: a 401 that has nothing to do with
// the test. Four tests had the guard and three did not; one of those failed a
// full release check under load ("TOTP cannot be re-enrolled while it is
// enabled": enable answered 401).
import { assertEquals } from "@std/assert";

const STEP = /Math\.floor\(Date\.now\(\) \/ 30_?000\)/;
const GUARD = /awaitStableTotpWindow\(/;

/** 1-based lines that compute the step with no guard in the 4 lines above. Pure. */
export function unguarded(src: string): number[] {
  const lines = src.split("\n");
  const out: number[] = [];
  lines.forEach((l, i) => {
    if (
      STEP.test(l) &&
      !lines.slice(Math.max(0, i - 4), i).some((p) => GUARD.test(p))
    ) {
      out.push(i + 1);
    }
  });
  return out;
}

Deno.test("totp step guard: an unguarded step is seen, a guarded one is not", () => {
  const src = [
    "const a = Math.floor(Date.now() / 30_000);", // 1
    "await awaitStableTotpWindow();", // 2
    "const b = Math.floor(Date.now() / 30_000);", // 3
  ].join("\n");
  assertEquals(unguarded(src), [1]);
});

function* sources(dir: string): Generator<string> {
  for (const e of Deno.readDirSync(dir)) {
    const path = `${dir}/${e.name}`;
    if (e.isDirectory) yield* sources(path);
    else if (e.isFile && /\.tsx?$/.test(e.name)) yield path;
  }
}

Deno.test("tests: every hand-computed TOTP step waits out a window edge first", () => {
  // The helper's own comment shows the bad shape; this file names it.
  const skip = [
    "tests/totp-window-helper.ts",
    "tests/totp-step-guarded.test.ts",
  ];
  const found: string[] = [];
  for (const path of sources("tests")) {
    if (skip.includes(path)) continue;
    for (const n of unguarded(Deno.readTextFileSync(path))) {
      found.push(`${path}:${n}`);
    }
  }
  assertEquals(
    found.sort(),
    [],
    "call awaitStableTotpWindow() just before computing the step",
  );
});
