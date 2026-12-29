#!/usr/bin/env node
// perf-budget.ts — deterministic build/deploy invariants + advisory wire-size
// reporting for aadhar.sh.
//
// User experience is measured in a controlled browser lab; this site deliberately
// collects no browser RUM, and this script cannot honestly turn a guessed byte
// number into an LCP guarantee.
// It therefore HARD-fails only on facts that must never be ambiguous:
//   1. luna.css parses clean (the v143-corruption tripwire);
//   2. deploy assets are actually minified and retain readable source twins;
//   3. the build output contains every expected asset.
//
// It also reports gzip + Brotli sizes against generous, role-aware envelopes.
// Those envelopes are ADVISORY because there is no field dataset from which to
// derive a user-centered threshold. A deferred page island is not allowed to veto a
// homepage feature merely because its raw source grew.
//
//   bun run perf-budget
//
// Not measured here (needs a real browser): LCP/FCP/INP/CLS, TTFB by field
// cohort, and the per-viewport photo-transfer delta. A controlled 4G lab run is
// the repeatable pre-merge signal; no field-RUM outcome source is currently wired.
// claim: perf-budget-no-field-rum
//
// Also not measured here: whether THIS CHANGE moved anything. Every threshold
// below is an absolute line against a constant somebody typed, and the baseline
// history at WORKER_BASELINE_GZIP_KIB is the record of what that costs: a number
// that sat 58% stale for months while CI printed "hard checks green" over it.
// The differential half lives in `tools/perf-snapshot.ts`, run by
// .github/workflows/perf-diff.yml, which builds the merge base and HEAD and
// posts the delta as a PR comment. It has no constants, so it cannot go stale.
//
// THIS script is the gate (structural invariants that must never ship broken,
// plus a coarse alarm for a change large enough that nobody could have meant
// it), and the diff is the signal (what moved, by how much, in this PR). A slow
// 500-bytes-per-PR drift is invisible to everything here and obvious there.

import assert from "node:assert/strict";
import { FAMILY_DICT_SIZE } from "./lib/page-family.ts";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, readdir } from "node:fs/promises";
import { brotliDecompressSync, zstdDecompressSync, brotliCompressSync, constants as zlibConstants, gzipSync } from "node:zlib";
import { transform as transformCss } from "lightningcss";
import { HTML_MARKERS } from "./lib/html-markers.ts";
import { dictionaryTag, zstdDictionaryFrame } from "./lib/dcz.ts";
import { dczHeader, dcbHeader, deltaVariant, DCZ_HEADER_BYTES, pageDeltaName, pageSlug, parseFamilyDictionary } from "../src/worker/lib/dictionary-names.ts";
import { asNumber, asRecord } from "../src/worker/lib/parse.ts";
import { installedCfCommand } from "./lib/cf.ts";
import { writeBuildOutput } from "./lib/build-output.ts";
import { budgetedAssets, unbudgetedAssets } from "./lib/client-assets.ts";

// Wire-size envelopes, not raw-source ceilings. These start from the current
// built output with enough room for ordinary feature work; they are deliberately
// advisory while the site has no field-RUM baseline for path prioritization.
//
// Each envelope is declared on its asset in the client asset registry
// (tools/lib/client-assets.ts), beside what the build needs to know about the
// same file. This list was a second, hand-kept one until 2026-10-02 and had
// fallen 14 minified assets behind the build's. Those are declared
// "unbudgeted" there now: section 3 holds them to the banner and prints their
// sizes, and nobody has invented a number for them.
const ASSET_ENVELOPES = budgetedAssets();
const UNBUDGETED = unbudgetedAssets();

