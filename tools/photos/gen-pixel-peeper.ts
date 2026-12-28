#!/usr/bin/env node
// gen-pixel-peeper.ts — rebuild the /pixel-peeper trial set from the canonical
// photo source.
//
// The first trial set was cut by hand and never committed a generator, which is
// exactly how its encoder trials ended up comparing encodes at different file
// sizes: `sips` was handed 23-43% more bytes than its rivals and then "won" the
// metrics for it. A trial that does not hold bytes constant teaches the wrong
// lesson, so the byte budget is enforced here by search rather than by hope.
//
// Three rules this script exists to enforce:
//
//   1. ENCODER trials share ONE byte budget. Every encoder's quality knob is
//      binary-searched until its output lands inside BUDGET_TOL of the target,
//      and an encoder that cannot reach the budget is dropped from the trial
//      rather than shipped as an unequal comparison.
//   2. QUALITY trials are picked for a WIDE, visible spread. The ladder is
//      encoded and measured first, then three rungs are chosen by their
//      ssimulacra2 distance from the top rung, so every quality call has a
//      clearly-worst option no matter how forgiving the crop turns out to be.
//   3. Trials that fail their axis's legibility threshold are REJECTED and
//      reported, not quietly shipped. A call nobody can see is not a test.
//
// Usage:
//     bun tools/photos/gen-pixel-peeper.ts                  # full rebuild
//     bun tools/photos/gen-pixel-peeper.ts --dry-run        # measure, write nothing
//     bun tools/photos/gen-pixel-peeper.ts --sheet x.html   # a contact sheet to eyeball
//     bun tools/photos/gen-pixel-peeper.ts --only chroma    # one axis, implies --dry-run
//     bun tools/photos/gen-pixel-peeper.ts --merge format   # rebuild ONE axis into the committed set
//     bun tools/photos/gen-pixel-peeper.ts --only format --src <dir>   # measure on other originals
//
// Needs: zenc (cargo build in tools/photos/zenc), mozjpeg's cjpeg, sips,
// cargo for photo-metrics (built on first score), and the source folder. The format axis also
// needs cjxl, djxl, avifenc, avifdec, and for AV2 the tuned av2-tone build
// (`bun run av2:build`).
//
// ── why this is TypeScript, since 2026-09-15 ──────────────────────────────
// It was gen-pixel-peeper.py, 849 lines, and the last Python in the tree. Its
// Pillow did four pixel jobs: decode with the EXIF orientation applied, a
// downscaled proxy to scan crop windows on, a native crop as PNG and PPM, and
// JPEG decode for the metrics. All four are `zenc frame` now, the same decoder
// and resampler the shipped tiers go through. The window SCORING is here, in
// arithmetic over the proxy's PPM bytes, ported operation for operation from
// Pillow (its luma weights, its FIND_EDGES kernel and border rule, its
// population stddev), with one named difference: the 16x16 structure collapse
// is an area average where Pillow's was lanczos, since at a 20x reduction only
// the big regions survive either way and that is the whole point of it.
//
// The port is of Pillow 12.3.0 (MIT-CMU), the version requirements.txt pinned
// when the Python left, and each function below links the exact lines it
// follows at that tag. Checked against the tag on 2026-10-01. A link pinned to
// a tag still reads the same source a year on, so a later Pillow change is a
// diff against these lines rather than an argument about what "Pillow's
// FIND_EDGES" used to mean.
//
// Two things changed on purpose with the port. cjpegli left the encoder
// lineup: config/retired.json banned it on 2026-07-01 and the Python went on calling
// an unmanaged copy in ~/.local/bin that tools:check could not see, because
// the declaration scanner reads shell. And the contact sheet is an HTML page
// rather than a bitmap with drawn labels, so the browser draws the text and no
// font rasterizer has to be built for a review artifact.
//
// The trial set was REGENERATED with the port, so the committed tiles are this
// script's output, not the Python's: crop selection depends on the scorer's
// exact arithmetic, and reproducing Pillow's bytes was never the goal.
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AV2_BUILD_COMMAND, AV2_TUNED_BUILD } from "./av2-tone.ts";
import { photoMetrics } from "./photo-metrics.ts";
import { PHOTO_SOURCE_DIR } from "./photo-inputs.ts";
import { flagAt, listAt, numberAt, numberOf, optionalFlagAt, optionalNumberAt, optionalTextAt, recordAt, textAt, textOf } from "./lib/fields.ts";

// ---------------------------------------------------------------- paths + tools

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
// --src points the generator at another folder of originals, the way
// av2-tile-probe.ts takes one. The canonical folder is the default, and the
// only one a committed trial set comes from.
const SRC_FLAG = process.argv.indexOf("--src");
const SRC_DIR = SRC_FLAG >= 0 ? path.resolve(process.argv[SRC_FLAG + 1]) : PHOTO_SOURCE_DIR;
const OUT_DIR = path.join(REPO, "public", "pixel-peeper");
const TILES_DIR = path.join(OUT_DIR, "tiles");

