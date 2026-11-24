// State a component sets during its OWN render (React's "storing information
// from previous renders") is rendered by the server too, and hydration claims
// that markup in the same pass. The client re-ran such a body before
// committing; the server did not, so `renderToString` emitted the stale value
// (`<b>-1</b>` where React emits `<b>5</b>`) and hydrate fixed it one render
// later — a visible flash. Same bound as the client: 25 passes, then "too many
// re-renders".
import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { Window } from "happy-dom";
import { closeWindow } from "../src/testing/close-window.ts";
import { type ComponentFn, h, renderToString } from "../src/air/vdom.ts";
import { renderToStream } from "../src/air/ssr-stream.ts";
import {
  _setDocument,
  _unmount,
  hydrate,
  setDevMode,
  useId,
} from "../src/air/aio-renderer.ts";
import { useState } from "../src/air/compat.ts";
import { collectHead, useHead } from "../src/air/head.ts";

let bodies = 0;
function Shown(props: { n: number }) {
  bodies++;
  const id = useId();
  const [shown, setShown] = useState(-1);
  if (shown !== props.n) setShown(props.n);
  return h("b", { id }, String(shown));
}
const App = (() => h(Shown, { n: 5 })) as unknown as ComponentFn;
const tick = () => new Promise((r) => setTimeout(r, 10));

Deno.test("renderToString renders state set during render", () => {
  assertEquals(renderToString(h(App, null)), '<b id=":r0:">5</b>');
});

Deno.test("renderToStream renders state set during render", async () => {
  let html = "";
  for await (const chunk of renderToStream(h(App, null))) html += chunk;
  assertEquals(html, '<b id=":r0:">5</b>');
});

Deno.test("a re-run pass's head is the only one collected", () => {
  function Page() {
    const [id, setId] = useState("draft");
    if (id !== "42") setId("42");
    useHead({ link: [{ rel: "alternate", href: `/p/${id}` }] });
    return h("p", null, id);
  }
  assertEquals(renderToString(h(Page, null)), "<p>42</p>");
  const head = collectHead();
  assertStringIncludes(head, "/p/42");
  assert(!head.includes("/p/draft"), head);
});

Deno.test("an unconditional set during a server render stops at the client's bound", () => {
  let n = 0;
  function Loop() {
    const [v, setV] = useState(0);
    setV(++n);
    return h("i", null, String(v));
  }
  let err: unknown;
  try {
    renderToString(h(Loop, null));
  } catch (e) {
    err = e;
  }
  assert(err instanceof Error, "the server render throws");
  assertStringIncludes(err.message, "too many re-renders");
  assertEquals(n, 26); // 1 render + 25 re-runs, then the throw
});

Deno.test("hydrate claims that markup in one pass, with no divergence and no extra render", async () => {
  const win = new Window();
  const doc = win.document as unknown as Document;
  _setDocument(doc);
  const g = globalThis as Record<string, unknown>;
  const dev = g.__aioDev;
  const warn = console.warn;
  const warns: string[] = [];
  try {
    g.__aioDev = true;
    setDevMode(false);
    setDevMode("auto");
    console.warn = (...a: unknown[]) => warns.push(a.map(String).join(" "));
    const host = doc.createElement("div");
    doc.body.appendChild(host);
    host.innerHTML = renderToString(h(App, null));
    const b = host.firstChild;
    bodies = 0;
    const m = hydrate(host, App);
    await tick();
    assertEquals(host.innerHTML, '<b id=":r0:">5</b>');
    assert(host.firstChild === b, "the server's node was claimed");
    assertEquals(bodies, 2); // the render that set it + the one that shows it
    assertEquals(warns, []);
    _unmount(m);
  } finally {
    console.warn = warn;
    g.__aioDev = dev;
    setDevMode(false);
    setDevMode("auto");
    await closeWindow(win);
  }
});