// This is an observability alert, not a platform limit. It is intentionally
// separate from the user-facing LCP budget: Worker code is server-side and can
// grow without changing a browser's transfer path, provided TTFB/CPU stay well.
//
// Baseline history, because a re-baseline that records only its new number is
// indistinguishable from someone silencing the check:
//
//   86 KiB     homepage Worker alone (pre-consolidation)
//   129.23 KiB the one-Worker consolidation (2026-06). The old homepage/Cal/
//              Serendipity aggregate measured 130.94 KiB, so keeping the 86 KiB
//              baseline would have reported a regression on every CI run for a
//              change that made the total smaller.
//   204.24 KiB HERE (2026-08-04), and the growth is /lens plus /serendipity.
//              lens.js is 141 KiB of the bundle and serendipity.js 110 KiB, 35%
//              between them; both landed after the consolidation baseline was
//              set. Nothing was imported to cause this: all of node_modules is
//              39 KiB of the bundle (the three @noble packages), and 94.4% of it
//              is first-party code.
//
//   258.34 KiB OBSERVED on 2026-08-08 at 295ee97, four days after the line
//              above was written, and already over the 255.30 KiB alert. NOT
//              re-baselined, deliberately. Re-baselining is what turns this
//              comment into a changelog of somebody silencing a check, and the
//              growth has not been attributed to anything yet.
//
//   227.67 KiB OBSERVED on 2026-08-16, DOWN from 274.46 on the same code,
//              because `minify: true` reached wrangler.jsonc. The advisory had
//              been firing continuously and now does not. Nothing was fixed:
//              the source is byte-for-byte what it was, esbuild just prints a
//              smaller number for it, and the constant was left alone because
//              there is nothing here to re-baseline.
//
//              This is the failure the paragraphs above guard against, arriving
//              through a door they do not cover. They watch for someone EDITING
//              the constant to turn the check green. A transform that changes
//              what the measurement MEANS turns it green while every constant
//              in this file holds still, so the diff shows two lines of config
//              and no baseline change at all. That is harder to catch by
//              review, not easier.
//
//              What answers it is the source-bytes advisory below, which reads
//              esbuild's per-input source sizes and therefore cannot be moved by
//              a minifier, a compressor, or the next transform nobody has
//              thought of. The gzip number keeps its job of describing the
//              artifact that ships; it is no longer the only thing standing
//              between this repo and unattributed code growth.
//
// The 129.23 baseline had therefore been BREACHED continuously rather than
// occasionally, and because this check warns rather than fails, CI printed
// "hard checks green" over it every run. A permanently-firing advisory carries
// no information, which is the actual reason to re-baseline: the point is to
// catch the NEXT unexplained 50 KiB, and it could not.
//
// Four days from a fresh baseline to a firing advisory is the argument for the
// merge-base diff in one line. The constant is not wrong because somebody chose
// it badly; it is wrong because a constant describes a moment and the bundle
// does not hold still. What the diff gives that no re-baseline can is the
// attribution: 258.34 against 255.30 says nothing about which PR spent the 54
// KiB, and a per-PR module delta says exactly which one did, while the person
// who wrote it is still reading the thread.
//
// Re-baselining is safe here because the startup cost was measured directly on
// 2026-08-04 rather than assumed. The 723 KB bundle compiles in 6.25 ms cold,
// linear at ~8.5 us/KB, against Cloudflare's 400 ms startup-CPU limit; a V8 code
// cache removes 92% of even that. So bundle bytes are a bookkeeping signal for
// review, and the thing that would make them a latency problem is two orders of
// magnitude away. Do NOT read a breach here as a cold-start regression without
// re-measuring; `wrangler check startup` ranks frames but cannot cost them.
//
// Keep this number in DRY-RUN terms. `wrangler check startup` reports a smaller
// total for the same commit (200.44 vs 204.24 KiB gzip on 2026-07-31), and the
// value parsed below comes from cf's upload dry-run, which replaced
// `wrangler deploy --dry-run` on 2026-12-06, so the two are not interchangeable.
const WORKER_BASELINE_GZIP_KIB = 204.24;
const WORKER_ALERT_GROWTH = 0.25;

// The minify-invariant twin of the number above, in SOURCE bytes, summed from
// esbuild's metafile inputs. Measured 2026-08-16: 1376.65 KiB across 83 modules,
// every one of them first-party (the metafile carries no node_modules input at
// all, which is worth knowing before splitting this by vendor again).
//
// It answers a question the gzip figure stopped being able to answer the moment
// production started minifying: how much code is in here. Gzip is what the
// deploy uploads and what a cold start parses; source bytes are what the
// repository wrote, and only the second one is invariant under a change to how
// the first is produced.
//
// Shares WORKER_ALERT_GROWTH on purpose, so there is one headroom knob rather
// than two that can drift apart. Advisory, like everything else here.
const WORKER_BASELINE_SOURCE_KIB = 1376.65;

