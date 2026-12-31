// `bun run sim` fakes D1 as empty tables. Its first() answered null to a COUNT,
// where D1 always answers 1 row, so /serendipity threw in the simulator alone and
// every seed that asked for it failed (2026-12-27 to 2026-12-31). CI runs the sim
// only as a control, in a job that can't fail the run.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

test("sim: /serendipity answers over an empty database", () => {
  const dir = mkdtempSync(join(tmpdir(), "sim-serendipity-"));
  try {
    const events = join(dir, "events.json");
    writeFileSync(events, JSON.stringify([{ t: "req", method: "GET", path: "/serendipity" }, { t: "settle" }]));
    const run = spawnSync(process.execPath, ["tools/sim.ts", "--seed", "1", "--events", events], { encoding: "utf8" });
    assert.equal(run.status, 0, run.stdout + run.stderr);
    const { ok, findings, stats } = JSON.parse(run.stdout);
    assert.deepEqual({ ok, findings, requests: stats.requests }, { ok: true, findings: [], requests: 1 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
