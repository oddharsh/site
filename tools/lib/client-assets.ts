// The client asset registry: ONE declaration per file the build minifies and
// content-hashes into /a/. Everything that used to be its own hand-kept list is
// a projection of CLIENT_ASSETS:
//
//   build.ts step 3      minifiedScripts()        which scripts to minify, their twins and markers
//   build.ts step 4      minifiedStyles()         which stylesheets to minify
//   build.ts step 5c     shellRankedFiles()       the shell tier the property mangler ranks by
//   build.ts step 6      hash-client-assets.ts    hash ORDER, rewrite patterns, witnesses
//   perf-budget.ts       budgetedAssets(), unbudgetedAssets()
//   verify-routes.ts     twinOracleRows()
//
// One registry replaced those hand-kept lists on 2026-10-02. Adding one island
// had touched about 7 places, and two of the lists had fallen behind: 14
// minified assets carried no envelope and 13 twins went unchecked, with nothing
// saying so.
//
// This module is PURE: no filesystem, no build state. It loads under bun and
// node alike, which is what lets the route oracle and the contract suite read
// the same declarations the build does. The operation that touches a staged
// tree is hash-client-assets.ts.

// How a dependent NAMES the asset, which decides the pattern step 6 rewrites.
// Each shape is exact syntax on purpose: the garage pages mention /nav.js and
// /hoist.js in prose and in <code>, and a bare-path match would rewrite them.
import { inTestsDir } from "./test-roots.ts";

export type Loader =
  // src="/x.js" or href="/x.css" in markup, quoted, backslash-quoted or unquoted
  // (the HTML minifier unquotes). `fragment` keeps a #fragment (the icon sprite).
  | { via: "attr"; attr: "src" | "href"; fragment?: true }
  // import("/x.js"). `query` is a literal suffix the source carries ("?v=1");
  // `also` lists other spellings of the same specifier ("./md-to-html.js").
  | { via: "import"; query?: string; also?: readonly string[] }
  // "/x.js?v=1" as a bare string literal (script.src = "...").
  | { via: "string"; query: string }
  // fetch("/x.json")
  | { via: "fetch" }
  // <prefix>"/x.css": a quoted path directly after `prefix`, a regex source.
  // Covers a static `from "/x.js"`, a keyed map entry, and `.href = "/x.css"`.
  // `also` lists other spellings, as import's does ("./lens-kit.js").
  | { via: "after"; prefix: string; also?: readonly string[] };

const FROM: Loader = { via: "after", prefix: "\\bfrom\\s*" };
const IMPORT: Loader = { via: "import" };

export type Envelope = { role: string; gzipKiB: number; brotliKiB: number };

export type ClientAsset = {
  // Served path under the public root, and the path under `source`.
  file: string;
  // script and module are minified by oxc from src/client (a module parses as
  // ESM and mangles its top level); style is minified by Lightning CSS from
  // src/styles; static ships its bytes unchanged (a JSON one in compact form).
  kind: "script" | "module" | "style" | "static";
  // Scripts only: a token the MINIFIED output must still contain. It is the
  // tripwire that turns a minifier deleting a whole island into a failed build.
  marker?: string;
  // The /a/<base>.<hash8>.<ext> stem. Defaults to the file's own stem, which is
  // what perf-snapshot's merge dehashes back to. A subdirectory asset takes a
  // flat one, because the roll and dcz:check read /a/ names as [\w-]+.
  base?: string;
  // shell: ranked by step 5c as part of the shell, so its bytes cannot move on a
  // page edit (gotcha 35). page: loaded by one page or section and ranked like a
  // page, so an edit to it cannot reorder luna.css's short names either.
  scope: "shell" | "page";
  load: readonly Loader[];
  // Staged files (relative to the staged root) that must carry the hashed URL
  // once step 6 is done. An entry naming another registered asset
  // ("public/nav.js") is a DEPENDENCY EDGE: this asset is hashed first, so the
  // dependent's hash covers its final bytes. Asset edges must be exhaustive;
  // the hasher fails on a rewrite that lands in a registered asset not listed
  // here. Pages and Worker modules are witnesses and need not be.
  loadedBy: readonly string[];
  // perf-budget's advisory wire-size envelope. "unbudgeted" is a declared gap,
  // never an oversight: nobody has measured a number worth typing for it yet.
  budget: Envelope | "unbudgeted";
};