// `wrangler check startup` advisory ceiling, in ms of ACTIVE startup CPU.
//
// The baseline note above measured startup cost by hand on 2026-08-04; this
// re-takes that measurement on every CI run. `check startup` ranks frames and
// does not cost them, and it profiles a local machine whose CPU is not
// Cloudflare's. So this is a DIAGNOSTIC, not a prediction of production
// startup, and a breach here means "go re-measure", never "cold start regressed".
//
// It cannot catch a regression either. The profile window is ~20ms and lands
// about 5 samples: three consecutive runs of identical bytes read 9.6, 7.6 and
// 6.4 ms, and a fourth on 2026-08-08 read 16.4 ms. The tripwires are the bundle
// gzip above and the per-module attribution below, both deterministic, and the
// per-PR movement in those is what tools/perf-snapshot.ts reports.
//
// That is also why the snapshot deliberately does NOT record this number.
// Diffing two draws from a noisy distribution manufactures findings: a run that
// sampled 9.6 against one that sampled 6.4 would read as a 50% startup
// regression. Measure the deterministic thing, and keep the sampled one as the
// flamegraph you open once it fires.
//
// 50ms is ~6x the observed 6.4-9.6ms and still an order of magnitude under the
// 400ms platform limit. Advisory, never fatal.
const WORKER_STARTUP_ALERT_MS = 50;
const HTML_ENVELOPE = {
  role: "homepage document",
  gzipKiB: 22,
  brotliKiB: 20,
};

const fails: string[] = [];
const warnings: string[] = [];
const ok = (m) => console.log(`  ok    ${m}`);
const bad = (m) => {
  console.log(`  FAIL  ${m}`);
  fails.push(m);
};
const warn = (m) => {
  console.log(`  warn  ${m}`);
  warnings.push(m);
};
const kib = (bytes) => bytes / 1024;
const compressedSizes = (bytes) => ({
  gzip: kib(gzipSync(bytes, { level: 9 }).length),
  brotli: kib(
    brotliCompressSync(bytes, {
      params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 11 },
    }).length,
  ),
});
const fmt = (value) => `${value.toFixed(1)} KiB`;

console.log("perf-budget: aadhar.sh pre-deploy gate\n");

// 1) luna.css parses clean ---------------------------------------------------
try {
  const css = await readFile("src/styles/luna.css", "utf8");
  const { warnings } = transformCss({ filename: "src/styles/luna.css", code: Buffer.from(css), minify: false });
  if (warnings.length) bad(`luna.css: ${warnings.length} CSS parse warning(s): ${warnings.map((w) => w.message).join("; ")}`);
  else ok("luna.css parses clean (0 warnings)");
} catch (e) {
  bad(`luna.css: could not read/parse (${e.message})`);
}

// PR validate runs without setup-node (PERF_BUDGET_BUN_ONLY=1): dry-run uses
// bun's zlib (~1.8 KiB smaller, still well inside the 25% advisory alert; main
// pushes and perf-history stay on node for series continuity), and `workers
// check` is skipped because it fails silently under bun (gotcha 38,
// oven-sh/bun#39247).
const bunOnly = process.env.PERF_BUDGET_BUN_ONLY === "1";