const which = (name: string): string | null => {
  const r = spawnSync("sh", ["-c", `command -v ${name}`], { encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() : null;
};
const ZENC = path.join(REPO, "tools", "photos", "zenc", "target", "release", "zenc");
const SIPS = which("sips") ?? "/usr/bin/sips";
const CJPEG =
  which("cjpeg") ??
  (() => {
    const r = spawnSync("brew", ["--prefix", "mozjpeg"], { encoding: "utf8" });
    return path.join(r.status === 0 ? r.stdout.trim() : "/opt/homebrew/opt/mozjpeg", "bin", "cjpeg");
  })();
// The format axis. Each format is decoded by its own REFERENCE decoder for the
// metrics, so a score describes the bitstream rather than a browser's decode.
const CJXL = which("cjxl"),
  DJXL = which("djxl");
const AVIFENC = which("avifenc"),
  AVIFDEC = which("avifdec");
// A binary `which` found at load, or a named error for one it didn't. preflight()
// reports every missing one up front; this covers a path that skips it.
export const onPath = (found: string | null, name: string): string => {
  if (found === null) throw new Error(`${name} is not on PATH`);
  return found;
};
// AV2 comes from the TUNED av2-tone build (`bun run av2:build`), the one that
// carries the qmseg patch AV2_ARGS turns on. The
// pristine build refuses those flags one encode at a time, so preflight checks
// for the tuned binary up front. AVM_BUILD_DIR overrides the directory, as it
// does for codec-knob-probe.ts.
const AV2_BUILD = process.env.AVM_BUILD_DIR ?? AV2_TUNED_BUILD;
const AVIFENC_AV2 = path.join(AV2_BUILD, "avifenc"),
  AVIFDEC_AV2 = path.join(AV2_BUILD, "avifdec");

const TILE = 320; // tile edge, cropped at NATIVE resolution: 1:1 pixels is the point
const BUDGET_TOL = 0.02; // equal-budget trials: every option within +/-2% of the target
// 2% is the floor an INTEGER quality knob can actually hold. The knob moves size in
// jumps of 2-5% near the working range, so demanding tighter than this just throws
// away good trials to no benefit. For scale, the hand-cut set this replaces ran
// 23-43% apart and called it an encoder comparison.

// --------------------------------------------------------------- the trial plan
//
// The mix is deliberately lopsided AWAY from chroma. The old set ran 9 of 18
// trials on chroma (3 "chroma" + 6 "tradeoff"), and chroma is the axis human
// eyes are worst at: the test read as brutal because half of it was asking
// people to see something their visual system does not resolve. Chroma is still
// worth teaching, so it stays, as a minority, on the most saturated crops
// available, where the effect is actually visible.

// Candidates are OVER-PROVISIONED and then ranked: every one is built and measured,
// and only the most legible `keep` survive per axis. That way the shipped set is
// chosen on measured visibility rather than on which photo I happened to like.
type Intent = "detail" | "color";
type Axis = "quality" | "encoder" | "chroma" | "tradeoff" | "resample" | "format";
export const CANDIDATES: Record<Axis, [Intent, number, string[]]> = {
  quality: [
    "detail",
    8,
    [
      "XT507494", // chrome grille, fine mesh
      "XT509278", // red grille, black mesh
      "XT507955", // metal staircase, yellow stripes
      "XT509986", // subway signage, text edges
      "XT508055", // mountain road sign
      "XT507517", // license plate lettering
      "XT509535", // Coca-Cola livery, text on a curve
      "XT509509", // train livery lettering
      "XT509965", // pier sign
      "XT507940", // framed painting
      "XT509488", // hand + pen, skin detail
    ],
  ],
  encoder: [
    "detail",
    6,
    [
      "XT509794", // brick road texture
      "XT509848", // brick + paint
      "XT509388", // coat of arms
      "XT509540", // motorcycle number plate
      "XT508890", // blossom, foliage is encoder-hard
      "XT509276", // red car, white wheel
      "XT509446", // staircase, yellow line
      "XT509892", // two cars, mixed texture
      "XT507343", // yellow/black sticker on glass
      "XT509721", // shirt + cap weave
      "XT508756", // knit + jacket texture
      "XT509698", // jersey mesh
      "XT508790", // roofline against sky
    ],
  ],
  // Chroma is the axis where candidates die. The survivors all look the same:
  // a HIGH-CONTRAST TWO-TONE boundary (livery stripes, signage, a painted edge
  // against chrome), never a big saturated panel. Feed it accordingly, and
  // expect most of this list to be rejected: that rejection IS the finding.
  chroma: [
    "color",
    3,
    [
      "XT509540", // red/white motorcycle, livery stripes
      "XT507343", // yellow/black sticker on glass
      "XT509814", // blue car, yellow stripe
      "XT509839", // red car, yellow sticker
      "XT509779", // blue car beside a yellow taxi
      "XT509276", // red car, white wheel
      "XT509085", // yellow building, two figures
      "XT509446", // staircase, yellow line
      "XT509892", // black car beside a yellow one
      "XT509794", // yellow car on brick
      "XT508947", // beer crates, three saturated hues
      "XT508890", // pink blossom against sky
      "XT509535", // Coca-Cola red on white
      "XT509987", // wings sign
    ],
  ],
  tradeoff: [
    "color",
    3,
    [
      "XT509987", // wings sign
      "XT509315", // colourful umbrella
      "XT509534", // yellow car, red seat
      "XT509535", // Coca-Cola red
      "XT508947", // beer crates
      "XT509509", // train livery
      "XT509809", // yellow car, red interior
      "XT509346", // orange mirror
    ],
  ],
  // The geometry axis. Fine repeating detail is where a downscale's defects
  // live: gamma-incorrect averaging darkens texture, and aliasing shows on
  // anything periodic. A smooth subject would separate by nothing and the
  // legibility gate would correctly drop it, so the stems are chosen the same
  // way the quality axis chooses its own.
  resample: [
    "detail",
    6,
    [
      "XT507494", // chrome grille, fine mesh
      "XT509278", // red grille, black mesh
      "XT507955", // metal staircase, yellow stripes
      "XT509986", // subway signage, text edges
      "XT509509", // train livery lettering
      "XT507517", // license plate lettering
      "XT509535", // Coca-Cola livery, text on a curve
    ],
  ],
  // The format axis: JPEG XL, AVIF and AV2 at one byte budget. Detail crops,
  // because a format difference at equal bytes shows first in what each codec
  // chooses to smooth: AVIF's deblocking eats grain and fine texture, JXL
  // keeps texture and rings.
  // Each stem yields one trial per budget tier (FORMAT_TIERS), and the keep
  // count is split evenly across the tiers.
  //
  // The last three stems joined 2026-10-07, when the axis grew from two tiers
  // to four and needed a deeper pool. They come from the encoder and chroma
  // lists and stay clear of codec-knob-probe's HOLDOUT, which is why that
  // probe now pins its TRAIN set to the first eight by name.
  //
  // 44 is every stem at every tier, since 2026-10-14: calls with AV2 skip the
  // legibility gate (buildFormatTier), and ranking on spread would otherwise
  // drop exactly the close AV2 calls the gate now lets through.
  format: [
    "detail",
    44,
    [
      "XT507494", // chrome grille, fine mesh
      "XT509794", // brick road texture
      "XT508890", // blossom, foliage is encoder-hard
      "XT509986", // subway signage, text edges
      "XT509721", // shirt + cap weave
      "XT507517", // license plate lettering
      "XT509509", // train livery lettering
      "XT508756", // knit + jacket texture
      "XT509276", // red car, white wheel
      "XT509446", // staircase, yellow line
      "XT509892", // two cars, mixed texture
    ],
  ],
};

type Option = {
  label: string;
  bytes: number;
  s2: number | null;
  butter: number | null;
  light?: number;
  q: number;
  path: string;
  chroma?: string;
  s2best?: boolean;
  butterbest?: boolean;
  src?: string;
  decoded?: string;
};
// An option both metrics have scored; only the resample axis ships without.
type Scored = Option & { s2: number; butter: number };
// `spread` is absent on a tradeoff trial, as it was in the Python: that axis
// ranks on the metric split and the penalty, and the manifest carries neither
// a spread it did not measure nor a placeholder.
type Trial = {
  axis: Axis;
  crop: string;
  options: Option[];
  disagree: boolean;
  spread?: number;
  budget?: number;
  budget_drift?: number;
  penalty?: number;
  rejected?: string[];
  crop_score?: number;
  tier?: string;
  lossless?: { jxl: number; avif: number; av2: number };
};

// How each axis ranks its survivors: bigger sorts first, so ships first.
//
// The two colour axes rank differently ON PURPOSE. `chroma` teaches a visible
// lesson, so it ranks on how much 4:2:0 actually costs. `tradeoff` exists to
// FEED the metric-alignment needle, which only reads calls where the two metrics
// disagree, so a tradeoff trial that splits them beats one that does not however
// pretty its numbers are.
const spreadOf = (t: Trial): number => {
  if (t.spread === undefined) throw new Error(`${t.axis} trial ${t.crop} has no spread to rank on`);
  return t.spread;
};
const RANK: Record<Axis, (t: Trial) => number | [number, number]> = {
  quality: spreadOf,
  encoder: spreadOf,
  chroma: spreadOf, // structural damage is what a person can SEE
  tradeoff: (t) => [t.disagree ? 1 : 0, t.penalty ?? 0],
  resample: spreadOf, // how far apart the two geometries land
  format: spreadOf,
};
const rankKey = (axis: Axis, t: Trial): number => {
  const k = RANK[axis](t);
  return Array.isArray(k) ? k[0] * 1e6 + k[1] : k;
};

// Legibility thresholds. A trial that cannot clear these is dropped, because a
// call whose options are indistinguishable teaches nothing and just feels hard.
const QUALITY_MID_GAP = 10.0; // ssimulacra2 points between top rung and middle rung
const QUALITY_LOW_GAP = 26.0; // ...and between top rung and bottom rung
const QUALITY_MIN_SPREAD = 18.0;
const ENCODER_MIN_SPREAD = 3.5; // s2 points between the best and worst encoder at equal bytes
const CHROMA_MIN_BUTTER = 0.25; // butteraugli penalty 4:2:0 must take over 4:2:2
// ...and it has to cost STRUCTURE too. 1.2 was the first guess and it was too
// loose: it passed a flat orange panel whose two encodes are indistinguishable
// side by side, because at that margin the "gap" is measuring grain. 3.0 is where
// a contact sheet starts showing a difference a person can point at.
const CHROMA_MIN_S2 = 3.0;
const COLOR_MIN_SAT = 34.0; // mean 0-255 saturation a 'color' crop must carry to qualify
// Large-scale contrast a 'detail' crop must have, so pure grain is excluded.
// Measured rather than guessed, and the gap is wide: the one ambiguous crop in
// the shipped set (flat grainy sky) scores 0.95, while every crop that made a
// legible call scores 16 to 58. Anywhere in between works; 12 keeps margin.
const DETAIL_MIN_STRUCT = 12.0;

const QUALITY_LADDER = [20, 25, 30, 35, 40, 45, 50, 55, 60, 65, 70, 75, 80, 85, 88, 91, 94, 96];

const log = (msg: string) => process.stderr.write(`${msg}\n`);
const run = (cmd: string[]) => spawnSync(cmd[0], cmd.slice(1), { encoding: "utf8" });
const zenc = (args: string[]): string => execFileSync(ZENC, args, { encoding: "utf8" });

// ------------------------------------------------------------------ source load

type Source = { file: string; orient: number; stem: string };

/** Find a source frame and its EXIF orientation. HIF goes through sips to a
 *  lossless TIFF (PNG spends its time deflating an intermediate that is deleted
 *  a moment later: 6.17s against 0.42s on one 7728x5152 frame); a JPEG is read
 *  by zenc directly. The orientation is read off the ORIGINAL, which is what
 *  add-photos.sh does too, since sips does not promise to carry the tag. */
export function loadSource(stem: string, tmp: string): Source {
  const match = fs.readdirSync(SRC_DIR).find((f) => path.parse(f).name === stem);
  if (!match) throw new Error(`${stem} not in ${SRC_DIR}`);
  const original = path.join(SRC_DIR, match);
  const o = run(["exif-sooc", "-s", "-s", "-s", "-n", "-Orientation", original]).stdout.trim();
  const orient = /^[1-8]$/.test(o) ? Number(o) : 1;
  const ext = path.extname(match).toLowerCase();
  if (ext === ".hif" || ext === ".heic") {
    const tif = path.join(tmp, `${stem}-src.tiff`);
    const r = run([SIPS, "-s", "format", "tiff", original, "--out", tif]);
    if (r.status !== 0 || !fs.existsSync(tif)) throw new Error(`sips could not decode ${match}: ${r.stderr.trim()}`);
    return { file: tif, orient, stem };
  }
  return { file: original, orient, stem };
}

// ---------------------------------------------------------------- crop choosing
//
// Pixel arithmetic over a P6 PPM, ported from Pillow operation for operation.

type Rgb = { w: number; h: number; px: Uint8Array };

function readPpm(file: string): Rgb {
  const buf = fs.readFileSync(file);
  const m = /^P6\s+(\d+)\s+(\d+)\s+255\s/.exec(buf.subarray(0, 40).toString("latin1"));
  if (!m) throw new Error(`${file} is not the P6 zenc writes`);
  const w = Number(m[1]),
    h = Number(m[2]);
  return { w, h, px: new Uint8Array(buf.buffer, buf.byteOffset + m[0].length, w * h * 3) };
}

/** Pillow's RGB to L: ITU-R 601-2 luma in its fixed-point form, the L24 macro
 *  shifted right by 16.
 *  https://github.com/python-pillow/Pillow/blob/12.3.0/src/libImaging/Convert.c#L42 */
function toGray(im: Rgb): Uint8Array {
  const out = new Uint8Array(im.w * im.h);
  for (let i = 0, p = 0; i < out.length; i += 1, p += 3) out[i] = (im.px[p] * 19595 + im.px[p + 1] * 38470 + im.px[p + 2] * 7471 + 0x8000) >> 16;
  return out;
}

/** Pillow's FIND_EDGES: the 3x3 kernel (-1 all round, 8 in the centre),
 *  clipped to 0..255, with the one-pixel border copied from the input.
 *  Kernel: https://github.com/python-pillow/Pillow/blob/12.3.0/src/PIL/ImageFilter.py#L337-L345
 *  Border: https://github.com/python-pillow/Pillow/blob/12.3.0/src/libImaging/Filter.c#L124-L272 */
function findEdges(src: Uint8Array, w: number, h: number): Uint8Array {
  const out = new Uint8Array(src);
  for (let y = 1; y < h - 1; y += 1) {
    for (let x = 1; x < w - 1; x += 1) {
      const i = y * w + x;
      const v = 8 * src[i] - src[i - w - 1] - src[i - w] - src[i - w + 1] - src[i - 1] - src[i + 1] - src[i + w - 1] - src[i + w] - src[i + w + 1];
      out[i] = v < 0 ? 0 : v > 255 ? 255 : v;
    }
  }
  return out;
}

/** Pillow's ImageStat: population mean and stddev over one band, the
 *  (sum2 - sum^2/n)/n form.
 *  https://github.com/python-pillow/Pillow/blob/12.3.0/src/PIL/ImageStat.py#L149-L159 */
function stats(band: Uint8Array): { mean: number; stddev: number } {
  let sum = 0,
    sq = 0;
  for (let i = 0; i < band.length; i += 1) {
    sum += band[i];
    sq += band[i] * band[i];
  }
  const n = band.length,
    mean = sum / n;
  return { mean, stddev: Math.sqrt(Math.max(0, sq / n - mean * mean)) };
}

/** max(r,g,b) - min(r,g,b) per pixel: Pillow's lighter/darker chain.
 *  https://github.com/python-pillow/Pillow/blob/12.3.0/src/libImaging/Chops.c#L88-L95 */
function saturation(im: Rgb): Uint8Array {
  const out = new Uint8Array(im.w * im.h);
  for (let i = 0, p = 0; i < out.length; i += 1, p += 3) {
    const r = im.px[p],
      g = im.px[p + 1],
      b = im.px[p + 2];
    out[i] = Math.max(r, g, b) - Math.min(r, g, b);
  }
  return out;
}

/** |r - b| per pixel: ImageChops.difference on the two outer bands. */
function redBlueDifference(im: Rgb): Uint8Array {
  const out = new Uint8Array(im.w * im.h);
  for (let i = 0, p = 0; i < out.length; i += 1, p += 3) out[i] = Math.abs(im.px[p] - im.px[p + 2]);
  return out;
}

function window(im: Rgb, x0: number, y0: number, size: number): Rgb {
  const px = new Uint8Array(size * size * 3);
  for (let y = 0; y < size; y += 1) px.set(im.px.subarray(((y0 + y) * im.w + x0) * 3, ((y0 + y) * im.w + x0 + size) * 3), y * size * 3);
  return { w: size, h: size, px };
}

/** How much large-scale light/dark SHAPE the window has. Grain scores ~0.
 *
 *  Every edge-energy measure tried here is really a grain meter, and grain is
 *  the thing that makes a call unanswerable: three encodes of a flat noisy sky
 *  differ only in how much grain survived, and "which looks best" then has no
 *  honest answer. Both FIND_EDGES stddev and its downsampled variant ranked
 *  that sky ABOVE a two-tone racing livery whose lettering visibly softens at
 *  every quality step.
 *
 *  Collapsing to 16x16 throws away all texture and leaves only the big regions.
 *  A livery (dark panel against pale lettering) keeps a wide spread; uniform
 *  grain averages to a flat field and scores near zero. That is the distinction
 *  that matters, because shapes are what a person can actually judge. An area
 *  average does the collapse here (Pillow's was lanczos); at 20x either one
 *  leaves only the regions. */
function structure(gray: Uint8Array, w: number, h: number): number {
  const cells = new Uint8Array(256);
  for (let cy = 0; cy < 16; cy += 1) {
    const y0 = Math.floor((cy * h) / 16),
      y1 = Math.max(y0 + 1, Math.floor(((cy + 1) * h) / 16));
    for (let cx = 0; cx < 16; cx += 1) {
      const x0 = Math.floor((cx * w) / 16),
        x1 = Math.max(x0 + 1, Math.floor(((cx + 1) * w) / 16));
      let sum = 0,
        n = 0;
      for (let y = y0; y < y1; y += 1)
        for (let x = x0; x < x1; x += 1) {
          sum += gray[y * w + x];
          n += 1;
        }
      cells[cy * 16 + cx] = Math.round(sum / n);
    }
  }
  return stats(cells).stddev;
}

/** Higher is a better tile: SHAPES for 'detail', colour-EDGY for 'color'. */
function scoreWindow(win: Rgb, intent: Intent): number {
  const gray = toGray(win);
  const detail = stats(findEdges(gray, win.w, win.h)).stddev;
  if (intent === "detail") {
    // Fine detail RANKS (it is what falling quality destroys, and it reliably
    // finds grilles, brickwork and lettering). Structure only GATES. Ranking
    // on structure instead was tried and was worse across the board: it
    // picked big soft out-of-focus panels with one smooth boundary, which
    // have almost no fine detail for quality to take away. The narrow failure
    // being fixed is a crop of pure grain, nothing more.
    if (structure(gray, win.w, win.h) < DETAIL_MIN_STRUCT) return -1e6;
    return detail;
  }
  // 4:2:0 does not damage saturated FLAT areas: halving the resolution of a
  // field of solid red loses nothing. It damages saturated BOUNDARIES, where a
  // hue changes faster than the halved chroma plane can carry.
  //
  // Two wrong cuts of this got shipped to a contact sheet before this one.
  // Ranking by mean saturation picked big flat red panels (nothing to see).
  // Ranking by full-resolution chroma gradient was worse and sneakier: it
  // picked grey speckled STONE, because per-pixel colour noise has enormous
  // chroma gradient. That crop scored a 4.45 ssimulacra2 gap between 4:2:2 and
  // 4:2:0, a real number, measuring damage to noise nobody can see.
  //
  // Windows arrive here already downscaled ~5x by bestCrop's proxy, which is
  // what suppresses the pixel noise; the fix that mattered is the SATURATION
  // GATE below. Grey stone has huge chroma gradient and almost no saturation,
  // so gating on saturation is what tells the two apart.
  const sat = saturation(win);
  if (stats(sat).mean < COLOR_MIN_SAT) return -1e6; // not a colour crop at all, whatever its gradients say
  // Saturation is a GATE, never a multiplier. Multiplying by it (the third wrong
  // cut) ranked a flat orange panel top of the pool: maximum saturation, no
  // boundary, nothing for 4:2:0 to damage. The boundary term has to lead.
  const coarse = stats(findEdges(sat, win.w, win.h)).stddev + stats(findEdges(redBlueDifference(win), win.w, win.h)).stddev;
  return coarse + detail * 0.05;
}

type Crop = { png: string; ppm: string; score: number };

/** Scan candidate windows on a coarse proxy, then cut the winner at native res.
 *
 *  `boxPx` is the NATIVE window edge. It defaults to TILE, which is every axis
 *  that compares encodes of one set of pixels. The resample axis asks for a
 *  larger window because what it compares is the DOWNSCALE, so it needs real
 *  reduction to happen inside the trial rather than a 1:1 cut. */
export function bestCrop(src: Source, intent: Intent, tmp: string, boxPx = TILE, name = "crop"): Crop {
  const proxyPpm = path.join(tmp, `${name}-proxy.ppm`);
  const dims = zenc(["frame", src.file, "--orient", String(src.orient), "--fit", "1400", "--out", proxyPpm])
    .trim()
    .split(/\s+/)
    .map(Number);
  const [W, H] = dims;
  if (W < boxPx || H < boxPx) throw new Error(`source smaller than a ${boxPx}px window: ${W}x${H}`);
  // Score on a downscaled proxy so the scan is cheap, then map the window back.
  const scale = Math.min(1, 1400 / Math.max(W, H));
  const proxy = readPpm(proxyPpm);
  let box = Math.max(8, Math.floor(boxPx * scale));
  if (box > Math.min(proxy.w, proxy.h)) box = Math.min(proxy.w, proxy.h);
  const stride = Math.max(4, Math.floor(box / 3));
  let best: [number, number] | null = null,
    bestS = -1e9;
  for (let y = 0; y + box <= proxy.h; y += stride) {
    for (let x = 0; x + box <= proxy.w; x += stride) {
      const s = scoreWindow(window(proxy, x, y, box), intent);
      if (s > bestS) {
        bestS = s;
        best = [x, y];
      }
    }
  }
  if (bestS <= -1e5 || !best) throw new Error(`no window carries enough colour (mean sat < ${COLOR_MIN_SAT})`);
  // Map proxy coords back to native, clamped so the tile stays inside the frame.
  const nx = Math.min(W - boxPx, Math.max(0, Math.floor(best[0] / scale)));
  const ny = Math.min(H - boxPx, Math.max(0, Math.floor(best[1] / scale)));
  const png = path.join(tmp, `${name}.png`),
    ppm = path.join(tmp, `${name}.ppm`);
  zenc(["frame", src.file, "--orient", String(src.orient), "--crop", String(nx), String(ny), String(boxPx), String(boxPx), "--out", png, "--out", ppm]);
  return { png, ppm, score: bestS };
}

// -------------------------------------------------------------------- encoders

const MOZ_SAMPLE: Record<string, string> = { "444": "1x1", "422": "2x1", "420": "2x2" };
type Kind = "zenc" | "mozjpeg" | "sips";
export type Srcs = { png: string; ppm: string };

/** One encode. `srcs` carries the crop in each form an encoder can read. */
export function encode(kind: Kind, srcs: Srcs, out: string, q: number, chroma = "420"): number {
  let r;
  if (kind === "zenc") r = run([ZENC, srcs.png, out, "-q", String(q), "--yuv", chroma]);
  else if (kind === "mozjpeg") r = run([CJPEG, "-quality", String(q), "-sample", MOZ_SAMPLE[chroma], "-outfile", out, srcs.ppm]);
  else {
    // sips exposes no chroma control at all: it picks its own subsampling per
    // quality. That is a real property of the macOS encoder, not a gap in the
    // harness, and the encoder axis asks what you get for N bytes.
    if (fs.existsSync(out)) fs.unlinkSync(out);
    r = run([SIPS, "-s", "format", "jpeg", "-s", "formatOptions", String(q), srcs.png, "--out", out]);
  }
  if (!fs.existsSync(out) || fs.statSync(out).size === 0) throw new Error(`${kind} q=${q} produced nothing: ${(r.stderr || "").trim().slice(0, 200)}`);
  return fs.statSync(out).size;
}

/** Binary-search the quality knob until the output lands on `target` bytes.
 *  Returns the closest attempt, whether or not it made tolerance; the caller
 *  decides whether to keep it. */
function searchQuality(
  kind: Kind,
  srcs: Srcs,
  tmp: string,
  target: number,
  chroma = "420",
  lo = 5,
  hi = 100,
): { q: number; bytes: number; path: string } | null {
  if (lo > hi) return null;
  if (kind === "zenc") {
    const out = path.join(tmp, "search-zenc.jpg");
    const found = recordAt(JSON.parse(zenc(["jpeg-search", srcs.png, out, String(target), chroma, String(lo), String(hi)])), "zenc jpeg-search output");
    const result = { q: numberAt(found, "q", "zenc jpeg-search output"), bytes: numberAt(found, "bytes", "zenc jpeg-search output") };
    // Keep the same returned filename/lifetime as the other encoder paths.
    const keep = path.join(tmp, `cand-zenc-${result.q}.jpg`);
    fs.copyFileSync(out, keep);
    return { ...result, path: keep };
  }
  const out = path.join(tmp, `search-${kind}.jpg`);
  let best: { q: number; bytes: number; path: string } | null = null;
  const seen = new Set<number>();
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (seen.has(mid)) break;
    const size = encode(kind, srcs, out, mid, chroma);
    seen.add(mid);
    const keep = path.join(tmp, `cand-${kind}-${mid}.jpg`);
    fs.copyFileSync(out, keep);
    if (best === null || Math.abs(size - target) < Math.abs(best.bytes - target)) best = { q: mid, bytes: size, path: keep };
    if (size > target) hi = mid - 1;
    else if (size < target) lo = mid + 1;
    else break;
  }
  return best;
}

// --------------------------------------------------------------------- metrics

const toPng = (jpg: string, png: string): string => {
  zenc(["frame", jpg, "--out", png]);
  return png;
};
// Both from photo-metrics since 2026-10-31, and the published numbers MOVED
// with it: on these 320px native-resolution crops fast-ssim2 sits up to 0.21
// from libjxl's ssimulacra2 (quality axis, 264 pairs; 221 change at 2 dp),
// where 1080px downscales sit within 0.002. butteraugli stayed within 0.00002.
// Rerun with --merge on quality, encoder, tradeoff and resample, the set kept
// every rung, crop and best-option flag, and 34 of 55 shipped s2 figures moved,
// by 0.13 at most. Before the switch, libjxl reproduced the committed quality
// (24 of 24) and encoder (16 of 16) numbers exactly, so the scorer is the move.
// The format axis, scored both ways on the same decodes (264 pairs, worst s2 gap
// 0.12), picked the same winner on 43 of 43 pool calls by each metric. Its
// regeneration also landed #1393's exact AVIF and AV2 decodes, which this axis
// had waited on: AV2 rose about 1 point on identical bytes, and that, not the
// scorer, flipped 9 of 40 calls' s2 winner.
export const ssim2 = (ref: string, test: string): number => Number(photoMetrics(ref, test).s2.toFixed(2));
export const butter = (ref: string, test: string): number => Number(photoMetrics(ref, test).ba.toFixed(3));
function measure(refPng: string, jpg: string, tmp: string): [number, number] {
  const png = toPng(jpg, path.join(tmp, `${path.parse(jpg).name}-dec.png`));
  return [ssim2(refPng, png), butter(refPng, png)];
}

// ------------------------------------------------------------- trial builders

/** Tag each metric's favourite and say whether the two of them split. */
function markWinners(options: Scored[]): boolean {
  const bestS2 = Math.max(...options.map((o) => o.s2));
  const bestBu = Math.min(...options.map((o) => o.butter)); // butteraugli: lower is better
  for (const o of options) {
    o.s2best = o.s2 === bestS2;
    o.butterbest = o.butter === bestBu;
  }
  return options.find((o) => o.s2best) !== options.find((o) => o.butterbest);
}

type Built = [Trial, null] | [null, string];

/** Encode the ladder, then pick three rungs spread far enough apart to SEE. */
function buildQuality(cropId: string, srcs: Srcs, refPng: string, tmp: string): Built {
  const rungs = QUALITY_LADDER.map((q) => {
    const p = path.join(tmp, `q${q}.jpg`);
    const size = encode("zenc", srcs, p, q, "420");
    return { q, bytes: size, s2: ssim2(refPng, toPng(p, path.join(tmp, `q${q}.png`))), path: p };
  });
  const top = rungs.reduce((a, b) => (b.s2 > a.s2 ? b : a));
  const pick = (gap: number) => rungs.reduce((a, b) => (Math.abs(top.s2 - b.s2 - gap) < Math.abs(top.s2 - a.s2 - gap) ? b : a));
  const chosen: typeof rungs = [];
  for (const r of [pick(QUALITY_LOW_GAP), pick(QUALITY_MID_GAP), top]) if (!chosen.some((c) => c.q === r.q)) chosen.push(r);
  if (chosen.length < 3) return [null, "ladder collapsed: fewer than 3 distinct rungs"];
  const spread = chosen[chosen.length - 1].s2 - chosen[0].s2;
  if (spread < QUALITY_MIN_SPREAD) return [null, `spread only ${spread.toFixed(1)} s2 (want ${QUALITY_MIN_SPREAD})`];
  const options: Scored[] = chosen.map((r) => {
    const [s2, bu] = measure(refPng, r.path, tmp);
    return { label: `quality ${r.q}`, bytes: r.bytes, s2, butter: bu, q: r.q, path: r.path };
  });
  return [{ axis: "quality", crop: cropId, options, disagree: markWinners(options), spread: Number(spread.toFixed(1)) }, null];
}

/** One byte budget, three encoders, each searched onto it. This is the fix. */
function buildEncoder(cropId: string, srcs: Srcs, refPng: string, tmp: string): Built {
  // The budget is whatever zenc spends at a middling quality: a real-world
  // web-export size for this crop rather than a number picked out of the air.
  const target = encode("zenc", srcs, path.join(tmp, "budget-probe.jpg"), 72, "420");
  let options: Scored[] = [];
  const rejected: string[] = [];
  for (const kind of ["zenc", "mozjpeg", "sips"] as Kind[]) {
    let got;
    try {
      got = searchQuality(kind, srcs, tmp, target, "420");
    } catch (e) {
      rejected.push(`${kind}: ${e instanceof Error ? e.message : String(e)}`);
      continue;
    } // report, don't crash the run
    if (got === null) {
      rejected.push(`${kind}: search found nothing`);
      continue;
    }
    const drift = Math.abs(got.bytes - target) / target;
    if (drift > BUDGET_TOL) {
      rejected.push(`${kind}: closest was ${got.bytes}B, ${(drift * 100).toFixed(1)}% off budget`);
      continue;
    }
    const [s2, bu] = measure(refPng, got.path, tmp);
    options.push({ label: kind, bytes: got.bytes, s2, butter: bu, q: got.q, path: got.path });
  }
  if (options.length < 2) return [null, `only ${options.length} encoder(s) hit the budget; ${JSON.stringify(rejected)}`];
  // Three tiles is the widest the UI lays out, so keep the most separated set:
  // the s2 winner, the s2 loser, and whichever middle option sits furthest from
  // both, which is what makes the call readable instead of a three-way tie.
  options.sort((a, b) => a.s2 - b.s2);
  if (options.length > 3) {
    const lo = options[0],
      hi = options[options.length - 1];
    const mid = options.slice(1, -1).reduce((a, b) => {
      const d = (o: Scored) => Math.min(Math.abs(o.s2 - lo.s2), Math.abs(o.s2 - hi.s2));
      return d(b) > d(a) ? b : a;
    });
    options = [lo, mid, hi];
  }
  const spread = options[options.length - 1].s2 - options[0].s2;
  if (spread < ENCODER_MIN_SPREAD) return [null, `encoders within ${spread.toFixed(1)} s2 at equal bytes: nothing to see`];
  const budgetDrift = Math.max(...options.map((o) => Math.abs(o.bytes - target))) / target;
  return [
    {
      axis: "encoder",
      crop: cropId,
      options,
      disagree: markWinners(options),
      spread: Number(spread.toFixed(1)),
      budget: target,
      budget_drift: Number((budgetDrift * 100).toFixed(2)),
      rejected,
    },
    null,
  ];
}

/** Same quality setting, full colour vs halved. Bytes differ: that IS the axis. */
function buildChroma(cropId: string, srcs: Srcs, refPng: string, tmp: string): Built {
  const Q = 80;
  const out: Scored[] = [];
  for (const [chroma, label] of [
    ["422", "4:2:2 · full source color"],
    ["420", "4:2:0 · color halved"],
  ]) {
    const p = path.join(tmp, `chroma-${chroma}.jpg`);
    const size = encode("zenc", srcs, p, Q, chroma);
    const [s2, bu] = measure(refPng, p, tmp);
    out.push({ label, bytes: size, s2, butter: bu, q: Q, chroma, path: p });
  }
  const penalty = out[1].butter - out[0].butter;
  if (penalty < CHROMA_MIN_BUTTER) return [null, `4:2:0 only costs ${penalty.toFixed(3)} butteraugli: invisible, skip it`];
  const spread = Math.abs(out[0].s2 - out[1].s2);
  if (spread < CHROMA_MIN_S2) return [null, `4:2:0 costs only ${spread.toFixed(2)} s2: the colour tell is not visible`];
  return [
    { axis: "chroma", crop: cropId, options: out, disagree: markWinners(out), penalty: Number(penalty.toFixed(3)), spread: Number(spread.toFixed(2)) },
    null,
  ];
}

/** Equal bytes, forced trade: 4:2:0 buys sharpness with the colour budget. */
function buildTradeoff(cropId: string, srcs: Srcs, refPng: string, tmp: string): Built {
  const Q422 = 80;
  const p422 = path.join(tmp, "trade-422.jpg");
  const target = encode("zenc", srcs, p422, Q422, "422");
  const got = searchQuality("zenc", srcs, tmp, target, "420");
  if (got === null) return [null, "no 4:2:0 quality hits the 4:2:2 budget"];
  const drift = Math.abs(got.bytes - target) / target;
  if (drift > BUDGET_TOL) return [null, `4:2:0 closest was ${got.bytes}B vs ${target}B (${(drift * 100).toFixed(1)}% off)`];
  const options: Scored[] = [];
  for (const [p, label, q, chroma, size] of [
    [got.path, "4:2:0 · sharper, color halved", got.q, "420", got.bytes],
    [p422, "4:2:2 · full source color, softer", Q422, "422", target],
  ] as [string, string, number, string, number][]) {
    const [s2, bu] = measure(refPng, p, tmp);
    options.push({ label, bytes: size, s2, butter: bu, q, chroma, path: p });
  }
  const disagree = markWinners(options);
  const budgetDrift = Math.abs(options[0].bytes - options[1].bytes) / target;
  return [
    {
      axis: "tradeoff",
      crop: cropId,
      options,
      disagree,
      budget: target,
      budget_drift: Number((budgetDrift * 100).toFixed(2)),
      // how hard the two sides pull apart: the colour cost of 4:2:0 against the
      // sharpness it bought. A trade nobody can feel ranks last.
      penalty: Number(Math.abs(options[0].butter - options[1].butter).toFixed(3)),
    },
    null,
  ];
}

// The reduction the trial reproduces. The pipeline takes a ~1333px short edge to
// a 600px square, so ~2.2x; 3x here keeps the tile peepable while staying in the
// regime the site actually runs in. A 1:1 comparison would test nothing, since
// the whole difference between these two candidates IS the downscale.
const RESAMPLE_REDUCTION = 3;
// Two candidates that are meant to differ MUST separate by this much for the
// trial to ship. Below it, nobody can call the tile and the honest answer is that
// the difference does not survive at display size.
const RESAMPLE_MIN_SPREAD = 8.0;

// sRGB's transfer curve, decoded: 8-bit code value to linear light (IEC 61966-2-1).
const SRGB_TO_LINEAR = Float64Array.from({ length: 256 }, (_, i) => {
  const c = i / 255;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
});
/** Mean linear-light luminance (Rec. 709 weights) of a P6 PPM. */
function meanLight(ppm: string): number {
  const { w, h, px } = readPpm(ppm);
  let sum = 0;
  for (let i = 0; i < px.length; i += 3) sum += 0.2126 * SRGB_TO_LINEAR[px[i]] + 0.7152 * SRGB_TO_LINEAR[px[i + 1]] + 0.0722 * SRGB_TO_LINEAR[px[i + 2]];
  return sum / (w * h);
}

/** sips against the linear-light kernel, at one byte budget.
 *
 *  NOT scored against a reference, and that is the design rather than a
 *  shortcut. Every other axis compares encodes of ONE set of pixels, so the
 *  native crop is a legitimate reference and ssimulacra2 measures encode damage.
 *  Here the candidates are different downscales of a larger region, so there is
 *  no common-size truth to score against, and manufacturing one means choosing a
 *  downscaler, which is choosing the winner. That mistake cost this repository
 *  two wrong conclusions before the probe in resample-probe.ts replaced
 *  reference-similarity with analytically-known answers.
 *
 *  So the number here is the two candidates against EACH OTHER. That is the
 *  question the page exists to answer: whether a person looking at two tiles
 *  can tell them apart at all.
 *
 *  Each tile does get one per-tile number with a known answer: LIGHT KEPT, its
 *  decoded mean linear luminance over the source window's. Averaging in light
 *  conserves that mean exactly, at any reduction, so a correct downscale reads
 *  100% before the encoder rounds it, and the light averaging sRGB numbers
 *  throws away shows up as the shortfall. It needs no common-size reference,
 *  only the window both tiles came from. The TILE-sized crop the main loop cut is unused;
 *  this re-cuts a RESAMPLE_REDUCTION x larger window from the same source,
 *  because a downscale needs something to reduce. */
function buildResample(src: Source, tmp: string): Built {
  const big = bestCrop(src, "detail", tmp, TILE * RESAMPLE_REDUCTION, "resample-src");
  const made: Record<string, string> = {};
  for (const label of ["sips", "zenc"]) {
    const out = path.join(tmp, `resample-${label}.png`);
    // sips: the shipping chain resized the short edge, then centre-cropped. The
    // window is already square, so this is the resize alone.
    if (label === "sips") run([SIPS, "-Z", String(TILE), big.png, "--out", out]);
    else run([ZENC, "square", big.png, "--size", String(TILE), "--out", out, "--filter", "box"]);
    if (!fs.existsSync(out)) return [null, `${label} produced no output`];
    made[label] = out;
  }
  // One byte budget, both searched onto it, so the tile is not secretly a
  // quality comparison. Same discipline the encoder axis uses.
  const target = encode("zenc", { png: made.sips, ppm: made.sips }, path.join(tmp, "resample-budget.jpg"), 72, "420");
  const srcLight = meanLight(big.ppm);
  const options: Option[] = [];
  const rejected: string[] = [];
  for (const [label, png] of Object.entries(made)) {
    // A SUBDIRECTORY PER CANDIDATE, and it is load-bearing. searchQuality names
    // its output by encoder `kind`, and both candidates here are zenc, so a
    // shared tmp makes them write to the same cand-zenc-<q>.jpg. When the two
    // geometries happen to settle on the same quality the second silently
    // overwrites the first, both options point at one file, and the spread
    // reads exactly 0.0, which looks like "these are indistinguishable" and is
    // really "these are the same file". Two of seven crops reported that
    // before the split.
    const sub = path.join(tmp, `rs-${label}`);
    fs.mkdirSync(sub, { recursive: true });
    const got = searchQuality("zenc", { png, ppm: png }, sub, target, "420");
    if (got === null) {
      rejected.push(`${label}: search found nothing`);
      continue;
    }
    const drift = Math.abs(got.bytes - target) / target;
    if (drift > BUDGET_TOL) {
      rejected.push(`${label}: closest was ${got.bytes}B, ${(drift * 100).toFixed(1)}% off budget`);
      continue;
    }
    const dec = path.join(sub, "decoded.ppm");
    zenc(["frame", got.path, "--out", dec]);
    const light = Number(((100 * meanLight(dec)) / srcLight).toFixed(1));
    options.push({ label, bytes: got.bytes, q: got.q, path: got.path, s2: null, butter: null, light });
  }
  if (options.length !== 2) return [null, `only ${options.length} geometry hit the budget; ${JSON.stringify(rejected)}`];
  // The legibility gate: how far apart the two DECODED tiles are. A reference
  // is deliberately absent, so this is ssimulacra2 run candidate against
  // candidate, which is symmetric and needs no truth.
  const spread = 100.0 - ssim2(toPng(options[0].path, path.join(tmp, "resample-a-dec.png")), toPng(options[1].path, path.join(tmp, "resample-b-dec.png")));
  if (spread < RESAMPLE_MIN_SPREAD)
    return [null, `the two geometries differ by only ${spread.toFixed(1)} at this budget (want ${RESAMPLE_MIN_SPREAD}); nobody could call this tile`];
  return [{ axis: "resample", crop: src.stem, options, spread: Number(spread.toFixed(1)), disagree: false, budget: target }, null];
}

// ------------------------------------------------------------------ format axis
//
// JPEG XL against AVIF at one byte budget, and AV2 on the same budget since
// 2026-10-14. Three decisions carry the axis, and one exclusion:
//
//   0. NO WEBP. It was the third format until 2026-09-27 and came last on all
//      14 calls it entered, 5-6 s2 behind AVIF even with its best flags, so it
//      made every call easy without teaching anything. The page says so in one
//      sentence instead of spending tiles on it.
//
//   1. THE BUDGET IS ANCHORED ON THE COARSEST KNOB. avifenc's -q is an integer
//      over ~64 quantizer steps, so on a 320px tile consecutive values move the
//      file 3-6% and AVIF often cannot land inside BUDGET_TOL of an arbitrary
//      number. cjxl's distance is continuous. So AVIF is encoded first and its
//      ACTUAL output size becomes the budget JXL is searched onto, which it can
//      hit to well under 1%. AV2 is searched onto it too, on its own 0..255
//      quantizer rather than libavif's -q, which moves an AV2 file up to 40% a
//      step (/garage/av2).
//   2. FOUR TIERS, each budget taken from what this site ships rather than
//      picked. The ranking between these formats depends on bitrate (AVIF's
//      reputation is built low, JXL's high), so one budget would teach whichever
//      half of that the budget happened to favour.
//        low-tier:  the shipped 600px AVIF tier's median bits per pixel, spent
//                   on this crop. AVIF is searched onto it.
//        avif-tier: avifenc at the photo pipeline's own flags, -q 63. The AVIF
//                   tile IS the shipping encode, no search at all.
//        jpeg-tier: what zenc spends at q84, the shipping JPEG fallback. AVIF
//                   is then searched onto that.
//        repack:    JXL's home ground. You start from the shipping JPEG, as
//                   most of the web must: JXL repacks it losslessly, AVIF has
//                   to decode it and encode again. AVIF is searched onto the
//                   repack's size. Scored against the ORIGINAL crop, so the
//                   JPEG's own damage counts against both.
//   3. EACH FORMAT AT A SERIOUS SETTING, NOT A DEFAULT. AVIF gets the shipping
//      flags (10-bit, speed 2, 4:4:4). JXL gets effort 9 with decoder smoothing off (JXL_ARGS
//      says why), effort 9 being near the top of cjxl's range the way speed
//      2 is near the top of aom's. Effort 7 (cjxl's default) was measured
//      first and scored 0.0-4.5 s2 lower at equal bytes; holding JXL at its
//      default against AVIF at its slow preset would decide the call by preset.
//      Defaults on both would compare two speed presets and call it a format
//      comparison. AV2 gets the best setup /garage/av2 measured, AV2_ARGS.
//
// WHY AV2 IS HERE. The question the axis asks is which format to ship, and
// AV2 is the codec AVIF's AV1 is turning into. Putting it on the same budgets,
// crops and metrics as the other two answers three questions at once: where
// AV2 improves on AV1, where it lands against JPEG XL, and whether any tier
// is a different format's ground. No browser decodes AV2, so its tile ships
// as the raw file and the page decodes it with the AVM WebAssembly build
// /garage/av2 already ships, never through an <img> (gotcha 7: an AV2 file
// typed image/avif draws broken and its fallback never loads).
//
// One caveat the page must carry: both metrics come from the JPEG XL project,
// and cjxl's distance IS a butteraugli target. Scoring JXL with butteraugli is
// grading it against its own answer key. ssimulacra2 is less directly coupled,
// and the tiles, not the numbers, are what the visitor judges.

export type Fmt = "jxl" | "avif" | "av2";
// AV2's file is an AVIF container whose image item is av02, so it keeps the
// .avif name libavif gives it. The page tells the two apart by label.
const FMT_EXT: Record<Fmt, string> = { jxl: "jxl", avif: "avif", av2: "avif" };
const FMT_NAME: Record<Fmt, string> = { jxl: "JPEG XL", avif: "AVIF", av2: "AV2" };
// Each tier names the SHIPPING encode its budget is read off. "avif" means the
// AVIF tile is that encode itself; "zenc" means AVIF is searched onto what zenc
// spends at that quality and chroma.
export const ANCHORED_TIERS = ["avif-tier", "jpeg-tier"] as const;
export const FORMAT_TIER_ANCHOR = {
  "avif-tier": { enc: "avif", q: 63 }, // add-photos.sh's AVIF tiers
  "jpeg-tier": { enc: "zenc", q: 84, chroma: "420" }, // add-photos.sh's JPEG fallback
} as const satisfies Record<(typeof ANCHORED_TIERS)[number], { enc: string; q: number; chroma?: string }>;
// FORMAT_TIER_ANCHOR holds only the two tiers read off a shipping ENCODE,
// because codec-knob-probe.ts tunes flags on exactly those budgets and its
// recorded tables are over them. The axis builds these four.
const FORMAT_TIERS = ["low-tier", "avif-tier", "jpeg-tier", "repack"] as const;
type FormatTier = (typeof FORMAT_TIERS)[number];
// Median bits per pixel of the shipped 600px AVIF tiles in public/i, 255 Fuji
// frames on 2026-10-07 (mean 0.70). A whole-frame average spent on the
// densest window in the frame squeezes both formats hard, which is the
// regime AVIF's reputation was built in.
const LOW_TIER_BPP = 0.66;
// Higher tiers were MEASURED and left out:
//   zenc q94, 2026-09-26: all three formats (WebP was still in the race) land
//     within 1.8-3.4 s2 on every crop (s2 86-92). Near transparency they converge.
//   zenc q100 4:2:2, the /images/full companion, 2026-10-07 over 16 crops
//     (5.8 bpp): JXL minus AVIF ran -0.7 to +0.1 s2, both formats at s2 95-96.
//     Nobody can call that tile, and the reputation that JXL wins up there is
//     at best a tie on these photos.
// Per-tier flags were measured the same day (train / holdout, 8 crops each)
// and changed nothing: JXL_ARGS beat plain effort 9 at every tier, by the
// most at 0.45 bpp (+1.3 / +1.8 s2), --resampling=2 lost 8-11 s2 wherever it
// was tried, and AVIF's 4:4:4 beat 4:2:0 at every tier (+0.2 to +0.9). Each
// format's best flags are the same at every budget, so "each format where it
// is strong" is a matter of BUDGET and STARTING POINT, which the tiers vary.
// Generation loss (decode, re-encode at one setting, 30 times) was measured as
// a possible JXL showcase, 2026-10-07, 16 crops, and dropped. Mean s2 after 30
// saves at -q 63 / -q 80 budgets: AVIF 69.2 / 81.4, JXL_ARGS 49.7 / 65.1,
// cjxl's default effort 7 60.6 / 78.1. AVIF holds best, and JXL's own effort
// choice moves it 11-13 points, so a call would teach a preset as much as a
// format. The bytes drift too: by save 30 JXL files run up to 38% smaller
// than at save 1, AVIF's at most 8%, so equal bytes do not survive the chain.
// Knob ranges, and whether a HIGHER knob means MORE bytes. Continuous knobs get
// a fixed number of bisection steps; the integer one stops when it runs out.
const FMT_KNOB: Record<Fmt, { lo: number; hi: number; up: boolean; int: boolean }> = {
  jxl: { lo: 0.1, hi: 15, up: false, int: false }, // butteraugli distance: smaller is bigger
  avif: { lo: 0, hi: 100, up: true, int: true },
  av2: { lo: 0, hi: 255, up: true, int: true }, // 255 - AV2's qp, so bytes rise with it
};

// cjxl's flags beyond the distance, for the format axis. Effort 9 with the
// decoder's two smoothing filters OFF (gaborish, and the edge-preserving filter):
// the one knob codec-knob-probe.ts found that holds on BOTH metrics and on the
// holdout, +0.40 / +0.64 s2 over plain effort 9 at matched bytes with
// butteraugli flat (+0.04 / +0.06). It removes filtering rather than adding
// any, which fits the rule that nothing here synthesizes content. The probe's
// full table is in its header.
export const JXL_ARGS = ["-e", "9", "--gaborish=0", "--epf=0"];

// avifenc's flags beyond the quality: the photo pipeline's own (add-photos.sh),
// so the AVIF tile is a shipping encode. codec-knob-probe.ts varies these.
export const AVIF_ARGS = ["-d", "10", "--speed", "2", "--yuv", "444"];

// AV2's flags beyond its quantizer: the best setup /garage/av2 measured, all
// of it from that page's probes (codec-knob-probe.ts --codec avm and
// av2-tile-probe.ts), none tuned here.
//   speed 3   beat speed 6 on all 32 crop calls and closed about a third of
//             AV2's gap to the shipped AVIF there, at 41x the AVIF's encode
//             time. cpu-used 1 ran past 8 minutes on one frame.
//   sb-size   128, pinned, because at 320px AVM picks 64 on its own and a real
//             600px tile gets 128; 64 cost 1.31 and 1.38 s2 on two tiles.
//   qmseg     per-segment quantization matrices at level 12, the one tuned-build
//             patch that paid: +0.14 s2 on the holdout crops, +0.12 on the 38
//             tiles. It is syntax AV1 doesn't have, so it is the setting that
//             asks what AV2 adds rather than what its encoder inherited.
//   tune      left at libavif's ssim. psnr doubled butteraugli wins and cost
//             about half a point of ssimulacra2; neither is a still-image
//             tune, which AVM doesn't have yet.
//   tool-unlock=6  TCQ and the IST/CCTX transform search, two AV2 additions
//             that speed 2 and speed 3 switch off (av2-tone patch 0007).
//             Together +0.99 s2 over plain speed 6 on 20 held-out tier tiles,
//             tier-weighted, and 19 of 20 butteraugli wins (av2-tile-probe.ts,
//             2026-10-16). About 4x the encode time at speed 3.
//             On the densest 320px window of 8 other photos at -q 50/63/80
//             (24 pairs, speed 6, exact decodes, 2026-10-17): -0.47 to +0.38
//             s2 against the AVIF, 8 to 18 wins.
// Measured at speed 6. Speed 3 with qmseg and tool-unlock is this axis's first
// run of them together, so its numbers are the record, not a re-run of the
// probes'.
export const AV2_ARGS = [
  "-c",
  "avm",
  "-d",
  "10",
  "--speed",
  "3",
  "--yuv",
  "444",
  "-a",
  "sb-size=128",
  "-a",
  "enable-qm=1",
  "-a",
  "qm-curve=1",
  "-a",
  "qmseg=1",
  "-a",
  "qmseg-level=12",
  "-a",
  "tool-unlock=6",
];

export function encodeFmt(fmt: Fmt, png: string, out: string, knob: number, jxlArgs: string[] = JXL_ARGS, avifArgs: string[] = AVIF_ARGS): number {
  if (fs.existsSync(out)) fs.unlinkSync(out);
  let r;
  if (fmt === "jxl") r = run([onPath(CJXL, "cjxl"), png, out, "-d", knob.toFixed(4), ...jxlArgs, "--quiet"]);
  // AV2's quantizer through `-a qp=`, which overrides -q. -q stays at 50 so
  // libavif never reads the request as lossless (codec-knob-probe.ts, AVM).
  else if (fmt === "av2")
    r = run([
      AVIFENC_AV2,
      "-q",
      "50",
      "-a",
      `qp=${255 - Math.round(knob)}`,
      ...AV2_ARGS,
      "--jobs",
      "4",
      "--ignore-icc",
      "--ignore-exif",
      "--ignore-xmp",
      png,
      out,
    ]);
  // --jobs is pinned to the pipeline's 4, because it changes AVIF output bytes
  // (gotcha 43), so this tile is byte-identical to a shipping encode at that -q.
  else
    r = run([
      onPath(AVIFENC, "avifenc"),
      "-q",
      String(Math.round(knob)),
      ...avifArgs,
      "--jobs",
      "4",
      "--ignore-icc",
      "--ignore-exif",
      "--ignore-xmp",
      png,
      out,
    ]);
  if (!fs.existsSync(out) || fs.statSync(out).size === 0) throw new Error(`${fmt} knob=${knob} produced nothing: ${(r.stderr || "").trim().slice(0, 200)}`);
  return fs.statSync(out).size;
}

/** A 10-bit AVIF (AV1 or AV2) as the 8-bit PNG a screen shows: each sample
 *  converted once and rounded. NOT `avifdec -d 8`, which truncates the 10-bit
 *  YUV to 8 bits before converting (its libyuv path), so every output sample
 *  lands up to 3 levels low, 0.4 to 0.5 low on average, off on about 55% of
 *  samples. Measured 2026-10-17 against an exact conversion of the file's own
 *  YUV planes: `-d 8` scored 1.36 ssimulacra2 under the exact decode on one
 *  600px tile, and 0 to 1.8 under it across the 11 /garage/av2 samples, for
 *  AV1 and AV2 alike. `-d 16` is exact, and `zenc frame` rounds it to 8 bits
 *  with zero samples off. djxl's 8-bit output already rounds, so before this
 *  every AVIF and AV2 score here was handicapped against JPEG XL's.
 *  Checked by: contract-avif-scores-decode-exactly. */
export function avifToPng8(avifdec: string, file: string, png: string): string {
  const wide = `${png}.16.png`;
  const r = run([avifdec, "-d", "16", file, wide]);
  if (!fs.existsSync(wide)) throw new Error(`${path.basename(avifdec)} ${path.basename(file)} failed: ${(r.stderr || r.stdout || "").trim().slice(0, 200)}`);
  zenc(["frame", wide, "--out", png]);
  fs.rmSync(wide);
  return png;
}

/** Decode with the format's reference decoder to an 8-bit PNG, rounded the
 *  way a screen shows it, since the metrics compare against an 8-bit reference. */
export function decodeFmt(fmt: Fmt, file: string, png: string): string {
  if (fmt !== "jxl") return avifToPng8(fmt === "av2" ? AVIFDEC_AV2 : onPath(AVIFDEC, "avifdec"), file, png);
  const r = run([onPath(DJXL, "djxl"), file, png, "--bits_per_sample=8", "--quiet"]);
  if (!fs.existsSync(png)) throw new Error(`${fmt} decode failed: ${(r.stderr || r.stdout || "").trim().slice(0, 200)}`);
  return png;
}

/** Bisect one format's knob onto `target` bytes; returns the closest attempt. */
export function searchFmt(fmt: Fmt, png: string, tmp: string, target: number, jxlArgs: string[] = JXL_ARGS, avifArgs: string[] = AVIF_ARGS): Got {
  const k = FMT_KNOB[fmt];
  let lo = k.lo,
    hi = k.hi,
    best: Got | null = null;
  const tried: Got[] = [];
  for (let step = 0; step < 18; step += 1) {
    const mid = k.int ? Math.floor((lo + hi) / 2) : (lo + hi) / 2;
    const out = path.join(tmp, `fmt-${fmt}-${step}.${FMT_EXT[fmt]}`);
    const size = encodeFmt(fmt, png, out, mid, jxlArgs, avifArgs);
    tried.push({ knob: mid, bytes: size, path: out });
    if (best === null || Math.abs(size - target) < Math.abs(best.bytes - target)) best = { knob: mid, bytes: size, path: out, tried };
    if (size === target || Math.abs(size - target) / target < 0.002) break;
    const tooBig = size > target;
    // move toward fewer bytes if too big: lower knob when up, higher when not
    if (tooBig === k.up) hi = k.int ? mid - 1 : mid;
    else lo = k.int ? mid + 1 : mid;
    if (k.int && lo > hi) break;
  }
  // the loop's first step always records an encode
  if (best === null) throw new Error(`${fmt} search toward ${target} B ran no encodes`);
  return best;
}

// The page reads a format option's format off its label's first word, so an
// AV2 label must start "AV2 " and nothing else may (the contract
// pixel-peeper-av2-tiles-are-av02 holds the files to it).
const knobLabel = (fmt: Fmt, knob: number): string =>
  fmt === "jxl" ? `JPEG XL · distance ${knob.toFixed(2)}` : fmt === "av2" ? `AV2 · qp ${255 - Math.round(knob)}` : `AVIF · q${Math.round(knob)}`;

/** Each format's LOSSLESS size for the crop. Not a call, since identical
 *  pixels make no eye test, but it is the one place the gap is large (JXL ran
 *  53-79% of AVIF's bytes over 16 crops, 2026-10-07), so the page states it
 *  as a number beside the call. AVIF and AV2 lossless are 8-bit RGB through
 *  the identity matrix, which is what avifenc -l writes. AV2's ran 29% larger
 *  than AV1's on the same 16 crops (/garage/av2), against AOM listing better
 *  lossless coding among AV2's tools, so the page shows that number too. */
function losslessBytes(png: string, tmp: string): { jxl: number; avif: number; av2: number } {
  const jxl = path.join(tmp, "lossless.jxl"),
    avif = path.join(tmp, "lossless.avif"),
    av2 = path.join(tmp, "lossless-av2.avif");
  const quiet = ["--jobs", "4", "--ignore-icc", "--ignore-exif", "--ignore-xmp"];
  run([onPath(CJXL, "cjxl"), png, jxl, "-d", "0", "-e", "9", "--quiet"]);
  run([onPath(AVIFENC, "avifenc"), "-l", "-d", "8", "--speed", "2", ...quiet, png, avif]);
  run([AVIFENC_AV2, "-c", "avm", "-l", "-d", "8", "--speed", "3", ...quiet, png, av2]);
  for (const f of [jxl, avif, av2]) if (!fs.existsSync(f)) throw new Error(`lossless encode wrote no ${path.basename(f)}`);
  return { jxl: fs.statSync(jxl).size, avif: fs.statSync(avif).size, av2: fs.statSync(av2).size };
}

// Every format tier this run SCORED, before the legibility gate or the ranking
// drops any. The calls a player sees are chosen for being easy to tell apart,
// which favours whichever format loses biggest, so a tally over the shipped
// calls would describe the gate as much as the formats. This pool is what the
// page's "where each format wins" table and the run's summary are built from.
// `between` marks a score read off the two encodes that straddle the budget
// (see straddle), when no single encode landed inside BUDGET_TOL.
type PoolFmt = { bytes: number; s2: number; bu: number; between?: [number, number] };
type PoolRow = { crop: string; tier: FormatTier; budget: number; bpp: number } & Partial<Record<Fmt, PoolFmt>>;
const formatPool: PoolRow[] = [];

function buildFormat(cropId: string, srcs: Srcs, refPng: string, tmp: string): Built[] {
  const lossless = losslessBytes(srcs.png, tmp);
  return FORMAT_TIERS.map((tier): Built => {
    try {
      const built = buildFormatTier(tier, cropId, srcs, refPng, tmp);
      if (built[0]) built[0].lossless = lossless;
      return built;
    } catch (e) {
      return [null, `${tier}: ${e instanceof Error ? e.message : String(e)}`];
    } // one tier failing keeps the others
  });
}

// `tried` is every encode searchFmt made on the way, for straddle.
type Got = { knob: number; bytes: number; path: string; tried?: Got[] };

/** A format's score AT the budget, from the two encodes that straddle it,
 *  interpolated in bytes: the method /garage/av2's probes use. It is for the
 *  pool only. A tile in a call is a real file, so it still has to land inside
 *  BUDGET_TOL. Before this, an AV2 encode that couldn't land inside 2% (its
 *  qp moves an 8 KB file more than that a step) left its pool row without AV2:
 *  7 of 43 rows on 2026-10-14, 6 of them at the tight tier, the one tier AV2
 *  led, so the pool's AV2 average described the miss as much as the codec. */
function straddle(fmt: Fmt, g: Got, target: number, refPng: string, sub: string): PoolFmt | null {
  const under = (g.tried ?? []).filter((t) => t.bytes <= target).sort((a, b) => b.bytes - a.bytes)[0];
  const over = (g.tried ?? []).filter((t) => t.bytes > target).sort((a, b) => a.bytes - b.bytes)[0];
  if (!under || !over) return null;
  const at = (t: Got, n: string) => {
    const dec = decodeFmt(fmt, t.path, path.join(sub, `${fmt}-${n}-dec.png`));
    return [ssim2(refPng, dec), butter(refPng, dec)];
  };
  const [s0, b0] = at(under, "under"),
    [s1, b1] = at(over, "over");
  const f = (target - under.bytes) / (over.bytes - under.bytes);
  return { bytes: target, s2: Number((s0 + f * (s1 - s0)).toFixed(2)), bu: Number((b0 + f * (b1 - b0)).toFixed(3)), between: [under.bytes, over.bytes] };
}

/** The repack tier's two files. JXL's is the shipping JPEG repacked
 *  losslessly (cjxl --lossless_jpeg=1, which is the default for a JPEG input,
 *  spelled out), without the reconstruction box: a browser decodes pixels and
 *  never needs the original JPEG bytes back, so the box is overhead, and
 *  codec-knob-probe measured dropping it at +0.37 s2 at matched bytes. AVIF
 *  and AV2 get what any re-encoder gets, the JPEG's decoded pixels. */
function repackSet(srcs: Srcs, sub: string): [Fmt, Got][] {
  const jpg = path.join(sub, "have.jpg");
  encode("zenc", srcs, jpg, 84, "420");
  const jxl = path.join(sub, "repack.jxl");
  const r = run([onPath(CJXL, "cjxl"), jpg, jxl, "--lossless_jpeg=1", "-e", "9", "--allow_jpeg_reconstruction=0", "--quiet"]);
  if (!fs.existsSync(jxl)) throw new Error(`cjxl repack failed: ${(r.stderr || "").trim().slice(0, 200)}`);
  const pixels = toPng(jpg, path.join(sub, "have-dec.png"));
  const target = fs.statSync(jxl).size;
  return [
    ["jxl", { knob: 0, bytes: target, path: jxl }],
    ["avif", searchFmt("avif", pixels, sub, target)],
    ["av2", searchFmt("av2", pixels, sub, target)],
  ];
}

function buildFormatTier(tier: FormatTier, cropId: string, srcs: Srcs, refPng: string, tmp: string): Built {
  {
    const sub = path.join(tmp, tier);
    fs.mkdirSync(sub, { recursive: true });
    let got: [Fmt, Got][];
    if (tier === "repack") {
      got = repackSet(srcs, sub); // here the JXL file sets the budget, since its size is fixed
    } else {
      const avif =
        tier === "avif-tier"
          ? (() => {
              const a = FORMAT_TIER_ANCHOR[tier];
              const p = path.join(sub, "ship.avif");
              return { knob: a.q, bytes: encodeFmt("avif", srcs.png, p, a.q), path: p };
            })()
          : tier === "jpeg-tier"
            ? (() => {
                const a = FORMAT_TIER_ANCHOR[tier];
                return searchFmt("avif", srcs.png, sub, encode("zenc", srcs, path.join(sub, "jpeg-anchor.jpg"), a.q, a.chroma));
              })()
            : (() => {
                // A light crop's shipping AVIF can already sit at or under this
                // budget (XT509509's is 8,398 B against 8,448), and then the
                // "tight" tier is the shipping tier twice over.
                const low = Math.round((TILE * TILE * LOW_TIER_BPP) / 8);
                const ship = encodeFmt("avif", srcs.png, path.join(sub, "ship-check.avif"), FORMAT_TIER_ANCHOR["avif-tier"].q);
                if (ship <= low * (1 + BUDGET_TOL)) throw new Error(`shipping AVIF is already ${ship}B, no tighter than the ${low}B tier`);
                return searchFmt("avif", srcs.png, sub, low);
              })();
      // decision 1: the coarse knob's real output is the budget
      got = [
        ["avif", avif],
        ["jxl", searchFmt("jxl", srcs.png, sub, avif.bytes)],
        ["av2", searchFmt("av2", srcs.png, sub, avif.bytes)],
      ];
    }
    const target = got[0][1].bytes;
    const rejected: string[] = [];
    const options: Scored[] = [];
    const row: PoolRow = { crop: cropId, tier, budget: target, bpp: Number(((target * 8) / (TILE * TILE)).toFixed(3)) };
    for (const [fmt, g] of got) {
      const drift = Math.abs(g.bytes - target) / target;
      if (drift > BUDGET_TOL) {
        rejected.push(`${fmt}: closest was ${g.bytes}B, ${(drift * 100).toFixed(1)}% off ${target}B`);
        const at = straddle(fmt, g, target, refPng, sub);
        if (at) row[fmt] = at;
        continue;
      }
      const dec = decodeFmt(fmt, g.path, path.join(sub, `${fmt}-dec.png`));
      const label =
        tier !== "repack"
          ? knobLabel(fmt, g.knob)
          : fmt === "jxl"
            ? "JPEG XL · the JPEG, repacked losslessly"
            : `${knobLabel(fmt, g.knob)}, re-encoded from the JPEG`;
      const o: Scored = {
        label,
        bytes: g.bytes,
        s2: ssim2(refPng, dec),
        butter: butter(refPng, dec),
        q: Number(g.knob.toFixed(4)),
        path: g.path,
        decoded: dec,
      };
      options.push(o);
      row[fmt] = { bytes: o.bytes, s2: o.s2, bu: o.butter };
    }
    if (Object.keys(row).filter((k) => k in FMT_EXT).length >= 2) formatPool.push(row);
    if (options.length < 2) return [null, `${tier}: only ${options.length} format(s) hit ${target}B; ${JSON.stringify(rejected)}`];
    options.sort((a, b) => a.s2 - b.s2);
    // best minus worst: with three formats a call is legible when SOME tile is
    // visibly worse, which is what the gate has always asked of two
    const spread = options[options.length - 1].s2 - options[0].s2;
    const summary = options.map((o) => `${o.label.split(" · ")[0]} ${o.s2}`).join(", ");
    // A call with an AV2 tile ships however close it lands. The gate exists so
    // nobody is asked a call they cannot see, but whether AV2 can be told from
    // AV1 and JPEG XL at all is the question the owner wants to judge by eye,
    // and on 2026-10-14 the gate dropped 12 of 22 AV2 calls on seven crops.
    const hasAv2 = options.some((o) => o.label.startsWith("AV2 "));
    if (spread < ENCODER_MIN_SPREAD && !hasAv2) return [null, `${tier} @ ${target}B: formats within ${spread.toFixed(1)} s2 (${summary}); nothing to see`];
    const budgetDrift = Math.max(...options.map((o) => Math.abs(o.bytes - target))) / target;
    const trial: Trial = {
      axis: "format",
      crop: cropId,
      tier,
      options,
      disagree: markWinners(options),
      spread: Number(spread.toFixed(1)),
      budget: target,
      budget_drift: Number((budgetDrift * 100).toFixed(2)),
    };
    if (rejected.length) trial.rejected = rejected; // a format that missed the budget sits this call out, and the log says so
    return [trial, null];
  }
}

// The pool, pairwise: for each pair of formats, over the tiers where both hit
// the budget, the first one's mean ssimulacra2 lead and how many calls it took
// on each metric. The page computes the same table from the same rows.
const PAIRS: [Fmt, Fmt][] = [
  ["av2", "avif"],
  ["av2", "jxl"],
  ["jxl", "avif"],
];
const BPP_BANDS: [string, number, number][] = [
  ["under 0.5 bpp", 0, 0.5],
  ["0.5 to 1 bpp", 0.5, 1],
  ["over 1 bpp", 1, Infinity],
];
function pairLine(rows: PoolRow[], [a, b]: [Fmt, Fmt]): string {
  const both = rows.flatMap((r) => {
    const x = r[a],
      y = r[b];
    return x && y ? [{ x, y }] : [];
  });
  if (!both.length) return "n/a".padEnd(26);
  const d = both.reduce((n, { x, y }) => n + x.s2 - y.s2, 0) / both.length;
  const s2 = both.filter(({ x, y }) => x.s2 > y.s2).length,
    bu = both.filter(({ x, y }) => x.bu < y.bu).length;
  return `${d >= 0 ? "+" : ""}${d.toFixed(2)}  s2 ${s2}/${both.length}  bu ${bu}/${both.length}`.padEnd(26);
}
function logPool(pool: PoolRow[]): void {
  if (!pool.length) return;
  log(`\nformat pool: ${pool.length} scored calls, before the legibility gate. each pair: mean s2 lead, s2 wins, butteraugli wins`);
  log(`${"".padEnd(18)}${PAIRS.map(([a, b]) => `${FMT_NAME[a]} vs ${FMT_NAME[b]}`.padEnd(26)).join("")}`);
  // bits per pixel decides AV2 against AV1 (/garage/av2), so the fresh-photo
  // tiers are also pooled by it; repack starts from a JPEG and stays out
  const groups: [string, PoolRow[]][] = [
    ...FORMAT_TIERS.map((tier): [string, PoolRow[]] => [tier, pool.filter((r) => r.tier === tier)]),
    ...BPP_BANDS.map(([name, lo, hi]): [string, PoolRow[]] => [name, pool.filter((r) => r.tier !== "repack" && r.bpp >= lo && r.bpp < hi)]),
    ["all", pool],
  ];
  for (const [name, rows] of groups) if (rows.length) log(`${`${name} (${rows.length})`.padEnd(18)}${PAIRS.map((p) => pairLine(rows, p)).join("")}`);
}

// ------------------------------------------------------------------------ main

function describe(t: Trial): string {
  let bits =
    (t.tier ? `[${t.tier}] ` : "") +
    t.options
      .map(
        (o) =>
          `${o.label.split(" · ")[0]}=${o.bytes}B/${o.light !== undefined ? `light ${o.light}%` : `s2 ${o.s2}`}${o.butter !== null ? `/bu ${o.butter}` : ""}`,
      )
      .join(" ");
  if (t.budget_drift !== undefined) bits += ` [budget ${t.budget}B, drift ${t.budget_drift}%]`;
  if (t.spread !== undefined) bits += ` spread ${t.spread}`;
  if (t.penalty !== undefined) bits += ` penalty ${t.penalty}`;
  if (t.disagree) bits += " SPLIT";
  if (t.rejected?.length) bits += ` (off budget, left out: ${t.rejected.join("; ")})`;
  return bits;
}

/** Lay every trial's options side by side at 1:1 so a HUMAN can check them.
 *
 *  This exists because the metrics lie about visibility in a specific way: a
 *  crop of grey speckled stone scored a 4.45 ssimulacra2 gap between 4:2:2 and
 *  4:2:0, a big honest number measuring damage to colour noise that nobody can
 *  see. Numbers pick the candidates; the sheet is how you find out whether the
 *  call is winnable. Look at it before shipping a threshold change.
 *
 *  An HTML page beside a directory of the tiles, so the browser draws the
 *  labels; `image-rendering: pixelated` keeps the tiles at 1:1. */
function writeSheet(trials: Trial[], file: string): void {
  if (!trials.length) return;
  const dir = `${file}.tiles`;
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c] ?? c);
  const rows = trials
    .map(
      (t) =>
        `<div class="row">${t.options
          .map((o, i) => {
            // A format tile goes on the sheet as its REFERENCE decode, since the browser
            // reading the sheet may not decode JXL, and a reviewer should judge the
            // pixels the metrics scored.
            const name = `${t.axis}-${t.tier ?? ""}-${t.crop}-${i}.${o.decoded ? "png" : "jpg"}`;
            fs.copyFileSync(o.decoded ?? o.path, path.join(dir, name));
            return `<figure><figcaption>${esc(`${t.axis}${t.tier ? `[${t.tier}]` : ""}/${t.crop} ${o.label.split(" · ")[0]} ${o.bytes}B s2=${o.s2} bu=${o.butter}`)}</figcaption><img src="${esc(path.basename(dir))}/${name}" width="${TILE}" height="${TILE}" alt=""></figure>`;
          })
          .join("")}</div>`,
    )
    .join("\n");
  fs.writeFileSync(
    file,
    `<!doctype html><meta charset="utf-8"><title>pixel-peeper contact sheet</title>
<style>body{background:#ECE9D8;color:#1a1a1a;font:12px Tahoma,Verdana,sans-serif;margin:10px}.row{display:flex;gap:10px;margin-bottom:10px}figure{margin:0}figcaption{height:20px;line-height:20px;white-space:nowrap;overflow:hidden}img{display:block;image-rendering:pixelated}</style>
${rows}
`,
  );
  log(`contact sheet: ${file}`);
}

