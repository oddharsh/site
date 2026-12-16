#!/usr/bin/env bash
# install-bun.sh <dir> — install the bun that config/bun-pin.json names into
# <dir>/bun, from the declared source with checksum and identity checks. Prints nothing but the
# one summary line on success; every failure names its cause.
#
# ONE INSTALLER FOR BOTH PLACES THIS REPO BOOTSTRAPS A BUN: the setup-bun
# action (every workflow) and the Workers Builds wrappers .github/deploy-cf.sh
# and .github/deploy-wrangler.sh (the path that publishes production). They carried two copies of this logic
# until 2026-09-15, which is how the CI copy grew canary support the deploy
# copy never saw. The deploy side matters MORE, because Cloudflare's build
# image cannot resolve a canary `packageManager` (measured 2026-09-15 with
# three probes: a canary pin fails the image's own bootstrap before any
# command of ours runs, sha or no sha, and only removing the field builds).
# With SKIP_DEPENDENCY_INSTALL set in the build settings the image stops
# bootstrapping, the pin lives in a file it never reads, and this script owns
# the toolchain on both sides.
#
# FIXED PINS USE NPM. A pin may be a release (`1.4.2`) or a
# DATED CANARY WITH ITS BUILD SHA (`1.4.2-canary.20260913.1+09bb546`), and
# only the registry carries both: bun publishes every canary build there under
# an immutable dated version with `@oven/bun-<platform>` tarballs beside it,
# while the GitHub `canary` tag rolls daily. The registry document carries the
# tarball's sha512. The explicitly rolling canary instead uses GitHub's
# release asset SHA-256 and the commit named by that release.
#
# THREE WITNESSES, because a canary binary reports the NEXT release as its
# version (`bun --version` on the 1.4.2-canary.20260913.1 tarball prints
# `1.4.3`, measured 2026-09-14): the registry's sha512 on the tarball, the
# tarball's own package.json (which names a canary WITH its build sha, so it
# equals the whole pin), and the binary's `--revision`, which carries the sha.
# The last two can disagree: from 1.4.3-canary.20261014.1 to 20261019.1 npm's
# gitHead was not the commit the binary was built from, and no pin satisfies
# both (gotcha 69).
#
# Needs node (for JSON) and openssl, both present on the GitHub runner and in
# the Workers Builds image. `openssl base64 -A` rather than `base64 -w0`, so
# it also runs on a Mac.
set -euo pipefail

dir="${1:?usage: install-bun.sh <dir>}"
# config/bun-pin.json is THE declaration, and it is deliberately not
# package.json's packageManager: the build image reads that field and cannot
# resolve a canary in it (measured 2026-09-15), while nothing but this
# repository's own tools read the file.
pin=$(node -e "process.stdout.write(String(require('./config/bun-pin.json').bun || ''))")
if [ -z "$pin" ]; then
  echo "install-bun.sh: config/bun-pin.json names no bun" >&2; exit 1
fi
version="${pin%%+*}"
sha=""
case "$pin" in *+*) sha="${pin#*+}" ;; esac

case "$(uname -s)-$(uname -m)" in
  Linux-x86_64)  platform=bun-linux-x64 ;;
  Linux-aarch64) platform=bun-linux-aarch64 ;;
  Darwin-arm64)  platform=bun-darwin-aarch64 ;;
  Darwin-x86_64) platform=bun-darwin-x64 ;;
  *) echo "install-bun.sh: no bun platform package known for $(uname -s)-$(uname -m)" >&2; exit 1 ;;
esac