// 2) worker bundle gzip via cf's upload dry-run -------------------------------
// tools/build.ts stages .build/ and bundles the Worker (step 9),
// tools/lib/build-output.ts lays it out as the Build Output tree cf uploads, and `cf workers versions
// create --prebuilt --dry-run` validates that tree and prints the upload's
// gzip size, as wrangler's `deploy --dry-run` did until 2026-12-06. BUILD_CACHE=0
// because that is the build every publish runs (package.json deploy:*).
// 2b reads the metafile step 9 wrote beside the bundle.
let dryOut = "";
let dryRunFailed = false;
try {
  execFileSync(process.execPath, ["tools/build.ts"], { stdio: "inherit", env: { ...process.env, BUILD_CACHE: "0" } });
  await writeBuildOutput();
  await mkdir(".build/.perfbudget", { recursive: true });
  // cf prints its upload table, gzip line included, on STDERR, so both streams
  // are read: stdout alone parsed as "could not read bundle gzip" and passed.
  const dry = spawnSync(...installedCfCommand(["workers", "versions", "create", "--prebuilt", "--dry-run"], bunOnly ? { runtime: "bun" } : undefined), {
    encoding: "utf8",
  });
  dryOut = `${dry.stdout}\n${dry.stderr}`;
  if (dry.status !== 0) throw new Error(`cf dry-run exited ${dry.status}`);
} catch (e) {
  dryOut = (e.stdout || "") + "\n" + (e.stderr || "") + "\n" + (e.message || "");
  dryRunFailed = true;
}

// A dry-run that could not RUN is a broken gate, never an advisory condition.
// Everything below reads numbers out of its output, so a refusal leaves every
// budget unmeasured while the script goes on to print "hard checks green".
//
// It is not hypothetical. This spawned `pnpm exec wrangler` until 2026-08-20,
// and pnpm REFUSES on a bun tree ("This project is configured to use bun"), so
// the day the toolchain moved, this required check passed on every PR without
// measuring one byte. Its sibling perf-snapshot had the identical bug and
// reported "No change, 0 files" for a full run.
if (dryRunFailed) {
  bad(
    `build, bundle or cf dry-run failed, so NO budget below was measured. Its output ended:\n        ${dryOut.trim().split("\n").slice(-6).join("\n        ")}`,
  );
}
const gz = dryOut.match(/gzip:\s*([\d.]+)\s*KiB/);
let overBudget = false;
if (gz) {
  const kib = parseFloat(gz[1]);
  const alertAt = WORKER_BASELINE_GZIP_KIB * (1 + WORKER_ALERT_GROWTH);
  overBudget = kib > alertAt;
  if (overBudget)
    warn(
      `worker bundle ${kib.toFixed(2)} KiB gzip > ${alertAt.toFixed(2)} KiB advisory alert (${Math.round(WORKER_ALERT_GROWTH * 100)}% over ${WORKER_BASELINE_GZIP_KIB} KiB baseline)`,
    );
  else ok(`worker bundle ${kib.toFixed(2)} KiB gzip (advisory alert at ${alertAt.toFixed(2)} KiB)`);
} else {
  warn("could not read bundle gzip from cf's dry-run; skipping bundle-size check");
}

// 2a) startup CPU, from `cf workers check` ------------------------------------
// The check above measures how BIG the Worker is; this one measures what that
// size costs at cold start, which is the constraint the size was ever a proxy
// for. It needs no credential.
//
// The repo's standing conclusion is that cold start here is not eval-bound
// (measured 2026-07-28, when lazy route imports were tried and bought nothing
// but +27KB of wrappers). That was reasoned from bundle structure; this
// measures it directly, and it agrees: ~8ms of active startup CPU against a
// 400ms platform limit, on a Worker whose bundle grew 57% in the interim.
// It read 17.65 ms on 2026-12-06 (median of 20), for esbuild's bundle and
// Bun's alike, when this moved from `wrangler check startup`.
//
// Profiles the Build Output tree from step 2, so it adds no build.
if (bunOnly) {
  ok("worker startup check skipped (PERF_BUDGET_BUN_ONLY=1; runs under node on main pushes)");
} else {
  try {
    const startOut = execFileSync(...installedCfCommand(["workers", "check", "--prebuilt", "--outfile", ".build/.perfbudget/worker-startup.cpuprofile"]), {
      encoding: "utf8",
    });
    const ms = asNumber(asRecord(asRecord(JSON.parse(startOut))?.startup)?.activeTimeMs);
    if (ms !== null) {
      ms > WORKER_STARTUP_ALERT_MS
        ? warn(
            `worker startup ${ms.toFixed(1)} ms active CPU > ${WORKER_STARTUP_ALERT_MS} ms advisory alert — open .build/.perfbudget/worker-startup.cpuprofile in Chrome DevTools for the flamegraph`,
          )
        : ok(`worker startup ${ms.toFixed(1)} ms active CPU (advisory alert at ${WORKER_STARTUP_ALERT_MS} ms, platform limit 400 ms)`);
    } else {
      warn("could not read startup.activeTimeMs from `cf workers check`; skipping the startup check");
    }
  } catch (e) {
    warn(`\`cf workers check\` did not run (${(e.message || "").split("\n")[0]}); skipping the startup check`);
  }
}

