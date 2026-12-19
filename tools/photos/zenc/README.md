# Native photo pipeline

zenc supplies the photo pipeline's geometry, JPEG and AVIF encoding, and
histogram bake. Grid ingest and rerender share decoded pixels through the
encoders; the shell still coordinates metadata, uploads, and artifact checks.

## Implemented

`TransferOption` represents the CLI's `auto`, `srgb`, and `g22` choices.
Decoding resolves it into `Transfer`, which contains only actual sample curves.
A `Frame` therefore cannot carry an unresolved setting into an encoder.

`Orientation` admits exactly the eight EXIF transforms. Both `square` and
`resize` validate the argument before decoding. Orientation consumes its input
frame; the upright transform returns the original allocation. Previously this
case copied every linear-light sample into a second allocation. Other
orientations retain the existing exact pixel permutation.

This removes one full-frame copy for upright inputs. For an RGB frame the
avoided allocation is width × height × 3 × 4 bytes. This is an allocation
reduction, not a claim of a measured end-to-end speedup.

`square --size 600 --avif-out tile.avif --jpeg-out tile.jpg --jpeg-quality 84`
emits both formats from one quantized pixel buffer. Each `--size` starts a tier;
`--out` optionally also writes its PNG. JPEG quality is global and defaults to
84. AVIF uses the installed libavif at the existing grid settings: quality 63,
10-bit, speed 2, four threads, automatic tiling, gray YUV400 or color YUV444
(4:4:4 since 2026-09-26; the measurement is in `src/avif.c`).
`add-photos.sh` and `reencode-thumbnails.sh` build incrementally before running.
`--version` reports zenjpeg; `--avif-version` reports the linked libavif/codecs.

Local comparison of 54 paired PNG/JPEG outputs against the old two-process path
was byte-identical (six photos, three orientations, all three transfer choices).
The unit suite also checks colour and monochrome paired output against decoding
and encoding the emitted PNG.

`zenc jpegtran in.jpg out.jpg` ports mozjpeg 4.1.5 `jpegtran -progressive
-copy all`, the lossless rewrite add-photos.sh phase 2 runs on every share copy,
and writes the same bytes. It takes 8-bit Huffman grayscale or YCbCr JPEGs and
exits 1 on anything else, and on every input libjpeg would only warn about,
since jpegtran exits 2 there and phase 2 keeps the original. On 2026-12-18
`tools/photos/jpegtran-diff.ts` found it byte-identical on all 164 local phase-2
inputs (46 camera JPEGs, 118 HIFs through sips and `-q 100 --yuv 422`) and in
agreement on 20,000 cjpeg-generated inputs (seed 1: 19,393 identical, 607
refused by both). It takes 2.5 s to jpegtran's 1.2 s on a 10 MB Leica file.
add-photos.sh phase 2 runs it in place of jpegtran since 2026-12-18.

## Validation

Install libavif development files and its CLI parity oracle (`brew install
libavif pkgconf` on macOS; `libavif-dev libavif-bin pkg-config` on Debian/Ubuntu).
Run from the repository root:

```sh
cargo test --locked --manifest-path tools/photos/zenc/Cargo.toml
cargo clippy --locked --manifest-path tools/photos/zenc/Cargo.toml --all-targets -- -D warnings
cargo build --release --locked --manifest-path tools/photos/zenc/Cargo.toml
```

The 45 unit tests cover pixel permutations and inverses (the tiled orient checked
against the per-pixel one it replaced, across tile edges), RGB channel integrity,
8/16-bit monochrome decoding, transfer preservation, rejected EXIF values, and
allocation reuse for the upright transform, and AVIF byte parity with the
installed CLI, and 6 jpegtran inputs pinned beside jpegtran's output. CI runs the tests and Clippy inside the required validate job.
The full-resolution AVIF measurements and their limits are recorded in
[the experiment report](../../../docs/experiments/photo-memory-encoding.md).

Local comparison against the parent binary produced 432 byte-identical PNGs:
six committed JPEGs, eight orientations, three transfer settings, and three
square tiers (60/40/20 px, box filter). A further 96 resize outputs matched
across the same six photos, eight orientations, and both capped axes at 90 px.
This covers the changed transformation
path; it does not establish full-resolution ingest performance. All 165 photo
histograms were regenerated, and the packed committed index stayed identical.

## Optimizing zenc

Speed work has one gate: every `square` output and every histogram stays
byte-identical to the previous binary on real photos, because `/i/` is
content-addressed. Encoder settings (AVIF speed, `--jobs`, quality,
subsampling) all change bytes (docs/GOTCHAS.md gotcha 43), so none of them is
a speed knob. `tools/photos/zenc-bench.ts` (in git history, deleted
2026-10-04) automated that A/B with timing.

`orient()` copies or reverses whole rows for flips and walks 64px tiles for
transposes. `square` hands the stored frame to halflight's
`resample_oriented`, which reads it upright inside the resample, so a rotated
photo costs nothing extra there. `resize` and `frame` still orient with the
tiled copy.

## Remaining work

- Carry typed source depth and colour information through the complete pipeline.
- Extend buffer sharing to adaptive JPEG quality search; fixed trial reuse
  currently exists only in the benchmark example.
- Integrate metadata extraction and encoded-output histogram production into
  the same coordinated operation.
- Record input, policy, and encoder provenance for the complete artifact set.
- Validate full-resolution ingest, every output tier, and resource use against
  the existing photo workflow before replacing its orchestration.
