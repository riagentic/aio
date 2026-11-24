// A no-deps useEffect runs after EVERY render, even when the previous run's
// cleanup throws. The commonest case is `useEffect(async () => …)`: its
// Promise is not a cleanup (the deps form ignores it), and calling it threw
// "c is not a function" before the effect was recreated — so every other
// render skipped the effect. React logs run 0..3 for three clicks.
import { assertEquals, assertStringIncludes } from "@std/assert";
import { Window } from "happy-dom";
import { h, useEffect, useState } from "../src/air.ts";
import { _setDocument, _unmount, mount } from "../src/air/aio-renderer.ts";
import { closeWindow } from "../src/testing/close-window.ts";

const tick = () => new Promise((r) => setTimeout(r, 5));

async function clicks(
  use: (log: string[], n: number) => void,
): Promise<{ log: string[]; errors: unknown[] }> {
  const win = new Window({ url: "https://localhost" });
  _setDocument(win.document);
  const root = win.document.createElement("div");
  win.document.body.appendChild(root);
  const log: string[] = [];
  const errors: unknown[] = [];
  const origError = console.error;
  console.error = (...a: unknown[]) => errors.push(a);
  let bump!: () => void;
  function App() {
    const [n, setN] = useState(0);
    bump = () => setN(n + 1);
    use(log, n);
    return h("b", null, String(n));
  }
  try {
    const hd = mount(root, App);
    await tick();
    for (let i = 0; i < 3; i++) {
      bump();
      await tick();
    }
    _unmount(hd);
  } finally {
    console.error = origError;
    await closeWindow(win);
  }
  return { log, errors };
}

Deno.test("async no-deps useEffect runs after every render", async () => {
  const { log, errors } = await clicks((log, n) => {
    // The types refuse an async effect (as React's do); untyped code and a
    // cast still pass one.
    // deno-lint-ignore require-await
    useEffect(
      (async () => {
        log.push(`run ${n}`);
      }) as () => void,
    );
  });
  assertEquals(log, ["run 0", "run 1", "run 2", "run 3"]);
  assertEquals(errors, []); // a Promise is not a cleanup: nothing to report
});

Deno.test("a throwing no-deps cleanup is reported and the effect still re-runs", async () => {
  const { log, errors } = await clicks((log, n) => {
    useEffect(() => {
      log.push(`run ${n}`);
      return () => {
        throw new Error(`cleanup ${n}`);
      };
    });
  });
  assertEquals(log, ["run 0", "run 1", "run 2", "run 3"]);
  // Each of the three replaced runs' cleanups threw, and each one is named.
  for (const k of [0, 1, 2]) {
    assertStringIncludes(errors.join("\n"), `cleanup ${k}`);
  }
});

Deno.test("a throwing deps cleanup is reported and the effect still re-runs", async () => {
  const { log, errors } = await clicks((log, n) => {
    useEffect(() => {
      log.push(`run ${n}`);
      return () => {
        throw new Error(`cleanup ${n}`);
      };
    }, [n]);
  });
  assertEquals(log, ["run 0", "run 1", "run 2", "run 3"]);
  // Each of the three replaced runs' cleanups threw, and each one is named.
  for (const k of [0, 1, 2]) {
    assertStringIncludes(errors.join("\n"), `cleanup ${k}`);
  }
});

Deno.test("a cleanup and the run after it both throwing: both are reported", async () => {
  const { log, errors } = await clicks((log, n) => {
    useEffect(() => {
      log.push(`run ${n}`);
      if (n === 1) throw new Error("run 1 threw");
      return () => {
        throw new Error(`cleanup ${n}`);
      };
    }, [n]);
  });
  assertEquals(log, ["run 0", "run 1", "run 2", "run 3"]);
  const text = errors.join("\n");
  assertStringIncludes(text, "cleanup 0");
  assertStringIncludes(text, "run 1 threw");
});
