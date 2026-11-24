// Convention guard: a test that binds a port takes it from `freePort()`.
//
// The suite used to hand-partition port ranges — `const PORT = 9870 + (Deno.pid
// % 60)` in one file, `9830 + (Deno.pid % 200)` in another, plus fixed 198xx
// constants. Two of those ranges overlapped and two files literally shared
// 19840, so a lingering listener made whichever test ran second fail — a real
// flake we chased (auth-client, 2026-07-25). `freePort()` asks the OS for a port
// that is free right now, which removes the bookkeeping AND the flake class.
import { assert, assertEquals } from "@std/assert";
import { appDirs } from "../src/server/app-dirs.ts";
import { codeMask } from "../aiol/scan.ts";
import { portSliceFor } from "../scripts/test-shards.ts";

// `\w*(?<![A-Za-z])PORT` = a PORT-named const (PORT, TT_PORT, CDP_PORT) and not
// a word that merely contains it (IMPORT_RE).
const PORT_CONST = /^\s*const\s+\w*(?<![A-Za-z])PORT\w*\s*=\s*(.+?);/gm;
// Allowed right-hand sides: freePort(), another already-checked port const, or
// an env/config lookup. A bare literal or a pid formula is the bug.
const OK = /freePort\(\)|PORT|Deno\.env|env\[|opts\.|config\./;

/** Every `*.test.ts` under `dir`, RECURSIVELY. The guard used to read only
 *  the top level, so `tests/sync/integration/multi-client-ws.test.ts` kept a
 *  literal `const PORT = 8971` for a year — the exact class it exists to
 *  refuse — while reporting the suite clean. */
async function* testFiles(dir: string): AsyncGenerator<string> {
  for await (const entry of Deno.readDir(dir)) {
    const path = `${dir}/${entry.name}`;
    if (entry.isDirectory) yield* testFiles(path);
    else if (entry.isFile && entry.name.endsWith(".test.ts")) yield path;
  }
}

Deno.test("tests: every port constant comes from freePort()", async () => {
  const offenders: string[] = [];
  let seenNested = false;
  for await (const path of testFiles("tests")) {
    if (path === "tests/test-ports-are-free.test.ts") continue;
    if (path.split("/").length > 2) seenNested = true;
    const src = await Deno.readTextFile(path);
    for (const m of src.matchAll(PORT_CONST)) {
      const rhs = m[1]!;
      if (/Deno\.pid/.test(rhs) || !OK.test(rhs)) {
        offenders.push(`${path}: ${m[0]!.trim()}`);
      }
    }
  }
  // The walk must actually descend — a guard that quietly stops scanning is
  // the failure mode this test was found in.
  assertEquals(seenNested, true, "the scan reached tests/**/ subdirectories");
  assertEquals(
    offenders,
    [],
    "a hardcoded or pid-derived test port collides sooner or later — use freePort()",
  );
});

/** Constants holding a literal port number that a `port:` option or a
 *  loopback URL then uses — whatever the constant is named. The PORT-named
 *  scan above missed `const P = 19900` (`port: P + 1` … `P + 10`) in
 *  tests/app-modes.test.ts. */
export function literalPortConsts(src: string): string[] {
  const out: string[] = [];
  const lit = /^\s*const\s+([A-Za-z_]\w*)\s*=\s*(\d{4,5})\s*;/gm;
  for (const m of src.matchAll(lit)) {
    const [line, name, n] = m as unknown as [string, string, string];
    if (+n < 1024 || +n > 65535) continue;
    const used = new RegExp(
      String
        .raw`\bport:\s*${name}\b|127\.0\.0\.1:\$\{${name}\b|localhost:\$\{${name}\b`,
    );
    if (used.test(src)) out.push(line.trim());
  }
  return out;
}

Deno.test("literalPortConsts: a literal of any name used as a port is found", () => {
  assertEquals(
    literalPortConsts(
      "const P = 19900;\nawait run({ port: P + 1 });\nfetch(`http://127.0.0.1:${P + 1}`);",
    ),
    ["const P = 19900;"],
  );
  assertEquals(
    literalPortConsts("const LIMIT = 50000;\nrun({ max: LIMIT });"),
    [],
  );
});

Deno.test("tests: no literal port constant of any name feeds a bind", async () => {
  const offenders: string[] = [];
  for await (const path of testFiles("tests")) {
    if (path === "tests/test-ports-are-free.test.ts") continue;
    for (const c of literalPortConsts(await Deno.readTextFile(path))) {
      offenders.push(`${path}: ${c}`);
    }
  }
  assertEquals(
    offenders,
    [],
    "a literal test port collides sooner or later — use freePort()",
  );
});

// Same class of problem, one directory up: an app that persists writes to
// `~/.<appId>` by default (docs/specs/2026-07-26-data-dir-and-updates.md), and a
// test that spawns a real app process inherits that default. One suite run left
// 57 stray dot-dirs in the developer's home — and the state inside them carried
// between runs, which is how a worker-persistence test started asserting 7 where
// it had written 2. `AIO_APPS_DIR` in the task is the fix: it is inherited by
// every child process, so no test can reach the real home. This guards the task
// definitions, because the failure is silent until someone's home is full.
Deno.test("tests: every test task pins AIO_APPS_DIR", async () => {
  const cfg = JSON.parse(await Deno.readTextFile("deno.json")) as {
    tasks: Record<string, string>;
  };
  const offenders = Object.entries(cfg.tasks)
    .filter(([, cmd]) => /(^|\s)deno test\b/.test(cmd))
    .filter(([, cmd]) => !cmd.includes("AIO_APPS_DIR="))
    .map(([name]) => name);
  assertEquals(
    offenders,
    [],
    "a `deno test` task without AIO_APPS_DIR lets a spawned app — and am's " +
      "launch records, which follow it — write into ~/",
  );
});

Deno.test("tests: the suite is running against a pinned data home", () => {
  // Belt to the braces above: proves the var actually reached this process.
  const root = Deno.env.get("AIO_APPS_DIR") ?? "";
  assertEquals(
    root !== "" && root.endsWith(".aio-test-home"),
    true,
    `expected AIO_APPS_DIR to point at the test home, got ${root || "(unset)"}`,
  );
  // am's launch records used to be a second way into the real home; they now
  // live in the app's own directory, so this one variable covers them too.
  const probe = appDirs("pin-probe").launch;
  assertEquals(
    probe.startsWith(root),
    true,
    `expected app paths under the test home, got ${probe}`,
  );
});

/** `src` with every template literal's text blanked (newlines kept, so a
 *  finding still names its line). Read as code, not by pairing backticks: a
 *  backtick in a comment (`am upgrade`, PowerShell's own) or a template
 *  nested in a `${…}` put a pairing regex out of step, and from there on it
 *  blanked the file's CODE and read its fixtures — a child script's
 *  mkdir of `dist` was reported as this suite writing the repo root.
 *  Pure. */
export function blankTemplates(src: string): string {
  const out = src.split("");
  let i = 0;
  const template = (): void => { // from just inside the opening backtick
    while (i < src.length && src[i] !== "`") {
      if (src[i] === "\\") {
        out[i] = " ";
        if (src[i + 1] !== "\n") out[i + 1] = " ";
        i += 2;
      } else if (src[i] === "$" && src[i + 1] === "{") {
        out[i] = out[i + 1] = " ";
        i += 2;
        code(true);
      } else {
        if (src[i] !== "\n") out[i] = " ";
        i++;
      }
    }
    i++; // the closing backtick stays
  };
  // `inExpr`: inside a template's `${…}` — its text is fixture data too, and
  // it ends at the matching `}`.
  const code = (inExpr: boolean): void => {
    let depth = 0;
    // The last significant character: what tells a regex's `/` from a divide.
    let prev = "";
    while (i < src.length) {
      const c = src[i]!;
      const before = prev;
      if (!/\s/.test(c)) prev = c;
      if (c === "/" && src[i + 1] === "/") {
        while (i < src.length && src[i] !== "\n") i++;
      } else if (c === "/" && src[i + 1] === "*") {
        i = src.indexOf("*/", i + 2);
        i = i < 0 ? src.length : i + 2;
      } else if (c === "/" && /^$|[=(,:[!&|?{;]/.test(before)) {
        // A regex literal may hold a quote or a backtick (`/\`\r?\n/`).
        i++;
        for (let cls = false; i < src.length && src[i] !== "\n"; i++) {
          if (src[i] === "\\") i++;
          else if (src[i] === "[") cls = true;
          else if (src[i] === "]") cls = false;
          else if (src[i] === "/" && !cls) break;
        }
        i++;
      } else if (c === '"' || c === "'") {
        const from = i++;
        while (i < src.length && src[i] !== c && src[i] !== "\n") {
          i += src[i] === "\\" ? 2 : 1;
        }
        i++;
        if (inExpr) { for (let k = from; k < i; k++) out[k] = " "; }
      } else if (c === "`") {
        i++;
        template();
      } else if (inExpr && c === "{") {
        depth++;
        i++;
      } else if (inExpr && c === "}") {
        out[i++] = " ";
        if (depth-- === 0) return;
      } else {
        if (inExpr && c !== "\n") out[i] = " ";
        i++;
      }
    }
  };
  code(false);
  return out.join("");
}

Deno.test("blankTemplates: fixture text is blanked whatever it nests — code and comments around it are read as they are", () => {
  // Spelled in two halves: this file is scanned by the gate below.
  const WRITE = "Deno." + "mkdirSync";
  const src = [
    "// run by `am upgrade` — and PowerShell's own ` in a comment",
    "await flow(dir, `" + WRITE + '("dist"); ${',
    '  JSON.stringify(`touch "${marker}"`)',
    "} tail`);",
    WRITE + '("real");',
  ].join("\n");
  const blank = blankTemplates(src);
  assertEquals(blank.length, src.length);
  assertEquals(blank.split("\n").length, 5);
  assert(!blank.includes('"dist"') && !blank.includes("marker"), blank);
  assert(blank.includes(WRITE + '("real");'), blank);
  assert(blank.includes("// run by `am upgrade`"), blank);
});

Deno.test("tests: no test writes into the repo root", () => {
  // A test that writes a file into the shared cwd changes another test's
  // ANSWER. `am.test.ts` wrote `.aio.log` there, and `logPathFor` resolves that
  // exact relative path as its legacy candidate — so
  // `am-log-finds-the-app-log` intermittently asserted against a file a
  // different test file had just created. It passed alone and failed in the
  // suite, which is the shape that makes a release run untrustworthy (and cost
  // a field report an hour of exactly that).
  //
  // Write into a temp dir and give the subprocess `cwd`. There is no case that
  // needs the repo root.
  const offenders: string[] = [];
  for (const e of Deno.readDirSync(new URL("./", import.meta.url))) {
    if (!e.isFile || !/\.test\.tsx?$/.test(e.name)) continue;
    const raw = Deno.readTextFileSync(
      new URL(`./${e.name}`, import.meta.url),
    );
    // A file that takes responsibility for its own cwd is doing the right
    // thing — the relative write then lands in ITS temp dir, which is the
    // pattern this gate exists to encourage.
    if (/Deno\.chdir\(/.test(raw)) continue;
    // Template literals are DATA — fixture SOURCE handed to a scanner or
    // written into a child script — not code this file runs. Blanked with
    // offsets kept, so a real finding still names its line. (Same reasoning as
    // the comment exemption in tests/context-vocabulary.test.ts: a rule that
    // cannot tell a program from a program it is quoting reports noise, and a
    // gate with false positives gets switched off.)
    const src = blankTemplates(raw);
    // A bare relative path handed to a writer — no `join(dir, …)`, no `/tmp`.
    for (
      const m of src.matchAll(
        /Deno\.(?:writeTextFile|writeFile|mkdir|create)(?:Sync)?\(\s*"(\.[^"]*|[A-Za-z0-9_][^"/]*)"/g,
      )
    ) {
      const line = src.slice(0, m.index).split("\n").length;
      offenders.push(`tests/${e.name}:${line} — writes "${m[1]}"`);
    }
  }
  assertEquals(
    offenders,
    [],
    "write into a temp dir and pass it as the subprocess `cwd`; a file in the " +
      "repo root is visible to every other test file:\n  " +
      offenders.join("\n  "),
  );
});

// One `freePort`, not a twin per file. `src/testing/server-test.ts` draws from
// the run's port slice (`AIO_TEST_PORT_SLICE`) when one is set; a local
// "listen on port 0, read the number, close" hands back a number from the OS
// ephemeral range that ANY other process's `port: 0` can be given before the
// caller binds it — "port 45025 already in use" in test:build under load, from
// the twin `tests/e2e-app-harness.ts` carried. Seventeen files had one.

/** Every place in `src` that opens a port-0 listener and closes it within
 *  six lines with nothing awaited in between: a port NUMBER handed on, not a
 *  listener used. A listener held (a test occupying a port, or probing it while
 *  it is up) is not one. Source quoted in a string is not code. Pure; 1-based
 *  lines. */
function portZeroTwins(src: string): number[] {
  const mask = codeMask(src);
  const lines: number[] = [];
  const open =
    /const\s+(\w+)\s*=\s*Deno\.listen\(\s*\{[^}]*\bport\s*:\s*0\b[^}]*\}\s*\)/g;
  for (const m of src.matchAll(open)) {
    if (mask[m.index!] !== 1) continue;
    const at = src.slice(0, m.index).split("\n").length;
    const next = src.slice(m.index! + m[0].length).split("\n").slice(0, 7)
      .join("\n");
    const close = new RegExp(`\\b${m[1]}\\.close\\(\\)`).exec(next);
    if (close && !/\bawait\b/.test(next.slice(0, close.index))) {
      lines.push(at);
    }
  }
  return lines;
}

Deno.test("ports: a port-0 twin is seen; a held listener and quoted source are not", () => {
  assertEquals(
    portZeroTwins(`
function freePort(): number {
  const l = Deno.listen({ port: 0 });
  const port = (l.addr as Deno.NetAddr).port;
  l.close();
  return port;
}
  const k = Deno.listen({ hostname: "127.0.0.1", port: 0 });
  const p = (k.addr as Deno.NetAddr).port;
  k.close(); // nothing listens on it
  const held = Deno.listen({ port: 0, hostname: "127.0.0.1" });
  const owner = (held.addr as Deno.NetAddr).port;
  writeLock({ port: owner });
  await boot();
  await expectRefusal();
  held.close();
  const probed = Deno.listen({ hostname: "127.0.0.1", port: 0 });
  const up = (probed.addr as Deno.NetAddr).port;
  assertEquals(await probe(up), "up");
  probed.close();
  const quoted = \`const q = Deno.listen({ port: 0 }); q.close();\`;
  const fixed = Deno.listen({ port: 8080 });
  fixed.close();
`),
    [3, 8],
  );
});

function* sourceFiles(dir: string): Generator<string> {
  for (const e of Deno.readDirSync(dir)) {
    const path = `${dir}/${e.name}`;
    if (e.isDirectory) {
      if (e.name !== "node_modules") yield* sourceFiles(path);
    } else if (e.isFile && /\.tsx?$/.test(e.name)) yield path;
  }
}

Deno.test("tests: one freePort — no port-0 twin in tests/ or scripts/", () => {
  const twins: string[] = [];
  const read = new Set<string>();
  for (const dir of ["tests", "scripts"]) {
    for (const path of sourceFiles(dir)) {
      if (path === "tests/test-ports-are-free.test.ts") continue;
      // A file that was listed and is gone a moment later is another test's
      // own scratch file (tests/app-flags.test.ts writes one beside itself and
      // removes it), not a source of this tree: listed, deleted, then read
      // here — "No such file" and a red shard, once (2026-10-13).
      let text: string;
      try {
        text = Deno.readTextFileSync(path);
      } catch (e) {
        if (e instanceof Deno.errors.NotFound) continue;
        throw e;
      }
      read.add(path);
      for (const line of portZeroTwins(text)) {
        twins.push(`${path}:${line}`);
      }
    }
  }
  // Both trees, all the way down — a scan that stops short reports clean.
  assertEquals(
    ["scripts/test-shards.ts", "tests/e2e-app-harness.ts"]
      .filter((p) => !read.has(p)),
    [],
  );
  assertEquals(
    [...read].some((p) => p.split("/").length > 2),
    true,
    "the scan reached nested directories",
  );
  assertEquals(
    twins,
    [],
    'import { freePort } from "../src/testing/server-test.ts" — a local ' +
      "`port: 0` twin draws from the OS ephemeral range, outside the run's " +
      "port slice:\n  " + twins.join("\n  "),
  );
});

// …and the slice has to exist. The shard runner sets one per shard
// (scripts/test-shards.ts); the single-process e2e tasks ran with none, so
// their `freePort()` fell back to `port: 0`. Each now has its own range:
// below the shards' (which start at portSliceFor's first port), below the OS
// ephemeral range (which the kernel hands out to every `port: 0`), and apart
// from each other — release-check runs them side by side.
const E2E_TASKS = ["test:build", "test:onboard", "test:e2e", "test:electron"];

/** `[first, last]` of every `deno test` in `task`, null where one has none. */
function taskSlices(task: string): ([number, number] | null)[] {
  return task.split("&&").filter((p) => /\bdeno test\b/.test(p)).map((p) => {
    const m = /\bAIO_TEST_PORT_SLICE=(\d+)-(\d+)\s/.exec(p);
    return m ? [Number(m[1]), Number(m[2])] : null;
  });
}

Deno.test("tests: every e2e task draws its ports from a slice of its own", () => {
  const tasks = (JSON.parse(Deno.readTextFileSync("deno.json")) as {
    tasks: Record<string, string>;
  }).tasks;
  const shardsFrom = Number(portSliceFor(0, 1).split("-")[0]);
  let ephemeralFrom = 32768; // Linux's default floor
  try {
    ephemeralFrom = Number(
      Deno.readTextFileSync("/proc/sys/net/ipv4/ip_local_port_range")
        .trim().split(/\s+/)[0],
    );
  } catch {
    // aio-ok: not Linux — the default floor above is the bound checked
  }
  const ranges: [string, number, number][] = [];
  const problems: string[] = [];
  for (const name of E2E_TASKS) {
    const slices = taskSlices(tasks[name] ?? "");
    if (slices.length === 0) problems.push(`${name}: no \`deno test\` in it`);
    for (const s of slices) {
      if (!s) {
        problems.push(`${name}: a \`deno test\` with no AIO_TEST_PORT_SLICE`);
        continue;
      }
      const [a, b] = s;
      if (a < 1024 || a > b) problems.push(`${name}: ${a}-${b} is not a range`);
      if (b >= shardsFrom) {
        problems.push(`${name}: ${a}-${b} reaches the shards' ${shardsFrom}+`);
      }
      if (b >= ephemeralFrom) {
        problems.push(`${name}: ${a}-${b} reaches the OS ephemeral range`);
      }
      if (!ranges.some(([n, x, y]) => n === name && x === a && y === b)) {
        for (const [n, x, y] of ranges) {
          if (n !== name && a <= y && x <= b) {
            problems.push(`${name}: ${a}-${b} overlaps ${n}'s ${x}-${y}`);
          }
        }
        ranges.push([name, a, b]);
      }
    }
  }
  assertEquals(problems, []);
});
