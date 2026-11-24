// tests/e2e-shared-queue-chromium.test.ts — two real tabs of one origin share
// the offline queue, and no write of it is based on a stale read.
//
// Chromium hands each tab localStorage from a cache in its own renderer
// process; another tab's write reaches it a moment later. That lag is what
// lost a twin's queued op, and what let a removed op come back (measured with
// the first case below run on the localStorage queue: a removed op read back
// by round 2, 3 runs of 3). The browser's queue now lives in IndexedDB
// (src/sync/idb-storage.ts), whose readwrite transactions run one at a time
// across tabs and read what the last one committed. Here the real module runs
// in two tabs — separate renderer processes — that queue ops and take each
// other's out at full speed, with no waiting between them.
import { assert, assertEquals } from "@std/assert";
import { fromFileUrl } from "@std/path";
import * as esbuild from "esbuild";
import { findBrowser } from "./e2e-harness.ts";
import { freePort } from "../src/testing/server-test.ts";
import { chromiumPage, launchChromium } from "../src/testing/chromium.ts";
import { cdpConnect, type CdpSession } from "../src/media/cdp.ts";

const BROWSER = findBrowser();
const ROOT = fromFileUrl(new URL("..", import.meta.url));

/** The page's script: the browser's queue as `queue()`, and the older
 *  build's (localStorage, as released in 1.0.27) as `legacyQueue()`. */
async function bundle(): Promise<string> {
  try {
    const out = await esbuild.build({
      stdin: {
        contents: `
          import { createSyncOpStorage } from "./src/sync/idb-storage.ts";
          import { createLocalStorageOpStorage } from "./tests/sync/fixtures/browser-storage-1.0.27.ts";
          globalThis.queue = () => createSyncOpStorage("q");
          globalThis.legacyQueue = () => createLocalStorageOpStorage("q");`,
        resolveDir: ROOT,
        loader: "ts",
      },
      bundle: true,
      format: "esm",
      platform: "browser",
      write: false,
    });
    return out.outputFiles[0]!.text;
  } finally {
    await esbuild.stop();
  }
}

async function evaluate(s: CdpSession, expression: string): Promise<unknown> {
  const r = await s.call("Runtime.evaluate", {
    expression,
    awaitPromise: true,
    returnByValue: true,
  }) as { result: { value?: unknown }; exceptionDetails?: unknown };
  if (r.exceptionDetails) {
    throw new Error(`page threw: ${JSON.stringify(r.exceptionDetails)}`);
  }
  return r.result.value;
}

/** Two tabs of one origin — separate renderer processes, each with its own
 *  localStorage cache — whose `q` is made by `makeA` / `makeB`. */
