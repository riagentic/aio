// `openFile(base, rel)` accepted ANY `base` from a dispatch, so readFile's
// "outside project" check was relative to whatever the caller named:
// `openFile($HOME, ".<appId>/app.key")` read a secret into synced cell state
// (and from there into the DOM and every connected client). Only a root amui
// itself offers — a listed project directory, or the selected app's runtime /
// repo root — is opened now.
import { assert, assertEquals } from "@std/assert";
import { testCell } from "../src/testing/cell-test.ts";
import { manager } from "../amui/src/manager.ts";
import { _resetInstanceVerify } from "../src/am/am-http.ts";
import { dropTempDir, tempDir } from "../src/testing/temp-dir.ts";

testCell(
  manager,
  "amui openFile refuses a base that is not a listed project directory",
  async (t) => {
    const sandbox = await tempDir("amui-openbase-");
    const home = `${sandbox}/home`;
    const proj = `${sandbox}/roots/proj`;
    await Deno.mkdir(`${home}/.someapp`, { recursive: true });
    await Deno.mkdir(proj, { recursive: true });
    await Deno.writeTextFile(`${home}/.someapp/app.key`, "SECRET-KEY-BYTES");
    await Deno.writeTextFile(
      `${proj}/deno.json`,
      JSON.stringify({ title: "proj", imports: { aio: "../mod.ts" } }),
    );
    await Deno.writeTextFile(`${proj}/README.txt`, "hello from proj");
    const keys = ["AMUI_ROOTS", "HOME"] as const;
    const prev = keys.map((k) => Deno.env.get(k));
    Deno.env.set("AMUI_ROOTS", `${sandbox}/roots`);
    Deno.env.set("HOME", home);
    _resetInstanceVerify();
    try {
      await t.send.discover();
      await t.send.openFile(home, ".someapp/app.key");
      let s = t.getState();
      assertEquals(s.fileContent, null, "a secret was read into state");
      assert(/not a listed project/.test(s.fileNotice ?? ""), s.fileNotice!);
      // A listed project still opens.
      const row = s.projects.find((p) => p.name === "proj");
      assert(row, "fixture not discovered");
      await t.send.openFile(row.path, "README.txt");
      s = t.getState();
      assertEquals(s.fileContent, "hello from proj", s.fileNotice ?? "");
    } finally {
      keys.forEach((k, i) => {
        const v = prev[i];
        if (v === undefined) Deno.env.delete(k);
        else Deno.env.set(k, v);
      });
      _resetInstanceVerify();
      await dropTempDir(sandbox);
    }
  },
);

// Discovery lists every RUNNING instance by its cwd — a compiled app started
// from a file manager runs in $HOME. That row is no project (`meta.isAio`
// false), so its path must not qualify as an openFile base.
testCell(
  manager,
  "amui openFile refuses the cwd of a running non-project instance ($HOME)",
  async (t) => {
    const sandbox = await tempDir("amui-openbase-cwd-");
    const home = `${sandbox}/home`;
    await Deno.mkdir(`${home}/.someapp`, { recursive: true });
    await Deno.writeTextFile(`${home}/.someapp/app.key`, "SECRET-KEY-BYTES");
    try {
      t.init({
        projects: [{
          id: `${home}#someapp#`,
          path: home,
          name: "someapp",
          meta: {
            name: "",
            version: null,
            target: null,
            tasks: {},
            isAio: false,
            entry: null,
          },
          running: { appId: "someapp", pid: 1, port: 1, status: "ready" },
          git: false,
        }],
      });
      await t.send.openFile(home, ".someapp/app.key");
      const s = t.getState();
      assertEquals(s.fileContent, null, "a secret was read into state");
      assert(/not a listed project/.test(s.fileNotice ?? ""), s.fileNotice!);
    } finally {
      await dropTempDir(sandbox);
    }
  },
);

// Defense in depth at the read: even from a legitimate base, a rel path that
// lands in a dot-folder app home (`.<x>/` holding app.key or aio's home
// signature) — directly or through a symlink — is refused.
Deno.test("amui readFile refuses a dot-folder app home under the base", async () => {
  const { readFile } = await import("../amui/src/server/proc.server.ts");
  const sandbox = await tempDir("amui-readfile-apphome-");
  const home = `${sandbox}/home`;
  const proj = `${sandbox}/proj`;
  try {
    await Deno.mkdir(`${home}/.someapp`, { recursive: true });
    await Deno.mkdir(`${home}/.otherapp/data`, { recursive: true });
    await Deno.mkdir(`${proj}/.cfg`, { recursive: true });
    await Deno.writeTextFile(`${home}/.someapp/app.key`, "SECRET-KEY-BYTES");
    await Deno.writeTextFile(`${home}/.otherapp/data/meta.json`, "{}");
    await Deno.writeTextFile(`${home}/.otherapp/notes.txt`, "PRIVATE");
    await Deno.writeTextFile(`${proj}/.cfg/settings.txt`, "plain dot-dir");
    await Deno.symlink(`${home}/.someapp`, `${proj}/link`);
    for (const rel of [".someapp/app.key", ".otherapp/notes.txt"]) {
      const r = await readFile(home, rel);
      assertEquals(r.ok, false, `${rel} was read`);
      assertEquals(r.content, undefined);
    }
    const viaLink = await readFile(proj, "link/app.key");
    assertEquals(viaLink.ok, false, "a symlink reached an app home");
    // A dot-folder that is no app home still opens.
    const ok = await readFile(proj, ".cfg/settings.txt");
    assertEquals(ok.content, "plain dot-dir", ok.error);
  } finally {
    await dropTempDir(sandbox);
  }
});

// `<dot>/data` a FILE (`.vscode/data`): the lstat of `data/meta.json` fails
// NotADirectory — no app home is there, so the folder's files still open.
Deno.test("amui readFile opens a dot-folder whose `data` is a file", async () => {
  const { readFile } = await import("../amui/src/server/proc.server.ts");
  const proj = await tempDir("amui-readfile-datafile-");
  try {
    await Deno.mkdir(`${proj}/.vscode`);
    await Deno.writeTextFile(`${proj}/.vscode/data`, "not a dir");
    await Deno.writeTextFile(`${proj}/.vscode/settings.json`, "{}");
    const r = await readFile(proj, ".vscode/settings.json");
    assertEquals(r.content, "{}", r.error);
  } finally {
    await dropTempDir(proj);
  }
});