// Declared in the order step 6 hashed them before the order was derived. Any
// order works: hashOrder() sorts leaves-first from the loadedBy edges, and
// contract-client-asset-registry proves a shuffled registry hashes to the same
// bytes. Keeping the old order means hashOrder() reproduces it exactly.
export const CLIENT_ASSETS: readonly ClientAsset[] = [
  {
    file: "home-music.css",
    kind: "style",
    scope: "page",
    budget: { role: "homepage track list", gzipKiB: 1, brotliKiB: 0.75 },
    load: [{ via: "attr", attr: "href" }],
    loadedBy: ["public/index.html"],
  },
  {
    file: "tooltip.css",
    kind: "style",
    scope: "shell",
    budget: { role: "rich hover styles", gzipKiB: 1.5, brotliKiB: 1.25 },
    load: [{ via: "after", prefix: "\\.href\\s*=\\s*" }],
    loadedBy: ["public/index.html"],
  },
  // Three first-interaction sheets, each extracted byte-for-byte from luna.css
  // and loaded by nav.js beside its matching island.
  {
    file: "nav-run.css",
    kind: "style",
    scope: "shell",
    budget: "unbudgeted",
    load: [{ via: "after", prefix: '"nav-run"\\s*:\\s*' }],
    loadedBy: ["public/nav.js"],
  },
  {
    file: "nav-tray.css",
    kind: "style",
    scope: "shell",
    budget: "unbudgeted",
    load: [{ via: "after", prefix: '"nav-tray"\\s*:\\s*' }],
    loadedBy: ["public/nav.js"],
  },
  // nav.js's source quotes this key ("infotip":) and the minifier drops the
  // quotes, so the prefix takes both: the build rewrites the minified form, the
  // contract suite checks the source one.
  {
    file: "infotip.css",
    kind: "style",
    scope: "shell",
    budget: "unbudgeted",
    load: [{ via: "after", prefix: '"?\\binfotip\\b"?\\s*:\\s*' }],
    loadedBy: ["public/nav.js"],
  },
  // quiz.js's stylesheet. Page-scoped: it loads beside quiz.js on the garage and
  // lwe pages, reads --font-ui and --font-caption, and defines no property.
  // Long pages also link it in their body, as the parser pause
  // (lib/parser-pause.ts).
  {
    file: "quiz.css",
    kind: "style",
    scope: "page",
    budget: "unbudgeted",
    load: [
      { via: "after", prefix: "\\.href\\s*=\\s*" },
      { via: "attr", attr: "href" },
    ],
    loadedBy: ["public/quiz.js", "public/garage/compression.html"],
  },
  // The shared hover engine. TWO loader shapes, and missing the second cost a
  // serialized fetch in production (2026-07-27): nav.js and index.html reach it
  // through import(), tooltip.js through a static `from`.
  {
    file: "hoist.js",
    kind: "module",
    marker: "createHoist",
    scope: "shell",
    budget: { role: "shared hover engine", gzipKiB: 2, brotliKiB: 1.5 },
    load: [IMPORT, FROM],
    loadedBy: ["public/index.html", "public/nav.js", "public/nav-run.js", "public/tooltip.js", "public/infotip.js", "public/lens.js", "public/serendipity.js"],
  },
  // The tool catalog webmcp.js registers from, written by tools/gen-mcp-cards.ts.
  // An edit to it re-mints webmcp.js and nav.js too, because each names the next
  // by hash; the four fields changed 7 times in the 90 days to 2026-12-26.
  {
    file: "webmcp-tools.json",
    kind: "static",
    scope: "shell",
    budget: "unbudgeted",
    load: [{ via: "fetch" }],
    loadedBy: ["public/webmcp.js"],
  },
  // First-party WebMCP registration, loaded on idle from nav.js on every page
  // and from lens-webmcp.js. Hashed since 2026-09-26; before that it shipped at
  // the edge's q4 with no twin (2,436 B against 2,098 at q11).
  {
    file: "webmcp.js",
    kind: "module",
    marker: "registerSiteTools",
    scope: "shell",
    budget: "unbudgeted",
    load: [IMPORT],
    loadedBy: ["public/nav.js", "public/lens-webmcp.js"],
  },
  {
    file: "nav-run.js",
    kind: "module",
    marker: "axp-run",
    scope: "shell",
    budget: { role: "first-open Run island", gzipKiB: 12, brotliKiB: 10 },
    load: [IMPORT],
    loadedBy: ["public/nav.js"],
  },
  {
    file: "nav-tray.js",
    kind: "module",
    marker: "axp-balloon",
    scope: "shell",
    budget: { role: "first-click tray island", gzipKiB: 5, brotliKiB: 4 },
    load: [IMPORT],
    loadedBy: ["public/nav.js"],
  },
  {
    file: "nav-pipes.js",
    kind: "module",
    marker: "axp-pipes",
    scope: "shell",
    budget: { role: "idle screen-saver island", gzipKiB: 6, brotliKiB: 5 },
    load: [IMPORT],
    loadedBy: ["public/nav.js"],
  },
  // Tip of the Day, once a day. Its stylesheet is nav-tray.css.
  {
    file: "nav-tips.js",
    kind: "module",
    marker: "axp-tips",
    scope: "shell",
    budget: { role: "once-a-day tips island", gzipKiB: 3, brotliKiB: 2.5 },
    load: [IMPORT],
    loadedBy: ["public/nav.js"],
  },
  // Web Audio chime synthesizer, loaded lazily once sounds are turned on.
  {
    file: "nav-sound.js",
    kind: "module",
    marker: "createOscillator",
    scope: "shell",
    budget: { role: "optional sound synthesizer", gzipKiB: 1, brotliKiB: 1 },
    load: [IMPORT],
    loadedBy: ["public/nav.js"],
  },
  // The helpers the six /lens feature modules share. Each imports it by a
  // relative specifier, so bun test and the type checker resolve the same file
  // the browser does; that spelling is the `also`. lens.js stays a 0-dependency
  // leaf and import()s the kit beside each island so the two fetches overlap.
  {
    file: "lens-kit.js",
    kind: "module",
    marker: "lx-sec",
    scope: "shell",
    budget: { role: "shared lens island helpers", gzipKiB: 1, brotliKiB: 1 },
    load: [{ ...FROM, also: ["./lens-kit.js"] }, IMPORT],
    loadedBy: [
      "public/lens.js",
      "public/lens-browser.js",
      "public/lens-reader.js",
      "public/lens-wire.js",
      "public/lens-tools.js",
      "public/lens-nlweb.js",
      "public/lens-markdown.js",
    ],
  },
  // The six /lens feature modules, loaded lazily by lens.js with import().
  //
  // lens-browser's envelope was raised from 4/3.5 on 2026-08-08 for the
  // interaction recipes: the chip row, the before/after screenshot pair, and
  // the six honest-null strings that say WHY a recipe found nothing. Measured
  // +1.4 KiB gzip, 3.0 -> 4.4. Bumped deliberately rather than discovered by CI.
  {
    file: "lens-browser.js",
    kind: "module",
    marker: "LensBrowser",
    scope: "shell",
    budget: { role: "optional browser island", gzipKiB: 5, brotliKiB: 4.5 },
    load: [IMPORT],
    loadedBy: ["public/lens.js"],
  },
  {
    file: "lens-reader.js",
    kind: "module",
    marker: "LensReader",
    scope: "shell",
    budget: "unbudgeted",
    load: [IMPORT],
    loadedBy: ["public/lens.js"],
  },
  {
    file: "lens-wire.js",
    kind: "module",
    marker: "LensWire",
    scope: "shell",
    budget: "unbudgeted",
    load: [IMPORT],
    loadedBy: ["public/lens.js"],
  },
  {
    file: "lens-tools.js",
    kind: "module",
    marker: "LensTools",
    scope: "shell",
    budget: { role: "optional MCP-form island", gzipKiB: 7, brotliKiB: 6 },
    load: [IMPORT],
    loadedBy: ["public/lens.js"],
  },
  {
    file: "lens-nlweb.js",
    kind: "module",
    marker: "LensNlweb",
    scope: "shell",
    budget: "unbudgeted",
    load: [IMPORT],
    loadedBy: ["public/lens.js"],
  },
  {
    file: "lens-markdown.js",
    kind: "module",
    marker: "LensMarkdown",
    scope: "shell",
    budget: "unbudgeted",
    load: [IMPORT],
    loadedBy: ["public/lens.js"],
  },
  // On-demand ES module views extracted from lens.js so the default Compare +
  // Anatomy load stays well inside its wire-size envelope.
  {
    file: "lens-panels.js",
    kind: "module",
    marker: "lensStructured",
    scope: "shell",
    budget: "unbudgeted",
    load: [IMPORT, { via: "fetch" }],
    loadedBy: ["public/lens.js"],
  },
  {
    file: "lens-readiness.js",
    kind: "module",
    marker: "lensReadinessBody",
    scope: "shell",
    budget: "unbudgeted",
    load: [IMPORT, { via: "fetch" }],
    loadedBy: ["public/lens.js"],
  },
  {
    file: "lens-delta.js",
    kind: "module",
    marker: "deltaViewBody",
    scope: "shell",
    budget: "unbudgeted",
    load: [IMPORT, { via: "fetch" }],
    loadedBy: ["public/lens.js"],
  },
  {
    file: "lens-vs.js",
    kind: "module",
    marker: "renderVsHtml",
    scope: "shell",
    budget: "unbudgeted",
    load: [IMPORT, { via: "fetch" }],
    loadedBy: ["public/lens.js"],
  },
  // The WebMCP-capable idle shell loads only this registrar.
  {
    file: "lens-webmcp.js",
    kind: "module",
    marker: "lens_read_screen",
    scope: "shell",
    budget: { role: "idle WebMCP registrar", gzipKiB: 5, brotliKiB: 4 },
    load: [IMPORT],
    loadedBy: ["public/lens-boot.js"],
  },
  // The full Lens application. The bootstrap imports it, so the bootstrap's
  // immutable URL covers the complete lazy chain.
  {
    file: "lens.js",
    kind: "module",
    marker: "replaceState",
    scope: "shell",
    budget: { role: "post-intent Lens application", gzipKiB: 24, brotliKiB: 21 },
    load: [IMPORT],
    loadedBy: ["public/lens-boot.js"],
  },
  {
    file: "tooltip.js",
    kind: "module",
    marker: "function start",
    scope: "shell",
    budget: { role: "optional hover island", gzipKiB: 6, brotliKiB: 5 },
    load: [IMPORT],
    loadedBy: ["public/index.html"],
  },
  // The shell's own tooltips, imported by nav.js on the first hover with a tip.
  { file: "infotip.js", kind: "module", marker: "axp-infotip", scope: "shell", budget: "unbudgeted", load: [IMPORT], loadedBy: ["public/nav.js"] },
  // Page-scoped since 2026-09-30: each was a plain URL every visit revalidated.
  // /garage/round-trip's parser: the inverse of tools/lib/html-to-md.ts. The
  // page imports it RELATIVELY, and the contract suite imports the source to
  // hold every twin to the round trip. The marker is its export name.
  {
    file: "garage/md-to-html.js",
    kind: "module",
    marker: "mdToHtml",
    scope: "page",
    budget: "unbudgeted",
    load: [{ via: "import", also: ["./md-to-html.js"] }],
    loadedBy: ["public/garage/round-trip.html"],
  },
  // The AV2 decoder, run as a module Worker by /garage/av2 and, since
  // 2026-10-14, by /pixel-peeper for its AV2 tiles. Each page names it in
  // `new Worker(...)`, so that call is the pattern; the prose's <code> mention
  // of the path has no `new Worker(` before it and stays plain. Its WASM is a
  // content-addressed file in public/garage/av2, outside the registry, because
  // the /a/ route only answers js, css, svg, json and dict.
  {
    file: "garage/av2-decode.js",
    kind: "module",
    marker: "av2_decode",
    base: "av2-decode",
    scope: "page",
    budget: "unbudgeted",
    load: [{ via: "after", prefix: "new Worker\\(\\s*" }],
    loadedBy: ["public/garage/av2.html", "public/pixel-peeper/index.html"],
  },
  // The /dotfiles checklist, an ES module (tools/gen-dotfiles.ts imports its
  // renderer to write the committed macos.sh).
  {
    file: "dotfiles.js",
    kind: "module",
    marker: "dotfiles-data",
    scope: "page",
    budget: "unbudgeted",
    load: [FROM, IMPORT],
    loadedBy: ["public/dotfiles/index.html"],
  },
  // The one DATA file, fetched before /pixel-peeper can draw a trial. It stays
  // off the dictionary path (DICTIONARY_TYPES in lib/assets.ts says why).
  {
    file: "pixel-peeper/manifest.json",
    kind: "static",
    base: "pixel-peeper-manifest",
    scope: "page",
    budget: "unbudgeted",
    load: [{ via: "fetch" }],
    loadedBy: ["public/pixel-peeper/index.html"],
  },

  // Loaded by ATTRIBUTE from markup. cal/src/templates.ts is a witness for nav
  // and luna because a /coffee page left on the plain URL keeps working and
  // only loses the immutable cache, which nothing else would notice.
  {
    file: "nav.js",
    kind: "module",
    marker: "axp-histnav",
    scope: "shell",
    budget: { role: "shared deferred shell", gzipKiB: 20, brotliKiB: 18 },
    load: [{ via: "attr", attr: "src" }],
    loadedBy: ["public/index.html", "cal/src/templates.ts"],
  },
  {
    file: "luna.css",
    kind: "style",
    scope: "shell",
    budget: { role: "shared render-blocking CSS", gzipKiB: 12, brotliKiB: 10 },
    load: [{ via: "attr", attr: "href" }],
    loadedBy: ["public/index.html", "cal/src/templates.ts"],
  },
  // The server-rendered idle Lens shell emits only this interaction bootstrap.
  {
    file: "lens-boot.js",
    kind: "module",
    marker: "requestSubmit",
    scope: "shell",
    budget: { role: "idle Lens bootstrap", gzipKiB: 1, brotliKiB: 1 },
    load: [{ via: "attr", attr: "src" }],
    loadedBy: ["src/worker/lens.ts"],
  },
  // The desktop icon sprite. Every ref carries a #fragment
  // (src="/icons.svg#pin-garage"); src= because the refs are <img> against
  // <view>s (the WebKit note in gen-desktop-partial.ts).
  {
    file: "icons.svg",
    kind: "static",
    scope: "shell",
    budget: "unbudgeted",
    load: [{ via: "attr", attr: "src", fragment: true }],
    loadedBy: ["src/worker/lib/desktop.ts"],
  },
  // The /serendipity event list's island, emitted by the Worker's page shell.
  // Page-scoped since it joined /a/ on 2026-10-02.
  {
    file: "serendipity.js",
    kind: "module",
    marker: "data-event-time",
    scope: "page",
    budget: "unbudgeted",
    load: [{ via: "attr", attr: "src" }],
    loadedBy: ["serendipity/serendipity.ts"],
  },
  {
    file: "quiz.js",
    kind: "module",
    marker: "luq-data",
    scope: "shell",
    budget: { role: "understanding-check island", gzipKiB: 6, brotliKiB: 5 },
    load: [{ via: "attr", attr: "src" }],
    loadedBy: ["public/garage/encoding.html"],
  },
  {
    file: "notepad.js",
    kind: "module",
    marker: "np-window",
    scope: "shell",
    budget: { role: "writing-only island", gzipKiB: 4, brotliKiB: 3.5 },
    load: [{ via: "attr", attr: "src" }],
    loadedBy: ["src/worker/writing.ts"],
  },
  // The /photos View menu: Filmstrip and Details over the contact sheet.
  {
    file: "photos-view.js",
    kind: "module",
    marker: "ph-menubar",
    scope: "page",
    // 3.4 KiB gzip and 3.1 KiB brotli q11 on 2026-11-07.
    budget: { role: "photos-only island", gzipKiB: 4, brotliKiB: 3.5 },
    load: [{ via: "attr", attr: "src" }],
    loadedBy: ["public/photos.html"],
  },
  // /whoareyou's Edge Trace and Registry record, read by the visitor's browser.
  // Inline, it cost the page its inlined CSS (2026-12-18; the module header has
  // the numbers).
  {
    file: "whoareyou.js",
    kind: "module",
    marker: "rdap-grid",
    scope: "page",
    budget: { role: "whoareyou trace and registry island", gzipKiB: 2, brotliKiB: 2 },
    load: [FROM],
    loadedBy: ["public/whoareyou.html"],
  },
  // Shared LWE structure, a separate warm-cache object.
  {
    file: "lwe-base.css",
    kind: "style",
    scope: "shell",
    budget: { role: "LWE render-blocking CSS", gzipKiB: 2, brotliKiB: 2 },
    load: [{ via: "attr", attr: "href" }],
    loadedBy: ["public/lwe/vigenere.html"],
  },
  // The prose kit: article typography for every Garage page, linked before a
  // page's own <style>. Page-scoped, so its custom-property uses cannot
  // re-rank luna.css's short names (gotcha 35).
  { file: "prose.css", kind: "style", scope: "page", budget: "unbudgeted", load: [{ via: "attr", attr: "href" }], loadedBy: ["public/garage/wire.html"] },
  // The LWE pages' ask widget, on 12 pages. Minified since 2026-09-16 (4,305 B
  // at the edge's q4 against 2,833 with a q11 twin); /lwe/ask.js stays served.
  {
    file: "lwe/ask.js",
    kind: "module",
    marker: "lwe-q",
    base: "ask",
    scope: "page",
    budget: "unbudgeted",
    load: [{ via: "attr", attr: "src" }],
    loadedBy: ["public/lwe/vigenere.html"],
  },
];

