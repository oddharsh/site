// ── the counter's Build Output carries what its upload metadata needs ───────
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { writeAuxBuildOutput } from "../lib/build-output.ts";
import counter from "../../counter/cloudflare.config.ts";

// cf deploy --prebuilt builds the upload metadata from worker.config.json. On
// 2026-12-07 a fake API caught both uploads: cf's metadata matched wrangler's
// key for key, and without `unsafe` cf sent no code_update_strategy at all, so
// live instances would fall back to the platform's deferred default. The
// exports are the Durable Object's whole declaration: there is no migrations
// list, so dropping Counter here would delete the class on the next deploy.
// The date comes from the config because compat-pin.yml bumps it weekly.
test("aadhar-counter's worker.config.json keeps its exports and update strategy", async () => {
  const { bundleDir } = await writeAuxBuildOutput("counter");
  const { manifest: _manifest, ...config } = JSON.parse(readFileSync(join(bundleDir, "..", "worker.config.json"), "utf8"));
  assert.deepEqual(config, {
    name: "aadhar-counter",
    compatibilityDate: counter.worker.compatibilityDate,
    compatibilityFlags: [],
    observability: { enabled: true },
    workersDev: false,
    previewUrls: false,
    unsafe: { metadata: { code_update_strategy: { mode: "deferred", max_delay: 30 } } },
    exports: { default: { type: "worker" }, Counter: { type: "durable-object", storage: "sqlite" } },
  });
});
