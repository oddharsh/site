// build.ts: the site's one build step, and it runs only at deploy.
//
// Authoring stays buildless: everything in src/, public/, cal/ and serendipity/
// is committed readable and is the source of truth. This script orchestrates
// the build phases in tools/build/ to stage .build/public and the bundled
// Worker. Each minified asset has a readable twin (.src.*). A twin the build
// would copy untouched (the homepage, the scripts, the stylesheets) is a redirect
// to the file on GitHub (src/worker/lib/repo-twins.ts); the rest deploy beside
// what they twin.
//
//   bun run build                                         # stage .build/
//   bun run deploy:version                                # this build, the Build Output tree, then cf uploads
//
// THIS BUILD REQUIRES BUN: lib/link-integrity.ts and lib/csp-scan.ts parse with
// HTMLRewriter (available in Bun and workerd, not Node).

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { availableParallelism } from "node:os";
import { dirname, join, resolve } from "node:path";
import { constants as zlibConstants, zstdCompressSync } from "node:zlib";
import { engineVersions } from "spokeshave";
import site, { WORKER_SOURCE } from "../cloudflare.config.ts";
import {
  familyDeltaName,
  familyDictionaryName,
  pageDeltaName,
  pageSlug,
  parsePageSnapshot,
  parseShellAsset,
  shellDeltaName,
} from "../src/worker/lib/dictionary-names.ts";
import { taskRow } from "../src/worker/lib/explorer.ts";
import { buildCache, buildCacheEnabled, seedBuildCache } from "./lib/build-cache.ts";
import { phaseClock, phaseSummary } from "./lib/build-phases.ts";
import { browserJavaScripts, eraserIdentity } from "./lib/browser-source.ts";
import { clientScriptProblems, minifiedScripts, minifyInput, shellRankedFiles } from "./lib/client-assets.ts";
import { parseCss } from "./lib/css-parse.ts";
import { freshness, readPicks } from "./lib/minify-picks.ts";
import { replayBatch } from "./build/replay.ts";
import type { Replay } from "./build/replay.ts";
import { minifyJavaScript, OXC_MINIFY_OPTIONS } from "./lib/oxc-minify-options.ts";
import { chooseFamilyDictionary, FAMILY_REPORT, hash8, readCommittedFamily, readPreviousFamily } from "./lib/page-family.ts";
import { copyServedTree } from "./lib/served-tree.ts";
import { taskbarFloors } from "./lib/taskbar-floor.ts";
import { routeOf, twinLinkProblems } from "./lib/twin-links.ts";
import { bundleWorker } from "./lib/worker-bundle.ts";
import { compactStagedData, compressPagesAndDeltas, generateShellDeltas, precompressShellAssets, precompressTextTwins } from "./build/compress.ts";
import { generateFeeds, generateLlmsFull, injectArticleLdAll, installExplorerChrome, stageMarkdownTwins } from "./build/content.ts";
import { createEncoders, createHtmlTransforms, digestFile, resolveFromTools } from "./build/context.ts";
import type { BuildIO } from "./build/context.ts";
import { checkInvariants } from "./build/invariants.ts";
import { bakeHomepageGrid, generatePhotoAndTrustPages, generatePhotoIndexes, generateUpdatesAndRestorePages } from "./build/photos.ts";
import { cleanBuildDir, mirrorClientEdge, stageWorkerTrees, stripStagedSvgs, warmWasmTwins } from "./build/stage.ts";
import {
  applyNonBlockingShellCss,
  checkPerRequestRatchet,
  createNonBlockingApplier,
  extractAllQuizData,
  hashAndWireShellAssets,
  loadStagedPagesForTwinCheck,
  mangleClassNames,
  mangleCustomProperties,
  minifyHomepage,
  minifySharedStylesheets,
  minifyWorkerCss,
} from "./build/transforms.ts";
import { hashInlineScriptsForCsp, minifyOtherPages, verifyCitedRepoPaths, verifyInternalLinks } from "./build/verify-staged.ts";

const { phase, finish: finishPhases } = phaseClock();

const OUT = ".build";
const BUILD_NONCE = process.hrtime.bigint().toString(36);

// Size libuv's threadpool before the first async fs/zlib call so independent
// brotli q11 streams fan out across up to 8 cores.
process.env.UV_THREADPOOL_SIZE ||= String(Math.max(4, Math.min(8, availableParallelism())));

const io: BuildIO = {
  write: (path, data) => writeFile(path, data),
};

