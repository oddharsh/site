// aadhar-counter: hosts the Counter Durable Object for aadhar-sh.
// tools/lib/build-output.ts bundles it, so it has no wrangler.config.ts.
//
// This replaced wrangler.jsonc on 2026-12-07. `cf migrate` (1.0.0-rc.7)
// translated every key but one and refused `durable_objects.code_update_strategy`
// as manual work; that key is carried below under `unsafe.metadata`. The PR
// that made the move compared the upload from both configs byte for byte.
//
// Deployed by its own Workers Builds trigger on `production` since 2026-10-05
// (docs/MAINTENANCE.md, "Auxiliary Workers deploy themselves"), and always with
// a full deploy: a Durable Object lifecycle change is refused by a version
// upload (error 10211). Since 2026-12-07 the trigger runs .github/deploy-cf.sh
// with WORKER_DIR=counter: tools/lib/build-output.ts bundles src/index.ts and
// writes .cloudflare/output/v1/ here, and `cf deploy --prebuilt` uploads it.
// The workstation equivalent, from the repository root:
//
//   bun tools/lib/build-output.ts counter && (cd counter && node ../node_modules/cf/bin/cf deploy --prebuilt --provision=false)
//
// wrangler refuses to deploy from a directory holding that tree, so delete
// counter/.cloudflare before any `wrangler deploy` here.
//
// Counter was transferred here from aadhar-sh on 2026-09-29, in five
// alternating deploys: the site declared Counter in exports (#1004), this
// Worker expected it, the site marked it transferred and bound it here (#1006),
// this Worker became a plain sqlite class, and the site dropped the class code
// and tombstone (#1009). The namespace kept its id throughout, so the odometer
// and every coffee slot claim are the same objects they were in aadhar-sh. The
// sequence and both rehearsals are in the "Moving Counter out" section that
// CLAUDE.md carried until #1126 (`git show c3af691b^:CLAUDE.md`).
import { defineConfig, defineWorker, exports } from "@cloudflare/config/public";

const worker = defineWorker({
  name: "aadhar-counter",

  // The class runs under THIS Worker's compatibility settings since the
  // transfer, so they match aadhar-sh's date and flags, minus the
  // webcrypto_modern_algorithms flag aadhar-sh added on 2026-10-01 for
  // AadharshBot's ML-DSA signing, which nothing here calls. A drift here changes
  // the runtime the odometer and the slot claims run on without touching them.
  // Kept aligned by `bun run compat:pin`.
  compatibilityDate: "2026-11-29",
  compatibilityFlags: [],

  entrypoint: "./src/index.ts",
  workersDev: false,
  previewUrls: false,
  observability: { enabled: true },

  // HOW LIVE INSTANCES TAKE NEW CODE, declared rather than inherited. Since
  // workers-sdk#15658 (pinned from #945) every deploy sends a strategy, and an
  // unset one means "deferred, up to 300s". "homepage-visits" takes a request
  // on every homepage view, so it rarely idles and would sit out the full 300s
  // on old code while aadhar-sh, built from the same production commit, already
  // runs the new. Every request here is one storage read or write and the class
  // keeps nothing in memory, so 30s is room for in-flight work to finish while
  // keeping that window short. Not measured: the window is the platform's cap,
  // and nothing in this repo observes it.
  //
  // UNSAFE BECAUSE THE NEW SCHEMA HAS NO FIELD for it (checked on
  // @cloudflare/config 1.0.0-rc.7 and wrangler's convertToolingConfig, both
  // 2026-12-07). Wrangler copies every `unsafe.metadata` key over the upload
  // metadata it built, so this replaces the default strategy in place; a
  // Worker with Durable Object exports always takes that upload path. Without
  // this block the deploy silently goes back to deferred 300s.
  unsafe: {
    metadata: { code_update_strategy: { mode: "deferred", max_delay: 30 } },
  },

  exports: {
    default: exports.worker(),
    Counter: exports.durableObject({ storage: "sqlite" }),
  },
});

export default defineConfig({
  // Must equal the root cloudflare.config.ts's accountId, for the reason it
  // gives. check-infra fails on drift and reads the value with a line-anchored
  // regex (AUX_CONFIGS in tools/lib/infra-compare.ts), so keep `accountId:` on
  // a line of its own.
  accountId: "1c99acdb6141579023fb97d24261ea58",
  worker,
});