// 2b) bundle attribution, from the build's metafile ---------------------------
// The gzip number above says the bundle grew; it cannot say WHAT grew. The
// metafile carries per-input bytes, so the advisory can name the modules
// instead of leaving a number for someone to bisect by hand. Attribution only
// prints when the advisory fires: on a green run it is noise.
//
// Build step 9 writes it (Bun.build's, in esbuild's shape) beside the bundle,
// since wrangler, uploading a file it did not bundle, ignores --metafile. Its
// `bytesInOutput` is measured BEFORE oxc minifies the joined file, so it ranks
// modules correctly and overstates each one's shipped bytes by about 40%.
try {
  const meta = JSON.parse(await readFile(".build/worker/bundle-meta.json", "utf8"));
  const entry = Object.entries<{ inputs?: Record<string, { bytesInOutput?: number }> }>(meta.outputs).find(
    ([name]) => name.endsWith(".js") && !name.endsWith(".map"),
  );
  const inputs = Object.entries(entry?.[1]?.inputs ?? {})
    .map(([name, v]): [string, number] => [name, v.bytesInOutput ?? 0])
    .sort((a, b) => b[1] - a[1]);
  if (!inputs.length) warn("metafile carried no input attribution; skipping bundle breakdown");
  else if (overBudget) {
    console.log(`        ${inputs.length} modules in the bundle; largest:`);
    for (const [name, bytes] of inputs.slice(0, 5)) console.log(`          ${fmt(kib(bytes)).padStart(9)}  ${name}`);
  } else ok(`bundle attribution available (${inputs.length} modules, largest ${inputs[0][0]} at ${fmt(kib(inputs[0][1]))})`);

  // 2c) the same bundle in SOURCE bytes, which no transform can shrink ---------
  // `bytesInOutput` above moves when the pipeline changes.
  // `meta.inputs[path].bytes` is the file the bundler read, so this total answers
  // "how much code is in here" independently of how it is emitted. Both the
  // 2026-08-16 minify drop and any future compression change leave it alone.
  //
  // A collapsed count is the failure mode worth guarding: an empty or tiny
  // metafile would otherwise report a huge improvement. Floor it at 40 modules,
  // under half the 83 the bundle carried on 2026-08-16.
  const sourceKib = kib(Object.values<{ bytes?: number }>(meta.inputs ?? {}).reduce((sum, input) => sum + (input.bytes ?? 0), 0));
  const sourceAlertAt = WORKER_BASELINE_SOURCE_KIB * (1 + WORKER_ALERT_GROWTH);
  const modules = Object.keys(meta.inputs ?? {}).length;
  if (modules < 40) {
    warn(`metafile listed only ${modules} source inputs, so the source-bytes total cannot be trusted (expected the whole Worker graph)`);
  } else if (sourceKib > sourceAlertAt) {
    warn(
      `worker source ${sourceKib.toFixed(2)} KiB > ${sourceAlertAt.toFixed(2)} KiB advisory alert (${Math.round(WORKER_ALERT_GROWTH * 100)}% over ${WORKER_BASELINE_SOURCE_KIB} KiB baseline, ${modules} modules). This one is minify-invariant, so it is real growth.`,
    );
  } else {
    ok(`worker source ${sourceKib.toFixed(2)} KiB across ${modules} modules (advisory alert at ${sourceAlertAt.toFixed(2)} KiB; minify-invariant)`);
  }
} catch (e) {
  warn(`could not read bundle metafile (${e.message}); skipping bundle breakdown`);
}

