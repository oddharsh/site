// build.ts: the site's one build step, and it runs only at deploy.
//
// Authoring stays buildless: everything in src/, public/, cal/ and serendipity/
// is committed readable and is the source of truth. This script stages the
// served tree (tools/lib/served-tree.ts) plus the Worker and its two embedded
// application modules under .build/, and minifies the client scripts, the
// stylesheets and the HTML pages; images and _headers ship byte-identical to
// git. Each transformed asset gets a readable twin, because View Source is part
// of the product and minification must not cost it. A twin the build would copy
// untouched (the homepage, the stylesheets) is a redirect to the file on GitHub
// (src/worker/lib/repo-twins.ts); the rest deploy alongside what they twin.
//
// Step 1b also injects the client-edge CSS mirror, derived from luna.css, into
// the staged pages that still carry their own window geometry: the homepage,
// which loads luna without blocking first paint, and cal's templates. It is one
// commented line, and the line says where it came from.
//
//   bun run build                                         # stage .build/
//   bun run deploy:version                                # this build, the Build Output tree, then cf uploads
//
// THIS BUILD REQUIRES BUN. `lib/link-integrity.ts` parses each document with
// HTMLRewriter, which bun and workerd have and node does not, so `node
// tools/build.ts` dies with `ReferenceError: HTMLRewriter is not defined`
// before anything is written. That line read `node tools/build.ts` until
// 2026-08-24 and had been wrong since 2026-08-20; copying it took the nightly
// dictionary roll down for three nights. BUILD_COMMAND (tools/lib/site-config.ts)
// is `bun tools/build.ts`, so the pinned bun is what compiles production too.

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { availableParallelism } from "node:os";

