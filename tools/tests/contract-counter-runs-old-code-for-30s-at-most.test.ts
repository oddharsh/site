// aadhar-counter's code-update window is 30s, set in counter/cloudflare.config.ts
// under `unsafe.metadata.code_update_strategy`. cal/src/ledger.ts relies on it:
// during a deploy, the previous Counter code can answer for up to that long.
// Nothing types an `unsafe` block, so deleting it would pass every other check
// while deploys went back to wrangler's default, deferred 300s. This reads the
// projection the deploy uploads and pins the value.
import { assert, test } from "./contract-shared.ts";
import { counterConfig } from "../lib/site-config.ts";

test("aadhar-counter deploys with a 30s deferred code-update window", async () => {
  assert.deepEqual((await counterConfig()).unsafe, {
    metadata: { code_update_strategy: { mode: "deferred", max_delay: 30 } },
  });
});