// 3) minified shells + luna.css: banner + compressed advisory envelope --------
for (const { file, envelope } of ASSET_ENVELOPES) {
  const path = `.build/public/${file}`;
  let bytes;
  try {
    bytes = await readFile(path);
  } catch {
    bad(`${file}: missing from build output (run build first)`);
    continue;
  }
  const text = bytes.toString("utf8");
  const banner = text.startsWith("/*!") && text.includes("minified at deploy");
  if (!banner) {
    bad(`${file}: missing "minified at deploy" banner (build bypassed / not minified?)`);
    continue;
  }
  const sizes = compressedSizes(bytes);
  const overGzip = sizes.gzip > envelope.gzipKiB;
  const overBrotli = sizes.brotli > envelope.brotliKiB;
  const line = `${file}: ${bytes.length} B raw, ${fmt(sizes.gzip)} gzip, ${fmt(sizes.brotli)} Brotli (${envelope.role})`;
  if (overGzip || overBrotli) warn(`${line}; advisory envelope ${envelope.gzipKiB}/${envelope.brotliKiB} KiB gzip/Brotli`);
  else ok(`${line}; envelope ${envelope.gzipKiB}/${envelope.brotliKiB} KiB gzip/Brotli`);
}
// The declared gap: minified and banner-checked like the rest, with no envelope
// to compare against. Printed so the sizes are on the record when somebody
// decides a number.
for (const file of UNBUDGETED) {
  let bytes;
  try {
    bytes = await readFile(`.build/public/${file}`);
  } catch {
    bad(`${file}: missing from build output (run build first)`);
    continue;
  }
  const text = bytes.toString("utf8");
  if (!(text.startsWith("/*!") && text.includes("minified at deploy"))) {
    bad(`${file}: missing "minified at deploy" banner (build bypassed / not minified?)`);
    continue;
  }
  const sizes = compressedSizes(bytes);
  ok(`${file}: ${bytes.length} B raw, ${fmt(sizes.gzip)} gzip, ${fmt(sizes.brotli)} Brotli (unbudgeted: no envelope declared)`);
}

// 4b) dictionary + generated-page pipeline ----------------------------------
try {
  const name = (await readdir(".build/public/a")).find((f) => parseFamilyDictionary(f));
  if (!name) bad("page-family.dict: content-hashed build asset missing");
  else {
    const [dict, br] = await Promise.all([readFile(`.build/public/a/${name}`), readFile(`.build/public/a/${name}.br`)]);
    if (dict.length !== FAMILY_DICT_SIZE || dict.readUInt32LE(0) === 0xec30a437) {
      bad(`page-family.dict: expected ${FAMILY_DICT_SIZE} raw bytes without zstd training magic`);
    } else if (br.length >= dict.length) {
      bad("page-family.dict: q11 twin is not smaller than the dictionary");
    } else {
      ok(`page-family.dict: ${dict.length} B raw source -> ${br.length} B q11 immutable asset`);
    }
  }
} catch (e) {
  bad(`page-family.dict: missing or unreadable (${e.message})`);
}