function preflight(axes: string[]): void {
  const missing = [
    ["zenc", ZENC],
    ["mozjpeg cjpeg", CJPEG],
  ]
    .filter(([, p]) => !fs.existsSync(p))
    .map(([n]) => n);
  if (!which("exif-sooc")) missing.push("exif-sooc");
  if (!fs.existsSync(SRC_DIR)) missing.push(`source photos at ${SRC_DIR}`);
  if (axes.includes("format")) {
    for (const [n, p] of [
      ["cjxl", CJXL],
      ["djxl", DJXL],
      ["avifenc", AVIFENC],
      ["avifdec", AVIFDEC],
    ] as const)
      if (!p) missing.push(n);
    for (const p of [AVIFENC_AV2, AVIFDEC_AV2]) if (!fs.existsSync(p)) missing.push(`AV2 ${path.basename(p)} at ${p}`);
  }
  if (missing.length) {
    log(`missing: ${missing.join(", ")}`);
    log("  zenc:  cargo build --release --locked --manifest-path tools/photos/zenc/Cargo.toml");
    if (missing.some((m) => m.startsWith("AV2 "))) log(`  AV2:   ${AV2_BUILD_COMMAND}`);
    process.exit(1);
  }
}

/** Stage a trial's option files under content-hashed names; returns name -> bytes. */
function stageTiles(trials: Trial[]): Map<string, Buffer> {
  const staged = new Map<string, Buffer>();
  for (const t of trials) {
    for (const o of t.options) {
      const data = fs.readFileSync(o.path);
      const name = `${createHash("sha256").update(data).digest("hex").slice(0, 12)}${path.extname(o.path)}`;
      staged.set(name, data);
      o.src = `/pixel-peeper/tiles/${name}`;
      delete (o as Partial<Option>).path;
      delete o.decoded;
    }
    delete t.rejected;
  }
  return staged;
}

