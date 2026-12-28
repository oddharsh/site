---
name: og-cards
description: Regenerate the 1200x630 Open Graph and Twitter cards (public/og/) that garage and LWE pages unfurl with, wire og:image into a new page, fix a weak card's hero crop, or rebuild GitHub's repo social preview. Use on "regenerate the OG cards", "the unfurl is a 404", "contract-og-images-resolve failed", "new page needs a card", "the card grabbed prose", "update the social preview".
---

# OG cards

## Regenerate the cards

Every garage + lwe page unfurls as a 1200x630 card showing its live demo floated
on the Bliss desktop (`public/og/<section>-<name>.jpg`), wired via
`og:image`/`twitter:card` in each page's `<head>`. Regenerate when a demo's look
changes or a new page lands:

**Easiest path: run it from the repo.** `.github/workflows/og-cards.yml` does both
commands below on a runner and opens a PR, with an `only` input that maps to
`OG_ONLY` so you can re-bake one card:

```bash
gh api repos/oddharsh/site/actions/workflows/og-cards.yml/dispatches -f ref=main -f 'inputs[only]=<card>'
```

Leave out the `inputs[only]` field to re-bake every card.

It is **dispatch-only on purpose, never scheduled.** The cards capture production
so data-driven demos render populated, and the photo grid, the live counters and
the routing prober are not deterministic between runs, so a nightly job would
open a PR of changed JPEGs every night that meant nothing. `dictionary-roll.yml`
can be nightly because its output is a pure function of what production serves;
this is not that.

By hand:

```bash
bun run og-cards                    # captures LIVE aadhar.sh (data-driven demos render populated)
bun tools/photos/inject-og-meta.ts   # add the meta to any page missing it (idempotent)
# then commit the cards in a PR; merging releases them and purges the edge.
```

- [`gen-og-cards.ts`](../../../tools/photos/gen-og-cards.ts) drives the installed Chrome via `playwright-core` (a
  scripts-only devDep). Hero selector per page lives in the `HERO{}` map at the
  top; a page with no entry (or an essayistic one) falls back to the top of its
  XP window, which still reads well. `garage-vt-b`/`garage-vt-check` are excluded
  (diagnostic harnesses, not shareable).
- Captures **production** by default so the photo grid, live counters, and the
  routing prober come back full, not empty. Point `OG_BASE=http://localhost:8787`
  at a local server to preview a not-yet-deployed page (it self-boots one).
- A card that comes out weak (its hero grabbed prose): add/adjust the page's
  `HERO{}` selector, optionally a `preset` click to populate the demo, re-run.
- The LWE + Garage generators emit the same `og:image` block, so a future
  pipeline-authored page gets the META automatically, and its JPEG still needs
  one `bun run og-cards` run before the URL resolves. Nothing about the page looks
  wrong without it: the meta is correct and the unfurl is a 404.
- **`contract-og-images-resolve` fails until the card exists**, so a page cannot
  merge naming a card nobody made. It reads every `og:image` and `twitter:image`
  in `src/pages/`, plus any `/og/` literal a Worker renderer emits, and requires
  each to be a file in `public/`. It is a test and not a build invariant on
  purpose: for a page not yet deployed, capture with
  `OG_BASE=http://localhost:8787`, which serves `.build/public`, so the build has
  to pass while the card is still missing. Five pages shipped without a card and
  three more named the `.png` cards #841 had re-encoded, before it existed.
- Worker-rendered routes (no static HTML for the generator to walk) live in
  `WORKER_PAGES{}` beside `HERO{}`, with their meta emitted from the page's own
  renderer instead of `inject-og-meta.ts`. `/lens` is one: its card captures a
  live scan of stripe.com, so prewarm the two Browser-Rendering caches first or
  `networkidle` waits them out, and scope the run so the other 45 committed
  JPEGs don't get rewritten with fresh-but-equal pixels:

  ```bash
  curl -s "https://aadhar.sh/lens/shot?url=https%3A%2F%2Fstripe.com%2F" -o /dev/null
  curl -s "https://aadhar.sh/lens/browser?url=https%3A%2F%2Fstripe.com%2F" -o /dev/null
  OG_ONLY=lens bun run og-cards
  ```

## The GitHub repo card

Separate generator, separate size, separate destination. GitHub's social preview
is **1280x640** and it is uploaded through the repository settings, not served by
this site, so it lives in `.github/` rather than `public/og/` and no page links it.

The generator, `gen-repo-card.ts` in `tools/`, was deleted on 2026-12-02 because it
had not run since 2026-08. The committed card in `.github/` stays; restore the
generator with `git show e7b9e2fb:tools/gen-repo-card.ts`.

Two variants ship because the card has two honest jobs:

- `social-preview-card.png` is a composed Luna window on the Bliss wallpaper:
  the name at 96px, one line of subtitle, four measured facts. **This is the one
  uploaded to GitHub**, because it is the one that survives a Slack thumbnail,
  where a whole desktop reads as blue mush.
- `social-preview-desktop.png` is the LIVE homepage at 2:1, full bleed. No copy
  at all: desktop icons, the window, the taskbar, real photos. It is generated on
  demand and **deliberately not committed**: the homepage draws a random 12 of
  158 photos per request, so every run would land a different image in the diff,
  the same non-determinism that keeps `og-cards.yml` dispatch-only. Restore
  the generator when you want one for a talk or a post.

The chips are COUNTED from `config/site-manifest.json` and
`public/images/hashes.json` rather than typed, because a card outlives most of what
it describes. The wallpaper and the window icon are read out of `src/styles/luna.css`
and `src/pages/index.html` for the same reason, so there is no second copy of either.

Nothing in the pipeline uploads it: GitHub exposes no API for the social preview.
Settings, then Social preview, then upload the PNG by hand.
