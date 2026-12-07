#!/usr/bin/env bash
# The SITE Worker's Workers Builds wrapper once its dashboard commands move off
# wrangler (2026-12-06): stage the build (step 9 bundles the Worker), lay it out
# as the Build Output tree, then run the PINNED cf on that tree with --prebuilt. The
# arguments are cf's and stay in the dashboard string, which config/infra.json
# records for tools/check-infra.ts:
#
#   bash .github/deploy-cf.sh workers versions create   # branch builds
#   bash .github/deploy-cf.sh deploy --provision=false  # production
#
# cf-garage, lwe-ask and aadhar-counter use it too (2026-12-07), naming their
# directory in WORKER_DIR: build-output.ts bundles the Worker with the site's
# bundler and writes its tree there, and cf publishes that with --prebuilt, so
# cf never hands the build to wrangler. deploy-wrangler.sh stays for
# lens-reader (WRANGLER_CWD), and for the site until both dashboard strings
# move, branch trigger first (infra.json release, $comment_npx).
#
# The toolchain half below is deploy-wrangler.sh's, for its reasons: the image
# cannot bootstrap a canary bun, so with SKIP_DEPENDENCY_INSTALL set this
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
# command whose provisioning can be turned off (gotcha 50). So with WORKER_DIR
# set, anything but `deploy ... --provision=false` fails here, before the install.
if [ -n "${WORKER_DIR:-}" ] && { [ "$1" != deploy ] || [[ " $* " != *" --provision=false "* ]]; }; then
  echo "deploy-cf.sh: WORKER_DIR=$WORKER_DIR runs only \`deploy --provision=false\`; got: $*" >&2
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

# AN AUXILIARY WORKER (cf-garage, lwe-ask) names its directory in WORKER_DIR, a
# build variable on its own trigger. build-output.ts bundles it from source and
# writes <dir>/.cloudflare/output/v1/, and cf runs from that directory, where it
# reads the tree. None of the site's build below applies.
if [ -n "${WORKER_DIR:-}" ]; then
  bun tools/lib/build-output.ts "$WORKER_DIR"
  entry="$PWD/$entry"
  cd "$WORKER_DIR"
  echo "deploy-cf.sh: running $entry in $WORKER_DIR under $(node --version)"
  exec node "$entry" "$@" --prebuilt
fi

# BUILD_COMMAND in tools/lib/site-config.ts; BUILD_CACHE=0 means anything this
# publishes is built cold. contract-the-build-cache-returns-what-the-encoder-would checks the two match.
BUILD_CACHE=0 bun tools/build.ts
bun tools/lib/build-output.ts
echo "deploy-cf.sh: running $entry under $(node --version)"
exec node "$entry" "$@" --prebuilt
