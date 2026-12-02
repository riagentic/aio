// The suite checks itself.
//
// A green test proves nothing unless its assertions RAN, on the value they
// claim to be about. Eight audits in one week found tests that passed while
// proving nothing — an assertion inside a loop over an empty collection, an
// `assert(err.length > 0)` that holds for any string, a function compared
// against itself on the release system's integrity primitive.
//
// `scripts/check-vacuous.ts` detects those shapes statically. This runs it as
// part of the ordinary suite, so a new one cannot land while the suite is
// green — which is the only moment anybody would notice.
//
// The known offenders are frozen in that script's LEDGER, which may only get
// SHORTER. Adding one is red. Fixing one is also red, with the line to delete.
//
//   deno task check:vacuous --all           see every offender, ledger included
//   deno task check:vacuous --print-ledger  regenerate the frozen list
import { assertEquals } from "@std/assert";
import {
  blocks,
  LEDGER,
  report,
  scan,
  verdict,
} from "../scripts/check-vacuous.ts";
import { fromFileUrl } from "@std/path";

Deno.test("no vacuous tests: the ledger of tests that prove nothing only shrinks", async () => {
  const root = fromFileUrl(new URL("../", import.meta.url));
  const v = verdict(await scan(root), LEDGER);
  assertEquals(v.added, [], report(v));
  assertEquals(v.fixed, [], report(v));
});

Deno.test("no vacuous tests: a template nested in a `${…}` hole does not end the test early", () => {
  // The inner backtick was read as the outer template's close; the rest of the
  // hole became code, and its `)` ended the block there — the assertion below
  // it unseen, the test reported as proving nothing.
  const src = [
    'Deno.test("nested", async () => {',
    "  const s = `a ${",
    "    JSON.stringify(`${x}/y`)",
    "  }, d);`;",
    "  assertEquals(s, s);",
    "});",
    'Deno.test("next", () => {});',
  ].join("\n");
  const [first, second] = blocks(src);
  assertEquals(first?.name, "nested");
  assertEquals(src.slice(first!.end - 2, first!.end + 1), "\n})");
  assertEquals(second?.name, "next");
});
