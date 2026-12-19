// ── secret:version makes an undeployed version the way wrangler did ─────────
import { spawnSync } from "node:child_process";
import { ROOT, assert, test } from "./contract-shared.ts";
import { CF_ACCOUNT } from "../lib/cf.ts";
import { patchSecret } from "../secret-version.ts";

// The request is pinned to what wrangler 4.175.0's `versions secret put` and
// `delete` send (patchLatestWorkerVersionWithSecrets, read 2026-12-18): a merge
// patch on versions/latest. The script-level secrets endpoint would deploy the
// change at once, so the path is the part that must not drift.
const LATEST = `https://api.cloudflare.com/client/v4/accounts/${CF_ACCOUNT}/workers/workers/aadhar-sh/versions/latest`;

function recorder(response: { status: number; body: unknown }) {
  const calls: { url: string; method?: string; headers?: HeadersInit; body: unknown }[] = [];
  const fetch = async (url: string, init: RequestInit) => {
    calls.push({ url, method: init.method, headers: init.headers, body: await new Request(url, init).json() });
    return new Response(JSON.stringify(response.body), { status: response.status });
  };
  return { calls, fetch };
}

test("put sends one merge patch that sets the secret, and returns the new version id", async () => {
  const { calls, fetch } = recorder({ status: 200, body: { success: true, result: { id: "v-new" } } });
  const id = await patchSecret({ name: "ICAL_URL", value: "https://example.test/cal.ics" }, { token: "t0k", fetch });
  assert.equal(id, "v-new");
  assert.deepEqual(calls, [
    {
      url: LATEST,
      method: "PATCH",
      headers: { Authorization: "Bearer t0k", "Content-Type": "application/merge-patch+json" },
      body: {
        env: { ICAL_URL: { type: "secret_text", text: "https://example.test/cal.ics" } },
        annotations: { "workers/message": 'Updated secret "ICAL_URL"' },
      },
    },
  ]);
});

test("delete patches the secret to null", async () => {
  const { calls, fetch } = recorder({ status: 200, body: { success: true, result: { id: "v-del" } } });
  assert.equal(await patchSecret({ name: "BROWSER_RUN_TOKEN", value: null }, { token: "t0k", fetch }), "v-del");
  assert.deepEqual(calls[0]?.body, {
    env: { BROWSER_RUN_TOKEN: null },
    annotations: { "workers/message": 'Deleted secret "BROWSER_RUN_TOKEN"' },
  });
});

test("an API error throws with the status and Cloudflare's errors", async () => {
  const errors = [{ code: 10222, message: "no versions" }];
  const { fetch } = recorder({ status: 400, body: { success: false, errors, result: null } });
  await assert.rejects(patchSecret({ name: "ICAL_URL", value: "x" }, { token: "t0k", fetch }), {
    message: `PATCH ${LATEST} returned 400: ${JSON.stringify(errors)}`,
  });
});

test("wrangler:site refuses both secret spellings before spawning wrangler", () => {
  for (const argv of [
    ["versions", "secret", "put", "ICAL_URL"],
    ["secret", "put", "ICAL_URL"],
  ]) {
    const run = spawnSync(process.versions.bun ? process.execPath : "bun", ["tools/wrangler-site.ts", ...argv], {
      cwd: new URL(ROOT).pathname,
      encoding: "utf8",
    });
    assert.equal(run.status, 2);
    assert.equal(run.stderr, "secrets go through `bun run secret:version put <NAME>` (or `delete <NAME>`), which makes an undeployed version\n");
  }
});