const extOf = (file: string): string => file.slice(file.lastIndexOf(".") + 1);
const stemOf = (file: string): string => file.slice(file.lastIndexOf("/") + 1, file.lastIndexOf("."));

export const assetBase = (a: ClientAsset): string => a.base ?? stemOf(a.file);
export const assetExt = (a: ClientAsset): string => extOf(a.file);
// The staged path the mangler and the edges use, relative to the staged root.
export const stagedPath = (a: ClientAsset): string => `public/${a.file}`;
// The readable twin's served path: nav.js -> nav.src.js, luna.css -> luna.src.css.
export const twinOf = (a: ClientAsset): string | null => (a.kind === "static" ? null : a.file.replace(/\.(js|css)$/, ".src.$1"));

const isScript = (a: ClientAsset): boolean => a.kind === "script" || a.kind === "module";

// ── projections ──────────────────────────────────────────────────────────────

export const clientSourceFile = (file: string): string => `src/client/${file.replace(/\.js$/, ".ts")}`;

export type ScriptRow = { file: string; twin: string; marker: string; module: boolean };

// Step 3's rows: every client script, its twin's served path, its marker.
export const minifiedScripts = (assets: readonly ClientAsset[] = CLIENT_ASSETS): ScriptRow[] =>
  assets.filter(isScript).map((a) => ({ file: a.file, twin: `/${twinOf(a)}`, marker: a.marker ?? "", module: a.kind === "module" }));

