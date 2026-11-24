// amui's CPU chart plots one psStats sample per second. `ps -o %cpu` is the
// LIFETIME average (cpu time / elapsed), so the chart could never show what the
// app is doing NOW: an app that went idle after a busy boot read ~66% while it
// did nothing, and one pegged at 100% after an idle stretch read a fraction.
// Consecutive samples of one process report the cpu used BETWEEN them.
import { assert } from "@std/assert";
import { psStats } from "../amui/src/server/proc.server.ts";

const IDLE_MS = 4000;

const cpuOf = async (pid: number) => (await psStats(pid))?.cpuPct ?? NaN;
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** `code` in a child whose stdout is read until it prints `mark`: the moment
 *  it switches between idle and busy is the child's to say. Counted from the
 *  spawn instead, a loaded box (the mutation gate's four workers) spent the
 *  head start on starting Deno, and the sampled second was not the one the
 *  test meant. */
async function spawnUntil(code: string, mark: string) {
  const child = new Deno.Command(Deno.execPath(), {
    args: ["eval", code],
    stdout: "piped",
    stderr: "null",
  }).spawn();
  const reader = child.stdout.pipeThrough(new TextDecoderStream()).getReader();
  let seen = "";
  while (!seen.includes(mark)) {
    const { value, done } = await reader.read();
    if (done) throw new Error(`the child ended before it said "${mark}"`);
    seen += value;
  }
  // Nothing more is printed; the rest of the pipe is released with it.
  reader.releaseLock();
  child.stdout.cancel().catch(() => {}); // aio-ok: the child prints nothing more
  return child;
}

Deno.test({
  name:
    "amui psStats: a later sample is the cpu used since the previous one, not the lifetime average",
  async fn() {
    // Busy for the first IDLE_MS, then idle for good.
    const child = await spawnUntil(
      `const end = Date.now() + ${IDLE_MS}; while (Date.now() < end) {} console.log("idle"); setTimeout(() => {}, 60000);`,
      "idle",
    );
    try {
      await wait(1000);
      await cpuOf(child.pid); // the first sample of this pid: no interval yet
      await wait(1000);
      const idle = await cpuOf(child.pid);
      assert(
        idle < 20,
        `an idle process read ${idle}% — the lifetime average, not the last second`,
      );
    } finally {
      child.kill("SIGKILL");
      await child.status;
    }
  },
});

Deno.test({
  name: "amui psStats: a process that turns busy after idling reads busy",
  async fn() {
    // What a spinning process gets on THIS machine right now: a whole core
    // when it is idle, a share of one under load (52% in a parallel suite on
    // Windows) — so "busy" is measured against a process that only spins,
    // sampled over the same second, not against a fixed 60%.
    const spinner = await spawnUntil(
      `console.log("spin"); for (;;) {}`,
      "spin",
    );
    let child: Deno.ChildProcess | null = null;
    try {
      child = await spawnUntil(
        `setTimeout(() => { console.log("busy"); for (;;) {} }, ${IDLE_MS});`,
        "busy",
      );
      await wait(500);
      await Promise.all([cpuOf(child.pid), cpuOf(spinner.pid)]);
      await wait(1000);
      const [busy, full] = await Promise.all([
        cpuOf(child.pid),
        cpuOf(spinner.pid),
      ]);
      assert(full > 5, `the reference spinner read ${full}%`);
      // The lifetime average would be about a quarter of it: 1.5 s of
      // spinning in the 5.5 s the process has lived.
      assert(
        busy > full * 0.6,
        `a spinning process read ${busy}% where one that only spins read ${full}% — the lifetime average, not the last second`,
      );
    } finally {
      for (const p of [child, spinner]) {
        try {
          p?.kill("SIGKILL");
        } catch { /* aio-ok: already gone */ }
      }
      await Promise.all([child?.status, spinner.status]);
    }
  },
});
