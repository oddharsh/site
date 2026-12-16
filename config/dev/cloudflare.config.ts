// LOCAL DEV: what the site Worker IS under `bun run dev`, written as production
// plus an overlay. Everything not named below (bindings, vars, crons, routes,
// run_worker_first, compatibility, secrets, the account pin) is production's,
// spread in, so the two cannot disagree about anything dev does not mean to
// change. Dev serves DEV_ASSETS_DIRECTORY (tools/lib/site-config.ts).
//
// It replaced a hand-kept wrangler.dev.jsonc on 2026-10-01. That file copied
// about 165 values out of cloudflare.config.ts, and four separate checks (a
// build warning, a contract test, check-infra, and a dev arm in eight more
// tests) existed only to keep the copy honest. They still let it drift: the
// "41 5 * * *" cron was missing for two weeks, and #876 shipped "/dotfiles"
// without the twin. A spread cannot drift, so all four went with it.
//
// WHO READS THIS TODAY. `bun run dev` (tools/dev.ts) projects the pair with
// devSiteConfig() and boots it in bare workerd, with aadhar-counter loaded in
// the same process so COUNTER binds across them. Since 2026-12-07; `cf dev`
// ran it here from 2026-10-05.
//
// Paths here are relative to THIS directory, because that is how wrangler's
// loader resolves them. The projection rebases them to the repository root.
//
// WHAT THE INHERITED BINDINGS DO LOCALLY, since nothing below restates them:
//   - D1, KV and R2 are LOCAL simulations under .wrangler/state, keyed by
//     name, so /inbox and the webmention endpoint work end to end without
//     touching the remote databases. Nothing in local dev reaches the real
//     ones; routes:check:remote runs against a branch preview instead.
//   - The rate limiters count locally, so a dev session exercising /lens never
//     spends the production limiter, and overLensBudget fails open anyway.
//   - Spans open and record nothing (span.isTraced is false; there is no trace
//     backend locally), which is the property lib/trace.ts is built around.
//   - BROWSER, IMAGES and AI are declared `dev: { remote: true }` in
//     production. Bare workerd has no remote proxy, so tools/dev.ts leaves
//     them unbound.
import { defineConfig, exports } from "@cloudflare/config/public";
import prod, { WORKER_SOURCE } from "../../cloudflare.config.ts";

// Dev runs the READABLE Worker source, the file production's build bundles
// from. Read from production's one declaration, so a moved source entry moves
// both configs at once.

// Workers Cache is OFF on every entrypoint in dev, so edit->reload never
// observes a stale cached response. Production enables it for CachedPages.
// Mapped over production's exports rather than listed, so a third entrypoint
// added there is uncached here without an edit; Workflows pass through.
const devExports = Object.fromEntries(
  Object.entries(prod.worker.exports ?? {}).map(([name, decl]) => [
    name,
    decl.type === "worker" ? exports.worker({ ...decl, cache: { enabled: false } }) : decl,
  ]),
);

export default defineConfig({
  ...prod,
  worker: {
    ...prod.worker,
    entrypoint: `../../${WORKER_SOURCE}`,
    cache: { ...prod.worker.cache, enabled: false },
    exports: devExports,
  },
});