// Step 4's rows: every stylesheet the build minifies.
export const minifiedStyles = (assets: readonly ClientAsset[] = CLIENT_ASSETS): string[] => assets.filter((a) => a.kind === "style").map((a) => a.file);

// Every staged file step 6 hashes into /a/.
export const contentHashedFiles = (assets: readonly ClientAsset[] = CLIENT_ASSETS): Set<string> => new Set(assets.map(stagedPath));

// The part of it step 5c ranks as the shell. The hasher and the mangler read
// one registry, so an asset cannot join /a/ without being placed in a tier.
export const shellRankedFiles = (assets: readonly ClientAsset[] = CLIENT_ASSETS): Set<string> =>
  new Set(assets.filter((a) => a.scope === "shell").map(stagedPath));

// perf-budget: the assets with an envelope, and the declared gap.
export const budgetedAssets = (assets: readonly ClientAsset[] = CLIENT_ASSETS): Array<{ file: string; envelope: Envelope }> =>
  assets.flatMap((a) => (a.budget === "unbudgeted" ? [] : [{ file: a.file, envelope: a.budget }]));
// Minified assets nobody has typed an envelope for. A static asset has no
// minified form to budget, so it is not part of the gap.
export const unbudgetedAssets = (assets: readonly ClientAsset[] = CLIENT_ASSETS): string[] =>
  assets.filter((a) => a.budget === "unbudgeted" && a.kind !== "static").map((a) => a.file);
