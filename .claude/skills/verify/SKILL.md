---
name: verify
description: Prove a change works in the running site before calling it done. Boots the site in bare workerd, exercises what changed, tries something that should fail, sweeps the touched pages in a browser, and reports the output or a screenshot. Use after any change to a page, route, island, style or Worker handler, before opening a PR, and on "verify this", "check it works", "/verify", "does the page still render", "screenshot the change".
---

# Verify a change

`bun run check:fast` and the push gate prove the code compiles, lints and passes its contracts. They don't prove a page renders or a control does anything. This skill does, in four steps. Report each step's literal output, and name any step you skipped and why. A step you didn't run never counts as a pass.

## 0. Install

```bash
bun install --frozen-lockfile
```

Three dependencies are private GitHub repos (`spokeshave`, `av2-tone`, `timbrado`). A cloud session that can't reach them prints `failed to download ... 403 Forbidden`. Dev (step 1) still boots without them; the build does not, so step 3 then fails with `Cannot find package 'spokeshave'`. Say so in the report, skip step 3, and let CI's `validate` run it.

## 1. Exercise what changed

```bash
bun run dev        # http://127.0.0.1:8787, ready in ~10 s; a source edit rebundles and restarts
```

Run it in the background, wait for the `dev:` line, then hit the routes the change touches:

```bash
curl -s -o /dev/null -w '%{http_code} %{content_type}\n' http://127.0.0.1:8787/<path>
```

For anything visual, take a screenshot at phone and desktop widths and look at it before you report it. Run this from the scratchpad, not the repo:

```bash
bun -e 'const {chromium}=require("playwright");const b=await chromium.launch();
for (const w of [390,1280]) { const p=await b.newPage({viewport:{width:w,height:844},deviceScaleFactor:2});
await p.goto("http://127.0.0.1:8787/<path>"); await p.screenshot({path:`shot-${w}.png`,fullPage:true}); }
await b.close()'
```

Local state lives in `.wrangler/workerd-dev/data`; delete it to reset. Dev has no production data: empty KV, R2 and D1, and no `BROWSER`, `IMAGES` or `AI` binding. Never point a check at production to fill that gap.

## 2. Try something that should fail

Each change gets one input that must be refused, and the report shows the refusal. Examples: a subpath that doesn't exist returns 404, a form or JSON endpoint given a malformed body returns 4xx with no write, a control with JavaScript off degrades the way the page says it does. If nothing about the change can fail, say that in one line.

## 3. Sweep the touched pages

Against the running dev server, in Chrome, at phone width (one page took 19 s on 2026-12-18):

```bash
bun run browser:check -- --base http://127.0.0.1:8787 --only /<path>,/<path> --viewport phone
```

The rest need the build, and each one builds or boots its own copy:

```bash
bun run perf-budget && bun run routes:check              # the route oracle, as CI's validate runs it
bun run browser:check -- --changed origin/main --sample 5
bun run act:check -- --changed origin/main --sample 5    # operates every control on the reached pages
```

Don't run `tools/verify-routes.ts` against dev. Dev serves source, so every markdown twin, island marker and brotli row fails: 62 hard failures on a clean `main` (2026-12-18). The oracle is only honest against the built bundle, which is what `routes:check` serves.

## 4. After the push

```bash
bun run routes:check:remote    # the remote-only rows, on this commit's preview URL; needs gh, no Cloudflare login
```

It waits for the branch's Workers Builds preview. CI runs it too, but it isn't a required check, so read its result yourself.

## Report

One line per step: the command, pass or fail with its count, and the screenshot paths. Stop `bun run dev` by its process id when you're done.
