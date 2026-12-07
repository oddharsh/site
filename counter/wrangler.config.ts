// The TOOLING half of aadhar-counter's config: how wrangler builds and uploads,
// as opposed to what the Worker is (cloudflare.config.ts). `--x-new-config`
// reads both files from this directory.
import { defineWranglerConfig } from "wrangler/experimental-config";

export default defineWranglerConfig({
  // Declared rather than inherited: wrangler d6b1c82 (workers-sdk#16231,
  // pinned from #1304) flipped the default to upload, so every deploy since
  // already sends this map. Kept on to match the site's other four Workers;
  // the bundle is unminified, so Workers Logs reads the same lines either way.
  uploadSourceMaps: true,
});
