# Review instructions

Rules for Code Review and `/code-review` on this repo. Project context lives in
CLAUDE.md, which reviews read too; this file only changes how a review judges
and reports.

## What counts as Important

Post a finding as Important only when it is one of these:

- **Wrong behavior a visitor or agent would see.** A route that returns the
  wrong status, content type or bytes; a page that breaks at 320 to 390px; a
  control that does nothing; a markdown twin or `.src` twin that no longer
  matches its page.
- **A change to the production path that can't be undone by reverting the
  PR.** A D1 migration, an R2 or KV write on a GET, a binding or route removed
  from `cloudflare.config.ts`, a secret read that fails closed where it should
  degrade (or the reverse).
- **A secret or private value in the diff**, or a log line that would print one.
- **A weakened guard.** An entry removed from `permissions.deny` in
  `.claude/settings.json`, a hook made to exit 0 on a real failure, a contract
  test deleted, skipped or loosened without the PR saying why, or a required
  CI step made conditional.
- **A CLAUDE.md judgment call made without its owner:** a new build step, a
  `deploy:direct`, a promoted secret version, or a new agent protocol added
  without evidence from `/ledger.json` that readers ask for it.

Everything else is a Nit at most.

## Evidence

A claim about behavior needs a `file:line` citation from the code that runs,
not an inference from a name or a comment. If you can't point at the line,
don't post the finding.

## Don't report

- **What `validate` already checks:** formatting, lint, types, page contracts
  (`pages:check`), stale derived files (`derive:check`), the size and
  startup budget (`perf-budget`), and the route oracle (`routes:check`). If
  one of those would fail, CI says so first.
- **Generated or derived files.** `bun.lock`; anything under `.build/` or
  `config/.generated/`; and every output `config/derivations.json` declares,
  including `public/images/*.json`, `public/og/`, the images in
  `public/cars/`, `public/pixel-peeper/` and
  `src/worker/lib/tool-schemas.json`. Review the generator instead. In
  `public/llms.txt` only the block between `<!-- endpoints` and
  `<!-- /endpoints -->` is generated; the rest of that file, and
  `public/cars/CREDITS.txt`, are written by hand and reviewed like any page.
- **The Luna look.** Windows XP styling is deliberate (`design/DESIGN.md`).
  Don't suggest modernizing it.
- **Prerelease pins.** Bun canary, wrangler from `pkg.pr.new` and other
  canary pins are on purpose (`docs/DEPENDENCIES.md`). Don't suggest a stable
  release.
- **Long comments that record a decision with its date and measurement.**
  That is the house style (`docs/COMMENTS.md`). Flag a comment only when it
  narrates what the code plainly does, or when its claim is now false.

## Nits

Report at most five Nits per review, the five a reader would most want fixed.
Skip naming and wording preferences entirely.

## Lower scrutiny

In `docs/experiments/`, `tools/bench/` and the one-off runtime probes
(`tools/*-probe.ts`), report only a near-certain, severe bug.