const isAxis = (k: string): k is Axis => Object.hasOwn(CANDIDATES, k);
const formatTierAt = (rec: Record<string, unknown>, where: string): FormatTier => {
  const tier = FORMAT_TIERS.find((t) => t === rec.tier);
  if (tier === undefined) throw new Error(`${where}.tier must be one of ${FORMAT_TIERS.join(", ")}, got ${JSON.stringify(rec.tier)}`);
  return tier;
};
const nullableNumberAt = (rec: Record<string, unknown>, key: string, where: string): number | null => (rec[key] === null ? null : numberAt(rec, key, where));

// A shard's built.json, which --emit wrote: trials before stageTiles, so each
// option still carries its path.
function optionAt(value: unknown, where: string): Option {
  const rec = recordAt(value, where);
  const o: Option = {
    label: textAt(rec, "label", where),
    bytes: numberAt(rec, "bytes", where),
    s2: nullableNumberAt(rec, "s2", where),
    butter: nullableNumberAt(rec, "butter", where),
    q: numberAt(rec, "q", where),
    path: textAt(rec, "path", where),
  };
  const light = optionalNumberAt(rec, "light", where),
    chroma = optionalTextAt(rec, "chroma", where),
    s2best = optionalFlagAt(rec, "s2best", where),
    butterbest = optionalFlagAt(rec, "butterbest", where),
    src = optionalTextAt(rec, "src", where),
    decoded = optionalTextAt(rec, "decoded", where);
  if (light !== undefined) o.light = light;
  if (chroma !== undefined) o.chroma = chroma;
  if (s2best !== undefined) o.s2best = s2best;
  if (butterbest !== undefined) o.butterbest = butterbest;
  if (src !== undefined) o.src = src;
  if (decoded !== undefined) o.decoded = decoded;
  return o;
}
function trialAt(value: unknown, where: string): Trial {
  const rec = recordAt(value, where);
  const axis = textAt(rec, "axis", where);
  if (!isAxis(axis)) throw new Error(`${where}.axis must be one of ${Object.keys(CANDIDATES).join(", ")}, got ${axis}`);
  const t: Trial = {
    axis,
    crop: textAt(rec, "crop", where),
    options: listAt(rec.options, `${where}.options`).map((o, i) => optionAt(o, `${where}.options[${i}]`)),
    disagree: flagAt(rec, "disagree", where),
  };
  for (const key of ["spread", "budget", "budget_drift", "penalty", "crop_score"] as const) {
    const n = optionalNumberAt(rec, key, where);
    if (n !== undefined) t[key] = n;
  }
  const tier = optionalTextAt(rec, "tier", where);
  if (tier !== undefined) t.tier = tier;
  if (rec.rejected !== undefined) t.rejected = listAt(rec.rejected, `${where}.rejected`).map((r, i) => textOf(r, `${where}.rejected[${i}]`));
  if (rec.lossless !== undefined) {
    const ll = recordAt(rec.lossless, `${where}.lossless`);
    t.lossless = {
      jxl: numberAt(ll, "jxl", `${where}.lossless`),
      avif: numberAt(ll, "avif", `${where}.lossless`),
      av2: numberAt(ll, "av2", `${where}.lossless`),
    };
  }
  return t;
}
function poolRowAt(value: unknown, where: string): PoolRow {
  const rec = recordAt(value, where);
  const row: PoolRow = {
    crop: textAt(rec, "crop", where),
    tier: formatTierAt(rec, where),
    budget: numberAt(rec, "budget", where),
    bpp: numberAt(rec, "bpp", where),
  };
  for (const fmt of ["jxl", "avif", "av2"] as const) {
    if (rec[fmt] === undefined) continue;
    const at = `${where}.${fmt}`;
    const f = recordAt(rec[fmt], at);
    const pf: PoolFmt = { bytes: numberAt(f, "bytes", at), s2: numberAt(f, "s2", at), bu: numberAt(f, "bu", at) };
    if (f.between !== undefined) {
      const [lo, hi] = listAt(f.between, `${at}.between`);
      pf.between = [numberOf(lo, `${at}.between[0]`), numberOf(hi, `${at}.between[1]`)];
    }
    row[fmt] = pf;
  }
  return row;
}

