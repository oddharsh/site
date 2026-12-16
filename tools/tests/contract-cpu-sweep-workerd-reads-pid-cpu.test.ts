// ── the workerd CPU sweep reads kernel CPU time, never wall time ─────────────
import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

test("pidCpuMs measures kernel CPU work and ignores idle sleep", async (t) => {
  if (!process.versions.bun) {
    t.skip("pid-cpu.ts uses bun:ffi");
    return;
  }
  const { pidCpuMs } = await import("../lib/pid-cpu.ts");
  const c0 = pidCpuMs(process.pid);
  let sink = 0;
  for (let i = 0; i < 15_000_000; i++) sink += Math.imul(i, 2654435761) >>> 0;
  const spinMs = pidCpuMs(process.pid) - c0;
  assert.ok(sink !== 0 && spinMs > 2, `expected spin loop CPU > 2 ms, measured ${spinMs.toFixed(3)} ms`);

  const c1 = pidCpuMs(process.pid);
  await delay(40);
  const idleMs = pidCpuMs(process.pid) - c1;
  assert.ok(idleMs < 10, `expected 40 ms idle sleep CPU < 10 ms, measured ${idleMs.toFixed(3)} ms`);
});