if (buildCacheEnabled()) {
  const seededFrom = await seedBuildCache();
  if (seededFrom !== null) console.log(`build cache: started from a clone of ${seededFrom}`);
}
const cache = buildCache({ enabled: buildCacheEnabled() });
const RUNTIME = `bun@${Bun.revision}`;
const { brotliQ11, twinHeadStart, zstdBatch } = createEncoders(cache, RUNTIME);
const minifyCss = (filename: string, sourceText: string): string => parseCss(filename, sourceText, { minify: true });

// ── invariants ───────────────────────────────────────────────────────────────
phase("invariants");
{
  const problems = clientScriptProblems(await readdir("src/client", { recursive: true }));
  if (problems.length) throw new Error(`client assets: ${problems.join("; ")}`);
}

// checkInvariants walks shellFiles() (gotcha 55), floors every scanned directory
// so a renamed tree cannot pass on zero files (gotcha 79), and hard-fails when
// any taskbar-floor copy matches nothing (gotcha 80).
const servedPlan = await checkInvariants(async (read, hard) => {
  const floors = new Map<string, string[]>();
  for (const f of ["src/styles/luna.css", "src/pages/index.html", "cal/src/templates.ts"]) {
    const found = taskbarFloors(await read(f));
    if (!found.length)
      hard.push(`${f}: no taskbar-floor calc found (a body height:calc(100dvh - …)), so the geometry check has nothing to compare against luna.css`);
    floors.set(f, found);
  }
  const floorVals = new Set([...floors.values()].flat());
  if (floorVals.size > 1)
    hard.push(
      `taskbar-floor disagrees across the critical-geometry copies (${[...floors].map(([f, v]) => `${f.split("/").pop()}: ${v.join(" | ")}`).join("; ")}) — luna.css and the inline copies must match`,
    );
  return [...floors.values()].flat().length;
});

// ── clean & stage ────────────────────────────────────────────────────────────
phase("clean .build");
const { sweep } = await cleanBuildDir(OUT);

phase("1 stage");
await Promise.all([
  mkdir(`${OUT}/public`, { recursive: true }),
  mkdir(`${OUT}/src`, { recursive: true }),
  mkdir(`${OUT}/cal`, { recursive: true }),
  mkdir(`${OUT}/serendipity`, { recursive: true }),
]);

const eraserSource = createHash("sha256").update(readFileSync("tools/lib/browser-source.ts")).digest("hex");
const ERASE = `browser-source ${eraserSource} ${eraserIdentity()}`;
const erase = async (sources: ReadonlyMap<string, string>): Promise<Map<string, string>> => {
  const islands = [...sources];
  const texts = await cache.memoBatch(ERASE, islands, async (missed) => {
    const erased = browserJavaScripts(new Map(missed.map((i) => islands[i])));
    return missed.map((i) => {
      const text = erased.get(islands[i][0]);
      if (text === undefined) throw new Error(`browser-source: no output for ${islands[i][0]}`);
      return text;
    });
  });
  return new Map(islands.map(([file], i) => [file, texts[i]]));
};

await Promise.all([copyServedTree(servedPlan, `${OUT}/public`, { erase }), stageWorkerTrees(OUT)]);
// Start replay as soon as the staged, type-erased sources are available.
async function prepareScripts() {
  const picks = process.env.MINIFY_PICKS === "off" ? null : readPicks();
  const pickVersions = await engineVersions();

  // Replaying 32 fresh picks was 3.0 s of a warm build's 8.3 s of CPU
  // (2026-12-26). A replay depends on the engines, this repo's replay code and
  // spokeshave's own source, whose package version is always 0.0.0.
  const spokeshaveSource = dirname(resolveFromTools("spokeshave"));
  const spokeshaveDigests = (await readdir(spokeshaveSource)).sort().map((file) => `${file} ${digestFile(join(spokeshaveSource, file))}`);
  const REPLAY = `minify-pick replay ${digestFile("tools/build/replay.ts")} ${digestFile("tools/lib/minify-picks.ts")} spokeshave ${spokeshaveDigests.join(" ")} ${JSON.stringify(pickVersions)} ${RUNTIME}`;

  const rows = await Promise.all(
    minifiedScripts().map(async (row) => {
      const src = await readFile(`${OUT}/public/${row.file}`, "utf8");
      const state = picks === null ? null : freshness(picks[row.file], src, pickVersions, row.module);
      return { ...row, src, state };
    }),
  );
  const jobs: Replay[] = rows.flatMap(({ file, module, src, state }) => (state?.kind === "fresh" ? [{ filename: file, module, src, pick: state.pick }] : []));
  const parts = jobs.map(({ filename, module, pick, src }) => [filename, String(module), JSON.stringify(pick), src]);
  const outputs = await cache.memoBatch(REPLAY, parts, (missed) => replayBatch(missed.map((i) => jobs[i])));
  const replayed = new Map(jobs.map(({ filename }, i) => [filename, outputs[i]]));
  return new Map(rows.map(({ file, src, state }) => [file, { src, state, code: replayed.get(file) }]));
}
const scripts = prepareScripts().then(
  (rows) => ({ rows }),
  (error: unknown) => ({ error }),
);
await warmWasmTwins(OUT, twinHeadStart);
await stripStagedSvgs(OUT, io);

