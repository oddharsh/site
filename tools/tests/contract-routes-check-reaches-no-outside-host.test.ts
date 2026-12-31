// routes:check boots workerd with DEAD_PROXY, so no row can depend on a host this
// repo doesn't run. That holds only while workerd sends fetch() through HTTP_PROXY
// and HTTPS_PROXY, which it has since 1.20261223.1 and its release notes never mention. A pin that stopped would put routes:check back
// on the network with every row still passing, so this checks the proxy itself.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEAD_PROXY, bootWorker } from "../lib/workerd-boot.ts";
import { ROOT, assert, test } from "./contract-shared.ts";

// .invalid never resolves (RFC 6761), so an answer can only come from the proxy.
const WORKER = `export default {
  async fetch(request) {
    const scheme = new URL(request.url).pathname.slice(1);
    try {
      return new Response(await (await fetch(scheme + "://outside.invalid/")).text());
    } catch {
      return new Response("refused");
    }
  },
};`;

async function outside(proxy: string): Promise<{ http: string; https: string }> {
  const dir = mkdtempSync(join(tmpdir(), "routes-offline-"));
  try {
    const main = join(dir, "index.js");
    writeFileSync(main, WORKER);
    const worker = await bootWorker({ config: { name: "offline-probe", main, compatibility_date: "2026-12-17" }, trigger: false, proxy });
    try {
      return { http: await (await worker.fetch("/http")).text(), https: await (await worker.fetch("/https")).text() };
    } finally {
      await worker.stop();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const needs = typeof Bun === "undefined" && "the boot bundles its Worker with Bun.build";
test("workerd sends every outside fetch to the proxy it is booted with", { skip: needs }, async () => {
  const seen: string[] = [];
  const proxy = createServer((req, res) => {
    seen.push(`${req.method} ${req.url}`);
    res.end("from the proxy");
  });
  proxy.on("connect", (req, socket) => {
    seen.push(`CONNECT ${req.url}`);
    socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
  });
  await new Promise<void>((resolve) => {
    proxy.listen(0, "127.0.0.1", resolve);
  });
  try {
    const address = proxy.address();
    if (address === null || typeof address === "string") throw new Error("the proxy has no port");
    const answers = await outside(`http://127.0.0.1:${address.port}`);
    assert.equal(answers.http, "from the proxy");
    assert.deepEqual([...new Set(seen)], ["GET http://outside.invalid/", "CONNECT outside.invalid:443"]);
  } finally {
    proxy.close();
  }
});

test("routes:check hands both of its boots the proxy that refuses", () => {
  const source = readFileSync(new URL("tools/check-routes-workerd.ts", ROOT), "utf8");
  assert.equal(source.match(/await (?:startWorkerd|bootSite)\(.*DEAD_PROXY/g)?.length, 2);
  assert.equal(source.match(/await (?:startWorkerd|bootSite)\(/g)?.length, 2);
  assert.equal(DEAD_PROXY, "http://127.0.0.1:9");
});

// The run has no way out if this fails: the preload refuses every fetch, and the
// proxy refuses whatever the preload misses.
test("the route sweep asks for an address before it sends anything", () => {
  const sweep = spawnSync("bun", ["--preload", "./tools/lib/no-network.ts", "tools/verify-routes.ts"], {
    cwd: ROOT,
    encoding: "utf8",
    env: { ...process.env, HTTP_PROXY: DEAD_PROXY, HTTPS_PROXY: DEAD_PROXY },
  });
  assert.equal(sweep.stderr, "verify-routes: name the address to check: http://localhost:8788 for a local Worker, https://aadhar.sh for production\n");
  assert.equal(sweep.status, 2);
});
