// ── workerd-boot resolves the native binary, keeping --control-fd=3 intact ──
// When workerd's postinstall has not replaced bin/workerd with a hardlink to
// the platform executable, bin/workerd is a Node shim that spawns the native
// binary via execFileSync(..., { stdio: "inherit" }). That only inherits fds
// 0-2 and drops fd 3, causing `--control-fd=3: Bad file descriptor (os error 9)`.
// resolveNativeWorkerd loads workerd/lib/main.js directly so fd 3 reaches the
// native binary without a Node wrapper in between.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assert, test } from "./contract-shared.ts";
import { resolveNativeWorkerd, startWorkerd } from "../lib/workerd-boot.ts";
import { workerdBin } from "../lib/workerd-serve.ts";

test("resolveNativeWorkerd unwraps the workerd package bin shim to the native executable", () => {
  const shim = workerdBin();
  const native = resolveNativeWorkerd(shim);
  assert.ok(native.length > 0, "resolved native workerd path should be non-empty");
  // A native Mach-O/ELF/PE executable never starts with a Node shebang.
  const head = readFileSync(native).subarray(0, 32).toString("utf8");
  assert.ok(!head.startsWith("#!/usr/bin/env node"), `${native} is still a Node shim, which drops --control-fd=3`);
});

test("resolveNativeWorkerd leaves non-workerd paths untouched", () => {
  const custom = "/tmp/nonexistent-custom-workerd-stub";
  assert.equal(resolveNativeWorkerd(custom), custom);
});

/** A folder with a one-Worker config. */
function probe(): string {
  const dir = mkdtempSync(join(tmpdir(), "workerd-boot-fd3-"));
  writeFileSync(join(dir, "worker.mjs"), "export default { fetch() { return new Response('ok'); } };");
  writeFileSync(
    join(dir, "config.capnp"),
    `using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
  services = [(name = "probe", worker = (
    modules = [(name = "worker.mjs", esModule = embed "worker.mjs")],
    compatibilityDate = "2026-09-01"))],
  sockets = [(name = "http", address = "127.0.0.1:0", http = (), service = "probe")]);
`,
  );
  return dir;
}

test("startWorkerd receives the bound socket port over --control-fd=3 and stops cleanly", async () => {
  const dir = probe();
  try {
    const boot = await startWorkerd(["serve", join(dir, "config.capnp")], dir, ["http"], workerdBin(), 15_000);
    try {
      const port = boot.ports.get("http");
      assert.ok(typeof port === "number" && port > 0, `expected bound ephemeral port on fd 3, got ${String(port)}`);
    } finally {
      await boot.stop();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a run that dies on an error takes its workerd with it", async () => {
  const dir = probe();
  try {
    const script = `const { startWorkerd } = await import(${JSON.stringify(import.meta.resolve("../lib/workerd-boot.ts"))});
await startWorkerd(["serve", "config.capnp"], ${JSON.stringify(dir)}, ["http"]);
throw new Error("planted");`;
    const run = spawn("bun", ["-e", script], { stdio: ["ignore", "ignore", "pipe"] });
    let said = "";
    run.stderr.on("data", (chunk) => (said += chunk));
    // workerd inherits stderr, so the pipe closes only once workerd is gone too.
    const [status] = await once(run, "close", { signal: AbortSignal.timeout(20_000) });
    assert.equal(status, 1);
    assert.match(said, /planted/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
