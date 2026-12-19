// transforms.ts — Worker CSS minification (5), homepage & stylesheet minification (2, 4),
// per-request ratchet (5b), custom-property & class-name mangling (5c, 5e),
// quiz data extraction (5d), non-blocking shell CSS (5f), and asset hashing (6).
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, stat } from "node:fs/promises";
import { dirname } from "node:path";
import { brotliCompressSync, constants as zlibConstants } from "node:zlib";
import { minifySync } from "oxc-minify";
import { censusFile, planRename, proveRename } from "../lib/class-names.ts";
import { MINIFY_INPUT_DIR, minifiedStyles, minifyInput } from "../lib/client-assets.ts";
import { NON_BLOCKING_PAGES, nonBlocking, nonBlockingPage } from "../lib/critical-css.ts";
import { spliceMinLiterals } from "../lib/css-literal.ts";
import { hashClientAssets } from "../lib/hash-client-assets.ts";
import { HTML_MARKERS } from "../lib/html-markers.ts";
import { asList, asNumber, asRecord, asText } from "../../src/worker/lib/parse.ts";
import { minifyHtml } from "../lib/html-minify.ts";
import { RESERVED, applyMangle, assertIntegrity, assertNoDynamicPropertyNames, planNames, pruneUnread, unresolved } from "../lib/mangle-custom-properties.ts";
import { hash8 } from "../lib/page-family.ts";
import { repauseAfterFirstFold } from "../lib/parser-pause.ts";
import { extractQuizData, quizBase, quizReference } from "../lib/quiz-data.ts";
import { renderQuizHtml } from "../lib/quiz-html.ts";
import { parseSurfaces, SITE_MANIFEST } from "../lib/site-surfaces.ts";
import { speculationRulesJson } from "../photos/gen-desktop-partial.ts";
import { digestFile, resolveFromTools } from "./context.ts";
import type { BuildCache, BuildIO, CssMinifier } from "./context.ts";

/** Step 5: minifies static CSS literals marked with a leading /*min*\/ sentinel across Worker trees. */
export async function minifyWorkerCss(out: string, minifyCss: CssMinifier, io: BuildIO): Promise<void> {
  const roots = [`${out}/src/worker`, `${out}/cal/src`, `${out}/serendipity`];
  const jsFiles = (
    await Promise.all(
      roots.map(async (dir) => (await readdir(dir, { recursive: true })).filter((f) => f.endsWith(".js") || f.endsWith(".ts")).map((rel) => `${dir}/${rel}`)),
    )
  ).flat();
  const sources = await Promise.all(jsFiles.map((path) => readFile(path, "utf8")));
  let litCount = 0;
  let saved = 0;
  let fileCount = 0;
  const perRoot = new Map<string, number>();
  const writes: Array<Promise<void>> = [];

  for (const [i, path] of jsFiles.entries()) {
    const rel = path.slice(out.length + 1);
    const src = sources[i];
    const { out: transformed, literals } = spliceMinLiterals(rel, src, (css) => minifyCss(rel, css));
    if (!literals.length) continue;
    const root = roots.find((r) => path.startsWith(r + "/"));
    if (!root) continue;
    perRoot.set(root, (perRoot.get(root) ?? 0) + literals.length);
    litCount += literals.length;
    for (const l of literals) saved += l.source.length - l.spliced.length;
    const parsed = minifySync(rel, transformed, {
      module: false,
      compress: false,
      mangle: false,
      codegen: { removeWhitespace: false, legalComments: "inline" },
    });
    if (parsed.errors.length) {
      throw new Error(`${rel}: minifying CSS broke JS parse: ${parsed.errors.map((e) => e.message).join("; ")}`);
    }
    writes.push(io.write(path, transformed));
    fileCount++;
  }
  await Promise.all(writes);

  const FLOORS: Record<string, number> = { [`${out}/src/worker`]: 19, [`${out}/cal/src`]: 3, [`${out}/serendipity`]: 1 };
  for (const [root, floor] of Object.entries(FLOORS)) {
    const found = perRoot.get(root) ?? 0;
    if (found < floor)
      throw new Error(
        `worker CSS: found only ${found} /*min*/ literals under ${root.slice(out.length + 1)} (expected ${floor}+) — did the sentinel change, or did the walk stop reaching that tree?`,
      );
  }
  console.log(`worker CSS: minified ${litCount} /*min*/ literals across ${fileCount} modules, ~${(saved / 1024).toFixed(1)}KB raw saved`);
}