// ── photo indexes, client edge, minifier setup, deploy-time pages ────────────
phase("1a photo indexes");
await generatePhotoIndexes(OUT, io);

phase("1b client edge");
await mirrorClientEdge(OUT, io);

phase("1c minifier setup");
const { readDocumentMemo, transformInlineHtmlBlocks, minifiedPage } = createHtmlTransforms(cache, minifyCss);

phase("1d homepage grid");
await bakeHomepageGrid(OUT, BUILD_NONCE, io, (grid, pool) => grid.deterministicTwelve(pool));

phase("1e photos + bot");
await generatePhotoAndTrustPages(OUT, BUILD_NONCE, io);

phase("1f updates + restore");
await generateUpdatesAndRestorePages(OUT, BUILD_NONCE, io);

// ── markdown twins, explorer chrome, llms-full ───────────────────────────────
phase("1g markdown twins");
let twinFiles: Map<string, string>;
// Every twin path the tree holds, the committed ones (/index.md) included, for
// the passage pack at 1i.
let twinPathsHeld: string[] = [];
{
  const { agentSurfacesWithoutTwin, buildTwins, checkTwinFacts, readManifest } = await import("./gen-md-twins.ts");
  const drift = checkTwinFacts(".");
  if (drift.length) {
    throw new Error("md twins: a hand-authored twin disagrees with the Worker that renders its page:\n  - " + drift.join("\n  - "));
  }
  const { files, skipped, generated, committed } = buildTwins(".", { generatedRoot: OUT, read: readDocumentMemo });
  const untwinned = agentSurfacesWithoutTwin(readManifest(".").surfaces, [...files.keys(), ...committed]);
  if (untwinned.length) {
    throw new Error(
      `md twins: agents:true surfaces with no Markdown twin: ${untwinned.join(", ")}. Give each a hand twin in src/content/md/ (a page baked after this step cannot be generated), declare the representation its route serves with mimeType, or drop flags.agents`,
    );
  }
  twinFiles = files;
  twinPathsHeld = [...files.keys(), ...committed].filter((rel) => rel.endsWith(".md"));
  await stageMarkdownTwins(OUT, files, skipped, generated, io);
}

await installExplorerChrome(OUT, twinFiles, io, (twin) => String(taskRow({ href: twin, label: "Read this as Markdown", glyph: "≡" })));
await generateLlmsFull(OUT, twinFiles, twinHeadStart, io);

// ── worker CSS + early bake launch ───────────────────────────────────────────
phase("5 worker css");
await minifyWorkerCss(OUT, minifyCss, io);

const BAKED = `${OUT}/baked`;
// The bake renders in a module graph of its own (Bun.ModuleGraph, bun 1.5),
// which evaluates every staged module afresh: it has to read lib/twins.ts as
// step 1g2 rewrote it and chrome.ts as step 5 minified it, both of which this
// process imported earlier (bake-worker-pages.ts says why). Until 2026-12-19 a
// child process gave it that fresh module cache. The graph's own `process`
// carries the bake's argv; everything else is shared with this process.
const bakeGraph = new Bun.ModuleGraph({
  globals: { process: Object.create(process, { argv: { value: [process.argv[0], "tools/bake-worker-pages.ts", OUT, BAKED] } }) },
});
// Settled into a value here, so a bake that fails before step 5b awaits it is
// not an unhandled rejection.
const bake = bakeGraph.import("./tools/bake-worker-pages.ts").then(
  () => null,
  (error: unknown) => error,
);

// ── feeds, search index, article-ld, homepage, shells, luna.css ──────────────
phase("1h feeds");
await generateFeeds(OUT, io);