// One nonce per build for the dynamic imports below: the staged worker modules
// are rewritten in place by later steps, so each import site needs a fresh URL.
const BUILD_NONCE = process.hrtime.bigint().toString(36);
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { cp, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { brotliCompress, brotliCompressSync, brotliDecompressSync, constants as zlibConstants, zstdCompressSync, zstdDecompressSync } from "node:zlib";
import { siteConfig } from "./lib/site-config.ts";
import { AUTHORED_ROOTS, copyServedTree, planServedTree, ServedTreeCollision } from "./lib/served-tree.ts";
import type { ServedTreePlan } from "./lib/served-tree.ts";
import { transform as transformCss } from "lightningcss";
import { minifySync } from "oxc-minify";
import { minifyJavaScript, OXC_MINIFY_OPTIONS } from "./lib/oxc-minify-options.ts";
import { engineVersions } from "spokeshave";
import { freshness, readPicks, replayPick } from "./lib/minify-picks.ts";
import { readManifest, workerModule, navFenceBody, readFenceBody, runProfilesBody } from "./gen-manifest.ts";
import { parseCss } from "./lib/css-parse.ts";
import { spliceMinLiterals } from "./lib/css-literal.ts";
import { isJsonScriptType, minifyJsonScript } from "./lib/json-script.ts";
import { HTML_MARKERS } from "./lib/html-markers.ts";
import { buildExifIndex, buildImageFingerprints, serializeExifIndex, serializeFingerprints } from "./lib/photo-indexes.ts";
import { buildPhotoSearchIndex, encodePhotoSearchIndex } from "../src/worker/lib/photo-search.ts";
import { dictionaryTag, frameDcz } from "./lib/dcz.ts";
import {
  DCZ_ZSTD_LEVEL,
  familyDictionaryName,
  pageDeltaName,
  pageSlug,
  parsePageSnapshot,
  parseShellAsset,
  shellDeltaName,
} from "../src/worker/lib/dictionary-names.ts";
import { chooseFamilyDictionary, FAMILY_DICT_DIR, FAMILY_DICT_SIZE, FAMILY_FRESH, FAMILY_REPORT, hash8, readCommittedFamily } from "./lib/page-family.ts";
import type { FamilyReport } from "./lib/page-family.ts";
import { trainFamilyDictionary } from "./lib/family-trainer.ts";
import { unpackHistogram } from "./photos/build-histogram-index.ts";
import { clientScriptProblems, MINIFY_INPUT_DIR, minifiedScripts, minifiedStyles, minifyInput, shellRankedFiles } from "./lib/client-assets.ts";
import { inTestsDir } from "./lib/test-roots.ts";
import { hashClientAssets } from "./lib/hash-client-assets.ts";
import { foldLongProse } from "./lib/prose-fold.ts";
import { pauseBelowFirstScreen, repauseAfterFirstFold } from "./lib/parser-pause.ts";
import { NON_BLOCKING_PAGES, nonBlocking } from "./lib/critical-css.ts";
import { taskbarFloors } from "./lib/taskbar-floor.ts";
import { minifyHtml } from "./lib/html-minify.ts";
import { patchStaticShell, renderDesktopArtifacts, staticShellPages } from "../tools/photos/gen-desktop-partial.ts";
import { phaseClock, phaseSummary } from "./lib/build-phases.ts";
import { cloneTree } from "./lib/clone-tree.ts";
import { bundleWorker } from "./lib/worker-bundle.ts";
import site, { WORKER_SOURCE } from "../cloudflare.config.ts";
import { browserJavaScripts } from "./lib/browser-source.ts";
import { repoPathTokens } from "./lib/repo-path-tokens.ts";
import { buildCache, buildCacheEnabled, sourceDigest } from "./lib/build-cache.ts";
import { readDocument } from "./lib/html-to-md.ts";
import { zstdCompressDictionaryBatch } from "./lib/zstd-batch.ts";
import type * as albumsModule from "../src/worker/albums.ts";

const { phase, finish: finishPhases } = phaseClock();

const OUT = ".build";
// Every q11 file below is independent, but node:zlib's callback API shares
// libuv's four-thread default. Let clean builds use the same eight-core ceiling
// as the zstd batch while preserving an explicit caller override and libuv's
// four-thread floor on smaller CI hosts. This must run before the first async fs
// or zlib operation, when libuv fixes the process-wide pool size.
process.env.UV_THREADPOOL_SIZE ||= String(Math.max(4, Math.min(8, availableParallelism())));
const brotliCompressAsync = promisify(brotliCompress);

// q11 dominates clean builds, so use zlib's callback path to run independent
// files in the libuv pool. Promise.all preserves input order, and the callback
// and sync APIs produced a byte-identical staged tree in the 2026-08-15 trial.
// Keep the dcz encoder synchronous: its async API changed every `.dcz` byte.
function compressQ11(bytes) {
  return brotliCompressAsync(bytes, {
    params: {
      [zlibConstants.BROTLI_PARAM_QUALITY]: 11,
      // 24 is the largest window legal for Content-Encoding: br (RFC 7932 §4).
      [zlibConstants.BROTLI_PARAM_LGWIN]: 24,
      [zlibConstants.BROTLI_PARAM_SIZE_HINT]: bytes.length,
    },
  });
}
// Every q11 twin and every zstd frame goes through this cache
// (tools/lib/build-cache.ts). An encoder's name carries the runtime build and
// its settings, so changing either misses every entry. Brotli's settings are
// named by compressQ11's own source text, so an edit there cannot forget the key.
const cache = buildCache({ enabled: buildCacheEnabled() });
const RUNTIME = `bun@${Bun.revision}`;
const Q11 = {
  name: `brotli ${createHash("sha256").update(compressQ11.toString()).digest("hex")} ${RUNTIME}`,
  keyOf: (bytes: Buffer) => [bytes],
  verify: (bytes: Buffer, out: Buffer) => brotliDecompressSync(out).equals(bytes),
  // one file per call, so independent files still fan out across the zlib pool
  encode: async ([bytes]: Buffer[]) => [await compressQ11(bytes)],
};
const brotliQ11 = async (bytes: Buffer): Promise<Buffer> => (await cache.many([bytes], Q11))[0];
// Give a big twin a head start. /llms-full.txt and /search-index.json hold every
// page's text, so any edit changes both, and each is one q11 stream of about
// 600 KB that no thread pool can split: 650 ms that, started at the text-twin
// step, was most of an edited rebuild's wait. Started where the file is written,
// it runs on a pool thread through steps 2 to 8, and the text-twin step asks
// for the same bytes, gets the same key and joins it. A later step that changed
// the file would change the key, and the twin would compress afresh.
const twinHeadStart = (body: string | Buffer) => {
  brotliQ11(Buffer.isBuffer(body) ? body : Buffer.from(body)).catch(() => {});
};
// A dictionary is keyed by its digest, computed once per buffer: the family
// dictionaries recur in every page's job.
const digests = new WeakMap<Uint8Array, string>();
const digestOf = (bytes: Uint8Array) => {
  let d = digests.get(bytes);
  if (!d) digests.set(bytes, (d = createHash("sha256").update(bytes).digest("hex")));
  return d;
};
type ZstdJob = { bytes: Uint8Array; dictionary: Uint8Array };
const ZSTD = {
  name: `zstd level${DCZ_ZSTD_LEVEL} raw-dictionary ${RUNTIME}`,
  keyOf: ({ bytes, dictionary }: ZstdJob) => [digestOf(dictionary), bytes],
  verify: ({ bytes, dictionary }: ZstdJob, out: Buffer) => zstdDecompressSync(out, { dictionary }).equals(bytes),
  encode: (jobs: ZstdJob[]) => zstdCompressDictionaryBatch(jobs),
};
const zstdBatch = (jobs: ZstdJob[]) => cache.many(jobs, ZSTD);

// The dcz encoder (frameDcz, dczEncode, dczEncodeBatch) is tools/lib/dcz.ts, and
// the names its output is written under are src/worker/lib/dictionary-names.ts,
// the same module the Worker looks them up with.

// Parse host-shaped CSP sources before comparing DNS labels. A raw substring
// test is both imprecise and security-shaped: `cloudflareinsights.com.evil`
// contains the retired domain text but is not beneath that domain, while an
// arbitrary subdomain of cloudflareinsights.com is. Keep that distinction
// explicit so this invariant checks origins rather than URL spelling.
function containsRetiredRumHost(source) {
  // A hostname is lowercased before its labels are compared, and the candidate
  // pattern admits no escape that could spell one, so without these letters in
  // any case there is nothing to find. It skips a URL parse per dotted word.
  if (!/cloudflareinsights/i.test(source)) return false;
  const candidates = source.match(/\b(?:https?:\/\/)?(?:\*\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)+(?::\d+)?/gi) || [];
  for (const candidate of candidates) {
    const withoutWildcard = candidate.replace(/^\*\./, "");
    let hostname;
    try {
      hostname = new URL(/^[a-z]+:\/\//i.test(withoutWildcard) ? withoutWildcard : `https://${withoutWildcard}`).hostname.toLowerCase();
    } catch {
      continue;
    }
    const labels = hostname.split(".");
    if (labels.at(-2) === "cloudflareinsights" && labels.at(-1) === "com") return true;
  }
  return false;
}

// What used to be www/ is THREE authored roots now, so anything that used to
// walk www/ walks all of them. Keeping this in one place is the point: a check that
// walks only some of the roots reports a clean tree it never fully read, which
// is the quietest way for one of these tripwires to stop meaning anything.
// The list is a projection of tools/lib/served-tree.ts's one declaration: the
// roots that were www/. The client and stylesheet roots stage too, and a
// tripwire that wants them names them itself.
const SERVED_SOURCES = AUTHORED_ROOTS;
const servedFiles = async (filter?: (rel: string) => boolean): Promise<string[]> => {
  const out: string[] = [];
  for (const root of SERVED_SOURCES) {
    for (const rel of await readdir(root, { recursive: true })) {
      if (filter && !filter(rel)) continue;
      out.push(`${root}/${rel}`);
    }
  }
  return out;
};
// The two roots SERVED_SOURCES leaves out: client islands and stylesheets.
// Recursive, because src/client/garage/ and src/client/lwe/ serve at /garage/
// and /lwe/. Every tripwire that reads these roots reads them through here;
// until 2026-10-08 the taste scan never named them at all, so a web font in
// prose.css built clean, and the flat readdirs elsewhere missed both subtrees
// (gotcha 55).
const shellFiles = async (): Promise<string[]> => [
  ...(await readdir("src/client", { recursive: true }))
    .filter((r) => /\.(?:js|ts)$/.test(r) && !r.endsWith(".d.ts") && !inTestsDir(r))
    .map((r) => `src/client/${r}`),
  ...(await readdir("src/styles", { recursive: true })).filter((r) => r.endsWith(".css")).map((r) => `src/styles/${r}`),
];

// One array-of-strings, read out of a wrangler config's source text by key.
//
// GENERIC because each hand-rolled copy of this regex is one more place to be
// subtly different from the others. Two readers share it now: invariant #1 and
// the link resolver in step 7b.
//
// The `//`-to-end-of-line strip dates from when the input was hand-written
// JSONC whose comments QUOTED VALUES (a note naming retired /lens rows read as
// live rows). siteConfigText below is formatted JSON with no comments, so the
// strip is a guard now; it is safe because no run_worker_first row is a path
// that can contain "//".
//
// Returns [] when the key is absent, which is why every caller floors on the
// length rather than trusting a clean-looking comparison of two empty lists.
const jsoncStringArray = (configSrc: string, key: string): string[] => {
  const block = (configSrc.match(new RegExp(`"${key}"\\s*:\\s*\\[([\\s\\S]*?)\\]`)) || [, ""])[1];
  return [...block.replace(/\/\/[^\n]*/g, "").matchAll(/"([^"]+)"/g)].map((m) => m[1]);
};

// The run_worker_first allowlist. Entries starting with "!" are wrangler's
// negation form and are left in; a caller wanting only positive patterns filters
// them itself.
const runWorkerFirst = (configSrc: string): string[] => jsoncStringArray(configSrc, "run_worker_first");

// The site config as TEXT, for the readers above. cloudflare.config.ts replaced
// wrangler.jsonc on 2026-09-28, and this is its legacy-shape projection
// (tools/lib/site-config.ts) pretty-printed: formatted JSON is valid JSONC, so
// jsoncStringArray reads it exactly as it read the hand-written file, with no
// second parser for the TypeScript.
const siteConfigText = async (): Promise<string> => JSON.stringify(await siteConfig(), null, 2);

// ── deploy-time invariant tripwires (explore-unknowns, phase A) ──────────────
// Silent-failure classes this codebase has hit or is one careless edit from
// hitting. They live here because build.ts runs before every upload and deploy
// (BUILD_COMMAND), so no release path can skip them. The deterministic
// checks HARD-BLOCK the build; the ones that compare derived or duplicated text
// or make a taste call only WARN (exit 0), because a false positive on the
// release path would get the whole guard commented out.
async function checkInvariants() {
  // Every check here only reads, so a file is read once however many checks
  // look at it: #3, #9 and #10 all walk the served pages, and #9 and #10 the
  // Worker. A failed read is remembered too, and still throws for each caller.
  const reads = new Map<string, Promise<string>>();
  const read = (p: string): Promise<string> => {
    let text = reads.get(p);
    if (!text) reads.set(p, (text = readFile(p, "utf8")));
    return text;
  };
  // A loop's files read concurrently, in its own order; null where a read fails.
  const readAll = (files: string[]): Promise<(string | null)[]> => Promise.all(files.map((f) => read(f).catch(() => null)));
  // Annotated because a bare `[]` infers never[], which makes EVERY `.push(msg)`
  // in this function a TS2345.
  const hard: string[] = [],
    warn: string[] = [];

  // 0 (hard) — the authored roots merged into .build/public have no file-path
  // collisions. A served path belongs to exactly one authored root, and the
  // planner (tools/lib/served-tree.ts) is what refuses a second owner, naming
  // the path. The plan it returns is the one step 1 copies below, and the one
  // local dev symlinks (tools/dev-stage.ts).
  let servedPlan: ServedTreePlan | null = null;
  try {
    servedPlan = await planServedTree();
  } catch (error) {
    if (!(error instanceof ServedTreeCollision)) throw error;
    hard.push(error.message);
  }

  // 1 (hard) — every route the Worker dispatches is covered by the
  // run_worker_first allowlist the deployed config actually carries, or that
  // route silently serves static. Exact paths are checked as themselves and each
  // prefix route by its `probe`, a real path it answers.
  //
  // Read from src/worker/routes.ts since 2026-10-02, by IMPORT. Until then this
  // regex-scraped index.ts for ROUTE_TABLE and PREFIX, and the declaration moved
  // under the scanner twice (2026-08-19 and 2026-08-20) with the regex capturing
  // nothing both times; only the floor noticed. The allowlist is derived from the
  // same list now, so what this still guards is the WIRING: a config that stops
  // using RUN_WORKER_FIRST, or a projection that drops rows on the way to
  // wrangler. Allowlist globs are matched as patterns, never required literally.
  const wrangler = await siteConfigText();
  const routeModule = await import(pathToFileURL(resolve("src/worker/routes.ts")).href);
  const routeKeys: readonly string[] = routeModule.EXACT_PATHS;
  const prefixProbes: string[] = routeModule.PREFIX_ROUTES.map((r) => r.probe);
  if (routeKeys.length < 60) hard.push(`route invariant read only ${routeKeys.length} exact routes from routes.ts — the list has lost its routes`);
  const allow = runWorkerFirst(wrangler);
  if (allow.length < 60)
    hard.push(`route invariant scanned only ${allow.length} run_worker_first entries — the scanner has lost the allowlist, not the config its rules`);
  for (const p of routeModule.uncoveredRoutes(allow)) hard.push(`route ${p} is not in wrangler run_worker_first (route would silently serve static)`);

  // 2 (hard) — wherever a worker emits a CSP with a style-src, it includes
  // 'self'. cal emits no CSP and passes vacuously (this is the exact thing that
  // blanked serendipity's taskbar).
  for (const f of ["public/_headers", "src/worker/lib/security.ts", "serendipity/serendipity.ts", "cal/src/templates.ts", "cal/src/index.ts"]) {
    let s;
    try {
      s = await read(f);
    } catch {
      continue;
    }
    for (const m of s.matchAll(/style-src([^;'"]*(?:'[^']*')?[^;'"]*)*/g)) {
      const dir = m[0];
      if (!dir.includes("'self'")) hard.push(`${f}: a CSP style-src omits 'self' (would block /luna.css): ${dir.slice(0, 60)}`);
    }
  }

  // 3 (hard) — nothing re-opts this site into View Transitions by accident.
  // The three white-blink rules this tripwire used to pin are gone with the
  // transition itself (2026-07-30); the inverse check is what protects the
  // choice now. The failure mode it guards is a page-level `@view-transition`
  // creeping back in, since the opt-in is per-document: one page carrying it
  // does nothing on its own, but two adjacent ones silently restore the
  // cross-document transition on the navigations between them, with none of
  // the choreography (or the white-blink fixes) that used to make it safe.
  // /garage/vt-check + /garage/vt-b are the deliberate exception: a self-
  // contained diagnostic pair that probes the PLATFORM, wired to no shell.
  const VT_DIAGNOSTIC = /^garage\/vt-(check|b)\.html$/;
  const vtSources = [
    ...(await servedFiles((r) => /\.(html|css|js)$/.test(r) && !VT_DIAGNOSTIC.test(r))),
    ...(await shellFiles()),
    "cal/src/templates.ts",
    "serendipity/serendipity.ts",
    "pipelines/lwe/generate.ts",
  ];
  const vtTexts = await readAll(vtSources);
  for (const [i, f] of vtSources.entries()) {
    const s = vtTexts[i];
    if (s === null) continue;
    // Stripping comments only removes text, so a file that never spells
    // "@view-transition" cannot match below, and most files skip the strip:
    // the line-comment regex alone was 53 ms of this phase on 2026-10-08.
    if (!s.includes("@view-transition")) continue;
    // Look at CSS only. /garage/horizon documents this decision at length and
    // quotes the at-rule inside <code>, so a whole-file grep flags the page
    // explaining why the rule is gone — a guard that fires on its own
    // documentation gets muted, the same reasoning as the font-law scan below.
    // For HTML that means <style> bodies; elsewhere the file minus its comments
    // (templates.ts / serendipity.ts / generate.ts carry CSS in template literals).
    const css = f.endsWith(".html")
      ? [...s.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/gi)].map((m) => m[1]).join("\n")
      : s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
    if (/@view-transition\s*\{/.test(css)) hard.push(`${f}: re-opts into View Transitions (@view-transition), removed site-wide 2026-07-30`);
  }
  const luna = await read("src/styles/luna.css");

  // 3b (hard) — luna.css parses as valid CSS. A botched find-replace in v143
  // wrapped several .window/.xp-button declarations in :where(...) and left
  // unbalanced parens; esbuild only WARNS (never throws) and the served bytes
  // are byte-identical to git, so the corruption shipped silently for three
  // releases (the .window box-shadow + the whole .xp-button base rule dropped
  // from the CSSOM). Transform as CSS and block on any warning.
  try {
    const res = transformCss({ filename: "src/styles/luna.css", code: Buffer.from(luna), minify: false });
    for (const w of res.warnings) hard.push(`luna.css CSS parse warning: ${w.message}${w.loc ? ` (line ${w.loc.line})` : ""}`);
  } catch (e) {
    hard.push(`luna.css failed to parse as CSS: ${e.message.split("\n")[0]}`);
  }

  // 4 (hard) — the checked-in desktop shell is the exact projection of
  // shell-data.ts + site-manifest.json. The old count proxy let a whole page
  // keep an older taskbar as long as the central partial had the right number
  // of pins; /access did exactly that and silently missed /terminal. Render the
  // canonical artifacts in memory and compare every consumer byte-for-byte.
  try {
    const artifacts = renderDesktopArtifacts();
    if ((await read("src/worker/lib/desktop.ts")) !== artifacts.moduleSource) {
      hard.push("lib/desktop.js drifted from shell-data.ts/site-manifest.json — run bun run gen:shell");
    }
    if ((await read("public/icons.svg")) !== artifacts.sprite) {
      hard.push("icons.svg drifted from shell-data.ts — run bun run gen:shell");
    }
    for (const [name, svg] of Object.entries(artifacts.favicons)) {
      if ((await read(`public/section-icons/${name}.svg`)) !== svg) {
        hard.push(`section-icons/${name}.svg drifted from shell-data.ts — run bun run gen:shell`);
      }
    }
    for (const file of staticShellPages()) {
      const source = await read(file);
      if (patchStaticShell(source, artifacts) !== source) {
        hard.push(`${file}: static desktop partial drifted — run bun run gen:shell`);
      }
    }
  } catch (e) {
    hard.push(`desktop generator freshness check could not run: ${e.message}`);
  }

  // 5 (hard) — the taskbar floor. luna.css owns it, and every page that links
  // luna render-blocking gets it at first paint with nothing inline. Two
  // documents still carry their own copy of the geometry: the homepage, which
  // loads luna non-blocking (the media=print flip), and cal's templates. A copy
  // whose floor disagrees with luna.css lands a different window height at
  // first paint than after luna applies, so every copy must match.
  //
  // The copies spell it differently (a --taskbar-h token in two, the arithmetic
  // written out in cal), so lib/taskbar-floor.ts resolves each to a canonical
  // sum before comparing. A listed file with NO floor fails rather than warns:
  // this check matched nothing from #1369 (2026-10-16) to 2026-10-17 while
  // every build printed the warning (gotcha 80).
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

  // 5b (hard) — the client edge (luna.css, search "THE CLIENT EDGE") is authored
  // exactly once and injected into the staged pages by clientEdgeMirror() below.
  // If the declaration can't be found in luna.css there is nothing to inject and
  // every page silently loses its first-paint mirror, so this blocks rather than
  // warns: a missing rule here is a rename or a bad edit, not a taste call.
  if (!clientEdgeDecl(await read("src/styles/luna.css")))
    hard.push(
      'luna.css: the client-edge declaration went missing (search "THE CLIENT EDGE") — build.ts injects it into every windowed page and has nothing to inject',
    );

  // 6 — RETIRED 2026-10-01. It diffed a hand-kept local-dev config against this
  // one. Local dev is config/dev/ now, which SPREADS cloudflare.config.ts, so
  // there is no second copy to drift, and
  // contract-the-dev-config-only-overrides-the-overlay holds the overlay to
  // that. The number stays retired rather than reused, so older notes that cite
  // "invariant #6" still point at something that explains itself.

  // 7 (hard) — every agent-skills digest matches the file it points at. The
  // discovery schema invites clients to verify these, so a stale digest doesn't
  // read as "the author forgot": it reads as tampering, and the skill gets
  // rejected. Editing SKILL.md without regenerating index.json already shipped
  // that state once, so the check belongs on the one unbypassable deploy path.
  let skillsChecked = 0;
  try {
    const idx = JSON.parse(await read("public/.well-known/agent-skills/index.json"));
    for (const s of idx.skills || []) {
      const path = "public" + new URL(s.url).pathname;
      const actual =
        "sha256:" +
        createHash("sha256")
          .update(await readFile(path))
          .digest("hex");
      if (s.digest !== actual)
        hard.push(
          `agent-skills: ${s.name} digest is stale — index.json says ${s.digest.slice(0, 20)}…, ${path} hashes to ${actual.slice(0, 20)}… (regenerate index.json)`,
        );
      skillsChecked++;
    }
  } catch (e) {
    warn.push(`agent-skills digest check could not run: ${e.message}`);
  }

  // 7b (hard) — browser RUM was removed on 2026-08-11. Keep all four runtime
  // surfaces absent together: the homepage loader, the Worker proxy/collector,
  // the asset-dispatch allowlists, and any third-party CSP allowance. A partial
  // restoration recreates the exact failure this check now guards against: a
  // browser loading a beacon whose collector route 404s.
  try {
    const runtimeFiles = ["src/pages/index.html", "src/worker/index.ts", "cloudflare.config.ts", "config/dev/cloudflare.config.ts"];
    const forbidden = ["/ledger/rum", "data-cf-beacon", "cloudflareinsights.com"];
    for (const name of runtimeFiles) {
      const source = await read(name);
      for (const marker of forbidden) {
        if (source.includes(marker)) hard.push(`${name}: browser RUM is retired; remove ${marker}`);
      }
    }
    // Either extension: the Worker is TypeScript now, so a resurrected proxy
    // would be rum.ts and a check pinned to .js would wave it through.
    if ((await readdir("src/worker")).some((f) => f === "rum.js" || f === "rum.ts")) {
      hard.push("src/worker/rum.js: browser RUM is retired; remove the proxy module");
    }
    for (const [name, text] of [
      ["public/_headers", await read("public/_headers")],
      ["src/worker/lib/security.ts", await read("src/worker/lib/security.ts")],
    ]) {
      if (containsRetiredRumHost(text)) {
        hard.push(`${name}: browser RUM is retired; remove the Cloudflare Insights CSP allowance`);
      }
    }
  } catch (e) {
    warn.push(`no-RUM check could not run: ${e.message}`);
  }

  // 8 (hard) — the site surface registry (site-manifest.json) is the single truth
  // for which pages exist and where they show. Its two GENERATED projections must
  // match a fresh regen, and its three HAND-authored consumers (nav's Run palette,
  // sitemap.xml, the garage gallery) must agree with the registry's flags. This is
  // the check that would have caught the 10-vs-12-vs-15 garage drift these three
  // surfaces had accumulated before the manifest existed.
  let manifestChecked = 0,
    pagesWalked = 0;
  try {
    const { surfaces } = readManifest();
    const nav = await read("src/client/nav-run.ts");
    const desktop = await read("src/worker/lib/desktop.ts");

    // 8a — generated projections match `bun run gen:manifest` output exactly.
    const modActual = (await read("src/worker/lib/site-manifest.ts")).trim();
    if (modActual !== workerModule(surfaces).trim()) hard.push("lib/site-manifest.js drifted from site-manifest.json — run bun run gen:manifest");
    for (const [section, marker] of [
      ["garage", "garage-pages"],
      ["lwe", "lwe-pages"],
    ]) {
      if (readFenceBody(nav, marker) !== navFenceBody(surfaces, section))
        hard.push(`nav-run.js generated:${marker} drifted from site-manifest.json — run bun run gen:manifest`);
    }
    if (readFenceBody(nav, "run-profiles") !== runProfilesBody()) hard.push("nav-run.js profiles drifted from shell-data.ts — run bun run gen:manifest");

    const navPagesBlock = (nav.match(/var PAGES(?:\s*:\s*RunItem\[\])? = \[([\s\S]*?)\n {2}\];/) || [, ""])[1];
    const navRun = new Set([...navPagesBlock.matchAll(/path:\s*"(\/[^"]*)"/g)].map((m) => m[1]));
    const navTaskbar = new Set([...desktop.matchAll(/class=\\"axp-pin\\"[^>]*href=\\"([^"]+)\\"/g)].map((m) => m[1]));
    const sitemap = await read("public/sitemap.xml");
    const smLocs = new Set([...sitemap.matchAll(/<loc>https:\/\/aadhar\.sh([^<]*)<\/loc>/g)].map((m) => m[1] || "/"));
    // the generated desktop partial is chrome, not gallery content, and it links
    // every taskbar app — so a pin whose path matches the gallery shape (e.g.
    // /pixel-peeper) would otherwise read as a gallery card that isn't there.
    // Strip the partial before scanning so this only ever sees hand-written cards.
    const gallery = (await read("src/pages/garage/index.html")).replace(/<!-- axp:shell -->[\s\S]*?<!-- \/axp:shell -->/g, "");
    // The id class here must match the one the generator ENFORCES, which is
    // /^[a-z0-9][a-z0-9-]*$/ in pipelines/garage/generate.ts. It read
    // `[a-z0-9]+` until 2026-08-24 and no page had ever carried a hyphen, so the
    // two disagreed silently for as long as both existed: the first hyphenated
    // id generated fine, registered fine, got a hand-written shelf card, and
    // then failed this invariant claiming the card was missing from a file it
    // was sitting in. A scanner narrower than the names it scans for reports an
    // absence rather than a mismatch, which sends you looking at the wrong file.
    const galLinks = new Set([...gallery.matchAll(/href="(\/(?:garage\/[a-z0-9][a-z0-9-]*|pixel-peeper))"/g)].map((m) => m[1]));

    // 8b — each flag is the registry's contract with exactly one surface; assert
    // both directions so neither the registry nor the surface can drift alone.
    const want = (f) => surfaces.filter((s) => s.flags[f]).map((s) => s.path);
    const bidi = (label, wantPaths, have, opts: { subsetOnly?: boolean } = {}) => {
      const w = new Set<string>(wantPaths);
      for (const p of w) if (!have.has(p)) hard.push(`${label}: ${p} is flagged in site-manifest.json but missing from the surface`);
      if (!opts.subsetOnly) for (const p of have) if (!w.has(p)) hard.push(`${label}: ${p} is in the surface but not flagged in site-manifest.json`);
    };
    bidi("run/nav-run.js PAGES", want("run"), navRun);
    bidi("taskbar/compiled desktop", want("taskbar"), navTaskbar);
    bidi("gallery/garage index", want("gallery"), galLinks);
    // sitemap carries leaf content the registry doesn't own (writing posts,
    // resume files), so forward is full but reverse is scoped to garage/lwe.
    for (const p of want("sitemap")) if (!smLocs.has(p)) hard.push(`sitemap: ${p} is flagged sitemap in site-manifest.json but has no <loc>`);
    for (const p of smLocs)
      if (/^\/(garage|lwe)\//.test(p) && !surfaces.some((s) => s.path === p))
        hard.push(`sitemap: ${p} has a <loc> but is not registered in site-manifest.json`);
    // Writing posts are the leaf content the line above exempts, so they get
    // their own floor: posts.json is their registry. The newest post went nine
    // weeks without a <loc> (added 2026-07-13, caught 2026-10-03) because
    // nothing joined the two files.
    const posts = JSON.parse(await read("src/content/writing/posts.json"));
    for (const post of posts) if (!smLocs.has(`/writing/${post.slug}`)) hard.push(`sitemap: /writing/${post.slug} is in posts.json but has no <loc>`);

    // 8c — every garage/lwe page on disk is registered (or an explicit exclusion),
    // so adding a page forces a registry entry rather than a silent omission.
    //
    // The pages live in src/pages/. #457 (2026-08-18) rewrote this walk from
    // www/ to public/, which still exists (it holds garage/av2/ and lwe/lean/
    // assets) but holds no .html, so readdir succeeded and the check inspected
    // 0 files until 2026-10-17 while 39 pages sat in src/pages. The floor is the
    // control: an empty or wrong root reads 0 and fails here. 39 pages walk
    // today, so 30 leaves room to retire a few before the floor needs moving
    // (gotcha 79).
    const BARE = new Set(["index.html", "vt-b.html", "vt-check.html"]);
    const known = new Set(surfaces.map((s) => s.path));
    for (const dir of ["garage", "lwe"]) {
      for (const f of await readdir(`src/pages/${dir}`)) {
        if (!f.endsWith(".html") || BARE.has(f)) continue;
        pagesWalked++;
        const p = `/${dir}/${f.slice(0, -5)}`;
        if (!known.has(p)) hard.push(`${p} exists on disk but is not registered in site-manifest.json`);
      }
    }
    if (pagesWalked < 30)
      hard.push(
        `registry invariant 8c walked only ${pagesWalked} garage/lwe pages (39 in src/pages on 2026-10-17); point the walk at the tree the pages live in`,
      );
    manifestChecked = surfaces.length;
  } catch (e) {
    hard.push(`site-manifest check could not run: ${e.message}`);
  }

  // 9 — the taste tripwires GREENFIELD.md (a design brief, removed in #737)
  // asked for, calibrated against what the site actually ships. Its list (ban cubic-bezier, any easing beyond linear,
  // any radius over 3px, any blurred shadow) would block this deploy today: the
  // window minimize/restore morph IS a cubic-bezier, luna.css runs 60ms ease-out
  // everywhere, canon defines --radius-window: 8px, and XP menus really did drop
  // a soft shadow. Banning those bans the site. So the split here is between the
  // one rule that is owner LAW (zero font bytes, hard) and the drift signals that
  // want a human look (warn). Demo pages are exempt from the taste warnings and
  // NOT from the font law: /garage and /lwe exist to show the platform off, so
  // frontier CSS in them is the point, while a web font anywhere is still fatal.
  let tasteScanned = 0,
    tasteOk: string[] = [];
  try {
    // Taste rules can execute only from text a browser parses or from a program
    // that emits that text. So the walk keeps active textual assets, the client
    // and stylesheet roots (where luna.css lives), and the complete three Worker
    // program trees (generated-page CSS lives in src/worker), and never decodes
    // the AVIF/JPEG tiers or OG PNGs as UTF-8.
    const activeText = (rel: string): boolean => rel === "_headers" || /\.(?:[cm]?[jt]sx?|css|html?|xhtml|xml|svg)$/i.test(rel);
    const programFiles = async (root: string): Promise<string[]> =>
      (await readdir(root, { recursive: true })).filter((rel) => /\.(?:[cm]?[jt]sx?)$/i.test(rel) && !inTestsDir(rel)).map((rel) => `${root}/${rel}`);
    const served = [
      ...(await servedFiles(activeText)),
      ...(await shellFiles()),
      ...(await programFiles("src/worker")),
      ...(await programFiles("cal/src")),
      ...(await programFiles("serendipity")),
    ];
    // Anchored on the roots that hold demo pages, never on a retired tree name:
    // an exemption pinned to /^www\// went silently false when www/ stopped
    // existing on 2026-08-18, and printed 14 taste warnings on every build.
    const isDemo = (p) => /^(?:public|src\/pages|src\/client)\/(?:garage|lwe)\//.test(p);
    // Blank block comments before pattern-matching (luna.css discusses @font-face
    // in prose twice, and a guard that fires on its own documentation gets
    // muted). BLANK rather than delete: same length, newlines kept, so a match
    // offset still maps to its real line — which is what lets a finding be
    // traced back to the source line and checked for a taste-ok marker.
    const blank = (s) => s.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "));

    const servedTexts = await readAll(served);
    for (const [i, f] of served.entries()) {
      const raw = servedTexts[i];
      if (raw === null) continue;
      const src = blank(raw);
      // split on first use: only a finding asks which line it sits on
      let lines: string[] | null = null;
      const lineAt = (off) => (lines ??= raw.split("\n"))[src.slice(0, off).split("\n").length - 1] || "";
      // A deliberate deviation is recorded ON THE LINE, as /* taste-ok: why */.
      // It silences the WARN-level checks only. There is no way to mark yourself
      // exempt from zero font bytes or from an overshoot curve, because those
      // are not taste calls. Reasons are printed in the build summary, so an
      // exemption stays visible instead of quietly becoming the new normal.
      const okOn = (off) => {
        const m = /taste-ok:\s*([^*/]+)/.exec(lineAt(off));
        if (!m) return false;
        tasteOk.push(`${f}: ${m[1].trim()}`);
        return true;
      };
      tasteScanned++;

      // 9a (hard) — zero font bytes, the one rule with no taste component. Every
      // way a page could acquire a downloadable face, not just @font-face.
      if (/@font-face\s*\{[^}]*url\(/i.test(src))
        hard.push(
          `${f}: @font-face with url() — the site ships 0 font bytes (local() reference rules belong in design/tokens/fonts.css, never in a served file)`,
        );
      if (/@import[^;]*(font|typekit)/i.test(src)) hard.push(`${f}: @import of a font stylesheet — the site ships 0 font bytes`);
      if (/as\s*=\s*"?font"?/i.test(src)) hard.push(`${f}: rel=preload as=font — the site ships 0 font bytes`);
      for (const host of ["fonts.googleapis.com", "fonts.gstatic.com", "use.typekit.net", "fonts.bunny.net"]) {
        if (src.includes(host)) hard.push(`${f}: references ${host} — the site ships 0 font bytes`);
      }

      // 9b (hard) — an overshoot easing curve. Unlike "is 300ms too slow", this
      // one is decidable: y outside [0,1] means the value springs past its target
      // and settles back, which is a 2015 motion language no Luna control had.
      for (const m of src.matchAll(/cubic-bezier\(\s*([-\d.]+)\s*,\s*([-\d.]+)\s*,\s*([-\d.]+)\s*,\s*([-\d.]+)\s*\)/g)) {
        const [y1, y2] = [Number(m[2]), Number(m[4])];
        if (y1 < 0 || y1 > 1 || y2 < 0 || y2 > 1) hard.push(`${f}: ${m[0]} overshoots — springy easing reads as a different era`);
      }
      if (isDemo(f)) continue;

      // 9c (warn) — a NEW easing curve outside the two the window morph uses.
      // Tuning one of these is a taste call, so this prompts a look, never a block.
      for (const m of src.matchAll(/cubic-bezier\([^)]*\)/g)) {
        const v = m[0].replace(/\s+/g, "");
        if (!["cubic-bezier(.4,0,1,1)", "cubic-bezier(0,0,.2,1)"].includes(v) && !okOn(m.index))
          warn.push(`${f}: ${m[0]} is not one of the two window-morph curves — taste review`);
      }
      // 9d (warn) — radius past --radius-window (8px). Elliptical radii are
      // skipped: the Start orb is a real pill and its 9px/14px is correct.
      for (const m of src.matchAll(/border-radius:\s*([^;}"']+)/g)) {
        if (m[1].includes("/")) continue;
        for (const px of m[1].matchAll(/([\d.]+)px/g)) {
          if (Number(px[1]) > 8 && !okOn(m.index)) warn.push(`${f}: border-radius ${m[1].trim()} exceeds --radius-window (8px) — taste review`);
        }
      }
      // 9e (warn) — a soft shadow. XP dropped shadows on menus and dialogs, so
      // this can't be zero; luna.css's widest is 9px. Past 12px it stops reading
      // as a drop shadow and starts reading as a 2015 elevation surface.
      for (const m of src.matchAll(/box-shadow:\s*([^;}"']+)/g)) {
        if (/\binset\b/.test(m[1])) continue;
        // offsets may be a unitless 0 ("0 4px 24px"), so px is optional on them
        for (const px of m[1].matchAll(/-?[\d.]+(?:px)?\s+-?[\d.]+(?:px)?\s+([\d.]+)px/g)) {
          if (Number(px[1]) > 12 && !okOn(m.index)) warn.push(`${f}: box-shadow blur ${px[1]}px reads as a modern elevation shadow — taste review`);
        }
      }
      // 9f (warn) — smooth scrolling. XP scrolled instantly; a demo page showing
      // the property off is exempt above.
      const sb = /scroll-behavior:\s*smooth/.exec(src);
      if (sb && !okOn(sb.index)) warn.push(`${f}: scroll-behavior: smooth — XP scrolled instantly`);
    }
  } catch (e) {
    warn.push(`taste tripwire could not run: ${e.message}`);
  }

  // 10 (hard) — no git conflict markers in anything the site serves. A rebase on
  // 2026-07-27 left an empty-vs-empty conflict in src/pages/garage/compression.html;
  // `git add -A` swallowed the three residue lines, and the build, the perf
  // budget, and all 24 contract tests passed. A human caught them by eye, in a
  // screenshot, rendering as visible text above the taskbar. Nothing in the
  // toolchain would have stopped them. A marker in a served file is never
  // intentional, so this blocks rather than warns.
  //
  // Anchored at line start ONLY, and `=======` must be the WHOLE line. The garage
  // pages legitimately discuss diffs, heredocs, and shell redirection in prose and
  // in code samples, so an unanchored match would false-fire on real content —
  // which is exactly how a guard on the one deploy path ends up commented out.
  let conflictScanned = 0;
  try {
    const collect = async (dir, match, skip = /^$/, out: string[] = []) => {
      for (const e of await readdir(dir, { withFileTypes: true })) {
        const p = `${dir}/${e.name}`;
        if (e.isDirectory()) {
          if (!skip.test(e.name)) await collect(p, match, skip, out);
        } else if (match.test(e.name)) out.push(p);
      }
      return out;
    };
    const flat = async (dir, match) =>
      (await readdir(dir, { withFileTypes: true })).filter((e) => e.isFile() && match.test(e.name)).map((e) => `${dir}/${e.name}`);
    const files = [
      ...(await collect("src/pages", /\.html$/, /^(i|images|og|cars|node_modules)$/)),
      ...(await shellFiles()),
      ...(await collect("src/worker", /\.ts$/, /^tests$/)),
      ...(await flat("cal/src", /\.ts$/)),
      // .ts since #523 (2026-08-23). It matched /\.js$/ until 2026-10-17 and
      // scanned 0 of serendipity's 3 files, so each root now has to yield one
      // (gotcha 79).
      ...(await flat("serendipity", /\.ts$/)),
    ];
    for (const root of ["src/pages/", "src/worker/", "cal/src/", "serendipity/"]) {
      if (!files.some((f) => f.startsWith(root)))
        hard.push(`conflict-marker check found no files under ${root}: its walk no longer matches what that root holds`);
    }
    const MARKER = /^(<{7} |={7}$|>{7} )/;
    const conflictTexts = await readAll(files);
    for (const [i0, f] of files.entries()) {
      const src = conflictTexts[i0];
      if (src === null) continue;
      conflictScanned++;
      // a marker line holds one of these, so a file with none cannot match
      if (!src.includes("<<<<<<< ") && !src.includes("=======") && !src.includes(">>>>>>> ")) continue;
      const lines = src.split("\n");
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i].replace(/\r$/, "");
        if (MARKER.test(line)) hard.push(`${f}:${i + 1}: git conflict marker in a served file — ${line.slice(0, 60)}`);
      }
    }
  } catch (e) {
    hard.push(`conflict-marker check could not run: ${e.message}`);
  }

  if (warn.length) console.warn("build: invariant WARNINGS (deploy continues):\n  - " + warn.join("\n  - "));
  if (hard.length) throw new Error("build: invariant tripwires FAILED, deploy blocked:\n  - " + hard.join("\n  - "));
  if (!servedPlan) throw new Error("build: the served tree was never planned");
  console.log(
    `invariants ok: ${servedPlan.files.size} staged paths collision-free, ${routeKeys.length + prefixProbes.length} routes mirrored (${prefixProbes.length} prefix), CSP style-src, blink-fix, generator, geometry (${[...floors.values()].flat().length} taskbar floors agree), ${skillsChecked} skill digest${skillsChecked === 1 ? "" : "s"}, ${manifestChecked} surfaces registered (${pagesWalked} pages walked), ${tasteScanned} files taste-scanned${tasteOk.length ? ` (${tasteOk.length} taste-ok: ${tasteOk.join("; ")})` : ""}, ${conflictScanned} files conflict-free${warn.length ? " (with warnings above)" : ""}`,
  );
  return servedPlan;
}

phase("invariants");
// ── the client edge, authored once and mirrored at deploy ────────────────────
// luna.css owns the rule (search "THE CLIENT EDGE") and every windowed page
// inherits it at runtime, so the SOURCE is already correct with nothing to
// remember on a new page. Every page that links luna.css render-blocking (all
// of them but the homepage) has the edge at first paint and needs no copy.
//
// The mirror below exists for the pages that load luna WITHOUT blocking first
// paint, which is the homepage alone (its media=print flip). The edge's 6px
// gutter is layout, so without a copy in that page's inline block it lays out
// 12px wider and re-wraps once when luna lands. The build derives the copy from
// luna.css rather than anyone hand-maintaining it: it is derived data, and a
// hand copy drifts. Local dev (config/dev/) serves the unbuilt tree,
// where the edge simply arrives with luna.css.
//
// The injection keys on a page's own geometry mirror (below), which only a
// document that loads luna non-blocking should still carry. cal's templates
// carry one too and get the edge the same way.
//
// It adds no new rule and changes no cascade: the injected declaration is
// byte-identical to luna's, so when luna applies, nothing moves.

// pull the declaration body out of luna.css so there is one definition of it.
// The border names var(--face) WITH its #ece9d8 fallback: the homepage copy
// paints before luna.css defines --face, and a bare var() there would drop the
// 6px border this mirror exists to keep (2026-10-06, when --face became exactly
// #ece9d8 and the token contract started reading hex).
const clientEdgeDecl = (luna) => {
  const m = /\.window>\.content,\.window>\.body\{(border:\d+px solid (?:#ece9d8|var\(--face,#ece9d8\))[^}]*outline-offset:-\d+px)\}/.exec(luna);
  return m ? m[1] : null;
};

// the geometry mirror a non-blocking-luna page carries; the edge goes after it
const GEOMETRY_MIRROR = /^([ \t]*)(\.window\s*>\s*\.content(?:\s*,\s*\.window\s*>\s*\.body)?\s*\{[^}]*overflow:\s*auto[^}]*\})[ \t]*$/m;

// insert the edge right after the geometry mirror, matching the file's own
// spacing so garage/lwe View Source still reads as hand-written CSS.
const clientEdgeMirror = (source, decl) => {
  const m = GEOMETRY_MIRROR.exec(source);
  if (!m) return null;
  const [, indent, rule] = m;
  const sel = rule.slice(0, rule.indexOf("{")).trim();
  const spaced = sel.includes(" > ");
  const body = spaced ? decl.replace(/([:,])(?! )/g, "$1 ").replace(/;/g, "; ") : decl;
  const line = spaced
    ? `${indent}/* client edge — generated by build.ts from luna.css */\n${indent}${sel} { ${body}; }`
    : `${indent}/* client edge — generated by build.ts from luna.css */\n${indent}${sel}{${body}}`;
  return source.slice(0, m.index + m[0].length) + "\n" + line + source.slice(m.index + m[0].length);
};

// The client scripts to minify, their readable twins and their marker tripwires
// are rows of the client asset registry (tools/lib/client-assets.ts), which
// also decides what step 6 hashes and in which order.
//
// EVERY client script is a registry row, or is sw.js: a ~15-line unregister
// stub since v136, shipped readable and verbatim. clientScriptProblems has the
// reason a missing row matters. It reads the directory recursively, because
// rows such as lwe/ask.js and garage/md-to-html.js live in subdirectories.
{
  const problems = clientScriptProblems(await readdir("src/client", { recursive: true }));
  if (problems.length) throw new Error(`client assets: ${problems.join("; ")}`);
}

// Fail fast on a broken invariant before doing any staging work. The same call
// returns the served-tree plan that step 1 copies below.
const servedPlan = await checkInvariants();

phase("clean .build");
// Generated delta dirs must never exist in the SOURCE tree. They were committed under an
// earlier design and are pure build output now, but a leftover public/ad/ gets copied in
// by the staging step below and ships artifacts current code would never build — which is
// how an icons.*.dcz survived #119's svg exclusion locally, long after the guard forbidding
// it was in place. That guard stops GENERATION, not staging of stale files.
for (const dead of ["public/ad"]) {
  await rm(dead, { recursive: true, force: true });
}
// Clear the last build by moving it aside rather than deleting it here.
// Deleting about 2,400 staged files one by one took 220 ms (190 of them CPU)
// before step 1 could start, on 2026-10-08. A rename is one syscall; a separate
// rm process then deletes the old tree while this build runs, and the build
// waits for it only at the end. The trash sits under node_modules/.cache, which
// git ignores and which shares this filesystem; a build killed mid-sweep leaves
// it there, and the next build's sweep takes it too. If the rename cannot
// happen (another filesystem, say), the build deletes in place as it used to.
const BUILD_TRASH = "node_modules/.cache/aadhar-build-trash";
let sweep: Promise<void> = Promise.resolve();
if (existsSync(OUT)) {
  try {
    await mkdir(BUILD_TRASH, { recursive: true });
    await rename(OUT, `${BUILD_TRASH}/${process.pid}-${Date.now()}`);
    sweep = new Promise((resolve) => {
      const child = spawn("rm", ["-rf", BUILD_TRASH], { stdio: ["ignore", "ignore", "inherit"] });
      child.once("error", (e) => {
        console.warn(`clean: could not sweep ${BUILD_TRASH}: ${e.message}`);
        resolve();
      });
      child.once("exit", (code) => {
        if (code) console.warn(`clean: rm -rf ${BUILD_TRASH} exited ${code}`);
        resolve();
      });
    });
  } catch {
    await rm(OUT, { recursive: true, force: true });
  }
}
await mkdir(OUT, { recursive: true });

phase("1 stage");
// 1) stage the served tree (.assetsignore rides along). No wrangler config is
// copied into .build: cloudflare.config.ts points its entrypoint at .build,
// and every deploy runs THIS script first (BUILD_COMMAND), so the build output
// never needs its own config. (Local dev uses config/dev/.)
//
// The served tree is COMPOSED from five source directories, and its shape
// under .build/public is unchanged, so every public URL is where it was. What
// moved is where each file is AUTHORED: public/ is byte-for-byte assets,
// src/pages/ is every HTML document, src/content/ is authored prose, and
// src/client + src/styles supply the shell. src/dict/ is deliberately absent:
// the committed dictionary snapshots are build INPUT (#455).
//
// Which roots, in what order, and which four paths under public/ are left out
// because steps 1a and 1a2 DERIVE them (images/meta, exif.json,
// fingerprints.json and photo-search.bin) is tools/lib/served-tree.ts's
// declaration. checkInvariants planned the tree from it, and local dev
// symlinks the same plan.
//
// The plan proves that the five served roots do not contend for a destination
// file, but directories are intentionally shared: public/ and src/pages/ both
// contribute to garage/, lwe/ and pixel-peeper/. Bun 1.4's recursive cp can
// race two walkers through mkdir for one of those directories and fail with
// EEXIST. copyServedTree pre-creates the plan's complete directory union, then
// keeps the file copies concurrent. This is deterministic for future shared
// directories too; no collision list can rot.
await Promise.all([
  mkdir(`${OUT}/public`, { recursive: true }),
  mkdir(`${OUT}/src`, { recursive: true }),
  mkdir(`${OUT}/cal`, { recursive: true }),
  mkdir(`${OUT}/serendipity`, { recursive: true }),
]);
// Erasing client TypeScript spawns node, 182 ms of every build on 2026-11-21,
// so each island's erased text is memoized on the node binary that erases it,
// both halves of the eraser's source, and the island's path and text.
const nodeBinary = realpathSync(Bun.which("node") ?? "node");
const { size: nodeSize, mtimeMs: nodeMtime } = statSync(nodeBinary);
const eraserSource = ["tools/lib/browser-source.ts", "tools/lib/browser-source-node.ts"].map((p) => createHash("sha256").update(readFileSync(p)).digest("hex"));
const ERASE = `browser-source ${eraserSource.join(" ")} node ${nodeBinary} ${nodeSize} ${nodeMtime}`;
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
await Promise.all([
  copyServedTree(servedPlan, `${OUT}/public`, { erase }),
  // The Worker is a PROGRAM, not a document, so its source lives in src/worker
  // beside cal/ and serendipity/ rather than inside the tree of things a browser
  // can fetch. Its STAGED position is unchanged: cloudflare.config.ts still points its entrypoint
  // at .build/src/worker/index.ts, and every deploy path and content hash
  // downstream is therefore untouched by the move.
  // a whole tree, so one clonefile(2) where it can (tools/lib/clone-tree.ts)
  // Its tests/ directories are suite code, so they leave the staged tree before
  // any pass over it: the Worker never imports them, and nothing here ships them.
  cloneTree(resolve("src/worker"), resolve(`${OUT}/src/worker`)).then(async (cloned) => {
    if (!cloned) await cp("src/worker", `${OUT}/src/worker`, { recursive: true });
    const staged = await readdir(`${OUT}/src/worker`, { recursive: true, withFileTypes: true });
    await Promise.all(
      staged.filter((e) => e.isDirectory() && e.name === "tests").map((e) => rm(`${e.parentPath}/${e.name}`, { recursive: true, force: true })),
    );
  }),
  cloneTree(resolve("cal/src"), resolve(`${OUT}/cal/src`)).then(async (cloned) => {
    if (!cloned) await cp("cal/src", `${OUT}/cal/src`, { recursive: true });
  }),
  // Every module in serendipity/, rather than serendipity.ts by name. It was one
  // file until jev.ts (event-tags.ts since 2026-10-01) arrived beside it, and the
  // by-name copy left the staged import dangling: the build passed and only the
  // wrangler bundle failed, on "Could not resolve ./jev.ts". Migrations and package.json are not modules.
  cp("serendipity", `${OUT}/serendipity`, {
    recursive: true,
    filter: (source) => !source.includes(`${sep}migrations`) && (!/\.\w+$/.test(source) || source.endsWith(".ts")),
  }),
]);

// Start large static binary twins early (e.g. the 1.76 MB AV2 WASM decoder) so
// their single-stream q11 encode overlaps with steps 1–8 instead of stalling
// the text-twins phase at the end of a cold/CI build.
for (const rel of (await readdir(`${OUT}/public`, { recursive: true })).filter((r) =>
  /^(?:garage|lwe|pixel-peeper|access|dotfiles|friends)\/.+\.wasm$/.test(r),
)) {
  readFile(`${OUT}/public/${rel}`).then(twinHeadStart, () => {});
}

// 1-svg) the icon sprite and the section favicons ship without their generator
// comment. gen-desktop-partial.ts writes a "GENERATED by ... Do not hand-edit"
// banner into each, which is right for the SOURCE file and dead weight on the
// wire: measured 2026-09-16, the sprite's comment alone is 125 B of its 2,934 B
// brotli (svgo with ids preserved found 46 B more, not worth a dependency). It
// runs here, before step 6 hashes the sprite into /a/, so the hash sees the
// stripped bytes. Only a leading comment is touched; nothing else in an SVG is
// rewritten, so a symbol id or a <view> the pages address by name cannot move.
{
  const svgs = ["icons.svg", ...(await readdir(`${OUT}/public/section-icons`)).map((f) => `section-icons/${f}`)].filter((rel) => rel.endsWith(".svg"));
  let stripped = 0;
  for (const rel of svgs) {
    const path = `${OUT}/public/${rel}`;
    const src = await readFile(path, "utf8");
    const out = src.replace(/^(<svg\b[^>]*>)<!--[\s\S]*?-->/, "$1");
    if (out !== src) {
      await writeFile(path, out);
      stripped += src.length - out.length;
    }
  }
  console.log(`svg: generator comments stripped from ${svgs.length} files, ${stripped} bytes raw`);

  // bimi.svg is the one HAND-authored SVG, so its comments explain the drawing
  // rather than name a generator, and the source keeps them. The staged copy
  // drops every comment and the whitespace between tags: 1,057 to 619 B raw,
  // 497 to 338 B brotli. Safe here because its only text node is <title>, which
  // `>\s+<` cannot reach, and nothing else is rewritten, so the Tiny-PS profile
  // attributes BIMI validators check (version, baseProfile, <title>) ship as
  // authored. No readable twin: the source is one click away in the repository,
  // and the one reader of this URL is an inbox provider fetching a logo.
  const bimi = `${OUT}/public/bimi.svg`;
  const bimiSrc = await readFile(bimi, "utf8");
  // Strip comments to a fixed point, because one pass is not a complete strip:
  // `<!-<!-- x -->- y -->` becomes `<!-- y -->`, a comment the first pass built.
  // An opener with no closer survives any number of passes, so that case throws.
  let bimiOut = bimiSrc;
  for (let prev = ""; prev !== bimiOut;) {
    prev = bimiOut;
    bimiOut = bimiOut.replace(/<!--[\s\S]*?-->/g, "");
  }
  if (bimiOut.includes("<!--")) throw new Error("bimi.svg: an unterminated <!-- survived the comment strip");
  bimiOut = bimiOut.replace(/>\s+</g, "><").trim();
  if (!bimiOut.includes('baseProfile="tiny-ps"') || !bimiOut.includes("<title>")) {
    throw new Error("bimi.svg: minified copy lost the Tiny-PS profile or its <title>, which BIMI validators require");
  }
  await writeFile(bimi, bimiOut);
  console.log(`svg: bimi.svg ${bimiSrc.length} -> ${bimiOut.length} bytes raw`);
}
phase("1a photo indexes");
// 1a) /images/exif.json and /images/fingerprints.json, DERIVED rather than copied.
//
// Both were committed until 2026-08-29 and both are pure functions of committed
// bytes, verified byte-for-byte against the copies they replace: 660 sha256
// digests recomputed from public/i reproduce fingerprints.json exactly, and
// metadata.json projected through the 22-pair key map reproduces exif.json
// exactly across all 165 stems.
//
// The argument is the search index's, which was committed until 2026-08-24 and
// froze TWICE: once when a path rename made its generator exit ENOENT, once
// because nobody ran it. Two causes, one shape, and both silent because the
// consumer falls back to an empty result. These two fail the same way. A stale
// exif.json is a tooltip that quietly renders fewer lines; a stale
// fingerprints.json is photo_recipe telling an agent that a real published photo
// is one this site never served. Generating them here retires the shape.
//
// The wire is untouched. Both still land at their existing URLs, because both
// are read at RUNTIME: image-tools.ts pulls fingerprints.json through the ASSETS
// binding on a byte match, and tooltip.js warms exif.json on idle.
//
// It is one projection of metadata.json, and the two floors below stand in for
// a drift check.
{
  const exif = await buildExifIndex(".");
  const stems = Object.keys(exif);
  // The floor guards an ABSENCE, which is the only failure this artifact has:
  // tooltip.js treats an unreadable index as "no EXIF for this photo" and draws
  // the frame anyway. 165 stems on 2026-10-16, and a library that has only ever grown
  // (111, then 158, then 165), so 100 is a third of the way down and catches a
  // collapse without turning a deliberate cull into a build failure.
  if (stems.length < 100) {
    throw new Error(`exif index: only ${stems.length} stems (expected 100+) — is public/images/metadata.json readable and whole?`);
  }
  // The cross-file half, and the one a floor cannot see: metadata.json can be
  // perfectly large and still be missing the photo that shipped this morning.
  // hashes.json is the published set, so every key in it must carry a record.
  const hashes = JSON.parse(await readFile("public/images/hashes.json", "utf8"));
  const uncovered = Object.keys(hashes).filter((stem) => !exif[stem]);
  if (uncovered.length) {
    throw new Error(
      `exif index: ${uncovered.length} published photo(s) carry no EXIF record: ${uncovered.slice(0, 8).join(", ")}${uncovered.length > 8 ? " …" : ""} — re-run tools/photos/extract-photo-metadata.sh`,
    );
  }
  await writeFile(`${OUT}/public/images/exif.json`, serializeExifIndex(exif));

  // buildImageFingerprints throws on a digest collision, which is the one fact
  // about this map that is not a restatement of its own inputs, and it throws on
  // a tier file it cannot read. Both are build failures on purpose.
  const { index, photos, tiers } = await buildImageFingerprints(".");
  // 660 tiers on 2026-10-16 (165 photos x 4). Same third-of-the-way-down reasoning as
  // above; the failure it catches is a truncated or unreadable hashes.json,
  // which would otherwise ship a map that recognises a fraction of the library.
  if (tiers < 400) {
    throw new Error(`image fingerprints: only ${tiers} tiers digested (expected 400+) — is public/images/hashes.json readable and whole?`);
  }
  await writeFile(`${OUT}/public/images/fingerprints.json`, serializeFingerprints(index));

  // The photo query's ranking index (src/worker/lib/photo-search.ts). Baked here
  // because building it inside an isolate cost what it saved: 3.00 ms against
  // 3.02 ms for a cold query on 2026-11-03, where decoding this file took 0.77 ms.
  const [metadata, alt, semantics] = await Promise.all(
    ["metadata", "alt", "semantics"].map(async (name) => JSON.parse(await readFile(`public/images/${name}.json`, "utf8"))),
  );
  const search = encodePhotoSearchIndex(buildPhotoSearchIndex(metadata, alt, semantics));
  await writeFile(`${OUT}/public/images/photo-search.bin`, search);
  console.log(
    `photo indexes: exif.json ${stems.length} stems, fingerprints.json ${tiers} tiers across ${photos} photos, photo-search.bin ${search.length} bytes`,
  );
}

// 1a2) /images/meta/<stem>.json, DERIVED rather than copied.
//
// These are the tooltip's per-photo self-heal: a stem missing from the shared
// EXIF index, or a tile with no baked histogram, falls back to one of these. They
// used to be 158 COMMITTED files, and they are a pure projection of two files
// that are also committed — verified 158/158, text half and histogram half both
// exact. Same argument the Markdown twins won: a pure function of committed bytes
// should not be a second committed copy that can fall behind, and generating it
// here means there is no step anyone can forget.
//
// public/images/meta is in served-tree.ts's DERIVED_PATHS for this reason. Copying whatever happens to be
// on the local disk and then writing over it would make the built tree depend on
// pipeline leftovers; deriving it makes the two indexes the only source.
//
// exif.json is the one step 1a just wrote rather than a committed file, so this
// reads the STAGED copy deliberately and the ordering is load-bearing. Run this
// block first and it reads nothing, which the `written < 30` floor below catches
// by name. histograms.json is still committed and still copied.
//
// The histogram values come back quantized to the index's 64 levels rather than
// the original 0-100, so a regenerated file differs from the retired committed one
// by at most 1. That is 0.32px in the 32-unit SVG these feed, and the real source
// of truth is the photograph, which `zenc histogram` can re-bake.
{
  const exif = JSON.parse(await readFile(`${OUT}/public/images/exif.json`, "utf8").catch(() => "{}"));
  const packed = JSON.parse(await readFile(`${OUT}/public/images/histograms.json`, "utf8").catch(() => "{}"));
  await mkdir(`${OUT}/public/images/meta`, { recursive: true });
  const entries = Object.entries<Record<string, any>>(exif);
  await Promise.all(
    entries.map(async ([stem, record]) => {
      const out = { ...record };
      const hi = unpackHistogram(packed[stem]);
      if (hi) out.hi = hi;
      await writeFile(`${OUT}/public/images/meta/${stem}.json`, JSON.stringify(out));
    }),
  );
  const written = entries.length;
  // A silent zero here serves 404s to every fallback fetch, which reads as a
  // tooltip that has quietly stopped self-healing rather than as a broken build.
  if (written < 30) throw new Error(`meta twins: only ${written} per-photo files generated — is images/exif.json staged?`);
  console.log(`meta twins: ${written} per-photo files derived from exif.json + histograms.json`);
}

phase("1b client edge");
// 1b) inject the client edge into every staged page that carries the window
// geometry mirror. Runs BEFORE minification so the injected CSS is minified with
// the rest of the page rather than riding along as a readable line in a minified
// file. Pages that load luna.css render-blocking carry no geometry mirror and
// correctly get nothing; that is every page except the homepage (and cal).
{
  const decl = clientEdgeDecl(await readFile("src/styles/luna.css", "utf8"));
  const targets = (await readdir(`${OUT}/public`, { recursive: true }))
    .filter((f) => /\.(html|js)$/.test(f) && !/\.src\.|^(i|images|og|cars)\//.test(f))
    .map((f) => `${OUT}/public/${f}`)
    // The Worker modules stage outside the asset tree now, and several of them
    // RENDER pages (/bot, /lens) that carry the geometry mirror. Walking only
    // .build/public silently dropped those two from the mirror, which the floor
    // below did not catch because 31 still cleared it.
    .concat(
      (await readdir(`${OUT}/src/worker`, { recursive: true })).filter((f) => f.endsWith(".js") || f.endsWith(".ts")).map((f) => `${OUT}/src/worker/${f}`),
    )
    .concat([`${OUT}/cal/src/templates.ts`, `${OUT}/serendipity/serendipity.ts`]);

  const outcomes = await Promise.all(
    targets.map(async (f) => {
      let src;
      try {
        src = await readFile(f, "utf8");
      } catch {
        return null;
      }
      if (!GEOMETRY_MIRROR.test(src)) return false;
      const out = clientEdgeMirror(src, decl);
      if (!out) throw new Error(`client edge: ${f} matched the geometry mirror but the injection did not fire`);
      await writeFile(f, out);
      return true;
    }),
  );
  const mirrored = outcomes.filter((outcome) => outcome === true).length;
  const skipped = outcomes.filter((outcome) => outcome === false).length;
  // The homepage is the one document that needs the mirror (luna loads without
  // blocking its first paint), so it is the tripwire: a rename in luna.css or in
  // the geometry mirror would silently skip it and cost / a reflow. The step-2
  // assertion below checks the same thing on the minified bytes.
  if (outcomes[targets.indexOf(`${OUT}/public/index.html`)] !== true)
    throw new Error(
      `client edge: the homepage was not mirrored (${mirrored} files were); did the geometry-mirror shape change in src/pages/index.html or luna.css?`,
    );
  console.log(`client edge: mirrored into ${mirrored} staged pages from luna.css (${skipped} files carry no window geometry)`);
}

phase("1c minifier setup");

// The tolerated-warning family and the pass-through re-proof live in
// tools/lib/css-parse.ts, shared with check-page-contracts.ts so a stylesheet
// cannot pass one CSS check and fail the other. See that file for why.
const minifyCss = (filename, sourceText) => parseCss(filename, sourceText, { minify: true });

// HTML minification is structure only (lib/html-minify.ts); inline CSS/JS are
// passed through the same Lightning CSS and Oxc settings used everywhere else in
// the build. JSON-LD, speculation rules and the understanding-check payloads
// remain data, not JavaScript: they go through lib/json-script.ts, which strips
// whitespace and guards the two byte sequences that can end a script element.
//
// Until 2026-10-07 this was @minify-html/node 0.18.1 under a 15-option config,
// each option a recorded decision. lib/html-minify.ts reproduces that config's
// output byte for byte on every staged page but one, and its header lists the
// choices: closing tags omitted where a parser infers them (the 2026-09-02
// measurement found that the one option that helps after brotli, 1,192 B
// across 54 documents), comments dropped except SSI markers, the html and head
// opening tags kept, no template-syntax passthrough. The one page it differs on
// is /garage/horizon, where minify-html broke `hidden="until-found"`.
const RAW_HTML_TAGS = new Set(["pre", "script", "style", "textarea"]);

// Step 7b's three minifier calls go through the build cache's memo
// (tools/lib/build-cache.ts): every inline <style> through Lightning CSS, every
// inline <script> through Oxc, every document through lib/html-minify.ts. They were
// 96 of the step's 160 ms on 2026-10-08, re-run on about 736 KB of inline code
// that rarely changes between builds. A minified block cannot be decoded back
// to check it, so each name carries everything its output depends on besides
// the input: the installed version, the options, and the repo code around the
// call (css-parse.ts and the custom media it inlines, the wrappers here). The
// document minifier is this repo's own code with no imports, so its key is its
// source. Within one build, a block that repeats across pages minifies once,
// cache on or off: 211 inline scripts were 67 distinct blocks on 2026-10-08.
const toolVersion = (pkg: string): string => `${pkg}@${JSON.parse(readFileSync(Bun.resolveSync(`${pkg}/package.json`, import.meta.dir), "utf8")).version}`;
const digestFile = (path: string): string => createHash("sha256").update(readFileSync(path)).digest("hex");
const INLINE_CSS = `${toolVersion("lightningcss")} css-parse ${digestFile("tools/lib/css-parse.ts")} custom-media ${digestFile("src/styles/custom-media.css")} ${minifyCss.toString()}`;
const INLINE_JS = `${toolVersion("oxc-minify")} ${JSON.stringify(OXC_MINIFY_OPTIONS)} ${minifyJavaScript.toString()}`;
const DOCUMENT = `html-minify ${digestFile("tools/lib/html-minify.ts")}`;
// html-to-md parses every page twice a build, for the twins at 1g and the
// search index at 1i. Its output is a pure function of the page, the options
// and its own code, which sourceDigest walks import by import.
const HTML_TO_MD = `html-to-md ${sourceDigest("tools/lib/html-to-md.ts")}`;
const readDocumentMemo: typeof readDocument = (html, options) =>
  JSON.parse(cache.memo(HTML_TO_MD, [JSON.stringify(options ?? {}), html], () => JSON.stringify(readDocument(html, options))));

const findHtmlTagEnd = (source, start) => {
  let quote = "";
  for (let i = start + 1; i < source.length; i++) {
    const ch = source[i];
    if (quote) {
      if (ch === quote) quote = "";
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ">") {
      return i;
    }
  }
  throw new Error("HTML inline transform: unterminated tag at byte " + start);
};

const scriptType = (openTag) => {
  const match = openTag.match(/\btype\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>]+))/i);
  return (match ? match[1] || match[2] || match[3] || "" : "").toLowerCase();
};

const isJavaScriptScript = (openTag) => {
  const type = scriptType(openTag);
  return !type || ["text/javascript", "application/javascript", "text/ecmascript", "application/ecmascript", "module"].includes(type);
};

// `label` names the document in any error the inline minifiers raise. Step 7b
// passes each page's own path; with the homepage's path as the only name, a CSS
// failure on /garage/horizon once reported itself as index.html.
const transformInlineHtmlBlocks = (source, label = "src/pages/index.html") => {
  let out = "";
  let cursor = 0;

  while (cursor < source.length) {
    const lt = source.indexOf("<", cursor);
    if (lt === -1) {
      out += source.slice(cursor);
      break;
    }

    out += source.slice(cursor, lt);
    if (source.startsWith("<!--", lt)) {
      const end = source.indexOf("-->", lt + 4);
      if (end === -1) throw new Error("HTML inline transform: unterminated comment at byte " + lt);
      out += source.slice(lt, end + 3);
      cursor = end + 3;
      continue;
    }

    const gt = findHtmlTagEnd(source, lt);
    const token = source.slice(lt, gt + 1);
    out += token;
    cursor = gt + 1;

    const match = token.match(/^<\s*(?:(\/)\s*)?([A-Za-z][^\s/>]*)/);
    if (!match || match[1] || !RAW_HTML_TAGS.has(match[2].toLowerCase())) continue;

    const tag = match[2].toLowerCase();
    const close = new RegExp("<\\/\\s*" + tag + "\\s*>", "i").exec(source.slice(cursor));
    if (!close) throw new Error("HTML inline transform: unterminated <" + tag + "> element");
    const closeAt = cursor + close.index;
    const body = source.slice(cursor, closeAt);

    if (tag === "style") {
      out += cache.memo(INLINE_CSS, [body], () => minifyCss(`${label} inline <style>`, body));
    } else if (tag === "script" && isJavaScriptScript(token)) {
      // The tag decides the parse: a module without import, export or top-level
      // await would otherwise parse as a classic script (gotcha 121).
      const options = { ...OXC_MINIFY_OPTIONS, module: scriptType(token) === "module" };
      out += cache.memo(INLINE_JS, [JSON.stringify(options), body], () => minifyJavaScript(`${label} inline <script>`, body, options));
    } else if (tag === "script" && isJsonScriptType(scriptType(token)) && !body.trim() && /\sdata-src=/i.test(token)) {
      // An empty data block that names its payload elsewhere: the luq-data
      // element after step 5d moved the quiz to /a/. Nothing to minify, and an
      // empty body is not JSON, so it passes through rather than failing parse.
      out += body;
    } else if (tag === "script" && isJsonScriptType(scriptType(token))) {
      out += minifyJsonScript(`${label} inline <script type=${scriptType(token)}>`, body);
    } else {
      out += body;
    }

    out += source.slice(closeAt, closeAt + close[0].length);
    cursor = closeAt + close[0].length;
  }

  return out;
};

// The exact transform step 7b writes for every non-homepage HTML document.
const minifiedPage = (staged, rel) => {
  const twinRel = rel.replace(/\.html$/, ".src.html");
  const banner = `<!-- minified at deploy; readable source: /${twinRel} -->\n`;
  const body = transformInlineHtmlBlocks(staged, `public/${rel}`);
  return banner + cache.memo(DOCUMENT, [body], () => minifyHtml(body));
};

const inlineProbe = transformInlineHtmlBlocks(
  "<style>/* probe */ .x { color: red; }</style>\n" +
    "<script>/* probe */ const x = 1 + 2;</script>\n" +
    '<script type="application/ld+json">\n{ "x": 1 }\n</script>',
);
// The JSON arm is asserted the other way round from the CSS/JS ones: its body
// must come back stripped to the canonical form, with the open tag untouched.
if (inlineProbe.includes("/* probe */") || !inlineProbe.includes('<script type="application/ld+json">{"x":1}</script>')) {
  throw new Error("inline CSS/JS/JSON transform self-test failed");
}

phase("1d homepage grid");
// 1d) the homepage's baked fallback grid + last-modified date.
//
// `/` used to be four HTMLRewriter injections over a skeleton (tracks, photo
// grid, visit counter, last-modified). That made its bytes different on every
// request, which is the one thing a precomputed dcz delta and a 304 cannot
// survive. Three of the four moved to the client; this bakes the fourth and
// gives the grid a real, deterministic fallback so the page still says
// something to a crawler or a visitor without JavaScript.
//
// Determinism is the contract. The twelve are chosen by stem sort and the date
// comes from the committed pool, so this output changes only when the pool
// does — which is also the only time the page's meaning changes.
{
  const nonce = `?build=${BUILD_NONCE}`;
  const grid = await import(pathToFileURL(resolve(OUT, "src/worker/lib/photo-grid.ts")).href + nonce);
  const photos = await import(pathToFileURL(resolve(OUT, "src/worker/photos.ts")).href + nonce);
  // curatedPool: album photos (albums.ts) stay out of the homepage draw, and the
  // baked twelve have to come from the same set the live fragment draws from.
  const pool = photos.curatedPool(
    photos.derivePhotoPool(
      JSON.parse(await readFile(`${OUT}/src/worker/photo-index.json`, "utf8")),
      JSON.parse(await readFile(`${OUT}/public/images/hashes.json`, "utf8")),
    ),
  );
  if (!pool.length) throw new Error("homepage bake: the photo pool is empty — the grid fallback would ship as bare frames");
  const altMap = JSON.parse(await readFile(`${OUT}/public/images/alt.json`, "utf8").catch(() => "{}"));
  const histograms = JSON.parse(await readFile(`${OUT}/public/images/histograms.json`, "utf8").catch(() => "{}"));
  const twelve = grid.deterministicTwelve(pool);
  if (twelve.length !== 12) throw new Error(`homepage bake: expected 12 fallback tiles, pool yielded ${twelve.length}`);
  // A silent {} here would ship a grid whose tiles all fall back to the per-hover
  // fetch, which is the pre-#440 behaviour and looks like nothing is wrong.
  const histed = twelve.filter((p) => histograms[p.stem]).length;
  if (histed !== 12)
    throw new Error(`homepage bake: ${histed} of 12 baked tiles carry a histogram — run bun run photos or bun tools/photos/build-histogram-index.ts`);
  const slots = grid.renderPhotoSlots(twelve, altMap, { histograms });

  let html = await readFile(`${OUT}/public/index.html`, "utf8");
  const section = /(<section class="photos"[^>]*>)([\s\S]*?)(<\/section>)/;
  if (!section.test(html)) throw new Error('homepage bake: no <section class="photos"> to fill — did the grid markup move?');
  html = html.replace(section, (_m, open, _inner, close) => open + slots + close);

  // Newest photo wins, floored by the hand-written date already in the file, so
  // a copy-only edit can still bump it by hand.
  let newest = 0;
  for (const p of pool) {
    const t = p.uploaded ? Date.parse(p.uploaded) : NaN;
    if (!isNaN(t) && t > newest) newest = t;
  }
  if (newest > 0) {
    const d = new Date(newest);
    const iso = d.toISOString().slice(0, 10);
    const shown = d.toLocaleDateString("en-US", { year: "numeric", month: "long", day: "numeric", timeZone: "UTC" });
    html = html.replace(/<time datetime="([^"]*)"[^>]*>([^<]*)<\/time>/, (m, floor) => (iso >= floor ? `<time datetime="${iso}">${shown}</time>` : m));
  }
  await writeFile(`${OUT}/public/index.html`, html);
  console.log(`homepage bake: 12 deterministic fallback tiles + last-modified ${new Date(newest).toISOString().slice(0, 10)}`);
}

phase("1e photos + bot");
// 1e) /photos and /bot as deploy-time documents, and /images/manifest.json beside
// them from the same pool.
//
// Both render from build-time inputs only, so their bytes are knowable here, and
// emitting them as HTML buys the q11 twin plus both dcz delta tiers that step 8
// already gives every other page. /photos was the largest page on the site (60KB)
// and the largest still taking Cloudflare's on-the-fly zstd-3 with no twin at all.
//
// Same import-from-the-built-tree shape as step 1d: the Worker's own renderer runs
// in Node against the committed artifacts, so there is ONE renderer rather than a
// Node copy that can drift from the served one. The route keeps the dynamic handler
// as a 404 fallback, so a failure here degrades to per-request rendering instead of a
// missing page — but these throws exist because a SILENTLY empty contact sheet is
// worse than a failed deploy.
{
  const nonce = `?build=${BUILD_NONCE}`;
  const photos = await import(pathToFileURL(resolve(OUT, "src/worker/photos.ts")).href + nonce);
  const bot = await import(pathToFileURL(resolve(OUT, "src/worker/bot.ts")).href + nonce);
  const trust = await import(pathToFileURL(resolve(OUT, "src/worker/trust.ts")).href + nonce);
  const publicApi = await import(pathToFileURL(resolve(OUT, "src/worker/lib/openapi.ts")).href + nonce);

  const pool = photos.derivePhotoPool(
    JSON.parse(await readFile(`${OUT}/src/worker/photo-index.json`, "utf8")),
    JSON.parse(await readFile(`${OUT}/public/images/hashes.json`, "utf8")),
  );
  if (!pool.length) throw new Error("photos page: the pool is empty — the contact sheet would ship with no tiles");
  const altMap = JSON.parse(await readFile(`${OUT}/public/images/alt.json`, "utf8").catch(() => "{}"));

  const photosHtml = await photos.renderPhotosPage(pool, altMap).text();
  if (!photosHtml.includes('class="ph"')) throw new Error("photos page: rendered document has no tiles — did the markup move?");
  await writeFile(`${OUT}/public/photos.html`, photosHtml);

  // /images/manifest.json, from the same pool through the Worker's own serializer.
  // Staged here, it picks up a q11 twin from the text-twin step below (its
  // `images/*.json` glob already matches, and the path is already worker-first),
  // plus an ETag the per-request handler never had. That handler stays as the
  // route's 404 fallback, so this is the one place the static copy is made.
  await writeFile(`${OUT}/public/images/manifest.json`, photos.imagesManifestJson(pool));

  // One document per album (src/worker/albums.ts), from the same pool. An album
  // with no members is a registry entry nobody ran the pipeline for, and a page
  // that renders 503 at deploy is a page whose route would 503 in production,
  // so it fails the build by name rather than shipping the fallback.
  const albums: typeof albumsModule = await import(pathToFileURL(resolve(OUT, "src/worker/albums.ts")).href + nonce);
  const { ALBUMS, albumPath } = albums;
  const albumSizes: string[] = [];
  for (const album of Object.values(ALBUMS)) {
    const response = photos.renderAlbumPage(album, pool, altMap);
    if (response.status !== 200)
      throw new Error(
        `album page ${albumPath(album)}: no photo in the pool carries album "${album.slug}" — run add-photos.sh with ALBUM=${album.slug}, or remove the registry entry`,
      );
    const html = await response.text();
    if (!html.includes('class="ph"')) throw new Error(`album page ${albumPath(album)}: rendered document has no tiles — did the markup move?`);
    await writeFile(`${OUT}/public${albumPath(album)}.html`, html);
    albumSizes.push(`${albumPath(album)}.html ${html.length}B (${photos.albumPool(pool, album).length} tiles)`);
  }

  // /sitemap-images.xml, advertised in robots.txt beside sitemap.xml. A floor,
  // because every failure here is an absence: a sitemap listing no photos would
  // pass every other check and quietly take the library out of Google Images.
  const imageSitemap = photos.imageSitemapXml(pool, Object.values(ALBUMS));
  const imageCount = (imageSitemap.match(/<image:image>/g) || []).length;
  if (imageCount < 100) throw new Error(`sitemap-images.xml: only ${imageCount} images from a pool of ${pool.length}`);
  await writeFile(`${OUT}/public/sitemap-images.xml`, imageSitemap);

  const botHtml = await bot.renderBotPage().text();
  if (!botHtml.includes("AadharshBot")) throw new Error("bot page: rendered document does not name the crawler — did the copy move?");
  await writeFile(`${OUT}/public/bot.html`, botHtml);

  // /openapi.json, written from the same descriptions /developers renders and
  // the same constants the handlers enforce (lib/public-api.ts). Generated here
  // rather than committed, so there is no second copy to drift.
  const spec = publicApi.openApiDocument();
  if (Object.keys(spec.paths).length < 10) throw new Error(`openapi.json: only ${Object.keys(spec.paths).length} paths described`);
  await writeFile(`${OUT}/public${publicApi.OPENAPI_PATH}`, `${JSON.stringify(spec, null, 2)}\n`);

  // the trust pages (trust.ts), each held to the one sentence it exists to say
  const trustSizes: string[] = [];
  for (const [name, render, marker] of [
    ["about", trust.renderAboutPage, "Archetype"],
    ["now", trust.renderNowPage, trust.nowPageRecord().day],
    ["contact", trust.renderContactPage, trust.CONTACT_EMAIL],
    ["privacy", trust.renderPrivacyPage, "serendipity-uid"],
    ["developers", trust.renderDevelopersPage, "/openapi.json"],
  ] as const) {
    const pageHtml = await render().text();
    if (!pageHtml.includes(marker)) throw new Error(`${name} page: rendered document does not mention ${marker} — did the copy move?`);
    await writeFile(`${OUT}/public/${name}.html`, pageHtml);
    trustSizes.push(`${name}.html ${pageHtml.length}B`);
  }

  console.log(
    `pages(gen): photos.html ${photosHtml.length}B (${photos.curatedPool(pool).length} tiles), ${albumSizes.join(", ")}${albumSizes.length ? ", " : ""}bot.html ${botHtml.length}B, ${trustSizes.join(", ")}, sitemap-images.xml ${imageCount} images`,
  );
}

phase("1f updates + restore");
// 1f) /updates and /restore as deploy-time documents.
//
// The only two dynamic pages whose data changes solely AT DEPLOY: bump-version.sh
// stages each entry in the release PR, so it ships in the same build. So baking
// them WHOLE costs no freshness at all, unlike
// /reading (6h Curius refresh) or /around (daily crawl), whose feeds move on
// their own, so only their shells are baked and the feed arrives as an island
// (step 5b, lib/island.ts).
//
// D1 is the record of what shipped; checkpoints.json is what this build serves.
// `bun run checkpoints:record` copies released entries into D1 from a workstation,
// and `bun run checkpoints:check` fails on drift (tools/check-checkpoints.ts).
{
  const nonce = `?build=${BUILD_NONCE}`;
  const updates = await import(pathToFileURL(resolve(OUT, "src/worker/updates.ts")).href + nonce);
  const points = JSON.parse(await readFile(`${OUT}/src/worker/checkpoints.json`, "utf8"));
  if (!points.length) throw new Error("updates/restore: the checkpoint projection is empty — both pages would ship with no log");
  const cp = { points, state: "ok" };

  const updatesHtml = await (await updates.renderWindowsUpdate(cp)).text();
  if (!updatesHtml.includes("wu-tag")) throw new Error("updates page: no changelog rows rendered — did the markup move?");
  await writeFile(`${OUT}/public/updates.html`, updatesHtml);

  const restoreHtml = await (await updates.renderSystemRestore(cp)).text();
  if (!restoreHtml.includes("srList")) throw new Error("restore page: no restore-point stage rendered — did the markup move?");
  await writeFile(`${OUT}/public/restore.html`, restoreHtml);

  console.log(
    `pages(gen): updates.html ${updatesHtml.length}B, restore.html ${restoreHtml.length}B (${points.length} checkpoints, newest ${points[points.length - 1].version})`,
  );
}

phase("1g markdown twins");
// 1g) the Markdown twins + per-section llms.txt indexes. Generated from the
// READABLE source in src/pages wherever a page has one, never from the staged
// copy: the staged pages are about to be rewritten (client edge, hashed asset
// refs) and index.html is about to be minified, none of which belongs in a twin.
// Because a twin is a pure function of source bytes, generating it here makes
// drift structurally impossible — no committed copy to fall behind, no step to
// forget. Same argument the dcz deltas won.
//
// It runs HERE, after 1d-1f, rather than up at 1c where it used to. A page with
// no prose source got skipped, which was right when every such page was rendered
// live by the Worker and wrong the moment the build started baking some of them
// into HTML. /updates and /restore fell into that gap: baked at 1f, twinned
// never, still advertising `flags.agents: true` and still answering an agent's
// `Accept: text/markdown` with HTML. Ordering was the whole bug.
//
// generatedRoot is therefore the staged tree, read in the one window where it is
// still honest: after the canonical renderers have written these documents and
// before the hashing, ref-rewriting, and minification passes touch them. Source
// first, hand-authored second (so /bot keeps the twin checkTwinFacts pins),
// generated only as the last resort.
// Handed to 1g2 below, which may only advertise a twin the build really wrote.
let twinFiles;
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
  // The registry advertises every agents:true surface to agents (MCP
  // resources/list), so each one owes a Markdown twin unless it declares the
  // representation its route renders live (`mimeType`, as /rn and the terminal
  // tools do). The skipped list above used to be the only record of a miss, and
  // it only ever reached a log line: six pages baked at 5b sat on it answering
  // agents in HTML. tools/lib/agent-representation.ts has the rule.
  const untwinned = agentSurfacesWithoutTwin(readManifest(".").surfaces, [...files.keys(), ...committed]);
  if (untwinned.length) {
    throw new Error(
      `md twins: agents:true surfaces with no Markdown twin: ${untwinned.join(", ")}. Give each a hand twin in src/content/md/ (a page baked after this step cannot be generated), declare the representation its route serves with mimeType, or drop flags.agents`,
    );
  }
  twinFiles = files;
  twinPathsHeld = [...files.keys(), ...committed].filter((rel) => rel.endsWith(".md"));
  await Promise.all(
    [...files].map(async ([rel, body]) => {
      const dest = `${OUT}/public${rel}`;
      await mkdir(dest.slice(0, dest.lastIndexOf("/")), { recursive: true });
      await writeFile(dest, body);
    }),
  );
  const twins = [...files.keys()].filter((k) => k.endsWith(".md")).length;
  const indexes = [...files.keys()].filter((k) => k.endsWith("llms.txt")).length;
  // Losing the twins would otherwise be silent: pages keep serving HTML and only
  // `Accept: text/markdown` degrades, which nothing else in the build watches.
  if (twins < 30) throw new Error(`md twins: generated only ${twins} twins (expected 30+) — did site-manifest.json or the page shape change?`);
  // The generated tier gets its own tripwire, because the failure that produced it
  // was silent in exactly this way: the reordering above is what feeds it, so a
  // future step that moves back ahead of 1f would empty it without failing anything.
  if (!generated.length) throw new Error("md twins: no twin came from the generated tier — did the twin step move back above the deploy-time page renders?");
  console.log(
    `md twins: ${twins} pages + ${indexes} section indexes staged (${generated.length} from generated HTML: ${generated.join(", ")}; ${skipped.length} Worker-rendered surfaces carry no prose source)`,
  );
}

// 1g2) the Explorer chrome, and the Markdown link that makes it worth having.
//
// Runs immediately after 1g because it needs the twin set that step just wrote:
// a page may only advertise `rel=alternate` where the build actually produced
// the file. Twins are build output, so no committed list could be right — the
// same argument that keeps src/worker/lib/csp-hashes.ts empty in the source tree.
//
// Injection is deliberately two string splices per page and no wrapper element:
// the address bar goes before `.content`, the pane goes just inside it, and
// luna.css turns `.content` into a two-column grid only when it finds a pane
// (`:has`). Wrapping the document would mean finding the matching close tag of
// `.content` in 30-odd staged files by hand, which is the one fragile way to do
// this.
//
// The homepage is excluded on purpose, and not for byte budget. It is not a
// folder: asked for a task list it has nothing to offer but "up to itself", and
// asked for a count it answers about whichever list it happens to render. The
// devices describe an object inside a folder, so they go where that is true.
{
  const { PLACES, addressBar, taskPane, taskRow } = await import("../src/worker/lib/explorer.ts");
  const { paneOffersTwin } = await import("./lib/twin-links.ts");
  const { objectNameOf } = await import("./lib/object-name.ts");

  // PLACES is a literal in a Worker module (no data file at runtime), so the
  // manifest is what keeps it honest. A section registered for the taskbar and
  // missing from the pane is drift the pane cannot show you.
  const manifest = JSON.parse(await readFile("config/site-manifest.json", "utf8"));
  const pinned = manifest.surfaces
    .filter((s) => s.flags && s.flags.taskbar)
    .map((s) => s.path)
    .sort();
  const declared = PLACES.map((p) => p.path).sort();
  if (pinned.join(",") !== declared.join(",")) {
    throw new Error(
      `explorer: lib/explorer.js PLACES disagrees with site-manifest.json taskbar surfaces\n  manifest: ${pinned.join(" ")}\n  explorer: ${declared.join(" ")}`,
    );
  }

  const twinPaths = [...twinFiles.keys()]
    .filter((rel) => rel.endsWith(".md"))
    .map((rel) => (rel === "/index.md" ? "/" : rel.slice(0, -3)))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  // Generated-module convention (shell-assets.ts, csp-hashes.ts): rewrite the
  // marked line in the STAGED copy so the Worker-rendered pages advertise the
  // same twins from the same source.
  {
    const target = `${OUT}/src/worker/lib/twins.ts`;
    const source = await readFile(target, "utf8");
    const marker = /^export const TWIN_PATHS = .*; \/\/ build:twins$/m;
    if (!marker.test(source)) throw new Error("explorer: build:twins marker missing from lib/twins.js");
    await writeFile(target, source.replace(marker, `export const TWIN_PATHS = ${JSON.stringify(twinPaths)}; // build:twins`));
  }

  const pages = (await readdir(`${OUT}/public`, { recursive: true }))
    .filter((f) => f.endsWith(".html") && !f.endsWith(".src.html") && !/^(i|images|og|cars|a)\//.test(f))
    .filter((f) => f !== "index.html");

  // One page's worth of work: the Explorer chrome and its Markdown link.
  const dressPage = (html: string, rel: string): { html: string; addedLink: boolean; addedChrome: boolean } => {
    const route = "/" + rel.replace(/(?:^|\/)index\.html$/, "").replace(/\.html$/, "");
    const normalized = route === "/" ? "/" : route.replace(/\/+$/, "");
    const twin = twinPaths.includes(normalized) ? (normalized === "/" ? "/index.md" : `${normalized}.md`) : null;

    // A count is a folder fact. The section indexes list their children in a
    // .shelf; every other page reports none rather than counting whatever list
    // it happens to contain.
    const details = [];
    if (rel.endsWith("/index.html") || !rel.includes("/")) {
      const shelf = /<ul\b[^>]*class="[^"]*\bshelf\b[^"]*"[\s\S]*?<\/ul>/.exec(html);
      const items = shelf ? (shelf[0].match(/<li\b/g) || []).length : 0;
      if (items) details.push({ term: "Contains", value: `${items} experiments` });
    }

    const options = {
      path: normalized,
      name: objectNameOf(html),
      tasks: twin ? [{ href: twin, label: "Read this as Markdown" }] : [],
      details,
    };

    let out = html,
      addedLink = false;
    if (twin && !/rel="alternate"[^>]*text\/markdown/.test(out)) {
      const tag = `<link rel="alternate" type="text/markdown" title="markdown source" href="${twin}">`;
      // Anchor on the canonical link where there is one, else on </head>. The
      // deploy-time documents come out of lunaPage(), which emits no canonical
      // tag, so a canonical-only anchor inserted nothing on exactly the pages
      // that could not advertise their twin any other way — while still counting
      // itself a success.
      const before = out;
      out = /<link rel="canonical"[^>]*>/i.test(out)
        ? out.replace(/(<link rel="canonical"[^>]*>)/i, `$1\n${tag}`)
        : out.replace(/<\/head>/i, `${tag}\n</head>`);
      if (out === before) throw new Error(`explorer: ${rel} has a twin but no <link rel=canonical> and no </head> to anchor the alternate link to`);
      addedLink = true;
    }

    let addedChrome = false;
    if (!out.includes('class="axp-tasks"')) {
      // Match AFTER the <head> edit above. Taking the index first and splicing
      // second put the address bar 90-odd characters early, inside the close
      // button's own <a> tag, on every page that gained a twin link.
      //
      // Both devices go BEFORE .content as its siblings; luna.css grids the
      // window around them. Putting the pane inside .content cost every page a
      // hole under its heading, because the pane then owned grid row 1.
      const contentOpen = /<(?:main|div)\b[^>]*? class="content(?: [^"]*)?"[^>]*>/.exec(out);
      if (contentOpen) {
        out = out.slice(0, contentOpen.index) + String(addressBar(options)) + String(taskPane(options)) + out.slice(contentOpen.index);
        addedChrome = true;
      }
    } else if (twin && paneOffersTwin(out, twin) === false) {
      // A pane lunaPage already drew (steps 1e and 1f render /photos, /bot, the
      // albums, /updates and /restore before this step knows any twin), so it
      // lists the object's other tasks and not this one. The row goes first in
      // "Object tasks", where lunaPage puts it when it does know.
      const group = /<section class="axp-group"><h2>Object tasks<\/h2><ul>/.exec(out);
      if (!group) throw new Error(`explorer: ${rel} has a pane with no "Object tasks" group to add its Markdown twin to`);
      const at = group.index + group[0].length;
      out = out.slice(0, at) + String(taskRow({ href: twin, label: "Read this as Markdown", glyph: "≡" })) + out.slice(at);
    }
    // Long essays fold their later sections below the first screen (prose-fold.ts).
    // Here, because every staged page and its readable twin pass through this one
    // function, so the twin keeps being the same program as the page it explains.
    out = foldLongProse(out);
    // After the folds, so a page whose first paint waits for its first fold
    // pauses only past it (parser-pause.ts).
    out = pauseBelowFirstScreen(out, { afterFirstFold: NON_BLOCKING_PAGES.includes(rel) });
    return { html: out, addedLink, addedChrome };
  };

  const outcomes = await Promise.all(
    pages.map(async (rel) => {
      const file = `${OUT}/public/${rel}`;
      const html = await readFile(file, "utf8");
      const hasChrome = html.includes('class="axp-tasks"');
      const windowed = /<(?:main|div)\b[^>]*? class="content(?: [^"]*)?"[^>]*>/.test(html) && /<div class="window"/.test(html);
      if (!hasChrome && !windowed) return null;
      const result = dressPage(html, rel);
      await writeFile(file, result.html);
      return result;
    }),
  );
  const dressed = outcomes.filter((result) => result?.addedChrome).length;
  const linked = outcomes.filter((result) => result?.addedLink).length;

  // Both counts are tripwires for the same silent failure: a shape change in the
  // staged markup that makes the regexes above match nothing, leaving every page
  // quietly without its chrome or its alternate link.
  if (dressed < 30) throw new Error(`explorer: dressed only ${dressed} staged pages (expected 30+) — did the .window/.content shape change?`);
  if (linked < 30) throw new Error(`explorer: linked only ${linked} pages to a Markdown twin (expected 30+) — is the canonical link still in <head>?`);
  console.log(
    `explorer chrome: address bar + task pane on ${dressed} staged pages; ${linked} advertise a Markdown twin; ${twinPaths.length} twin paths handed to the Worker`,
  );
}

// 1g3) /llms-full.txt, the map plus every writing post and every Garage and LWE
// explainer, inlined.
//
// Build output on the twins' argument, and it reads the twins 1g just wrote
// rather than re-extracting anything, so each explainer here is byte-for-byte
// what its `.md` URL serves. The Worker used to assemble the writing half per
// request, one ASSETS lookup per post; inlining 39 explainers that way would
// spend most of Workers Free's 50-subrequest ceiling (gotcha 36) on one route.
// Staged at the path the route shadows: /llms-full.txt is run_worker_first, so
// the x402 handler is the only door to it.
//
// Floors, because every failure here is an absence: a post whose .txt did not
// stage, or a section whose twins stopped generating, would otherwise ship a
// shorter file that reads as complete.
{
  const { renderLlmsFull, WRITING_HEADING } = await import("../src/worker/lib/llms-full.ts");
  const { INDEXED_SECTIONS, readManifest, twinPath } = await import("./gen-md-twins.ts");
  const map = await readFile(`${OUT}/public/llms.txt`, "utf8");
  const posts = JSON.parse(await readFile(`${OUT}/public/writing/posts.json`, "utf8"));
  const writing = await Promise.all(
    posts.map(async (p) => ({
      title: p.title,
      date: p.date,
      path: `/writing/${p.slug}.txt`,
      body: await readFile(`${OUT}/public/writing/${p.slug}.txt`, "utf8"),
    })),
  );
  if (!writing.length) throw new Error("llms-full: posts.json staged no writing posts");

  const manifest = readManifest(".");
  const sections = [{ heading: WRITING_HEADING, docs: writing }];
  const counts: string[] = [];
  for (const section of INDEXED_SECTIONS) {
    // Same order as the section's own llms.txt: the section page, then the
    // registry order. A surface with no twin (none today) is left out, exactly
    // as that index lists it under "HTML only".
    const own = manifest.surfaces.filter((s) => s.section === section);
    const head = own.find((s) => s.kind === "section") || own[0];
    const docs = [head, ...own.filter((s) => s !== head)].flatMap((s) => {
      const body = twinFiles.get(twinPath(s.path));
      return body ? [{ title: s.title, path: twinPath(s.path), body }] : [];
    });
    if (docs.length < 10) throw new Error(`llms-full: only ${docs.length} ${section} twins to inline (expected 10+) — did step 1g stop writing them?`);
    sections.push({ heading: `${head.title}: full text`, docs });
    counts.push(`${docs.length} ${section}`);
  }

  const body = renderLlmsFull(map, sections);
  await writeFile(`${OUT}/public/llms-full.txt`, body);
  twinHeadStart(body);
  console.log(`llms-full: ${writing.length} writing posts + ${counts.join(" + ")} explainers, ${Buffer.byteLength(body)} bytes`);
}

phase("5 worker css");
// 5) worker-module CSS: minify static CSS template literals marked with a
// leading /*min*/ sentinel. Only a literal with an interpolation stays unmarked
// (the pass refuses one); readable source stays in the tree while only the
// staged Worker bytes shrink, in the bundle AND on the wire.
//
// It walks all three trees the site Worker bundles. It walked src/worker alone
// until 2026-09-30, and by then 16 static literals sat unmarked, 106 KB of CSS
// that shipped as authored: /lens alone was 57.8 KB, re-sent on every ?url= scan
// (no-store, so compressed by the edge at about q4: 14.9 KB there, 9.2 KB
// minified), and cal's and Serendipity's page CSS was out of the walk's reach
// entirely. inbox.ts carried a sentinel on the line ABOVE its literal, which
// the pass cannot see; the sentinel has to open the literal.
{
  const roots = [`${OUT}/src/worker`, `${OUT}/cal/src`, `${OUT}/serendipity`];
  const jsFiles = (
    await Promise.all(
      roots.map(async (dir) => (await readdir(dir, { recursive: true })).filter((f) => f.endsWith(".js") || f.endsWith(".ts")).map((rel) => `${dir}/${rel}`)),
    )
  ).flat();
  let litCount = 0,
    saved = 0,
    fileCount = 0;
  const perRoot = new Map<string, number>();
  for (const path of jsFiles) {
    const rel = path.slice(OUT.length + 1);
    const src = await readFile(path, "utf8");
    // Minifies each literal's runtime VALUE and escapes the result back into
    // source. tools/lib/css-literal.ts has the two escapes this used to lose.
    const { out, literals } = spliceMinLiterals(rel, src, (css) => minifyCss(rel, css));
    if (!literals.length) continue;
    const root = roots.find((r) => path.startsWith(r + "/"))!;
    perRoot.set(root, (perRoot.get(root) ?? 0) + literals.length);
    litCount += literals.length;
    for (const l of literals) saved += l.source.length - l.spliced.length;
    const parsed = minifySync(rel, out, {
      module: false,
      compress: false,
      mangle: false,
      codegen: { removeWhitespace: false, legalComments: "inline" },
    });
    if (parsed.errors.length) {
      throw new Error(`${rel}: minifying CSS broke JS parse: ${parsed.errors.map((e) => e.message).join("; ")}`);
    }
    await writeFile(path, out);
    fileCount++;
  }
  // A FLOOR, because every failure this pass has had was an absence. The marker
  // scan matched nothing at all after the Worker moved from .js to .ts, and with
  // no floor it printed "0 literals" and shipped unminified CSS on every
  // Worker-rendered page for as long as nobody read the line. The extension list
  // above is fixed; the next rename, or an edit to the sentinel, is not.
  //
  // It is PER ROOT since the walk became three roots, because a total cannot see
  // one tree falling out: cal and Serendipity carry 3 and 1 of the 23, so losing
  // either leaves a sum that still clears any floor set below it. Each root's
  // number is what it carried when the walk became three roots (2026-09-30).
  const FLOORS = { [`${OUT}/src/worker`]: 19, [`${OUT}/cal/src`]: 3, [`${OUT}/serendipity`]: 1 };
  for (const [root, floor] of Object.entries(FLOORS)) {
    const found = perRoot.get(root) ?? 0;
    if (found < floor)
      throw new Error(
        `worker CSS: found only ${found} /*min*/ literals under ${root.slice(OUT.length + 1)} (expected ${floor}+) — did the sentinel change, or did the walk stop reaching that tree?`,
      );
  }
  console.log(`worker CSS: minified ${litCount} /*min*/ literals across ${fileCount} modules, ~${(saved / 1024).toFixed(1)}KB raw saved`);
}

// 5b, started early. The bake reads only the staged Worker, cal and Serendipity
// trees (final once step 5 above has minified their CSS) and writing/posts.json
// with the post bodies (final since step 1), and nothing from here to 5b writes
// either. So it runs as a child process beside steps 1h to 4, into a private
// directory, and step 5b collects it: about 80 ms of waiting on a fresh process,
// overlapped with work. Its log is held and printed at 5b, where it always was.
const BAKED = `${OUT}/baked`;
const bake = new Promise<{ code: number | null; log: string }>((resolve) => {
  const child = spawn(process.execPath, ["tools/bake-worker-pages.ts", OUT, BAKED], { stdio: ["ignore", "pipe", "pipe"] });
  let log = "";
  child.stdout.on("data", (d) => {
    log += d;
  });
  child.stderr.on("data", (d) => {
    log += d;
  });
  child.once("error", (e) => resolve({ code: -1, log: log + String(e) }));
  child.once("close", (code) => resolve({ code, log }));
});

phase("1h feeds");
// 1h) RSS feeds for the three authored sections.
//
// Build output for the same reason the twins are: a feed is a pure function of
// site-manifest.json, the sitemap's <lastmod> dates, and posts.json, so there is
// no committed copy to fall behind. Dates come from the sitemap rather than git,
// because a whitespace fix must not republish an item to every subscriber.
//
// The count is asserted for the same reason the twin count is: losing a feed is
// silent, since the pages keep serving and only subscribers notice.
{
  const { buildFeeds, FEEDS } = await import("./gen-feeds.ts");
  const feeds = buildFeeds(".");
  if (feeds.size !== FEEDS.length) {
    throw new Error(`feeds: generated ${feeds.size} of ${FEEDS.length} declared feeds`);
  }
  let items = 0;
  for (const [route, body] of feeds) {
    const count = (body.match(/<item>/g) || []).length;
    // An empty feed is worse than no feed: a reader that subscribes to one keeps
    // polling it forever and never learns anything went wrong.
    if (!count) throw new Error(`feeds: ${route} has no items — did the manifest sections or sitemap lastmod dates change shape?`);
    items += count;
    const dest = `${OUT}/public${route}`;
    await mkdir(dest.slice(0, dest.lastIndexOf("/")), { recursive: true });
    await writeFile(dest, body);
  }
  console.log(`feeds: ${feeds.size} RSS feeds, ${items} items total`);
}

phase("1i search index");
// 1i) /search-index.json, the corpus /search ranks and /ask publishes.
//
// Build output on the twins' argument, and it earned the move the hard way: the
// index was a COMMITTED file and froze twice, on 2026-08-18 (the roots walked a
// `www` the src/pages split had deleted, so the script exited ENOENT) and again
// on 2026-08-24 (the roots were right and nobody ran the script). Two different
// causes, one shape — a checked-in derivative with nothing diffing it against
// the source it derives from. Generating it here retires the shape rather than
// the cause, which is why this is not a third fix to the generator.
//
// The walk reads SOURCE, but this has to run after 1g: a page rendered at 1e/1f
// has no prose file to index, the surface registry's `searchIndex` flag is the
// declared way in for exactly those (16 on 2026-12-15), and their text is the
// Markdown twin 1g staged. A generated page is missing from search because
// nobody set its flag, never because this step ran too early.
{
  const { buildSearchIndex, passageSources, stagedTwins } = await import("./generate-search-index.ts");
  const index = await buildSearchIndex(".", { read: readDocumentMemo, twin: stagedTwins(`${OUT}/public`) });
  // Both floors guard a SILENT failure, which is the only kind this artifact
  // has. getSearchIndex() in search.ts falls back to an empty list on a
  // missing or unreadable file, so a collapsed index renders /search perfectly
  // and finds nothing, and /ask answers with an empty result set rather than an
  // error. Neither reaches a log. A number that must not fall is the only
  // tripwire available.
  if (index.records.length < 50) {
    throw new Error(`search index: only ${index.records.length} records (expected 50+) — did a ROOTS directory move, or site-manifest.json change shape?`);
  }
  // The registry is a SECOND input and gets its own floor, because a corpus can
  // be the right size and still have lost every worker-rendered surface. On
  // 2026-10-16 the walk alone yields 52 records, which clears the count floor
  // above, so this line is the only thing watching the registry half.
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
  const { length: passages } = readPassagePack(passagePack).passages;
  if (passages < 400) throw new Error(`passage pack: only ${passages} passages (expected 400+, 641 on 2026-12-15); did step 1g stop writing twins?`);
  await writeFile(`${OUT}/public/passages.pack`, passagePack);
  console.log(`passage pack: ${passages} passages, ${passagePack.length} bytes`);
}

// 1g4) schema.org Article on every Garage and LWE page: author, date, headline.
// tools/lib/article-ld.ts says where each field comes from. It runs on the
// staged copy (after 1g2 dressed it, before 7b minifies it), so the authored
// pages and `bun run dev` carry none, the same standing as the Explorer chrome.
// A content page with no sitemap date or no headline fails the build by name:
// an Article with an invented date would be worse than none.
{
  const { articleLd, articleLdScript, injectArticleLd } = await import("./lib/article-ld.ts");
  const { sitemapDates } = await import("./gen-feeds.ts");
  const dates = sitemapDates(await readFile("public/sitemap.xml", "utf8"));
  const { surfaces } = JSON.parse(await readFile("config/site-manifest.json", "utf8"));
  const articles = surfaces.filter((s) => s.kind === "content" && /^\/(garage|lwe)\//.test(s.path));
  let written = 0;
  for (const surface of articles) {
    const file = `${OUT}/public${surface.path}.html`;
    if (!existsSync(file)) continue; // Worker-rendered (/garage/dyno): no staged document to carry it
    const html = await readFile(file, "utf8");
    const ld = articleLd({ path: surface.path, section: surface.section, html, date: dates.get(surface.path) });
    const next = injectArticleLd(html, articleLdScript(ld));
    if (next !== html) {
      await writeFile(file, next);
      written++;
    }
  }
  if (written < 30) throw new Error(`article-ld: only ${written} of ${articles.length} Garage/LWE pages got an Article; expected 30 or more`);
  console.log(`article-ld: ${written} of ${articles.length} Garage/LWE pages carry a schema.org Article`);
}

phase("2 homepage");
// 2) homepage HTML: minify the served copy. Its readable original is
// src/pages/index.html itself, which /index.src.html redirects to on GitHub
// (src/worker/lib/repo-twins.ts), so the build ships no copy of it. The worker rewrites this response as a stream,
// so doing this before ASSETS.fetch keeps the rewriter path allocation-free.
{
  // `staged` is src/pages/index.html plus step 1b's injected client edge, and it
  // is what gets minified and served. Reading the authored file here instead
  // would drop the injection on the floor and quietly cost the homepage its
  // first-paint mirror (it did, for one commit). The readable twin is the
  // authored file, and its inline block says in so many words that the client
  // edge is injected by build.ts from luna.css.
  const staged = await readFile(`${OUT}/public/index.html`, "utf8");
  const srcPath = "/index.src.html";
  const banner = `<!-- minified at deploy; readable source: ${srcPath} -->\n`;
  const inlineMinified = transformInlineHtmlBlocks(staged, "src/pages/index.html");
  const body = minifyHtml(inlineMinified);
  const min = banner + body;
  for (const [label, marker] of HTML_MARKERS) {
    if (!marker.test(min)) throw new Error("index.html: HTML minifier lost required marker " + label);
  }
  // the served copy must actually carry the injection
  if (!/border:\s*6px solid (?:#ece9d8|var\(--face,#ece9d8\))/.test(min)) throw new Error("index.html: the minified homepage lost the injected client edge");
  // The pre-minification copy, unserved, for the test that holds the minifier to
  // every page's meaning; step 7b leaves the same for the other pages.
  await mkdir(dirname(minifyInput("index.html")), { recursive: true });
  await writeFile(minifyInput("index.html"), staged);
  await writeFile(`${OUT}/public/index.html`, min);
  console.log(
    `index.html: ${staged.length} -> ${min.length} bytes (readable source: ${srcPath}, a redirect to the repository; inline JS/CSS use existing minifiers)`,
  );
}

phase("3 shells");
// Each script ships the pipeline config/minify-picks.json names for its exact
// bytes (tools/lib/minify-picks.ts has why the build replays a pick instead of
// choosing). A stale pick ships oxc output. MINIFY_PICKS=off ships oxc for
// every script, which is the baseline build tools/check-minify-diff.ts compares
// a pick against.
const picks = process.env.MINIFY_PICKS === "off" ? null : readPicks();
const pickVersions = await engineVersions();
const stalePicks: string[] = [];

// 3) shells: minify the served file. Its readable twin, /<name>.src.js, is a
// redirect to src/client/<name>.ts on GitHub (src/worker/lib/repo-twins.ts). The
// type-erased source this step minifies goes to minifyInput(), outside the served
// tree, because bun run minify:pick re-picks from exactly those bytes.
for (const { file, twin: srcPath, marker, module } of minifiedScripts()) {
  const src = await readFile(`${OUT}/public/${file}`, "utf8");
  await mkdir(dirname(minifyInput(file)), { recursive: true });
  await writeFile(minifyInput(file), src);

  // An ES module parses as one (a script parse refuses `export`), and its
  // top-level names are module-scoped rather than globals, so mangling them is
  // safe and is where most of such a file's saving comes from.
  const state = picks === null ? null : freshness(picks[file], src, pickVersions, module);
  let code: string;
  if (state?.kind === "fresh") {
    code = await replayPick(state.pick, src, { filename: file, module });
  } else {
    if (state?.kind === "stale") stalePicks.push(`${file} (${state.reason})`);
    code = module
      ? minifyJavaScript(`src/client/${file}`, src, { ...OXC_MINIFY_OPTIONS, module: true, mangle: { toplevel: true } })
      : minifyJavaScript(`src/client/${file}`, src);
  }
  const banner = `/*! minified at deploy - readable source: ${srcPath} */\n`;
  const min = banner + code;

  // tripwires: a transform that breaks these invariants must fail the deploy
  if (marker && !min.includes(marker)) {
    throw new Error(`${file}: minified output lost the "${marker}" marker`);
  }

  await writeFile(`${OUT}/public/${file}`, min);
  console.log(`${file}: ${src.length} -> ${min.length} bytes (readable source: ${srcPath}, a redirect to the repository)`);
}

if (stalePicks.length) {
  console.log(
    `minify picks: ${stalePicks.length} script(s) shipped oxc output, since their pick is stale: ${stalePicks.join(", ")}. Run \`bun run minify:pick\` to re-pick.`,
  );
}

phase("4 luna.css");
// 4) luna.css: the one shared external stylesheet, minified, with its readable
// source at /luna.src.css: a redirect to src/styles/luna.css on GitHub
// (src/worker/lib/repo-twins.ts), since the source IS the readable twin. Repaired, it
// goes 63KB->35KB raw / 16.0KB->7.35KB brotli — an ~8.7KB saving on a
// render-blocking sheet every worker-rendered + garage/lwe page loads, almost
// all of it the heavy View-Source comments (which live on in src/styles/luna.css).
// Owner-approved 2026-07 as the ONE non-shell file the build is allowed to
// minify. The first-interaction sheets the registry lists (nav-run.css,
// nav-tray.css and the rest) are explicit exceptions: each was extracted from
// luna.css and loads only with its matching JS.
//
// 4b) the LWE conversation pages share their byte-identical structural CSS
// (lwe-base.css) instead of embedding it in every page, under the same
// contract: author the source directly, ship a small minified render-blocker,
// and point its banner at the source in the repository. Which sheets these are is the registry's call.
for (const file of minifiedStyles()) {
  const twin = file.replace(".css", ".src.css");
  const src = await readFile(`src/styles/${file}`, "utf8");
  const code = minifyCss(`src/styles/${file}`, src);
  const out = `/*! minified at deploy - readable source: /${twin} */\n` + code;
  await writeFile(`${OUT}/public/${file}`, out);
  console.log(`${file}: ${src.length} -> ${out.length} bytes (readable source: /${twin}, a redirect to the repository)`);
}

phase("5b rendered pages");
// 5b) render deterministic Worker pages into the staged static tree, in a
// FRESH PROCESS (tools/bake-worker-pages.ts). Importing them here handed the
// renderers whatever this process had already loaded: src/worker/lib/twins.ts from
// before 1g2 filled in TWIN_PATHS, and lib/chrome.ts from before step 5 minified its CSS
// literal, because an import's query busts the entry module and none of its
// dependencies. That file has the long form; the twin-link check after the
// ratchet is what fails if a bake ever reads a stale list again.
{
  const baked = await bake;
  if (baked.log) process.stdout.write(baked.log);
  if (baked.code !== 0) throw new Error(`static renders: tools/bake-worker-pages.ts exited ${baked.code}`);
  // into public/, where the pages would have been written in place
  for (const rel of await readdir(BAKED, { recursive: true })) {
    const from = `${BAKED}/${rel}`;
    if ((await stat(from)).isDirectory()) continue;
    await mkdir(resolve(OUT, "public", rel, ".."), { recursive: true });
    await rename(from, `${OUT}/public/${rel}`);
  }
  await rm(BAKED, { recursive: true, force: true });
  // THE RATCHET, since 2026-09-25. Every registered surface either has a built
  // document by now or is named in config/per-request-pages.json with a reason.
  // So a new Worker-rendered page cannot arrive per request by default: it fails
  // here until it is built at deploy (lib/island.ts) or argues its case in the
  // ledger. The ledger can only shrink, because an entry whose page is built, is
  // unregistered, or carries no reason fails too. The registry floor stops a
  // manifest that stopped parsing from passing over zero surfaces.
  {
    const manifest: { surfaces: { path: string }[] } = JSON.parse(await readFile("config/site-manifest.json", "utf8"));
    const ledger: Record<string, string> = JSON.parse(await readFile("config/per-request-pages.json", "utf8")).pages ?? {};
    const surfaces = new Set<string>(manifest.surfaces.map((s) => s.path));
    if (surfaces.size < 60) throw new Error(`per-request ratchet read only ${surfaces.size} registered surfaces — the scanner has lost the registry`);
    const built = (p: string) => existsSync(`${OUT}/public${p === "/" ? "/index" : p}.html`) || existsSync(`${OUT}/public${p}/index.html`);
    const problems: string[] = [];
    for (const p of surfaces) {
      if (!built(p) && !(p in ledger))
        problems.push(
          `${p} is rendered per request: build it at deploy (lib/island.ts), or add it to config/per-request-pages.json with the reason it cannot be`,
        );
    }
    for (const [p, why] of Object.entries(ledger)) {
      if (!surfaces.has(p)) problems.push(`${p} is in config/per-request-pages.json but is not a registered surface`);
      else if (built(p)) problems.push(`${p} is built now: remove it from config/per-request-pages.json`);
      // A reason is a sentence. The JSON is read as strings, so a missing or
      // non-string value arrives here as something String() makes short.
      if (String(why ?? "").trim().length < 20) problems.push(`${p} needs a reason in config/per-request-pages.json, not ${JSON.stringify(why)}`);
    }
    if (problems.length) throw new Error(`per-request ratchet:\n  ${problems.join("\n  ")}`);
    console.log(
      `per-request ratchet: ${surfaces.size - Object.keys(ledger).length} of ${surfaces.size} registered surfaces are built documents; ${Object.keys(ledger).length} stay per request, each with a reason`,
    );
  }
  // THE TWIN LINKS, since 2026-09-30. Every page is staged by now, so every page
  // whose route has a Markdown twin must say so: the alternate link in <head>,
  // and the task in its explorer pane where it carries one. The twin set is the
  // Markdown 1g actually wrote, never TWIN_PATHS, so a renderer that read a stale
  // or empty list fails here by page (tools/lib/twin-links.ts). The floor stops a
  // walk or a twin set that came back empty from passing over nothing.
  {
    const { routeOf, twinLinkProblems } = await import("./lib/twin-links.ts");
    const twinRoutes = [...twinFiles.keys()].filter((rel) => rel.endsWith(".md")).map((rel) => (rel === "/index.md" ? "/" : rel.slice(0, -3)));
    const staged = await readFile(`${OUT}/src/worker/lib/twins.ts`, "utf8");
    const listed = new Set<string>(JSON.parse(/^export const TWIN_PATHS = (.*); \/\/ build:twins$/m.exec(staged)?.[1] ?? "[]"));
    if (listed.size !== twinRoutes.length || twinRoutes.some((route) => !listed.has(route))) {
      throw new Error("twin links: the staged lib/twins.ts TWIN_PATHS disagrees with the twins 1g wrote");
    }
    const pages = await Promise.all(
      (await readdir(`${OUT}/public`, { recursive: true }))
        .filter((f) => f.endsWith(".html") && !f.endsWith(".src.html") && !/^(i|images|og|cars|a)\//.test(f))
        .map(async (rel) => ({ rel, html: await readFile(`${OUT}/public/${rel}`, "utf8") })),
    );
    const problems = twinLinkProblems(pages, twinRoutes);
    if (problems.length)
      throw new Error(`twin links: ${problems.length} page(s) do not advertise the Markdown twin the build wrote:\n  ${problems.join("\n  ")}`);
    const covered = pages.filter((p) => twinRoutes.includes(routeOf(p.rel))).length;
    if (covered < 30) throw new Error(`twin links: only ${covered} staged pages have a twin (expected 30+); did the walk or the twin set come back empty?`);
    console.log(`twin links: all ${covered} staged pages with a Markdown twin advertise it`);
  }
}

// The staged files step 6 content-hashes into /a/ that step 5c ranks as the
// SHELL. The registry declares each hashed asset shell-scoped or page-scoped;
// the page-scoped ones (the /serendipity island, the LWE ask widget, the
// vendored pretext library, the /dotfiles checklist, the /pixel-peeper trial
// manifest, quiz.css) are hashed like the shell and RANKED like pages. The shell tier orders names by their
// uses inside the shell alone, so a page-scoped file in that set would let an
// edit to ask.js (which reads three --font-* tokens) reorder luna.css's short
// names and re-mint every page (gotcha 35).
//
// Step 6 hashes from the same registry, so an asset cannot join /a/ without
// being placed in one tier or the other.
const SHELL_RANKED = shellRankedFiles();

phase("5c custom properties");
// 5c) shorten every CSS custom property name, across the whole staged tree.
//
// The palette is authored for people and 100-odd of those names are distinct
// strings, which is the one thing brotli cannot discount. Measured 2026-09-08:
// -272 B brotli over the five stylesheets, 93% of it luna.css.
//
// It runs HERE, after every document, stylesheet and Worker CSS literal is
// staged and before step 6 hashes anything, so the content hashes, the CSP
// hashes at 7c and the deltas at 8 all see final bytes.
//
// The names come in two tiers (planNames has the argument): a name a hashed
// shell file defines is ranked by the shell's own uses, and everything else is
// placed by a hash of its name. So an edit to one page's CSS cannot rename a
// token inside luna.css and re-mint every page (gotcha 35), which one site-wide
// ranking did on 2026-09-24. Comments in page CSS are still unminified here and
// still count as uses, which no longer matters: no tier reads a page's counts.
//
// The `.src.*` twins are skipped on purpose: they are the readable copy, and
// `--surface-window` is what makes them worth reading. minify-input/ is skipped
// because it is the minifier's input, which a pick's digest names exactly.
{
  const { RESERVED, planNames, applyMangle, assertIntegrity, assertNoDynamicPropertyNames, pruneUnread, unresolved } =
    await import("./lib/mangle-custom-properties.ts");

  const staged = (await readdir(OUT, { recursive: true }))
    .filter((f) => /\.(css|html|js|ts|mjs)$/.test(f))
    .filter((f) => !/\.src\.(css|html|js)$/.test(f))
    .filter((f) => !f.startsWith(`${MINIFY_INPUT_DIR}/`))
    .filter((f) => !f.startsWith("src/dict/"));

  // Read concurrently, then entered in listing order, the order the plan saw
  // when this read one file at a time (21 ms of the step's 55 on 2026-10-08).
  const texts = await Promise.all(
    staged.map(async (rel) => {
      const full = `${OUT}/${rel}`;
      return (await stat(full)).isFile() ? readFile(full, "utf8") : null;
    }),
  );
  const staged0 = new Map<string, string>();
  staged.forEach((rel, i) => {
    const text = texts[i];
    if (text !== null) staged0.set(rel, text);
  });

  // A name assembled at runtime is the one input a find-and-replace cannot
  // follow, so it is a build failure rather than a silent miss.
  assertNoDynamicPropertyNames(staged0);

  // Definitions nothing reads leave the stylesheets first, so they take no
  // short name either (42 of luna.css's 174 on 2026-10-09, 205 B brotli).
  // Pruning may never change what dangles: a dropped name was read nowhere.
  const pruned = pruneUnread(staged0, (rel) => rel.endsWith(".css"));
  const before = pruned.files;
  const danglingAt = (files: Map<string, string>) => [...unresolved(files)].sort().join(" ");
  if (danglingAt(staged0) !== danglingAt(before)) throw new Error("mangle: pruning unread definitions changed the dangling var() set");

  const map = planNames(before, SHELL_RANKED);
  const after = new Map<string, string>();
  for (const [rel, text] of before) after.set(rel, applyMangle(text, map));

  // The floor is what stops a collector that quietly stops matching from
  // reporting a clean pass, the same argument as the twin and CSP-hash floors.
  assertIntegrity(before, after, map, 80);

  const changed = [...after].filter(([rel, text]) => text !== staged0.get(rel));
  await Promise.all(changed.map(([rel, text]) => writeFile(`${OUT}/${rel}`, text)));
  const touched = changed.length;
  console.log(
    `custom properties: ${pruned.dropped.length} unread definitions dropped, ${map.size} renamed across ${touched} staged files (${RESERVED.size} reserved for the DOM calls that name them)`,
  );
}

phase("5e class names");
// 5e) shorten CSS class names across the whole staged tree: stylesheets, page
// markup, client scripts and the Worker source that builds markup, at once.
//
// spokeshave's census (spokeshave/src/classes.ts) records every class position
// with its offset and decides which names nothing else in the tree could
// become; lib/class-names.ts names them in the shell and hashed tiers 5c uses.
// It runs after 5c for the same reasons 5c runs where it does: every document
// and Worker literal is staged, and step 6 has not hashed anything yet, so the
// content hashes, CSP hashes and deltas all see final bytes.
//
// The `.src.*` twins keep the authored names, as they keep the custom property
// names: they are the readable copy.
//
// CLASS_NAMES=off skips the step, which is the baseline check-minify-diff.ts
// --classes records a rename against.
//
// A later step that reads a class out of a staged page asks servedClass for
// the name it ships as (gotcha 113).
let servedClass = (name: string): string => name;
// The class-name proof, running on its own thread; awaited before the build reports.
let classNamesProven: Promise<void> = Promise.resolve();
if (process.env.CLASS_NAMES === "off") console.log("class names: skipped (CLASS_NAMES=off)");
else {
  const { censusFile, planRename, proveRename } = await import("./lib/class-names.ts");
  const staged = (await readdir(OUT, { recursive: true })).filter(censusFile).sort();
  const texts = await Promise.all(
    staged.map(async (rel) => {
      const full = `${OUT}/${rel}`;
      return (await stat(full)).isFile() ? readFile(full, "utf8") : null;
    }),
  );
  const before = new Map<string, string>();
  staged.forEach((rel, i) => {
    const text = texts[i];
    if (text !== null) before.set(rel, text);
  });
  // The floor is 600 of the 1,151 names renameable on 2026-11-22, so a census
  // that quietly stops matching fails here instead of shipping a no-op.
  const FLOOR = 600;
  // Memoized: the rename is a pure function of the staged files it reads, the
  // shell set and the code below, so a build whose inputs match the last one
  // skips both censuses (3.7 s of a 6.5 s warm build on 2026-11-23). The key
  // names the step's own code by digest and spokeshave by its installed
  // classes.ts and package.json, which pins terser and amaro exactly.
  const resolveHere = (spec: string) => Bun.resolveSync(spec, import.meta.dir);
  const CLASS_NAMES_STEP = `class-names floor ${FLOOR} ${digestFile("tools/lib/class-names.ts")} spokeshave ${digestFile(resolveHere("spokeshave/classes"))} ${digestFile(resolveHere("spokeshave/package.json"))}`;
  const parts = [JSON.stringify([...SHELL_RANKED].sort()), ...[...before].flatMap(([rel, text]) => [rel, text])];
  type Renamed = { map: Array<[string, string]>; changed: Array<[string, string]>; names: number; tainted: number };
  // On a miss the plan is ready after one census and the proof runs on a worker
  // thread through the rest of the build; classNamesProven is awaited before the
  // build reports its staged tree, and an entry is written only once its proof
  // has passed. On a hit both are done.
  const planned = Promise.withResolvers<Renamed>();
  classNamesProven = cache
    .memoBatch(CLASS_NAMES_STEP, [parts], async () => {
      const plan = planRename(before, SHELL_RANKED);
      const renamed: Renamed = {
        map: [...plan.map],
        changed: [...plan.after].filter(([rel, text]) => text !== before.get(rel)),
        names: plan.before.counts.size,
        tainted: plan.before.tainted.size,
      };
      planned.resolve(renamed);
      const proofStarted = performance.now();
      await proveRename(plan, FLOOR);
      console.log(`class names: the rename is proven, by a second census on its own thread (${Math.round(performance.now() - proofStarted)} ms)`);
      return [JSON.stringify(renamed)];
    })
    .then(
      ([text]) => planned.resolve(JSON.parse(text)),
      (error: unknown) => {
        planned.reject(error);
        throw error;
      },
    );
  const result = await planned.promise;
  const map = new Map(result.map);
  const changed = result.changed;
  const census = { counts: { size: result.names }, tainted: { size: result.tainted } };
  await Promise.all(changed.map(([rel, text]) => writeFile(`${OUT}/${rel}`, text)));
  servedClass = (name) => map.get(name) ?? name;
  // Beside the staged tree, never served: what a test reading a built page
  // needs to find a class under the name it ships as.
  await writeFile(`${OUT}/class-names.json`, JSON.stringify(Object.fromEntries([...map].sort(([a], [b]) => (a < b ? -1 : 1))), null, 1) + "\n");
  console.log(
    `class names: ${map.size} of ${census.counts.size} renamed across ${changed.length} staged files (${census.tainted.size} files with an untraced class sink)`,
  );
}

phase("5d quiz data");
// 5d) the understanding check's payload leaves the document.
//
// Each garage and LWE page authors its quiz as one inline luq-data JSON block,
// and that stays the authoring form (pages:check lints it there, and `bun run
// dev` serves it there). The SERVED page gets an empty luq-data element whose
// data-src names /a/quiz-<page>.<hash8>.json, and quiz.js fetches that file as
// the reader nears the end. Measured 2026-09-30: the 38 payloads were 66.3 KiB
// of the 630.6 KiB first view across 70 pages at q11, unique per page so the
// family dictionary could not discount them. tools/lib/quiz-data.ts has the
// shape and why the element stays.
//
// HERE, after 5c renamed custom properties (so the file holds exactly the bytes
// the page used to ship) and before step 6. The family dictionary is trained in
// step 8 on the served pages, which no longer carry these blocks. Step 7 then gives each file its
// q11 twin like every other /a/ asset. It stays off the dictionary path
// (DICTIONARY_TYPES in lib/assets.ts): the name is per page, so there is no
// earlier version of the same URL family for a delta to start from.
//
// The Markdown twins are untouched: step 1g reads the SOURCE, and html-to-md
// never emits a script body either way.
{
  const { extractQuizData, quizBase, quizReference } = await import("./lib/quiz-data.ts");
  const { renderQuizHtml } = await import("./lib/quiz-html.ts");
  await mkdir(`${OUT}/public/a`, { recursive: true });

  // Which pages carry a quiz in SOURCE. The staged set is checked against this,
  // so a page whose block a later edit made unmatchable fails here by name
  // instead of shipping its answer key inline or shipping no quiz at all.
  const sources = (await readdir("src/pages", { recursive: true })).filter((rel) => rel.endsWith(".html"));
  const authored = new Set<string>();
  await Promise.all(
    sources.map(async (rel) => {
      if (/\bid="luq-data"/.test(await readFile(`src/pages/${rel}`, "utf8"))) authored.add(rel);
    }),
  );

  const staged = (await readdir(`${OUT}/public`, { recursive: true }))
    .filter((rel) => rel.endsWith(".html") && !rel.endsWith(".src.html") && !rel.startsWith("a/"))
    .sort();
  let files = 0,
    bytesOut = 0;
  const extracted = new Set<string>();
  for (const rel of staged) {
    const html = await readFile(`${OUT}/public/${rel}`, "utf8");
    const out = extractQuizData(html, rel, hash8);
    if (!out) continue;
    // A garage-skin quiz ships as markup in the same slot, so the fetch and the
    // /a/ plumbing stay the same (lib/quiz-html.ts). The LWE skin ships its data.
    const data = JSON.parse(out.file.bytes.toString("utf8"));
    if (data.skin !== "lwe") {
      const bytes = Buffer.from(JSON.stringify({ html: renderQuizHtml(data, servedClass) }));
      const name = `${quizBase(rel)}.${hash8(bytes)}.json`;
      out.html = out.html.replace(`data-src="${out.file.url}"`, () => `data-src="/a/${name}"`);
      out.file = { url: `/a/${name}`, name, bytes };
    }
    await writeFile(`${OUT}/public${out.file.url}`, out.file.bytes);
    await writeFile(`${OUT}/public/${rel}`, out.html);
    const ref = quizReference(out.html);
    if (!ref || ref.inline !== "" || ref.src !== out.file.url)
      throw new Error(`${rel}: the luq-data element did not come back as an empty reference to ${out.file.url}`);
    extracted.add(rel);
    files++;
    bytesOut += out.file.bytes.length;
  }
  const missing = [...authored].filter((rel) => !extracted.has(rel));
  if (missing.length)
    throw new Error(`quiz data: ${missing.length} page(s) carry a quiz in src/pages but none was extracted from the staged copy: ${missing.join(", ")}`);
  // The floor: 39 quiz pages on 2026-10-16. A matcher that stops matching reads as "no page has a
  // quiz", which the check above would also pass if the source scan broke the
  // same way.
  if (files < 30) throw new Error(`quiz data: only ${files} payloads extracted (expected 30+); did the luq-data shape change?`);
  console.log(`quiz data: ${files} payloads moved to /a/quiz-*.json (${(bytesOut / 1024).toFixed(1)} KiB raw)`);
}

phase("5e build info");
// 5e) name the commit this Worker was built from. Workers Builds sets
// WORKERS_CI_COMMIT_SHA on every build; everything else leaves BUILD_INFO null.
// It goes into the staged WORKER and never into public/, so the static tree stays
// identical from every builder, which is what tools/check-served.ts verifies.
{
  const { buildInfoFromEnv, bakeBuildInfo } = await import("./lib/build-info.ts");
  const info = buildInfoFromEnv(process.env);
  const p = `${OUT}/src/worker/lib/build-info.ts`;
  await writeFile(p, bakeBuildInfo(await readFile(p, "utf8"), info));
  console.log(info ? `build-info: ${info.commit.slice(0, 12)} on ${info.branch ?? "?"}` : "build-info: not a Workers Builds build, BUILD_INFO stays null");
}

phase("5f non-blocking shell css");
// 5f) pages load luna.css and prose.css without blocking first paint, behind
// the subset of each that can apply to the page: every page that links
// luna.css and still fits the first round trip once it carries the subset,
// plus the ones lib/critical-css.ts names.
// It runs after 5c so the subset carries the same short custom-property names
// as the stylesheet it came from, and before 6 so the swapped links get hashed
// like any other. The subset is derived here on every build and never
// committed, so there is no copy to drift, the same argument as the client edge.
const { nonBlockingPage } = await import("./lib/critical-css.ts");
const toNonBlocking = async (page: string) => {
  const sheets = await Promise.all(["/luna.css", "/prose.css"].map(async (href) => ({ href, css: await readFile(`${OUT}/public${href}`, "utf8") })));
  const srcs = [...page.matchAll(/<script\b[^>]*\bsrc="(\/[^"]+\.js)"/g)].map((m) => m[1]);
  const scripts = await Promise.all(srcs.map((src) => readFile(`${OUT}/public${src}`, "utf8")));
  return nonBlockingPage(page, sheets, scripts, { taskPane: `<div class="${servedClass("axp-tasks")}"`, matchingHtml: page });
};
// Only a page that still fits the first round trip once it carries the subset
// gains anything: a cold connection sends about 14,600 B before its first ack
// (10 packets, RFC 6928), and a page past that waits a round trip for its own
// HTML anyway, so it would only carry the subset's bytes. Measured with
// `bun run user-bytes` on 2026-11-23: swapping every page cut first paint 7.0 ms
// a view and added 3,348 B; pages at 15 to 26 KB of brotli kept their 34 to 36
// ms. The budget leaves 1,100 B of the window to the response's headers and
// TLS framing, and it's read on the page before 7b minifies it, which can only
// overstate the size.
const FIRST_WINDOW_BODY_BYTES = 13_500;
const swappedPages = new Set<string>();
{
  const pages = (await readdir(`${OUT}/public`, { recursive: true })).filter((f) => f.endsWith(".html") && !f.endsWith(".src.html")).sort();
  let inlined = 0,
    tooBig = 0;
  for (const rel of pages) {
    const page = await readFile(`${OUT}/public/${rel}`, "utf8");
    if (!nonBlocking(rel, page)) continue;
    // The pause 1g placed has to move past the first fold, or it would hold the
    // first paint that rel=expect releases there (parser-pause.ts).
    const out = await toNonBlocking(repauseAfterFirstFold(page));
    // /garage measured its own win in a lab run (critical-css.ts), so it stays swapped.
    // q9 runs in milliseconds where q11 took 5.2 s over 75 pages. On the 78
    // built pages (2026-11-23) q9 ran 8.0 to 13.5% over q11 and never under, so
    // a page q9 puts within 1.08 of the budget also fits once step 8 encodes it.
    const brotli9 = brotliCompressSync(Buffer.from(out), { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 9 } }).length;
    if (!NON_BLOCKING_PAGES.includes(rel) && brotli9 > FIRST_WINDOW_BODY_BYTES * 1.08) {
      tooBig++;
      continue;
    }
    await writeFile(`${OUT}/public/${rel}`, out);
    swappedPages.add(rel);
    inlined += out.length - page.length;
  }
  console.log(
    `non-blocking shell css: ${swappedPages.size} pages inline ${inlined} B of luna.css and prose.css subsets; ${tooBig} would pass the first window and stay blocking`,
  );
}

phase("6 hash shell assets");
// 6) content-hash the shell assets the client asset registry names (nav.js,
// luna.css, lens-boot.js and the rest) into immutable /a/<name>.<hash8>.<ext> URLs, then repoint every <script src>/<link
// href> that loads them. /a/<name>.<hash8> names exact bytes (same content-
// addressed contract as /i/ thumbnails, and edge-direct for the same reason: not
// in run_worker_first), so it earns the year + immutable cache Lighthouse's
// "efficient cache lifetimes" audit wants — which the short-cached /nav.js +
// /luna.css can't. Those unhashed files stay as fallbacks (cal/coffee's absolute
// refs + any stale HTML still resolve). The rewrite is ATTRIBUTE-SCOPED (src=/href=
// only), so the garage pages' documentary /nav.js mentions (path:"/nav.js",
// wrangler "!/nav.js") are untouched, and it skips the shell scripts themselves
// (nav.js carries its own /luna.css fallback string, which must stay plain and must
// not desync the hash we just computed). Owner-approved 2026-07-21.
{
  // Which assets, in which order, rewritten by which patterns and witnessed by
  // which files: all of it is the registry's (tools/lib/client-assets.ts) and
  // the hasher's (tools/lib/hash-client-assets.ts), which takes the staged root.
  // The order is DERIVED from each asset's declared loaders, leaves first, so a
  // dependent's hash covers its final bytes (nav.js imports hoist; lens.js
  // loads its six feature modules; lens-boot.js imports lens.js).
  const { urls: hashedFor, filesTouched } = await hashClientAssets(OUT, { log: console.log });

  // Point the worker's Early-Hints header at the exact same content-addressed
  // assets as the staged documents. Its HTML dictionary Link header is patched in
  // step 8, where the dictionary that ships is decided.
  {
    const p = `${OUT}/src/worker/lib/shell-assets.ts`;
    const src = await readFile(p, "utf8");
    const line = `export const SHELL_ASSETS = { luna: ${JSON.stringify(hashedFor["luna.css"])}, nav: ${JSON.stringify(hashedFor["nav.js"])} }; // build:shell-assets`;
    const shellPatched = src.replace(/^export const SHELL_ASSETS = .*\/\/ build:shell-assets$/m, line);
    if (shellPatched === src) throw new Error("shell-assets.js: the `// build:shell-assets` marker line was not found — did the export shape change?");
    await writeFile(p, shellPatched);
    console.log(`shell-assets: Early-Hints -> ${hashedFor["luna.css"]} + ${hashedFor["nav.js"]}`);
  }

  // The speculation ruleset leaves the documents for a header (2026-09-30). One
  // file, derived here from SPECULATION rather than committed, content-hashed
  // into /a/ so it is immutable, and named to the Worker through the same
  // marker-line convention as SHELL_ASSETS; lib/security.ts sends
  // `Speculation-Rules: "<url>"` on every HTML response and lib/assets.ts types
  // it application/speculationrules+json, the one type Chrome accepts. Step 7
  // gives it a q11 twin like everything else in /a/.
  {
    const { speculationRulesJson } = await import("./photos/gen-desktop-partial.ts");
    const bytes = Buffer.from(speculationRulesJson());
    const url = `/a/speculation.${hash8(bytes)}.json`;
    await writeFile(`${OUT}/public${url}`, bytes);
    const p = `${OUT}/src/worker/lib/shell-assets.ts`;
    const src = await readFile(p, "utf8");
    const out = src.replace(
      /^export const SPECULATION_RULES: string = .*\/\/ build:speculation-rules$/m,
      `export const SPECULATION_RULES: string = ${JSON.stringify(url)}; // build:speculation-rules`,
    );
    if (out === src) throw new Error("shell-assets.ts: the `// build:speculation-rules` marker line was not found");
    await writeFile(p, out);
    console.log(`speculation rules: ${url} (${bytes.length} bytes), sent as a Speculation-Rules header`);
  }

  // Name every content-hashed file in /a/ for lib/not-found.ts, which sends a
  // superseded hash to the current one. Runs after the last /a/ file of this
  // step is written (the speculation ruleset just above); the q11 twins (.br)
  // and the family dictionary arrive later and are excluded on purpose, since a
  // twin is never requested by name and a dictionary has its own protocol.
  {
    const files = (await readdir(`${OUT}/public/a`)).filter((f) => !f.endsWith(".br") && !f.endsWith(".dict"));
    const map: Record<string, string> = {};
    for (const f of files) {
      const m = /^(.+)\.([0-9a-f]{8})\.([a-z0-9]+)$/.exec(f);
      if (!m) continue;
      const key = `${m[1]}.${m[3]}`;
      if (map[key]) throw new Error(`hashed-assets: two hashes of ${key} in /a/ (${map[key]}, /a/${f}); a stale name cannot know which is current`);
      map[key] = `/a/${f}`;
    }
    // A floor, because an empty map is silent: every stale request would just
    // keep 404ing. 142 files staged on 2026-10-01, about half of them twins.
    if (Object.keys(map).length < 40) throw new Error(`hashed-assets: only ${Object.keys(map).length} hashed files in /a/; the walk or the name pattern broke`);
    const p = `${OUT}/src/worker/lib/shell-assets.ts`;
    const src = await readFile(p, "utf8");
    const out = src.replace(
      /^export const HASHED_ASSETS: Record<string, string> = .*\/\/ build:hashed-assets$/m,
      `export const HASHED_ASSETS: Record<string, string> = ${JSON.stringify(map)}; // build:hashed-assets`,
    );
    if (out === src) throw new Error("shell-assets.ts: the `// build:hashed-assets` marker line was not found");
    await writeFile(p, out);
    console.log(`hashed assets: ${Object.keys(map).length} names mapped to their current /a/ URL`);
  }

  // same Early-Hints preload for the STATIC garage/lwe pages: rewrite the
  // angle-bracketed Link targets in the staged _headers to the hashed URLs. only
  // the `</luna.css>` / `</nav.js>` Link forms are touched; the bare `/nav.js` +
  // `/luna.css` PATH-pattern rules (their own cache blocks) have no angle
  // brackets, so they're left alone.
  {
    const p = `${OUT}/public/_headers`;
    const src = await readFile(p, "utf8");
    const out = src
      .split("</luna.css>")
      .join(`<${hashedFor["luna.css"]}>`)
      .split("</nav.js>")
      .join(`<${hashedFor["nav.js"]}>`)
      .split("</lwe-base.css>")
      .join(`<${hashedFor["lwe-base.css"]}>`)
      .split("</prose.css>")
      .join(`<${hashedFor["prose.css"]}>`);
    if (out === src) throw new Error("_headers: no shell Link target found to hash — did the Early-Hints rule move?");
    await writeFile(p, out);
    console.log(`_headers: Early-Hints Link rewritten to hashed shell URLs`);
  }

  console.log(`hashed assets: ${Object.keys(hashedFor).length} repointed across ${filesTouched} staged files, every declared loader witnessed`);
}

phase("7 shell q11 + deltas");
// 7) precompress the /a/ shell assets at brotli q11, next to the bytes they encode.
//
// The edge compresses on the fly at about q4, and when a browser offers everything
// it picks zstd — which measured LARGER than Cloudflare's own brotli on this site
// (13,264 vs 12,457 bytes on the homepage, 2026-07-26). Encoding offline at q11 is
// a measured ~19% off the wire for the two render-path assets, and it is free at
// decode: brotli decode time is independent of encode QUALITY, because the decoder
// makes one pass over a stream that is now smaller (0.070ms at q4 vs 0.081ms at q11
// on a 47KB document, in-process, 300 iterations).
//
// This block precompresses /a/ alone: content-addressed, immutable, on the render
// path. The pages get their twins at step 8, and the static TEXT assets (the
// Markdown twins, the photo data indexes, llms.txt, the sitemap, the feeds) at
// the text-twins block near the end of this file; servePrecompressedAsset says
// why those headers come from the plain asset rather than the twin. Three tiers,
// three blocks, one brotliQ11.
//
// This is safe because it degrades to the no-twin behavior: the worker
// serves a .br twin only when the request actually offers `br` AND the twin exists.
// A skipped build step, or a client without brotli, gets the identity bytes.
{
  const dir = `${OUT}/public/a`;
  const files = (await readdir(dir)).filter((f) => /\.(js|css|svg|json|dict)$/.test(f));
  if (!files.length) throw new Error("precompression found no /a/ shell assets — did step 6 stop emitting them?");
  let raw = 0,
    enc = 0;
  const compressed = await Promise.all(
    files.map(async (f) => {
      const bytes = await readFile(`${dir}/${f}`);
      return { f, bytes, out: await brotliQ11(bytes) };
    }),
  );
  const writes = await Promise.all(
    compressed.map(async ({ f, bytes, out }) => {
      // Refuse to ship a "compressed" twin that isn't smaller. Cheap guard against a
      // future asset type where q11 loses (already-compressed bytes, tiny files).
      if (out.length >= bytes.length) {
        return { f, bytes, out, written: false };
      }
      await writeFile(`${dir}/${f}.br`, out);
      return { f, bytes, out, written: true };
    }),
  );
  for (const { f, bytes, out, written } of writes) {
    if (!written) {
      console.log(`precompress: SKIPPED /a/${f} (br ${out.length} >= raw ${bytes.length})`);
    } else {
      raw += bytes.length;
      enc += out.length;
      console.log(`precompressed: /a/${f} ${bytes.length} -> ${out.length} bytes (br q11)`);
    }
  }
  console.log(`precompress: ${(raw / 1024).toFixed(1)}KB -> ${(enc / 1024).toFixed(1)}KB brotli q11 across ${files.length} shell assets`);

  // ── dcz deltas, generated HERE rather than committed ─────────────────────────
  // A returning Chromium visitor that accepted our Use-As-Dictionary offer sends back the
  // SHA-256 of the shell it holds; the worker answers with the diff. Measured on a real
  // luna.css change: 116 bytes against 7,615.
  //
  // This used to be a workstation script with committed artifacts, on the belief that
  // dictionary compression was unreachable from Node. That was true of BROTLI AT THE TIME and I
  // wrongly generalized it: node:zlib's zstd DOES take a `dictionary` option. (node 26 has since
  // given brotli one too, nodejs/node#61763, which retires the limit rather than the choice —
  // dcz won on decode speed, not on either encoder's availability. See gotcha 14.) It is also better
  // than shelling out — 116 bytes where the zstd CLI produced 120 — and portable, verified
  // by having the foreign `zstd -d -D` CLI decode Node's bytes byte-exact, skippable prefix
  // and all. That interop check is the one that matters, because the real decoder is a
  // browser, not Node.
  //
  // Consequences worth naming: no zstd CLI in the deploy path, no committed .dcz artifacts,
  // no `bun run shell:deltas` step to forget, and no staleness tripwire needed at all,
  // because a delta is now a pure function of bytes this build just produced.
  //
  // Still committed, and unavoidably so: src/dict/a-dict/, the DICTIONARY set. A dictionary
  // has to be bytes the BROWSER already holds, which no build can derive from source.
  {
    // HARD CHECK: is the `dictionary` option actually honored by this Node?
    //
    // Node 22 ACCEPTS the option and silently ignores it. That produced a dictionary-less
    // "delta" of 8,197 bytes against luna.css in Workers Builds (plain zstd-19 is ~8,161),
    // which lost to the plain brotli twin, so the guard below discarded it and printed
    // "delta: none needed". The feature shipped as a no-op for a full deploy and the log
    // read like everything was fine. Local Node 26 honored the option, so it worked here
    // and nowhere else.
    //
    // Feature-detect rather than version-sniff: compressing a buffer against ITSELF must
    // collapse to almost nothing if the dictionary is real. Throwing is correct because
    // .node-version pins the runtime, so this firing means the pin was lost, and a silent
    // no-op is exactly the failure this whole page-worth of debugging came from.
    //
    // THIS IS ITS OWN FLOOR, and it is deliberately NOT engines.node. The two
    // were welded together until 2026-08-31 on the reasoning that zstd set the
    // repository's floor, which was true when it was written and stopped being
    // true the moment any source file used something newer. engines.node is the
    // HIGHEST constraint the repo carries; this is the one THIS check enforces,
    // and it only ever rises when a measurement says so.
    //
    // Measured 2026-08-24 on darwin-arm64, one 8800-byte buffer compressed
    // against itself at level 19:
    //
    //   v23.11.1   63 none / 63 dict   ignores it, silently
    //   v24.19.0   63 none / 19 dict   honours it
    //   v26.7.0    63 none / 19 dict   honours it
    //
    // The message below interpolates it rather than repeating the number, so a
    // build cannot die quoting a floor that no declaration agrees with.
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

    const dictDir = "src/dict/a-dict";
    const dicts = await readdir(dictDir).catch(() => []);
    const shell = files.map(parseShellAsset).filter(Boolean);
    const cands = dicts.map(parseShellAsset).filter(Boolean);
    if (cands.length) await mkdir(`${OUT}/public/ad`, { recursive: true });
    let n = 0,
      deltaBytes = 0;
    const pairs: Array<{ asset: (typeof shell)[number]; d: (typeof cands)[number]; bytes: Buffer; dictionary: Buffer }> = [];
    for (const asset of shell) {
      // An svg delta is built like any other and served like any other, since
      // 2026-09-26 (DICTIONARY_TYPES in lib/assets.ts records why it sat out before).
      const targetBytes = await readFile(`${dir}/${asset.name}`);
      for (const d of cands) {
        if (d.base !== asset.base || d.ext !== asset.ext) continue;
        const dictBytes = await readFile(`${dictDir}/${d.name}`);
        // Identical bytes mean the content-hashed URL did not change, so no client will
        // ever request a new URL for them — a delta here could not be asked for.
        if (dictBytes.equals(targetBytes)) continue;
        pairs.push({ asset, d, bytes: targetBytes, dictionary: dictBytes });
      }
    }
    // Through the zstd cache with the page deltas: encoded one by one outside
    // it, these cost a no-op build 339 ms of level-19 CPU (2026-11-21 profile).
    const frames = await zstdBatch(pairs);
    for (const [i, { asset, d, dictionary: dictBytes }] of pairs.entries()) {
      const { out, tag } = frameDcz(frames[i], dictBytes);

      // A delta that lost to the plain q11 twin is worse than no delta: the worker would
      // serve more bytes AND cost the client a dictionary lookup.
      const plainTwin = (await readFile(`${dir}/${asset.name}.br`).catch(() => null))?.length ?? Infinity;
      if (out.length >= plainTwin) {
        console.log(`delta: SKIPPED ${asset.name} vs ${d.hash8} (dcz ${out.length} >= br ${plainTwin})`);
        continue;
      }
      const deltaName = shellDeltaName(asset, tag);
      await writeFile(`${OUT}/public/ad/${deltaName}`, out);
      n++;
      deltaBytes += out.length;
      console.log(`delta: /ad/${deltaName} ${out.length} bytes (vs ${plainTwin} plain br)`);
    }
    // Distinguish the two reasons for zero deltas. "Every candidate matches" is normal and
    // expected. "Candidates exist but none produced a delta" means every pair lost to plain
    // brotli, which is the shape the Node 22 bug wore, so say so loudly.
    const changed = shell.some((a) => cands.some((d) => d.base === a.base && d.ext === a.ext && d.hash8 !== a.hash8));
    if (n) console.log(`delta: ${n} dcz delta(s), ${deltaBytes} bytes total`);
    else if (changed) console.log("delta: WARNING the shell changed but every candidate lost to plain brotli — dictionary compression may not be working");
    else console.log("delta: none needed (every dictionary candidate matches the shipping shell)");
  }
}

phase("7b minify pages");
// 7b) every OTHER served HTML page gets what the homepage has had since step 2:
// a minified served copy plus a readable `.src.html` twin. Owner call, 2026-07-31,
// replacing the long-standing rule that garage and LWE HTML is never minified.
//
// Measured before shipping, over the 32 garage + LWE pages: 376,665 B brotli
// unminified against 341,296 minified, so 9.4% and about 1.1KB per page. Small, and smaller
// still in practice, because a returning visitor is answered with a per-page dcz
// delta at 93-97% off and never sees these bytes. The readable twin is what makes
// the trade payable: View Source stops being the served page and becomes one click
// away, and the twin is the SAME program either way, which is the property that
// separates minification from compilation.
//
// Placed after step 6 (shell refs are rewritten) and before 7c (a CSP hash is only
// true of final bytes), for exactly the reason 7c's own header gives.
//
// The readable source is the file a human wrote, where one exists: a page with
// a file in src/pages ships no twin, and the Worker redirects its .src.html to
// that file on GitHub (src/worker/lib/repo-twins.ts, owner call 2026-12-08). The
// list is baked into the staged Worker below. Pages generated into the staged
// tree with no authored file behind them (/bot, /lens, /photos, /updates,
// /restore, the /writing documents and the rest) ship the pre-minification
// staged copy as their twin, the most readable thing that exists for that URL.
// Every page's pre-minification copy also goes to minifyInput(), unserved, for
// the test that holds the minifier to each page's meaning.
{
  const { PAGE_MARKERS } = await import("./lib/html-markers.ts");
  const pages = (await readdir(`${OUT}/public`, { recursive: true }))
    .filter((rel) => rel.endsWith(".html") && !rel.endsWith(".src.html") && rel !== "index.html")
    .sort();

  // The understanding check's payload left the document at 5d, and what stays is
  // an empty luq-data element whose data-src names the file. The HTML minifier walks
  // the whole document and unquotes attributes, so prove the reference survived
  // with its URL intact, and that no body came back, rather than assume either.
  // A lost data-src is a quiz that silently never appears.
  const { quizReference } = await import("./lib/quiz-data.ts");

  let before = 0,
    after = 0,
    checked = 0;
  const repoPages: string[] = [];
  // Pages run concurrently so their reads and writes overlap; the minifying
  // stays on this thread either way, and every counter below is a sum. One
  // page at a time, the awaited I/O was about 70 ms of the step.
  await Promise.all(
    pages.map(async (rel) => {
      const staged = await readFile(`${OUT}/public/${rel}`, "utf8");
      const twinRel = rel.replace(/\.html$/, ".src.html");
      const min = minifiedPage(staged, rel);

      for (const [label, marker] of PAGE_MARKERS) {
        if (marker.test(staged) && !marker.test(min)) {
          throw new Error(`${rel}: HTML minifier lost required marker ${label}`);
        }
      }
      const authored = quizReference(staged);
      if (authored) {
        const shipped = quizReference(min);
        if (!shipped) throw new Error(`${rel}: HTML minifier dropped the understanding-check element`);
        if (authored.inline.trim() || shipped.inline.trim()) {
          throw new Error(`${rel}: the understanding-check payload is still inline (step 5d should have moved it to /a/)`);
        }
        if (!authored.src || shipped.src !== authored.src) {
          throw new Error(`${rel}: HTML minifier altered the understanding-check reference (${authored.src} -> ${shipped.src})`);
        }
        checked++;
      }

      await mkdir(dirname(minifyInput(rel)), { recursive: true });
      await writeFile(minifyInput(rel), staged);
      if (existsSync(`src/pages/${rel}`)) repoPages.push(rel);
      else await writeFile(`${OUT}/public/${twinRel}`, staged);
      await writeFile(`${OUT}/public/${rel}`, min);
      before += staged.length;
      after += min.length;
    }),
  );
  // A matcher that stopped finding src/pages would ship every twin from staged
  // and redirect none, with nothing else to say so. 45 pages on 2026-12-08.
  if (repoPages.length < 40) throw new Error(`pages(min): only ${repoPages.length} pages have a source file in src/pages (expected 40+)`);
  repoPages.sort();
  {
    const target = `${OUT}/src/worker/lib/repo-twins.ts`;
    const source = await readFile(target, "utf8");
    const marker = /^export const REPO_PAGES: readonly string\[\] = .*; \/\/ build:repo-pages$/m;
    if (!marker.test(source)) throw new Error("pages(min): build:repo-pages marker missing from lib/repo-twins.ts");
    await writeFile(
      target,
      source.replace(marker, () => `export const REPO_PAGES: readonly string[] = ${JSON.stringify(repoPages)}; // build:repo-pages`),
    );
  }
  console.log(
    `pages(min): ${pages.length} documents ${before} -> ${after} bytes (${(((before - after) / before) * 100).toFixed(1)}% off raw), ${pages.length - repoPages.length} .src.html twins from staged, ${repoPages.length} redirected to src/pages, ${checked} understanding-check references verified intact`,
  );
}

phase("7b links");
// 7b-links) Does every internal href/src point at something this site serves?
//
// Moving or renaming a page turned every page LINKING to it into a 404, and no gate
// in this repo read a page body to notice. routes:check sweeps the routes it is
// told about; invariant #1 asserts the Worker's routes reach run_worker_first.
// Neither looks at an href.
//
// Runs on the MINIFIED tree, deliberately: those are the bytes a visitor gets, and
// the minifier rewrites asset refs to their hashed /a/ form. Checking the source
// tree would validate paths nobody is served.
//
// Cost, measured: 2645 refs across 48 pages in ~45ms, so this is complete rather
// than scoped to a diff. A diff-scoped version would be more code and would miss
// the case where the moved page is not in the diff but its dependents are.
{
  const { makeResolver, internalRefs } = await import("./lib/link-integrity.ts");

  const served = new Set<string>();
  for (const rel of await readdir(`${OUT}/public`, { recursive: true })) served.add("/" + rel);

  const wranglerSrc = await siteConfigText();
  // The exact routes, from src/worker/routes.ts by import (2026-10-02). A regex
  // over index.ts read an EMPTY set from 2026-08-19 to then, after the form it
  // matched moved, and Worker routes resolved only through a run_worker_first
  // glob; the floor below catches a list that comes back short.
  const { EXACT_PATHS } = await import(pathToFileURL(resolve("src/worker/routes.ts")).href);
  const linkRouteKeys = new Set<string>(EXACT_PATHS);
  if (linkRouteKeys.size < 60) throw new Error(`link-integrity read only ${linkRouteKeys.size} exact routes from routes.ts — the list has lost its routes`);
  const surfaceList = JSON.parse(await readFile("config/site-manifest.json", "utf8")).surfaces;

  const resolves = makeResolver({
    files: served,
    routeKeys: linkRouteKeys,
    allow: runWorkerFirst(wranglerSrc).filter((a) => !a.startsWith("!")),
    surfaces: new Set(surfaceList.map((s) => s.path)),
  });

  const docs = [...served].filter((f) => f.endsWith(".html") && !f.endsWith(".src.html"));
  const dangling = new Map();
  let refs = 0;
  for (const doc of docs) {
    for (const path of await internalRefs(await readFile(`${OUT}/public${doc}`, "utf8"))) {
      refs++;
      if (resolves(path)) continue;
      if (!dangling.has(path)) dangling.set(path, new Set());
      dangling.get(path).add(doc);
    }
  }

  if (dangling.size) {
    const lines = [...dangling].slice(0, 12).map(([p, from]) => `  ${p}  <- ${[...from].slice(0, 4).join(", ")}${from.size > 4 ? ` +${from.size - 4}` : ""}`);
    throw new Error(
      `link-integrity: ${dangling.size} internal reference(s) point at nothing this site serves:\n` +
        lines.join("\n") +
        (dangling.size > 12 ? `\n  … and ${dangling.size - 12} more` : "") +
        "\n  A moved or renamed page leaves its inbound links behind. Fix the href, or" +
        "\n  register the new path in config/site-manifest.json (bun run gen:manifest).",
    );
  }
  console.log(`links: ${refs} internal refs across ${docs.length} documents all resolve`);
}

phase("7b paths");
// 7b-paths) Does every repository path CITED in the staged bytes still exist?
//
// The sibling of the link check above, and the direction it cannot see. That one
// asks whether an href resolves to something this site SERVES. This one asks
// whether a path in the prose resolves to something this repository HAS, which is
// the failure a rename actually produces here.
//
// Two shapes, and both have happened here.
//
// STALE: a page describing the architecture keeps naming a directory after it
// moves. Byte-identity discipline makes this MORE likely rather than less, since
// preserving bytes means reverting served files and leaving their prose behind.
// /garage/workers is a page ABOUT the Worker and it cited www/_worker.js/index.js
// for the ten days after that directory stopped existing.
//
// COUPLED: a repository path inside a CONTENT-ADDRESSED artifact ties the file
// layout to a public URL, so moving the source re-mints /a/<name>.<hash8>.<ext>
// and orphans every committed dictionary naming the old one. icons.svg did exactly
// that, through a banner naming its generator by path.
//
// It reads the STAGED tree for the same reason the link check does: a comment in a
// client island reaches only the repository (its .src.js twin is a redirect there),
// while a string literal reaches the hashed asset, and only the served bytes decide. The Worker tree is scanned
// beside it because a Worker string literal is served the moment somebody asks for
// the route that prints it — /terminal/radar printed `node
// tools/photos/radar-sample.mjs` long after that file became .ts.
{
  // Anchored on a real top-level entry of this repository, so a URL path like
  // /images/x, an MCP method like tools/list, or somebody else's src/ do not
  // match. The three RETIRED names are the point: www/, holding/ and scripts/ can
  // never resolve, so any surviving citation of them fails by construction.
  // The names and the rule are REPO_DIRS and REPO_PATH_REGEX in
  // tools/lib/repo-path-tokens.ts; repoPathTokens() returns exactly the regex's
  // matches, about 11x faster, because the regex gives the engine no literal to
  // search for and so ran at every byte of 11.7 MB.

  // Only a token naming a FILE is a citation that has to resolve. A bare directory
  // mention is usually prose ("used to sit at www/scripts") or a build path that
  // exists under .build alone, and flagging those makes this a nuisance. A nuisance
  // check gets commented out, which is the failure every tripwire here warns about.
  const NAMES_A_FILE = /\.[A-Za-z0-9]{1,5}$/;
  const BINARY = /\.(br|dcz|dict|png|jpe?g|avif|webp|gif|pdf|woff2?|ico|mp4|zip|wasm)$/i;

  // One entry, and it is a file in SOMEBODY ELSE'S repository. /lwe/vigenere ports
  // a periodic-cipher attack from github.com/0xdiid/buttcrack and names the file it
  // came from, which is attribution rather than a reference into this tree.
  const ELSEWHERE = [/^src\/buttcrack\//];

  const cited = new Map<string, Set<string>>();
  let scanned = 0;
  // Read concurrently, scanned in listing order. One file at a time, the reads
  // were 61 to 74 ms of this step's 77 on 2026-10-08 (698 files, 11.8 MB); the
  // scanner itself is about 5. A directory entry fails its read and is skipped,
  // as before. The report sorts what it finds, so order cannot reach it.
  const listed: string[] = [];
  for (const root of ["public", "src"]) {
    for (const rel of await readdir(`${OUT}/${root}`, { recursive: true })) {
      if (!BINARY.test(rel)) listed.push(`${root}/${rel}`);
    }
  }
  const bodies = await Promise.all(listed.map((file) => readFile(`${OUT}/${file}`, "utf8").catch(() => null)));
  for (const [i, file] of listed.entries()) {
    const body = bodies[i];
    if (body === null) continue;
    scanned++;
    for (const token of new Set(repoPathTokens(body))) {
      const path = token.replace(/[,;:)\]]+$/, "").replace(/\.$/, "");
      if (!NAMES_A_FILE.test(path)) continue;
      if (ELSEWHERE.some((r) => r.test(path))) continue;
      if (existsSync(path)) continue;
      if (!cited.has(path)) cited.set(path, new Set());
      cited.get(path)!.add(file);
    }
  }

  // Counted, because a scanner that stops matching asserts nothing and still
  // reports a pass.
  if (scanned < 300) throw new Error(`repo-paths: scanned only ${scanned} staged files, expected 300+ — did a walk stop reaching the staged tree?`);

  if (cited.size) {
    const lines = [...cited]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([p, from]) => `  ${p}  <- ${[...from].sort().slice(0, 4).join(", ")}${from.size > 4 ? ` +${from.size - 4}` : ""}`);
    throw new Error(
      `repo-paths: ${cited.size} repository path(s) named in served bytes do not exist:\n` +
        lines.join("\n") +
        "\n  A move is finished when the prose still says where things are, not when" +
        "\n  the build matches. Update the citation, or cite the new location.",
    );
  }
  console.log(`repo-paths: every repository path cited across ${scanned} staged files resolves`);
}

phase("7c csp");
// 7c) CSP: hash every inline <script> in the staged documents, so script-src can
// drop 'unsafe-inline'. Runs LAST of the HTML passes and before the compression in
// step 8, because a hash is only true of the FINAL bytes: step 2 minifies the
// homepage's inline blocks, step 6 rewrites shell refs into /a/ URLs, and either
// would invalidate a hash taken earlier.
//
// Why hashes and not a nonce: see the long note in src/worker/lib/security.ts. The
// short version is that these documents are precompressed, so nothing can be
// injected into them per request.
{
  const pages = (await readdir(`${OUT}/public`, { recursive: true })).filter((rel) => rel.endsWith(".html") && !rel.endsWith(".src.html")).sort();

  // Canonical request path for a staged asset path. Mirrors the html_handling
  // rules in cloudflare.config.ts (drop-trailing-slash, .html elided) and the
  // canonicalPath() the worker applies to the incoming pathname. If these two
  // ever disagree the map silently misses and the page quietly stays loose, which
  // is why the coverage floor below is a HARD failure.
  const pathOf = (asset) => {
    const p = "/" + asset.replace(/\.html$/, "");
    return p === "/index" ? "/" : p.endsWith("/index") ? p.slice(0, -6) : p;
  };

  // The scanner is HTMLRewriter now, in lib/csp-scan.ts. It used to be a
  // hand-rolled tag walker right here, correct only because it had been patched
  // three times against the served bytes; the module header carries that record
  // and the reason a parser is the right shape. lib/link-integrity.ts made the
  // same move on 2026-08-20.
  const { scanDocument, requireParser } = await import("./lib/csp-scan.ts");
  requireParser();

  const map = {};
  const handlers: string[] = [];
  let blocks = 0;
  for (const page of pages) {
    const source = await readFile(`${OUT}/public/${page}`, "utf8");
    const found = await scanDocument(source, page);
    handlers.push(...found.handlers);
    // Record EVERY staged document, including the ones with no inline script at
    // all. An empty list is a real and stronger answer than an absent key: absent
    // falls back to 'unsafe-inline', while empty means this document is known to
    // need no inline execution and gets a bare `script-src 'self'`, and such a
    // document should be allowed to say so.
    map[pathOf(page)] = [...new Set(found.hashes)];
    blocks += found.hashes.length;
  }

  // Inline event handlers are the one thing a hash policy cannot express. Leaving
  // them would mean adding 'unsafe-hashes', which re-permits attribute execution
  // generally and gives back most of what dropping 'unsafe-inline' just bought. So
  // this is a hard stop with the exact sites named, not a warning.
  if (handlers.length) {
    console.error("csp-hash: inline event-handler attributes cannot be hashed. Refactor to addEventListener:");
    for (const h of handlers) console.error(`  ${h}`);
    throw new Error(`csp-hash: ${handlers.length} inline event-handler attribute(s) block the hashed policy`);
  }

  // Coverage floor, same shape as the md-twin and precompression guards. An empty
  // or collapsed map is SILENT in production: every page just falls back to the
  // loose policy and looks fine. 40 was set under the 43 documents staged when
  // it was written (74 on 2026-10-16), loose enough to survive deleting a page
  // and tight enough to catch a pass that stopped emitting.
  const covered = Object.keys(map).length;
  if (covered < 40) {
    throw new Error(`csp-hash: only ${covered} of ${pages.length} documents got hashes (floor is 40) — did an earlier HTML pass change shape?`);
  }

  const target = `${OUT}/src/worker/lib/csp-hashes.ts`;
  const source = await readFile(target, "utf8");
  const marker = /^export const PAGE_SCRIPT_HASHES = .*; \/\/ build:csp-hashes$/m;
  if (!marker.test(source)) throw new Error("csp-hash: build:csp-hashes marker missing from lib/csp-hashes.js");
  await writeFile(target, source.replace(marker, `export const PAGE_SCRIPT_HASHES = ${JSON.stringify(map)}; // build:csp-hashes`));

  const bytes = Object.values<string[]>(map).reduce((n, h) => n + h.length * 72, 0);
  console.log(
    `csp-hash: ${blocks} inline blocks across ${covered} documents, ${Object.values(map).flat().length} hashes (~${Math.round(bytes / covered)} B/page of header)`,
  );
}

phase("8 page q11 + deltas");
// 8) static and deterministically rendered pages: brotli q11 twins + dcz deltas.
//
// These are the biggest repeated text payloads on the site, and they fit
// dictionary transport better than the hashed shell does. The shell is
// content-addressed, so a changed asset is a new URL. A garage page is mutable at a
// STABLE url under `max-age=0, must-revalidate`, which is the canonical case the RFC was
// written for: the browser revalidates, the bytes moved, and the server answers with the
// diff instead of the document.
//
// A page delta is keyed by SLUG plus the dictionary tag:
// /pd/<slug>.<dicttag>.dcz. The family corpus is the broad, preferred path for anyone
// who has visited any page. Committed per-page snapshots preserve a high-ratio path
// while that idle-loaded family dictionary is not cached yet. Both candidates are
// emitted when they beat the ordinary q11 twin. The browser tells the worker which
// one it selected via Available-Dictionary, so no unsafe guess is made server-side.
{
  // EVERY deploy-time HTML document, the homepage included. `/` used to be the
  // one exception, because four HTMLRewriter injections made its bytes differ
  // per request and no precomputed response could equal them. Step 1d bakes
  // those out, so it is now an ordinary deterministic document and earns the
  // same twin, delta, and validator as the rest.
  const pages = (await readdir(`${OUT}/public`, { recursive: true })).filter((rel) => rel.endsWith(".html") && !rel.endsWith(".src.html"));

  const dictDir = "src/dict/p-dict";
  const dicts = await readdir(dictDir).catch(() => []);
  const pageDicts = dicts.map(parsePageSnapshot).filter(Boolean);

  let dCount = 0,
    dBytes = 0,
    dPlain = 0,
    pageCount = 0,
    pageBytes = 0,
    familyCount = 0,
    familyBytesOut = 0;
  const compressedPages = await Promise.all(
    pages.map(async (page) => {
      const bytes = await readFile(`${OUT}/public/${page}`);
      return { page, bytes, br: await brotliQ11(bytes) };
    }),
  );

  // ── which family dictionary ships: the committed one, unless it has drifted ──
  //
  // These are the final bytes, so this is the one place the comparison is honest.
  // The committed dictionary is what browsers already hold (the roll adopts it from
  // production); the fresh one is what the trainer derives below. Shipping the committed
  // copy keeps /a/page-family.<hash8>.dict stable across deploys, which is the whole
  // point: a re-mint costs every returning visitor a 17 KB fetch, and the fresh
  // corpus was measured 0.1 point better than the one they held. The rule, the
  // threshold and its arithmetic are in tools/lib/page-family.ts; this block only
  // applies it and writes down what it did, for the roll and for the log.
  //
  // The fresh candidate: tools/lib/family-trainer.ts picks the 1 KiB segments
  // the most pages share, from these final bytes in path order so the
  // derivation is a pure function of the tree. RFC 9842 needs RAW bytes, which
  // is why zstd's own trainer output can't ship; the trainer's header has the
  // measurements against it and against the four-page concat this replaced.
  const freshFamily = trainFamilyDictionary(
    compressedPages.toSorted((x, y) => (x.page < y.page ? -1 : x.page > y.page ? 1 : 0)).map(({ bytes }) => bytes),
    FAMILY_DICT_SIZE,
  );
  if (freshFamily.readUInt32LE(0) === 0xec30a437) {
    throw new Error("page-family dictionary starts with the zstd --train magic; dcz needs RAW bytes");
  }
  console.log(`site-page corpus: fresh candidate ${hash8(freshFamily)} (${freshFamily.length} raw bytes, trained on ${compressedPages.length} pages)`);
  const committedFamily = await readCommittedFamily();
  const family = await chooseFamilyDictionary({
    fresh: freshFamily,
    committed: committedFamily?.bytes ?? null,
    pages: compressedPages.map(({ bytes }) => bytes),
    encode: zstdBatch,
  });
  const dictionary = family.dictionary;
  const committedHash = committedFamily?.hash8 ?? null;
  const familyName = familyDictionaryName(hash8(dictionary));
  await writeFile(`${OUT}/public/a/${familyName}`, dictionary);
  // Its q11 twin. Step 7 wrote one for every other /a/ asset before this file
  // existed, and the Worker serves the dictionary through the same twin path.
  const familyBr = await brotliQ11(dictionary);
  if (familyBr.length < dictionary.length) await writeFile(`${OUT}/public/a/${familyName}.br`, familyBr);
  {
    // the Worker's Link: rel="compression-dictionary" header names this exact URL
    const p = `${OUT}/src/worker/lib/shell-assets.ts`;
    const src = await readFile(p, "utf8");
    const dictionaryLine = `export const PAGE_DICTIONARY: string = ${JSON.stringify(`/a/${familyName}`)}; // build:page-dictionary`;
    const out = src.replace(/^export const PAGE_DICTIONARY(: string)? = .*\/\/ build:page-dictionary$/m, dictionaryLine);
    if (out === src) throw new Error("shell-assets.js: the `// build:page-dictionary` marker line was not found");
    await writeFile(p, out);
  }
  // The record, OUTSIDE the served tree. The roll reads this rather than
  // re-deriving anything; dcz:check compares production against f-dict directly.
  await writeFile(FAMILY_FRESH, freshFamily);
  await writeFile(
    FAMILY_REPORT,
    JSON.stringify(
      {
        shipped: hash8(dictionary),
        source: family.source,
        fresh: hash8(freshFamily),
        committed: committedFamily?.hash8 ?? null,
        freshTotal: family.freshTotal,
        committedTotal: family.committedTotal,
        drift: family.drift,
        threshold: family.threshold,
        pages: compressedPages.length,
      } satisfies FamilyReport,
      null,
      2,
    ) + "\n",
  );
  const pct = (n) => `${n >= 0 ? "+" : ""}${(n * 100).toFixed(1)}%`;
  if (family.source === "committed") {
    console.log(
      `page-family: shipping the COMMITTED dictionary ${committedHash} (family tier ${family.committedTotal} B; fresh ${hash8(freshFamily)} would be ${family.freshTotal} B, drift ${pct(family.drift)} within the ${pct(family.threshold).slice(1)} line)`,
    );
  } else if (committedHash) {
    console.log(
      `page-family: shipping the FRESH dictionary ${hash8(dictionary)}: the committed ${committedHash} has drifted ${pct(family.drift)} past the ${pct(family.threshold).slice(1)} line (${family.committedTotal} B against ${family.freshTotal} B). Run \`bun run dict:roll\` once this deploys, so the next build keeps this URL.`,
    );
  } else {
    console.log(
      `page-family: shipping the FRESH dictionary ${hash8(dictionary)}; ${FAMILY_DICT_DIR} is empty. Run \`bun run dict:roll\` once this deploys, so the next build keeps this URL.`,
    );
  }
  console.log(`shell-assets: page dictionary -> /a/${familyName}`);
  const familyBytes = dictionary;
  const familyTag = dictionaryTag(familyBytes);
  console.log(`page-delta: site-page dictionary ${familyName} (${familyBytes.length} bytes, tag ${familyTag})`);
  await mkdir(`${OUT}/public/pd`, { recursive: true });
  const brotliPages = compressedPages.filter(({ bytes, br }) => br.length < bytes.length);
  await Promise.all(brotliPages.map(({ page, br }) => writeFile(`${OUT}/public/${page}.br`, br)));
  const brCount = brotliPages.length;
  const brRaw = brotliPages.reduce((total, { bytes }) => total + bytes.length, 0);
  const brEnc = brotliPages.reduce((total, { br }) => total + br.length, 0);

  type DeltaJob = { kind: "page" | "family"; slug: string; tag?: string; bytes: Buffer; dictBytes: Buffer; br: Buffer; frame?: Buffer };
  const deltaJobs = (
    await Promise.all(
      compressedPages.map(async ({ page, bytes, br }, index) => {
        const jobs: DeltaJob[] = [];
        const slug = pageSlug(page);
        for (const candidate of pageDicts.filter((d) => d.slug === slug)) {
          const dictBytes = brotliDecompressSync(await readFile(`${dictDir}/${candidate.name}`));
          if (dictBytes.equals(bytes)) continue;
          jobs.push({ kind: "page", slug, tag: candidate.tag, bytes, dictBytes, br });
        }
        // The family frame was already encoded while choosing the dictionary; carry it
        // rather than paying level 19 twice for the same bytes.
        jobs.push({ kind: "family", slug, bytes, dictBytes: familyBytes, br, frame: family.frames[index] });
        return jobs;
      }),
    )
  ).flat();
  const toEncode = deltaJobs.filter((job) => !job.frame);
  const frames = await zstdBatch(toEncode.map(({ bytes, dictBytes }) => ({ bytes, dictionary: dictBytes })));
  const encoded = toEncode.map(({ dictBytes }, i) => frameDcz(frames[i], dictBytes));
  const deltas = deltaJobs.map((job) => (job.frame ? frameDcz(job.frame, job.dictBytes) : encoded[toEncode.indexOf(job)]));
  const deltaWrites = await Promise.all(
    deltaJobs.map(async (job, i) => {
      const { out, tag } = deltas[i];
      if (out.length >= job.br.length) {
        const label = job.kind === "page" ? `per-page ${job.tag.slice(0, 8)}` : "site-page";
        return { job, out, skipped: `page-delta: SKIPPED ${job.slug} vs ${label} (dcz ${out.length} >= br ${job.br.length})` };
      }
      await writeFile(`${OUT}/public/pd/${pageDeltaName(job.slug, tag)}`, out);
      return { job, out, skipped: null };
    }),
  );
  for (const { job, out, skipped } of deltaWrites) {
    if (skipped) {
      console.log(skipped);
      continue;
    }
    dCount++;
    dBytes += out.length;
    dPlain += job.br.length;
    if (job.kind === "page") {
      pageCount++;
      pageBytes += out.length;
    } else {
      familyCount++;
      familyBytesOut += out.length;
    }
  }
  console.log(`pages: ${brCount} brotli q11 twins, ${(brRaw / 1024).toFixed(1)}KB -> ${(brEnc / 1024).toFixed(1)}KB`);
  console.log(
    dCount
      ? `page-delta: ${dCount} dcz delta(s), ${dBytes} bytes against ${dPlain} plain brotli (${pageCount} per-page/${pageBytes} B, ${familyCount} family/${familyBytesOut} B)`
      : `page-delta: none (no dictionary candidate beat plain brotli)`,
  );
}

phase("compact data");
// ── committed JSON and XML ship compact ──────────────────────────────────────
//
// The source files stay pretty-printed, because people read and diff them
// (metadata.json, the MCP cards, resume.json, sitemap.xml); the STAGED copy
// drops the indentation. Measured 2026-09-16 over the ten pretty JSON files:
// 1,032,250 raw to 921,231 (-10.8%), and 192,952 to 191,885 after brotli, so
// this is 0.6% on the wire and the raw figure is what an uncompressed reader
// (curl without --compressed, the asset layer's own fetch) actually pays. XML
// collapses only the whitespace BETWEEN tags; text nodes are untouched, and
// every <, > inside a feed's text is an entity, so the pattern cannot reach one.
// JSON is re-serialised from a parse, so a file that does not parse is left as
// it is and a canonical form that is not smaller is not written.
{
  const all = await readdir(`${OUT}/public`, { recursive: true });
  let files = 0,
    saved = 0;
  for (const rel of all) {
    // a/ is content-addressed: its bytes are final when step 6 names them, and
    // a JSON asset there was compacted before it was hashed.
    if (/\.src\./.test(rel) || rel.startsWith("md/") || rel.startsWith("a/")) continue;
    const path = `${OUT}/public/${rel}`;
    let out: string | null = null;
    if (rel.endsWith(".json")) {
      const src = await readFile(path, "utf8");
      let parsed;
      try {
        parsed = JSON.parse(src);
      } catch {
        continue;
      }
      const compact = JSON.stringify(parsed);
      if (compact.length < src.length) {
        out = compact;
        saved += src.length - compact.length;
      }
    } else if (rel.endsWith(".xml")) {
      const src = await readFile(path, "utf8");
      const compact = src.replace(/>\s+</g, "><").trim();
      if (compact.length < src.length) {
        out = compact;
        saved += src.length - compact.length;
      }
    }
    if (out !== null) {
      await writeFile(path, out);
      files++;
    }
  }
  if (files < 8)
    throw new Error(
      `compact-data: only ${files} JSON/XML files were compacted (expected 8+); did the walk stop reaching the staged tree, or did the sources stop being pretty-printed?`,
    );
  console.log(`compact-data: ${files} JSON/XML files re-serialised without indentation, ${(saved / 1024).toFixed(1)}KB raw saved`);
}

phase("text twins");
// ── brotli q11 twins for the static assets outside /a/ and outside the pages ──
//
// The Markdown twins, the photo data indexes, llms.txt, the sitemap, the feeds.
// Until 2026-08-31 none of these had a twin, so every one shipped through the
// edge's on-the-fly compression at roughly brotli q4: measured against
// production, local q4 reproduces the live wire size almost byte for byte
// (garage/horizon.md 50,624 live / 50,508 at q4, index.md 1,361 / 1,361,
// search-index.json 34,856 / 34,757), while q11 is 12-24% smaller on the same
// bytes. 271 files, 496.7 KiB at q4 against 416.1 KiB at q11.
//
// Only paths the Worker CLAIMS are twinned. A twin the asset layer serves
// directly is dead weight in the upload and a false claim in this log, which is
// the failure the contract test refuses: every twin written here must match a
// run_worker_first rule. The globs below are therefore a declaration of what
// servePrecompressedAsset can reach, kept beside the rules that make it true,
// rather than "every text file". robots.txt is deliberately absent: it is
// q11:check's live control precisely BECAUSE it has no twin, and 311 B to
// crawlers is not worth giving that up. /.well-known/* joined on 2026-09-16 when
// its five exact rows folded into one wildcard. The section icons (favicons on
// 12 pages), /resume.json and the readable .src.html twins under /writing,
// /lens and /serendipity joined on 2026-09-26, "q11 everywhere", owner call:
// measured at the edge's q4 against q11, 5,742 B against 5,103 across the ten
// icons, 2,041 against 1,599 for resume.json, and 6.8 KB over the seven
// readable twins.
//
// Refuses a twin that is not smaller, the same guard the /a/ step carries, and
// floors the count so a walk that quietly matched nothing reads as the failure
// it is rather than as a build with no text to compress.
{
  const TWINNED = [
    // section prefixes, worker-first for the pages. Text, data, the section's own
    // scripts (/lwe/ask.js, /garage/md-to-html.js) and the readable
    // .src.html twins, all through serveStaticPage's extension branch (hasStaticTwin).
    /^(?:garage|lwe|pixel-peeper|access|dotfiles|friends)\/.+\.(?:md|txt|xml|json|js|css|wasm)$/,
    /^(?:garage|lwe|pixel-peeper|access|dotfiles|friends)\/.+\.src\.html$/, // dotfiles joined 2026-10-01: served:check found its twin 307ing
    /^writing\/[^/]+\.(?:json|txt|xml)$/, // /writing/* is worker-first for the slug route
    /^images\/(?:meta\/)?[^/]+\.json$/, // the data indexes and the per-photo meta
    /^[^/]+\.md$/, // root-level Markdown twins, "/*.md"
    /^[^/]+\.src\.(?:html|js|css)$/, // root-level readable twins, "/*.src.*"
    // the static agent-discovery cards, "/.well-known/*". agent-card.json and
    // api-catalog are exact routes through serveFreshAsset and would never read
    // a twin, so a twin for either would be the dead weight this block refuses.
    /^\.well-known\/(?!agent-card\.json$).+\.(?:json|md)$/,
    // llms-full.txt joined 2026-09-26. It had been absent since this list was
    // written, which was worth about 1 KB then and 31,695 B (16.8%) once #903
    // inlined the explainers and took the corpus from 20.5 KB to 516 KB:
    // production served 188,404 B against q11's 156,709, and the route is
    // no-store, so every agent fetch paid it.
    /^(?:search-index\.json|llms\.txt|llms-full\.txt|sitemap\.xml|resume\.json)$/,
    /^section-icons\/[^/]+\.svg$/, // favicons, "/section-icons/*"
    /^(?:writing|lens|serendipity)\/.+\.src\.html$/, // readable twins, "/*.src.*" spans slashes
  ];
  // A root-level .md file the Worker renders itself rather than serves from a
  // file, so a twin of the staged copy would describe bytes it never sends.
  const RENDERED = new Set(["rn.md"]);
  const all = await readdir(`${OUT}/public`, { recursive: true });
  const have = new Set(all);
  const candidates = all.filter(
    (rel) => TWINNED.some((re) => re.test(rel)) && !RENDERED.has(rel) && !have.has(`${rel}.br`) && !rel.startsWith("md/"), // .assetsignore'd staging dir for the hand twins
  );
  const compressed = await Promise.all(
    candidates.map(async (rel) => {
      const bytes = await readFile(`${OUT}/public/${rel}`);
      return { rel, bytes, br: await brotliQ11(bytes) };
    }),
  );
  const wins = compressed.filter(({ bytes, br }) => br.length < bytes.length);
  await Promise.all(wins.map(({ rel, br }) => writeFile(`${OUT}/public/${rel}.br`, br)));
  for (const { rel, bytes, br } of compressed) {
    if (br.length >= bytes.length) console.log(`text-twins: SKIPPED /${rel} (br ${br.length} >= raw ${bytes.length})`);
  }
  const raw = wins.reduce((t, { bytes }) => t + bytes.length, 0);
  const enc = wins.reduce((t, { br }) => t + br.length, 0);
  if (wins.length < 200) {
    throw new Error(
      `text-twins: only ${wins.length} static text twins written; the walk expected 200+ (241 on 2026-08-31, from 271 static text files less the 30 the globs above deliberately leave to the asset layer), so the globs have stopped matching the staged tree`,
    );
  }
  console.log(`text-twins: ${wins.length} brotli q11 twins for static text assets, ${(raw / 1024).toFixed(1)}KB -> ${(enc / 1024).toFixed(1)}KB`);
}

// The class-name proof (step 5e) ran on its own thread through steps 6 to 8.
// A rename that changed more than names fails the build here, before it
// reports a staged tree, so nothing it built is deployed.
phase("5e class-name proof");
await classNamesProven;

// 9) bundle the Worker. Last, because steps 1 to 8 rewrite the staged modules
// in place (twins.ts, build-info.ts, shell-assets.ts, csp-hashes.ts and the
// class-name and custom-property renames), and cf uploads this file as it is
// (tools/lib/build-output.ts). lib/worker-bundle.ts
// says why Bun and oxc rather than wrangler's esbuild.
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
