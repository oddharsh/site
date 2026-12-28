// ── /lens aborts read-only fan-out probes when the caller's signal aborts ────
import { assert, test } from "../../../tools/tests/contract-shared.ts";
import { lensInspect, lensProbe } from "../lens.ts";

// lensInspect parses HTML with HTMLRewriter (Bun and workerd), so test:node
// skips that case while still running the lensProbe control.
const needsParser = { skip: typeof HTMLRewriter === "undefined" && "needs bun's HTMLRewriter" };

async function signingKey() {
  const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  return JSON.stringify(await crypto.subtle.exportKey("jwk", pair.privateKey));
}

test("lensInspect stops before the discovery fan-out when the caller's AbortSignal aborts after the main fetch", needsParser, async () => {
  const urls: string[] = [];
  const controller = new AbortController();
  const RN_SIGNING_KEY_JWK = await signingKey();

  const env = {
    RN_SIGNING_KEY_JWK,
    OUTBOUND_TRANSPORT: async (url: string, init: RequestInit) => {
      urls.push(url);
      if (init.signal?.aborted) {
        throw new DOMException("Aborted", "AbortError");
      }
      // First fetch is robots.txt for the target (from outboundRead), second is
      // the target HTML itself. Abort right as the main page returns so any
      // subsequent discovery/bot-view fan-out must be skipped.
      if (url === "https://abort-test.example/") {
        controller.abort(new DOMException("client hung up", "AbortError"));
        return new Response("<!doctype html><html><head><title>Hi</title></head><body><p>Hello</p></body></html>", {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      }
      return new Response("User-agent: *\nAllow: /\n", {
        status: 200,
        headers: { "content-type": "text/plain" },
      });
    },
  };

  const out = await lensInspect("https://abort-test.example/", env, { signal: controller.signal });
  assert.equal(out.phases.page, true);
  assert.equal(out.phases.discovery, false, "discovery fan-out must not run once the client signal aborted");
  assert.equal(out.phases.botViews, false, "bot-view fan-out must not run once the client signal aborted");
  assert.deepEqual(
    urls,
    ["https://abort-test.example/robots.txt", "https://abort-test.example/"],
    `expected zero fan-out fetches after client abort, got: ${urls.join(", ")}`,
  );
});

test("lensProbe skips outbound fetch when passed an already-aborted signal, and runs normally without one", async () => {
  const seen: string[] = [];
  const RN_SIGNING_KEY_JWK = await signingKey();
  const env = {
    RN_SIGNING_KEY_JWK,
    OUTBOUND_TRANSPORT: async (url: string) => {
      seen.push(url);
      if (url.endsWith("/robots.txt")) {
        return new Response("User-agent: *\nAllow: /\n", { status: 200, headers: { "content-type": "text/plain" } });
      }
      return new Response("ok", { status: 200, headers: { "content-type": "text/plain" } });
    },
  };

  const aborted = AbortSignal.abort(new DOMException("gone", "AbortError"));
  const stopped = await lensProbe("https://probe-abort.example/llms.txt", env, undefined, aborted);
  assert.equal(stopped.ok, false);
  assert.equal(stopped.error, "aborted");
  assert.equal(seen.length, 0, "aborted signal must prevent the probe fetch from starting");

  // Control: without an aborted signal the same probe hits the transport.
  const ran = await lensProbe("https://probe-abort.example/llms.txt", env);
  assert.equal(ran.ok, true);
  assert.ok(seen.includes("https://probe-abort.example/llms.txt"), "control probe must reach transport");
});
