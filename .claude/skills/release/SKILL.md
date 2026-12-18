---
name: release
description: Ship a merged change to aadhar.sh and confirm it serves. Stages the /updates changelog entry in the PR, reads what production serves, checks the release record in D1, and prepares (never runs) a promotion, rollback or secret change for the owner. Use on "release this", "ship it", "is it live", "what's serving", "add a changelog entry", "bump the version", "roll back", "checkpoints".
---

# Release

Merging to `main` is the release. CI promotes the tested commit to `production` and Workers Builds deploys it at 100%. [The release path](../../../docs/MAINTENANCE.md#cicd-release-path) explains each stage and what blocks it.

Moving production traffic and changing secrets are the owner's calls, and `.claude/settings.json` denies them: `deploy:direct`, `deploy:promote` past `--status` and `--dry-run`, and every `versions secret` command. When one is needed, run the read-only half (`deploy:promote --status`, `--dry-run`, `cf workers deployments list --worker aadhar-sh`), then hand the owner the exact command and the full version id it targets. The owner's runbooks are [ramp or roll back by hand](../../../docs/MAINTENANCE.md#ramp-a-release-by-hand-bun-run-deploypromote) and [rotate a secret](../../../docs/MAINTENANCE.md#rotate-cals-calendar-or-approval-secret). Read gotcha 25 in [GOTCHAS.md](../../../docs/GOTCHAS.md) before preparing a promotion after a secret change.

`bun run checkpoints:record` inserts rows into production's D1, which can't be taken back. Run `checkpoints:check` freely; ask the owner before `--record`.

After a deploy, check production with `bun tools/verify-routes.ts https://aadhar.sh`. "0 hard failure(s)" means the asserted cases passed; read skips and advisory rows separately.

## Stage, ship, record

```bash
bun run deploy:promote --status  # what is serving right now
```

The changelog entry is staged **in the PR**, alongside the change it describes:
```bash
./tools/photos/bump-version.sh <slug> "<title>"
```
That writes one file and touches no network — the vnum comes from the committed
projection, so it needs no D1, no wrangler and no account selection. Commit it
with the work. `/updates` and `/restore` render from that file at build time, so
the entry ships with the deploy it describes instead of needing a second one.

D1 holds the record of what **shipped**, and since 2026-09-28 (#1002) nothing
on the release path writes it. Production traffic moves when Workers Builds
deploys a promoted commit at 100%, and CI's Cloudflare token is read-only by
rule. So after a release that carried an entry, once the promote workflow's
`after-release` job reports the new version serving, record it from a
workstation:
```bash
bun run checkpoints:check    # names any entry production carries that D1 lacks
bun run checkpoints:record   # fetches origin/production, inserts those rows
```
"Released" means present in `origin/production`'s copy of
`src/worker/checkpoints.json` (`tools/lib/checkpoints.ts`), so a stale working
tree can't hide a row or record a title that never shipped. `--record` inserts
oldest first and stops at the first failure, so a rerun continues where it
stopped. It refuses to run in CI.

`checkpoints:check` allows the projection to run AHEAD of D1 by a contiguous
tail of entries production doesn't carry yet (staged), and fails on anything
else: behind, mismatched, a gap in the tail, or a released entry D1 lacks. A
manual `bun run deploy:promote` to 100% still writes the row itself, but normal
releases don't run it.

Measured 2026-10-17: D1 and the projection agree at v195 (2026-09-12, #793),
and no entry has been staged since, across 540 commits on `main`. So no row is
missing yet; the newest `/updates` entry is 35 days older than what serves.
