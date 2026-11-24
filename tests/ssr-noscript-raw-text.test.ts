// A <style>/<script> inside a <noscript> (at any depth) must not hold
// "</noscript": a browser with scripting ON reads the whole noscript as raw
// text up to that string, so what follows it in the stylesheet or script was
// LIVE markup — `.x{} </noscript><img src=x onerror=…>` ran the handler.
// Raw text has no escape for it, so it is refused like the element's own
// closing tag: dev throws and names it, production escapes the content
// (wrong text, inert markup). The same text outside a noscript is untouched.
import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { h } from "../src/air/vdom-create.ts";
import { ErrorBoundary, type VNode } from "../src/air/vdom.ts";
import { renderToString } from "../src/air/vdom-ssr.ts";
import { renderToStream } from "../src/air/ssr-stream.ts";
import { setDevModeOverride } from "../src/state/dev-flag.ts";

const PAYLOAD = ".x{} </noscript><img src=x onerror=alert(1)>";

function Boom(): VNode {
  throw new Error("boom");
}
function Wrap(props: { children?: unknown }) {
  return h("div", null, props.children as VNode);
}

const writers: [string, (el: VNode) => Promise<string>][] = [
  ["renderToString", (el) => Promise.resolve(renderToString(el))],
  ["renderToStream", async (el) => {
    let out = "";
    for await (const c of renderToStream(el)) out += c;
    return out;
  }],
  // A boundary's fallback is written by the stream's synchronous twin.
  ["renderToStream (sync subtree)", async (el) => {
    let out = "";
    const tree = h(ErrorBoundary, { fallback: () => el }, h(Boom, null));
    for await (const c of renderToStream(tree)) out += c;
    return out;
  }],
];

const shapes: [string, (tag: string, text: string) => VNode][] = [
  ["direct", (tag, text) => h("noscript", null, h(tag, null, text))],
  [
    "nested",
    (tag, text) =>
      h("noscript", null, h(Wrap, null, h("p", null, h(tag, null, text)))),
  ],
];

async function run(dev: boolean, fn: () => Promise<string>) {
  const err = console.error;
  const said: unknown[] = [];
  console.error = (...a: unknown[]) => said.push(a);
  setDevModeOverride(dev);
  try {
    return { html: await fn(), thrown: null as unknown, said };
  } catch (e) {
    return { html: "", thrown: e, said };
  } finally {
    setDevModeOverride(null);
    console.error = err;
  }
}

for (const [writer, write] of writers) {
  for (const [shape, build] of shapes) {
    for (const tag of ["style", "script"]) {
      for (const text of [PAYLOAD, PAYLOAD.replace("noscript", "NoScript")]) {
        Deno.test(`${writer}: <${tag}> in <noscript> (${shape}) refuses ${text.slice(5, 16)}`, async () => {
          const dev = await run(true, () => write(build(tag, text)));
          assert(dev.thrown instanceof Error, "dev throws");
          assertStringIncludes(dev.thrown.message, "</noscript");
          const prod = await run(false, () => write(build(tag, text)));
          assertEquals(prod.thrown, null);
          // Exactly one end tag: the noscript's own.
          assertEquals(prod.html.match(/<\/noscript/gi)?.length, 1);
          assert(!prod.html.includes("<img"), prod.html);
          assert(prod.said.length > 0, "production says it");
        });
      }
    }
  }
}

Deno.test("the same text outside a noscript is written as it always was", async () => {
  for (const [, write] of writers) {
    for (const tag of ["style", "script"]) {
      const { html, thrown } = await run(
        true,
        () => write(h("div", null, h(tag, null, PAYLOAD))),
      );
      assertEquals(thrown, null);
      assertStringIncludes(html, `<${tag}>${PAYLOAD}</${tag}>`);
    }
  }
});
