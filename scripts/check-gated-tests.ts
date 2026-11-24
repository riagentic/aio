// check:gated-tests — a test nobody runs is a test that is not there.
//
// A test case can opt IN behind an env var: `ignore: Deno.env.get("X") !== "1"`,
// or an early `return "…set X=1 to run"`. That is the right shape for a case
// that needs a display, a device or four minutes of compiling — as long as
// SOMETHING turns it on. Nothing checked that.
//
// Two were found dark at once:
//   AIO_BUILD_SMOKE  set only by `check:matrix`, which is in neither
//                    release-check.ts nor ci.yml. The build smoke inside it
//                    had been red for FOUR releases with every release gate
//                    green — it still asserted `./app` in the project root,
//                    which nothing has written since "one path, one dist/".
//   ELECTRON_E2E     set by nothing at all. Three Electron E2E cases, on a
//                    machine with Electron and a display, had never run. They
//                    passed the moment they were switched on.
//
// So: every opt-in env gate must be SET by a deno.json task, and that task must
// be reachable from a gate chain (release-check.ts or ci.yml) — or be listed
// here as needing hardware this repo cannot have, with the row in the physical
// proof matrix that tracks it.
//
// Opt-OUTs (`=== "0"` disables) are not gates: those run by default.
//
// Usage: deno run --allow-read scripts/check-gated-tests.ts
import { fromFileUrl, join } from "@std/path";

const ROOT = fromFileUrl(new URL("../", import.meta.url));

/** Opt-in gates that no task can turn on here, and why that is correct. Each
 *  must be a row in `scripts/proof.ts` so it is COUNTED as unproven rather than
 *  forgotten — an exemption that hides the gap is the bug this gate is about. */
const NEEDS_HARDWARE: Record<string, string> = {
  AIO_VM_LAB:
    "a real Windows or macOS host — tracked as `windows (real)` / `macos (real)` in the physical proof matrix",
  AIO_ANDROID_E2E:
    "the Android SDK and an emulator (booted headless if none runs); run by hand as `deno task test:android` — tracked as `android (emulator)` in the physical proof matrix",
  AIO_WEBKIT_E2E:
    "Playwright's WebKit build, which nothing here downloads (AIO_PLAYWRIGHT_DIR names where it is installed); run by hand as `deno task test:webkit` — tracked as `ios route (webkit engine)` in the physical proof matrix",
  AIO_WINE_E2E:
    "builds a ~5 GB Wine image; run by hand as `deno task test:wine` — tracked as `windows (wine)` in the physical proof matrix, which records the run that proved it",
};

/** Env names a test opts IN on — names that SKIP a case when unset.
 *
 *  Two shapes, and only two, because everything else is a false positive: an
 *  env var the test SETS for a child it spawns (`AIO_PROBE_DEV`), or a speed
 *  switch inside a case that runs either way (`AIO_WINE_NO_BUILD`), reads
 *  identically to a gate if you only look for `Deno.env.get`.
 *
 *    ignore: Deno.env.get("X") !== "1"        — Deno's own skip
 *    if (!Deno.env.get("X")) return "…"       — a skip-reason helper
 *
 *  Restricted to names this project owns (`AIO_*`, or `*_E2E`): `DISPLAY` and
 *  `WAYLAND_DISPLAY` gate the same cases, but no task can or should set them —
 *  they describe the machine, and their absence is a real skip, not a dark
 *  test. */