/** --merge: replace one axis's trials in the committed manifest, add its tiles,
 *  and prune only the tiles no trial references any more. */
function writeMerged(axis: Axis, fresh: Trial[]): number {
  if (fresh.length < 2) {
    log(`\nrefusing to merge: only ${fresh.length} ${axis} trial(s) survived, want >= 2`);
    return 1;
  }
  const manifestFile = path.join(OUT_DIR, "manifest.json");
  // The kept trials go back out byte-identical, so they stay records; only
  // their axis and tile paths are read.
  const current = recordAt(JSON.parse(fs.readFileSync(manifestFile, "utf8")), manifestFile);
  const all = listAt(current.trials, `${manifestFile} trials`).map((t, i) => recordAt(t, `${manifestFile} trials[${i}]`));
  const kept = all.filter((t, i) => textAt(t, "axis", `${manifestFile} trials[${i}]`) !== axis);
  const staged = stageTiles(fresh);
  for (const [name, data] of staged) fs.writeFileSync(path.join(TILES_DIR, name), data);
  const trials = [...kept, ...fresh];
  const keptSrcs = kept.flatMap((t, i) =>
    listAt(t.options, `${manifestFile} kept trial ${i} options`).map((o, j) =>
      textAt(recordAt(o, `${manifestFile} kept trial ${i} option ${j}`), "src", `${manifestFile} kept trial ${i} option ${j}`),
    ),
  );
  const freshSrcs = fresh.flatMap((t) =>
    t.options.map((o) => {
      if (o.src === undefined) throw new Error(`stageTiles left ${t.axis} ${t.crop} option ${o.label} without a src`);
      return o.src;
    }),
  );
  const referenced = new Set([...keptSrcs, ...freshSrcs].map((src) => path.basename(src)));
  let pruned = 0;
  for (const f of fs.readdirSync(TILES_DIR))
    if (!referenced.has(f)) {
      fs.rmSync(path.join(TILES_DIR, f));
      pruned += 1;
    }
  const next: Record<string, unknown> = { ...current, trials };
  if (axis === "format") next.format_pool = formatPool; // the pool is the format axis's, so it is rebuilt with it
  fs.writeFileSync(manifestFile, `${JSON.stringify(next)}\n`);
  log(
    `\nmerged ${fresh.length} ${axis} trial(s) over ${all.length - kept.length} old; kept ${kept.length} others byte-identical; wrote ${staged.size} tiles, pruned ${pruned}`,
  );
  return 0;
}

