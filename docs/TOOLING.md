# Tooling and configuration

Start with `package.json` for commands and dependency declarations. Shared
Wrangler versions live in its default Bun `catalog`; the root and workspace
manifests use `catalog:` references. A pin update changes one declaration.

Run `bun run doctor` from the root to diagnose a new checkout. It checks
the active Bun and Node, lint configuration, root installs, workspace
Wrangler resolution and derived artifacts. A temporary Worker answers one
loopback request to check the native binary and its control pipe. The
command reports all failures without installing or regenerating anything.
Git dependencies get a presence check only. The frozen install owns their
resolution. Derivations without reproducible inputs remain advisory.

Four tools, one job each (decided 2026-12-15):

| Job | Owner |
| --- | --- |
| Build: bundle, test, typecheck, lint, format | Bun |
| Deploy, and read what's deployed | cf |
| Run Worker code, locally and in checks | workerd |
| Maintenance cf can't do yet | Wrangler, at the [listed callers](../tools/tests/contract-wrangler-runs-only-where-cf-cannot.test.ts) only |

When one of them can't do its job, reproduce the gap on a branch or fork and
take the fix upstream before adding another tool.

See the [Bun, cf and workerd roadmap](experiments/native-tooling.md) for
measured removal candidates and the checks each migration needs.

## Where a version belongs

| Setting | Canonical source | How it moves |
| --- | --- | --- |
| Bun runtime | `config/bun-pin.json` | `bun run bun:pin`; channel changes are deliberate |
| Node major used by CI | `.node-version` | Owner decision; `bun run node:pin` checks support |
| Minimum supported Node | `package.json` `engines.node` | Changes when source requires a newer API |
| Shared Wrangler dependency | `package.json` `catalog.wrangler` | `bun run wrangler:pin` evaluates a candidate before proposing it |
| Other npm dependencies | The consuming `package.json` | `bun run deps:pin`, or a deliberate source-pin update |
| Installed npm dependency trees | Root and Reader `bun.lock` files | Regenerate with the pinned Bun; review resolutions |
| Rust dependencies | Each crate's `Cargo.toml` and `Cargo.lock` | Cargo and dependency PRs |
| Rust toolchain | `rust-toolchain.toml` | Explicit toolchain update |
| GitHub Actions revisions | Workflow and composite-action `uses` entries | Dependabot; contracts require commit pins |
| Worker runtime behavior | Each Worker's compatibility date and flags | Evaluate against that Worker's behavior and tests |
| Native photo tools | `config/tools.json` | `bun run tools:check` verifies the recorded tools |

These sources serve different consumers. Node's supported floor and CI major
have different meanings. Worker compatibility dates select runtime behavior
independently of the Wrangler version used to bundle and deploy them.

Bun's runtime pin stays outside `packageManager`: the Workers Builds bootstrap
cannot resolve dated canaries there. CI and Workers Builds both use
`.github/install-bun.sh`, which verifies the downloaded runtime's identity.

The Reader stays outside the Bun workspace and owns `lens-reader/bun.lock`.
Its DOM dependencies belong to its separate Worker. It resolves the root's
Wrangler installation; `bun run check-wrangler` checks every tracked project,
including standalone projects, against the root installation and commit pin.

The pinned Wrangler omits catalog references from the uploaded
`package_dependencies` inventory. Its Wrangler entry therefore disappears from
that deployment metadata after this migration. The local provenance check still
verifies the exact installed commit; the bundled Worker JavaScript is unchanged.

## Tools and tests

Executable tools stay under `tools/`. Their reusable modules live in `tools/lib/`;
photo commands and native encoders live in `tools/photos/`. Contract tests and
`contract-shared.ts` live in `tools/tests/`, with captured inputs in `tools/fixtures/`.

`bun run test` runs the contracts with four workers, shared globals per worker,
a 120-second timeout, and a network tripwire. Bare `bun test` discovers the same
suite through `bunfig.toml`, using Bun's default execution settings. `bun run
test:node` runs the contracts under Node as a second runtime check.

The Bun pin updater reads that script, so changing its arguments changes the
validation used to propose runtime pins.

## Checks

| Command | Purpose |
| --- | --- |
| `bun run check:fast` | Local lint, format check, typecheck, and the contracts the edit since the last green run can reach (`tools/test-inputs.ts`); the first run each day fetches the map of what each test reads into the git common dir, which all worktrees share, and `bun run test:map` fetches it by hand. With no map the whole suite runs |
| `bun run build` | Produce `.build/`, including minified assets and readable twins |
| `bun run perf-budget` | Check built size budgets |
| `bun run derive:check` | Verify generated artifacts against their declared sources |
| `bun run pages:check` | Check page content contracts and house voice |
| `bun run routes:check` | Exercise the route oracle against the perf-budget bundle in bare workerd, with outside fetches refused |
| `bun run --filter cal-aadhar-sh test` | Run coffee's Worker harness tests |
| `bun run check-wrangler` | Check declarations, installed provenance, and shared resolution |
| `bun run whats-new --to <branch>` | Report what the version bumps on a branch bring: notes, settings, defaults and types |

In a cloud session, a Stop hook (`tools/stop-gate.ts`) runs `check:fast` when the agent finishes and sends it back on a failure, at most three times in a row. CI's `validate` job is the required gate. Network and account checks, native
photo tools, and production verification have separate runbooks in
[MAINTENANCE.md](MAINTENANCE.md). Detailed runtime measurements from the old
manifest comments are preserved in [TOOLCHAIN-DECISIONS.md](TOOLCHAIN-DECISIONS.md).

## Agent deny rules

`permissions.deny` in `.claude/settings.json` blocks what an agent can't take
back (added 2026-12-18). A deny rule beats any allow rule and every permission
mode, and the auto-mode classifier never sees the call. Three groups:

- **Discarding uncommitted work** (`git reset --hard`, `checkout --`,
  `restore`, `clean`, `stash drop`). Several agents share this tree, so one
  agent's cleanup deletes another's edits with no reflog to recover them.
- **Merging** (`gh pr merge`, the merge and auto-merge API routes). The
  auto-merge rules match the route path (`pulls/*/auto_merge`,
  `ccr/auto_merge`), not the bare word, so a read that selects the
  `.auto_merge` field still runs. They don't key on `-X PUT`: `gh api` turns
  any `-f` field into a POST without one.
- **Production traffic and secrets** (`deploy:direct`, every `deploy:promote`,
  whose read-only forms run as `deploy:plan`, `cf workers deployments
  create`, every `versions secret` and `deploy` spelling of `cf`,
  `wrangler:site` and `bunx wrangler`, and `secret:version`). CLAUDE.md
  leaves these to the owner, and a sentence there is only advice to the model.

Bash rules match command text, so they stop the usual spellings and miss a
script that wraps the same call. Repo rules load only when a cloud session has
this one repository; CLAUDE.md and `validate` apply everywhere. Test a new rule
with `claude -p --allowedTools "Bash(git *)"` and a harmless command it should
catch: a working deny shows up in `permission_denials`.