phase("1i search index");
// This runs after 1g: a page rendered at 1e/1f has no prose file to index, so the
// surface registry's `searchIndex` flag declares it and its text is the Markdown
// twin 1g staged.
{
  const { buildSearchIndex, passageSources, stagedTwins } = await import("./generate-search-index.ts");
  const index = await buildSearchIndex(".", { read: readDocumentMemo, twin: stagedTwins(`${OUT}/public`) });
  if (index.records.length < 50) {
    throw new Error(`search index: only ${index.records.length} records (expected 50+) — did a ROOTS directory move, or site-manifest.json change shape?`);
  }
  const manual = index.records.filter((r) => r.kind === "utility").length;
  if (!manual) throw new Error("search index: no manifest-injected records — is site-manifest.json readable and are any surfaces still flagged searchIndex?");
  const searchIndex = JSON.stringify(index);
  await writeFile(`${OUT}/public/search-index.json`, searchIndex);
  twinHeadStart(searchIndex);
  // The same index as the Worker reads it (src/worker/lib/search-pack.ts): the
  // bodies kept as bytes a search decodes only for the rows it returns, and a
  // word index that says which bodies hold a term. Unpacked here and compared,
  // because a pack that drifted from the JSON would rank a different corpus
  // from the one /ask publishes, and nothing would say. The word index is held
  // to the regex the JSON path runs, on every 25th body word and its prefixes.
  const { packSearchIndex, unpackSearchIndex } = await import("../src/worker/lib/search-pack.ts");
  const pack = packSearchIndex(index);
  const unpacked = unpackSearchIndex(pack.buffer);
  if (JSON.stringify(unpacked.index) !== searchIndex) throw new Error("search index: search-index.pack does not unpack to search-index.json");
  const bodyWords = [...new Set(index.records.flatMap((r) => r.text.toLowerCase().split(/[^\p{L}\p{N}]+/u)))].filter((w, i) => w.length > 1 && i % 25 === 0);
  for (const term of bodyWords.flatMap((w) => [w, w.slice(0, 2), w.slice(0, 3), w.slice(-3)])) {
    const pattern = new RegExp(term, "i");
    const matches = unpacked.bodiesMatching(term);
    const wrong = index.records.find((r, at) => matches(at) !== pattern.test(r.text));
    if (wrong) throw new Error(`search index: the word index and the body text disagree on "${term}" in ${wrong.url}`);
  }
  await writeFile(`${OUT}/public/search-index.pack`, pack);
  console.log(
    `search index: ${index.records.length} records staged (${manual} from the surface registry), pack ${pack.length} bytes, ${bodyWords.length} body words checked against the word index`,
  );

  // The passages /ask and search_site quote (src/worker/lib/passages.ts), cut
  // from the twins 1g staged.
  const { buildPassagePack, readPassagePack } = await import("../src/worker/lib/passages.ts");
  const passagePack = buildPassagePack(await passageSources(`${OUT}/public`, twinPathsHeld));
  const { length: passages } = readPassagePack(passagePack).page;
  if (passages < 400) throw new Error(`passage pack: only ${passages} passages (expected 400+, 641 on 2026-12-15); did step 1g stop writing twins?`);
  await writeFile(`${OUT}/public/passages.pack`, passagePack);
  console.log(`passage pack: ${passages} passages, ${passagePack.length} bytes`);
}

await injectArticleLdAll(OUT, io);

phase("2 homepage");
await minifyHomepage(OUT, transformInlineHtmlBlocks, io);

