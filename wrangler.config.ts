// The TOOLING half of the site Worker's config: how wrangler builds and uploads
// it. What the Worker IS lives in cloudflare.config.ts beside this file. Both
// replaced wrangler.jsonc on 2026-09-28.
import { defineWranglerConfig } from "wrangler/experimental-config";

export default defineWranglerConfig({
  // tools/build.ts runs before every upload or deploy, so `wrangler deploy`,
  // `bun run deploy:direct` and Workers Builds all ship the minified shells +
  // luna.css. In Workers Builds, leave the dashboard's separate Build command
  // blank and set its Deploy command to the `bash .github/deploy-wrangler.sh
  // versions upload` recorded in config/infra.json under `release`. That wrapper
  // runs the installed Wrangler entrypoint under Node, which Wrangler requires,
  // and adds `--x-new-config` because this file exists; Wrangler then owns this
  // one build instead of running it twice. Local dev must NOT use this config (it
  // would pay the full public/ -> .build copy on every reload); config/dev/wrangler.config.ts
  // is its tooling, serving source code and staged .dev-assets.
  //
  // BUILD_CACHE=0: anything wrangler publishes is built cold. The local build
  // cache (tools/lib/build-cache.ts) is off in CI and Workers Builds already;
  // this extends that to a hand-run `deploy:direct` or `versions upload`, so no
  // published byte ever comes from a cache entry.
  build: { command: "BUILD_CACHE=0 bun tools/build.ts" },
  assetsDirectory: ".build/public",

  // The build bundles and minifies the Worker itself (tools/build.ts step 9,
  // Bun.build then oxc; tools/lib/worker-bundle.ts has the measurements), so
  // wrangler uploads .build/worker/index.js as it is. That retired the esbuild
  // settings this block used to carry: `minify` (2026-08-16, 274.45 -> 227.67
  // KiB gzip) and `keepNames: false` (2026-08-28, 8.42 KiB of gzip across 717
  // helper calls). Neither applies to a file wrangler does not bundle. The
  // second decision still holds: oxc keeps no function names either, and
  // nothing in the Worker reads a function or class NAME at runtime. Every
  // `.name` in src/worker, cal/src and serendipity is a data field or a
  // platform error's name (`"TimeoutError"` in lens.ts and lib/clef.ts),
  // rechecked 2026-12-06. The Workflows and entrypoints resolve by EXPORT
  // NAME, which minification keeps.
  noBundle: true,
  // Uploaded source maps retain original stack locations in Workers Logs
  // without shipping to clients. Wrangler finds the build's map through the
  // bundle's `//# sourceMappingURL=` comment.
  uploadSourceMaps: true,

  // Left on, `wrangler dev` and `wrangler build` write an inferred-Env .d.ts into
  // .cloudflare/types/; the site's programs read config/.generated instead.
  types: { generate: false },
});
