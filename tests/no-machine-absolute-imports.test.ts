// No tracked module imports a path that exists on ONE machine. A test that
// imported "/home/<user>/…/mod.ts" type-checked and passed on the machine it
// was written on and failed everywhere else (Windows: the import had no type,
// so the whole shard's type check failed) — and it published that machine's
// home path. Browser URL imports (`import('/app.js')`) are not machine paths,
// and a backtick string is prose (a comment's example), not a specifier.
import { assertEquals } from "@std/assert";
import { join } from "@std/path";

const ROOT = join(import.meta.dirname!, "..");

/** Import specifiers in `src` that name a machine-local absolute path. Pure. */
export function machinePathImports(src: string): string[] {
  const re =
    /(?:\bimport\s*\(\s*|\bfrom\s*|\bimport\s+)["']((?:\/(?:home|Users|root|tmp|var|opt|mnt)\/|[A-Za-z]:[\\/]|file:\/\/\/)[^"']*)["']/g;
  return [...src.matchAll(re)].map((m) => m[1]!);
}

Deno.test("imports: the scan finds machine paths and leaves URL paths alone", () => {
  assertEquals(
    machinePathImports(
      `const a = await import("/home/u/x/mod.ts");\n` +
        `import { b } from "/Users/u/y.ts";\n` +
        `import "C:\\\\aio\\\\z.ts";\n` +
        `const c = await import('/app.js');\n` +
        `import { d } from "../mod.ts";\n`,
    ),
    ["/home/u/x/mod.ts", "/Users/u/y.ts", "C:\\\\aio\\\\z.ts"],
  );
});

Deno.test("imports: no tracked module imports a machine-local absolute path", async () => {
  const out = await new Deno.Command("git", {
    args: ["ls-files", "-z", "--", "*.ts", "*.tsx", "*.js", "*.mjs"],
    cwd: ROOT,
    stdout: "piped",
  }).output();
  const files = new TextDecoder().decode(out.stdout).split("\0").filter(
    Boolean,
  );
  const bad: string[] = [];
  for (const f of files) {
    if (f === "tests/no-machine-absolute-imports.test.ts") continue;
    const src = await Deno.readTextFile(join(ROOT, f));
    for (const spec of machinePathImports(src)) bad.push(`${f}: ${spec}`);
  }
  assertEquals(
    bad,
    [],
    "import it relatively (../mod.ts), never by a path on this machine",
  );
});
