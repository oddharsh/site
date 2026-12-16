# Maintenance runbook

For future me. Every recurring chore on aadhar.sh, organized by "I want to ___",
with the exact command and the gotcha that bit me last time. Deep design notes
and the full conventions list live in [CLAUDE.md](../CLAUDE.md); this is the ops sheet.

One site Worker, with three source islands:
- **public/** (aadhar.sh): the **Cloudflare Worker with static assets** (migrated off Pages 2026-06-30). Config is `cloudflare.config.ts` at the repo root (`wrangler.jsonc` until 2026-09-28, with a `wrangler.config.ts` beside it until 2026-12-07; docs/GOTCHAS.md gotcha 48): it points `main` at `.build/worker/index.js`, the assets tree is `ASSETS_DIRECTORY` (`.build/public`), and every deploy runs `build.ts` first (`BUILD_COMMAND`), so `assets.run_worker_first` (an allowlist derived from the route list in `src/worker/routes.ts`; static is the default) applies to the built tree; `workers_dev:false` (custom domain only). **Production deploy: merge to `main`; GitHub CI promotes the exact tested commit to the machine-owned `production` branch, then Cloudflare Workers Builds deploys it.** The config self-builds, so the Workers Build Deploy command ships the minified tree; local dev uses `config/dev/`, production plus a dev overlay, booted in bare workerd by `bun run dev` (readable source, fast reload). A local `wrangler deploy` is fallback-only. Verify after every deploy with `bun tools/verify-routes.ts https://aadhar.sh` (now also asserts `/nav.js` minified + `.src` twins resolve). All site bindings live in `cloudflare.config.ts`; secrets via `wrangler versions secret put`.
- **cal/** (coffee booking module): **LIVE** at `aadhar.sh/coffee`, dispatched by the same `aadhar-sh` Worker. Availability still serves from an SWR calendar snapshot (KV `cal:busy`, 4s upstream deadline, stale fallback); the GET page edge-caches 30s; booking fails closed if the calendar can't be vouched for. See [cal/README.md](../cal/README.md). `cal/wrangler.test.toml` is test-only; it is not a deployment target.
- **serendipity/** (event dashboard module): **LIVE** at `aadhar.sh/serendipity`, dispatched by the same `aadhar-sh` Worker. Its D1, secrets, route-specific CSP, and dashboard cache policy remain isolated in the module and shared root bindings.

[`.github/deploy-cf.sh`](../.github/deploy-cf.sh) runs `bun tools/build.ts` before uploading
`.build/worker/index.js` (the Worker, bundled and minified by the build's step 9) and `.build/public`. Local development uses
[`config/dev/`](../config/dev/cloudflare.config.ts), which spreads the production
config and overrides only the entrypoint, the assets directory, the build and
the cache, so a binding, route or cron added to `cloudflare.config.ts` reaches
dev with no second edit. `bun run dev` (`tools/dev.ts`) assembles
`.dev-assets`, bundles the readable Worker source, and boots it in one bare
workerd process with aadhar-counter beside it, through the capnp config the
test lane boots (`tools/lib/workerd-boot.ts`). It serves on
`127.0.0.1:8787` with the inspector on `9229` (`-- --port N --inspector-port
N`), keeps D1, KV, R2 and Durable Object state in `.wrangler/workerd-dev/data`
(delete it to reset), binds `.dev.vars` as secrets, and on a Worker or counter
edit rebundles and restarts workerd, about 225 ms from save to the new
response (`tools/dev.ts` has the measurement against `--watch`). Assets are
read through the farm per request, so they need no rebuild. BROWSER, IMAGES,
AI and the Analytics Engine datasets have no local simulation and stay
unbound.

There is no remote-bindings dev mode. `bun run dev:remote` ran `wrangler dev`
with KV, R2 and Browser remote until 2026-12-07, and `routes:check:remote`
covers the rows that need production data. Bare workerd can run the client half of a remote
binding (Miniflare's `remote-proxy-client.worker.js`, a plain Worker fed a
connection string), but the connection string comes from a proxy Worker that
wrangler's `startRemoteProxySession` uploads to the account as a preview.
A workerd version means uploading that proxy ourselves over the REST
API and wiring one client service per remote binding into the capnp config.

A merge passes through CI, branch promotion, version upload, and a traffic ramp.
Follow the [release path](#cicd-release-path) below; an uploaded version alone
has no production traffic.

The legacy `cal.aadhar.sh/` host redirects to `/coffee`. The work-calendar
redirect uses `WORK_CALENDAR_SLUG` and `WORK_CALENDAR_URL`; use the
[secret rotation procedure](#rotate-cals-calendar-or-approval-secret) to change them.

## Repository boundary and fresh checkouts

Git is the source of truth for the site code, checked-in configuration, tests,
workflows, and runbooks. A clean clone is intended to be buildable and
pushable; it is not intended to contain every piece of live operational state.

```bash
git clone git@github.com:oddharsh/site.git
cd site
bun install --frozen-lockfile
bun run --filter cal-aadhar-sh test
bun run perf-budget
```

The following are deliberately not committed and should be recreated rather
than copied between checkouts:

- `node_modules/`, `.build/`, `.wrangler/`, `.dev.vars`, and `.DS_Store` are
  local dependencies, build output, credentials, or caches covered by
  `.gitignore`.
- Worker secret values live in Cloudflare, not GitHub: `cloudflare.config.ts` names
  them but does not contain them. The contents of KV/R2/D1 are external state
  too, as is Resend's domain verification.
- DNS records, the account resources the bindings point at, the Worker
  inventory, and the Workers Build project settings are still external state,
  but their intended values are now declared in [`infra.json`](../config/infra.json) and
  diffed by `bun run infra:check`. See "Infrastructure declaration" below.
- The curated photo source folder is outside the repository by design; the
  checked-in derivative metadata and image tiers are the repo-facing artifacts.

`AGENTS.md` is a symlink to `CLAUDE.md`, so both agent entrypoints read the same
instructions. Preserve Git mode `120000`; a second copied file would drift.
Check symlinks with:

```bash
git ls-files --stage | awk '$1 == 120000 { print }'
```

Before committing, `git status --short` should show only intentional source
changes, and `git ls-files --others --exclude-standard` should be empty.

### Where a build spends its time

Every build ends with one `phases:` line naming its five slowest steps, and
writes the whole table to `.build/phases.json`: wall and CPU milliseconds for
each numbered step of `tools/build.ts`. CPU above wall means the zlib pool or
the zstd workers ran in parallel; CPU well below wall means a subprocess or the
disk. Read it before optimizing anything.

Local builds keep their brotli q11 twins, zstd frames and minified inline
blocks and pages in `node_modules/.cache/aadhar-build/` (`tools/lib/build-cache.ts`). Each entry is
keyed on its input, the encoder's parameters and `Bun.revision`, and decoded
against its input before use, so a cached build stages the same bytes as a cold
one. Measured 2026-10-08: an unchanged rebuild drops from about 3.0 s to 1.6 s,
and a one-word page edit to 1.7 s. CI and Workers Builds never enable it
(`CI`, `WORKERS_CI`), and `BUILD_COMMAND` sets `BUILD_CACHE=0`, so a
hand-run `deploy:direct` or `deploy:version` builds cold too. To time a cold build locally, run
`BUILD_CACHE=0 bun run build`; deleting the directory is always safe.

The previous `.build/` is renamed into `node_modules/.cache/aadhar-build-trash/`
and deleted by a background `rm -rf` while the next build runs, which took the
220 ms the delete cost off the front of every build. A build killed mid-sweep
leaves its trash there for the next build to take.

## Conflicts on machine-owned files

Regenerate a derived file rather than hand-merging it: `bun install` for a
lockfile, `bun run derive:check -- --lock` for `config/derivations.lock.json`.
`bun run conflicts` says, per file, whether GitHub's web editor can take a
conflict or it needs a local checkout.

Before that, `bun run inflight` names every open PR and live `claude/*`
branch touching the files this branch touches, and any gotcha number, route
row, derivation id or cron slot two of them claim differently. Those
collisions merge cleanly and still need a renumber, so catch them before CI
goes green. A SessionStart hook runs it for every Claude Code session here.

## Rotate Cal's calendar or approval secret

Run these from the repository root. `wrangler versions secret put` creates a
new Worker version with the updated secret; production keeps its current version
until you deploy the new one. See [Cloudflare's secrets documentation](https://developers.cloudflare.com/workers/configuration/secrets/).

The command copies the code of the newest uploaded version, and every branch
push uploads one, so the newest is often an unmerged PR. Before setting a
secret, compare what serves with what is newest (both list newest first):

```bash
bun run cf workers deployments list --worker aadhar-sh
bun run cf workers versions list --worker aadhar-sh --per-page 5
```

If the newest version is the one serving 100%, the version the last
`secret put` returns is production's code plus the new secrets. Promote that
exact version:

```bash
bun run deploy:promote --version <version-id> --steps 100 --dry-run
bun run deploy:promote --version <version-id> --steps 100
```

The 100% step avoids serving two signing secrets during the transition.
Review the dry-run target before moving traffic.

If a branch preview is newest, don't promote: that ships its unmerged code.
Leave the returned version unserved. Each new version copies the newest one's
secrets, so they go live with the next production deploy. On 2026-11-28 the
newest version was PR 1933's branch preview while production served
`ab7189f9`; the version a `secret put` built from that preview still listed
`WORK_CALENDAR_SLUG`, set long before the preview existed. Secret values stay
out of Git.

### Change the availability calendar (`ICAL_URL`)

Create a new Google Calendar **secret address in iCal format** (or the
equivalent read-only iCloud feed), then replace the secret:

```bash
bun run wrangler:site versions secret put ICAL_URL
```

Paste the new feed URL when prompted, then deploy the returned version as above.
To refresh availability after the new version serves all traffic, delete only
the derived snapshot and ask the live slots endpoint to refresh:

```bash
BOOKINGS_NS="37acb65118fe485583a90a94cb89365e"
bun run wrangler kv key delete --namespace-id="$BOOKINGS_NS" "cal:busy" --remote
curl -fsS https://aadhar.sh/coffee/slots | jaq .
```

The feed is cached for up to five minutes at the edge; a changed URL normally
gets a new cache key. The booking path fails closed if the new feed cannot be
read, so verify that `/coffee/slots` returns JSON before relying on it.

### Change the unlisted Google Calendar redirect

This is separate from `ICAL_URL`. `WORK_CALENDAR_URL` is the destination that
the exact secret path on `cal.aadhar.sh` redirects to, and the Worker accepts
only an `https://calendar.app.google/...` destination. Set the destination
first, then the new random-looking path segment:

```bash
bun run wrangler:site versions secret put WORK_CALENDAR_URL
bun run wrangler:site versions secret put WORK_CALENDAR_SLUG
```

The second command returns a version that carries both changes. Promote it
only if the check [above](#rotate-cals-calendar-or-approval-secret) found the
serving version newest; otherwise both go live with the next release. Verify
the new path without following the redirect and confirm that the old
path no longer matches:

```bash
curl -fsSI "https://cal.aadhar.sh/<new-slug>"
curl -sSI "https://cal.aadhar.sh/<old-slug>" | head
```

The response should be `302` with the expected Google Calendar `Location` for
the new path, and the old path should be `404`. Do not put either value in
GitHub or in a public page.

A second unlisted link lives beside it in `CALENDAR_LINK_SLUG` and
`CALENDAR_LINK_URL`. Its destination is the full
`https://calendar.google.com/calendar/.../appointments/schedules/...` URL,
since there is no short link to resolve. Both are optional: while either is
unset the path 404s and the work-calendar slug keeps working. Set them the
same way, URL first:

```bash
bun run wrangler:site versions secret put CALENDAR_LINK_URL
bun run wrangler:site versions secret put CALENDAR_LINK_SLUG
```

### Rotate the Cal approval/decline signing secret (`SIGNING_SECRET`)

Generate a new value and replace the Worker secret:

```bash
openssl rand -hex 32 | bun run wrangler:site versions secret put SIGNING_SECRET
```

Deploy the returned version to 100% as above, or let the next release carry it
when a branch preview was newest. Once it serves all traffic,
outstanding approve, decline, and location links signed with the previous secret
are invalid. Bookings remain; handle pending requests manually or let them expire
after `PENDING_TTL_DAYS`.

For a routine rotation, send one throwaway booking after the change and verify
that the new approval link works. For an emergency rotation, prioritize the
rotation and treat all previously emailed links as compromised.

### Rotate or extend AadharshBot's signing keys

Each key in `public/.well-known/http-message-signatures-directory` carries `nbf`
and `exp` in seconds, with `exp` at most a year out.
`contract-web-bot-auth-keys-expire-60-days-out` fails every PR from 60 days
before the soonest `exp`. Either answer clears it:

- **Extend.** Move that key's `exp` forward, under a year out, and deploy.
- **Rotate.** Put the new secret in with
  `bun run wrangler:site versions secret put RN_SIGNING_KEY_JWK` (or
  `RN_SIGNING_KEY_MLDSA_JWK` for sig2), and in the same change replace the
  public key in the directory, with `kid` set to its RFC 7638 thumbprint, `nbf`
  set to the deploy time and a new `exp`. The handler 503s whenever a secret
  and its published key disagree, so both land in one version: set the secret
  while that PR waits, then merge it next, so its release is the next
  production deploy. Promoting the `secret put` version instead would pair the
  new secret with whatever code was newest, and any other release in between
  pairs it with the old public key.
  The handler also allows exactly one Ed25519 key, so this is a hard cut rather
  than the draft's overlap of old and new keys.

## CI/CD release path

1. [CI](../.github/workflows/ci.yml) runs one required job, `validate`: lint,
   typecheck, the build with its performance budget, `derive:check`, the local
   route oracle, the bun contract suite, and Cal's tests. Cal and Serendipity
   ship inside the site Worker. [Photos](../.github/workflows/photos.yml) runs
   zenc's tests and the histogram reproduction only on PRs that touch photo
   code, tiers, `rust-toolchain.toml` or `.cargo/`. `infra:check`, `checkpoints:check`, the osv scan and the
   auxiliary Worker dry-runs are workstation commands now.
2. [Promote production](../.github/workflows/promote-production.yml) advances
   `production` after successful CI on current `main` and a merged PR.
   Manual dispatch requires a full SHA with successful main push CI and a merged PR.
3. Cloudflare Workers Builds deploys that commit at 100% (`wrangler deploy`).
   Branch builds only upload a preview version and move no traffic.
4. The promote workflow's `after-release` job waits for `/whoareyou.json` to
   report the promoted commit on one version across eight reads. A timeout
   fails verification without rolling back. After verification it runs the advisory `dcz:check`, and dispatches
   `dictionary-roll.yml`. There is no automatic ramp or rollback since
   2026-09-28; roll back from a workstation with `bun run deploy:promote --rollback`.
5. If the release carried a changelog entry, record it in D1 from a
   workstation once step 4 passes: `bun run checkpoints:record`. Nothing above
   writes D1, because CI's Cloudflare token is read-only.
   [Release a change](#release-a-change) has the detail.

### When a stacked PR blocks promotion

After the parent merges, verify that the child targets `main` and its diff
contains only the intended changes before merging it. In the
[failed promotion after #2199 and #2205](https://github.com/oddharsh/site/actions/runs/48911999640),
both commits reached `main`, but GitHub still listed the parent branch as
the base of #2205.

If promotion refuses a green CI commit, compare its SHA with the current
tip and inspect the PRs GitHub associates with that tip.

```sh
git fetch origin main production
git log --oneline origin/production..origin/main
gh api "repos/oddharsh/site/commits/$(git rev-parse origin/main)/pulls" \
  --jq '.[] | [.number, .base.ref, .merged_at]'
```

If `main` has advanced, follow CI for the newer commit. If the tip has no
merged PR with base `main`, retries and manual dispatch hit the same guard.
Review the full pending range before merging the next reviewed PR directly
into `main`. Follow its CI and promotion through the live checks in step 4.

### Auxiliary Workers deploy themselves (from 2026-10-05)

cf-garage, lwe-ask, lens-reader and aadhar-counter each get their own Workers
Builds trigger, connected to this repository. `bun tools/aux-builds.ts` prints
the plan and `--apply` creates them through Cloudflare's `cf` CLI. For a Worker
that already has a trigger, it changes only the watch paths, to match the file.
Run it from a workstation logged in with `bun run cf auth login`, because
nothing in CI can do this: its token is read-only by design. The dashboard path
(Workers & Pages > the Worker > Settings > Builds) works too. Every trigger
uses the same settings except the variable and the watch paths:

| setting | value |
|---|---|
| Root directory | `.` (the install has to run at the root, where the pinned cf and wrangler are) |
| Production branch | `production`, so a Worker redeploys only after a merged, CI-green commit is promoted |
| Non-production branch builds | off |
| Build command | blank |
| Deploy command | the Worker's wrapper, below |
| Build variables | `SKIP_DEPENDENCY_INSTALL=true`, and the wrapper's directory variable set to the Worker's directory |

| Worker | Deploy command | directory variable | build watch paths (include) |
|---|---|---|---|
| cf-garage | `bash .github/deploy-cf.sh deploy --provision=false` | `WORKER_DIR=cf-garage` | `cf-garage/*`, `src/worker/lib/*` |
| lwe-ask | `bash .github/deploy-cf.sh deploy --provision=false` | `WORKER_DIR=lwe-ask` | `lwe-ask/*`, `src/worker/lib/*` |
| lens-reader | `bash .github/deploy-cf.sh deploy --provision=false` | `WORKER_DIR=lens-reader` | `lens-reader/*`, `src/worker/lib/*` |
| aadhar-counter | `bash .github/deploy-cf.sh deploy --provision=false` | `WORKER_DIR=counter` | `counter/*`, `cal/src/ledger.ts`, `src/worker/lib/*` |

Each auxiliary Worker can deploy through cf using the build in this repo.
`tools/lib/build-output.ts <dir>` bundles the Worker with the site's bundler
(`tools/lib/worker-bundle.ts`), writes `<dir>/.cloudflare/output/v1/`, and
`deploy-cf.sh` publishes it with `cf deploy --prebuilt --provision=false`, so cf
never hands the build to wrangler. With `WORKER_DIR` set, the wrapper refuses
anything else. The counter's `unsafe.metadata.code_update_strategy` rides in
`worker.config.json`, and cf sends it in the upload's metadata exactly as
wrangler did (key order aside, 2026-12-07). The cf wrapper installs Lens
Reader's separate frozen lockfile before bundling. All four live build
configurations still used the Wrangler wrapper when checked on 2026-12-08.
After the cf wrapper reaches the production branch, switch each Worker's
Deploy command and directory variable in the dashboard together.
`aux-builds.ts` reports live deploy commands that differ from this table.

The watch paths are each Worker's own directory plus everything outside it
that it imports. If a Worker gains an import from somewhere else, add that
path here and in `tools/aux-builds.ts`, then run
`bun tools/aux-builds.ts --apply`, which brings the live trigger's watch
paths in line. Until then, a change there won't redeploy it.
`bun.lock` is left out on purpose: the nightly wrangler bump would otherwise
redeploy all four with unchanged code. The counter's deploy must stay
`deploy` (never `versions upload`), because it owns a Durable Object.

Stage each one the way the site's commands were staged: connect it, then
confirm the first build's log shows the wrapper's `running /…/node_modules/…`
line naming the Worker's directory before relying on it.

To run CI manually, select the desired branch in Actions, or run
`gh workflow run ci.yml --ref <branch>`. All validation jobs check out the
event's commit. The former custom `ref` input is removed: overriding checkout
could execute another revision with the dispatch branch's cache access and
attach its result to the wrong commit. Manual runs retain a separate concurrency
group so they can recover from a stuck PR run.

Workers Builds uses the settings declared under `release` in
[`config/infra.json`](../config/infra.json): branch `production`, repository root
`.`, an empty Build command, and these two Deploy commands:

```sh
bash .github/deploy-cf.sh deploy --provision=false   # production
bash .github/deploy-cf.sh workers versions create   # non-production branches
```

The wrapper builds (`tools/build.ts`), lays out the Build Output tree
(`tools/lib/build-output.ts`, which refuses a tree that leaves cf anything to
create), and runs the pinned cf entrypoint under Node with `--prebuilt`. Keep the
dashboard Build command empty to avoid building twice.
For the auxiliary `cf-garage/` Worker, commands run from its directory with
`--x-new-config`; its TypeScript config does not accept `-c`.

Site validation runs lint and typechecks before its build. Native photo
validation runs independently and caches Cargo dependencies and artifacts with
`Swatinem/rust-cache`, scoped to `tools/photos/zenc`. Its key includes the job,
platform, Rust compiler, Cargo manifests/locks, runner image and libavif package
version. The encoder and C adapter rebuild, and tests and Clippy run on cache
hits. Cache misses use the same commands; no test result is cached.

The contract matrix downloads a tar archive of this run's validated `.build`
tree, preserving hidden assets and symlinks. Every cell runs the full suite;
`fail-fast: false` lets all four report. The required join includes the matrix,
so any failed or skipped cell blocks validation. Artifacts expire after one day.

CI builds the site once through `bun run perf-budget`. It runs `tools/build.ts`
(step 9 bundles the Worker), lays the bundle out as the Build Output tree
(`tools/lib/build-output.ts`, the tree `cf ... --prebuilt` uploads), and runs `cf workers versions create
--prebuilt --dry-run`, which validates the Worker config. `bun run routes:check
--prebuilt .cloudflare/output/v1/workers/default/bundle` and `cf workers check`
both read that one tree. The
prebuilt directory is for output created in the current job; it is not a
cross-run cache. A missing bundle fails the route check, so a standalone run is
`bun run perf-budget && bun run routes:check`.

The network job runs infrastructure, vulnerability, ramp, pin-queue and D1
checks alongside the code checks. Deployed-state drift cannot prevent code
validation, and network latency overlaps the tests. Confirmed drift still
blocks the required `validate` join.
If a code change must deploy to resolve that drift, validate locally, use the
`deploy:direct` fallback, then rerun CI.

CodeQL's language matrix lives in [codeql.yml](../.github/workflows/codeql.yml)
and `repository.code_scanning` in `config/infra.json`. Change both together.
The check requires the declared languages, pinned actions, and CodeQL's default
query suite and threat model. Rust and Python currently serve build tooling;
revisit the scan coverage if either language starts serving requests.
A push that changes only paths CodeQL never reads (lockfiles, the Bun pin,
Markdown, photo tiers, `src/dict`) skips the scan. Before adding a path to
that `paths-ignore` list, check it against the extraction log of a recent
run; `contract-codeql-skips-only-what-it-never-reads` holds the list to it.

Default CodeQL setup must remain off alongside the committed workflow. That API
check needs a workstation credential with repository Administration access;
CI's `GITHUB_TOKEN` cannot perform it. `infra:check` reads the environment
variable, so a CLI login alone does not enable that check:

```bash
GITHUB_TOKEN=$(gh auth token) bun run infra:check
gh api repos/oddharsh/site/code-scanning/default-setup   # expect state not-configured
```

### Ramp a release by hand (`bun run deploy:promote`)

Production deploys at 100% on its own. A manual ramp is for a version you
uploaded without deploying (`bun run deploy:version`) and want to watch at 10%
first, and `--rollback` is how any bad release is undone.

For a workstation ramp, inspect the target first:

```bash
bun run deploy:promote --dry-run
bun run deploy:promote --status
bun run cf workers versions list --worker-id aadhar-sh
bun run deploy:promote --version <version-id> --to 10
# Inspect the canary and Workers Logs before continuing:
bun run deploy:promote --version <version-id> --steps 50,100
```

The dry-run prints the target's eight-character prefix. Find its full ID in the
version listing and use that same ID for both traffic commands. The default
`bun run deploy:promote` walks 10%, 50%, and 100% automatically; it has no
interactive approval pause. `--to` stops after one step, and `--version` selects
an explicit target instead of the newest production-aliased upload.

After each traffic change, the script waits for propagation and checks
`/whoareyou.json`, which reports the answering version:

- Twelve requests use `Cloudflare-Workers-Version-Overrides` to probe the target.
  An unapplied override or a fully stalled pinned probe is reported; the sampled
  probe then carries the check.
- Forty requests use separate `Cloudflare-Workers-Version-Key` values to sample
  the split. An intermediate step with no target response retries up to three
  windows before failing.

HTTP errors, an entirely unmeasurable sampled window, or a partial step with no
target responses stop the ramp. The probes cannot establish visual correctness
or acceptable latency. Inspect the affected routes and Workers Logs filtered to
`v`, the eight-character version prefix.

A failed ramp does not roll back automatically. Inspect the serving state, then
use the rollback command if reverting is the intended response:

```bash
bun run deploy:promote --status
bun run deploy:promote --rollback
```

`deploy:direct` builds and deploys the checkout at 100% without the ramp.
It remains the fallback for the infrastructure-check deadlock described above.

### Version affinity (the Transform Rule)

The intended rule lives under `zone.version_affinity` in
[`config/infra.json`](../config/infra.json). Check its deployed state with
`bun run infra:check` using the zone-read permissions listed below. If the rule
is missing or differs, use this setup procedure to restore the declaration.

**What it fixes.** Every document here references content-hashed shell assets
(`/a/luna.<hash8>.css`, `/a/nav.<hash8>.js`), the build keeps exactly one hash per
asset, and during a gradual deployment each request routes to a version
independently. So a document from one version asks for an asset the other version
has never heard of and gets a 404. `/a/*` is `run_worker_first` and is not in
`CACHEABLE_PATHS` (`routes.ts`), so nothing bridges the two. At the 10% canary step that
is roughly 90% of the new-HTML cohort plus 10% of the old-HTML cohort, per changed
asset, on any release touching `nav.js` or `luna.css`. Cloudflare's docs name this
exact case as what version affinity is for.

On the `aadhar.sh` zone, go to **Rules**, create a rule, and pick **Request
Header Transform Rule** from the type list (under "Transform requests or
responses"). The list also offers Redirect, URL Rewrite, Configuration, Origin,
Cache and Response Header rules; none of those can set a request header.

Then, in the two panes of the editor:

| pane | field | value |
|---|---|---|
| When incoming requests match | Expression (use the Expression Editor, not the visual builder) | `not any(http.request.headers.names[*] eq "cloudflare-workers-version-key")` |
| Then | Operation | Set dynamic |
| Then | Header name | `Cloudflare-Workers-Version-Key` |
| Then | Value | `ip.src` |

The visual builder has no field for "this header is absent", which is why the
expression goes in as raw text. Validate it in the dashboard's own editor before
saving; that editor is the only thing anywhere that checks this syntax.

**The expression guard is load-bearing.** A blanket `true` would overwrite the
per-request keys `deploy:promote` sends and collapse every sampled sweep onto one
version, which the ramp reads as a dead deploy. That fails closed rather than
shipping anything bad, and it aborts healthy releases until someone works out why,
so `check-infra.ts` asserts the exemption and a contract test pins it against the
header the sampler actually sends.

`ip.src` rather than the cookie Cloudflare's docs prefer. A cookie means minting
one per visitor, which is a tracking-shaped change to a site whose `/whoareyou`
makes claims about what it does not collect, and a `Set-Cookie` on the HTML
response would take the page out of shared caches.

Verify it after the next ramp reaches a split:

```bash
curl -s https://aadhar.sh/whoareyou.json -H 'Cloudflare-Workers-Version-Key: probe-1' | jaq -r '.groups[]|select(.title=="Server").fields[]|select(.k=="Serving version").v'
```

Same key twice must report the same version; different keys should spread across
both. `bun run infra:check` reads the rule itself, and needs a token carrying
`Zone:Transform Rules:Read` and `Zone:Zone:Read`. Neither is among CI's six
account reads, so in CI that section always degrades to a note and the assertion
is a workstation run, the same standing as `repository.code_scanning`.

### Preview URLs

**They work since 2026-09-29.** Every branch push uploads a version, and each
one answers at `<version-prefix>-aadhar-sh.aadharsh2010.workers.dev` and at
`<branch-alias>-aadhar-sh.aadharsh2010.workers.dev`; the Workers Builds
comment on the PR links it. Wrangler prints a `Version Preview URL:` line on
upload.

For eight weeks before that they served nothing: `aadhar-sh` exported the
`Counter` Durable Object, Cloudflare generates no version URLs for a Worker
that implements one, and every version carried `has_preview: false` while
every config said previews were on. Moving `Counter` to `aadhar-counter`
fixed it. The diagnosis and the move are in the CLAUDE.md sections "Preview
URLs SERVE since 2026-09-29" and "Moving Counter out", cut in #1126 and still
readable with `git show c3af691b^:CLAUDE.md`. **Keep this Worker free of Durable
Objects**, or every preview URL goes back to a 404 that says nothing about why.
The one-read check is the version's `has_preview`:

```bash
curl -s -H "Authorization: Bearer $(bun run wrangler auth token 2>/dev/null | tail -1)" \
  "https://api.cloudflare.com/client/v4/accounts/<account>/workers/scripts/aadhar-sh/versions?per_page=5" \
  | jq '[.result.items[].metadata.has_preview]'
```

`previewUrls: true` in `cloudflare.config.ts`, with `workersDev: false` kept.
Production has no workers.dev address; were previews possible, each uploaded
VERSION would get one at `<version-prefix>-aadhar-sh.<subdomain>.workers.dev`,
and `--preview-alias` would give it a stable name instead of a prefix.

The setting is explicit because `preview_urls` defaults to whatever
`workers_dev` is. Deleting the line silently turns every preview back off, which
is exactly what had been happening: every version this repo ever uploaded was
unservable and nothing said so.

**A preview runs production bindings and secrets.** There is no per-version
override in Cloudflare, so it is the same RN_KV, the same `aadhar-photos`
bucket, the same three D1 databases, the same `RESEND_API_KEY`.
`src/worker/lib/preview.ts` is what makes the URL safe to paste into a
PR:

- every response gets `X-Robots-Tag: noindex, nofollow`, including redirects and
  images, which the security wrapper otherwise skips
- unsafe methods are refused by default, so a POST route added next month is
  guarded the day it is written and nobody has to remember
- the GET-shaped writes are named individually, because the method rule cannot
  see them: `/hit`, `/approve`, `/decline`, `/webmention/approve`,
  `/webmention/decline`, `/ledger/prefetch`
- `/mcp` is the one POST exception (read-only JSON-RPC over an allowlist)
- reads all pass, `/lens/*` included

Three contract tests cover it. If you ever need previews without the guard, the
answer is Cloudflare Access on the hostname, not deleting the guard.

### Local dev and the route oracle against production data

```bash
bun run routes:check:remote [sha]   # the remote rows, on that commit's preview URL
```

`routes:check:remote` runs the rows `verify-routes.ts` marks `remote`, whose
assertions depend on content a local Worker structurally cannot have: the
signing directory, `/around/json`, `/photos` and `/images/full/<key>`. It
reads the commit's preview URL from its Workers Builds check run, so push first
and wait for that build. A preview runs production's bindings and secrets, so
all four can pass, and it needs only `gh`, no Cloudflare credential. It skips
`/lens/fetch` and `/lens/shot` (`writesOnGet`): on a cache miss their GET
writes the lens KV cache production reads, and the write guard above lets a GET
through. The post-deploy sweep against production still asserts both. CI's
`routes remote` job runs it on every pull request from this repository with
`--wait 600`, polling for the build; it can fail its job, never the run. Plain
`bun run routes:check` stays the required gate and stays honest about what it
skips.

### Infrastructure declaration

`cloudflare.config.ts` declares the compute layer and CI dry-runs it, so a bad route
or a missing binding already fails a PR. [`infra.json`](../config/infra.json) covers the
layer above that: DNS records, the account resources the bindings point at, the
Worker inventory, and the Workers Build settings. `bun run infra:check` diffs
the declaration against reality. It is read-only by design and has no apply
path; editing `infra.json` changes what the check demands of production, never
production itself.

Three tiers, by what they cost to run:

| tier | needs | covers |
|---|---|---|
| tree | nothing | binding names agree with `cloudflare.config.ts`; every `consumer` file exists; the release block agrees with the Worker config |
| dns | network | every declared record, via DoH against two independent resolvers, plus the nameservers and the DNSSEC `DS` |
| edge | network | zone settings that are load-bearing for something this repo does, read as observed production responses |
| account | a read-only token | the KV/R2/D1 IDs actually resolve; declared Workers are deployed and retired ones are gone |

Same hard-versus-advisory split as the performance budget. A hard failure means
"we checked and it is wrong." An advisory means "we could not check" (resolver
unreachable, no token) and never fails the run, so a network blip cannot redden
a PR that only touched CSS. Use `--strict` to promote advisories to failures
when you want a real audit, and `--offline` for the no-network tier alone.

Resource IDs live in `cloudflare.config.ts` and nowhere else. `infra.json` names what
must exist and why, and the checker joins the two by binding name, so the two
files cannot drift into describing different worlds.

**The token.** CI reads `secrets.CLOUDFLARE_API_TOKEN` and the optional
`vars.CLOUDFLARE_ACCOUNT_ID`; with neither set the account tier just skips.
Scope the token to reads only: Account Settings:Read, Workers Scripts:Read,
Workers KV Storage:Read, Workers R2 Storage:Read, D1:Read, **Workers Builds Configuration:Read**.
Nothing in this repo may hold an `Edit` scope, because Workers Builds being the
only publisher is the release backstop.

```bash
gh secret set CLOUDFLARE_API_TOKEN --repo oddharsh/site
```

**The permission is called `Workers Builds Configuration` in the token form, not
`Workers CI`.** Cloudflare's own permissions reference lists it as "Workers CI"
and the Builds API docs call it "Workers Builds Configuration"; the dashboard
agrees with the API docs, and the dashboard is where you actually click. Typing
"Workers CI" into the permission search returns Workers Scripts, Workers Agents
Configuration, and Workers Builds Configuration, and none of them is named what
you searched for. Verified at the form 2026-08-04.

`Workers Builds Configuration:Read` joined the list on 2026-08-04, when the release block stopped
being a manual review item. It lets `infra:check` read the live Workers Builds
triggers and fail on drift in the Deploy command, Build command, or root
directory — the one part of the release path that lives outside this repo and
could previously be changed with nothing noticing. It is the read half of the
permission whose Edit half changes those fields, so it detects drift and cannot
cause it. Until you add it, that section degrades to a note naming the missing
scope and the values fall back to intent.

#### Roll it out in this order, or you rebuild the deadlock

The `infra:check` promotion deadlock described above is not a one-off; it is what
happens whenever a check asserts against production state that a merge has not
reached yet. Turning on this verification is exactly that shape, so the sequence
matters:

1. **Merge the change** that declares `versions upload` in `infra.json`, with the
   CI token still on its old scopes. The new section degrades to a note, nothing
   fails, and the merge deploys normally under the current dashboard command.
2. **Flip the dashboard**: Workers Builds → the site Worker → Settings → Build →
   Deploy command → `bash .github/deploy-wrangler.sh versions upload
   --x-provision=false --x-auto-create=false`, the string declared in
   `infra.json` and exact-matched by `check-infra.ts`. Leave Build command
   blank and the non-production command alone (it already uploads).
3. **Then** rotate `CLOUDFLARE_API_TOKEN` to add `Workers Builds Configuration:Read`.

Backwards — scope first, dashboard second — and `infra:check` starts failing on a
drift that only the dashboard can fix, on every branch, while promotion is gated
on that same check. The way out would again be the local `bun run deploy:direct`
fallback, which is a silly thing to need over a settings form.

Each resource class is queried independently, so a token missing one scope
degrades only that section and the advisory names the scope to add. Cloudflare
returns error 10000 for both "bad token" and "token lacks this scope", so the
message says which permission the failing section wanted.

### The compression rule (brotli ahead of zstd)

**Owner-run, once, by hand.** `infra:apply` is scoped to DNS and cannot create a
Rules entry, and nothing in this repo may hold an `Edit` scope. So this is a
dashboard or personal-token action; `infra.json`'s `compression-prefers-brotli`
check is what keeps it honest afterwards.

**It fixes two things.** One is a preference, the other is a hole.

*Preference.* Cloudflare's default is zstd, and Chrome and Edge both advertise
zstd, so most visitors get it. Its on-the-fly zstd is *worse* than its own
on-the-fly brotli on this content. Measured 2026-07-28 against
`/images/manifest.json`, whose 35,162-byte body is identical on every request
(the homepage's is not — a random 12-photo grid swings the size ~1.4KB per
render, wider than the effect being measured):

| encoding | bytes | vs brotli |
|---|---|---|
| br | 6,642 | — |
| zstd | 6,847 | +205 (+3.1%) |
| gzip | 7,159 | +517 |

*Hole.* Cloudflare's default content-type list carries `text/x-markdown`, the
pre-RFC name, and **not** `text/markdown`, the RFC 7763 type this site correctly
serves. So every Markdown surface shipped uncompressed — `/index.md`, `/auth.md`,
`/whoareyou.md`, `/bot.md`, and the `src/content/md/` twins. 12,302 bytes that brotli
takes to 5,943, a 52% loss on exactly the surfaces built for agents and LLM
crawlers, which prefer the `.md` representation. Serving `text/x-markdown` to win
compression is the wrong fix: that is a deprecated type, and agents expect the
registered one.

**The rule is scoped by PREFIX, not by an enumerated list**, because the markdown
hole is what an enumerated list costs. `text/*` covers html, plain, css, xml,
markdown, and anything text-shaped added later; `application/*` covers json,
javascript, wasm, ld+json, manifest+json; `image/svg+xml` is the one image type
worth compressing. Everything binary is excluded by construction rather than by
omission:

```
starts_with(http.response.content_type.media_type, "text/")
or starts_with(http.response.content_type.media_type, "application/")
or http.response.content_type.media_type == "image/svg+xml"
```

**What this does to the dcz deltas: nothing, but verify it rather than assume it.**
`dcz` is not `zstd` — they are different `Content-Encoding` values, and the rule's
algorithm list governs only what the EDGE compresses. Delta responses arrive from
the Worker already encoded (`encodeBody: "manual"`), and shared-dictionaries
passthrough is explicit that Cloudflare "treats `dcb` and `dcz` as valid
Content-Encoding values end to end, without recompressing them." Dropping zstd
from the candidate list does not drop dcz.

The residual risk is that the expression above *does* match those paths by content
type: `/a/nav.<hash>.js` is `text/javascript` and `/a/luna.<hash>.css` is
`text/css`, both already carrying `content-encoding: br` or `dcz` from the Worker.
Cloudflare's compression-rules docs do not state what a rule does to a response
that is already encoded. Standard CDN behaviour is to pass it through, and the
passthrough guarantee above covers the dangerous half — but double compression is
precisely the bug gotcha 13 records, it survived three wrong suspects, and on the
render-blocking shell it fails as a white screen rather than a slow page. So
`bun run dcz:check` after deploying the rule is a gate, not a formality.

A path exclusion (`and not starts_with(http.request.uri.path, "/a/")`) is
available as belt-and-braces and costs nothing, since those bytes are already
brotli q11 and CF could only make them worse. It does NOT generalize to the static
pages: `/garage/*` and `/lwe/*` serve dcz when a dictionary is offered and are
compressed by Cloudflare when one is not, so no path predicate separates the two
cases. Verification is what covers those either way.

**Do not use "All incoming requests"**, tempting as it is for the same
list-rot reason. This site is unusually binary-heavy: ~3GB of R2 originals served
from `/images/full/*` at ~26MB each **with Range support** (206, `content-range`,
`accept-ranges: bytes`), plus 474 already-compressed thumbnail files under `/i/`.
Ranges and compression are in tension — a byte range into a compressed body does
not map to a range in the original — so an edge told to compress those has to
either drop `Accept-Ranges` or skip the work, and Cloudflare's documentation
states neither. Compressing JPEG/AVIF/PNG also buys nothing; they are already
entropy-coded. The prefix expression sidesteps all of it.

**Dashboard: Rules → Overview → Create rule → Compression Rule.**

| field | pick |
|---|---|
| If incoming requests match | **Custom filter expression**, pasting the expression above |
| Compression options | **Enable Brotli and Gzip Compression** |

That preset reads "Brotli is the preferred compression algorithm. It will
automatically fall back to Gzip," which is the intent exactly, so Custom ordering
would be a hand-rolled copy of a built-in. It drops zstd from the candidate list
rather than ranking it below brotli, which is deliberate: every browser that
speaks zstd also speaks gzip, so nothing loses compression, and an omission
re-reads later as a decision where a subtle ordering would not. If Cloudflare's
zstd ever overtakes their brotli here, this is the switch to flip back.

By API:

```bash
curl "https://api.cloudflare.com/client/v4/zones/$ZONE_ID/rulesets/phases/http_response_compression/entrypoint" \
  --request PUT \
  --header "Authorization: Bearer $CF_RULES_TOKEN" \
  --json '{
    "rules": [
      {
        "expression": "starts_with(http.response.content_type.media_type, \"text/\") or starts_with(http.response.content_type.media_type, \"application/\") or http.response.content_type.media_type == \"image/svg+xml\"",
        "action": "compress_response",
        "description": "brotli over zstd (+3.1% here) and text/markdown, which CF default types miss — see infra.json",
        "action_parameters": {
          "algorithms": [
            { "name": "brotli" },
            { "name": "gzip" }
          ]
        }
      }
    ]
  }'
```

Verify in this order. The first two are the point of the change; the rest are the
regression check, because a compression change on a render-blocking path fails as
a white screen rather than as a slow page (gotcha 13 in CLAUDE.md):

```bash
bun run infra:check     # compression-prefers-brotli AND markdown-compressed must pass
bun run dcz:check       # deltas must still come back dcz, not recompressed
# the precompressed shell must be untouched, and the range-served originals must keep their ranges:
curl -sS -o /dev/null -D - -H 'accept-encoding: gzip, deflate, br, zstd' https://aadhar.sh/a/luna.0f8b829a.css | grep -i content-encoding
curl -sS -o /dev/null -D - -H 'range: bytes=0-99' https://aadhar.sh/images/full/XT509488.jpg | grep -iE "^HTTP|content-range|accept-ranges"
```

`infra:check` fails until the rule exists, by design: `infra.json` declares intent
and the checker reports reality, so a declared-but-absent rule is drift like any
other. Expect CI red on the PR that adds the declaration until the rule is live.

### Rebuilding the zone

`bun run infra:apply` is the write path, and the only thing in this repo that
can mutate Cloudflare. It prints a plan and stops; `--confirm` applies it.

```bash
bun run infra:apply                # plan; needs no credential at all
bun run infra:apply --confirm   # apply; needs CLOUDFLARE_API_TOKEN_WRITE
bun run infra:apply --prune     # also remove undeclared values on declared names
```

The plan diffs `infra.json` against public DNS over DoH, so producing one costs
nothing and reveals nothing. Only the write needs a token, and it reads a
**different environment variable** (`CLOUDFLARE_API_TOKEN_WRITE`) from the
read-only `CLOUDFLARE_API_TOKEN` the check uses. Two names means the write token
can never be picked up by the check path by accident, and CI's read-only token
can never satisfy the write path.

**It refuses to run in CI.** Production is unreachable from GitHub on purpose:
Workers Builds is the only publisher, and CI holds a read-only token so it
cannot become a second one. A write token in Actions would dissolve that, so the
script exits 1 the moment it sees `CI`.

**Deleting a record means emptying its `expect`, not deleting its entry.**
Removing the block from `infra.json` makes the record undeclared, and `--prune`
only ever touches declared names and any declared value subset, so the record
becomes invisible rather than removed. To delete a record, keep the entry, set
`"expect": []`, and run `--prune --confirm`. Remove the entry once the record is gone.

**Scope is DNS records whose `match` is `exact`, and nothing else.** That is the
exact set where `infra.json` knows the whole desired value, so it is the only set
recreatable from this file without inventing something. The plan lists what it
will not fix, and who owns it instead: Resend owns the DKIM key, Cloudflare
creates the proxied apex with the Worker custom domain, wrangler creates KV/R2/D1,
and Workers Builds deploys the Worker. Creates and updates happen by default;
deleting needs `--prune`, because an undeclared record is more often a
third-party verification TXT than junk.

**Full rebuild order**, if the zone is ever gone. Each step feeds the next:

1. Point the registrar at the nameservers in `infra.json` (`zone.nameservers`),
   then republish the DS record so `zone.dnssec.ds` matches again.
2. Create the storage with wrangler (`kv namespace create`, `r2 bucket create`,
   `d1 create`, `vectorize create`). Each mints a NEW id; paste them into
   `cloudflare.config.ts`, which stays the only place ids live.
3. Ship the Worker through the normal path (merge to `main`, CI promotes to
   `production`, Workers Builds deploys). This is what creates the proxied
   apex record. Restore the proxied `www` and `cal` CNAMEs and their redirects
   from the alias declarations in `infra.json`. Public DNS flattens these
   CNAMEs. To check the configured targets, run `infra:check` with
   `CLOUDFLARE_API_TOKEN` carrying Zone Read and DNS Read for `aadhar.sh`.
   The HTTPS redirect probes also run without a token.
4. `bun run infra:apply --confirm` for the mail and agent-discovery records:
   MX, SPF, DMARC, BIMI, SVCB. Nothing else rebuilds these, which is exactly why
   this path exists.
5. Re-verify the domain in Resend to reissue the DKIM key.
6. `bun run infra:check` should come back green.

**The edge tier.** Cloudflare exposes dozens of zone toggles and almost all of
them are defaults nobody here has an opinion about. The five in `infra.json`'s
`edge` block are the ones with a real consequence for something this repo does,
and three of the five are must-stay-OFF, which is the category that rots
quietest: enabling a helpful-sounding feature never looks like a regression at
the time.

- **Polish off.** It would re-encode images at the edge and silently discard the
  whole encoder toolchain (zenc, 10-bit AVIF, the q84 tuning, the benchmark
  behind those choices). The site would look fine and the craft would be gone.
- **Rocket Loader off.** It rewrites script loading, over the top of the
  hand-tuned inline-loader and `defer` order in `index.html`.
- **HTTP/3 on**, because the DNS-AID SVCB record advertises `alpn=h2,h3`. Turn
  it off and DNS promises a protocol the edge cannot speak, while the DNS tier
  stays green because the record itself never changed.
- **Compression on**, because the performance budget is denominated in
  compressed bytes and `perf-budget.ts` compresses locally, so it would keep
  passing while real visitors stopped getting compressed responses.
- **HSTS** exact-matched like SPF and DMARC, because it is hand-chosen policy.
  Raising `max-age` is fine and should update the declaration.

They are checked as observed responses, not dashboard toggles. That needs no
credential, so the tier runs on every PR, and it asserts the thing that actually
matters: a toggle can read `on` while a cache rule overrides it for one path.

**This tier tests production, not the branch.** A failure here is not caused by
the PR that surfaced it, so its findings are prefixed `production edge:`. If one
fires on an unrelated PR, fix the zone rather than the branch.

**Known blind spot.** Cloudflare publishes no REST endpoint for Workers Builds
project configuration, so the `release` block in `infra.json` is recorded but
unverifiable, and the checker says so on every run. It matters more than most of
what is checked: a non-empty dashboard Build command builds twice, and a command
that runs anything other than `build.ts` is how production once served an
unminified 78KB `nav.js`. Review it by eye when you touch build settings.

### Performance budget semantics

`bun run perf-budget` is intentionally split into hard build invariants and
advisory wire-size observations. Hard failures cover CSS validity, deploy-time
minification markers, readable source twins, and missing expected assets. The
client asset envelopes are measured in gzip and Brotli, not raw authoring bytes;
they are role-aware and deliberately have room for ordinary feature work. The
Worker gzip number is a growth alert, not a user-experience ceiling: Worker code
is server-side, so it must earn a hard limit through measured TTFB or CPU impact.

**That CPU impact is measured on EVERY RUN now, rather than by hand when someone
remembers.** `cf workers check --prebuilt` (no credential needed; it replaced
`wrangler check startup` on 2026-12-06) profiles the Worker's initialization and
reports active startup CPU. perf-budget runs it on the Build Output tree it just
wrote, so it adds no second build. Readings: **~8 ms active on 2026-08-04, 17.65 ms
(median of 20) on 2026-12-06, against a 400 ms platform limit**.

Read it for what it is. The baseline comment in `perf-budget.ts` already
established by hand that bundle bytes are two orders of magnitude away from being
a latency problem, and its caveat still holds: `check startup` ranks frames but
does not cost them, and it profiles a local machine whose CPU is not
Cloudflare's. So this is a DIAGNOSTIC, and a breach means "go re-measure", never
"cold start regressed".

It stays advisory, and the reason is the instrument. The profile window is about
20 ms and lands roughly 5 samples, so consecutive runs differ with nothing
changed: 9.6, 7.6, 6.4 across three runs, then 16.4 on a fourth (2026-08-08), a
2.6x spread on bytes nobody had touched. A sampled profile at that resolution has
no business failing a PR, so the ceiling is 50 ms: six times the observed value
and still an order of magnitude under the limit. When it fires, the cpuprofile is
at `.build/.perfbudget/worker-startup.cpuprofile` and opens in Chrome DevTools as
a flamegraph.

**It is not the regression tripwire, and it used to be described as one here.**
That job belongs to the deterministic numbers: the bundle gzip, the per-module
attribution, and the wire-size diff below. Diffing two draws from a 2.6x-spread
distribution manufactures findings, which is why `perf-snapshot.ts` records
neither this reading nor anything else sampled.

This also closes out an older open question. The standing conclusion that cold
start here is not eval-bound came from a 2026-07-28 experiment where lazy route
imports bought nothing but +27 KB of wrappers, which was an argument from bundle
structure. The startup profile measures it directly and agrees.

The bundle baseline itself lives in `perf-budget.ts` with its full history (86 →
129.23 → 204.24 KiB gzip) and the argument for each move. Read that comment
before treating a breach as a regression; two of the three moves were legitimate
growth, and it also records why the dry-run number and the `check startup` number
are not interchangeable.

That growth alert now names its cause. Build step 9 writes Bun.build's
per-input byte attribution to `.build/worker/bundle-meta.json` beside the
Worker bundle, and the script reads it back. Its bytes are measured before oxc
minifies, so they rank modules rather than price them (gotcha 128). A green run prints one line (module count plus the
largest single module); a run over the advisory threshold prints the top 5 with
sizes, so "the bundle grew" arrives with the modules that grew it instead of a
number to bisect by hand.

### CPU per route (`bun run cpu:sweep`)

Workers Free allows 10 ms of CPU per request. `tools/cpu-sweep.ts` times every
manifest page and the query routes on the bundle `perf-budget` builds, each in a
fresh node process (V8, workerd's engine) as that isolate's first request, and
prints the routes over 4 ms against a `/robots.txt` control. Run `perf-budget`
first; the sweep reads `.cloudflare/output/v1/workers/default/bundle/index.js`. Each sample warms ICU in
a throwaway isolate first (`tools/lib/warm-icu.ts`), because workerd's shared
processes already have it loaded; `--cold-icu` skips that, as the control. The
island fragments are in its route list too, since no manifest entry names them.

Readings are scaled by CPU model. GitHub's runners vary: on 2026-10-09 the CPU
job landed on five models (EPYC 7763, 9V74 and 9V45, Xeon 6973P-C and 8573C),
and the same routes read up to 1.6x apart raw. On any one model a typical route
held within ±6% from run to run. `config/cpu-budget.json`'s `machines` maps each
model to a factor that scales it to the EPYC 7763 (factor 1), so a reported
millisecond is a 7763 millisecond. The same file gives a ceiling to each route
allowed over 8 ms, with the reason. A timed calibration workload did this job
first (#1260) and was dropped, because on CI it moved more than the routes did.

CI runs it with `--gate` in a job of its own, because inside `validate` it held
the required check up by 20 to 30 s. A route over its ceiling, or an allowlist
entry for a route the sweep doesn't know, fails the job, and each failure is an
annotation on the run. The job has `continue-on-error`, so the run stays green:
`promote-production` releases only a successful run, and a CPU regression must
never hold up a release. It isn't a required check; making it one is a ruleset
change in `config/infra.json`, applied with `infra:apply`. On a model with no
factor, a run whose `/robots.txt` control spread over 1 ms, or a run whose
heavy routes, scaled, read more than 15% off `reference.routes` at their
median ratio, it judges nothing and leaves a warning annotation. That last
case is a runner slower or faster all over than its model's factor says (gotcha 57).

**When the warning says a runner is off its model:** rerun the job. One such
run is a slow host. If every run says it, on every model, the routes' own
cost moved: refit `reference.routes` to each route's median over 20 or more
calibrated CI runs.

**When a route gets cheaper:** the sweep prints its entry as stale once it reads
under 4 ms, half the gate. Delete the entry.

**When a route gets dearer on purpose:** raise its `ceilingMs` in the same PR and
say why in `why`. Each ceiling is the highest of 14 scaled CI runs plus 20%.

To see what a budget edit does to a run you already have, without sampling
again, `node tools/cpu-sweep.ts --replay .build/cpu-sweep.json --budget <file> --gate`
judges that run's recorded samples on the CPU model it ran on. It exits 2 if the
edit would re-sample a route the run sampled once.

**When a route fails on a PR that didn't touch the Worker:** a step smaller than
the route's spread passed its own PR and is failing the ones after it (gotcha
81). Pull the route's reading and the control's from 30 or more CPU jobs:
`gh run list --workflow ci.yml`, then the `CPU per route` job's id from
`gh api repos/oddharsh/site/actions/runs/<run>/jobs`, then
`gh run view --job <id> --log`. The logs API refuses those logs because they
hold escape sequences, and some runs' logs label the step `UNKNOWN STEP`, so
grep for the table's rows. Sort the readings by time to find the
merge where the step landed, then re-fit `ceilingMs` from the conclusive runs
after it and record them in the row's `measured`.

**When the warning names a CPU model with no factor:** collect two runs on it
(rerun the job until it lands there twice; the units line names the model) and
two or more on an EPYC 7763. Take each route that reads over 8 ms on the 7763
and appears in every run, divide its 7763 median by its median on the new
model, and record the median of those ratios with the run count. Use the
screening samples: a model with no factor reads raw, so few of its routes reach
the 75% of a ceiling that confirms them, and on 2026-11-20 no route was
confirmed in every run of any Intel model. On one model a typical route moves
±6% between runs and the worst ±17%, so a factor from one run can be off by that
much; that's why a model waits for its second.

Locally, the sweep reads raw milliseconds and gives no verdict, since no laptop
has a factor: other work on a laptop inflates every reading at once (an M3 Max
read 1.7x higher on one run than the run before), and the control's spread
doesn't catch it. CI's verdict is the one that counts. KV, D1 and R2 are empty, so data routes time their
fallback, and `/coffee/availability.json` answers 503 without its calendar secret.

### The wire-size diff (the differential half)

Everything above is ABSOLUTE: a number against a constant somebody typed. That
constant rots, and the baseline history in `perf-budget.ts` is the receipt — 86
→ 129.23 → 204.24 KiB, with the 129.23 era spent permanently in breach while CI
printed "hard checks green" over it. The 204.24 baseline set on 2026-08-04 was
itself already firing by 2026-08-08 (258.34 KiB observed at `295ee97`).

`tools/perf-snapshot.ts` is the other half, and it has no constants to rot:

```bash
bun run perf:snapshot record base.json --label main   # self-builds via the dry-run
bun run perf:snapshot record head.json --label mine
bun run perf:snapshot compare base.json head.json     # markdown to stdout
```

`.github/workflows/perf-diff.yml` runs that on every PR touching served code: it
builds the merge base and HEAD concurrently in separate worktrees, each with
its own dependencies and output. Both use HEAD's measurement code, copied to
`.perf-measure` at the same depth in each tree so Wrangler resolves correctly.
It waits for both measurements and rejects either failure before comparing,
then posts the delta as a marker-updated PR comment. It is deliberately **not** part of `validate`: `validate` is the one
required check on `main`, so anything living there is a merge gate, and a perf
number that blocks a merge teaches people to widen thresholds. This one fails on
nothing.

Two design notes worth knowing before editing it. **Everything measured is
deterministic**, so an unchanged file produces no row and a tooling-only PR
produces a diff that says "No change" four times; that silence is the feature,
because a report that always has content stops being read. And the **noise floor
is asymmetric**: pages get a 128-byte floor, client assets get none. A page
carries `/a/<name>.<hash8>.<ext>` references, so touching one shared asset flips
its hash and moves every page's compressed size by a few bytes (measured: a
one-line `nav.js` edit moved 38 of 46 pages, max 41 bytes, net -0.03 KiB); an
asset's bytes are its own content, so nothing but editing it can move them and
every byte is signal. One floor everywhere would have hidden the 50-byte `nav.js`
change that produced the churn. Sub-floor movers are collapsed into a counted
aggregate line, never dropped, and they stay in the totals.

The shape is lifted from `astral-sh/ruff`'s `memory_report.yaml` and its ecosystem
job: build the merge base, build HEAD, run both, post the difference, gate on
nothing.

### The trend (`/garage/dyno`, and the `perf-history` branch)

The diff catches the STEP one PR makes. It structurally cannot see DRIFT, and
drift is the failure this repo actually had: 86 → 129.23 → 204.24 → 258.34 →
261.74 KiB gzip, every number found by somebody tripping over a stale constant
because nothing drew the slope.

`.github/workflows/perf-history.yml` runs at 09:00 UTC, skips when nothing was
committed in 25 hours, records a snapshot of `main`, reduces it to one JSONL line
(`perf-snapshot.ts row`, ~430 bytes), and appends it to **`perf-history`**, an
orphan branch holding `history.jsonl` and a README. `/garage/dyno` renders it, SWR-cached
in KV for 6h.

**Why a branch and not D1 or a commit to `main`.** `main`'s ruleset has zero
bypass actors, so no workflow can push there. D1 writes need a Cloudflare Edit
token, and the only one that exists is environment-gated behind a required
reviewer for the ramp. A branch outside both rulesets is the one write target a
nightly job can reach without weakening something load-bearing. The job's
`contents: write` is a GitHub token scoped to that job and reaches only that
branch, so the standing rule about no Cloudflare write token in CI is untouched.

`perf-history` is MACHINE-OWNED, like `production`. Do not hand-edit it. The
append is idempotent by date (a re-run replaces its own row rather than adding a
second point for one day) and the workflow's concurrency group is `perf-history`
with `cancel-in-progress: false`, because an append is a read-modify-write over a
file with no locking and two writers would silently drop a row.

Three things about the page, all about honesty rather than looks:

- **The chart is server-rendered SVG with zero client JS.** Served pages here
  carry no cross-origin assets and inline scripts need per-document CSP hashes,
  so a chart that draws itself on the server costs one `<svg>` and no exceptions.
  Point tooltips are native `<title>` elements.
- **Hand-entered history is drawn dashed.** `src/worker/dyno-seed.json`
  carries the four points from `perf-budget.ts`'s baseline comment so the page
  is useful before the series fills up. They live in the repo rather than seeded
  into the branch so every hand-entered number goes through PR review, and they
  render differently from measured ones because a number somebody typed into a
  code comment and a number a runner measured last night are not the same kind of
  fact. A contract test pins that distinction.
- **The x-axis is time-proportional, not index-proportional.** The nightly job
  skips days with no commits, so evenly spacing the points would draw a steady
  cadence the data does not have. A gap in the series is a gap in the chart.

If the fetch fails, `/garage/dyno` degrades to the seeded points and still renders; the
route oracle asserts exactly that, since the local harness has no KV and cannot
reach GitHub. The `swrKV` guard is `isValid: rows.length > 0`, so a GitHub outage
can never overwrite a good cached history with nothing.

**One trap worth knowing before editing the chart CSS.** A bare
`.chart .s-worker { stroke; fill }` outranks `.chart polyline { fill: none }` on
specificity, so every series fills down to the axis and the chart renders as three
coloured blobs. It looks like a data bug and is a cascade bug. Every series rule
is element-qualified (`polyline.s-worker`, `circle.s-worker`) for that reason, and
a contract test fails if one goes back to being unqualified.

Backfill or force a run with `workflow_dispatch`; it takes an optional `date` to
place the row. Raw series at `/garage/dyno.json`.

Browser RUM is deliberately off. No page loads Cloudflare Web Analytics, the Worker
has no `/ledger/rum*` proxy or collector, and `build.ts` tripwire #7b hard-fails if
any of that runtime wiring returns. That removes client-side field collection: this
site does not currently observe real-user LCP, INP, CLS, FCP, or Navigation Type.

Use a controlled mobile/4G browser run for repeatable performance checks, and keep
the per-PR wire-size diff plus nightly trend as regression signals. Do not turn an
advisory asset envelope into a CI failure or claim a route/cohort SLO without a new,
explicitly approved field-measurement source.

The Workers Build project should expose its build/deploy status on the release
commit. After enabling it, verify the live homepage route surface plus
`/coffee`, `/coffee/slots`, and `/serendipity`. GitHub-side branch protection is
live as of 2026-08-05: the repo is public, so repository rulesets cost nothing,
and `main` and `production` each carry an active one with zero bypass actors.
`validate` is a REQUIRED check on `main`, which is why a PR can sit at
`mergeStateStatus: BLOCKED` purely because CI is red. The rulesets are declared
in [`infra.json`](../config/infra.json) under `repository` and `bun run infra:check` fails
on drift; CLAUDE.md carries the argument for each rule.

The promotion workflow guard is still the release backstop, and the ruleset does
not replace it. `production` restricts deletion and non-fast-forward alone, so it
governs how that ref may MOVE and not who may move it. What keeps a non-CI commit
off `production` is `promote-production.yml` checking that the commit is still
current `main` and belongs to a merged PR.

Before merging the first revision that uses this path, change each Workers
Build project's production branch from `main` to `production`. Otherwise the
merge push can still trigger the old direct production build.

## Production runs prerelease pins (bun canary, wrangler main)

Since 2026-09-14 the two toolchain pins on the release path follow prerelease
channels, EXACTLY and IMMUTABLY, and a nightly job advances each one only
after the canary tripwire's gates pass on the candidate. Nothing floats.

| pin | where | shape | advanced by |
|---|---|---|---|
| bun (the compiler) | `config/bun-pin.json` (NOT `packageManager`; there is none) | `1.4.2-canary.20260913.1+09bb546`: npm's dated canary plus its build sha | `bun-pin.yml`, which takes the newest dated canary in npm's version list that is already past `bunfig`'s 24 h window, because the pin's shape says canary. NOT the `canary` dist-tag: that names the newest daily publish, which the same window refuses by construction, and the pin sat still from 2026-09-15 to 09-21 while the job exited green every night |
| wrangler (the publisher) | `devDependencies.wrangler` | `https://pkg.pr.new/cloudflare/workers-sdk/wrangler@b149147`: a commit of main | `wrangler-pin.yml`, which resolves main's sha from pkg.pr.new's own `x-commit-key` header |

**WHY THE BUN PIN IS ITS OWN FILE, measured 2026-09-15.** Cloudflare's build
image reads `package.json`'s `packageManager` and cannot resolve a canary in
it. Three probe builds settled it, one build each, everything else equal:

| `packageManager` | pin | `SKIP_DEPENDENCY_INSTALL` | Workers Builds |
|---|---|---|---|
| `bun@1.4.2` | (same) | unset | success |
| `bun@1.4.2-canary.20260913.1+09bb546` | (same) | unset, then set | failure, both times |
| `bun@1.4.2-canary.20260913.1` (no sha) | (same) | set | failure |
| absent | `config/bun-pin.json` | set | **success, version `68035fe0` compiled by the canary** |

So the field is read whether or not the image installs, it rejects any canary
string, and the only reader that could not handle the truth was the image.
The declaration moved to a file only this repository's own tools read, and
`package.json` carries no `packageManager` at all (a contract test keeps it
out). `SKIP_DEPENDENCY_INSTALL=true` in the dashboard's build variables turns
the image's own bootstrap and install off, and `.github/deploy-wrangler.sh`
installs the pinned bun through the SAME `.github/install-bun.sh` the
`setup-bun` action uses (npm tarball, registry sha512, manifest version, binary
revision), runs the frozen install under it, and then runs wrangler. The
variable is recorded in `infra.json` under `release.build_variables` as
intent, since the Builds API exposes no field check-infra can read it from;
the behavioural proof is that a canary pin builds only while it is set.

**The channel is the pin's shape.** A release-looking bun pin follows releases
and a canary-looking one follows canaries; `bump-bun-pin.ts` never crosses
between them. Switching channels is a hand edit followed by a relock, in
either direction.

**Why the bun sha is there.** A canary binary does not report its npm version:
`bun --version` on the 1.4.2-canary.20260913.1 tarball prints `1.4.3`, and
`Bun.revision` prints the commit. npm records that commit as build metadata on
the canary's platform packages, so the pin carries it and three things prove
the install is the pin: the registry's sha512 on the tarball, the tarball's own
`package.json` version, and the binary's revision. `setup-bun` checks all three.

**Fall back to a release in one edit each**, and relock:

```bash
# bun: any released version, in the pin file (never in packageManager)
perl -pi -e 's/"bun": "[^"]+"/"bun": "1.4.2"/' config/bun-pin.json
# wrangler: any released version
bun add --dev wrangler@4.131.2
bun run check-wrangler
```

**What can go wrong, and how it reads.** pkg.pr.new states no retention
policy, so a pinned tarball can in principle vanish; `bun install
--frozen-lockfile` then fails loudly on the next build (the lockfile carries
the sha512, so nothing substitutes silently) and the fallback above is the
repair. Advancing nightly keeps the pinned sha days old. The build image's
refusal of a canary `packageManager` is measured above; keep the field absent.

## Read the canary tripwire (`canary.yml`)

The Linux browser leg uses the official Playwright image pinned by digest and
checks its version against the installed `playwright-core`. The image supplies
system libraries and bundled Chromium/Firefox/WebKit; Chrome Beta and both Edge
channels are installed fresh for every run. The verified host Bun binary runs
inside the container. Reporting stays on the host, where GitHub CLI is available.
Branch dispatches print results without editing the shared issues. An instrument
failure still fails its job, even when issue reporting is disabled.

Three nightly legs run moving targets through gates this repository already
holds its pins to. Bun and browsers run in `.github/workflows/canary.yml`.
Wrangler runs once in `wrangler-pin.yml`: `wrangler:pin --json canary.json`
resolves one SHA, runs the canary, and supplies that same report to both the
issue reporter and the pin decision. An unchanged pin still runs the watches.
Manual canary dispatches retain all three read-only legs. A Wrangler pin
workflow dispatched on a feature branch evaluates and reports to its log,
without writing a pin, issue or PR. No cached test result is reused.

| leg | target | gates | script |
|---|---|---|---|
| bun | the rolling `canary` release (oven-sh/bun) | zstd honours `dictionary`, lockfile read and format, byte-identical build against the pinned bun, contract suite, cal suite on wrangler's harness | `canary-bun.ts` |
| wrangler | workers-sdk `main` from pkg.pr.new, installed into a detached worktree | `deploy --dry-run` bundles, bundle byte-identical to the pinned wrangler's (a DIFF, never a failure), route oracle on the candidate's own `createTestHarness`, cal suite | `canary-wrangler.ts` |
| browsers | `/garage/horizon`'s probes in bundled chromium, firefox and webkit, with Chrome Beta diffed against chromium and Edge Dev against Edge (the prerelease channels the pinned playwright can install on Linux), plus two live probes (a JXL data-URI decode, and the `Available-Dictionary` exchange with production) | every honest probe answers the same in stable and prerelease; every card marked shipped is true in two stable engines | `canary-browsers.ts` |

**Every leg also runs the WATCHES, since 2026-09-15.** A watch is a gate
turned inside out: a probe that reads `not yet` on the pinned toolchain today,
one per upstream fix this repository is waiting on, and the interesting night
is the first `landed`. The list is `tools/lib/upstream-watches.ts`, and each
entry names the thread, what `landed` means, and the reading on the day it was
written, because a watch that reads true on its first run is watching nothing.

| watch | waits on | reads landed when |
|---|---|---|
| `bun-image-rejects-out-of-range-quality` | oven-sh/bun#40490 (fix #40520) | `quality: 999` throws |
| `bun-image-rejects-wrong-option-types` | oven-sh/bun#40490 (fix #40491) | `quality: "84"` throws |
| `bun-image-linear-light-resize` | oven-sh/bun#40510 (fix #40512) | `resize(w, h, { colorspace: "linear" })` changes the bytes |
| `bun-image-keeps-16-bit-samples` | oven-sh/bun#30462 | a 16-bit PNG round-trips at depth 16 |
| `fetch-honours-dispatcher` | oven-sh/bun#39247 (fix #39250) | `fetch(url, { dispatcher })` calls `dispatch()` |
| `workerd-honours-zstd-dictionary` | cloudflare/workerd#7106 | `tools/workerd-zstd-probe.ts` compresses smaller with the right dictionary |
| `workerd-exposes-temporal` | cloudflare/workerd#6907 | `tools/workerd-temporal-probe.ts` finds Temporal under production's compat settings, with a clock within a minute of `Date.now()` |

Each leg reads every watch under the PIN and under the candidate. A row that
differs is a `changed` verdict whose signature names the watch and the
direction, so the issue says which fix arrived in which build and the reader
has a version worth pinning; the row's `landed means` sentence is in the body.
A row landed in BOTH is the cue to retire the watch, since the pin already
carries the fix, and the reporter marks it. A probe that could not run reads
`did not run` and moves nothing, because a watch is advisory by construction.
`fetch-honours-dispatcher` is the one to read first when it moves: it is the
harness hang under bun, and the issue that decides whether node can leave
`engines`.

A watch can also retire WITHOUT landing, when the need it stood for arrives
through another door. `wrangler-types-accepts-x-new-config` went that way on
2026-09-26: `types --x-new-config` still exits 1 on the pin, and
`wrangler build --x-new-config --x-cf-build-output` now writes cf-garage's
generated Env and runtime types, which `bun run typecheck` requires. Gotcha 41
has the measurement.

**The nightly pin PRs say what they adopt.** `bun run timbrado digest --repo
<owner/name> --from <sha> --to <sha>` renders the upstream commit range as
Markdown, and both `bun-pin.yml` and `wrangler-pin.yml` put it in the PR body
under the gate evidence. For workers-sdk that includes the `.changeset/*.md`
files added in the range, which is the unreleased changelog; for bun it is
the commit subjects with the robobun count beside them. It is prose: if
GitHub does not answer, the body carries a one-line note and a compare link,
and the PR still opens.

**The JXL finding is the reason the live probes exist.** On their first run
(2026-09-15, Chrome 153 against Canary 155) `live:jxl-decode` flipped false to
true: Canary decodes JPEG XL by default, where the roadmap note of a week
earlier had it flag-only. That is the signal a JXL `/i/` tier waits on, and
nothing on `/garage/horizon` could have produced it, because the page marks
`jpeg-xl` honest-false. `live:dictionary-transport` read true in both, and its
first version read false in Canary on three of six trials: the `.dict` fetch
lands ~450ms into the load, before `goto` resolves, so a listener attached
after navigation misses it. Attach before navigating.

**Read the verdict, then the signature.** A leg answers `green`, `red`,
`changed` or `instrument`. `red` is a gate failing, `changed` is a byte or a
probe moving with every gate still passing, and `instrument` (exit 2) is the
leg unable to measure at all: no download, a page that did not load, a pinned
build that failed. The reporter files nothing for `instrument` and the JOB goes
red, because "the runner had no unzip" is not a finding and an issue saying so
teaches you to close canary issues unread.

**One issue per leg, titled `timbrado: <leg> (YYYY-MM-DD)`**, the UTC day it
was filed (issues filed before 2026-10-09 carry no date and still count as
the open one). timbrado's reporter (the tool
extracted from these legs, a git dependency; `bun run timbrado report`)
creates it on the first red or changed night, comments only when the
signature (the failing gate names, or the flipped probes) is new, and closes
it the night the leg goes green. So a canary carrying yesterday's broken gate
adds nothing. The signature rides in an HTML comment at the end of each body;
grep the issue for `timbrado:<leg> signature:` to see what has been seen.

The workstation forms print the same table and exit the same way:

```bash
bun run canary:bun                                   # ~4 min: two builds plus both suites
bun run canary:wrangler                              # ~25 s on a warm install cache
bun run canary:wrangler -- --ref 15640               # a workers-sdk PR, before it merges
bun run canary:wrangler -- --ref b149147             # a 7-char sha, for bisecting
bun run canary:browsers -- --pairs chrome:chrome-canary   # needs no download on a Mac with Canary
bun run canary:browsers -- --offline                       # skip the production visit
```

`canary:bun` refuses to run under a bun that is not the pin, and since the pin
is a dated canary that is almost never the bun on a workstation's PATH. Install
it beside the tree and run the leg under that binary:

```bash
bash .github/install-bun.sh /tmp/pinned-bun && /tmp/pinned-bun/bun tools/canary-bun.ts
```

The Linux set needs the engines installed once, through the pinned
playwright-core's own installer rather than a package manager (gotcha 29).
The set is what that installer ACCEPTS, which is narrower than what Playwright
can launch and has moved once: `chromium-tip-of-tree` and `firefox-beta` were
the first draft, playwright-core 1.63 refuses both as installation targets,
and the leg's first scheduled run (2026-09-15) died at that step without
running a probe. A contract test now asks the installer about every default
name. Playwright's bundled firefox and webkit are near-trunk builds, so they
stand as snapshots without a stable control:

```bash
node node_modules/playwright-core/cli.js install --with-deps chromium chrome-beta msedge msedge-dev firefox webkit
```

**What to do with a finding.** A bun `red` on the byte-identical gate lists the
differing staged files; file it upstream with the `--revision` string the
report carries, since `--version` on a canary prints the plain triple. A
wrangler `changed` means the next wrangler pin re-mints the bundle, and
`perf-diff.yml` will say by how much when dependabot opens it. A browsers
`changed` line is a horizon card to re-read (the page's "cards that moved"
rot direction, found by machine), and a probe that goes `true -> false` in a
prerelease is a browser bug to file with the probe's one-liner as the repro.

**The control is inside each leg.** The pinned bun builds first and is the
baseline half of the byte comparison; the pinned wrangler bundles the same
tree; the stable engine runs the same probes. A leg whose control fails exits
2 before the reporter runs. `pkg.pr.new` is a stackblitz-run free service and
the canary tag rolls daily, so neither may ever appear in `validate` or the
release path; this workflow is advisory by construction and holds only a
GITHUB token with `issues: write`.

`CHROME_CHANNEL` is the one knob shared with every other Playwright probe here
(`lens-seed`, the OG cards, ...):
`CHROME_CHANNEL=chrome-canary bun tools/lens-seed.ts` drives Canary, and unset means the stable Chrome it always meant.

## Re-pick a client script's minifier (`bun run minify:pick`)

Each client script ships the pipeline `config/minify-picks.json` names for its
exact bytes: oxc, SWC or terser alone, or oxc then terser, or SWC then oxc,
whichever spokeshave found smallest in brotli that still behaves like the
source, followed by the renames its compression-aware renamer found
(`tools/lib/minify-picks.ts` has the reasoning). The build replays the renames
from their recorded map and re-proves them alpha-equivalent, so a map that
stops fitting fails the build rather than shipping a different program. A pick goes stale when
its script's source changes, or when spokeshave bumps an engine the pick runs.
The build then ships oxc output for that script and prints
`minify picks: N script(s) shipped oxc output`, and the contract suite skips it.
Nothing fails, so a client edit never waits on a re-pick.

To re-pick, after a build:

```bash
bun run minify:pick          # stale picks only; --all re-picks every script
```

Until 2026-11-30 that took about 30 s, mostly the vendored pretext bundle,
which retired with its page. A changed pick re-mints that
script's `/a/` URL, so the PR takes the `hashed-asset` label. Before merging a
changed pick, run the Chrome page differential that `tools/minify-pick.ts`'s
header spells out: 3 records of the `MINIFY_PICKS=off` build, 1 of the pick
build, then `diff`. Every record takes `--classes`, since build step 5e renames
classes from the shipped scripts and a changed pick moves them on every page. Expect about 1 timing false alarm in 77 pages per sweep;
re-record that page alone with `--only` before believing it.

Engine upgrades arrive through spokeshave's pins (github.com/oddharsh/spokeshave).
Bump the spokeshave commit in package.json, rebuild, and `minify:pick --all`:
every file is re-judged against the new engines.

## Re-run the user-agent survey (`/garage/useragent`)

```bash
bun run ua:survey > /tmp/ua.json          # 16 identities x 11 targets x 3 trials
TRIALS=1 bun run ua:survey nytimes        # one target, one pass
```

It writes a JSON report to stdout and a per-request progress log to stderr. To
publish a new run, refresh `src/data/ua-survey.json`, then re-embed the compact
copy in `pipelines/garage/specs/useragent.json` under `pageJs` and regenerate:

```bash
node pipelines/garage/generate.ts page useragent && bun run gen:shell
```

**Read the control rows before reading anything else.** Every target carries a
`verdict` of `measurable` or `unmeasurable`, decided by whether ANY control
identity (Chrome, curl, our own honest string) got a readable response. An
`unmeasurable` row means the origin refused the instrument, so its crawler
columns say nothing about user-agent policy and must not be quoted as though
they did. On the 2026-08-21 run that disqualified `medium.com`, `quora.com`,
`stackoverflow.com` and `reddit.com`.

**Expect the sample to shrink as you re-run it.** `linkedin.com` served Chrome
about 11,800 words early on and was answering `999` to all sixteen identities by
the third pass, from the same address. A survey that keeps sampling a defended
origin trains that origin to refuse it, so widen `TARGETS` rather than
re-hammering one host, and treat a target that went quiet as spent rather than as
having changed policy.

**A 200 is not access.** `reddit.com` answers 200 with one word to every
identity including browsers, so the harness scores that as `shell` rather than
`ok`. Anything under `SHELL_WORDS` (50) is a frame instead of a document.

The same control reasoning governs `/lens`'s Bot views table, which shares the
roster shape; see the `/lens` bot views section in CLAUDE.md.

## Understanding-first review

Every pull request uses the author claim card in
`.github/pull_request_template.md`. The canonical practice is documented in
[UNDERSTANDING-REVIEW.md](UNDERSTANDING-REVIEW.md): reconstruct the model, name
a falsifier, inspect evidence, and leave residual uncertainty visible. It is
advisory; it is not a prose-quality or AI-scoring gate.

There is no reviewer-prompt bot anymore. A workflow posted the same comment on
every PR until 2026-08-06; the reasoning for removing it is in that document
under "What the automation does, and why it stopped".

## Author a new LWE or Garage explainer

The [LWE guide](../pipelines/lwe/README.md) and
[Garage guide](../pipelines/garage/README.md) own the creation steps. Both use
[`page-contract.ts`](../pipelines/content/page-contract.ts) for the editorial
card and three-to-seven-question understanding check.

Render the selected page with its generator and register the surface in
`config/site-manifest.json`. For Garage, run `bun run gen:manifest` and author
the shelf card and sitemap entry. LWE's `wire` command owns its buddy list,
sitemap region, and ask allowlist, then calls the same manifest generator.
Garage's retired `wire` command refuses to write.

Run `bun run pages:check` and review the generated diff before release. Bake the
OG/Twitter card once the page is live with `bun run og-cards` (see below).

---

## Republish to the MCP Registry

Both MCP servers are listed in the official MCP Registry as `sh.aadhar/site`
and `sh.aadhar/serendipity` (first published 2026-11-24). The registry keeps
the last version it was sent, so after a server's version, title, description,
icon or URL changes, run `bun run gen:mcp-cards`, merge, and republish from a
workstation. The contract suite holds each `config/mcp-registry/*.json` equal
to its server card, but nothing compares it with the live registry.

The registry checks ownership of `sh.aadhar` against the public key served at
`/.well-known/mcp-registry-auth` (#1855). The Ed25519 private key stays
outside the repository; set `MCP_PRIVATE_KEY` to its hex form, then:

```bash
mcp-publisher login http --domain aadhar.sh
mcp-publisher publish config/mcp-registry/site.json
mcp-publisher publish config/mcp-registry/serendipity.json
```

Each publish needs a version the registry hasn't seen for that name.

---

## Route map (where each URL's code lives)

Start with [`src/worker/routes.ts`](../src/worker/routes.ts), the one route
list: every exact path and prefix pattern the Worker owns, in dispatch order,
with the `run_worker_first` rows each one claims. [`src/worker/index.ts`](../src/worker/index.ts)
binds each route's id to its handler, and the imports there lead to the
implementation. Adding a Worker-owned route is a record in `routes.ts` plus
its handler in `index.ts`; the compiler fails if either half is missing, and
`cloudflare.config.ts`'s allowlist follows on its own.

[`config/site-manifest.json`](../config/site-manifest.json) owns the public
surface registry and discovery metadata. URL paths and source paths differ:
[`tools/build.ts`](../tools/build.ts) stages authored pages, client modules,
styles, and unchanged public assets into the served tree.

### Bindings the worker reads (`env.*`)

[`cloudflare.config.ts`](../cloudflare.config.ts) declares bindings, vars, and required
secret names. [`src/worker/lib/env.ts`](../src/worker/lib/env.ts) documents their
uses and distinguishes required, optional, and injected values.
`bun run env:check` compares those declarations; it also runs in `typecheck`.

Missing required secrets block publication. Only the optional tier is designed
to degrade without its credential. Stage a secret with the versions command,
then use the normal release path:

```bash
bun run wrangler:site versions secret put <NAME>
```

The versioned command avoids an immediate traffic change. The Cal rotation
procedures above explain which outstanding links a rotation invalidates.

### Files whose only consumer lives outside this repo

Two files have zero inbound references in the tree, so a reference sweep reads
them as detritus. Both have real consumers. Leave them, and re-run the checks
below whenever they look unreferenced again:

- **`public/bimi.svg`** is the BIMI logo (SVG Tiny-PS, square and full-bleed
  because inboxes circle-crop it). Its consumers are a Cloudflare DNS record and
  the site MCP server card's `icons[]`, so deleting the file breaks mail and
  the card's icon rather than a page.

  **This one now goes red.** The BIMI record in [`infra.json`](../config/infra.json)
  carries a `consumer` field naming this path, and `bun run infra:check` fails
  if the file disappears. That is the whole reason the `consumer` field exists;
  a DNS record pointing into the tree makes a file load-bearing even though
  nothing here links it. Point any future record at its file the same way.

  ```bash
  dig +short default._bimi.aadhar.sh TXT   # "v=BIMI1; l=https://aadhar.sh/bimi.svg"
  ```

- **`design/styles.css`** is the design system's entry point, three `@import`s
  over `design/tokens/`, leaving out `fonts.css` on purpose (gotcha 88).
  Nothing the site serves links it (the site inlines only the font tokens, per
  the byte-budget rule in CLAUDE.md). Its consumer is the
  `aadhar-sh-design` skill package, which lists it in `globalCssPaths` and tells
  prototypes to link it. Check with:

  ```bash
  grep -l styles.css ~/.claude/skills/aadhar-sh-design/SKILL.md
  ```

### Verify the whole route surface

[`tools/verify-routes.ts`](../tools/verify-routes.ts) owns the route cases and
asserts their status, content type, and selected markers. Run
`bun tools/verify-routes.ts https://aadhar.sh` to check production.
"0 hard failure(s)" means the asserted cases passed; inspect skips and advisory
rows separately.

Before a merge, `bun run routes:check` boots the perf-budget bundle in bare
`workerd serve` (no Miniflare since 2026-12-04) and runs the same oracle over
HTTP. Rows that need a class in another Worker rerun on a capnp config that
loads that Worker beside the site (tools/check-routes-workerd.ts). CI runs this on every
PR. Five rows carry `remote: true` and sit out the local pass,
because a local Worker structurally cannot have what they assert: production R2
objects (`/images/full/…`, `/photos`), the cron's KV snapshot (`/around/json`),
or the AadharshBot signing secret (`/lens/fetch`, `/lens/shot`). Everything else
is asserted identically. Note the local run proves the HANDLER, not the DATA:
empty local KV/R2/D1 means a passing `/images/manifest.json` says the manifest
builder works, not that the photos are there. The production sweep is still the
one that sees real content.

`bun run routes:check:remote` closes that gap before the merge: it runs the
remote rows against the branch's preview URL, which carries production's
bindings and secrets. See "Local dev and the route oracle against production
data" above. Until 2026-12-05 it ran them in Miniflare with remote bindings,
which closed only part of it:

**Part, and the boundary matters.** Remote bindings cover KV, R2, D1, and Browser
Run. They explicitly do NOT cover secrets, vars, Durable Objects, Workflows,
static assets, version metadata, or Analytics Engine. So of the five rows:

| row | needs | remote bindings fix it? |
|---|---|---|
| `/around/json` | the cron's KV snapshot | yes |
| `/photos` | production R2 + manifest | yes |
| `/images/full/<key>` | `PHOTOS_R2` | yes |
| `/lens/shot` | Browser Run **and** the AadharshBot signing secret | partly |
| `/lens/fetch` | the AadharshBot signing secret | no |

The two `/lens` rows want `RN_SIGNING_KEY_JWK`, and a secret cannot be made
remote by any flag. Getting those green under remote bindings meant a
`.dev.vars` file, which is gitignored and stays that way. The preview run sees the secret,
so it passes them; the production sweep remains the only pass that sees
production's own version.

---

## Remote image pipeline

Use [Remote photo pipeline](https://github.com/oddharsh/site/actions/workflows/photo-pipeline.yml)
for rerenders of published photos, metadata refreshes, car images, and encoding
study samples. [PHOTO-PIPELINE.md](PHOTO-PIPELINE.md) owns the input and artifact
contracts, including the current limits on fresh-photo ingestion.

1. Put the source objects in `aadhar-photos` before starting the workflow.
2. Select a routine and enter its exact R2 keys. Use `all` only when the complete
   published library is intended.
3. Review the artifact PR, including changed hashes, histogram records, search
   terms, and derivation locks. Unexpected output or failed encodes stop the job.
4. Release through the site's normal promotion and ramp. The bundled index and
   hashes go live with the Worker; no manifest cache-bust step remains.

The runner reads source objects through the public photo route and skips R2
writes. It also has no pre-deploy caption credential, so use local ingestion for
new uncaptioned photos. The setup below covers that path as well as recovery
when the remote job is unavailable.

## Local fallback setup

```bash
# the photo pipeline
brew install mozjpeg libavif pkgconf          # JPEG tools plus native AVIF library and build discovery
brew install jpeg-xl                          # cjxl/djxl for the JPEG XL originals and a HIF archive's bar
# Grid tiers use libavif directly from zenc. avifenc is the parity reference;
# zenc --avif-version reports the library and codec actually linked at runtime
# (the zenc-avif entry in config/tools.json).
cargo build --release --locked --manifest-path tools/photos/zenc/Cargo.toml
bun run wrangler login                                         # Cloudflare auth for deploys and the R2 photo upload
bun run cf auth login                                          # Cloudflare auth for deploy:promote, D1 reads and KV seeding (tools/lib/cf.ts)

# the study pages, which are NOT needed to add a photo
brew install webp                                     # cwebp for the encoding grids
```
Homebrew's `pkgconf` provides `pkg-config`, which resolves the native library.
The optional source AVIF study build still needs `brew install cmake ninja`;
grid ingest does not use that build.

sips is macOS-native and needs no install. Published-photo rerenders can use
the remote workflow above; fresh ingestion needs the credentials described below.

Every photo tool that scores quality runs **photo-metrics**, the in-tree Rust
crate at `tools/photos/photo-metrics` (SSIMULACRA2 and butteraugli in one
process), and builds it on first use: `hif-archive.ts` to find the smallest
JPEG XL of a HIF that beats the old archive JPEG on both metrics,
`export-for-instagram.sh` for its quality search, and the probes and
`/pixel-peeper` generators through `tools/photos/photo-metrics.ts`. The
Instagram export also wants **djpeg** (`brew install jpeg-turbo`), because
photo-metrics reads PNG and PNM only. libjxl's own `ssimulacra2` and
`butteraugli_main` ship in the `jpeg-xl` bottle and are only the reference
`photo-metrics-parity.ts` measures against. `hif-archive.ts` encodes with
**jixel-enc**, the in-tree crate at `tools/photos/jixel-enc` (jixel with
progressive DC), built on first use the same way; cjxl still makes the lossless
repacks. Metadata comes from `exif-sooc`, and `cjpeg` (mozjpeg) draws the
`/garage/encoding` grids.

Run `bun run tools:check` before a pipeline session on a fresh machine. It
checks the [declared executables](../config/tools.json) and reports missing tools
and version differences. The [system-tool guide](DEPENDENCIES.md#the-system-binaries-in-configtoolsjson)
explains the failure rules and which encoder a version notice describes.

The photo writers check the EXIF tool before processing images and stop on a
failed metadata edit. Ingestion also stops after an incomplete encoding phase,
before uploads or hashing. A failed batch can leave partial local image outputs;
fix the reported error and rerun it successfully before hashing or publishing.
An Instagram export applies metadata to its temporary candidate first, so a
failed edit preserves an existing export.

---

## Add photos locally

Use the setup above, R2 upload access, and the Workers AI caption credential
under [Generate AI alt text](#generate-ai-alt-text-for-the-grid).

```bash
bun run derive:check                  # stop on unrelated stale artifacts first
bun run photos "/path/to/photo.HIF"   # accepts multiple files or directories
# After photos:check succeeds, record the four regenerated photo derivations:
for id in images/hashes images/histograms images/alt images/semantics; do
  bun run derive:check -- --lock --only "$id"
done
bun run derive:check
```

Review the tiers, photo index, metadata, captions, search terms, and derivation
locks in a PR. Release through the [normal promotion and ramp](#cicd-release-path).
The full-resolution R2 upload happens during ingestion; the grid entry appears
when the Worker containing its index entry receives traffic.

JPG sources are copied for upload. A HEIF/HIF uses its same-folder JPEG companion
if present, or produces a q100 JPEG export. Input selection rejects ambiguous
stems before encoding; see the [selection rules](PHOTO-PIPELINE.md#local-input-selection).
The original camera files remain on the source drive.
[PHOTO-PIPELINE.md](PHOTO-PIPELINE.md#artifact-contract) describes the four
thumbnail tiers and committed records.

To remove a photo, remove its index entry, hash entry, tiers, metadata, caption,
histogram, and search terms together, then verify the artifact graph. Delete its
R2 object separately only if the full-resolution copy should also be removed.

### Add an album (photos that stay out of the homepage draw)

An album is a set of photos published at its own page and kept out of the
homepage's random twelve and the `/photos` sheet. The machine surfaces
(`/images/manifest.json`, `/photos/query.json`, the Run palette) still see every
photo. Two flags on the same command:

```bash
# 1. declare the album: slug, title, lede, description
$EDITOR src/worker/albums.ts
# 2. register the page: path "/<slug>", section "photos", then project it
$EDITOR config/site-manifest.json && bun run gen:manifest
#    plus one Run-palette row in src/client/nav-run.ts, a sitemap.xml <url>,
#    "/<slug>" and "/<slug>/" in cloudflare.config.ts runWorkerFirst (gotcha 26:
#    each album costs two rows), and a row in tools/verify-routes.ts
# 3. ingest with the flags
ALBUM=<slug> HEIF=1 bun run photos "/path/to/folder/"
```

`ALBUM=` stamps `album` on every index entry the run writes. `HEIF=1` uploads
each HEIF source to R2 beside its JPEG export, under the source's own filename,
and records the key as `heif`; the album page then offers both formats per tile
with `download` links. A JPEG-only source gets a JPEG link alone. Both are off
by default, so a plain `bun run photos` behaves exactly as it always has: the
HEIF stays local and the photo joins the site-wide pool.

`build.ts` step 1e renders `/<slug>.html` at deploy from the same pool `/photos`
uses and FAILS the build on an album with no members, so declare the album and
run the pipeline in the same PR. `check-photo-pipeline.ts` refuses an `album`
the registry does not declare and a `heif` key that is not the stem's own.
The first album, `/cota-wec` (2026-09-12), was removed on 2026-10-07 with its
93 photos and their HEIF originals, so the `aadhar-photos` bucket stays inside
R2's 10 GB free tier once every JPEG original has its JPEG XL twin. The
registry is empty until the next album. Count an album's R2 cost before adding
it: each photo is its JPEG original, about 0.92x that again as a twin, and its
HEIF if one goes up.

### Regenerate just the EXIF metadata (photos already uploaded)
```bash
./tools/photos/extract-photo-metadata.sh "/path/to/sooc-originals"
```
The normal remote equivalent is the `refresh-metadata` routine in the Remote
photo pipeline workflow. Local `--merge` mode updates only a selected batch;
the full directory mode rebuilds the metadata index. Extraction also rebakes
and packs histograms. Regenerate search terms and run `photos:check` before
recording the `images/histograms` and `images/semantics` derivations, as the
[workflow](../.github/workflows/photo-pipeline.yml) does. Metadata fields may
be null; the tooltip skips absent values.

### Re-encode ALL thumbnails (e.g. a new resolution/quality)

Use the `reencode-thumbnails` remote routine, or run the same stages locally
with the source library available. Hashing alone leaves stale histograms.
The subshell stops on the first failed stage:

```bash
(
  set -euo pipefail
  PHOTO_SOURCE="/path/to/sooc-originals"
  bun run derive:check
  ./tools/photos/reencode-thumbnails.sh "$PHOTO_SOURCE"
  ./tools/photos/hash-thumbnails.sh
  ./tools/photos/extract-photo-metadata.sh --merge "$PHOTO_SOURCE"
  bun tools/photos/gen-photo-semantics.ts
  bun run photos:check
  for id in images/hashes images/histograms images/semantics; do
    bun run derive:check -- --lock --only "$id"
  done
  bun run derive:check
)
```

For a full-library run, confirm the encoder reports `source-missing: 0`;
unavailable stems retain their old tiers. Review the complete artifact diff
before release. Changing tier dimensions also requires updating the consumers;
consult the [photo contract](PHOTO-PIPELINE.md#artifact-contract).

### Add a car reference photo (homepage tooltip)
```bash
./tools/photos/add-car-photo.sh <stem> <input-image>   # stem: singer | tuthill | hwa-evo | f355
```
Outputs `public/cars/<stem>.{avif,jpg}` (no EXIF, no R2). Bump the `?v=` on that car image in `index.html` if you replace one in place, then deploy.

### Generate AI alt text for the grid
`add-photos.sh` already does this in phase 4, so a normal add needs nothing here.
Run it by hand to backfill or to retry after a rate limit:
```bash
bun run captions                            # writes public/images/alt.json {stem: alt}
```
Resumable: only fills uncaptioned stems, so a 429 (Workers-AI neuron budget) just means run again later.

**Set a token once and captions work pre-deploy.** With `CLOUDFLARE_API_TOKEN` in
the environment, the script reads the committed `public/i/<stem>.<hash8>.jpg` and
posts those bytes straight to Workers AI, so a photo added seconds ago gets
captioned in the same run. Without one it falls back to handing a stem to
`/garage/cf/caption`, which fetches the thumbnail from production and therefore
only sees photos that are already live.
```bash
export CLOUDFLARE_API_TOKEN=...             # Account · Workers AI · Read
```
`check-photo-pipeline.ts` fails on any stem with no caption, the same way it does
for a missing pixel tier or histogram, so an unlabelled image can't reach a deploy.

### Release a change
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

### Kitesurf for the Browser view
`/lens/browser` (the Browser view) renders on Kitesurf, Cloudflare's WASM browser
engine for agents, through the Browser Run BINDING, with no credential. Nothing
needs turning on. It asks `quickAction` for `browser: "kitesurf"`, and the
binding validates that name (measured 2026-09-28: an invented engine is
rejected with `expected "kitesurf"`), so the view reports `engine: "kitesurf"`.

Kitesurf refuses options it has not implemented, by name, with a 501. A
`deviceScaleFactor` of 1 is dropped before the call because it is Chromium's
default; any other refused option makes the call retry once on Chromium, and the
view then reports `engine: "chromium-binding"`. If renders start reading
`chromium-binding` in Workers Logs, look for that 501 before assuming Kitesurf
went away.

#### The REST fallback, for a deployment with no binding

Before 2026-09-28 the binding rejected the `browser` key outright, so Kitesurf
was REST-only and needed a token:

```bash
# Cloudflare dashboard -> API Tokens -> Create Custom Token
#   Permission: Account · Browser Rendering · Edit
bun run wrangler:site versions secret put BROWSER_RUN_TOKEN
```

**That is an EDIT scope.** It lives as a Worker secret, never in GitHub, so the
repo's no-write-token rule is untouched — but it is not a read token and should
not be described as one. The binding now wins whenever it exists, so production
no longer reads this secret. Deleting it and the REST branch of `runBrowserAction` is the open
follow-up; do it with `versions secret delete` and read gotcha 25 first.

`browser=kitesurf` is documented only on Cloudflare's Kitesurf page, not in the
Quick Actions reference. The code therefore tries the parameter, falls back once
on a 400, and remembers the answer for the isolate. If Cloudflare ships it into
the binding, delete the REST branch and the token with it (it has; see above).

**The selector rides `/browser-run/<action>`, not `/browser-rendering/<action>`.**
Both spellings route, so the wrong one drops the opt-in without an error. Fixed
2026-08-08; `restUrl()` in `src/worker/lens-render.ts` is the single source and a contract
test pins the path.

**`engine: "kitesurf-requested"` means the selector was sent and the call came
back 200.** It does NOT mean Kitesurf served the render: the response envelope
carries no engine field, so an endpoint that ignores the parameter is
indistinguishable from one that honours it. The control that settles it sent an
invented engine name; it lived in `tools/check-kitesurf.ts` until 2026-10-04 and
is in git history. A rejection proves the parameter is validated,
which is what makes a 200 carrying `kitesurf` mean Kitesurf; on that verdict,
promote the label in `src/worker/lens-render.ts` to a bare `kitesurf` and record the date
and outputs at the control. Ration it: the account has 10 free browser-minutes a
day and `--render` spends from the same budget `/lens/browser` does.

Read which engine actually answered, and the shape it measured:
```bash
curl -s 'https://aadhar.sh/lens/browser?url=https://react.dev/' | jaq '.engine, .shape'
```

### Warm the /lens browser caches before a demo

Browser Run on the free plan allows 6 calls a minute account-wide and 10
browser-minutes a DAY, shared by `/lens/shot`, `/lens/browser` and `/lens/wire`.
One render costs about 19s of that. So the Human and Browser panes are fine on a
quiet afternoon and blacked out the moment anybody leans on them, which is
exactly what a live demo does.

Every browser route caches to KV for 6h, so the fix is spending the budget
EARLIER rather than asking for a bigger one. Run this within 6 hours of the
demo, because an expired warm is the same as no warm:

```bash
bun tools/lens-warm.ts                 # the seeded /lens chips, production
bun tools/lens-warm.ts https://foo/    # specific URLs instead
```

It performs REAL Browser Run calls, away from an audience. Re-running it is also
the check: an already-warm URL comes back cached in milliseconds and bills
nothing. There is deliberately no `--check` mode, because a probe that reports
"is this warm?" warms it as a side effect, and a miss costs a full render.

**When the daily allowance is already gone, warming has nothing left to spend.**
The allowance resets at 00:00 UTC and not before, so a demo landing after that
ceiling needs the other script:

```bash
bun tools/lens-seed.ts --dry-run   # capture locally, write nothing, print sizes
bun tools/lens-seed.ts             # capture and seed production KV (24h TTL)
```

That drives real headless Chrome on this machine (playwright-core, channel
chrome) and writes the results into the same cache keys Browser Run would have
filled. Every byte still comes from a real browser really loading the real URL.
What changes is WHERE the browser ran, and the snapshot says so: it carries
`engine: "chromium-local-capture"`, which the pane prints under every comparison
it draws. **Do not relabel those as `chromium-binding` to make the caption
tidier.** The server already reports a cache read as "KV cache", so nothing
claims to be a fresh render.

Two fields are honestly derived rather than captured, and both are marked at the
code: `markdown` comes from this repo's own HTML-to-Markdown converter run over
the rendered DOM, since there is no way to ask Browser Run for its own, and
`accessibilityTree` is rebuilt from CDP's flat AX node list.

It seeds three keys per URL, so all three browser-backed tabs survive:
`lens:browser:<sha>` (the Browser pane), `lens:shot:<sha>` (the Human view's
fallback screenshot for a site that forbids framing), and `lens:wire:<sha>`
(the Wire tab). Pass `--no-shot` or `--no-wire` to skip either.

**The Wire capture reuses the production summariser rather than reimplementing
it.** `/lens/wire` builds its entire payload by handing raw CDP events to
`summariseWire(events, url)`, so a local CDP session produces the same events and
the same exported function turns them into the payload. That matters because the
summariser owns real judgement calls: a `loadingFailed` carrying a status is
`aborted` rather than `failed`, wire bytes come off `loadingFinished` and not off
the response, and a redirect arrives as a second `requestWillBeSent` on one id. A
hand-rolled copy would drift from all three silently.

One gap worth knowing: the Wire pane does not display `engine`, so a locally
captured waterfall does not announce itself there the way the Browser pane does.
That is true of a real `chromium-cdp` capture too, so it is a pre-existing gap
rather than something this introduces, and the field is in the JSON either way.

Both scripts take their target list from `tools/lib/lens-chips.ts`, which
reads the chips out of the shell renderer in `src/worker/lens.ts`. Adding a
chip there is all it takes; nothing needs updating here.

The TTL is a day rather than a week on purpose. A stale local capture outliving
the outage it covered is the failure to avoid, and the site returns to live
Browser Run renders the moment the entries expire. To undo sooner, delete the
`lens:browser:<sha>` and `lens:shot:<sha>` keys the script prints.

### Add or change a /lens interaction recipe

Recipes are the fixed scripts `/lens/browser?do=<id>` runs inside a page before
reading it. They live in `src/worker/lens-recipes.ts` and are published
verbatim, so anyone can check what ran:

```bash
curl -s 'https://aadhar.sh/lens/browser?recipes=1' | jaq '.recipes[] | {id, label}'
curl -s 'https://aadhar.sh/lens/browser?url=https://example.com&do=expand' | jaq '.interaction'
```

**Rules a new recipe has to clear, each pinned by a contract test.** It must not
click or submit anything. It must not contain `fetch(`, `XMLHttpRequest`,
`eval(`, `new Function`, `document.cookie`, `localStorage`, `sendBeacon` or
`postMessage`, because a recipe is a DOM edit and never a network actor. Its id
must match `/^[a-z][a-z0-9-]{1,15}$/`. And it reports through
`__receipt({acted, scanned, note})` with integers and a fixed enum only, never a
string lifted off the page: that string would be the one place attacker bytes
could ride back into our JSON.

`acted: 0` is a success, not a failure. `scanned` is what makes it readable
("examined 37 overlays, none matched"), so populate it.

**An ASYNC recipe is not buildable until the probe says so.** Both shipping
recipes are synchronous. Anything whose effect lands after a tick needs
`waitForTimeout` to delay the capture, and whether that key is accepted and
lands after injection is what `tools/lens-inject-probe.ts` measured (deleted
2026-10-04; restore it from git history to re-run).

Seven cases, one render each, spaced 11s apart against the 6/min account-wide
ceiling. Read case 1 first: if the synchronous marker does not survive the
capture, nothing here works. Case 3 against case 4 is the async verdict.

The one case that script cannot run is the Workers binding, which only exists
inside a Worker. `bun run dev:remote` ran it locally until 2026-12-07; bare
workerd has no BROWSER binding, so it needs a deployed Worker now (a branch
preview, or production):

```bash
curl -s "$URL/lens/browser?url=https://example.com&do=expand" | jaq '.interaction, .engine'
```

A binding that refuses `addScriptTag` surfaces as the existing `upstream_not_ok`
502 carrying `unrecognized_keys`, the same signature the Kitesurf probe gave.

### Regenerate the photo search expansion
`images/semantics.json` is what `photo_query` ranks against beyond the caption and
the EXIF. Two tiers, and every stem records which it got:
```bash
bun tools/photos/gen-photo-semantics.ts            # derived tier only
bun tools/photos/gen-photo-semantics.ts --vision   # + model-written terms
```
The **derived** tier needs no network and no credential — it is vocabulary repair,
mapping what the camera writes to what a person types (`Nostalgic Neg` →
"nostalgic negative", `LEICA M MONOCHROM` → "monochrome black and white", ISO ≥
3200 → "low light"). Rerun it after adding photos; it is deterministic, so the
diff is exactly the new stems.

The **vision** tier asks the caption model for retrieval keywords under a
different prompt than alt text, and needs `CLOUDFLARE_API_TOKEN`. It is resumable
and writes after every photo, so a 429 against the daily neuron budget costs
nothing already paid for.

**The model never runs on the request path, and that is the point.** Embedding a
query per request would put a Workers AI credential back in the Worker, which is
what deleting `/ask` removed. Expanding the documents offline keeps the Worker at
zero credentials and zero subrequests, and it still works on the free plan. Delete
`semantics.json` and the query keeps working one tier down, reporting
`ranking.semantic: false`.

### Regenerate the /garage/encoding study samples
```bash
./tools/photos/gen-encoding-samples.sh [STEM] [SRC_DIR]
```
Prints byte counts + bytes-per-pixel so the figcaptions on `/garage/encoding` can be updated to match. The grayscale (`g-*`) set is generated separately and is not touched.

### Measure AV2 stills against the shipped AVIF
```bash
bun run av2:build
bun tools/photos/codec-knob-probe.ts --codec avm --variants base,s4
```
The AV2 tooling lives in [av2-tone](https://github.com/oddharsh/av2-tone), which
`package.json` pins by full commit the way it pins timbrado. `bun run av2:build`
builds it inside `node_modules/av2-tone`: the pristine pair in `encoder/build`
and the tuned encoder in `encoder/build/tuned`. `tools/photos/av2-tone.ts` is
the one place the site's callers find those paths. The build is `avifenc-avm` in
`config/tools.json`: libavif pinned by commit with its experimental AV2 codec
(AVM 1.0.0) on, plus the installed aom, so one binary writes both (`-c avm` /
`-c aom`). No tagged libavif carries AVM 1.0.0 yet, which is why that pin is a
commit too. The probe arm scores AV2 at the byte budget of each
shipped AVIF tile on the /pixel-peeper crops, train and holdout, and the table
it prints is the answer to "where is AV2 now". Measurement only: no browser
decodes AV2 and the `av02` image format is experimental, so none of this output
can ship. The slow speeds are the expensive rows (`s3` is several times `s4`),
so pick variants rather than running the whole list.

### Rebuild /garage/av2's in-page AV2 decoder
```bash
bun run av2:build
bun run av2:wasm
bun tools/photos/av2-wasm/samples.ts --src "<originals>" --stems L1000069_3,L1009919_2,L1009920,XT500071,XT500084,XT507399,XT507488,XT507525,XT508194,XT508319,XT509063
bun tools/photos/av2-wasm/expect.ts
```
`av2:wasm` runs av2-tone's `wasm/build.sh`, which needs `emcc` (`brew install
emscripten`) and the AVM source the first command fetches. It writes
`public/garage/av2/av2dec.<sha8>.wasm`; then set `WASM_URL` in
`src/client/garage/av2-decode.ts` to the name it prints. The emscripten version
decides the bytes: av2-tone's `wasm/build.sh` records the one that minted the
shipped file. `samples.ts` re-encodes
the page's AV2 thumbnails with the tuned build (per-segment QM plus
`tool-unlock=6`, TCQ and the IST/CCTX search), and refuses a photo whose shipped AVIF it can't
reproduce byte for byte. `expect.ts` records what native AVM decodes each file
to, and `contract-av2-decoder-matches-avm.test.ts` holds the shipped WebAssembly
to it, so re-run it after any AV2 file or the `.wasm` changes. Moving the AVM pin
changes the bitstream the decoder reads, so re-encode the samples with it.

### Re-measure photo-metrics after a pin move
```bash
bun tools/photos/photo-metrics-parity.ts          # 20 HIFs, one at a time
bun tools/photos/photo-metrics-parity.ts --limit 4
```
`hif-archive.ts` scores every HIF archive with `photo-metrics`
(`tools/photos/photo-metrics/`: fast-ssim2 for SSIMULACRA2, imazen's butteraugli
for the 3-norm), built on first use. Since 2026-10-31 the Instagram export, the
`/pixel-peeper` generators and the codec probes score with it too, so a pin
move also changes their numbers the next time they run. Its two pins are exact, and the dependabot
lane for that directory is a prompt to run this before merging. It replays
`hif-archive.ts`'s own bisection with photo-metrics and with libjxl's
`ssimulacra2` and `butteraugli_main`, and prints PASS only when every frame
lands on the same jixel-enc distance. It needs libjxl's tools on PATH, which nothing
else in the photo pipeline does now, and about 20 minutes per frame, almost all
of it in libjxl.

---

## Regenerate the OG / Twitter cards

Every garage + lwe page unfurls as a 1200x630 card showing its live demo floated
on the Bliss desktop (`public/og/<section>-<name>.jpg`), wired via
`og:image`/`twitter:card` in each page's `<head>`. Regenerate when a demo's look
changes or a new page lands:

**Easiest path: run it from the repo.** `.github/workflows/og-cards.yml` does both
commands below on a runner and opens a PR, with an `only` input that maps to
`OG_ONLY` so you can re-bake one card. Actions tab, "OG cards", Run workflow.

It is **dispatch-only on purpose, never scheduled.** The cards capture production
so data-driven demos render populated, and the photo grid, the live counters and
the routing prober are not deterministic between runs, so a nightly job would
open a PR of changed PNGs every night that meant nothing. `dictionary-roll.yml`
can be nightly because its output is a pure function of what production serves;
this is not that.

By hand:

```bash
bun run og-cards                    # captures LIVE aadhar.sh (data-driven demos render populated)
bun tools/photos/inject-og-meta.ts   # add the meta to any page missing it (idempotent)
# then deploy — a deploy purges the edge so the refreshed card lands.
```

- [`gen-og-cards.ts`](../tools/photos/gen-og-cards.ts) drives the installed Chrome via `playwright-core` (a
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
  `networkidle` waits them out, and scope the run so the other 25 committed
  PNGs don't get rewritten with fresh-but-equal pixels:

  ```bash
  curl -s "https://aadhar.sh/lens/shot?url=https%3A%2F%2Fstripe.com%2F" -o /dev/null
  curl -s "https://aadhar.sh/lens/browser?url=https%3A%2F%2Fstripe.com%2F" -o /dev/null
  OG_ONLY=lens bun run og-cards
  ```

### The GitHub repo card

Separate generator, separate size, separate destination. GitHub's social preview
is **1280x640** and it is uploaded through the repository settings, not served by
this site, so it lives in `.github/` rather than `public/og/` and no page links it.

The generator, `tools/gen-repo-card.ts`, was deleted on 2026-12-02 because it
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
  158 photos per request, so every run would land a different PNG in the diff,
  the same non-determinism that keeps `og-cards.yml` dispatch-only. Restore
  the generator when you want one for a talk or a post.

The chips are COUNTED from `config/site-manifest.json` and
`public/images/hashes.json` rather than typed, because a card outlives most of what
it describes. The wallpaper and the window icon are read out of `src/styles/luna.css`
and `src/pages/index.html` for the same reason, so there is no second copy of either.

Nothing in the pipeline uploads it: GitHub exposes no API for the social preview.
Settings, then Social preview, then upload the PNG by hand.


---

## Change the now-playing playlist

The homepage scrapes a Spotify playlist; `playlist-id` in KV points at it. To swap it
(this is the sequence that actually works, the `/rn/set` endpoint needs `RN_BUST_SECRET`):

```bash
NS="3cb8a107c58e47dc9244e75b33401f36"
OLD=$(bun run wrangler kv key get --namespace-id="$NS" playlist-id --remote)   # save the current id
bun run wrangler kv key put --namespace-id="$NS" playlist-id "<NEW_22_CHAR_ID>" --remote
# clear the old playlist's SWR entry (the freshness stamp is its KV metadata,
# so the value key is the only one to drop):
bun run wrangler kv key delete --namespace-id="$NS" "tracks:${OLD}" --remote
curl -s "https://aadhar.sh/rn/tracks" >/dev/null                       # warms tracks:<new> by scraping
```
- The id is the 22 chars after `/playlist/` in the share URL (drop `?si=...`).
- **No redeploy, and this bullet used to call for one.** It read: the worker caches
  `playlist-id` in a module variable (`_playlistId`) per warm isolate, so a redeploy
  recycles isolates and the homepage *prerenders* the new list immediately. Both halves
  have expired. `_playlistId` is gone and every reader now fetches the id from KV per
  request (`playlistUrl`, `handleRnTracks`, `cronEnrichTracks` in `src/worker/rn.ts`), so
  there is nothing warm holding a stale one. And `/` stopped prerendering the playlist
  when `serveHomepageWithPrerenderedTracks` and `SSR_DEADLINE_MS` were deleted: the
  document is deterministic and static, and the tracklist hydrates client-side from
  `/rn/tracks.html`.
- **What is left is a ten-minute stale window on one fragment, and it clears itself.**
  `/rn/tracks.html` is in `CACHEABLE_PATHS` (`routes.ts`) under `s-maxage=600`, so a copy
  rendered just before the swap keeps serving the old list until it ages out. A deploy
  WOULD flush it at once, since `edgeKey` folds the worker version into the cache key,
  but that is a full production release to save under ten minutes. Confirm the origin is
  right rather than waiting on the cache: a query string bails `shouldUseWorkersCache`,
  so `curl -s "https://aadhar.sh/rn/tracks.html?cb=1"` renders fresh.
- **zsh gotcha:** brace the parameter. This used to delete a second `tracks:${OLD}:fresh` key, and bare `tracks:$OLD:fresh` triggers a zsh history modifier (`:r` etc.) that silently mangles it. The sentinel is gone; the habit is worth keeping for any key that carries a colon after a parameter.
- One-shot alternative once you have the secret: `curl "https://aadhar.sh/rn/set?secret=$RN_BUST_SECRET&url=<playlist-url>"`.

---

## Bust a cache

The track cache stores its freshness stamp in the value's KV metadata. Delete
one key to discard both, using the `RN_KV` namespace declared in
[`cloudflare.config.ts`](../cloudflare.config.ts):

```bash
NS="3cb8a107c58e47dc9244e75b33401f36"
bun run wrangler kv key delete --namespace-id="$NS" "tracks:<id>" --remote
```

There is no `tracks:<id>:fresh` key to clear. The old directory-listing indexes
are also retired: `/images/` and `/images/full/` redirect to `/photos`. The
photo index and hashes are bundled with the Worker, so publishing those changes
replaces the manifest without a KV purge.

### Overwrite a full-size archive in place (`ARCHIVE_VERSION`)

`/images/full/<stem>.jpg` names a slot rather than its bytes, and it is cached
three ways: the browser (`immutable`, one year), the CDN, and the Worker's own
`caches.default`. A Cloudflare purge, by URL or Purge Everything, does NOT evict
`caches.default`, so an in-place R2 overwrite stays invisible until the Worker's
cache key moves. `ARCHIVE_VERSION` in `src/worker/lib/const.ts` is that key. The
order, as run on 2026-09-27 for the 208 scan-order rewrites:

1. Upload the new bytes, same key, same content type:

   ```bash
   bun run wrangler r2 object put "aadhar-photos/<stem>.jpg" --file=<new.jpg> --content-type=image/jpeg --remote
   ```

2. Merge a PR that bumps `ARCHIVE_VERSION` and updates each stem's `size` in
   `src/worker/photo-index.json`, then ramp it to 100%.
3. Purge Everything once, after the ramp, so no request mid-purge re-fills the
   CDN tier from the old version's cache.
4. Verify on the wire. `bun run archive:gate -- --stems <stems>` reads each
   archive's scan order from production, and a bare `curl -sI` should show the
   new `etag` (R2's MD5 of the new bytes).

Browsers that already hold a copy keep it for up to a year. That is harmless
when the rewrite is lossless, as a scan reorder is, and it is the reason to
prefer a new filename over an overwrite whenever the pixels change.

### Bump THUMB_VERSION (retired — nothing to bump)

Thumbnails use `/i/<stem>.<hash8>.<ext>` URLs. The
[photo pipeline](PHOTO-PIPELINE.md#artifact-contract) regenerates their hashes
and dependent metadata together; a release serves the new identities.
Legacy `/images/<stem>.<ext>` URLs redirect to those hashed assets. Keep the
unknown-thumbnail 404 clamp so a missing image cannot inherit immutable caching.

### Read the homepage perf probe
The cron in [`src/worker/perf-probe.ts`](../src/worker/perf-probe.ts) times the
track and photo-grid fragment handlers in-process. It writes to
`aadhar_perf_probe` using the existing positional schema: `double2` is tracks,
`double5` is the sum of completed handler timings, and `double1`, `double3`,
and `double4` are `-1` because those old homepage spans are no longer measured.
`blob1` is empty; `blob2` identifies the Worker version.

The total can be partial when one handler throws; it is not browser load time
or synchronous CPU time. Both handlers throwing produces no row. Query the
series with the token `/ledger` falls back to (the Worker itself reads through
the `ANALYTICS` binding, which a workstation cannot use):
```bash
curl -s "https://api.cloudflare.com/client/v4/accounts/$CF_ACCOUNT_ID/analytics_engine/sql" \
  -H "Authorization: Bearer $ANALYTICS_READ_TOKEN" \
  -d "SELECT timestamp, double1 AS assets, double2 AS tracks, double3 AS alt,
      double4 AS counter, double5 AS total, blob1 AS deadlined, blob2 AS version
      FROM aadhar_perf_probe WHERE timestamp > NOW() - INTERVAL '2' DAY
      ORDER BY timestamp DESC FORMAT JSON"
```
A gap means no datapoint was recorded; it does not identify which stage failed.

### Read the field vitals
Real visitors to `/garage/horizon` post LCP, CLS and INP once per view
([`src/worker/vitals.ts`](../src/worker/vitals.ts)): Chromium through
`fetchLater` when the page goes away, everything else through `sendBeacon`
when the tab first hides. A view that loaded in a background tab has no LCP
row. Each metric is
its own row in `aadhar_vitals`: `blob1` is the metric, `blob2` the path, `blob3`
the Worker version, `double1` the value (milliseconds for LCP and INP, unitless
for CLS). A view with no interaction has no INP row. `bun run vitals:report` prints the p75 per page and metric over the last 28
days beside Core Web Vitals' own lines (LCP 2.5 s, INP 200 ms, CLS 0.1) and
exits 1 when a page with at least 20 views is past one; `--versions` splits it
by release and `--days N` moves the window. It needs a token with Account
Analytics: Read (`CLOUDFLARE_API_TOKEN`, else wrangler's login). The query it
runs, for when you want it by hand:
```bash
curl -s "https://api.cloudflare.com/client/v4/accounts/$CF_ACCOUNT_ID/analytics_engine/sql" \
  -H "Authorization: Bearer $ANALYTICS_READ_TOKEN" \
  -d "SELECT blob1 AS metric, quantileWeighted(0.75)(double1, _sample_interval) AS p75,
      sum(_sample_interval) AS views
      FROM aadhar_vitals WHERE timestamp > NOW() - INTERVAL '28' DAY
      GROUP BY metric FORMAT JSON"
```
Add `blob3 AS version` to the select and the group to split a regression by
release. LCP and INP come from every current engine (Safari since 26.2,
Firefox since 144 for INP). CLS comes from Chromium only, since neither
Safari nor Firefox ships the Layout Instability API, so the CLS rows undercount
the iOS visitors whose font fallback is the likeliest source of a shift.

### Read a trace (Workers Traces)
Enabled in `cloudflare.config.ts` under `observability.traces`, 100% sampled. Read them
in the dashboard: **Workers & Pages -> aadhar-sh -> Observability -> Traces**.
Every outbound fetch, binding call, and handler invocation is auto-instrumented;
the named spans on top come from `src/worker/lib/trace.ts` (vocabulary table in CLAUDE.md).

The queries worth knowing, because each one used to be unanswerable:
- **"why was that /lens scan slow"** — open a `route /lens/fetch` trace and read
  `lens.discovery`. Its ~28 child fetches are named by URL, so the straggling
  well-known file identifies itself. Note `lens.inspect.fetch` is what the JSON's
  public `elapsedMs` reports; the parent `lens.inspect` is the honest total.
- **"is a neighbor silently not being crawled"** — `cron.around` -> read
  `around.crawled` / `around.skipped` / `around.errored`, then the
  `around.neighbor` children where `around.outcome != "crawled"`.
- **"is the census still writing 16 rows"** — `census.sweep`, attributes
  `census.written` vs `census.roster`.
- **"did anyone fail to book a coffee"** — `cal.busy` where
  `cal.fail_closed = true` (or `cal.source = "none"`). That is a 503 on `/book`.
- **"did the webmention run finish"** — `webmention.send`, attribute
  `webmention.capped`.
- **"is the serendipity pool still syncing"** — the /serendipity dashboard's
  count line answers first ("Last Luma sync 3h ago: ok, 42 events", or
  **Stale** once the last success is older than two ticks), read from the
  `serendipity_sync_last_attempt` and `serendipity_sync_last_ok` rows in
  `settings`. For detail, the `serendipity.sync` span under `cron.serendipity`
  (fires 00/06/12/18:23 UTC) carries `serendipity.ok`, `serendipity.session`,
  `serendipity.error` and the event, guest and budget counts, and the run's
  summary log line still carries per-contributor `{synced}` or `{error}`. A `Luma 401` there means the stored session finally
  died and the fix is a cookie re-paste at `/serendipity/contribute`; the cron
  plus the Set-Cookie capture in `serendipity/serendipity.ts` (`cookieJar`) exist to make
  that rare, since every sync both keeps the session warm and persists any
  rotated cookie Luma issues back to D1.

**Do not chase a 0ms span.** `home.grid.render` and `lens.inspect.parse` read 0
and always will: Workers spans advance their clock across I/O only, never during
synchronous execution, so they cannot measure CPU. Verified in production on a
752KB page where the parse span read 0 right after emitting 81KB of markdown.
Those two spans are kept for their attributes. When you actually want CPU:
```bash
bun run wrangler tail aadhar-sh --format json | grep -o '"cpuTime":[0-9]*'
```

The site entrypoint [`src/worker/index.ts`](../src/worker/index.ts) injects the
runtime tracer into `src/worker/lib/trace.ts` (cal and serendipity open their
spans through it too), so the helper can also load under Node.
That injection runs at module scope, and workerd loads that module locally too,
which is why the next section works with no setup at all.

### Read a trace LOCALLY (wrangler dev, no deploy)

**This section replaces a claim that was true until 2026-08-04 and is not any
more.** It used to say local `wrangler dev` reports `span.isTraced === false` and
records nothing. Cloudflare shipped OpenTelemetry traces in local dev that day;
Wrangler 4.118.0 already has it, and there is nothing to install, enable, or bump.

```bash
bun run dev -- --port 8799
curl -s localhost:8799/photos/grid.html > /dev/null      # make some spans

# the named spans, newest first
curl -s -X POST localhost:8799/cdn-cgi/local/explorer/api/local/observability/query \
  -H 'content-type: application/json' \
  -d '{"sql":"SELECT name, duration_ms, json(attributes) FROM spans WHERE kind = ? ORDER BY start_ms DESC LIMIT 20","params":["span"]}'
```

The body is `{sql, params}`, one read-only SELECT/WITH, 10000 rows max, `?`
placeholders rather than interpolation. `attributes` is JSONB, so read it back
through `json(attributes)`. The schema is `spans(trace_id, span_id, parent_id,
service, name, kind, start_ms, duration_ms, outcome, error, attributes)` plus a
`logs` table correlated by `trace_id`; `parent_id IS NULL` marks a root
invocation span, and `duration_ms` is NULL while a span is still open.

`GET /cdn-cgi/explorer/api` returns the whole OpenAPI schema. Traces are one part
of it: the Local Explorer also exposes local KV, D1, R2, Durable Object and
Workflow state, which is a faster way to answer "what is actually in the local
namespace" than a wrangler subcommand per binding.

Verified output from that exact recipe, 2026-08-04:

```
route /photos/grid.html | 0 ms | {"route.template":"/photos/grid.html","route.kind":"exact",...}
home.grid.manifest      | 0 ms | {}
home.grid.render        | 0 ms | {"home.grid.served":true,"home.grid.pool_size":158,"home.grid.alt_known":158}
route /photos           | 8 ms | {"route.template":"/photos","route.kind":"exact",...}
```

**The 0ms rule above holds locally, and that is the one thing worth checking your
intuition against.** The reasonable guess is that local dev, with no Spectre
mitigation to worry about, would finally measure the synchronous work. It does
not: `home.grid.render` reads 0 locally too, having just built a 158-photo pool.
Local spans buy you the tree and the attributes, not CPU. `route /photos` reads 8
ms because it spans real I/O.

What this changes day to day: a new span's NAME and ATTRIBUTES can be checked
before it ships. Previously the cheapest way to find out whether a span was
usefully named was to deploy it and open the dashboard.

### Read the observability event budget

From 2026-12-01, Workers Free allows **0.5 GB a day of observability
ingestion** per account, counted in uncompressed bytes across Logs, Traces and
Issues; at the cap ingestion stops until 00:00 UTC. `bun run observe:check`
prints the busiest day of the last 7 as its `ingest budget` row and reads
BROKEN at half the cap (121.6 MB, 24%, on 2026-11-28). Billable Usage on the
dashboard shows the same total. Don't answer a tight number by lowering
`head_sampling_rate`: it thins the rare expensive events at the same rate as
the cheap ones. Cut spans on the surface that emits them.

### Log a deploy (bump-version.sh)

Run `./tools/photos/bump-version.sh <slug> "<title>"` inside the release PR. It
stages the next entry in `src/worker/checkpoints.json` and performs no network
or D1 write. Commit that entry with the change it describes. After the release
serves, `bun run checkpoints:record` copies it into D1 from a workstation; see
[Release a change](#release-a-change). Keep the `/sw.js` unregister stub: it still
cleans up old service-worker installations and carries no version counter.

---

## Verify things

```bash
dig _index._agents.aadhar.sh SVCB +dnssec +short          # DNS-AID agent-discovery record
curl -s https://aadhar.sh/.well-known/http-message-signatures-directory | jaq .   # AadharshBot JWKS (Web Bot Auth)
curl -sD- -o /dev/null "https://aadhar.sh/i/<stem>.<hash8>.avif"  # use a hashes.json entry: 200 image/avif, immutable
curl -s "https://aadhar.sh/images/manifest.json" | jaq length          # photo count
```

### Markdown twins

The build generates Markdown twins and checks their coverage. To check a live
surface:

```bash
curl -s -o /dev/null -w "%{http_code} %{content_type}\n" https://aadhar.sh/garage/encoding.md
curl -s -o /dev/null -w "%{http_code} %{content_type}\n" -H "Accept: text/markdown" https://aadhar.sh/garage/encoding
curl -s https://aadhar.sh/garage/llms.txt | head
```

The first two must both answer `text/markdown`; a browser `Accept` header and a
bare `*/*` must both still get `text/html`. Authored twins live in
[`src/content/md/`](../src/content/md/). The selection rules and guarded facts
live in [`tools/gen-md-twins.ts`](../tools/gen-md-twins.ts): `checkTwinFacts()`
checks the declarations in `TWIN_FACTS`, including the bot User-Agent. Update
an authored twin when its page changes; the fact checks cover named claims,
not every sentence.

### Production observability

```bash
bun run observe:check             # did each signal fire in the last 7 days?
bun run observe:check --days 30   # widen the window (logs and traces keep 7)
```

It exits 1 on any BROKEN row. Logs, traces, Analytics Engine, Issues and the
Issues route (automations, Notifications policies and webhooks) read through
`bun run cf` and its login (`bun run cf auth login`). Invocations read from GraphQL with `CLOUDFLARE_API_TOKEN`, or the
wrangler login when that's unset; GraphQL rate-limits after about a dozen
reads, and the row then prints UNREADABLE. The wrangler login can't stand in
for cf: every `logs.*` dataset answers it 403.
[`OBSERVABILITY-DRILL.md`](OBSERVABILITY-DRILL.md) has what each row means,
what it found on 2026-10-30, and the planted-fault half that is still waiting
on the owner.

### Route Workers Issues to GitHub

Workers Issues groups production errors into one record per bug. A Claude Code
routine turns each into one GitHub issue labelled `workers-issue`, with the
prompt committed at
[`routines/workers-issue-triage.md`](routines/workers-issue-triage.md).

The route has three Cloudflare links and one claude.ai link. An Issues
automation names a Notifications policy, the policy names a destination, and
the destination calls the routine's fire URL
(`https://api.anthropic.com/v1/claude_code/routines/trig_…/fire`) with the
routine's token. `bun run observe:check` walks all three Cloudflare lists, and
its `issues automation` row stays BROKEN until an enabled automation reaches a
fire URL whose last delivery didn't fail (gotcha 93). Its `github
workers-issue` row then holds the routine to having touched an issue.

Two parts can't be declared in a file, checked 2026-11-03:

- **The token.** claude.ai mints a routine's API token on the web only and
  shows it once. No CLI or API creates one.
- **The Claude Code destination.** `/fire` takes the token as
  `Authorization: Bearer` beside an `anthropic-beta` header. A generic
  Notifications webhook sends its secret as `cf-webhook-auth` instead, so it
  can't fire a routine. `cf alerting destinations webhooks create` takes only
  a name, URL and secret, and the docs list no Claude Code type for it. Only
  the Issues dashboard's Claude Code destination formats the call.

Webhooks themselves work on every plan
(`cf alerting destinations eligible get` answers `eligible: true`). The
earlier note here that they need a Pro zone was wrong. The dashboard's
destination, read back on 2026-11-28, is a webhook of `type: "claude_code"`
with `configuration.routine_id` and a masked URL, and each automation names its
policy as `ansPolicyId`. `cf alerting destinations webhooks create` takes no
type, so the route stays dashboard state.

Scanner Issues fire the routine too. 12 of the 15 active Issues on 2026-10-30
were `security` type, and the automation takes no type filter, so the prompt
stops on `Potential vulnerability scan` titles without investigating.

1. At claude.ai/code/routines, open the Workers issue triage routine
   (`trig_0187MNJuGEw1ryGfGWPgeKii` since 2026-11-28), then **Edit**, and
   paste in everything below the line of the prompt file. If it's missing,
   **New task**, **Set up manually**, trigger **API**, repository
   `oddharsh/site`, and remove every connector under **Advanced settings**:
   the payload is attacker-influenced text, so the run gets the repository
   and nothing else. Saving shows the token once; copy it. Note the routine
   id (`trig_…`).
2. Confirm the run can write issues on `oddharsh/site` through the
   repository's GitHub access. Without it the prompt ends the run with the
   issue text as its final message, so a run can succeed and leave nothing
   on GitHub.
3. Run `bun run labels:sync -- --confirm`, or the first issue mints the
   `workers-issue` label with a random colour.
4. In the Cloudflare dashboard: **Workers & Pages**, `aadhar-sh`,
   **Issues**, **Automations**, **Add automation**. Pick **Occurrence
   threshold**, enter `1`. Under destination, create one: **Coding agent**,
   **Claude Code**, display name `workers-issue-triage`, the routine id, and
   the token. Turn on **Enabled**, then **Create**.
5. **Add automation** again: **Recurrence after inactivity**, 168 hours (the
   field counts hours), the same destination, **Enabled**, **Create**. The
   recurring `/rn` Issues need it.
6. Open one exception Issue and send it to `workers-issue-triage` from its
   actions, which runs the automation by hand. Read the run on
   claude.ai/code/routines and the issue it filed.
7. Run `bun run observe:check`. `issues automation` should read FIRED with
   `reaches routine trig_…`. If it reads BROKEN after step 4, print
   `bun run cf o11y issues automations list` and the two alerting
   lists above, and compare them with the shapes `route()` in
   `tools/lib/observe-signals.ts` reads.

---

## The scripts (`tools/photos/`)

Use the task recipes above and the [photo artifact contract](PHOTO-PIPELINE.md).
The canonical indexes answer the remaining questions:

- [`package.json`](../package.json) names supported commands such as `photos`,
  `photos:check`, `gen:shell`, and `og-cards`.
- [`config/derivations.json`](../config/derivations.json) names artifact inputs,
  regeneration commands, and the writers that deliberately sit outside that graph.
- [`config/tools.json`](../config/tools.json) declares external binaries, their
  installation paths, and which scripts require them. Run `bun run tools:check`
  to compare the declaration, documentation, and installed tools.

For a lower-level operation, read the selected script in
[`tools/photos/`](../tools/photos/) before running it. Several write committed
artifacts or R2 objects; their flags and output paths define the scope.

---

## Gotchas that have bitten me

- **Thumbnail 404s must be uncacheable.** Keep the Worker-first legacy thumbnail
  route and its 404 clamp; otherwise a missing image can inherit immutable caching.
- **Brace shell variables before a colon.** Use `"${KEY}:suffix"`; unbraced
  `$KEY:suffix` can invoke a zsh parameter modifier. The committed pipeline
  scripts use Bash and declare their interpreter.
- **Keep image bytes out of diagnostic streams.** When using `jpegtran`, send
  its binary stdout to a file and keep stderr separate. Rotate from source EXIF
  before stripping it; see the photo pipeline's orientation contract.