/**
 * Step 2: minifies the staged homepage, client edge included. Its readable source is
 * src/pages/index.html, which /index.src.html redirects to (src/worker/lib/repo-twins.ts).
 */
export async function minifyHomepage(out: string, transformInlineHtmlBlocks: (source: string, label?: string) => string, io: BuildIO): Promise<void> {
  const staged = await readFile(`${out}/public/index.html`, "utf8");
  const srcPath = "/index.src.html";
  const banner = `<!-- minified at deploy; readable source: ${srcPath} -->\n`;
  const inlineMinified = transformInlineHtmlBlocks(staged, "src/pages/index.html");
  const body = minifyHtml(inlineMinified);
  const min = banner + body;
  for (const [label, marker] of HTML_MARKERS) {
    if (!marker.test(min)) throw new Error("index.html: HTML minifier lost required marker " + label);
  }
  if (!/border:\s*6px solid (?:#ece9d8|var\(--face,#ece9d8\))/.test(min)) throw new Error("index.html: the minified homepage lost the injected client edge");
  // The pre-minification copy, unserved, for the test that holds the minifier to
  // every page's meaning; step 7b leaves the same for the other pages.
  await mkdir(dirname(minifyInput("index.html")), { recursive: true });
  await Promise.all([io.write(minifyInput("index.html"), staged), io.write(`${out}/public/index.html`, min)]);
  console.log(
    `index.html: ${staged.length} -> ${min.length} bytes (readable source: ${srcPath}, a redirect to the repository; inline JS/CSS use existing minifiers)`,
  );
}

/** Step 4: minifies luna.css and the other shared stylesheets. Each .src.css twin redirects to src/styles on GitHub. */
export async function minifySharedStylesheets(out: string, minifyCss: CssMinifier, io: BuildIO): Promise<void> {
  const files = minifiedStyles();
  const sources = await Promise.all(files.map((file) => readFile(`src/styles/${file}`, "utf8")));
  const outputs = files.map((file, i) => {
    const twin = file.replace(".css", ".src.css");
    const src = sources[i];
    const code = minifyCss(`src/styles/${file}`, src);
    const transformed = `/*! minified at deploy - readable source: /${twin} */\n` + code;
    return { file, twin, src, transformed };
  });
  await Promise.all(outputs.map(({ file, transformed }) => io.write(`${out}/public/${file}`, transformed)));
  for (const { file, twin, src, transformed } of outputs) {
    console.log(`${file}: ${src.length} -> ${transformed.length} bytes (readable source: /${twin}, a redirect to the repository)`);
  }
}

/** Step 5b ratchet: every registered surface is either built or named in config/per-request-pages.json. */
export async function checkPerRequestRatchet(out: string): Promise<void> {
  const registered = parseSurfaces(JSON.parse(await readFile(SITE_MANIFEST, "utf8")));
  const pagesRaw = asRecord(JSON.parse(await readFile("config/per-request-pages.json", "utf8")))?.pages;
  const ledger = asRecord(pagesRaw) ?? {};
  if (pagesRaw !== undefined && ledger !== pagesRaw) throw new Error(`config/per-request-pages.json: pages must be an object, got ${JSON.stringify(pagesRaw)}`);
  const surfaces = new Set<string>(registered.map((s) => s.path));
  if (surfaces.size < 60) throw new Error(`per-request ratchet read only ${surfaces.size} registered surfaces — the scanner has lost the registry`);
  const built = (p: string) => existsSync(`${out}/public${p === "/" ? "/index" : p}.html`) || existsSync(`${out}/public${p}/index.html`);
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
    if ((asText(why) ?? "").trim().length < 20) problems.push(`${p} needs a reason in config/per-request-pages.json, not ${JSON.stringify(why)}`);
  }
  if (problems.length) throw new Error(`per-request ratchet:\n  ${problems.join("\n  ")}`);
  console.log(
    `per-request ratchet: ${surfaces.size - Object.keys(ledger).length} of ${surfaces.size} registered surfaces are built documents; ${Object.keys(ledger).length} stay per request, each with a reason`,
  );
}

/** Loads staged HTML pages and verifies TWIN_PATHS matches the 1g twin set. */
export async function loadStagedPagesForTwinCheck(
  out: string,
  twinFiles: Map<string, string>,
): Promise<{ pages: Array<{ rel: string; html: string }>; twinRoutes: string[] }> {
  const twinRoutes = [...twinFiles.keys()].filter((rel) => rel.endsWith(".md")).map((rel) => (rel === "/index.md" ? "/" : rel.slice(0, -3)));
  const staged = await readFile(`${out}/src/worker/lib/twins.ts`, "utf8");
  const listed = new Set<string>(
    asList(JSON.parse(/^export const TWIN_PATHS = (.*); \/\/ build:twins$/m.exec(staged)?.[1] ?? "[]")).map((route, i) => {
      const text = asText(route);
      if (text === null) throw new Error(`twin links: staged lib/twins.ts TWIN_PATHS[${i}] must be a non-empty string, got ${JSON.stringify(route)}`);
      return text;
    }),
  );
  if (listed.size !== twinRoutes.length || twinRoutes.some((route) => !listed.has(route))) {
    throw new Error("twin links: the staged lib/twins.ts TWIN_PATHS disagrees with the twins 1g wrote");
  }
  const pages = await Promise.all(
    (await readdir(`${out}/public`, { recursive: true }))
      .filter((f) => f.endsWith(".html") && !f.endsWith(".src.html") && !/^(i|images|og|cars|a)\//.test(f))
      .map(async (rel) => ({ rel, html: await readFile(`${out}/public/${rel}`, "utf8") })),
  );
  return { pages, twinRoutes };
}

/** Step 5c: prunes unread CSS custom properties and shortens remaining custom-property names. */
export async function mangleCustomProperties(out: string, shellRanked: ReadonlySet<string>, io: BuildIO): Promise<void> {
  const staged = (await readdir(out, { recursive: true }))
    .filter((f) => /\.(css|html|js|ts|mjs)$/.test(f))
    .filter((f) => !/\.src\.(css|html|js)$/.test(f))
    // The minifier's input, which a pick's digest names exactly.
    .filter((f) => !f.startsWith(`${MINIFY_INPUT_DIR}/`))
    .filter((f) => !f.startsWith("src/dict/"));

  const texts = await Promise.all(
    staged.map(async (rel) => {
      const full = `${out}/${rel}`;
      return (await stat(full)).isFile() ? readFile(full, "utf8") : null;
    }),
  );
  const staged0 = new Map<string, string>();
  staged.forEach((rel, i) => {
    const text = texts[i];
    if (text !== null) staged0.set(rel, text);
  });

  assertNoDynamicPropertyNames(staged0);

  const pruned = pruneUnread(staged0, (rel) => rel.endsWith(".css"));
  const before = pruned.files;
  const danglingAt = (files: Map<string, string>) => [...unresolved(files)].sort().join(" ");
  if (danglingAt(staged0) !== danglingAt(before)) throw new Error("mangle: pruning unread definitions changed the dangling var() set");

  const map = planNames(before, shellRanked);
  const after = new Map<string, string>();
  for (const [rel, text] of before) after.set(rel, applyMangle(text, map));

  assertIntegrity(before, after, map, 80);

  const changed = [...after].filter(([rel, text]) => text !== staged0.get(rel));
  await Promise.all(changed.map(([rel, text]) => io.write(`${out}/${rel}`, text)));
  console.log(
    `custom properties: ${pruned.dropped.length} unread definitions dropped, ${map.size} renamed across ${changed.length} staged files (${RESERVED.size} reserved for the DOM calls that name them)`,
  );
}

type Renamed = { map: Array<[string, string]>; changed: Array<[string, string]>; names: number; tainted: number };

/** Reads a class-name plan back from the step cache, which an older build may have written. */
function parseRenamed(text: string): Renamed {
  const where = "class names: the cached plan";
  const plan = asRecord(JSON.parse(text));
  const pairs = (key: string): Array<[string, string]> =>
    asList(plan?.[key]).map((item, i) => {
      const first = Array.isArray(item) ? item[0] : undefined;
      const second = Array.isArray(item) ? item[1] : undefined;
      const left = asText(first);
      const right = asText(second) ?? (second === "" ? "" : null);
      if (left === null || right === null) throw new Error(`${where}: ${key}[${i}] must be a [name, text] pair, got ${JSON.stringify(item)}`);
      return [left, right];
    });
  const count = (key: string): number => {
    const value = asNumber(plan?.[key]);
    if (value === null) throw new Error(`${where}: ${key} must be a number, got ${JSON.stringify(plan?.[key])}`);
    return value;
  };
  return { map: pairs("map"), changed: pairs("changed"), names: count("names"), tainted: count("tainted") };
}

/** Step 5e: shortens CSS class names across the staged tree and runs the proof on a worker thread. */
export async function mangleClassNames(
  out: string,
  shellRanked: ReadonlySet<string>,
  cache: BuildCache,
  io: BuildIO,
): Promise<{ servedClass: (name: string) => string; proven: Promise<void> }> {
  let servedClass = (name: string): string => name;
  let proven: Promise<void> = Promise.resolve();
  if (process.env.CLASS_NAMES === "off") {
    console.log("class names: skipped (CLASS_NAMES=off)");
    return { servedClass, proven };
  }

  const staged = (await readdir(out, { recursive: true })).filter(censusFile).sort();
  const texts = await Promise.all(
    staged.map(async (rel) => {
      const full = `${out}/${rel}`;
      return (await stat(full)).isFile() ? readFile(full, "utf8") : null;
    }),
  );
  const before = new Map<string, string>();
  staged.forEach((rel, i) => {
    const text = texts[i];
    if (text !== null) before.set(rel, text);
  });

  const FLOOR = 600;
  const CLASS_NAMES_STEP = `class-names floor ${FLOOR} ${digestFile("tools/lib/class-names.ts")} spokeshave ${digestFile(resolveFromTools("spokeshave/classes"))} ${digestFile(resolveFromTools("spokeshave/package.json"))}`;
  const parts = [JSON.stringify([...shellRanked].sort()), ...[...before].flatMap(([rel, text]) => [rel, text])];

  const planned = Promise.withResolvers<Renamed>();
  proven = cache
    .memoBatch(CLASS_NAMES_STEP, [parts], async () => {
      const plan = planRename(before, shellRanked);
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
      ([text]) => planned.resolve(parseRenamed(text)),
      (error: unknown) => {
        planned.reject(error);
        throw error;
      },
    );

  const result = await planned.promise;
  const map = new Map(result.map);
  const changed = result.changed;
  const census = { counts: { size: result.names }, tainted: { size: result.tainted } };
  await Promise.all(changed.map(([rel, text]) => io.write(`${out}/${rel}`, text)));
  servedClass = (name) => map.get(name) ?? name;
  await io.write(`${out}/class-names.json`, JSON.stringify(Object.fromEntries([...map].sort(([a], [b]) => (a < b ? -1 : 1))), null, 1) + "\n");
  console.log(
    `class names: ${map.size} of ${census.counts.size} renamed across ${changed.length} staged files (${census.tainted.size} files with an untraced class sink)`,
  );
  return { servedClass, proven };
}

/** Step 5d: extracts inline understanding-check payloads into content-hashed /a/quiz-*.json files. */
export async function extractAllQuizData(out: string, servedClass: (name: string) => string, io: BuildIO): Promise<void> {
  await mkdir(`${out}/public/a`, { recursive: true });

  const sources = (await readdir("src/pages", { recursive: true })).filter((rel) => rel.endsWith(".html"));
  const authored = new Set<string>();
  await Promise.all(
    sources.map(async (rel) => {
      if (/\bid="luq-data"/.test(await readFile(`src/pages/${rel}`, "utf8"))) authored.add(rel);
    }),
  );

  const staged = (await readdir(`${out}/public`, { recursive: true }))
    .filter((rel) => rel.endsWith(".html") && !rel.endsWith(".src.html") && !rel.startsWith("a/"))
    .sort();
  const htmls = await Promise.all(staged.map((rel) => readFile(`${out}/public/${rel}`, "utf8")));

  let files = 0;
  let bytesOut = 0;
  const extracted = new Set<string>();
  const writes: Array<Promise<void>> = [];

  for (const [i, rel] of staged.entries()) {
    const extractedQuiz = extractQuizData(htmls[i], rel, hash8);
    if (!extractedQuiz) continue;
    // A garage-skin quiz ships as markup in the same slot, so the fetch and the
    // /a/ plumbing stay the same (lib/quiz-html.ts). The LWE skin ships its data.
    const data = JSON.parse(extractedQuiz.file.bytes.toString("utf8"));
    if (data.skin !== "lwe") {
      const bytes = Buffer.from(JSON.stringify({ html: renderQuizHtml(data, servedClass) }));
      const name = `${quizBase(rel)}.${hash8(bytes)}.json`;
      extractedQuiz.html = extractedQuiz.html.replace(`data-src="${extractedQuiz.file.url}"`, () => `data-src="/a/${name}"`);
      extractedQuiz.file = { url: `/a/${name}`, name, bytes };
    }
    const ref = quizReference(extractedQuiz.html);
    if (!ref || ref.inline !== "" || ref.src !== extractedQuiz.file.url)
      throw new Error(`${rel}: the luq-data element did not come back as an empty reference to ${extractedQuiz.file.url}`);
    writes.push(io.write(`${out}/public${extractedQuiz.file.url}`, extractedQuiz.file.bytes));
    writes.push(io.write(`${out}/public/${rel}`, extractedQuiz.html));
    extracted.add(rel);
    files++;
    bytesOut += extractedQuiz.file.bytes.length;
  }
  await Promise.all(writes);

  const missing = [...authored].filter((rel) => !extracted.has(rel));
  if (missing.length)
    throw new Error(`quiz data: ${missing.length} page(s) carry a quiz in src/pages but none was extracted from the staged copy: ${missing.join(", ")}`);
  if (files < 30) throw new Error(`quiz data: only ${files} payloads extracted (expected 30+); did the luq-data shape change?`);
  console.log(`quiz data: ${files} payloads moved to /a/quiz-*.json (${(bytesOut / 1024).toFixed(1)} KiB raw)`);
}

export type ToNonBlocking = (page: string) => Promise<string>;

/** Creates a non-blocking CSS inliner that caches staged sheet/script reads per phase. */
export function createNonBlockingApplier(out: string, servedClass: (name: string) => string): ToNonBlocking {
  const fileCache = new Map<string, Promise<string>>();
  const readStaged = (href: string): Promise<string> => {
    let hit = fileCache.get(href);
    if (!hit) fileCache.set(href, (hit = readFile(`${out}/public${href}`, "utf8")));
    return hit;
  };
  return async (page) => {
    const sheets = await Promise.all(["/luna.css", "/prose.css"].map(async (href) => ({ href, css: await readStaged(href) })));
    const srcs = [...page.matchAll(/<script\b[^>]*\bsrc="(\/[^"]+\.js)"/g)].map((m) => m[1]);
    const scripts = await Promise.all(srcs.map((src) => readStaged(src)));
    return nonBlockingPage(page, sheets, scripts, { taskPane: `<div class="${servedClass("axp-tasks")}"`, matchingHtml: page });
  };
}

const FIRST_WINDOW_BODY_BYTES = 13_500;

/** Step 5f: inlines page-specific luna.css/prose.css subsets for pages that fit the first round trip. */
export async function applyNonBlockingShellCss(out: string, toNonBlocking: ToNonBlocking, io: BuildIO): Promise<void> {
  const pages = (await readdir(`${out}/public`, { recursive: true })).filter((f) => f.endsWith(".html") && !f.endsWith(".src.html")).sort();
  const contents = await Promise.all(pages.map((rel) => readFile(`${out}/public/${rel}`, "utf8")));

  let swappedPages = 0;
  let inlined = 0;
  let tooBig = 0;
  const writes: Array<Promise<void>> = [];

  for (const [i, rel] of pages.entries()) {
    const page = contents[i];
    if (!nonBlocking(rel, page)) continue;
    const swapped = await toNonBlocking(repauseAfterFirstFold(page));
    const brotli9 = brotliCompressSync(Buffer.from(swapped), { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 9 } }).length;
    if (!NON_BLOCKING_PAGES.includes(rel) && brotli9 > FIRST_WINDOW_BODY_BYTES * 1.08) {
      tooBig++;
      continue;
    }
    writes.push(io.write(`${out}/public/${rel}`, swapped));
    swappedPages++;
    inlined += swapped.length - page.length;
  }
  await Promise.all(writes);
  console.log(
    `non-blocking shell css: ${swappedPages} pages inline ${inlined} B of luna.css and prose.css subsets; ${tooBig} would pass the first window and stay blocking`,
  );
}

/** Step 6: hashes shell assets into /a/, writes speculation rules, and wires Early-Hints and HASHED_ASSETS. */
export async function hashAndWireShellAssets(out: string, io: BuildIO): Promise<void> {
  const { urls: hashedFor, filesTouched } = await hashClientAssets(out, { log: console.log });

  const shellAssetsPath = `${out}/src/worker/lib/shell-assets.ts`;
  {
    const src = await readFile(shellAssetsPath, "utf8");
    const line = `export const SHELL_ASSETS = { luna: ${JSON.stringify(hashedFor["luna.css"])}, nav: ${JSON.stringify(hashedFor["nav.js"])} }; // build:shell-assets`;
    const shellPatched = src.replace(/^export const SHELL_ASSETS = .*\/\/ build:shell-assets$/m, line);
    if (shellPatched === src) throw new Error("shell-assets.js: the `// build:shell-assets` marker line was not found — did the export shape change?");
    await io.write(shellAssetsPath, shellPatched);
    console.log(`shell-assets: Early-Hints -> ${hashedFor["luna.css"]} + ${hashedFor["nav.js"]}`);
  }

  {
    const bytes = Buffer.from(speculationRulesJson());
    const url = `/a/speculation.${hash8(bytes)}.json`;
    await io.write(`${out}/public${url}`, bytes);
    const src = await readFile(shellAssetsPath, "utf8");
    const patched = src.replace(
      /^export const SPECULATION_RULES: string = .*\/\/ build:speculation-rules$/m,
      `export const SPECULATION_RULES: string = ${JSON.stringify(url)}; // build:speculation-rules`,
    );
    if (patched === src) throw new Error("shell-assets.ts: the `// build:speculation-rules` marker line was not found");
    await io.write(shellAssetsPath, patched);
    console.log(`speculation rules: ${url} (${bytes.length} bytes), sent as a Speculation-Rules header`);
  }

  {
    const files = (await readdir(`${out}/public/a`)).filter((f) => !f.endsWith(".br") && !f.endsWith(".dict"));
    const map: Record<string, string> = {};
    for (const f of files) {
      const m = /^(.+)\.([0-9a-f]{8})\.([a-z0-9]+)$/.exec(f);
      if (!m) continue;
      const key = `${m[1]}.${m[3]}`;
      if (map[key]) throw new Error(`hashed-assets: two hashes of ${key} in /a/ (${map[key]}, /a/${f}); a stale name cannot know which is current`);
      map[key] = `/a/${f}`;
    }
    if (Object.keys(map).length < 40) throw new Error(`hashed-assets: only ${Object.keys(map).length} hashed files in /a/; the walk or the name pattern broke`);
    const src = await readFile(shellAssetsPath, "utf8");
    const patched = src.replace(
      /^export const HASHED_ASSETS: Record<string, string> = .*\/\/ build:hashed-assets$/m,
      `export const HASHED_ASSETS: Record<string, string> = ${JSON.stringify(map)}; // build:hashed-assets`,
    );
    if (patched === src) throw new Error("shell-assets.ts: the `// build:hashed-assets` marker line was not found");
    await io.write(shellAssetsPath, patched);
    console.log(`hashed assets: ${Object.keys(map).length} names mapped to their current /a/ URL`);
  }

  {
    const p = `${out}/public/_headers`;
    const src = await readFile(p, "utf8");
    const patched = src
      .split("</luna.css>")
      .join(`<${hashedFor["luna.css"]}>`)
      .split("</nav.js>")
      .join(`<${hashedFor["nav.js"]}>`)
      .split("</lwe-base.css>")
      .join(`<${hashedFor["lwe-base.css"]}>`)
      .split("</prose.css>")
      .join(`<${hashedFor["prose.css"]}>`);
    if (patched === src) throw new Error("_headers: no shell Link target found to hash — did the Early-Hints rule move?");
    await io.write(p, patched);
    console.log(`_headers: Early-Hints Link rewritten to hashed shell URLs`);
  }

  console.log(`hashed assets: ${Object.keys(hashedFor).length} repointed across ${filesTouched} staged files, every declared loader witnessed`);
}
