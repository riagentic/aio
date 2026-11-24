// install.sh on a machine with no unzip: a failed DOWNLOAD is said as one.
//
// Measured in the fresh-Ubuntu lab: GitHub answered the deno download with a
// 503, and the installer said "it has no unzip/7z … and no perl to stand in
// for one" on a machine that had perl — the reader was sent to install a tool
// they already had. The no-unzip path now returns 1 only for missing tools and
// names every other failure itself. Runs the script's REAL functions with a
// `curl` that fails like that 503; nothing is downloaded.
import { assert, assertStringIncludes } from "@std/assert";
import { fromFileUrl, join } from "@std/path";
import { dropTempDir, tempDir } from "../src/testing/temp-dir.ts";
import { ownHome } from "./deno-dir-helper.ts";

const REPO = fromFileUrl(new URL("..", import.meta.url)).replace(/[\\/]$/, "");

const hasPerlUnzip = Deno.build.os !== "windows" &&
  (() => {
    try {
      return new Deno.Command("perl", {
        args: ["-MIO::Uncompress::Unzip", "-e", "1"],
        stdout: "null",
        stderr: "null",
      }).outputSync().success;
    } catch {
      return false;
    }
  })();

/** One function of install.sh, verbatim — from its `name() {` to the `}` that
 *  closes it at column 0. */
function fn(src: string, name: string): string {
  const m = new RegExp(`^${name}\\(\\) \\{[\\s\\S]*?^\\}$`, "m").exec(src);
  assert(m, `install.sh has no ${name}()`);
  return m[0];
}

Deno.test({
  name:
    "install.sh: a deno download that fails is named as the download, never as a missing unzip/perl",
  ignore: !hasPerlUnzip, // the branch under test needs perl's unzip module
  async fn() {
    const src = await Deno.readTextFile(join(REPO, "install.sh"));
    const dir = await tempDir("install-dl-cause-");
    try {
      const bin = join(dir, "bin");
      await Deno.mkdir(bin);
      // Fails exactly as `curl -f` does on a 503, and counts its calls.
      await Deno.writeTextFile(
        join(bin, "curl"),
        `#!/bin/sh\necho x >> "${dir}/curl-calls"\necho "curl: (22) The requested URL returned error: 503" >&2\nexit 22\n`,
        { mode: 0o755 },
      );
      const script = [
        `fail() { printf "FAIL %s\\n" "$1" >&2; exit 1; }`,
        `info() { :; }`,
        `deno_target() { echo x86_64-unknown-linux-gnu; }`,
        fn(src, "deno_ok"),
        fn(src, "install_deno_no_unzip"),
        `install_deno_no_unzip`,
        `echo "RETURNED $?"`,
      ].join("\n");
      const r = await new Deno.Command("sh", {
        args: ["-c", script],
        env: {
          ...await ownHome(dir),
          PATH: `${bin}:/usr/bin:/bin`,
          TMPDIR: dir,
          DENO_INSTALL: join(dir, "deno"),
        },
        stdout: "piped",
        stderr: "piped",
      }).output();
      const out = new TextDecoder().decode(r.stdout) +
        new TextDecoder().decode(r.stderr);
      assert(!out.includes("RETURNED"), `it must fail itself:\n${out}`);
      assertStringIncludes(out, "FAIL could not download deno from");
      assert(!/unzip|perl/.test(out), `no tool is blamed:\n${out}`);
    } finally {
      await dropTempDir(dir);
    }
  },
});
