# aadhar.sh

Aadharsh Pannirselvam's personal site: a Cloudflare Worker with static assets,
styled as Windows XP. Bun is the toolchain. `AGENTS.md` is a symlink to this
file. Read the code before trusting prose, this file included.

`bun run check:fast` is the local gate. `validate` in CI is the required one,
and a hook holds `git push` and `gh pr create` until format, typecheck, lint,
`pages:check` and `derive:check` pass. Every change goes through a PR.

This file holds only what no check catches. Everything else is a test, a lint
or a hook, and its failure message says what to do. Before adding a line here,
make it a check; [docs/GOTCHAS.md](docs/GOTCHAS.md) says how.

## Judgment no check holds

- Several agents share this tree. Start from a fresh `origin/main` on a named
  branch, ideally in a worktree, and never commit a hunk you didn't write.
- The Luna look is deliberate. Don't modernize it;
  [design/DESIGN.md](design/DESIGN.md) wins.
- Prerelease toolchain pins are on purpose. Don't "fix" a canary pin;
  [docs/DEPENDENCIES.md](docs/DEPENDENCIES.md) says why.
- Agent surfaces serve readers who show up. Check `/ledger.json` before adding
  a protocol, and never add one to pass a readiness audit.
- New photos come from `/Users/aadharsh/Downloads/to post (from ssd)/` and
  nowhere else.
- The owner decides on a new build step, `deploy:direct`, and promoting a
  secret version. The release path and its traps are in
  [docs/MAINTENANCE.md](docs/MAINTENANCE.md).
