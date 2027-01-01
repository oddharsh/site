// ── encodeBody, measured in the runtime that implements it ────────────────────
// gotcha 13. The rebuild walker in contract-the-speculation-ledger.test.ts
// holds every `new Response(<other>.body, init)` to a shape it calls safe, and
// those shapes are claims about workerd rather than about JavaScript:
//
//   new Response(r.body, r)                        keeps encodeBody
//   new Response(r.body, { status, headers })      drops it, body encoded twice
//   the same, with init.encodeBody set again       keeps it (assets.ts's carry)
//
// undici implements no encodeBody, so neither runner in this suite could check
// any of them, and the walker says so: the SOURCE was the only place the
// invariant could be held "without booting a Worker". This file boots one in
// bare workerd, the binary the pinned wrangler resolves (tools/lib/workerd-boot.ts,
// which booted it through wrangler's createTestHarness until 2026-12-05), so it
// checks the claims themselves, and a wrangler pin that moves the asymmetry fails here
// instead of shipping as a double-encoded body. The walker still owns coverage
// of every call site; this owns the rules it applies.
//
// Measured 2026-09-22 on node 26.9.0 before a line of this was written, against
// a 17,600-byte payload: the untouched and response-init rows came back as the
// plain payload, the object-init row came back as 13 bytes of STILL-BROTLI, and
// the same held through the harness's listening socket as well as in-process,
// and again on 2026-12-05 through bare workerd's socket.
// That control row is what makes the other rows mean anything: it proves the
// instrument can see a second layer when there is one.
//
// The Worker is written into a temp directory rather than committed under
// tools/fixtures, because that directory is exempt from typecheck coverage on
// the grounds that it holds frozen DATA (tools/typecheck.ts), and a fixture
// Worker is code. It imports the real lib/security.ts, so the /security-headers rows
// run production's withSecurityHeaders inside workerd.
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { brotliCompressSync, brotliDecompressSync } from "node:zlib";
import { parseJsonc } from "../lib/jsonc.ts";
import { bootWorker } from "../lib/workerd-boot.ts";
import { ROOT, assert, test } from "./contract-shared.ts";
import { configText } from "./contract-config.ts";

// Every shape the walker has an opinion about, plus production's own wrapper
// on each kind of response it is handed: one the Worker built, which it stamps in
// place, and one that came through a binding, whose headers are immutable, which
// it rebuilds.
//
// A binding row is the only kind that can see a flag set by hand on that rebuild.
// The runtime has already decoded a body that came through a binding or fetch(),
// so `encodeBody: "manual"` sends it plain under `content-encoding: br`. Until
// 2026-12-26 the wrapper did that, and both binding rows fail on that version.
const workerSource = (security, assets) => `
import { withSecurityHeaders } from ${JSON.stringify(security)};
import { servePrecompressedShell } from ${JSON.stringify(assets)};
import { WorkerEntrypoint } from "cloudflare:workers";

const encoded = (bytes, type) => new Response(bytes, {
  encodeBody: "manual",
  headers: { "content-encoding": "br", "content-type": type },
});

const HTML = "text/html; charset=utf-8";
const SHAPES = {
  "/untouched": (r) => r,
  "/response-init": (r) => new Response(r.body, r),
  "/object-init": (r) => new Response(r.body, { status: r.status, headers: r.headers }),
  "/security-headers": (r) => withSecurityHeaders(r, "/"),
  "/security-headers-noindex": (r) => withSecurityHeaders(r, "/", { noindex: true }),
};
const BOUND = "/through-a-binding";

export class Untouched extends WorkerEntrypoint {
  async fetch(request) {
    return encoded(await request.arrayBuffer(), HTML);
  }
}

export default {
  async fetch(request, env, ctx) {
    const { pathname } = new URL(request.url);
    if (pathname === "/shell-fallback") {
      const bytes = await request.arrayBuffer();
      const target = new Request("https://example.test/a/nav.12345678.js", { headers: { "available-dictionary": "invalid" } });
      const env = { ASSETS: { fetch: async (r) => new URL(r.url).pathname.endsWith(".br") ? new Response(null, { status: 404 }) : encoded(bytes, "text/javascript") } };
      return servePrecompressedShell(target, env, new URL(target.url));
    }
    const shape = SHAPES[pathname.replace(BOUND, "")];
    if (!shape) return new Response("unknown shape", { status: 404 });
    return shape(pathname.endsWith(BOUND) ? await ctx.exports.Untouched.fetch(request) : encoded(await request.arrayBuffer(), HTML));
  },
};
`;