async function twoTabs(
  makeA: string,
  makeB: string,
  fn: (a: CdpSession, b: CdpSession) => Promise<void>,
): Promise<void> {
  const js = await bundle();
  const port = freePort();
  const ac = new AbortController();
  const server = Deno.serve(
    { port, hostname: "127.0.0.1", signal: ac.signal, onListen: () => {} },
    (req) =>
      new URL(req.url).pathname === "/q.js"
        ? new Response(js, { headers: { "content-type": "text/javascript" } })
        : new Response(
          `<!doctype html><script type="module" src="/q.js"></script>`,
          { headers: { "content-type": "text/html" } },
        ),
  );
  const url = `http://127.0.0.1:${port}/`;
  const browser = await launchChromium(BROWSER!, [
    "--remote-debugging-port=0",
    url,
  ]);
  const sessions: CdpSession[] = [];
  try {
    const a = await chromiumPage(browser);
    sessions.push(a);
    const { targetInfo: { targetId: aId } } = await a.call(
      "Target.getTargetInfo",
    ) as { targetInfo: { targetId: string } };
    // The second tab is opened `noopener`: an opener would share its process,
    // and its localStorage cache with it. Not through DevTools: `/json/new`
    // and `Target.createTarget` both fail in the guest window a Windows test
    // browser runs in ("Could not create new page", Edge 158), and headless
    // Chromium refuses a second URL on its command line.
    await a.call("Runtime.evaluate", {
      expression: `window.open(${JSON.stringify(url)}, "_blank", "noopener")`,
      userGesture: true,
    });
    const devtools = Number(
      (await Deno.readTextFile(`${browser.profile}/DevToolsActivePort`))
        .split("\n")[0],
    );
    let other: string | undefined;
    for (let i = 0; i < 200 && !other; i++) {
      const pages = await (await fetch(`http://127.0.0.1:${devtools}/json`))
        .json() as {
          id: string;
          type: string;
          webSocketDebuggerUrl?: string;
        }[];
      other = pages.find((t) =>
        t.type === "page" && t.id !== aId && t.webSocketDebuggerUrl
      )?.webSocketDebuggerUrl;
      if (!other) await new Promise((r) => setTimeout(r, 50));
    }
    assert(other, "the browser opened no second tab");
    const b = await cdpConnect(other);
    sessions.push(b);
    for (const [s, make] of [[a, makeA], [b, makeB]] as const) {
      for (let i = 0; i < 200; i++) {
        if (await evaluate(s, `typeof globalThis.queue === "function"`)) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      await evaluate(s, `(globalThis.q = globalThis.${make}(), 1)`);
    }
    await fn(a, b);
  } finally {
    for (const s of sessions) await s.close().catch(() => {});
    await browser.close();
    ac.abort();
    await server.finished;
  }
}

/** In a tab: save `save`, take `drop` out (if any), read the queue back. */
const round = (save: string[], drop: string | null = null) =>
  `(async () => {
  for (const id of ${JSON.stringify(save)}) {
    await globalThis.q.saveOp({ id, cell: "c", action: "add", payload: id,
      hlc: [1, 0, "p"], confirmed: false, _clientTs: Date.now() });
  }
  ${drop ? `await globalThis.q.pruneStale("c", ${JSON.stringify(drop)});` : ""}
  return (await globalThis.q.loadOps("c")).map((o) => o.id);
})()`;

const read = async (s: CdpSession) =>
  (await evaluate(s, round([])) as string[]).sort();

Deno.test({
  name:
    "shared queue in Chromium: two tabs queueing and removing at once lose nothing and bring nothing back",
  ignore: BROWSER === null,
  fn: () =>
    twoTabs("queue", "queue", async (a, b) => {
      assertEquals(
        await evaluate(
          a,
          `(async () => {
            await globalThis.q.loadOps("c");
            return (await indexedDB.databases()).map((d) => d.name);
          })()`,
        ),
        ["q"],
        "the queue is in IndexedDB, not the localStorage fallback",
      );
      // Rounds: A queues a_i and x_i; B queues b_i and, at the same moment,
      // takes x_{i-1} out — A's op, on purpose — and both read the queue.
      const removed = new Set<string>();
      const saved = new Set<string>();
      for (let i = 0; i < 60; i++) {
        const drop = i > 0 ? `x${i - 1}` : null;
        const [readA, readB] = await Promise.all([
          evaluate(a, round([`a${i}`, `x${i}`])),
          evaluate(b, round([`b${i}`], drop)),
        ]) as [string[], string[]];
        for (const id of [`a${i}`, `x${i}`, `b${i}`]) saved.add(id);
        if (drop) {
          assert(!readB.includes(drop), `round ${i}: B read ${drop} back`);
        }
        for (const id of [...readA, ...readB]) {
          assert(!removed.has(id), `round ${i}: ${id} came back`);
        }
        if (drop) removed.add(drop);
      }
      const want = [...saved].filter((id) => !removed.has(id)).sort();
      assertEquals(await read(a), want, "A's queue at the end");
      assertEquals(await read(b), want, "B's queue at the end");
    }),
});

Deno.test({
  name:
    "shared queue in Chromium: during a deploy, an older build's tab and a new one queueing at once lose nothing",
  ignore: BROWSER === null,
  fn: () =>
    twoTabs("legacyQueue", "queue", async (old, b) => {
      const all = new Set<string>();
      for (let i = 0; i < 60; i++) {
        await Promise.all([
          evaluate(old, round([`o${i}`])),
          evaluate(b, round([`n${i}`])),
        ]);
        all.add(`o${i}`).add(`n${i}`);
      }
      // The older tab repairs what a write from a stale read dropped when the
      // write reaches it; the new one imports on its next read. Settle.
      const want = [...all].sort();
      let gotB: string[] = [];
      let gotOld: string[] = [];
      for (let i = 0; i < 100; i++) {
        [gotB, gotOld] = [await read(b), await read(old)];
        if (gotB.join() === want.join() && gotOld.join() === want.join()) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      assertEquals(gotB, want, "the new tab's queue (IndexedDB)");
      assertEquals(gotOld, want, "the older tab's queue (localStorage)");
      // The new tab sends the older tab's ops (their acks): they never come
      // back into its queue, whatever the older tab writes next.
      await evaluate(
        b,
        `(async () => {
          for (let i = 0; i < 60; i++) await globalThis.q.confirmOp("c", "o" + i);
          await globalThis.q.pruneConfirmed("c");
        })()`,
      );
      await evaluate(old, round(["late"]));
      const news = [...all].filter((id) => id.startsWith("n"));
      for (let i = 0; i < 100; i++) {
        gotB = await read(b);
        if (gotB.includes("late")) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      assertEquals(gotB, [...news, "late"].sort(), "imported once, no o_i");
    }),
});
