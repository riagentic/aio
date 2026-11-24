// "First name wins" held only in sequence. Two concurrent puts of the same
// bytes both read "no name yet", both wrote their own, and the last write won
// on disk — while the other caller was handed back ITS name, which `info()`
// contradicted a moment later. A put must report the name that is recorded.
import { assert, assertEquals } from "@std/assert";
import { _resetBlobStores, openBlobStore } from "../src/server/blobs.ts";
import { tempDir } from "../src/testing/temp-dir.ts";

Deno.test("blobs: concurrent puts of the same bytes agree on ONE recorded name", async () => {
  const home = await tempDir("aio-blobs-name-race-");
  _resetBlobStores();
  try {
    const store = openBlobStore("blobnamerace", home);
    for (let round = 0; round < 20; round++) {
      const bytes = new TextEncoder().encode(`same bytes ${round}`);
      const names = ["a.txt", "b.txt", "c.txt", "d.txt"];
      const results = await Promise.all(
        names.map((name) => store.put(bytes, { name })),
      );
      const recorded = (await store.info(results[0]!.id))?.name;
      assert(recorded !== undefined, "a name was recorded");
      assertEquals(results.length, names.length);
      for (const r of results) {
        assertEquals(
          r.name,
          recorded,
          `round ${round}: every put must report the name on disk`,
        );
      }
    }
    // No temp metadata is left behind.
    const left: string[] = [];
    for await (const e of Deno.readDir(store.dir)) {
      if (e.name.startsWith(".tmp-")) left.push(e.name);
    }
    assertEquals(left, []);
  } finally {
    _resetBlobStores();
  }
});

// The race above is real but not forced: each put fsyncs its bytes first, and
// on a loaded core those fsyncs finish one after another — then every put
// reads the first one's name and nothing races (measured: 4 of 20 runs on one
// niced core). Here every put is HELD at its "is a name recorded yet?" read
// until all of them have asked, so all of them see "no" and all of them try
// to record: the outcome the first-name-wins record exists for, every run.
Deno.test("blobs: puts that ALL saw no name yet still agree on ONE recorded name", async () => {
  const home = await tempDir("aio-blobs-name-barrier-");
  _resetBlobStores();
  const real = Deno.readTextFile;
  try {
    const store = openBlobStore("blobnamebarrier", home);
    const names = ["a.txt", "b.txt", "c.txt", "d.txt"];
    // Held ONCE: a put that loses reads the winner's name again, unheld.
    const waiting: (() => void)[] = [];
    let released = false;
    Deno.readTextFile =
      (async (path: string | URL, opts?: Deno.ReadFileOptions) => {
        const p = String(path);
        if (!released && p.startsWith(store.dir) && p.endsWith(".json")) {
          // Read first, release after: every put gets the "before" answer.
          const answer = real(path, opts);
          answer.catch(() => {});
          await new Promise<void>((go) => {
            waiting.push(go);
            if (waiting.length === names.length) {
              released = true;
              for (const g of waiting) g();
            }
          });
          return await answer;
        }
        return await real(path, opts);
      }) as typeof Deno.readTextFile;
    const results = await Promise.all(
      names.map((name) =>
        store.put(new TextEncoder().encode("held"), { name })
      ),
    );
    Deno.readTextFile = real;
    const recorded = (await store.info(results[0]!.id))?.name;
    assert(recorded !== undefined, "a name was recorded");
    assertEquals(results.length, names.length);
    for (const r of results) {
      assertEquals(r.name, recorded, "every put must report the name on disk");
    }
  } finally {
    Deno.readTextFile = real;
    _resetBlobStores();
  }
});
