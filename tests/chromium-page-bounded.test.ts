// chromiumPage never waits unbounded on a browser that answers nothing.
//
// Measured on a Mac: a headless Brave opened its DevTools port and then
// answered nothing — not `/json`, not one `Runtime.evaluate`. The suite hung on
// `am-shot-painted-probe` for hours. A fake browser here plays both silences:
// each must end as a prompt, named error, with the "browser" closed.
import "./store-sandbox.ts";
import { assert, assertRejects } from "@std/assert";
import { join } from "@std/path";
import {
  chromiumPage,
  type LaunchedChromium,
} from "../src/testing/chromium.ts";
import { dropTempDir, tempDir } from "../src/testing/temp-dir.ts";

/** A "browser": an idle child process, a profile whose DevToolsActivePort
 *  names `server`'s port, and a close() that records it ran. */
async function fakeBrowser(port: number) {
  const profile = await tempDir("aio-fake-browser-");
  await Deno.writeTextFile(join(profile, "DevToolsActivePort"), `${port}\n/x`);
  const proc = new Deno.Command(Deno.execPath(), {
    args: ["eval", "setTimeout(() => {}, 600_000)"],
    stdin: "null",
    stdout: "null",
    stderr: "null",
  }).spawn();
  let closed = false;
  const browser: LaunchedChromium = {
    proc,
    profile,
    close: async () => {
      if (closed) return;
      closed = true;
      try {
        proc.kill("SIGKILL");
      } catch { /* aio-ok: already gone */ }
      await proc.status;
      await dropTempDir(profile);
    },
  };
  return { browser, wasClosed: () => closed };
}

Deno.test("chromiumPage: a DevTools /json that never answers ends at the deadline, browser closed", async () => {
  const hold: (() => void)[] = [];
  const server = Deno.serve(
    { port: 0, hostname: "127.0.0.1", onListen: () => {} },
    () => new Promise<Response>((r) => hold.push(() => r(new Response("[]")))),
  );
  const { browser, wasClosed } = await fakeBrowser(server.addr.port);
  try {
    const t0 = Date.now();
    await assertRejects(
      () => chromiumPage(browser, 1_500),
      Error,
      "opened no DevTools page within 1500ms",
    );
    assert(Date.now() - t0 < 10_000, `took ${Date.now() - t0}ms`);
    assert(wasClosed(), "the browser was left running");
  } finally {
    for (const go of hold) go();
    await browser.close();
    await server.shutdown();
  }
});

Deno.test("chromiumPage: a page that connects but runs no script is refused by name, browser closed", async () => {
  const server: Deno.HttpServer<Deno.NetAddr> = Deno.serve(
    { port: 0, hostname: "127.0.0.1", onListen: () => {} },
    (req): Response => {
      if (req.headers.get("upgrade") === "websocket") {
        const { socket, response } = Deno.upgradeWebSocket(req);
        socket.onmessage = () => {}; // accepts every command, answers none
        return response;
      }
      return Response.json([{
        type: "page",
        webSocketDebuggerUrl: `ws://127.0.0.1:${server.addr.port}/page`,
      }]);
    },
  );
  const { browser, wasClosed } = await fakeBrowser(server.addr.port);
  try {
    await assertRejects(
      () => chromiumPage(browser, 1_000),
      Error,
      "ran no script",
    );
    assert(wasClosed(), "the browser was left running");
  } finally {
    await browser.close();
    await server.shutdown();
  }
});
