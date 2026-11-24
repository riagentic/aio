// check:gated-tests' two readers: which env vars a file opts in on, and
// whether the task step that sets one runs the file. Each case is a shape that
// once let a gated test go dark with the gate green.
import { assert, assertEquals } from "@std/assert";
import {
  optInGates,
  stepRunsFile,
  testKey,
} from "../scripts/check-gated-tests.ts";

const gates = (src: string) => [...optInGates(src)].sort();

Deno.test("gated tests: a skip function defined elsewhere is read for its switches", () => {
  const src = `const e2eSkip = () => {
  try { Deno.statSync(BIN); } catch { return true; }
  return !Deno.env.get("ELECTRON_E2E") || !Deno.env.get("DISPLAY");
};
Deno.test({ name: "x", ignore: e2eSkip(), fn() {} });
`;
  assertEquals(gates(src), ["ELECTRON_E2E"]);
});

Deno.test("gated tests: a path the skip helper reads is not a switch", () => {
  const src = `function skip() {
  if (Deno.env.get("AIO_APPS_DIR")?.startsWith("/")) return null;
  return Deno.env.get("AIO_X_E2E") === "1" ? null : "off";
}
Deno.test({ name: "x", ignore: skip() !== null, fn() {} });
`;
  assertEquals(gates(src), ["AIO_X_E2E"]);
});

Deno.test("gated tests: a one-line gate const does not swallow the case's own speed switch", () => {
  const src = `const GATED = Deno.env.get("AIO_WINE_E2E") === "1";
Deno.test({
  name: "x",
  ignore: !GATED,
  fn() { if (Deno.env.get("AIO_WINE_NO_BUILD") === "1") args.push("--no-build"); },
});
`;
  assertEquals(gates(src), ["AIO_WINE_E2E"]);
});

Deno.test("gated tests: the step that sets the variable must run the file", () => {
  const cmd =
    "A=1 deno test tests/a.test.ts && E2E=1 deno test tests/b.test.ts";
  assert(stepRunsFile(cmd, "E2E", "tests/b.test.ts"));
  // Set in the task, but in another step than the one that runs the file.
  assert(!stepRunsFile(cmd, "E2E", "tests/a.test.ts"));
  assert(!stepRunsFile(cmd, "E2E", "tests/c.test.ts"));
  // A whole-directory run covers every file in it.
  assert(stepRunsFile("E2E=1 deno test -A tests/", "E2E", "tests/c.test.ts"));
});

Deno.test("gated tests: a Windows path is keyed with the separator the tasks use", () => {
  const key = testKey("C:\\lab\\aio\\", "C:\\lab\\aio\\tests\\b.test.ts");
  assertEquals(key, "tests/b.test.ts");
  assert(stepRunsFile("E2E=1 deno test tests/b.test.ts", "E2E", key));
  assertEquals(testKey("/r/aio/", "/r/aio/tests/b.test.ts"), "tests/b.test.ts");
});
