// check:release's version triple reads the README badge. The final release
// labels itself `v1.0.28-final` there while the package version stays `1.0.28`:
// both spellings name THIS version; any other version does not.
import { assert } from "@std/assert";
import { readmeBadgeShows } from "../scripts/release-check.ts";

Deno.test("check:release: the README badge may read v<VERSION> or v<VERSION>-final", () => {
  assert(readmeBadgeShows("<code>v1.0.28</code>", "1.0.28"));
  assert(readmeBadgeShows("x <code>v1.0.28-final</code> ·", "1.0.28"));
  assert(readmeBadgeShows("<code>v1.0.27-beta</code>", "1.0.27-beta"));
  assert(!readmeBadgeShows("<code>v1.0.27-beta</code>", "1.0.28"));
  assert(!readmeBadgeShows("<code>v1.0.28-beta</code>", "1.0.28"));
  assert(!readmeBadgeShows("<code>v1.0.280</code>", "1.0.28"));
  assert(!readmeBadgeShows("v1.0.28-final", "1.0.28"));
});
