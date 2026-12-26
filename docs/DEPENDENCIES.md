# Dependency updates and site leverage

For pin locations and everyday commands, start with [TOOLING.md](TOOLING.md).

Two systems own dependency updates, split by ecosystem:

| owner | ecosystem | directory | what it owns |
|---|---|---|---|
| [`deps-pin.yml`](../.github/workflows/deps-pin.yml) | npm | `/`, its workspaces, `/lens-reader` | the shared build, test, and deploy toolchain, and the Reader lens Worker, which is outside the workspace on purpose |
| [Dependabot](../.github/dependabot.yml) | github-actions | `/`, `/.github/actions/*` | SHA-pinned workflows and composite actions |
| [Dependabot](../.github/dependabot.yml) | cargo | `/tools/photos/zenc` | the JPEG thumbnail encoder's zenjpeg pin |
| [Dependabot](../.github/dependabot.yml) | cargo | `/tools/photos/photo-metrics` | the fast-ssim2 and butteraugli pins every photo score reads, the HIF archive bar first (a bump is a re-measurement) |
| [Dependabot](../.github/dependabot.yml) | cargo | `/tools/photos/jixel-enc` | the jixel pin every HIF archive is encoded with (a bump is a re-measurement) |

Dependabot owned npm too until 2026-10-06. Its npm updater has refused any
directory holding a `bun.lock` since dependabot-core#16220 (2026-09-25), and its
bun updater refuses lockfile version 2, which bun 1.4 writes
(dependabot-core#16026). `.github/dependabot.yml` carries the full account and
the way back. A pip lane watched Pillow for one page generator until
2026-09-15, when the last Python in the tree became TypeScript.

`bun run deps:pin` prints what it would bump and touches nothing; the nightly
job adds `--group <name> --write` and opens one PR per group. The groups and
their reasons live in `tools/lib/deps-plan.ts`. A version is proposed only once
it is as old as `bunfig.toml`'s `minimumReleaseAge = 86400`, which is
load-bearing rather than tidy: bun refuses to RESOLVE a pin younger than that
window and an exact pin gets no fallback (measured 2026-08-24 on bun 1.4.0,
`bun install` exits 1 with `failed to resolve`, and exits 0 on the same tree
with the policy off). Prereleases are proposed like releases (owner's call,
2026-12-26), except the packages `RELEASES_ONLY` lists with a reason. That covers
npm: Dependabot follows a prerelease only when the pin already is one, so cargo
and the actions stay on releases. On 2026-12-26 no action or crate pinned here
had a prerelease newer than its pin. The job also runs `bun audit` and reports
advisories in its summary, since an advisory on a transitive pin needs a person.

Dependabot ALERTS are a separate lane, and they need help too. GitHub's
dependency graph reads `package.json` and not `bun.lock`, so on its own it sees
the direct pins and none of the ~150 packages under them (the sharp 0.35.4 high
under miniflare raised no alert). [`dependency-snapshot.yml`](../.github/workflows/dependency-snapshot.yml)
posts the resolved tree of both lockfiles through the dependency submission API
whenever one moves on main. `bun run deps:snapshot` prints the same snapshot
locally without sending it.

Keep the composite-action glob in `dependabot.yml`: the root directory entry
alone does not reach actions nested under `.github/actions/`.

## What a bump brings

[`whats-new.yml`](../.github/workflows/whats-new.yml) comments on every PR that
moves a pin, whichever job opened it. The comment holds upstream's notes and,
because notes leave things out, a diff of what the package declares: options and
defaults, compatibility flags and their dates, types, exports and `action.yml`
inputs. `bun run whats-new` prints the same report uncut for any two commits.

The judgment goes in [WHATS-NEW.md](WHATS-NEW.md): why upstream made the change,
what it unlocks here, and a verdict. The `whats-new` skill writes an entry. Look
hardest at changes to:

- Cloudflare Workers, Wrangler, R2/KV/D1, Browser Run, or Workers Builds APIs;
- bundle size, runtime compatibility, browser support, or performance budgets;
- local photo tooling, metadata extraction, the image encoders (zenjpeg through
  `zenc`, and the system binaries `config/tools.json` declares), or CI behavior.

Until 2026-12-26 this section asked reviewers to leave that note on the PR, and
the last 12 merged dependency PRs had none.

## The two versions no ecosystem owns

### bun, in `config/bun-pin.json`

`config/bun-pin.json` names the bun this repository runs. It was
`package.json`'s `packageManager` until 2026-09-15, and it moved because
Cloudflare's build image reads that field and cannot resolve a canary in it
(three probes that day: a release builds, a dated canary fails with or without
its build sha, and removing the field with the pin in its own file builds a
version the canary compiled). `package.json` deliberately carries no
`packageManager` now, and a contract test keeps it that way. The field, and
neither `deps:pin` nor Dependabot changes it. `deps:pin` bumps `@types/bun`
and leaves the runtime alone. Dependabot's own `bun` ecosystem would not help
either: it reads `bun.lock` rather than the field, and it cannot run here at all
while dependabot-core pins `MAX_SUPPORTED_LOCKFILE_VERSION = 1` against our v2
lockfiles.

That is the worst version to leave unowned, because it is the one that compiles
the site. `BUILD_COMMAND` (`tools/lib/site-config.ts`) is `bun tools/build.ts`, so the pinned
bun mints every content-addressed `/a/` and `/i/` URL production serves. A bump
that changes one output byte is a dictionary roll and a CSP hash change wearing a
version string.

The pin is a release or a dated npm canary with its build sha. `bun run bun:pin`
and the nightly `bun-pin.yml` select candidates on the declared channel and
require npm publication age, zstd dictionary support, unchanged lockfile
format, a byte-identical build and passing tests.

From 2026-10-06 to 2026-10-11 the pin was `"bun": "canary"`, selected to adopt
Bun's native `bun check` before npm carried it. 1.4.3 (2026-10-10) is the first
release with the checker, and the pin returned to it. On 2026-10-15 it moved
to the dated canary `1.4.3-canary.20261013.1+9bcbf1e` to adopt `bun lint`,
which no release carries yet (the first canary with it is 20261012.1). That is
a hand edit of the channel, which `bun:pin` refuses to make. The newer
20261014.1 and 20261015.1 cannot be pinned at all: their npm `gitHead` is not
the commit their binary reports, and the installer refuses the pair
(gotcha 69). The evidence for 20261013.1: the tripwire ran the rolling canary
on each side of it (`c69a636b9` on 10-13, `408c9374b` on 10-14), and both
cleared zstd, the lockfile, the contract suite and cal's suite, with one
differing build file, `phases.json`, the build's own timings (gotcha 68). On
9bcbf1ecb itself the lockfile is unchanged, `bun check` prints the same
diagnostics as 1.4.3 for all seven programs, and the lint matches oxlint.
It is past bunfig's 24 h window. While the pin sits on the
canary channel, the nightly bumper walks dated canaries; it returns to
releases by hand once one carries `bun lint`. On 2026-12-19 it did: 1.5.0
(published 2026-12-18T22:12Z, pinned once past the 24 h window) carries
`bun lint`, `bun check` and the 1.4.5 canary's fixes, so the pin moved from
`1.4.5-canary.20261202.1+c24943a` back to the release channel, and the
nightly bumper now walks releases. 1.5's Rust brotli and zstd encoders
compress about 5x faster and write .br 0.39% and .dcz 0.36% larger on this
site, which the owner accepted on 2026-12-18. The rolling source still
works if the owner selects it again: `.github/install-bun.sh` reads one GitHub
release metadata snapshot, checks the archive's SHA-256 and the binary's full
commit, verifies `bun check` is available, and writes `bun.install.json` beside
the binary. When the API refuses the read (Workers Builds has no token and
shares its IPs), the installer takes the same digest and commit from
github.com's release pages (gotcha 52). That source skips the runtime's npm
publication-age gate, fresh installs can resolve different commits, and
`bun:pin` leaves a rolling declaration alone.
Those gates remain in place for fixed pins. `@types/bun` stays `deps:pin`'s.

### what a frozen install does not check

`bun install --frozen-lockfile` is the gate CI trusts to answer "does the
installed tree match what this repository declares". It answers half of that
question, and PR #880 was the half it misses.

`bun.lock` records every direct dependency twice: in `workspaces[<dir>]` as a
copy of the manifest's spec string, and in `packages` as the version that
actually installs. Installs compare the manifest against the first copy alone.
Measured 2026-09-22 on bun 1.4.2 (744846f84) and again on `oven/bun:1.4` Linux,
one dependency and one hand-edited lockfile:

| lockfile state | frozen install | installed |
|---|---:|---|
| the mirror disagrees with the manifest | exit 1 | nothing |
| the mirror agrees, `packages` resolves something else | **exit 0** | **the resolution** |

A plain `bun install` behaves the same way and rewrites nothing, and so does
`bun ci`; `bun update <name>` is the only one of the four that repairs it, so
the reflexive `rm -rf node_modules && bun install` leaves the drift in place.
Filed as [oven-sh/bun#43795](https://github.com/oven-sh/bun/issues/43795).

The state comes from version control rather than from bun. On #880 a merge of
`main` into a dependabot branch resolved the `package.json` conflict in favour
of the base, which reverted the bump and left the lockfile's resolution ahead of
it, so every job on that PR built with a version the manifest denied. Every
dependabot PR that needs a `main` merge is a candidate.

`bun run test` holds it now, in
[`tools/lib/lockfile-pins.ts`](../tools/lib/lockfile-pins.ts): every exact pin
in every committed manifest must equal what its lockfile resolves. It is
deliberately NOT an upstream-watch row, and that module's header says why — the
guard is local, complete and cheap, so there is no workaround here waiting on
the fix to be retired.

### the bun surface this repo actually uses

bun is the toolchain, so which of its features are wired in is a dependency
question too. Three are, and each earns its place with a number.

`bun audit` reads the **committed lockfile** against npm's advisory database in
under half a second, 184 packages, clean on 2026-09-10. `bun run deps:audit`
runs it, and it is a LOCAL command. So is the wider scan: `osv-scanner` covers
every tracked lockfile, five across two ecosystems (`bun.lock`,
`lens-reader/bun.lock`, and the `Cargo.lock` of zenc, photo-metrics and
jixel-enc; the photo pipeline's `requirements.txt` left with the last Python
on 2026-09-15). It ran as an advisory step in `validate` until #1001
moved it to the workstation on 2026-09-28, and there is no package script for
it; the header of [`osv-scanner.toml`](../osv-scanner.toml) carries the
command. Reach for `deps:audit` when you want the npm half answered in the time
it takes to read the question, and run the osv scan for the whole tree.

`bun why <package>` answers the floor questions the toolchain notes discuss. The `undici` section in [TOOLCHAIN-DECISIONS.md](TOOLCHAIN-DECISIONS.md#undici) records on where undici comes from
and why an `overrides` entry was retired; the command prints the chain, read
here on 2026-10-05 and checked by nothing, so treat the versions as a snapshot:

```
$ bun why undici
undici@7.29.1
  └─ miniflare@https://pkg.pr.new/cloudflare/workers-sdk/miniflare@f025bbf (requires 7.29.1)
     └─ wrangler@https://pkg.pr.new/cloudflare/workers-sdk/wrangler@f025bbf (requires https://pkg.pr.new/cloudflare/workers-sdk/miniflare@f025bbf)
        ├─ dev aadhar-sh (requires https://pkg.pr.new/cloudflare/workers-sdk/wrangler@f025bbf)
        ├─ dev cf-garage@workspace (requires https://pkg.pr.new/cloudflare/workers-sdk/wrangler@f025bbf)
        └─ dev lwe-ask@workspace (requires https://pkg.pr.new/cloudflare/workers-sdk/wrangler@f025bbf)
```

`bun test --parallel=4 --isolate --timeout=30000` runs the suite's files
four at a time, each in a fresh global. On 2026-09-10 (92 files) isolation
cost about 35% more CPU and the suite declined it: CI's `validate` test step
read 15s isolated against 7-10s shared. Re-measured 2026-12-01 on bun 1.4.6
(331 files), it costs about 2.5ms of CPU a file and no measurable wall time,
so the suite isolates again. These flags are measured rather than defaulted:
more workers only starve the interpreters these tests spawn, and the runner's
5s per-test default is what breaks first under contention. `--timings=config/test-timings.json` (2026-10-19) starts the
slowest files first, since three spawn-bound files now carry 57s of the
suite's 98s and the longest one sets the floor. That's a laptop win (about
22%); CI measured no change, because there the cpu-sweep contract test alone
runs 43s of a 44s suite. Refresh it with `bun run test --update-timings`. The tables, the isolation argument and the
control are in [TOOLCHAIN-DECISIONS.md](TOOLCHAIN-DECISIONS.md#test-parallel).

**The `Bun.*` globals are the part to be careful with, and the rule is short:
anything a `.test.ts` file imports, or spawns with `process.execPath`, runs
under node too, so a `Bun.` reference there fails `test:node` and passes every
local run.** That is why 22 tools walk directories with `readdirSync` rather than
`Bun.Glob`, why `check-tools.ts` walks `PATH` by hand rather than calling
`Bun.which`, and why TOML is read by `tools/lib/toml.ts` rather than `Bun.TOML`:
its two consumers (`tools/lib/dependency-docs.ts` and `tools/lib/retired.ts`)
are each imported by a test. That module replaced `smol-toml` on 2026-10-08. One file is an audited exception today, run
only by bun and spawned by nothing: `gen-runtime-types.ts` (`Bun.TOML`). No scanner enforces this. `bun run test:node` in CI is the
enforcement, and it fails by name.

Available, measured, and deliberately not wired in: `bun test --shard` with
`--timings` (splits a suite across CI jobs by measured duration, which this
repo's single `validate` job has no use for yet), `bun test --changed` for
local loops, and `--cpu-prof-md`, which writes a grep-friendly CPU profile.

### av2-tone, the AV2 tooling, by commit

[`av2-tone`](https://github.com/oddharsh/av2-tone) holds what used to be
`tools/photos/libavif-avm`, `tools/photos/av2-metal` and the build half of
`tools/photos/av2-wasm`: the pinned libavif + AVM 1.0.0 build, the tuned
encoder's patches, the WebAssembly decoder and GDF on Metal. It moved out on
2026-10-14 with its history (`git filter-repo`), and `package.json` pins it the
way it pins timbrado, `github:oddharsh/av2-tone#<full sha>`. Nothing in CI
builds it: `bun install` fetches the small tarball, and `bun run av2:build`
builds AVM inside `node_modules/.bun/av2-tone@…+<sha>/` on a workstation that
needs it. A pin bump therefore starts a fresh multi-minute build, which is the
right cost, since a new pin can carry new encoder patches.

What stays here is this site's: `tools/photos/av2-tone.ts` (the one place
callers find the build), the probes, gen-pixel-peeper's AV2 arm, and
`av2-wasm/samples.ts` and `expect.ts`, which read and write
`public/garage/av2`. Checkouts that built AV2 before the move still hold
gigabytes under `tools/photos/libavif-avm/`; `.gitignore` keeps them out of a
commit, and deleting them is safe.

### timbrado, a git dependency by commit

[`timbrado`](https://github.com/oddharsh/timbrado) is the tool extracted from
the canary tripwire on 2026-09-15: the watch runner and its row semantics, the
issue reporter with its signature dedupe, and the upstream digest the two pin
PRs carry. It is unpublished on npm, the same standing as halflight, so
`package.json` names it as `github:oddharsh/timbrado#<full sha>` and bun.lock
records the tarball's sha512. The sha is the identity. Bumping it is a hand
edit of the sha plus `bun install`; dependabot cannot reach a git dependency
(the halflight note above says the same of cargo). What stays in this
repository is what is this repository's: the legs, the gates (a byte-identical
build is a fact about `/a/` and `/i/`), the watch LIST, and the browser probes.

**The watch runner is a Rust binary since timbrado 0.2.0 (pinned here
2026-09-20), and it is BUILT ON DEMAND the way zenc is.** `runWatch` in
`tools/lib/upstream-watches.ts` runs `cargo build --release --locked` in the
installed package before it measures anything, so a fresh checkout with cargo
repairs itself and `config/tools.json` declares the engine as optional for
that reason. The build lands under `node_modules/.bun/timbrado@…+<sha>/`, a
directory bun mints per commit, so a pin bump gets a fresh build without
anyone clearing a cache. What forced the guard is timbrado's own degraded
reading: its `runWatch` answers a missing engine as `landed: null`, and null
never moves a verdict, so the bun leg would have printed GREEN over eight
unmeasured rows. The wrapper THROWS instead and `canary-bun.ts` turns that
into exit 2 before it downloads a canary. `TIMBRADO_BIN` names a built engine
elsewhere and skips the build. Three callers need the engine: `canary:bun`,
`bun:pin`, and the contract suite, which RUNS every bun watch. The wrangler
leg runs its two watches through its own probe Worker, and the reporter, the
digest and the survey are still TypeScript.

**The suite is the one that bit, and `bun:pin` is the one that paid.** A
cold build takes about 5s on a laptop and longer on a runner, and it lands on
whichever test asks first. `bun run test` gives each test 30s, so `validate`
never noticed. The bumper's suite gate restated its flags and dropped
`--timeout`, so candidates ran on bun's 5s default, and bun test kills a
`spawnSync`'d child at the timeout: cargo was killed at 5010ms every night
from 2026-09-15, the pin never moved, and `bun-pin.yml` read the failed gate
as green. Fixed 2026-09-26 three ways. The gate takes `bun run test`'s own
arguments out of package.json, the bumper builds the engine before it
downloads anything (exit 2 without cargo, the same as the canary leg), and a
failed gate files the `timbrado: bun-pin` issue rather than only a line in a
green run's summary. The bump adopted 0.2.0 at its
merge commit unchanged: every one of the eight bun watches reads the same
boolean through the engine as it did through the JavaScript runner.

### node, in `.node-version`

Also unowned, and it needs a DIFFERENT tool rather than the same one pointed
elsewhere. Three facts make the bun design wrong here:

- **The file holds a bare major** (`26`), and `actions/setup-node` resolves the
  newest release of it on every run. Patches and minors are already current
  everywhere, with no PR and nothing to remember. There is no drift to close.
- **The only decision left is the major**, which is a policy call rather than a
  version comparison. Through Node 26, odd majors never became LTS; starting
  with Node 27 (October 2026), Node moved to an annual schedule where every
  major becomes LTS after six months in Current, so jumping on release day
  would still leave the Active LTS line prematurely.
- **Node builds nothing here.** `node tools/build.ts` cannot run at all since
  `lib/link-integrity.ts` began parsing with HTMLRewriter. What node does is run
  wrangler, on the path that publishes production, plus the route oracle and the
  gzip measurements.

What is unowned is therefore the SUPPORT WINDOW. A major has published dates for
entering maintenance and for end of life, nothing here read them, and an
end-of-life node in the deploy path is obvious in hindsight and invisible in
advance.

`bun run node:pin` reads those dates from nodejs/Release's own `schedule.json`
rather than from a copy in this repository, which would go stale in exactly the
way the check exists to catch. It reports the phase and escalates on three
states, and only three:

| state | why it is escalated |
|---|---|
| end of life | the runtime on the publish path takes no fixes at all |
| within 180 days of end of life | enough runway to take the gates below deliberately |
| entered maintenance | security fixes only, so the clock is running |

A pin sitting on a pre-LTS **Current** release is reported and never escalated,
because it resolves itself on a date already in the schedule: node 26 became
Current on 2026-05-05 and entered Active LTS on 2026-10-28 (through 2029-04-30).

[`.github/workflows/node-support-window.yml`](../.github/workflows/node-support-window.yml)
runs it weekly, since the events are years apart, and files an ISSUE rather than
opening a PR. The title carries the phase, so a repeat of the same news is
suppressed while the next, more urgent state still gets through.

The controls are permanent too, because node's schedule keeps every major it has
ever shipped and each retired one is frozen in a state this must catch:

```bash
bun run node:pin --pretend 23   # never became LTS, ended 2025-06-01
bun run node:pin --pretend 22   # in maintenance since 2025-10-21
```

The tree half of the check has no network and lives in
`contract-the-node-pin-is-declared-once.test.ts`, so `validate` already runs it:
the pin is a bare major, the three node numbers below stay in order, and every
workflow reads the file rather than naming a version inline.

**THERE ARE TWO FLOORS, and they were welded into one until 2026-08-31.** The
distinction is the useful part, because the weld was correct on the day it was
written and came apart without anything going red:

| number | means | lives in |
|---|---|---|
| zstd floor, **24** | the lowest node that HONOURS `node:zlib`'s `dictionary` option | `ZSTD_DICTIONARY_NODE_FLOOR` in `tools/build.ts`, beside the check that enforces it |
| `engines.node`, **26** | the highest node any constraint in this repo demands | `package.json` |
| `.node-version`, **26** | what CI installs | `.node-version` |

The test asserts `zstd floor <= engines.node <= pin` and that build.ts's tripwire
INTERPOLATES its constant rather than repeating the number. Each floor moves for
its own reason.

The zstd one is measured rather than asserted, as of 2026-08-24. One 8800-byte
buffer compressed against itself at level 19, on darwin-arm64:

| node | no dictionary | with dictionary | honours it |
|---|--:|--:|---|
| v23.11.1 | 63 | 63 | no, silently |
| v24.19.0 | 63 | 19 | yes |
| v26.7.0 | 63 | 19 | yes |

That measurement was right and the conclusion drawn from it was too wide. It
said the zstd option "sets the floor", and a floor is the MAXIMUM of every
constraint, so the claim held only while zstd was the only one. It stopped
holding when `Map.prototype.getOrInsertComputed` arrived in
[`inbox.ts`](../src/worker/inbox.ts), [`around.ts`](../src/worker/around.ts) and
[`census.ts`](../src/worker/census.ts): probed 2026-08-31, `typeof
Map.prototype.getOrInsertComputed` is `undefined` on v24.20.0 and v25.4.0 and
`function` on v26.8.1. So `package.json` advertised node 24 while the repository's
own suite could not run below 26.

**Production was never affected, which is exactly why nothing caught it.**
workerd has the method, probed through `createTestHarness`, and the call works;
`/around` and `/inbox` both answer 200. The only casualty was a contributor on a
node this repo claimed to support, who would get two failures reading like real
defects. It surfaced as a side effect of testing an unrelated flag against the
declared floor, which nothing else in the repo had ever done.

Note that `engines.node` now EQUALS the pin. That is worth keeping where it can
be: a floor equal to the pin is the version CI exercises on every run, while any
gap below it is a support claim nothing tests. The test still allows a gap, since
closing it by rule would make every `.node-version` move a two-file edit, but the
gap is where this class of bug lives.

The general rule, which the zstd measurement already stated one level down: a
floor written `>=N` is a claim about N-1 as much as about N, and measuring only
the versions you happen to have running leaves the boundary untested. It applies
to the floor itself as much as to any one feature behind it.

### the system binaries, in `config/tools.json`

[`config/tools.json`](../config/tools.json) declares the executables, lookup
paths, callers, installation instructions, version probes, and recorded versions.
Run `bun run tools:check` before a pipeline session:

- **Declaration:** check declared callers, documentation, and the supported
  guard/install-hint patterns in the scanned photo scripts. Minimum-version
  guards must agree with the declaration; scanner floors detect lost coverage.
- **Presence:** use the declared path or search `PATH`. Missing required tools
  fail locally and are advisory in CI; `--strict` applies the local rule in CI.
  Read `optional_why` where present: an optional tool may be built on demand or
  have a fallback, depending on its caller.
- **Version:** probe found executables and compare byte-producing tools with
  `recorded`. An unreadable version or violated minimum fails. A differing
  recorded version remains a notice, including with `--strict`.

The selected library matters. Grid ingest and rerenders link the installed
libavif through `zenc`, preserving the installed-encoder preference established
on 2026-09-12. The `zenc-avif` entry queries `zenc --avif-version` and records
both libavif and AOM. Missing development files fail the build; no grid fallback
selects another encoder. Cars and encoding studies still use `avifenc`, which
also serves as the native grid encoder's byte-parity reference. A changed
encoder affects newly encoded files, not existing content-addressed `/i/` URLs.

A matching version is only one part of provenance. The declaration retains
historical verification notes; encoder source, flags, and inputs also determine
output. Before adopting a changed tool, identify its callers and review their
artifacts. Regenerate affected outputs, run `photos:check` and `derive:check`,
and record versions and derivations only after verification, using the
[photo procedures](MAINTENANCE.md#add-photos-locally). Content-addressed bytes
require new hashes and fresh derived metadata when they change.

The photo writers source [`require-exif-sooc.sh`](../tools/photos/require-exif-sooc.sh)
before image processing. It requires a successful version probe at or above
`min_version`; `tools:check` rejects a missing guard or a floor that disagrees
with the declaration. Metadata edits must also succeed: a supported version
does not make a failed write safe to ignore.

## Current baseline

- `tools/lib/toml.ts` parses Cargo manifests for the dependency audit and relock
  writer under both Node and Bun. It replaced `smol-toml` 1.9.0 on 2026-10-08:
  the same output on all 8 TOML files in the tree, one package fewer, and a
  one-shot tool loads it in 0.4 ms against 2.4 ms for smol-toml's 9-module
  ES build. The census retains Git and path dependencies without
  inventing semantic versions; each needs an explicit versionless policy.
- Wrangler is pinned to a COMMIT of `cloudflare/workers-sdk` main since
  2026-09-14, as a pkg.pr.new tarball URL naming the sha (the wrangler line
  in `package.json`), so no release number is stated here on purpose: the
  tarball's own version is whatever main carried that day and the nightly
  `wrangler-pin.yml` advances it. `bun run check-wrangler` holds the URL, the
  lockfile's sha512 and the installed version together. It is still the ONE
  root pin shared by all Worker projects, and
  from 2026-09-02 it was also cal's test harness: `cal/test` ran on bun:test
  against `createTestHarness` until 2026-12-05, and boots the workerd this
  pin resolves since, so the tree carried exactly one Wrangler, one
  Miniflare and one Workerd by construction until 2026-12-06, when the `cf`
  pin below added a second Miniflare and Workerd for publishing only (both
  went again on 2026-12-07, below). Until 2026-09-02 `cal` declared
  @cloudflare/vitest-pool-workers to reach the same stack, and keeping its
  floor aligned with the root pin was measured on 2026-08-15 (five warm-store
  clean installs) to cut median install time from 4.62 s to 3.03 s and
  `node_modules` from 781 MiB to 562 MiB. The alignment is structural now
  rather than maintained.
- workerd 1.20261217.1 is the exact root pin the bare-workerd lane boots
  (`tools/lib/workerd-serve.ts`) and `compat:pin` reads
  (`tools/lib/compat-date.ts`). Until 2026-12-07 both resolved workerd through
  wrangler's Miniflare, so a wrangler pin bump changed the runtime under test
  without naming it. The pin started at the version wrangler@83eeeca's
  Miniflare resolves, so nothing moved that day. It bumps through `deps:pin`
  in the cloudflare-toolchain group, apart from the wrangler pin, and
  `contract-workerd-resolves-from-the-root-pin` fails if either resolver goes
  back through wrangler. Since 2026-12-07 an `overrides` entry
  (`"workerd": "$workerd"`) puts every dependent on this pin too, so wrangler,
  its Miniflare, and cf's @cloudflare/runtime-types run the same binary the
  lane boots. That dropped two of three workerd copies (each a ~147 MB
  darwin-arm64 binary): three interleaved cold installs with an empty cache,
  same Mac, went from a median 8.0 s to 5.7 s, the store from 916 MiB to
  585 MiB and `node_modules` from 636 MiB to 333 MiB. The same contract fails
  if `bun.lock` resolves a second workerd version.
- @cloudflare/config 1.3.0 is the exact root pin for the helpers
  `cloudflare.config.ts` and `cf-garage/cloudflare.config.ts` author with. It
  moved from 0.20.0 on 2026-10-05 for `bindings.analyticsSQL()` (new in
  0.22.0, renamed `bindings.analytics()` in 0.24.0), which declares the site's `ANALYTICS` binding.
  It moved from 0.32.1 on 2026-11-24 because wrangler 4.164.0 and later
  accept only the type `analytics-sql`, which 1.0.0-rc.3 emits from
  `bindings.analyticsSql()`; 0.32.1 emitted `analytics`, and every nightly
  wrangler candidate from 4.164.0 to 4.167.0 failed the dry-run on it. workers-sdk#15914 moved them
  out of `wrangler/experimental-config` and into the `cf` CLI as `cf/config`,
  which is a one-line re-export of `@cloudflare/config/public`. The
  config files keep importing this package rather than `cf/config`, because the
  `cf` pin carries its own @cloudflare/config (rc.5 at cf rc.7) for the CLI half. The generated types still name
  `cf/config`, so `config/tsconfig.cf-garage.json` maps that specifier to this
  package. Bump it with the wrangler pin when a new wrangler commit's generated
  types need a newer version; `cf`'s own dependency on it shows which.
- Oxc Minify 0.164.0 and Lightning CSS 1.33.0 are exact root pins for the
  deploy-time JavaScript and CSS minifiers, and since 2026-12-06 Oxc also
  minifies the site Worker after Bun.build joins its modules (build step 9,
  `tools/lib/worker-bundle.ts`). Their platform-specific optional
  packages run only in the build environment; they add no browser or Worker
  runtime dependency. A bump PR's review should read their release notes for output,
  target-browser, and native-install changes.
- **spokeshave is pinned by commit, as of 2026-11-21** (github.com/oddharsh/spokeshave,
  the owner's own package, the way timbrado and av2-tone are). It brings
  @swc/wasm 1.16.22 and terser 5.51.3 (5.51.2 until 2026-12-08, spokeshave#4), exact-pinned in its own package.json,
  so the build can replay each client script's pick from
  `config/minify-picks.json`. Measured that day: 2,035 B brotli (1.55%) under
  Oxc alone across the 27 scripts, and 0 of 77 pages different in Chrome.
  Oxc Minify stays a root pin, because inline `<script>` blocks, the Worker's
  `/*min*/` CSS literals and any stale pick still go through it directly.
  Bumping spokeshave is how an SWC, terser or Oxc release reaches the picks;
  MAINTENANCE.md's "Re-pick a client script's minifier" has the steps.
  Its renamer (`spokeshave/rename`) loads terser's parser and scope analysis
  from files outside terser's package exports, so a terser bump inside
  spokeshave needs spokeshave's own conformance run, which fails if they move.
  Since 2026-11-22 it also runs build step 5e's class census
  (`spokeshave/classes`). That brings amaro 2.0.1 (1.3.0 until 2026-12-19, spokeshave#22), Node's own TypeScript
  stripper, in strip-only mode: it blanks types to spaces, so a class position
  found in the Worker's TypeScript is the source's own offset.
  Since 2026-12-08 the census parses and resolves scopes with yuku 0.30.0
  (spokeshave#1) instead of terser, which the renamer still uses. On the
  pre-rename staged tree both censuses agreed on every field (43,284
  positions, 1,300 renameable names) and a build staged byte-identical output;
  a census took about 2.4 s instead of 3.35 s. Yuku loads a native addon from
  its per-platform optional package and falls back to the WebAssembly it
  bundles when the addon won't load: with the addon removed the census still
  matched on every field, at about 2.4 to 3.1 s.
  SWC is the WebAssembly build on purpose: the native @swc/core binding
  failed to load in Workers Builds on 2026-11-21 while it loaded on GitHub's
  runner, and @swc/wasm wrote byte-identical output on all 27 scripts.
- amaro 2.0.1 (1.3.0 until 2026-12-19) is an exact root pin, since 2026-12-18, for the build's
  browser-island type stripping (`tools/lib/browser-source.ts`, Bun only;
  Node 26 strips with `node:module`). It is spokeshave's own amaro: the build
  used to reach it through spokeshave by a resolved path, which
  `bun build --compile --aot` refuses for a file it compiled in, and the root
  pin gives the build a constant specifier.
  `contract-amaro-matches-spokeshave` fails when a spokeshave bump moves its
  amaro, so bump the two together. Node 26.15.1 still embeds its own 1.3.0,
  which blanks a type alias that amaro 2.0 erases to `;`; the build keys its
  erasure cache on the stripper that ran, so the two never share entries.
- acorn 8.19.2 is an exact root pin, since 2026-12-01, for the key a minify
  pick is stored under (`codeDigest` in `tools/lib/minify-picks.ts`): the
  parsed program, so a comment edit keeps a pick fresh. It was already in the
  lockfile as terser's dependency and has none of its own. A bump that changes
  the tree it builds stales every pick once, and `minify:pick` re-picks them;
  it can't keep a pick fresh that should have gone stale unless two different
  programs come to parse to the same tree.
- @jridgewell/sourcemap-codec 1.6.0 is an exact root pin, since 2026-12-06,
  for the VLQ decode and encode behind `composeSourceMaps`, which folds Bun's
  and Oxc's source maps for the Worker into the one wrangler uploads. It was
  already in the lockfile as terser's dependency and has none of its own. A
  bump that changed how it decodes would show in
  `contract-the-worker-bundle-composes-its-maps.test.ts`, which pins exact
  segments.
- **The linter is Bun's, as of 2026-10-15.** `bun run lint`, a required step
  in `validate`, runs `bun lint --type-aware`, which read `.oxlintrc.json` as
  it stood and runs the type-aware rules against the same programs Bun's
  checker uses. Oxlint 1.88.0 and oxlint-tsgolint 7.0.2004 left with it, and
  56 lockfile lines with them. Measured on an unchanged tree the day it moved,
  identical by file, line and rule: the same 4 findings without types (0.35 s
  against oxlint's 1.22 s) and the same 14 with them (1.9 s against 4.0 s),
  the second run with both packages removed from `node_modules`. That checkout
  could not install wrangler, so it had no generated Workers types and 13 of
  the 14 were error-type findings (the #709 shape); a planted file still drew
  `typescript(await-thenable)`, a native `unicorn` rule and
  `anti-slop(no-runtime-typeof)`, one from each kind of rule. The linter now moves with the
  Bun pin, so a pin bump PR's review should read Bun's lint changes for NEW
  rules, since a new rule in an enabled category fails CI on unchanged code.
  Every rule this repo turns off is turned off in bunfig.toml's `[lint]` beside
  the measurement that decided it. `bun lint --doctor` says which rules run
  natively and which run in JavaScript (117 and 3 on 2026-10-15; 118 and 0
  since 2026-11-17).
- **The lint config moved into bunfig.toml's `[lint]` on 2026-11-17**, and
  `.oxlintrc.json` left. Every file's effective rules were diffed against the
  oxlint config with its overrides resolved (691 files), and the tree's
  findings matched by file, line and rule. In this format Bun layers its own
  defaults on top, 44 rules and 31,686 findings that day, so `[lint]` turns
  each one off by name, pins 6 rules' options back to what oxlint ran, and
  names the 17 vitest correctness rules a category no longer brings in. Three
  behaviors have no switch and are stricter here (the `[lint]` comment above
  its option pins lists them); they found 7 sites, fixed or suppressed with a
  reason. The 3 JavaScript files under `tools/fixtures/` no longer get the
  typescript-eslint rules. `flavor = "eslint"` keeps an ancestor
  `.oxlintrc.json` from taking over (gotcha 104).
- **@oxlint/plugins left on 2026-11-17.** It was the adapter three vendored
  anti-slop rules imported, and Bun ran them as JavaScript. They are
  `no-restricted-syntax` selectors now; the section at the end of this file
  has the measurement.
- **esbuild left the root again on 2026-12-15.** It was a root pin from
  2026-12-07 for one job, bundling the contract tests for the workerd lane
  (`tools/test-workerd.ts`), which `Bun.build` does now. On one tree the two
  put the same 176 test files in the lane and gave all 1,077 tests the same
  status. Two behaviors differ: Bun's metafile marks a split dynamic import
  `external` (`importGraph` in `tools/lib/workerd-lane.ts` reads past it), and
  Bun leaves ``import(`../${name}.ts`)`` for runtime where esbuild expands it
  to a glob. The lockfile keeps esbuild because Wrangler requires it.
- **esbuild was not a direct dependency from 2026-08-14 to 2026-12-07.** It had left the
  minification path when Oxc took over and stayed pinned for ONE call:
  `tools/check-page-contracts.ts` parsed the garage scaffold's inline CSS with
  `transform(css, { loader: "css" })`. (It parsed CSS, never JS; this line said
  "inline JS" until 2026-08-14.) That was 20MB of Go binary for one call, and the
  size was the smaller problem. **The two CSS parsers disagree in both
  directions**, measured the same day: esbuild is stricter on lexical sloppiness
  (it warns on an unclosed block, which the CSS spec says to recover from), while
  Lightning CSS throws on structurally broken input and warns on the CSS Overflow
  5 selectors `/garage/horizon` ships deliberately. So a page could pass the
  contract check and fail the build, which is the wrong way round: the build
  decides what reaches a visitor, so a pre-build check should agree with the
  build's parser. Both now call `parseCss` in `tools/lib/css-parse.ts`, which
  owns the tolerated-warning family and re-proves the pass-through on every call.
  The staged tree is byte-identical across all 1476 files.

  ONE esbuild copy remains in the tree and it is not ours to remove: Wrangler
  hard-depends on it for Cloudflare's Worker bundler. A second, Vite 8's
  optional peer through `cal`'s vitest chain, left with vitest on 2026-09-02,
  and `bun why esbuild` reports one position now. Dropping the root pin had
  removed the root's path to it without shrinking the store; do not read that
  removal as the disk saving, the vitest removal is.
- The deploy-time HTML pass over `index.html` and the staged pages has no
  dependency since 2026-10-07: `tools/lib/html-minify.ts` replaced
  @minify-html/node 0.18.1, matching its output byte for byte on 68 of the 69
  staged pages. The 69th, `/garage/horizon`, is where minify-html had rewritten
  `hidden="until-found"` to a bare `hidden` and broken the page's
  find-in-page demo. Dropping it removed 6 lockfile packages and a 16 MB native
  binary.
- Bun supplies the no-emit checker for the programs in `config/` through
  `bun check`. The standalone TypeScript CLI dependency has been removed.
  Node and Bun load authored TypeScript, and Wrangler erases types when
  bundling Workers.
  Client islands remain JavaScript with readable `.src.js` build twins.

  Run `bun run typecheck` for the workspace programs. Reader is outside the
  workspace: install its locked dependencies and run `bun run typecheck` from
  `lens-reader/` as CI does. Both run `tools/typecheck.ts`, which also checks
  that every tracked source file belongs to a program and is named by its include.
  Bun also discovers directly included files with
  `--listFilesOnly --noResolve`, preserving the lint coverage check without
  the old CLI's `--showConfig`. The root `tsconfig.json` maps those programs
  for Bun's checker and its type-aware lint. It intentionally has no compiler options or source files of its own.

  Programs follow runtime boundaries: Workers use the generated workerd
  declarations, client code uses the DOM, the service worker uses WebWorker
  globals, and host tools/tests use Bun's declarations. Cal's test harness
  deliberately also includes Worker types to describe its binding proxies.
  The config headers explain each boundary. `tools/typecheck.ts` reports each
  program's diagnostics only from its own tree; imported Worker source is
  checked by its Worker program.

  Every program enables `strictNullChecks`. Worker, browser, and tools debt is
  recorded per file in `config/ts-baseline.json`; `tools/typecheck.ts` rejects
  increases and requires reductions to be recorded. The other
  programs have no diagnostic baseline. Full `strict` remains a separate
  migration, as `config/tsconfig.json` explains.

  **@cloudflare/workers-types left on 2026-09-02.** The Worker programs now
  include `config/.generated/workers-runtime.d.ts`, generated by
  `tools/gen-runtime-types.ts` from the root workerd pin. It is
  uncommitted and cached by workerd version and config bytes. The switch
  produced identical diagnostics across the four Worker programs, while
  replacing a separately updated runtime description with the runtime used by
  local validation. Binding-type changes now arrive with workerd updates.
  Since 2026-09-26 cf-garage is the exception: it includes
  `cf-garage/.cloudflare/types/index.d.ts`, which the same script writes from
  `cloudflare.config.ts` (the `Env` that `@cloudflare/config` infers plus the
  runtime at cf-garage's own date and flags).
  Since 2026-10-01 lwe-ask and lens-reader include
  `config/.generated/workers-runtime-aux.d.ts` instead, because the site took
  `webcrypto_modern_algorithms` (AadharshBot's ML-DSA signature) and its
  runtime surface grew past theirs. The script still fails if the two
  auxiliaries ever diverge from each other.

  Wrangler still declares the package as an optional peer; its own `cli.d.ts`
  imports some names from it. Those resolve to `any` under `skipLibCheck` when
  the peer is absent. The harness types used here are declared locally in that
  file; keep this limitation in mind when adopting another Wrangler API.

  Review Bun checker upgrades for new checks on unchanged source. The
  type-aware lint ships in the same binary as the checker, so there is no
  second version to pair with it the way tsgolint had to be.

  Microsoft's tsc is not a dependency, and it's still the reference. Since
  2026-10-17 the canary's bun leg downloads the native tsc at
  `TSC_REFERENCE` (7.1.2 since 2026-12-18, which bun 1.5.0 matches on all
  8 programs; 7.0.2 before, which 1.4 matched byte for byte) by exact version
  and registry sha512, then diffs every nightly canary's `bun check` against
  it on each program `bun run typecheck` checks (`checkerAgreementGate` in
  `tools/lib/bun-gates.ts`). A canary that drops or invents a diagnostic files
  the leg's issue before that build can become a pin. The bumper runs the same
  gate (its 4b), so a candidate that disagrees is never proposed. When Bun
  moves its port to a newer TypeScript, both read the move as disagreement
  and the pin holds until `TSC_REFERENCE` is bumped to match, which makes
  that bump the review of the new checker.
- @types/bun 1.5.0 is the exact type pin for host tools and tests. It supplies
  Node globals as well as Bun APIs such as HTMLRewriter, so those programs use
  one `types` entry. It adds no runtime dependency or served byte.

  The types caught up with the runtime on 2026-08-24 after the one-day release
  age floor elapsed. That delay needed no permanent package exemption:
  `minimumReleaseAgeExcludes` matches a package name across future versions,
  so adding one to bypass a same-day delay would outlive its reason.
- playwright-core 1.66.1 is the exact root pin for the browser probes. It was
  caret-ranged until 2026-09-10, on the reasoning that it drives the locally
  installed Google Chrome rather than a bundled browser, so there was no exact
  pin worth stating. That argument is about the BROWSER, and it left the half a
  lockfile CAN hold still floating. The scope it also rested on had gone stale:
  "only `tools/photos/gen-og-cards.ts` uses it, and no CI job and no deploy path
  touches it" was true when written and is now three callers (`lens-seed`,
  `check-agent`, `gen-og-cards`) plus
  [`og-cards.yml`](../.github/workflows/og-cards.yml), which drives it in CI and
  COMMITS the PNGs it bakes. Those cards are `unverifiable` in
  `config/derivations.json`, since the homepage draws a random 12 of 158 photos
  per request, so nothing downstream can notice their bytes moving.

  Pinning does NOT make the cards reproducible, and reading it that way would be
  the same mistake the old reason made from the other side. Chrome is installed
  by the runner and unpinned either way. What it buys is one moving part instead
  of two, and a rendering change now arrives as a dependabot PR under the
  one-day cooldown with the review this file asks for, rather than as a silent
  resolve at install time. No deploy path touches it, which is still true.
- **There is no Python in the tree since 2026-09-15, and no Pillow pin to
  state.** Pillow baked the photo histograms until 2026-08-14 (`zenc
  histogram` took that), and then served one generator, `gen-pixel-peeper.py`,
  until that became `gen-pixel-peeper.ts` with its pixel work in `zenc frame`.
  `config/retired.json` records both halves and bans the interpreter, the pip
  lane is gone from `dependabot.yml`, and `check-dependency-docs` fails this
  file on any Pillow version it states, since that would be a claim about a
  file that does not exist.
- **This repo declares no runtime dependencies.** Everything below is build or
  test tooling. @noble/post-quantum 0.7.0 used to be the exception, the one
  package that reached a visitor, because `lib/botauth.js` imported `ml-dsa.js`
  for AadharshBot's additive `sig2` signature and workerd's WebCrypto ships no
  post-quantum algorithm at any parameter size. That signature was retired on
  2026-08-15 and the package went with it: pure-JS ML-DSA costs ~8.5ms per
  request against a 10ms CPU budget, which was taking down the playlist scrape
  and `/lens`. `/garage/pqc` carries the measurements and the retirement note.
- The root workspace lockfile is authoritative. `bun run check-wrangler` rejects
  local Wrangler declarations and separate installations in every tracked npm
  project, including the standalone Reader. Each must resolve the root install;
  unused package-store entries do not count as consumers.

## Outside the root manifest

Four dependency surfaces sit outside `package.json`, and the baseline above
covered none of them until 2026-08-14. One is its own Dependabot ecosystem, so
it drifts on the same cadence the baseline does.

**These four are checked now**, as of 2026-08-14.
`tools/lib/dependency-docs.ts` reads them alongside the root `package.json`
and holds this prose to them in both directions: a stated version that stops
matching fails CI, and a NEW dependency in any of the four fails CI until
somebody either states its version or exempts it with a reason. That is what
makes it safe to write numbers here at all. The previous revision of this
section deliberately wrote none, because an unchecked copy is the exact drift
this file had already shipped twice.

Four of the nine dependencies below carry no version, and the split is the
useful part: `cal` and `cf-garage` caret-range everything, and Cargo reads a
bare `"0.25"` as a caret range too. **A range is a version the prose cannot
honestly state**, so those are exempted by name in `SUB_MANIFEST_POLICY` with
the reason, rather than written here with the caret quietly dropped.

- **`lens-reader/`** is its own npm ecosystem with its OWN lockfile, and it is
  outside the Bun workspace deliberately: its dependencies are megabytes only
  that Worker bundles. Install it with a bare `bun install` from that directory;
  Bun resolves the local manifest without walking up into the root workspace.

  Two dependencies, and each carries a trap worth knowing before reviewing a
  bump. `@mozilla/readability` 0.6.0 is the extractor, swapped in from Defuddle on
  2026-08-14 on a measured control-label win; the argument and the numbers are
  in CLAUDE.md under the `lens-reader/` section, and a bump should be read for
  whether it changes what the extractor DISCARDS, since the discard is the
  lens's whole artifact.

  `linkedom` 0.18.15 is a DEV dependency as of 2026-08-23 and ships in nothing.
  It supplied the DOM that Workers lack, and it was several times the weight of
  the extractor it served: 65.27 KiB gzip of an 80.57 KiB Worker, measured by
  bundling each package alone under that project's wrangler config.
  `src/dom.ts` replaced it with a first-party DOM over the same htmlparser2,
  fitted to the 39 members Readability touches and the 11 reader.ts touches.
  The swap measured 80.57 -> 46.18 KiB gzip (42.7% less) and, over nine
  alternating trials on a 5754 KiB corpus, a 614.5 -> 299.4 ms median for the
  full parse-extract-markdown pipeline (51.3% less CPU, 12.80 -> 6.24 ms/doc).

  A second fitted-DOM pass on 2026-08-25 cached the element-only `children`
  view until a child mutation instead of filtering `childNodes` on every read,
  and imported Readability's extractor directly instead of its CommonJS barrel
  (which also loads an unused readerability heuristic). Across two alternating
  15-trial blocks on the ten captured real-world pages, the pooled median moved
  174.5 -> 144.8 ms (17.0% less CPU). The minified dry-run moved 47.30 ->
  46.97 KiB gzip; five fresh-process sweeps showed no RSS regression. The parity
  gate still compares the complete visitor-visible result and serialized trees,
  and a focused mutation test invalidates the cache through append, insert,
  remove, replace, move, `textContent`, and `innerHTML`.

  It stays INSTALLED because it is the oracle.
  `test/dom-differential.test.ts` runs the real pipeline twice over every
  page in `src/pages` plus the 10 captures (57 documents on 2026-10-17), once
  on each DOM, and compares title, byline, content, markdown and
  control labels byte for byte; a second gate compares the serialized parse tree
  on the 10 captured real-world pages, and a third pins the SVG rules no capture
  can reach. Deleting linkedom would delete the only
  thing that can prove the replacement is faithful, so treat a bump as a change
  to the reference rather than to the product, and expect it to surface as a
  parity failure rather than as a payload change.

  What was tried first and failed is worth knowing before anyone repeats it.
  `@mozilla/readability` ships `JSDOMParser.js`, 1278 lines, described in its own
  header as the minimal DOM Readability needs, and Readability guards for it
  (`_getAllNodesWithTag` falls back to `getElementsByTagName`). Bundled, it took
  a probe from 105.68 to 27.07 KiB gzip. It also failed on 36 of this
  repository's 38 documents with `expected '</meta>' and got </head>`, because
  it is an XHTML parser and HTML5 void elements are not XHTML. Tolerant parsing
  is not the separable part.

  `htmlparser2` 12.0.0 is a DIRECT dependency now, and also still an override on
  linkedom's declared `^10.1.0` range so the oracle resolves the same parser the
  Worker bundles. A parity gate whose reference parses differently proves
  nothing. Version 10 carried domhandler 5, domutils 3, dom-serializer 2, and
  two older entity-table generations beside the newer stack linkedom already
  receives through css-select. Version 11 uses that same newer generation, and
  12 keeps it. Measured 2026-08-20 on the move off linkedom, the minified Worker
  went 113.30 -> 80.56 KiB gzip (28.9% less); a fixed four-page corpus produced
  byte-identical extraction payloads. Nine 20-conversion trials moved the median
  1112.5 -> 1084.9 ms (2.5%, within the run-to-run spread), so the supported
  claim is no conversion regression rather than a CPU win.

  **Version 12 was deliberately REFUSED here until 2026-08-24, and the reason it
  is taken now is that a browser was finally asked.** The refusal read: its
  WHATWG raw-text change breaks linkedom 0.18.15's self-closing-script
  serialization in linkedom's own upstream suite. That is accurate about the
  suite and says nothing about which parse is right, which is the question this
  Worker actually has, because /lens exists to show what a machine saw rather
  than what a library used to return.

  Asked, Chrome 148.0.7778.280 backs 12 on every one of the three behaviours
  that separate them, and 11 on none:

  | source | 11 | 12 and Chrome |
  |---|---|---|
  | `<script src=x />` | closes at the slash | swallows to `</script>`, so the document close is script data |
  | `<?>` | dropped silently | `<!--?-->`, a bogus comment |
  | SVG `clipPath` | lowercased to `clippath` | case preserved, per foreign content |

  So linkedom's upstream test is pinning the pre-spec string, which is exactly
  what this repository's own test was doing (`test/reader.test.ts` carried the
  11 serialization as its expectation, with a message naming 12 as the thing
  that would break it). Both were reading a regression where there was a
  correction.

  What it costs in the payload is nothing a visitor sees. Running the real
  extraction pipeline over the 10 captured pages in `lens-reader/test/corpus`
  at both versions, the Markdown is BYTE-IDENTICAL on 10 of 10. Three pages
  differ in the intermediate content HTML and every difference is one of the
  three rows above: `clipPath` on stripe.com, `<!--?-->` on the two MDN pages.
  The parity gate is unmoved, at 4 of 4 across 48 documents, those 10 among them.

  The override still forces the oracle onto the same generation, which is what
  keeps that gate meaning anything. Re-evaluate it when linkedom changes its
  parser range rather than carrying it by inertia. Its local tests pin the
  self-closing-script behaviour AGAINST THE BROWSER now, with the DOMParser line
  to re-run written at the assertion, and assert the resolved tree has no nested
  domutils under htmlparser2.

  Markdown is a focused first-party walk over Readability's finished article
  node. It replaced `turndown` 7.2.4 after a 36-document corpus preserved every
  word token in order while the Worker bundle moved 613.96 -> 594.61 KiB raw and
  153.32 -> 148.87 KiB gzip; the median of nine alternating 288-conversion
  trials moved 328.6 -> 89.7 ms (72.7% less conversion time).
  Unknown elements are transparent and only script/style bodies are discarded,
  so new semantic wrappers retain their prose instead of needing an allowlist.

  Its tests live in `lens-reader/test/` rather than the root suite, because the
  root suite runs under plain node with the ROOT workspace's dependencies. An
  import from `lens-reader/src/` fails in CI with `ERR_MODULE_NOT_FOUND` while
  passing on any workstation that has installed there.

- **`tools/photos/zenc/`** builds its libavif adapter with `cc` and `pkg-config`
  and links the installed native library (at least 1.0). Linux CI installs the
  development package and CLI, then checks byte parity for color and grayscale
  tiers at even and odd sizes. It pins `zenjpeg` 0.8.4, `image` and `serde_json` through Cargo. zenjpeg is
  the production JPEG thumbnail encoder, so a bump changes the BYTES of every
  photo re-encoded after it. Nothing re-encodes automatically, so the risk is
  deferred rather than absent: the next `bun run photos` run mints new
  content-hashed URLs. Read its releases for encoder output changes, and treat
  a quality or scan-search change as a reason to re-measure rather than to
  trust the version number.
  **It also depends on `halflight` by git rev, since 2026-09-02**: the resampling
  kernel that was `src/resample.rs`, now its own public MIT crate at
  `github.com/oddharsh/halflight`, pinned in `Cargo.lock` to a full rev and fetched
  over https. Halflight also owns the exact 16-bit sRGB and gamma-2.2 decode
  tables; zenc selects the curve from the source profile and uses those tables.
  A git dependency is outside the cargo ecosystem dependabot watches,
  so this pin moves only by hand: edit the `rev`, rebuild, and re-run the
  old-binary-against-new A/B that gated the swap (histograms over 165 stems, three
  tiers of 52 photos, resize, encode, all byte-identical the first time).

- **`cal/`** declares no package dependencies, since 2026-09-02. Its suite
  runs on bun:test against bindings in the workerd the root's wrangler
  resolves (bare `workerd serve` since 2026-12-05, see `cal/test/harness.ts`)
  with the root's types, so it cannot carry a second
  Cloudflare toolchain. Until that day it carried `vitest` and
  `@cloudflare/vitest-pool-workers`, the chain that pulled Vite 8, Rolldown,
  postcss, the `nanoid` override and a second esbuild: 68 lockfile entries for
  one runner, and one Dependabot lane that could split the miniflare stack.

- **`cf-garage/`** declares no runtime dependencies. Its one browser operation
  calls the native Browser Run `quickAction("screenshot", ...)` binding directly;
  pulling a general-purpose CDP client into this separately deployed demo Worker
  made a 146.26 KiB gzip bundle where the native action produces 2.77 KiB gzip.

  It declares ONE dev dependency since 2026-09-28: `wrangler`, as the root's
  exact pkg.pr.new URL, and that line exists for the `cf` CLI. `lwe-ask/`
  carries the same line for the same reason; `lens-reader/` cannot, being
  outside the workspace with its own lockfile, so cf does not run there. cf finds a
  project's dev server by reading that project's own manifest and never walks
  up to the workspace root, so without it `cf build` refuses with "No
  Cloudflare dev-server is installed in this project." Under bun's isolated
  linker the same URL resolves to the same store entry, so this adds 3 lines to
  `bun.lock` and zero packages. `catalog:` references the root pin, `check-wrangler` verifies the shared
  installation, and `wrangler:pin` changes the catalog once.

  **`cf` 1.2.0 is the exact root pin**, with
  @cloudflare/build-output-utils 1.0.4 alongside it. The `cloudflare-toolchain` group
  updates these pins and `@cloudflare/config` as each clears the release-age gate.
  `tools/lib/build-output.ts` lays the step 9 bundle out as the Build Output tree,
  and `.github/deploy-cf.sh` and `deploy:direct` upload it with
  `cf ... --prebuilt`, so the path that ships production resolves cf from
  `bun.lock` with its integrity hash. It costs a second Miniflare
  (`5.20261127.1-beta`) and Workerd (`1.20261127.1`) beside wrangler's: 44
  `bun.lock` lines, and 148 MiB for the darwin-arm64 workerd binary plus 12 MiB
  for Miniflare, measured that day. That breaks the one-Miniflare,
  one-Workerd property the Wrangler line above rests on, and the trade was
  made knowingly to get publishing off wrangler. Two overrides restored the
  property on 2026-12-07: `$workerd` puts cf on the root's Workerd, and
  `"miniflare": "catalog:"` puts it on wrangler's Miniflare, pinned in the
  catalog at the wrangler pin's commit and moved with it by `wrangler:pin`.
  `cf workers types` and `cf workers check --prebuilt`, the two cf paths that
  load Miniflare, both ran on it that day; `types:gen` stopped calling the first
  on 2026-12-15. Nothing on that path boots the
  second Workerd: `--prebuilt` uploads bytes, and the startup check
  (`cf workers check`) is the one cf command that runs it. cf's bin is a node
  script, so the wrapper runs it under node. Account tools also use the
  lockfile-pinned CLI via `tools/lib/cf.ts`, including `sql query`,
  `o11y issues`, and `builds workers`.


<a id="evaluated-and-declined-dmmulroyanti-slop"></a>

## Rules from dmmulroy/anti-slop

The repository adopts three [anti-slop](https://github.com/dmmulroy/anti-slop)
rules as `no-restricted-syntax` selectors in bunfig.toml's `[lint]`:

| rule | purpose |
|---|---|
| `no-runtime-typeof` | Parse inputs at a boundary; parsers and tests have explicit exemptions. |
| `no-shape-in-symbol-names` | Require a name for the domain value rather than a generic structure label. |
| `no-conditional-empty-object-spread` | Add conditional properties explicitly while preserving absent-versus-zero semantics. |

Until 2026-11-17 the three upstream rule files were vendored under
`tools/oxlint/anti-slop/` and loaded through `@oxlint/plugins`, so Bun ran
them in JavaScript. Each one only matches syntax, so a selector says the same
thing and runs natively. On that day's tree, with inline suppressions off,
both versions reported the same 23 findings by file, line and rule, and a
planted file drew the same 13. `bun lint --type-aware` fell from a 351 ms
median to 295 ms over 10 runs each, because no JavaScript rule means no JS
engine starts. Three things were given up: upstream's `allowInTypeGuards`
option (never enabled here), a re-sync by plain copy (a new upstream rule is a
selector rewrite, or a JavaScript rule that brings the engines back), and
per-rule suppressions (a `no-restricted-syntax` suppression covers all three
on its lines). `tools/tests/contract-lint-selectors.test.ts` holds the
selectors and the exemption override.

A fourth selector in the same list comes from a different set:
[interfere-inc/landmines](https://github.com/interfere-inc/landmines)'
`no-explicit-return-types`, narrowed. Upstream bans every return annotation
on an implementation. This repo bans only an annotation that contains `any`,
because that's the part of the lie a selector can see. Catching an annotation
wider than what the body returns would need the type checker, and lint rules
here have none. Its rationale and the 2026-11-18 counts are in bunfig.toml's
comment above the list. Two more, `no-fixed-sleep` and `no-flake-masking`,
are selectors in the override that covers test files, extended to Bun's
`retry`, `repeats` and `setDefaultTimeout`; their comment sits above that
override. `strict-msw` is a third selector there, ported without MSW: it
flags a test that assigns `fetch` on the global and points at
`tools/lib/fetch-routes.ts`, whose header says why MSW stayed out. The other
six landmines rules were measured against the tree that day; adopting any of
them is its own change.

The original 2026-08-15 evaluation rejected these rules and found several
others inapplicable because the source was JavaScript. Adoption and the
TypeScript migration superseded that conclusion. The unvendored rules are
not enabled; the old zero findings do not establish their applicability now.

The linter's built-in `vitest` plugin supplies `vitest/no-restricted-vi-methods` for `vi.mock` and
`vi.doMock`, so that equivalent rule needs no vendored copy. It does not
match Bun's `mock.module`: `cal/test/preload.ts` uses that API for the
`cloudflare:workers` virtual module, and other uses require review of the seam.

`[lint]` names no plugins: Bun's built-in ones need no loading, and a
`plugins` list there loads ESLint plugin packages, which run in JavaScript.