// Where step 3 leaves a script's type-erased source, the minifier's input, for
// bun run minify:pick and the tests that replay a pick. It sits outside
// .build/public because nothing serves it: a script's readable twin is its .ts
// file, which the Worker redirects to on GitHub (src/worker/lib/repo-twins.ts).
// The build's whole-tree passes (the custom-property mangler, the class-name
// census) skip this directory, because rewriting it would change the bytes a
// pick's freshness digest is checked against.
export const MINIFY_INPUT_DIR = "minify-input";
export const minifyInput = (file: string): string => `.build/${MINIFY_INPUT_DIR}/${file}`;

// The route oracle: each script's readable twin answers with the redirect to its
// .ts file. The Location names the deployed commit, so the Worker's contract test
// (contract-repo-twins-are-the-files-the-build-stopped-shipping) holds the URL.
export const twinOracleRows = (assets: readonly ClientAsset[] = CLIENT_ASSETS): Array<{ path: string; status: number }> =>
  minifiedScripts(assets).map((r) => ({ path: r.twin, status: 302 }));

// ── checks ───────────────────────────────────────────────────────────────────

// EVERY client script is registered, or is sw.js (a ~15-line unregister stub,
// shipped readable and verbatim since v136). A file missing from the registry
// ships unminified with no twin and, the sharper half, no MARKER (measured
// 2026-09-15: `propertyWriteSideEffects: false` minified six /lens islands to
// 0 bytes, and "lost the LensBrowser marker" is what stopped it). Takes the
// recursive listing of src/client; returns one problem per line, empty if none.
export function clientScriptProblems(srcClientFiles: readonly string[], assets: readonly ClientAsset[] = CLIENT_ASSETS): string[] {
  const rows = new Map(minifiedScripts(assets).map((r) => [clientSourceFile(r.file).slice("src/client/".length), r.marker]));
  const problems: string[] = [];
  const missing = srcClientFiles.filter((f) => /\.(?:js|ts)$/.test(f) && !f.endsWith(".d.ts") && f !== "sw.ts" && !inTestsDir(f) && !rows.has(f));
  if (missing.length)
    problems.push(`${missing.join(", ")} in src/client but not in the client asset registry, so it would ship unminified with no twin and no marker tripwire`);
  const unmarked = [...rows].filter(([, marker]) => !marker).map(([file]) => file);
  if (unmarked.length) problems.push(`${unmarked.join(", ")} carries no marker, so a minifier deleting it would pass the build`);
  return problems;
}

