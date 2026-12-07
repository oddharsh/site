#!/usr/bin/env bash
# The Workers Builds wrapper for the SITE Worker (2026-12-06) and for the
# auxiliary Workers that set CF_CWD (2026-12-07). For the site it stages the
# build (step 9 bundles the Worker), lays it out as the Build Output tree, then
# runs the PINNED cf on that tree with --prebuilt. The arguments are cf's and
# stay in the dashboard string, which config/infra.json records for
# tools/check-infra.ts:
#
#   bash .github/deploy-cf.sh workers versions create   # branch builds
#   bash .github/deploy-cf.sh deploy --provision=false  # production
#
# deploy-wrangler.sh stays for lens-reader and aadhar-counter (WRANGLER_CWD),
# which cf cannot build yet (docs/MAINTENANCE.md, "Auxiliary Workers deploy
# themselves"). The toolchain half below is that script's, for its reasons: the
# image cannot bootstrap a canary bun, so with SKIP_DEPENDENCY_INSTALL set this
# installs the pinned one through the shared installer and lays out
# node_modules itself.
#
# Nothing creates a Cloudflare resource on this path, though `cf workers
# versions create` cannot be told so (gotcha 50): tools/lib/build-output.ts
# refuses to write a tree that leaves cf anything to provision.
set -euo pipefail

if [ "$#" -eq 0 ]; then
  echo "deploy-cf.sh: refusing to run cf with no arguments" >&2
  exit 2
fi

# An auxiliary Worker's trigger only deploys, and `cf deploy` is the cf
# command whose provisioning can be turned off (gotcha 50). So with CF_CWD set,
# anything but `deploy ... --provision=false` fails here, before the install.
if [ -n "${CF_CWD:-}" ] && { [ "$1" != deploy ] || [[ " $* " != *" --provision=false "* ]]; }; then
  echo "deploy-cf.sh: CF_CWD=$CF_CWD runs only \`deploy --provision=false\`; got: $*" >&2
  exit 2
fi

# cf 1.0.0-rc.7's bin is a node script that declares engines.node, and the
# image installs node from .node-version. A missing node fails here rather than
# reaching cf through some other runtime.
if ! command -v node >/dev/null 2>&1; then
  echo "deploy-cf.sh: node is not on PATH. cf's bin is a node script, so this needs node." >&2
  echo "deploy-cf.sh: the build image installs it from .node-version; check that file still exists." >&2
  exit 1
fi

if [ -n "${SKIP_DEPENDENCY_INSTALL:-}" ]; then
  bundir="${RUNNER_TEMP:-${TMPDIR:-/tmp}}/aadhar-sh-bun"
  mkdir -p "$bundir"
  bash .github/install-bun.sh "$bundir"
  export PATH="$bundir:$PATH"
  echo "deploy-cf.sh: SKIP_DEPENDENCY_INSTALL is set; bun install --frozen-lockfile under $(bun --version) ($(bun --revision))"
  bun install --frozen-lockfile
fi

# The ENTRY FILE, never a registry fetcher (gotcha 29), so the one path that
# publishes production runs the cf bun.lock pins.
entry=node_modules/cf/bin/cf
if [ ! -f "$entry" ]; then
  echo "deploy-cf.sh: $entry is missing; the install step did not complete" >&2
  exit 1
fi

# AN AUXILIARY WORKER (cf-garage, lwe-ask) names its directory in CF_CWD, a
# build variable on its own trigger. The install above ran at the root, where
# the one pinned cf lives; cf then runs from the Worker's directory, reads that
# cloudflare.config.ts, and builds by delegating to the wrangler the directory's
# package.json declares. None of the site's build below applies to it.
if [ -n "${CF_CWD:-}" ]; then
  entry="$PWD/$entry"
  cd "$CF_CWD"
  echo "deploy-cf.sh: running $entry in $CF_CWD under $(node --version)"
  exec node "$entry" "$@"
fi

# BUILD_CACHE=0: anything this publishes is built cold, as wrangler.config.ts's
# build.command did for the wrangler path.
BUILD_CACHE=0 bun tools/build.ts
bun tools/lib/build-output.ts
echo "deploy-cf.sh: running $entry under $(node --version)"
exec node "$entry" "$@" --prebuilt
