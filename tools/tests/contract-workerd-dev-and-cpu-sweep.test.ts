// ── multi-worker workerd dev and nanosecond workerd CPU sweep ────────────────
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { request } from "node:http";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { parseDevVars } from "../dev.ts";

test("parseDevVars parses comments, quotes, blanks, and values containing =", () => {
  const parsed = parseDevVars(`
# local secret comment
FOO=bar
QUOTED="hello=world"
SINGLE='a=b=c'
  SPACED = plain value  

INVALID_NO_EQUALS
`);
  assert.deepEqual(parsed, {
    FOO: "bar",
    QUOTED: "hello=world",
    SINGLE: "a=b=c",
    SPACED: "plain value",
  });
});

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

test("multi-worker workerd dev boots site + aadhar-counter in one process and answers /hit", async (t) => {
  if (!process.versions.bun) {
    t.skip("tools/dev.ts runs under bun");
    return;
  }
  const proc = spawn(process.execPath, ["tools/dev.ts", "--port", "0", "--no-watch"], { stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  try {
    const ready = Promise.withResolvers<string>();
    const onChunk = (chunk: Buffer) => {
      output += chunk.toString("utf8");
      const match = /-> (http:\/\/127\.0\.0\.1:\d+)/.exec(output);
      if (match) ready.resolve(match[1]);
    };
    proc.stdout.on("data", onChunk);
    proc.stderr.on("data", onChunk);
    proc.once("exit", (code) => ready.reject(new Error(`dev exited (${code}) before listening:\n${output}`)));
    const url = await Promise.race([
      ready.promise,
      delay(15_000).then(() => {
        throw new Error(`dev timed out:\n${output}`);
      }),
    ]);
    assert.match(output, /site \+ aadhar-counter in one workerd/, "both Workers must boot in one workerd process");

    // Loopback via node:http so no-network.ts's global fetch tripwire stays intact.
    const get = (path: string) =>
      new Promise<{ status: number; body: string }>((done, fail) => {
        const req = request(`${url}${path}`, (res) => {
          let body = "";
          res.setEncoding("utf8");
          res.on("data", (d) => (body += d));
          res.on("end", () => done({ status: res.statusCode ?? 0, body }));
        });
        req.on("error", fail);
        req.end();
      });

    const home = await get("/");
    assert.equal(home.status, 200);
    assert.ok(home.body.includes("aadhar.sh"));

    const hit = await get("/hit?peek=1");
    assert.equal(hit.status, 200);
    assert.match(hit.body, /<svg[^>]*aria-label="visitor \d+"/, "COUNTER Durable Object must answer through the in-process binding");
  } finally {
    proc.kill("SIGTERM");
    await once(proc, "exit");
  }
});
