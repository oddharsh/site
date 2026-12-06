// workerd-probe.ts — ask the workerd this tree pins one question, in bare workerd.
//
// workerd-zstd-probe.ts and workerd-temporal-probe.ts booted a one-file Worker
// through wrangler's createTestHarness (Miniflare) until 2026-12-05, which held
// them on node (gotcha 38). This writes a one-service capnp config and boots
// the binary workerdBin() resolves for this checkout, so the answer comes from
// the workerd the wrangler pin ships and the canary leg's detached worktree
// reads its own. Nothing is written outside a temp directory removed in a finally.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startWorkerd } from "./workerd-boot.ts";
import { workerdBin } from "./workerd-serve.ts";

/** Fetches `/` from a Worker made of `source` and returns the body text. */
export async function askWorkerd(source: string, compat: { date: string; flags: readonly string[] }): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), "workerd-probe-"));
  try {
    writeFileSync(join(dir, "worker.mjs"), source);
    const flags = compat.flags.map((flag) => JSON.stringify(flag)).join(", ");
    writeFileSync(
      join(dir, "config.capnp"),
      `using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
  services = [(name = "probe", worker = (
    modules = [(name = "worker.mjs", esModule = embed "worker.mjs")],
    compatibilityDate = ${JSON.stringify(compat.date)},
    compatibilityFlags = [${flags}]))],
  sockets = [(name = "http", address = "127.0.0.1:0", http = (), service = "probe")]);
`,
    );
    const workerd = await startWorkerd(["serve", join(dir, "config.capnp")], dir, ["http"], workerdBin());
    try {
      const res = await fetch(`http://127.0.0.1:${workerd.ports.get("http")}/`, { signal: AbortSignal.timeout(60_000) });
      const body = await res.text();
      if (!res.ok) throw new Error(`probe worker answered ${res.status}: ${body.slice(0, 200)}`);
      return body.trim();
    } finally {
      await workerd.stop();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
