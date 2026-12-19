#!/usr/bin/env bun
// jpegtran-diff.ts — does `zenc jpegtran` write the same bytes as mozjpeg's jpegtran?
//
//   bun tools/photos/jpegtran-diff.ts --generated 2000 --seed 1
//   bun tools/photos/jpegtran-diff.ts --files sources.txt      # one path per line
//   bun tools/photos/jpegtran-diff.ts a.jpg b.HIF --keep /tmp/diff
//
// add-photos.sh phase 2 runs `jpegtran -progressive -copy all` on every share
// copy. zenc's Rust port has to match it byte for byte, so this runs both on
// the same input and compares. A .jpg goes in as is. A .HIF goes through the
// step the pipeline puts before jpegtran (sips to PNG, then zenc -q 100
// --yuv 422), so the port sees what production feeds it. --generated N adds N
// seeded inputs: a synthetic picture through mozjpeg's cjpeg with random
// quality, sampling, scan mode and restart interval, then random APPn and COM
// markers spliced in.
//
// Outcomes agree when both tools write identical bytes, or both refuse. jpegtran
// exits 2 on a libjpeg warning and add-photos.sh keeps the original on any
// nonzero exit, so the port refuses exactly where jpegtran would warn.
// Every disagreeing input is copied to --keep (default $TMPDIR/jpegtran-diff-fails)
// to be pinned as a literal case under tools/photos/zenc/tests/jpegtran/.
//
// Exit 0 when every input agrees, 1 on any disagreement.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, copyFileSync } from "node:fs";
import { tmpdir, cpus } from "node:os";
import { basename, join } from "node:path";

const args = process.argv.slice(2);
const flag = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args.splice(i, 2)[1] : undefined;
};
const generated = Number(flag("--generated") ?? 0);
const seed = Number(flag("--seed") ?? 1);
const keep = flag("--keep") ?? join(tmpdir(), "jpegtran-diff-fails");
const listFile = flag("--files");
const jobs = Number(flag("--jobs") ?? cpus().length);
const zenc = flag("--zenc") ?? new URL("zenc/target/release/zenc", import.meta.url).pathname;
const inputs = [...args, ...(listFile ? readFileSync(listFile, "utf8").split("\n").filter(Boolean) : [])];

const mozjpeg = Bun.spawnSync(["brew", "--prefix", "mozjpeg"]).stdout.toString().trim();
const jpegtran = `${mozjpeg}/bin/jpegtran`;
const cjpeg = `${mozjpeg}/bin/cjpeg`;
const work = mkdtempSync(join(tmpdir(), "jpegtran-diff-"));

// Async on purpose: spawnSync blocks the event loop and would run the workers one at a time.
const ok = async (cmd: string[]) => (await Bun.spawn(cmd, { stdout: "ignore", stderr: "ignore" }).exited) === 0;

type Outcome = { code: number; bytes?: Uint8Array };
async function run(cmd: string[], out: string): Promise<Outcome> {
  rmSync(out, { force: true });
  const p = Bun.spawn(cmd, { stdout: "ignore", stderr: "ignore" });
  const code = await p.exited;
  return code === 0 ? { code, bytes: new Uint8Array(readFileSync(out)) } : { code };
}

// mulberry32: small, seedable, and the same in every runtime.
function rng(s: number) {
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}

// A picture with flat areas (long EOB runs), gradients, edges and noise, so
// every coefficient band and every successive-approximation bit gets traffic.
function picture(r: () => number, width: number, height: number, channels: number) {
  const px = new Uint8Array(width * height * channels);
  const noise = [0, 2, 8, 40, 128][Math.floor(r() * 5)];
  const flat = r() < 0.2;
  const fx = r() * 0.2,
    fy = r() * 0.2;
  const base = Array.from({ length: channels }, () => r() * 255);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++)
      for (let c = 0; c < channels; c++) {
        let v = flat ? base[c] : base[c] + 60 * Math.sin(x * fx + c) + 60 * Math.cos(y * fy - c);
        if (((x >> 4) + (y >> 3)) % 7 === 0) v += 90;
        v += (r() - 0.5) * noise;
        px[(y * width + x) * channels + c] = Math.max(0, Math.min(255, Math.round(v)));
      }
  const header = new TextEncoder().encode(`${channels === 1 ? "P5" : "P6"}\n${width} ${height}\n255\n`);
  const file = new Uint8Array(header.length + px.length);
  file.set(header);
  file.set(px, header.length);
  return file;
}

function cjpegArgs(r: () => number, gray: boolean): string[] {
  const pick = <T>(xs: T[]) => xs[Math.floor(r() * xs.length)];
  const a = ["-quality", String(1 + Math.floor(r() * 100))];
  if (gray) a.push("-grayscale");
  else if (r() < 0.8)
    a.push("-sample", pick(["1x1", "2x1", "2x2", "1x2", "4x1", "1x4", "4x2", "2x2,1x1,1x1", "1x1,2x2,1x1", "2x1,1x2,1x1", "3x1", "2x2,2x1,1x1"]));
  const mode = pick(["-baseline", "-progressive", "-revert", "-revert -progressive", "-dc-scan-opt 1", "-dc-scan-opt 2"]);
  a.push(...mode.split(" "));
  if (r() < 0.3) a.push("-restart", pick(["1", "2", "7", "1B", "3B", "13B"]));
  if (r() < 0.3) a.push("-notrellis");
  if (r() < 0.2) a.push("-optimize");
  return a;
}