phase("3 shells");
{
  const result = await scripts;
  if ("error" in result) throw result.error;
  const stalePicks: string[] = [];
  const minified = minifiedScripts().map(async ({ file, twin: srcPath, marker, module }) => {
    const prepared = result.rows.get(file);
    if (!prepared) throw new Error(`${file}: missing script input`);
    const { src, state } = prepared;
    let { code } = prepared;
    if ((await readFile(`${OUT}/public/${file}`, "utf8")) !== src) throw new Error(`${file}: source changed during script replay`);
    // The type-erased source, unserved: `bun run minify:pick` re-picks from exactly
    // these bytes. The readable twin is a redirect to src/client on GitHub.
    await mkdir(dirname(minifyInput(file)), { recursive: true });
    await writeFile(minifyInput(file), src);

    if (state?.kind === "stale") stalePicks.push(`${file} (${state.reason})`);
    if (code === undefined) {
      if (state?.kind === "fresh") throw new Error(`${file}: missing script replay`);
      code = module
        ? minifyJavaScript(`src/client/${file}`, src, { ...OXC_MINIFY_OPTIONS, module: true, mangle: { toplevel: true } })
        : minifyJavaScript(`src/client/${file}`, src);
    }
    const banner = `/*! minified at deploy - readable source: ${srcPath} */\n`;
    const min = banner + code;

    if (marker && !min.includes(marker)) {
      throw new Error(`${file}: minified output lost the "${marker}" marker`);
    }

    await writeFile(`${OUT}/public/${file}`, min);
    return `${file}: ${src.length} -> ${min.length} bytes (readable source: ${srcPath}, a redirect to the repository)`;
  });
  for (const line of await Promise.all(minified)) console.log(line);

  if (stalePicks.length) {
    console.log(
      `minify picks: ${stalePicks.length} script(s) shipped oxc output, since their pick is stale: ${stalePicks.join(", ")}. Run \`bun run minify:pick\` to re-pick.`,
    );
  }
}

phase("4 luna.css");
await minifySharedStylesheets(OUT, minifyCss, io);

// ── collect baked worker pages, mangle, extract quiz, inline critical css ────
phase("5b rendered pages");
{
  const bakeError = await bake;
  bakeGraph.dispose();
  if (bakeError !== null) throw new Error("static renders: tools/bake-worker-pages.ts failed", { cause: bakeError });
  for (const rel of await readdir(BAKED, { recursive: true })) {
    const from = `${BAKED}/${rel}`;
    if ((await stat(from)).isDirectory()) continue;
    await mkdir(resolve(OUT, "public", rel, ".."), { recursive: true });
    await rename(from, `${OUT}/public/${rel}`);
  }
  await rm(BAKED, { recursive: true, force: true });
  await checkPerRequestRatchet(OUT);

  const { pages, twinRoutes } = await loadStagedPagesForTwinCheck(OUT, twinFiles);
  const problems = twinLinkProblems(pages, twinRoutes);
  if (problems.length)
    throw new Error(`twin links: ${problems.length} page(s) do not advertise the Markdown twin the build wrote:\n  ${problems.join("\n  ")}`);
  const covered = pages.filter((p) => twinRoutes.includes(routeOf(p.rel))).length;
  if (covered < 30) throw new Error(`twin links: only ${covered} staged pages have a twin (expected 30+); did the walk or the twin set come back empty?`);
  console.log(`twin links: all ${covered} staged pages with a Markdown twin advertise it`);
}

const SHELL_RANKED = shellRankedFiles();

phase("5c custom properties");
await mangleCustomProperties(OUT, SHELL_RANKED, io);

phase("5e class names");
const { servedClass, proven: classNamesProven } = await mangleClassNames(OUT, SHELL_RANKED, cache, io);

phase("5d quiz data");
await extractAllQuizData(OUT, servedClass, io);

phase("5e build info");
{
  const { buildInfoFromEnv, bakeBuildInfo } = await import("./lib/build-info.ts");
  const info = buildInfoFromEnv(process.env);
  const p = `${OUT}/src/worker/lib/build-info.ts`;
  await writeFile(p, bakeBuildInfo(await readFile(p, "utf8"), info));
  console.log(info ? `build-info: ${info.commit.slice(0, 12)} on ${info.branch ?? "?"}` : "build-info: not a Workers Builds build, BUILD_INFO stays null");
}

phase("5f non-blocking shell css");
await applyNonBlockingShellCss(OUT, createNonBlockingApplier(OUT, servedClass), io);

// ── hash shell assets, shell compression + deltas ────────────────────────────
phase("6 hash shell assets");
await hashAndWireShellAssets(OUT, io);

phase("7 shell q11 + deltas");
{
  const { files, twinSizes } = await precompressShellAssets(OUT, brotliQ11, io);

  // Feature-detect zstd dictionary support rather than version-sniffing.
  const ZSTD_DICTIONARY_NODE_FLOOR = 24;
  const probe = Buffer.from("the quick brown fox jumps over the lazy dog ".repeat(200));
  const withDict = zstdCompressSync(probe, { dictionary: probe, params: { [zlibConstants.ZSTD_c_compressionLevel]: 19 } });
  const noDict = zstdCompressSync(probe, { params: { [zlibConstants.ZSTD_c_compressionLevel]: 19 } });
  if (withDict.length >= noDict.length * 0.5) {
    throw new Error(
      `zstd dictionary compression is not honored by ${process.version} ` +
        `(probe: ${withDict.length} bytes with a dictionary vs ${noDict.length} without; expected a collapse). ` +
        `Node ${ZSTD_DICTIONARY_NODE_FLOOR}+ is required for the dictionary option; see .node-version. ` +
        `Shell deltas would silently ship as no-ops.`,
    );
  }

  await generateShellDeltas(OUT, files, twinSizes, zstdBatch, io, {
    parseShellAsset,
    shellDeltaName: (asset, tag) => shellDeltaName(asset, tag),
  });
}