function main(): number {
  const argv = process.argv.slice(2);
  // --merge <axis> rebuilds ONE axis and splices it into the existing manifest,
  // leaving every other trial and tile byte-identical. It is how an axis is
  // added without a full rebuild re-rolling every unrelated tile through encoders
  // (sips above all) that may have moved since they were cut. The manifest
  // stays all-or-nothing per AXIS: the merged axis replaces its old trials whole.
  const merge = argv.includes("--merge") ? argv[argv.indexOf("--merge") + 1] : null;
  if (merge !== null && !isAxis(merge)) {
    log(`--merge wants one of ${Object.keys(CANDIDATES).join(", ")}`);
    return 2;
  }
  const only = merge ?? (argv.includes("--only") ? argv[argv.indexOf("--only") + 1] : null);
  if (only !== null && !isAxis(only)) {
    log(`--only wants one of ${Object.keys(CANDIDATES).join(", ")}`);
    return 2;
  }
  // --only implies --dry-run: a partial set must never be written, because the
  // manifest is all-or-nothing. --merge is the exception, and writes one axis.
  const dryRun = argv.includes("--dry-run") || (only !== null && merge === null);
  const sheet = argv.includes("--sheet") ? argv[argv.indexOf("--sheet") + 1] : null;
  // SHARDING, for the format axis above all: an AV2 encode at speed 3 runs on
  // one core, so 11 crops in series took about 3 hours on 14 cores. A shard
  // builds the crops --stems names and --emit saves what it built (trials,
  // their files, drops, pool rows) without ranking. --collect then loads every
  // shard, puts the trials back in author order so ranking ties break as a
  // serial run's would, and ranks and writes exactly as one process does.
  const arg = (f: string): string | null => (argv.includes(f) ? argv[argv.indexOf(f) + 1] : null);
  const stemFilter = arg("--stems")?.split(",") ?? null;
  const emit = arg("--emit");
  const collect = arg("--collect")?.split(",") ?? null;
  if (emit && !only) {
    log("--emit wants --only <axis>");
    return 2;
  }
  preflight(only ? [only] : Object.keys(CANDIDATES));

  const built: Trial[] = [];
  const dropped: [string, string, string][] = [];
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "pixel-peeper-"));
  try {
    if (collect) {
      const order = (t: { axis: Axis; crop: string; tier?: string }) => {
        const stems = CANDIDATES[t.axis][2];
        return stems.indexOf(t.crop) * 10 + (t.tier ? FORMAT_TIERS.findIndex((x) => x === t.tier) : 0);
      };
      const shards = collect.map((d) => {
        const file = path.join(d, "built.json");
        const rec = recordAt(JSON.parse(fs.readFileSync(file, "utf8")), file);
        return {
          built: listAt(rec.built, `${file} built`).map((t, i) => trialAt(t, `${file} built[${i}]`)),
          dropped: listAt(rec.dropped, `${file} dropped`).map((row, i): [string, string, string] => {
            const [axis, stem, why] = listAt(row, `${file} dropped[${i}]`);
            const where = `${file} dropped[${i}]`;
            return [textOf(axis, `${where}[0]`), textOf(stem, `${where}[1]`), textOf(why, `${where}[2]`)];
          }),
          pool: listAt(rec.pool, `${file} pool`).map((r, i) => poolRowAt(r, `${file} pool[${i}]`)),
        };
      });
      built.push(...shards.flatMap((s) => s.built).sort((a, b) => order(a) - order(b)));
      dropped.push(...shards.flatMap((s) => s.dropped));
      formatPool.push(...shards.flatMap((s) => s.pool).sort((a, b) => order({ axis: "format", ...a }) - order({ axis: "format", ...b })));
      log(`collected ${built.length} built trial(s) from ${collect.length} shard(s)`);
    }
    for (const [axis, [intent, , stems]] of Object.entries(CANDIDATES)) {
      if (collect) break;
      if (!isAxis(axis)) continue;
      if (only && axis !== only) continue;
      for (const stem of [...new Set(stems)]) {
        // dedupe, keep author order
        if (stemFilter && !stemFilter.includes(stem)) continue;
        const tmp = path.join(work, `${axis}-${stem}`);
        fs.mkdirSync(tmp);
        let src: Source, crop: Crop;
        try {
          src = loadSource(stem, tmp);
          crop = bestCrop(src, intent, tmp);
        } catch (e) {
          const why = `source: ${e instanceof Error ? e.message : String(e)}`;
          dropped.push([axis, stem, why]);
          log(`  x ${axis.padEnd(9)} ${stem}  ${why}`);
          continue;
        }
        const srcs: Srcs = { png: crop.png, ppm: crop.ppm };
        // Every builder yields one trial except format, which yields one per budget tier.
        let results: Built[];
        try {
          results =
            axis === "format"
              ? buildFormat(stem, srcs, crop.png, tmp)
              : [
                  axis === "quality"
                    ? buildQuality(stem, srcs, crop.png, tmp)
                    : axis === "encoder"
                      ? buildEncoder(stem, srcs, crop.png, tmp)
                      : axis === "chroma"
                        ? buildChroma(stem, srcs, crop.png, tmp)
                        : axis === "tradeoff"
                          ? buildTradeoff(stem, srcs, crop.png, tmp)
                          : buildResample(src, tmp),
                ];
        } catch (e) {
          results = [[null, `${e instanceof Error ? e.constructor.name : "Error"}: ${e instanceof Error ? e.message : String(e)}`]];
        }
        for (const [trial, why] of results) {
          if (trial === null) {
            dropped.push([axis, stem, why]);
            log(`  x ${axis.padEnd(9)} ${stem}  ${why}`);
            continue;
          }
          trial.crop_score = Number(crop.score.toFixed(1));
          built.push(trial);
          log(`  · ${axis.padEnd(9)} ${stem}  ${describe(trial)}`);
        }
      }
    }

    if (emit) {
      // the work dir is deleted below, so each option's file moves into the shard
      fs.mkdirSync(path.join(emit, "files"), { recursive: true });
      built.forEach((t, i) =>
        t.options.forEach((o, j) => {
          for (const k of ["path", "decoded"] as const) {
            const from = o[k];
            if (!from) continue;
            const to = path.join(emit, "files", `${i}-${j}-${k}${path.extname(from)}`);
            fs.copyFileSync(from, to);
            o[k] = to;
          }
        }),
      );
      fs.writeFileSync(path.join(emit, "built.json"), JSON.stringify({ built, dropped, pool: formatPool }));
      log(`\nemitted ${built.length} built trial(s) to ${emit}`);
      return 0;
    }

    // ---- rank within each axis, keep the most legible
    const trials: Trial[] = [];
    for (const [axis, [, keep]] of Object.entries(CANDIDATES)) {
      if (!isAxis(axis)) continue;
      // format keeps its quota PER TIER: ranking both tiers together on spread
      // would ship only the low tier, where differences are biggest, and that
      // is the one-budget bias the second tier exists to remove.
      const groups =
        axis === "format" ? FORMAT_TIERS.map((tier) => built.filter((t) => t.axis === axis && t.tier === tier)) : [built.filter((t) => t.axis === axis)];
      const each = Math.ceil(keep / groups.length);
      for (const g of groups) {
        const pool = g.sort((a, b) => rankKey(axis, b) - rankKey(axis, a));
        for (const t of pool.slice(each)) dropped.push([axis, t.crop, `ranked ${JSON.stringify(RANK[axis](t))}, below the top ${each} on this axis`]);
        trials.push(...pool.slice(0, each));
      }
    }

    // ---- report
    log("");
    const byAxis: Record<string, number> = {};
    for (const t of trials) byAxis[t.axis] = (byAxis[t.axis] ?? 0) + 1;
    log(
      `kept ${trials.length} of ${built.length} built: ${Object.entries(byAxis)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([k, v]) => `${k} ${v}`)
        .join(", ")}`,
    );
    log(`chroma-flavoured: ${(byAxis.chroma ?? 0) + (byAxis.tradeoff ?? 0)} of ${trials.length}`);
    const drifts = trials.flatMap((t) => (t.budget_drift === undefined ? [] : [t.budget_drift]));
    if (drifts.length) log(`worst equal-budget drift shipped: ${Math.max(...drifts)}%`);
    if (dropped.length) {
      log(`dropped ${dropped.length}:`);
      for (const [axis, stem, why] of dropped) log(`   ${axis}/${stem}: ${why}`);
    }
    logPool(formatPool);

    if (sheet) writeSheet(trials, sheet);
    if (dryRun) {
      log("\n--dry-run: no tiles or manifest written");
      return 0;
    }
    if (merge) return writeMerged(merge, trials);
    if (trials.length < 12) {
      log(`\nrefusing to write: only ${trials.length} trials survived, want >= 12`);
      return 1;
    }

    // ---- write (only now that the whole set is known good)
    const staged = stageTiles(trials);
    fs.rmSync(TILES_DIR, { recursive: true, force: true });
    fs.mkdirSync(TILES_DIR, { recursive: true });
    for (const [name, data] of staged) fs.writeFileSync(path.join(TILES_DIR, name), data);
    const manifestFile = path.join(OUT_DIR, "manifest.json");
    fs.writeFileSync(manifestFile, `${JSON.stringify({ tile: TILE, trials, format_pool: formatPool })}\n`);
    const total = [...staged.values()].reduce((n, d) => n + d.length, 0);
    log(`\nwrote ${staged.size} tiles (${Math.floor(total / 1024)} KB) + manifest.json (${fs.statSync(manifestFile).size} B)`);
    return 0;
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

if (import.meta.main) process.exit(main());