// What must hold of the declarations themselves, before anything is hashed.
export function registryProblems(assets: readonly ClientAsset[] = CLIENT_ASSETS): string[] {
  const problems: string[] = [];
  const files = new Set<string>();
  const names = new Map<string, string>();
  for (const a of assets) {
    if (files.has(a.file)) problems.push(`${a.file} is declared twice`);
    files.add(a.file);
    // roll-shell-dictionary and dcz:check read /a/ names as [\w-]+.
    if (!/^[\w-]+$/.test(assetBase(a))) problems.push(`${a.file}: /a/ base "${assetBase(a)}" must match [\\w-]+ (declare a flat \`base\`)`);
    const name = `${assetBase(a)}.${assetExt(a)}`;
    const clash = names.get(name);
    if (clash) problems.push(`${a.file} and ${clash} would both hash to /a/${assetBase(a)}.<hash8>.${assetExt(a)}`);
    names.set(name, a.file);
    if (!a.load.length) problems.push(`${a.file} declares no loader, so nothing would be repointed to its /a/ URL`);
    if (!a.loadedBy.length) problems.push(`${a.file} declares no loadedBy witness, so a rewrite that matched nothing would pass`);
  }
  return problems;
}

// The order step 6 hashes in: leaves first, derived from the loadedBy edges. An
// asset is hashed only after every asset it LOADS has been hashed and written
// into it, so each /a/ URL names the final bytes of its whole subtree. Among
// assets that are ready together the declared order breaks the tie, which
// cannot change a byte: two assets with no path between them never rewrite
// each other.
export function hashOrder(assets: readonly ClientAsset[] = CLIENT_ASSETS): ClientAsset[] {
  const byStaged = new Map(assets.map((a) => [stagedPath(a), a]));
  // waitsFor: dependent -> the assets it loads, which must be hashed first.
  const waitsFor = new Map<ClientAsset, Set<ClientAsset>>(assets.map((a) => [a, new Set()]));
  for (const dep of assets) {
    for (const path of dep.loadedBy) {
      const dependent = byStaged.get(path);
      if (!dependent) continue;
      const waits = waitsFor.get(dependent);
      if (waits === undefined) throw new Error(`hashOrder: ${stagedPath(dependent)} has no waitsFor entry`);
      waits.add(dep);
    }
  }
  const order: ClientAsset[] = [];
  const done = new Set<ClientAsset>();
  while (order.length < assets.length) {
    const next = assets.find((a) => !done.has(a) && [...(waitsFor.get(a) ?? [])].every((d) => done.has(d)));
    if (!next) {
      const stuck = assets.filter((a) => !done.has(a)).map((a) => a.file);
      throw new Error(`client assets: a dependency cycle among ${stuck.join(", ")}; a content hash cannot name bytes that contain it`);
    }
    order.push(next);
    done.add(next);
  }
  return order;
}

