// The served tree's path has one owner, ASSETS_DIRECTORY in
// tools/lib/site-config.ts, which the upload (tools/lib/build-output.ts) and
// the projection `workerd serve` boots both read. Until 2026-12-07 the upload
// hardcoded ".build/public" beside wrangler.config.ts's `assetsDirectory`, two
// copies nothing compared. wrangler.config.ts still carries a third copy for
// wrangler; this holds it to the owner until that file is deleted, and goes
// with it.
import { assert, test } from "./contract-shared.ts";
import { ASSETS_DIRECTORY, siteConfig } from "../lib/site-config.ts";
import wranglerConfig from "../../wrangler.config.ts";

test("wrangler.config.ts serves the tree ASSETS_DIRECTORY names", () => {
  assert.equal(ASSETS_DIRECTORY, ".build/public");
  assert.ok("assetsDirectory" in wranglerConfig, "wrangler.config.ts exports a plain object");
  assert.equal(wranglerConfig.assetsDirectory, ASSETS_DIRECTORY);
});

test("the projection workerd serve boots reads ASSETS_DIRECTORY", async () => {
  assert.equal((await siteConfig()).assets.directory, ".build/public");
});