try {
  const pages = (await readdir(".build/public", { recursive: true })).filter((path) => path.endsWith(".html") && !path.endsWith(".src.html"));
  const deltas = await readdir(".build/public/pd");
  // PAGE_FAMILY_MATCH makes this the dictionary Chrome selects whenever both the
  // family and an exact page snapshot are cached. Coverage by EITHER tier is no
  // longer an honest gate: a page with only an exact delta would still receive the
  // family hash and fall through to Brotli. Require the preferred family tag on
  // every deterministic page; exact snapshots remain a high-ratio cold-family path.
  const familyName = (await readdir(".build/public/a")).find((name) => parseFamilyDictionary(name));
  if (!familyName) throw new Error("page-family dictionary is missing");
  const family = await readFile(`.build/public/a/${familyName}`);
  const familyTag = dictionaryTag(family);
  // This gate runs against the actual build under Bun, where native
  // dictionary decoders and the staged shell manifest are both available.
  const { CODEC_PAIRS, PAGE_DICTIONARY } = await import(new URL("../.build/src/worker/lib/shell-assets.ts", import.meta.url).href);
  assert.equal(PAGE_DICTIONARY, "/a/" + familyName);
  assert.equal(CODEC_PAIRS.tag, familyTag);
  const digest = Buffer.from(familyTag, "hex");
  const paths: string[] = [];
  for (const file of pages) {
    const z = pageDeltaName(pageSlug(file), familyTag);
    const b = deltaVariant(z, "dcb");
    if (!deltas.includes(z) || !deltas.includes(b)) continue;
    const input = await readFile(".build/public/" + file);
    const options = { dictionary: family, maxOutputLength: input.length };
    const zFrame = await readFile(".build/public/pd/" + z);
    const bFrame = await readFile(".build/public/pd/" + b);
    const zHead = dczHeader(digest),
      bHead = dcbHeader(digest);
    assert.ok(zFrame.subarray(0, zHead.length).equals(zHead), z);
    assert.ok(bFrame.subarray(0, bHead.length).equals(bHead), b);
    assert.ok(zstdDecompressSync(zFrame.subarray(zHead.length), options).equals(input), z);
    assert.ok(brotliDecompressSync(bFrame.subarray(bHead.length), options).equals(input), b);
    paths.push(file === "index.html" ? "/" : "/" + file.replace(/(\/index)?\.html$/, ""));
  }
  assert.ok(paths.length);
  assert.deepEqual(CODEC_PAIRS.paths, paths.sort());
  ok("codec trial: " + paths.length + " paired documents match their dictionary and decoded HTML");
  const absent = pages.filter((path) => !deltas.includes(pageDeltaName(pageSlug(path), familyTag)));

  // build.ts step 8 SKIPS a family delta that is not smaller than the page's q11
  // twin, and it is right to: Chrome sends the family hash either way, so with no
  // variant it gets the q11 bytes, which are the smaller answer. /garage/horizon is
  // the first page this happened to (2026-09-30, once its quiz payload left the
  // document: 66,660 B delta against 66,291 B q11). So an absent variant is a
  // breach only when it would have been USEFUL, and that is recomputed here the
  // way the build encodes it (its own encoder in tools/lib/dcz.ts: zstd 19, raw
  // dictionary, 40 B skippable header) rather than trusted, so a build that forgets a useful delta still fails.
  const missing: string[] = [];
  const notUseful: string[] = [];
  for (const path of absent) {
    const slug = pageSlug(path);
    const bytes = await readFile(`.build/public/${path}`);
    const q11 = await readFile(`.build/public/${path}.br`).then(
      (b) => b.length,
      () => Infinity,
    );
    const dcz = zstdDictionaryFrame(bytes, family).length + DCZ_HEADER_BYTES;
    if (dcz < q11) missing.push(slug);
    else notUseful.push(`${slug} (${dcz} B dcz >= ${q11} B q11)`);
  }

  if (missing.length) bad(`preferred site-page dictionary: missing useful family DCZ variants for ${missing.join(", ")}`);
  else
    ok(
      `preferred site-page dictionary: ${pages.length - absent.length} of ${pages.length} static/deterministic pages have family DCZ variants${notUseful.length ? `; no variant where it loses to q11: ${notUseful.join(", ")}` : ""}`,
    );
} catch (e) {
  bad(`site-page dictionary: generated variants or trial manifest invalid (${e.message})`);
}

for (const path of [
  "lens.html",
  "writing/index.html",
  "writing/big-screens-and-small-screens.html",
  "writing/education-in-tech.html",
  "writing/in-flux.html",
  "writing/colophon.html",
  "pixel-peeper/index.html",
]) {
  try {
    const [raw, br] = await Promise.all([readFile(`.build/public/${path}`), readFile(`.build/public/${path}.br`)]);
    if (br.length >= raw.length) bad(`${path}: q11 twin is not smaller than the generated page`);
    else ok(`${path}: deterministic renderer staged ${raw.length} B -> ${br.length} B q11`);
  } catch {
    bad(`${path}: deterministic render or q11 twin missing from build output`);
  }
}