const QUOTE = "([\"'`])";

// The literals at least one of which every loaderRewrites() pattern for this
// loader contains verbatim: the asset's path, and for an import() its `also`
// specifiers. A file holding none of them cannot match, so hashClientAssets
// skips it before running a pattern. Keep the two functions together; a new
// loader shape whose pattern can match without one of these must widen this.
export function loaderNeedles(a: ClientAsset, loader: Loader): string[] {
  return (loader.via === "import" || loader.via === "after") && loader.also?.length ? [`/${a.file}`, ...loader.also] : [`/${a.file}`];
}

// The rewrites that point one loader shape at `to`, as [pattern, replacement].
export function loaderRewrites(a: ClientAsset, loader: Loader, to: string): Array<[RegExp, string]> {
  const path = `/${a.file}`;
  switch (loader.via) {
    case "attr": {
      // One pattern for quoted "x" AND backslash-escaped \"x\" (a Worker module
      // building markup in an escaped string), a second for the HTML minifier's
      // unquoted form.
      const frag = loader.fragment ? "(#[\\w-]+)" : "";
      return [
        [new RegExp(`\\b${loader.attr}=(\\\\?")${RegExp.escape(path)}${frag}\\1`, "g"), `${loader.attr}=$1${to}${loader.fragment ? "$2" : ""}$1`],
        [new RegExp(`\\b${loader.attr}=${RegExp.escape(path)}${frag}(?=[\\s/>])`, "g"), `${loader.attr}=${to}${loader.fragment ? "$1" : ""}`],
      ];
    }
    case "import": {
      const spec = loader.also?.length ? `(?:${[path, ...loader.also].map(RegExp.escape).join("|")})` : RegExp.escape(path);
      return [[new RegExp(`import\\(${QUOTE}${spec}${RegExp.escape(loader.query ?? "")}\\1\\)`, "g"), `import($1${to}$1)`]];
    }
    case "string":
      return [[new RegExp(`${QUOTE}${RegExp.escape(path)}${RegExp.escape(loader.query)}\\1`, "g"), `$1${to}$1`]];
    case "fetch":
      return [[new RegExp(`fetch\\(${QUOTE}${RegExp.escape(path)}\\1\\)`, "g"), `fetch($1${to}$1)`]];
    case "after": {
      const spec = loader.also?.length ? `(?:${[path, ...loader.also].map(RegExp.escape).join("|")})` : RegExp.escape(path);
      return [[new RegExp(`(${loader.prefix})${QUOTE}${spec}\\2`, "g"), `$1$2${to}$2`]];
    }
  }
}
