#!/usr/bin/env bash
# encode-tiles.sh: one photo's grid tiles, for add-photos.sh and
# reencode-thumbnails.sh to source, so a re-encode writes the bytes an ingest
# would. An /i/ URL names its bytes, so any change here mints new URLs.
#
# The files ARE the displayed pixels (a centered square), so no off-square
# bytes ship. The edges are the srcset candidates src/worker/lib/photo-grid.ts
# emits for a fixed 184px tile: 184, 368 and 552 device pixels at DPR 1, 2
# and 3. The -400/-200 suffixes must match the /i/ URLs src/worker/photos.ts
# builds. Before the 200px tier existed every visitor got the 400px file, 2.3x
# what a 1x display can show (113.3 KiB against 42.5 KiB over a 12-photo draw).
set -euo pipefail

SQ="${SQ:-600}"        # DPR-3 square edge, and the JPEG for browsers without AVIF
SQ_SM="${SQ_SM:-400}"  # DPR-2 square edge
SQ_XS="${SQ_XS:-200}"  # DPR-1 square edge
ZENC_Q=84   # The linear-light geometry preserves high-frequency energy that sips'
            # gamma-incorrect average destroyed, so correct pixels compress worse
            # and the quality knob had to be chosen rather than inherited.
            #
            # Measured over 181 photos and all four tiers, q80/avif-58 against
            # q84/avif-63: jpg 600 +14.3%, avif 600 +21.8%, avif 400 +20.2%,
            # avif 200 +19.4%, tier total +17.6% or +2.39 MiB. So q84 is not free.
            #
            # It is kept anyway, because the alternative traded encoder quality
            # DOWN while trading geometry UP: the old corpus was sips geometry at
            # q84/63, and q80/58 would have been better pixels with more
            # quantization. q84/63 changes one variable instead of two, so the
            # corpus is strictly better than what it replaced rather than better
            # on one axis and worse on another.

# encode_tiles <source> <stem> <stage-dir> [tiers]
#
# Writes the requested tiers (default sq,sm,xs) into the stage, names them in
# TILES for the caller to move, and fails if any is missing or empty: decode,
# orient and all three sizes in ONE zenc invocation, in linear light.
#
# Each choice was measured before it moved (2026-08-26):
#
#   - No `sips -Z 2000` first reduction: it was a GAMMA-INCORRECT resample
#     feeding the correct one. One step wins +27.5 ssimulacra2 mean over 10
#     frames (57.23 -> 84.77) against a linear-light ground truth.
#   - No jpegtran rotation: its DCT rotation is silently non-lossless when the
#     constraint edge is not iMCU-aligned, and XT507876 shipped with its frame
#     displaced 5px and a garbled edge strip. zenc's --orient re-indexes samples
#     in f32: exact at any dimensions.
#   - `--filter box` reads 188.0 on the gamma target where sips read 127.6, 0.00
#     on a flat field where sips read 0.49, and doesn't ring (resample-probe.ts,
#     deleted in #1127, its history in git).
#   - The 400 and 200 tiers come from the full-resolution frame, not the 600 tier.
#   - A 10-bit HIF goes through a 16-bit TIFF, which PNG would write 10.6x slower
#     (509ms against 6222ms on a 7728x5152 frame). JPEG sources skip it: zenc
#     decodes them itself.
#   - The transfer curve is zenc's to decide, from the file's own ICC. The
#     Monochrom files carry Gray Gamma 2.2, and linearising those with the sRGB
#     curve is wrong by up to 4 codes, in the shadows a monochrome body exists for.
#
# The TIFF is ~311MB (326,474,696 B for a 7728x5152 HIF, 16-bit RGBA), so it goes
# as soon as zenc has read it. `-s formatOptions lzw` is NOT the way to shrink
# it: sips-316 writes the bare and lzw files byte-identical at 16 bits, and only
# compresses an 8-bit source (measured 2026-08-27).
encode_tiles() {
  local src="$1" stem="$2" stage="$3" tiers=",${4:-sq,sm,xs}," input="$1" tif="$3/$2.tif" o file ok=0
  local args=()
  TILES=()
  case "$src" in
    *.[Hh][Ii][Ff]|*.[Hh][Ee][Ii][Cc]|*.[Hh][Ee][Ii][Ff])
      sips -s format tiff "$src" --out "$tif" >/dev/null 2>&1 || return 1
      input="$tif" ;;
  esac
  o=$(exif-sooc -s -s -s -n -Orientation "$src" 2>/dev/null) || o=""
  case "$o" in [1-8]) ;; *) o=1 ;; esac
  case "$tiers" in *,sq,*)
    args+=(--size "$SQ" --avif-out "$stage/$stem.avif" --jpeg-out "$stage/$stem.jpg")
    TILES+=("$stage/$stem.avif" "$stage/$stem.jpg") ;; esac
  case "$tiers" in *,sm,*)
    args+=(--size "$SQ_SM" --avif-out "$stage/$stem-$SQ_SM.avif")
    TILES+=("$stage/$stem-$SQ_SM.avif") ;; esac
  case "$tiers" in *,xs,*)
    args+=(--size "$SQ_XS" --avif-out "$stage/$stem-$SQ_XS.avif")
    TILES+=("$stage/$stem-$SQ_XS.avif") ;; esac
  "$ZENC" square "$input" --orient "$o" --filter box --jpeg-quality "$ZENC_Q" "${args[@]}" || ok=1
  rm -f "$tif"
  [ "$ok" -eq 0 ] || return 1
  # sips can leave a grayscale ICC on a B&W frame; strip it so every tile is sRGB.
  case "$tiers" in *,sq,*) exif-sooc -all= -overwrite_original "$stage/$stem.jpg" >/dev/null || return 1 ;; esac
  for file in "${TILES[@]}"; do [ -s "$file" ] || return 1; done
}