// 5) homepage HTML: minification banner, readable twin, and semantic anchors
let homepage;
try {
  homepage = await readFile(".build/public/index.html");
} catch {
  bad("index.html: missing from build output");
}
if (homepage) {
  const text = homepage.toString("utf8");
  const banner = text.startsWith("<!-- minified at deploy; readable source: /index.src.html -->");
  if (!banner) bad("index.html: missing deploy-time minification banner");
  for (const [label, marker] of HTML_MARKERS) {
    if (!marker.test(text)) bad("index.html: missing required marker " + label);
  }
  // Every OTHER served page has carried the same contract since 2026-07-31. This is
  // the shipped-artifact half of the gate build.ts step 7b enforces at write time,
  // the same two-moment arrangement HTML_MARKERS already uses.
  //
  // A page with a file in src/pages ships no twin: its .src.html redirects to that
  // file on GitHub (src/worker/lib/repo-twins.ts), so a shipped copy is the breach.
  // A generated page has no file to point at, so its twin is checked for EXISTENCE
  // and readability. Readability is the claim that matters: a twin that came back
  // minified would make View Source a dead link.
  try {
    const { readdir } = await import("node:fs/promises");
    const served = (await readdir(".build/public", { recursive: true }))
      .filter((rel) => rel.endsWith(".html") && !rel.endsWith(".src.html") && rel !== "index.html")
      .sort();
    let missing = 0,
      unbannered = 0,
      unreadable = 0,
      redirected = 0,
      shippedAnyway = 0;
    for (const rel of served) {
      const page = (await readFile(`.build/public/${rel}`)).toString("utf8");
      const twinRel = rel.replace(/\.html$/, ".src.html");
      if (!page.startsWith(`<!-- minified at deploy; readable source: /${twinRel} -->`)) unbannered++;
      if (existsSync(`src/pages/${rel}`)) {
        redirected++;
        if (existsSync(`.build/public/${twinRel}`)) shippedAnyway++;
        continue;
      }
      let twin;
      try {
        twin = (await readFile(`.build/public/${twinRel}`)).toString("utf8");
      } catch {
        missing++;
        continue;
      }
      // The claim is that the twin is the PRE-minification document, so the exact
      // test is that it does not itself carry the banner the minifier stamps on.
      //
      // A line-count comparison was the obvious heuristic and it was wrong: the
      // /writing Notepad pages hold their text inside a <textarea>, whose newlines
      // the minifier must preserve, so twin and page have the same line count and the
      // banner tipped it the wrong way. Minification is non-expanding, so the size
      // floor below is the honest sanity bound.
      if (twin.startsWith("<!-- minified at deploy;")) unreadable++;
      else if (twin.length < page.length - 120) unreadable++;
    }
    if (shippedAnyway) bad(`${shippedAnyway} pages with a file in src/pages still ship a .src.html copy`);
    else if (missing) bad(`${missing} of ${served.length - redirected} generated pages are missing their .src.html twin`);
    else if (unbannered) bad(`${unbannered} of ${served.length} served pages lack the minification banner`);
    else if (unreadable) bad(`${unreadable} of ${served.length} .src.html twins are not more readable than the page they twin`);
    else ok(`${served.length} served pages minified: ${redirected} link their src/pages file, ${served.length - redirected} ship a readable .src.html twin`);
  } catch (error) {
    bad(`page twins: could not verify (${error.message})`);
  }
  const sizes = compressedSizes(homepage);
  const overGzip = sizes.gzip > HTML_ENVELOPE.gzipKiB;
  const overBrotli = sizes.brotli > HTML_ENVELOPE.brotliKiB;
  const line = `index.html: ${homepage.length} B raw, ${fmt(sizes.gzip)} gzip, ${fmt(sizes.brotli)} Brotli (${HTML_ENVELOPE.role})`;
  if (overGzip || overBrotli) warn(`${line}; advisory envelope ${HTML_ENVELOPE.gzipKiB}/${HTML_ENVELOPE.brotliKiB} KiB gzip/Brotli`);
  else ok(`${line}; envelope ${HTML_ENVELOPE.gzipKiB}/${HTML_ENVELOPE.brotliKiB} KiB gzip/Brotli`);
}

console.log("");
if (fails.length) {
  console.error(`perf-budget: ${fails.length} breach(es) — GATE FAILED`);
  process.exit(1);
}
console.log(`perf-budget: hard checks green${warnings.length ? ` (${warnings.length} advisory warning${warnings.length === 1 ? "" : "s"})` : ""}`);