// What a client holds after honouring content-encoding exactly once. The
// loopback door hands the bytes and the header back as sent, so this does the
// one decode the header asks for: what a browser would render.
async function decodedOnce(response) {
  const bytes = Buffer.from(await response.arrayBuffer());
  if (response.headers.get("content-encoding") !== "br") return bytes;
  try {
    return brotliDecompressSync(bytes);
  } catch {
    return Buffer.from("content-encoding says br and the bytes aren't");
  }
}

test("encodeBody survives every rebuild shape the walker allows, measured in the pinned workerd", async () => {
  const PAGE = Buffer.from("<p>encodeBody, carried or lost</p>\n".repeat(500));
  const BROTLI = brotliCompressSync(PAGE);

  // Production's flags rather than a default: compatibility_flags carries
  // new_module_registry, and a runtime behaviour measured under different
  // flags would be a measurement of a different runtime.
  const site = parseJsonc(await configText("cloudflare.config.ts"));
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "encodebody-")));
  let stop: (() => Promise<void>) | undefined;
  try {
    writeFileSync(
      join(dir, "worker.js"),
      workerSource(fileURLToPath(new URL("src/worker/lib/security.ts", ROOT)), fileURLToPath(new URL("src/worker/lib/assets.ts", ROOT))),
    );
    const worker = await bootWorker({
      config: {
        name: "encodebody-probe",
        main: join(dir, "worker.js"),
        compatibility_date: site.compatibility_date,
        compatibility_flags: site.compatibility_flags,
      },
      trigger: false,
    });
    stop = worker.stop;
    const send = (path) =>
      worker.fetch(path, {
        method: "POST",
        body: BROTLI,
        headers: { "accept-encoding": "br" },
      });

    // THE CONTROL, first, because every row after it reads as a pass for a
    // broken instrument too. An object init must leave one brotli layer behind
    // after the client's decode, and exactly one: decoding it again yields the
    // page. If this row ever reads as the plain page, workerd changed the
    // asymmetry and the walker's RECORDED entries need re-reading, not this row.
    const lost = await decodedOnce(await send("/object-init"));
    assert.notDeepEqual(
      lost,
      PAGE,
      "an object-init rebuild came back clean, so either workerd now preserves encodeBody " +
        "through a plain init (re-read gotcha 13 and the walker's rules) or this probe stopped " +
        "seeing the second layer",
    );
    assert.deepEqual(brotliDecompressSync(lost), PAGE, "the object-init body should be the page wrapped in exactly one extra brotli layer");

    for (const path of ["/untouched", "/response-init"]) {
      assert.deepEqual(await decodedOnce(await send(path)), PAGE, `${path}: a client decoding once did not get the page back`);
    }

    const shell = await send("/shell-fallback");
    assert.equal(shell.headers.get("cdn-cache-control"), "no-store");
    assert.deepEqual(await decodedOnce(shell), PAGE, "shell identity fallback double-encoded an already compressed response");

    // Production's wrapper. The header assertions are what stop these rows
    // passing vacuously: a withSecurityHeaders that bailed before its rebuild
    // would hand the body through untouched and read exactly like a carry.
    for (const path of [
      "/security-headers",
      "/security-headers-noindex",
      "/security-headers/through-a-binding",
      "/security-headers-noindex/through-a-binding",
    ]) {
      const secured = await send(path);
      assert.ok(secured.headers.get("content-security-policy"), `${path}: withSecurityHeaders did not stamp its headers, so this row proves nothing`);
      assert.equal(secured.headers.has("x-robots-tag"), path.includes("noindex"), `${path}: the noindex branch ran on the wrong row`);
      assert.equal(secured.headers.get("content-encoding"), "br", `${path}: the body lost its encoding, so this row proves nothing`);
      assert.deepEqual(await decodedOnce(secured), PAGE, `${path}: withSecurityHeaders sent a body its content-encoding doesn't describe`);
    }
  } finally {
    await stop?.();
    rmSync(dir, { recursive: true, force: true });
  }
});