# `"bun": "canary"` selects the rolling GitHub canary (the pin from 2026-10-06
# until 1.4.3 shipped bun check). Resolve one metadata snapshot, verify its bytes
# and full commit, and keep that identity beside the binary for runtime comparisons.
#
# TWO VIEWS OF ONE RELEASE, because the API is rate limited per IP. Workers
# Builds runs on shared Cloudflare addresses with no GitHub token, where other
# tenants drain the unauthenticated 60 requests an hour; build 8358ea90
# (2026-10-08) died on four 403s two seconds apart, and the reset was up to an
# hour away, so no retry or bounded wait outlasts it. github.com renders the
# same release, with the commit in the body and each asset's SHA-256 digest in
# its copy button (all 34 equal to the API's, measured 2026-10-08), and its
# pages are not on the API's budget. So any API failure reads those pages
# instead. The digest is still GitHub's own asset digest, never
# SHASUMS256.txt (gotcha 52), and the zip hash and binary revision checks
# below run unchanged on either path. A token in the environment (GitHub
# Actions passes github.token) moves the API call onto the repo's budget.
# INSTALL_BUN_METADATA=pages forces the fallback, so canary.yml can prove
# nightly that GitHub's markup still parses rather than learning it mid-outage.
if [ "$pin" = "canary" ]; then
  mkdir -p "$dir"
  work=$(mktemp -d "$dir/.install.XXXXXX")
  trap 'rm -rf "$work"' EXIT
  via="${INSTALL_BUN_METADATA:-api}"
  case "$via" in api|pages) ;; *) echo "install-bun.sh: INSTALL_BUN_METADATA must be api or pages, not $via" >&2; exit 1 ;; esac
  if [ "$via" = api ]; then
    # Without -f, so the status and rate-limit headers stay readable. --retry
    # still covers 408, 429 and 5xx; a 403 answers at once instead of
    # burning three more requests from an empty budget.
    auth=()
    token="${GITHUB_TOKEN:-${GH_TOKEN:-}}"
    if [ -n "$token" ]; then
      (umask 077 && printf 'Authorization: Bearer %s\n' "$token" > "$work/auth")
      auth=(-H "@$work/auth")
    fi
    status=$(curl -sSL --retry 3 --retry-delay 2 -H "Accept: application/vnd.github+json" ${auth[@]+"${auth[@]}"} \
      -D "$work/api.headers" -o "$work/release.json" -w '%{http_code}' \
      "https://api.github.com/repos/oven-sh/bun/releases/tags/canary") || true
    if [ "$status" != 200 ]; then
      limits=$(grep -iE '^(x-ratelimit-(remaining|reset)|retry-after):' "$work/api.headers" 2>/dev/null | tr -d '\r' | tr '\n' ' ' || true)
      echo "install-bun.sh: GitHub API answered ${status:-nothing} ${limits:+($limits)}; reading the canary from its release pages" >&2
      via=pages
    fi
  fi
  if [ "$via" = pages ]; then
    curl -fsSL --retry 3 --retry-delay 2 -o "$work/release.html" "https://github.com/oven-sh/bun/releases/tag/canary"
    curl -fsSL --retry 3 --retry-delay 2 -o "$work/assets.html" "https://github.com/oven-sh/bun/releases/expanded_assets/canary"
  fi
  node - "$via" "$work" "$platform" "$work/resolved.json" <<'NODE'