// Rebuild the header: drop or keep the JFIF APP0, splice in Exif, ICC-ish APP2,
// COM and stray APPn, in a random order. jpegtran -copy all keeps them all.
function shuffleMarkers(r: () => number, jpeg: Uint8Array): Uint8Array {
  const segs: Uint8Array[] = [];
  let i = 2;
  while (jpeg[i] === 0xff && jpeg[i + 1] >= 0xe0 && jpeg[i + 1] !== 0xff) {
    const len = (jpeg[i + 2] << 8) | jpeg[i + 3];
    segs.push(jpeg.subarray(i, i + 2 + len));
    i += 2 + len;
  }
  const seg = (marker: number, body: Uint8Array) => {
    const s = new Uint8Array(4 + body.length);
    s.set([0xff, marker, (body.length + 2) >> 8, (body.length + 2) & 0xff]);
    s.set(body, 4);
    return s;
  };
  const bytes = (n: number) => Uint8Array.from({ length: n }, () => Math.floor(r() * 256));
  const text = (t: string) => new TextEncoder().encode(t);
  const out = r() < 0.3 ? [] : segs;
  const extra: Uint8Array[] = [];
  if (r() < 0.4) extra.push(seg(0xe1, new Uint8Array([...text("Exif\0\0"), ...bytes(Math.floor(r() * 200))])));
  if (r() < 0.2) extra.push(seg(0xe2, new Uint8Array([...text("ICC_PROFILE\0"), 1, 1, ...bytes(100)])));
  if (r() < 0.3) extra.push(seg(0xfe, text("generated by jpegtran-diff")));
  if (r() < 0.2) extra.push(seg(0xe0 + Math.floor(r() * 16), bytes(Math.floor(r() * 50))));
  if (r() < 0.15) extra.push(seg(0xe0, new Uint8Array([...text("JFIF\0"), 1, 2, Math.floor(r() * 3), 0, 72, 0, 96, 0, 0])));
  for (const e of extra) out.splice(Math.floor(r() * (out.length + 1)), 0, e);
  const tail = jpeg.subarray(i);
  const total = 2 + out.reduce((n, s) => n + s.length, 0) + tail.length;
  const file = new Uint8Array(total);
  file.set([0xff, 0xd8]);
  let o = 2;
  for (const s of out) {
    file.set(s, o);
    o += s.length;
  }
  file.set(tail, o);
  return file;
}

type Case = { name: string; prepare: (dir: string) => Promise<string | undefined> };
const cases: Case[] = inputs.map((path) => ({
  name: basename(path),
  async prepare(dir) {
    if (!/\.hif$/i.test(path)) return path;
    const png = join(dir, "in.png"),
      jpg = join(dir, "in.jpg");
    if (!(await ok(["sips", "-s", "format", "png", path, "--out", png]))) return undefined;
    if (!(await ok([zenc, png, jpg, "-q", "100", "--yuv", "422"]))) return undefined;
    return jpg;
  },
}));
for (let n = 0; n < generated; n++)
  cases.push({
    name: `gen-${seed}-${n}`,
    async prepare(dir) {
      const r = rng(seed * 1_000_003 + n);
      const gray = r() < 0.2;
      const big = r() < 0.1;
      const w = 1 + Math.floor(r() * (big ? 700 : 90)),
        h = 1 + Math.floor(r() * (big ? 500 : 90));
      const ppm = join(dir, gray ? "in.pgm" : "in.ppm"),
        jpg = join(dir, "in.jpg");
      writeFileSync(ppm, picture(r, w, h, gray ? 1 : 3));
      const flags = cjpegArgs(r, gray);
      if (!(await ok([cjpeg, ...flags, "-outfile", jpg, ppm]))) return undefined;
      writeFileSync(jpg, shuffleMarkers(r, new Uint8Array(readFileSync(jpg))));
      writeFileSync(join(dir, "flags.txt"), `${w}x${h} ${flags.join(" ")}\n`);
      return jpg;
    },
  });

let agree = 0,
  bothRefuse = 0,
  skipped = 0;
const fails: string[] = [];
let next = 0;
const started = performance.now();
async function worker(id: number) {
  const dir = join(work, String(id));
  mkdirSync(dir, { recursive: true });
  while (next < cases.length) {
    const c = cases[next++];
    const input = await c.prepare(dir);
    if (!input) {
      skipped++;
      continue;
    }
    const ref = await run([jpegtran, "-progressive", "-copy", "all", "-outfile", join(dir, "c.jpg"), input], join(dir, "c.jpg"));
    const port = await run([zenc, "jpegtran", input, join(dir, "r.jpg")], join(dir, "r.jpg"));
    const same = ref.bytes && port.bytes ? Buffer.compare(ref.bytes, port.bytes) === 0 : !ref.bytes && !port.bytes;
    if (same) {
      if (ref.bytes) agree++;
      else bothRefuse++;
      continue;
    }
    const why = ref.bytes && port.bytes ? `bytes differ (${ref.bytes.length} vs ${port.bytes.length})` : `jpegtran exit ${ref.code}, zenc exit ${port.code}`;
    fails.push(`${c.name}: ${why}`);
    mkdirSync(keep, { recursive: true });
    copyFileSync(input, join(keep, `${c.name}.jpg`));
    console.error(`DIFF ${c.name}: ${why}`);
  }
}
await Promise.all(Array.from({ length: Math.max(1, jobs) }, (_, i) => worker(i)));
rmSync(work, { recursive: true, force: true });
const secs = ((performance.now() - started) / 1000).toFixed(1);
console.log(
  `jpegtran-diff: ${agree} identical, ${bothRefuse} both refused, ${fails.length} disagree, ${skipped} skipped (input prep failed); seed ${seed}, ${secs} s`,
);
process.exit(fails.length ? 1 : 0);
