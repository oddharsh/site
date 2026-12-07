#!/usr/bin/env bun
// bun tools/workerd-temporal-probe.ts
//
// Does the workerd that THIS tree's wrangler ships expose a Temporal whose
// clock agrees with Date.now(), under production's compatibility date and
// flags? It prints one JSON line, `{ present, skewMs, date }`, and
// `interpretTemporalProbe` in lib/upstream-watches.ts is what reads it.
//
// WHY IT EXISTS. V8's Temporal is compiled into workerd and switched off, and
// no compatibility flag turns it on (measured 2026-09-23 on 1.20260921.1).
// Cloudflare has shipped it once already: cloudflare/workerd#6907 exposed a
// Temporal whose `Now` read epoch 0 during requests, and the revert took two
// attempts. Every `typeof Temporal` guard in Worker code silently switched
// paths that week. serendipity.ts had two such guards and dropped them for
// Date, so the site no longer changes behaviour when this flips; this probe
// is how the canary leg notices that it did.
//
// The CLOCK is half the answer on purpose. "Present" alone would read landed
// on exactly the build #6907 describes, which is the one build this repository
// most needs to hear about as NOT landed.
//
// It boots the Worker in bare workerd (lib/workerd-probe.ts), as
// workerd-zstd-probe.ts does, on the binary `workerdBin()` resolves for the tree
// this file sits in: the pinned tree's from the repository root, the
// candidate's from the detached worktree the canary leg installs into. Nothing
// is written outside a temp directory it removes.

import { askWorkerd } from "./lib/workerd-probe.ts";
import { siteConfig } from "./lib/site-config.ts";

const WORKER = `
export default {
  fetch() {
    const present = typeof Temporal !== "undefined";
    let skewMs = null;
    if (present) {
      try { skewMs = Number(Temporal.Now.instant().epochMilliseconds) - Date.now(); } catch (_e) { skewMs = null; }
    }
    return Response.json({ present, skewMs });
  },
};
`;

// Production's date and flags, read from the tree under test, because the
// question is what the SITE's Worker would see rather than what the newest
// compatibility date allows.
const site = await siteConfig();
const body = await askWorkerd(WORKER, { date: site.compatibility_date, flags: site.compatibility_flags });
console.log(JSON.stringify({ ...JSON.parse(body), date: site.compatibility_date }));