// ── minify remaining pages, verify links & repo paths, hash inline CSP ───────
phase("7b minify pages");
await minifyOtherPages(OUT, minifiedPage, io);

phase("7b links");
await verifyInternalLinks(OUT);

// 7b-paths catches stale repo citations (e.g. /terminal/radar once printed
// `node tools/photos/radar-sample.mjs` long after that file became .ts).
phase("7b paths");
await verifyCitedRepoPaths(OUT);

phase("7c csp");
await hashInlineScriptsForCsp(OUT, io);

// ── page q11 + site-page dictionary + deltas ─────────────────────────────────
// Derives the site-page corpus, chooses between the committed site-page dictionary
// and the fresh candidate, and emits per-page (src/dict/p-dict) and family deltas.
phase("8 page q11 + deltas");
await compressPagesAndDeltas(OUT, "src/dict/p-dict", brotliQ11, zstdBatch, io, {
  parsePageSnapshot,
  pageSlug: (page) => pageSlug(page),
  pageDeltaName: (slug, tag) => pageDeltaName(slug, tag),
  readCommittedFamily: () => readCommittedFamily(),
  readPreviousFamily: () => readPreviousFamily(),
  familyDeltaName: (hash, tag) => familyDeltaName(hash, tag),
  chooseFamilyDictionary: (opts) => chooseFamilyDictionary(opts),
  familyNameFor: (dictionary) => familyDictionaryName(hash8(dictionary)),
  familyReportPath: FAMILY_REPORT,
});

// ── compact JSON/XML + text twins ────────────────────────────────────────────
phase("compact data");
await compactStagedData(OUT, io);

phase("text twins");
{
  const TWINNED = [
    /^(?:garage|lwe|pixel-peeper|access|dotfiles|friends)\/.+\.(?:md|txt|xml|json|js|css|wasm)$/,
    /^(?:garage|lwe|pixel-peeper|access|dotfiles|friends)\/.+\.src\.html$/,
    /^writing\/[^/]+\.(?:json|txt|xml)$/,
    /^images\/(?:meta\/)?[^/]+\.json$/,
    /^[^/]+\.md$/,
    /^[^/]+\.src\.(?:html|js|css)$/,
    /^\.well-known\/(?!agent-card\.json$).+\.(?:json|md)$/,
    /^(?:search-index\.json|llms\.txt|llms-full\.txt|sitemap\.xml|resume\.json)$/,
    /^section-icons\/[^/]+\.svg$/,
    /^(?:writing|lens|serendipity)\/.+\.src\.html$/,
  ];
  await precompressTextTwins(OUT, brotliQ11, TWINNED, io);
}

// ── await class-name proof, bundle Worker, finish ────────────────────────────
phase("5e class-name proof");
await classNamesProven;

phase("9 worker bundle");
{
  const { bytes, modules } = await bundleWorker(`${OUT}/${WORKER_SOURCE}`, site.worker.entrypoint);
  console.log(`worker-bundle: ${modules} modules -> ${site.worker.entrypoint}, ${(bytes / 1024).toFixed(1)}KB`);
}

phase("sweep old build");
await sweep;

phase("cache prune");
const pruned = await cache.prune();
{
  const rows = finishPhases();
  const { hits, misses } = cache.stats();
  console.log(
    buildCacheEnabled()
      ? `build cache: ${hits} hits, ${misses} encoded${pruned ? `, ${pruned} stale entries pruned` : ""}`
      : `build cache: off (CI or BUILD_CACHE=0), ${misses} encoded`,
  );
  await writeFile(`${OUT}/phases.json`, JSON.stringify(rows, null, 2) + "\n");
  console.log(phaseSummary(rows));
}
console.log(`staged ${OUT}/ - upload with: bun run deploy:version (bundles with Bun, uploads with cf)`);
