#!/usr/bin/env bash
#
# reencode-thumbnails.sh — re-encode ALL published grid thumbnails from the
# canonical source folder at a new resolution, in place.
#
# Re-encodes the grid thumbnails as PRE-CROPPED CENTER SQUARES — exactly what the
# homepage grid shows (aspect-ratio:1 + object-fit:cover). encode-tiles.sh, which
# add-photos.sh sources too, has the sizes, the quality and the encode.
#
# Deliberately does NOT touch R2, metadata.json (its width/height are the
# ORIGINAL dims), or the full-res click export. The source folder may be a disposable directory
# downloaded from R2 by the remote GitHub Actions workflow.
#
# The square crop is a compromise for today's engines. A native-aspect layout
# (once CSS masonry ships in 2+ engines; see /garage/horizon) would re-encode
# full-frame thumbnails from the SOOC originals in $SRC, since the crop only
# ever lived in these files. Size each one by its DISPLAY area rather than one
# global SQ: a tile shown larger than its thumbnail's resolution pixelates.
#
# After running, re-run hash-thumbnails.sh: it re-hashes each tier into public/i/
# and rewrites images/hashes.json. A re-encode mints a NEW content-addressed URL,
# so there is nothing to bust (THUMB_VERSION is gone; it only ever survived in the
# legacy-fallback URL shape).
#   SQ=600 ./tools/photos/reencode-thumbnails.sh
#   SQ=600 SQ_SM=400 ./tools/photos/reencode-thumbnails.sh "/path/to/source/folder"
#
set -euo pipefail

SCRIPT_DIR="$( cd "$( dirname "${BASH_SOURCE[0]}" )" && pwd )"
PROJECT_DIR="$( cd "$SCRIPT_DIR/../.." && pwd )"
DEST="$PROJECT_DIR/public/images"
SRC="${1:-/Users/aadharsh/Downloads/to post (from ssd)}"

# WHICH tiers to write. Default is everything, which is what a real re-encode
# wants. The reason this knob exists is that adding a tier must be ADDITIVE: an
# /i/ URL names its bytes, so re-encoding a tier that did not need to change
# mints a new hash, rewrites every page that references it, and orphans the
# a-dict and p-dict snapshots built against the old ones. `TIERS=xs` writes the
# 200px tier and leaves the other three byte-identical, which is how the 158
# committed photos were backfilled without touching a single existing hash.
TIERS="${TIERS:-sq,sm,xs}"
case ",$TIERS," in
  *,sq,*|*,sm,*|*,xs,*) ;;
  *) echo "error: TIERS must select sq, sm, or xs" >&2; exit 1 ;;
esac
TMP="/tmp/aadhar-reencode-$$"
mkdir -p "$TMP"
trap 'rm -rf "$TMP"' EXIT

ZENC_DIR="$(cd "$(dirname "$0")/zenc" && pwd)"
ZENC="$ZENC_DIR/target/release/zenc"

for cmd in sips exif-sooc; do
  command -v "$cmd" >/dev/null 2>&1 || { echo "error: $cmd not in PATH" >&2; exit 1; }
done

source "$SCRIPT_DIR/require-exif-sooc.sh"
source "$SCRIPT_DIR/require-zenc.sh"
source "$SCRIPT_DIR/encode-tiles.sh"
require_zenc_avif "$ZENC_DIR"
[ -d "$SRC" ]      || { echo "error: source folder not found: $SRC" >&2; exit 1; }
# Use the same source selection as ingest, restricted to published stems.
# Missing sources remain a supported partial rerender; ambiguous ones fail
# before any existing tier is replaced.
INPUTS="$TMP/inputs"
bun "$SCRIPT_DIR/photo-inputs.ts" rerender "$SRC" "$PROJECT_DIR/public/i" > "$INPUTS"
TOTAL=$(( $(tr -cd '\000' < "$INPUTS" | wc -c) / 4 ))
echo "re-encoding $TOTAL thumbnails as ${SQ}×${SQ} / ${SQ_SM}×${SQ_SM} center squares  (zenc q${ZENC_Q} + AVIF via libavif)"
echo "  source: $SRC"
echo ""

OK=0; MISS=0; FAIL=0
INTER="$TMP/inter"; mkdir -p "$INTER"
while IFS= read -r -d '' src && IFS= read -r -d '' original &&
      IFS= read -r -d '' full && IFS= read -r -d '' stem; do
  if [ -z "$src" ]; then MISS=$((MISS+1)); printf "?"; continue; fi

  stage="$INTER/$stem"; mkdir -p "$stage"
  if ! encode_tiles "$src" "$stem" "$stage" "$TIERS" || ! mv "${TILES[@]}" "$DEST/"; then
    FAIL=$((FAIL+1)); printf "✗"; continue
  fi
  OK=$((OK+1)); printf "."
done < "$INPUTS"
echo ""
echo ""
echo "  re-encoded: $OK   source-missing: $MISS   failed: $FAIL"
if [ "$FAIL" -gt 0 ] || [ "$OK" -eq 0 ]; then
  echo "error: thumbnail re-encode incomplete; do not hash or publish these outputs" >&2
  exit 1
fi
echo "  next: re-run hash-thumbnails.sh (new bytes mint new /i/ URLs), then"
echo "  re-bake the histograms, then \`bun run derive:check\`, commit, and deploy."
echo "  the worker bundles photo-index.json + hashes.json, so the deploy IS the"
echo "  cache bust."
echo ""
echo "  the re-bake is not optional and is why gotcha 46 exists: this script is"
echo "  the standalone path, #394 took it, re-encoded 316 tiles, re-baked nothing,"
echo "  and images/histograms.json described pixels nobody was served for nine"
echo "  days. derive:check is what says so now, by name and per file."