export function optInGates(src: string): Set<string> {
  const names = new Set<string>();
  const own = (n: string) => n.startsWith("AIO_") || n.endsWith("_E2E");
  const add = (n: string | undefined) => {
    if (n && own(n)) names.add(n);
  };
  // `ignore:` — the expression up to the end of its line.
  for (const m of src.matchAll(/\bignore:\s*([^\n]*)/g)) {
    for (
      const e of m[1]!.matchAll(/Deno\.env\.get\("([A-Z][A-Z0-9_]*)"\)/g)
    ) add(e[1]);
  }
  // `const GATED = Deno.env.get("X") === "1"` … `ignore: !GATED`. The read and
  // the skip are in different statements, so neither shape above sees it — and
  // a gate that cannot see the gate is worse than no gate. Found by checking
  // that this detector still reported a case it had reported before.
  const ignores = [...src.matchAll(/\bignore:\s*([^\n]*)/g)].map((m) => m[1]!)
    .join("\n");
  for (
    const m of src.matchAll(
      /\b(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*[^\n;]*Deno\.env\.get\("([A-Z][A-Z0-9_]*)"\)[^\n;]*;/g,
    )
  ) {
    if (new RegExp(`\\b${m[1]!}\\b`).test(ignores)) add(m[2]);
  }
  // `ignore: e2eSkip()` / `ignore: !ready` where the NAME is a function or
  // arrow defined elsewhere: every env var read inside its body (up to the
  // first `}` at column 0) is a gate. electron-splash, window-follow and
  // electron-unload-veto read ELECTRON_E2E this way, and were dark unseen.
  for (const id of new Set(ignores.match(/[A-Za-z_$][\w$]*/g) ?? [])) {
    const at = new RegExp(
      `(?:^|\\n)(?:export\\s+)?(?:async\\s+)?(?:const|let|function)\\s+${
        id.replace(/\$/g, "\\$")
      }\\b`,
    ).exec(src);
    if (!at) continue;
    const rest = src.slice(at.index).replace(/^\n/, "");
    const head = rest.split("\n")[0]!;
    const end = rest.search(/\n\}/);
    // A one-line `const X = …;` is its own body; a function runs to its `}`.
    const body = head.trimEnd().endsWith(";")
      ? head
      : end < 0
      ? rest
      : rest.slice(0, end);
    // Only a read used as a switch — `!get(X)` or `get(X) === "1"` — not
    // a path the skip helper also reads (AIO_APPS_DIR).
    for (
      const e of body.matchAll(
        /!Deno\.env\.get\("([A-Z][A-Z0-9_]*)"\)|Deno\.env\.get\("([A-Z][A-Z0-9_]*)"\)\s*[!=]==?\s*["']1["']/g,
      )
    ) add(e[1] ?? e[2]);
  }
  // A skip-reason helper: the condition guards a `return "<reason>"`.
  for (
    const m of src.matchAll(
      /if\s*\([^)]*Deno\.env\.get\("([A-Z][A-Z0-9_]*)"\)[^)]*\)\s*\{?\s*(?:\n\s*)?return\s+["'`]/g,
    )
  ) add(m[1]);
  return names;
}

/** Does one `&&` step of `cmd` both set `name=1` and run `file` — by name,
 *  or as part of a whole `tests/` run? Pure. */
export function stepRunsFile(cmd: string, name: string, file: string): boolean {
  return cmd.split("&&").some((step) =>
    new RegExp(`\\b${name}=1\\b`).test(step) &&
    (step.includes(file) || /\stests\/?(?=\s|$|")/.test(step))
  );
}

/** A test file's key: its path under `root`, with `/` — the separator the
 *  task strings in deno.json use. On Windows `join` gives `tests\x.ts`,
 *  which no task step contains, so every gated file read as unrun and
 *  `deno task test` failed there before running a single test. Pure. */
export function testKey(root: string, path: string): string {
  return path.slice(root.length).replaceAll("\\", "/");
}

async function testSources(): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const walk = async (d: string) => {
    for await (const e of Deno.readDir(d)) {
      const p = join(d, e.name);
      if (e.isDirectory) await walk(p);
      else if (/\.tsx?$/.test(e.name)) {
        out.set(testKey(ROOT, p), await Deno.readTextFile(p));
      }
    }
  };
  await walk(join(ROOT, "tests"));
  return out;
}

if (import.meta.main) {
  const tasks = JSON.parse(await Deno.readTextFile(join(ROOT, "deno.json")))
    .tasks as Record<string, string>;
  const releaseCheck = await Deno.readTextFile(
    join(ROOT, "scripts/release-check.ts"),
  );
  const ci = await Deno.readTextFile(
    join(ROOT, ".github/workflows/ci.yml"),
  );

  // Which env vars each task sets, and whether a gate chain runs that task.
  const setBy = new Map<string, string[]>();
  for (const [name, cmd] of Object.entries(tasks)) {
    for (const m of String(cmd).matchAll(/\b([A-Z][A-Z0-9_]*)=1\b/g)) {
      setBy.set(m[1]!, [...(setBy.get(m[1]!) ?? []), name]);
    }
  }
  // …and whether the step that sets it runs THIS file. A variable some task
  // sets is not enough: ELECTRON_E2E was set by test:electron while four of
  // the files it opts in were in no task at all — dark with this gate green.
  const inAGate = (task: string) =>
    releaseCheck.includes(`"${task}"`) || ci.includes(`deno task ${task}`);

  const dark: string[] = [];
  const ungated: string[] = [];
  const unrun: string[] = [];
  for (const [file, src] of await testSources()) {
    for (const name of optInGates(src)) {
      if (name in NEEDS_HARDWARE) continue;
      const setters = setBy.get(name) ?? [];
      if (setters.length === 0) {
        dark.push(`  ${name}  (${file}) — no deno.json task sets ${name}=1`);
        continue;
      }
      if (!setters.some(inAGate)) {
        ungated.push(
          `  ${name}  (${file}) — set only by ${
            setters.join(", ")
          }, which no gate chain runs`,
        );
        continue;
      }
      if (
        !setters.filter(inAGate).some((t) =>
          stepRunsFile(String(tasks[t]), name, file)
        )
      ) {
        unrun.push(
          `  ${name}  (${file}) — ${
            setters.filter(inAGate).join(", ")
          } sets ${name}=1 but does not run this file`,
        );
      }
    }
  }
  const uniq = (xs: string[]) => [...new Set(xs)].sort();
  const d = uniq(dark), u = uniq(ungated), r = uniq(unrun);
  if (d.length || u.length || r.length) {
    console.error(
      `✗ ${
        d.length + u.length + r.length
      } opt-in test gate(s) nothing turns on:\n`,
    );
    if (r.length) {
      console.error(
        `set, but not for this file — add it to that task's step:\n${
          r.join("\n")
        }\n`,
      );
    }
    if (d.length) console.error(`dark — nothing sets them:\n${d.join("\n")}\n`);
    if (u.length) {
      console.error(
        `set, but by a task no gate runs:\n${u.join("\n")}\n`,
      );
    }
    console.error(
      `  fix: set the variable in a deno.json task that release-check.ts or\n` +
        `  ci.yml runs, or — if it needs hardware this repo cannot have — add\n` +
        `  it to NEEDS_HARDWARE here AND give it a row in scripts/proof.ts.`,
    );
    Deno.exit(1);
  }
  const exempt = Object.keys(NEEDS_HARDWARE).length;
  console.log(
    `✓ gated tests: every opt-in gate is turned on by a task a gate runs` +
      (exempt ? ` (${exempt} need hardware, tracked in the proof matrix)` : ""),
  );
}