const fs = require("node:fs");
const [via, work, platform, out] = process.argv.slice(2);
const read = (name) => fs.readFileSync(`${work}/${name}`, "utf8");
const name = `${platform}.zip`;
const expectedUrl = `https://github.com/oven-sh/bun/releases/download/canary/${name}`;
const only = (values) => (new Set(values).size === 1 ? values[0] : undefined);
let tag, revision, url, digest;
if (via === "api") {
  const release = JSON.parse(read("release.json"));
  const asset = release.assets?.find((entry) => entry.name === name);
  tag = release.tag_name;
  revision = /commit:\s*([0-9a-f]{40})\b/.exec(release.body ?? "")?.[1];
  url = asset?.browser_download_url;
  digest = asset?.digest;
} else {
  // The page is served at the tag's own URL, so the tag is the request. Each
  // witness must appear exactly once: markup that drifts fails closed here.
  const page = read("release.html");
  const assets = read("assets.html");
  tag = "canary";
  revision = only([...page.matchAll(/corresponds to the commit:\s*<a [^>]*href="https:\/\/github\.com\/oven-sh\/bun\/commit\/([0-9a-f]{40})"/g)].map((m) => m[1]));
  url = assets.includes(`href="/oven-sh/bun/releases/download/canary/${name}"`) ? expectedUrl : undefined;
  digest = only([...assets.matchAll(/aria-label="Copy to clipboard digest for ([^"]+)"[^>]*\bvalue="(sha256:[0-9a-f]{64})"/g)].filter((m) => m[1] === name).map((m) => m[2]));
}
if (tag !== "canary" || !revision || url !== expectedUrl || !/^sha256:[0-9a-f]{64}$/.test(digest ?? "")) {
  throw new Error(`install-bun.sh: canary metadata (${via}) lacks a supported URL, full commit, or SHA-256 digest`);
}
fs.writeFileSync(out, JSON.stringify({ source: "canary", url: expectedUrl, revision, digest, metadata: via }));
NODE
  download=$(node -e 'process.stdout.write(JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).url)' "$work/resolved.json")
  digest=$(node -e 'process.stdout.write(JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).digest)' "$work/resolved.json")
  commit=$(node -e 'process.stdout.write(JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).revision)' "$work/resolved.json")
  curl -fsSL -o "$work/bun.zip" "$download"
  got="sha256:$(openssl dgst -sha256 "$work/bun.zip" | awk '{print $NF}')"
  if [ "$got" != "$digest" ]; then
    echo "install-bun.sh: canary checksum mismatch; the rolling release may have moved during download" >&2
    exit 1
  fi
  unzip -qo "$work/bun.zip" -d "$work"
  candidate="$work/$platform/bun"
  actual=$("$candidate" -p 'Bun.revision')
  if [ "$actual" != "$commit" ]; then
    echo "install-bun.sh: canary names commit $commit, binary reports $actual" >&2
    exit 1
  fi
  "$candidate" check --help >/dev/null
  install -m 0755 "$candidate" "$dir/bun"
  install -m 0644 "$work/resolved.json" "$dir/bun.install.json"
  echo "install-bun.sh: bun $("$dir/bun" --version) ($("$dir/bun" --revision)), GitHub canary via $via, SHA-256 verified, at $dir/bun"
  exit 0
fi

# The registry's record of this exact version: where the bytes are and what
# they hash to. A version the registry does not carry fails HERE, with the
# version named, rather than as a 404 from curl.
doc=$(curl -fsSL "https://registry.npmjs.org/@oven/${platform}/${version}") \
  || { echo "install-bun.sh: @oven/${platform}@${version} is not on the registry" >&2; exit 1; }
tarball=$(node -e "process.stdout.write(JSON.parse(process.argv[1]).dist.tarball)" "$doc")
integrity=$(node -e "process.stdout.write(JSON.parse(process.argv[1]).dist.integrity)" "$doc")

work="$dir/.install"
rm -rf "$work" && mkdir -p "$work"
curl -fsSL -o "$work/bun.tgz" "$tarball"
got="sha512-$(openssl dgst -sha512 -binary "$work/bun.tgz" | openssl base64 -A)"
if [ "$got" != "$integrity" ]; then
  echo "install-bun.sh: tarball integrity mismatch: registry says $integrity, downloaded $got" >&2
  exit 1
fi
tar -xzf "$work/bun.tgz" -C "$work"

packaged=$(node -e "process.stdout.write(require(process.argv[1]).version)" "$work/package/package.json")
if [ "$packaged" != "$pin" ]; then
  echo "install-bun.sh: asked for $pin, the tarball's package.json says $packaged" >&2
  exit 1
fi

install -m 0755 "$work/package/bin/bun" "$dir/bun"
rm -rf "$work"

revision=$("$dir/bun" --revision)
if [ -n "$sha" ]; then
  case "$revision" in
    *"+$sha"*) ;;
    *) echo "install-bun.sh: pin names build $sha, the binary reports $revision" >&2; exit 1 ;;
  esac
elif [ "$("$dir/bun" --version)" != "$version" ]; then
  echo "install-bun.sh: asked for $version, the binary reports $("$dir/bun" --version)" >&2
  exit 1
fi
echo "install-bun.sh: bun $("$dir/bun" --version) ($revision), npm @oven/${platform}@${version}, sha512 verified, at $dir/bun"
