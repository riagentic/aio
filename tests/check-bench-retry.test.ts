// The perf gate measures a red metric AGAIN before it fails — and only then.
//
// `check:bench` compares each metric's p10 with a committed floor. One attempt
// on a shared machine is not "how fast can this go": the same build measured
// boot at 11–14 ms and at 9.4 ms minutes apart, with the floor at 10. A gate
// that is red by the neighbour's build is a gate people stop running, which is
// how the floor could sit broken for nine releases with nobody told. So a red
// metric is measured alone up to four times more, each a pause after the last
// (back to back they all fall into one busy moment), and the BEST attempt is
// judged; a real regression is red every time.
import { assert, assertEquals } from "@std/assert";
import {
  measureWithRetries,
  type Metric,
  overFloor,
  RETRIES,
  RETRY_GAP_MS,
} from "../scripts/check-bench.ts";

const m = (p10: number): Metric => ({
  unit: "ms",
  p10,
  min: p10,
  median: p10,
  p95: p10,
  n: 5,
});
const noWait = () => Promise.resolve();
const FLOORS = { boot: 10, "patch-10k": 6.8, absent: 1 };

Deno.test("check:bench — a metric over its floor is red; a missing one is not retried", () => {
  assertEquals(
    overFloor({ boot: m(15), "patch-10k": m(3) }, FLOORS),
    ["boot"],
  );
  assertEquals(overFloor({ boot: m(10), "patch-10k": m(6.8) }, FLOORS), []);
});

Deno.test("check:bench — a red metric is measured again, alone, and the best attempt is judged", async () => {
  const asked: (string[] | undefined)[] = [];
  const said: string[] = [];
  const waited: [number, number][] = [];
  const runs: Record<string, Metric>[] = [
    { boot: m(15), "patch-10k": m(3) }, // the suite: boot red
    { boot: m(17) }, // worse: the first attempt stays the best
    { boot: m(9) }, // the machine went quiet: within the floor
  ];
  const { metrics, retried } = await measureWithRetries(
    (only) => {
      asked.push(only);
      return Promise.resolve(runs[asked.length - 1]!);
    },
    FLOORS,
    (l) => said.push(l),
    (ms) => {
      waited.push([asked.length, ms]);
      return Promise.resolve();
    },
  );
  // A pause before EACH retry, and none before the suite.
  assertEquals(waited, [[1, RETRY_GAP_MS], [2, RETRY_GAP_MS]]);
  assert(RETRY_GAP_MS >= 10_000, "longer than one busy moment");
  assertEquals(asked, [undefined, ["boot"], ["boot"]]);
  assertEquals(metrics.boot!.p10, 9);
  assertEquals(metrics["patch-10k"]!.p10, 3, "a green metric is left alone");
  assertEquals(retried, { boot: 2 });
  assertEquals(overFloor(metrics, FLOORS), []);
  // Each retry is said, with the machine's load beside it.
  assertEquals(said.length, 2);
  assertEquals(/^retry 1\/4: boot — load /.test(said[0]!), true, said[0]);
});

Deno.test("check:bench — a real regression is still red after every retry, and a green run is never re-measured", async () => {
  let calls = 0;
  const red = await measureWithRetries(
    () => {
      calls++;
      return Promise.resolve({ boot: m(20 - calls), "patch-10k": m(3) });
    },
    FLOORS,
    undefined,
    noWait,
  );
  assertEquals(calls, 1 + RETRIES, "exactly the suite plus the retries");
  assertEquals(red.metrics.boot!.p10, 15, "the best attempt, and it is red");
  assertEquals(overFloor(red.metrics, FLOORS), ["boot"]);

  calls = 0;
  await measureWithRetries(
    () => {
      calls++;
      return Promise.resolve({ boot: m(8), "patch-10k": m(3) });
    },
    FLOORS,
    undefined,
    noWait,
  );
  assertEquals(calls, 1);
});
