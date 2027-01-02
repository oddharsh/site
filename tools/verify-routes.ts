#!/usr/bin/env node
// verify-routes.ts — the route oracle for aadhar.sh.
//
// Curls every known route and asserts status + content-type (+ a body marker
// where it's cheap and stable). If a route's status or content-type drifts,
// something broke routing.
//
//   bun tools/verify-routes.ts https://aadhar.sh       # production
//   bun tools/verify-routes.ts http://localhost:8788   # a local Worker
//
// The address is required. It defaulted to production until 2026-12-27, when a
// run that left it out sent aadhar.sh all 449 requests.
//
// Exit code is non-zero if any non-flaky route fails its assertion, so it can
// gate a deploy. It writes nothing: the assertions live in ROUTES.
//
// Cache-busted per request so we measure the deployment, not the edge cache.
//
// tools/check-routes-workerd.ts points this same file at a Worker booted in
// bare workerd, which is how the oracle runs BEFORE a merge instead of only
// after a deploy. A local base drops the rows tagged `remote` (see below);
// everything else is asserted identically. tools/check-routes-preview.ts runs
// only those rows, against a branch's preview URL.

import { readFileSync, statSync, writeFileSync } from "node:fs";
import { agentRepresentation, agentSurfaces, needsBuiltTwin } from "./lib/agent-representation.ts";
import { twinOracleRows } from "./lib/client-assets.ts";
import { pagesLoadingWebmcp } from "./lib/webmcp-pages.ts";
import { ORIGIN_TRIALS } from "../src/worker/lib/security.ts";

// Every path lookup below is relative to the REPO ROOT, not to this file.
const ROOT = new URL("../", import.meta.url);

const address = process.argv[2];
if (!address) {
  console.error("verify-routes: name the address to check: http://localhost:8788 for a local Worker, https://aadhar.sh for production");
  process.exit(2);
}
const base = address.replace(/\/$/, "");

// No request may hang the sweep. An unbounded probe is survivable against the
// edge but not against a local Worker holding a socket open on a binding it
// cannot reach (the BROWSER one does exactly that).
const TIMEOUT_MS = Number(process.env.VERIFY_TIMEOUT_MS || 20000);

// Build-output assertions (minified shells + luna.css + the .src twins) only hold
// against a real deploy. Local `bun run dev` serves the readable public/ tree
// (unminified, no .src twins), so those checks are gated to non-localhost bases.
// VERIFY_BUILT=1 forces them back on for a local base pointed at .build/public,
// which is what check-routes-workerd.ts does: there the built tree IS the tree
// under test, so the "deploy bypassed build.ts" tripwire can fire pre-merge.
const isLocal = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])/.test(base);
const isProd = !isLocal;
const builtOutput = isProd || process.env.VERIFY_BUILT === "1";

// A row's `readable` names the repo source its response is minified from. The
// response must come in at most this fraction of that file's size, read at
// check time, so a deploy that served the source itself (ratio 1.0) fails.
// It replaced fixed byte caps on 2026-10-17. A cap has to sit between two sizes
// that both move, and nav.js's did not. Its readable source was 102,009 B when
// the 65,000 cap was set (2026-08-11) and 49,704 B a week later, once its
// islands split out; it measured 61,284 B on 2026-10-17. A bypass passed the
// size check all that time, leaving only the banner marker. A ratio holds the gap
// by construction. The loosest row measured 0.60 (nav-tips.js), so 0.8 leaves
// room for the minifier to do worse. A manual run against production from a
// checkout whose sources have drifted from the deployed ones moves the ratio
// too; real budgets live in perf-budget.ts.
const MINIFIED_MAX_RATIO = 0.8;

// Build step 5e shortens class names and writes its map to .build/class-names.json (gotcha 113).
// A marker that is a class name is looked for under the name the build ships,
// from the map of the tree this checkout built; with no built tree it stays as
// written. A readable .src twin keeps the authored names.
const CLASS_NAMES: Record<string, string> = (() => {
  try {
    return JSON.parse(readFileSync(new URL("../.build/class-names.json", import.meta.url), "utf8"));
  } catch {
    return {};
  }
})();
const servedMarker = (path: string, marker: string): string => (path.includes(".src.") ? marker : (CLASS_NAMES[marker] ?? marker));

// The `remote` rows run against any non-local base, a preview URL included,
// since a preview version runs production's bindings and secrets.
// VERIFY_REMOTE_ONLY=1 runs those rows and nothing else, less the writesOnGet
// ones; `bun run routes:check:remote` sets it for a preview URL, because
// routes:check already asserts every other row before the merge.
const remoteRows = isProd;
const remoteOnly = process.env.VERIFY_REMOTE_ONLY === "1";
if (remoteOnly && !remoteRows) {
  console.error("verify-routes: VERIFY_REMOTE_ONLY needs a deployed base; a local Worker has no production bindings.");
  process.exit(2);
}

// Real identifiers that exist in the repo (see src/content/writing/posts.json +
// public/images/).
const SLUG = "in-flux";
const THUMB = "L1000069_3-400.avif"; // legacy thumb shape (now a 301 into /i/)
const META = "L1000069_3"; // /images/meta/<stem>.json
const FULL = "L1000069_3.jxl"; // /images/full/<key>, a lossless JPEG XL original
const FULL_JPEG = "L1000069_3.jpg"; // the JPEG it replaced, which 301s to it

// the content-addressed twin of META's main avif, read from the same
// hashes.json the worker bakes manifests from, so this row tracks re-encodes.
let HASHED = null;
try {
  const hashes = JSON.parse(readFileSync(new URL("./public/images/hashes.json", ROOT), "utf8"));
  if (hashes[META] && hashes[META].a) HASHED = `/i/${META}.${hashes[META].a}.avif`;
} catch {
  // No hashes.json in this checkout: HASHED stays null and its route row is skipped.
}

// status: a number, or an array of acceptable numbers.
// ct: a content-type prefix the response must start with (skipped for redirects).
//     may be an array of acceptable prefixes (e.g. Pages says application/javascript,
//     Workers-assets says text/javascript for the same .js file — both are valid).
// marker: a substring that must appear in the body (text routes only).
// location: the path a redirect's Location must name, query aside (the probe
//     adds a cache-buster). Status alone passes a redirect to the wrong place.
// originTrial: true = the Origin-Trial header carries every token in ORIGIN_TRIALS
//     (src/worker/lib/security.ts); false = the response carries no such header.
// cors: the exact Access-Control-Allow-Origin the response must carry. For a
//     document whose spec requires it: a missing header fails no other column.
// flaky: true = record the result but never fail the run (external/rate-limited).
// remote: true = skipped entirely against a local base. Reserve this for rows
//     whose assertion depends on something a local Worker structurally cannot
//     have: production R2/KV/D1 CONTENT, a secret, or a third-party host. A row
//     that merely serves a fallback locally is NOT remote — that fallback is
//     worth asserting, and losing the row would be losing coverage.
// writesOnGet: true = a GET here writes production state or spends a production
//     budget (the lens KV cache, Browser Run minutes). The remote-only run
//     targets a preview of an unmerged commit, which shares production's
//     bindings, so it skips these rows: preview.ts guards only listed paths.
const ROUTES = [
  // A signed directory requires the production secret. Local contract tests
  // exercise GET/HEAD proofs, key mismatch, and the missing-key 503 with fixtures.
  {
    path: "/.well-known/http-message-signatures-directory",
    status: 200,
    ct: "application/http-message-signatures-directory+json",
    marker: '"keys"',
    remote: true,
  },
  // From the repo since 2026-10-17. Production answers from Cloudflare's
  // Security Center until that copy is deleted; infra.json's
  // security-txt-from-repo watches the edge, this row watches the file.
  { path: "/.well-known/security.txt", status: 200, ct: "text/plain", marker: "Policy: https://aadhar.sh/contact#security" },
  { path: "/", status: 200, ct: "text/html", marker: "Aadharsh" },
  // The homepage's two per-visit halves are islands (lib/island.ts). These rows
  // pin both mounts in the served document, and the fragment rows pin what
  // fills them (/rn/tracks.html sits with the other /rn rows).
  { path: "/", status: 200, ct: "text/html", marker: "data-island=/photos/grid.html", fullPage: true },
  { path: "/", status: 200, ct: "text/html", marker: "data-island=/rn/tracks.html", fullPage: true },
  { path: "/photos/grid.html", status: 200, ct: "text/html", marker: "/images/full/", fragment: true },
  // The front door answers agents in Markdown at its own URL. Two checks cover that
  // and they are not redundant: this row exercises the worker's own negotiation,
  // while infra.json's markdown-for-agents-off reads production and so covers
  // whether anything ANSWERS IN FRONT of the worker. #195 was entirely the second
  // kind — the negotiation was correct throughout — and neither check alone can
  // tell the two apart.
  { path: "/", status: 200, ct: "text/markdown", headers: { accept: "text/markdown" } },
  // The TIE, end to end. Both types arrive at q=1 with nothing in the header to
  // separate them, and this is the exact string Claude Code, Copilot CLI and
  // Microsoft Copilot send. It answered text/html until 2026-08-27, on an origin
  // that passed every Markdown conformance check on the public list, which is
  // the gap /lens/markdown exists to make visible.
  { path: "/garage/horizon", status: 200, ct: "text/markdown", headers: { accept: "text/markdown, text/html, */*" } },
  // The control that must never flip with it. A browser names no text/markdown
  // at all, so the same path on the same build still answers HTML.
  { path: "/garage/horizon", status: 200, ct: "text/html", headers: { accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8" } },
  // An explicit refusal is still a refusal, and order never overrides a q-value.
  { path: "/garage/horizon", status: 200, ct: "text/html", headers: { accept: "text/html, text/markdown;q=0" } },
  { path: "/garage/horizon", status: 200, ct: "text/html", headers: { accept: "text/markdown;q=0, */*;q=1" } },
  { path: "/garage/horizon", status: 200, ct: "text/html", headers: { accept: "text/markdown;q=0.2, text/html;q=0.8, */*;q=1" } },
  // og:video (lib/og-video.ts): the two fetchers that play a clip get one in
  // the codec each decodes, and the clip answers Range, which the asset layer
  // ignores (gotcha 83). The person row is the control: same path, no rewrite.
  {
    path: "/garage/encoding",
    status: 200,
    ct: "text/html",
    headers: { "user-agent": "Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)" },
    marker: "/og/video/garage-encoding.av1.webm",
  },
  {
    path: "/garage/encoding",
    status: 200,
    ct: "text/html",
    headers: {
      "user-agent":
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_11_1) AppleWebKit/601.2.4 (KHTML, like Gecko) Version/9.0.1 Safari/601.2.4 facebookexternalhit/1.1 Facebot Twitterbot/1.0",
    },
    marker: "/og/video/garage-encoding.hevc.mp4",
  },
  // `/` takes a different handler (routeHomepage) and, in production, Workers
  // Cache in front of it, which this local harness never engages because its
  // host isn't canonical. The cache bail is the contract test's to check.
  {
    path: "/",
    status: 200,
    ct: "text/html",
    headers: { "user-agent": "Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)" },
    marker: "/og/video/home.av1.webm",
  },
  {
    path: "/",
    status: 200,
    ct: "text/html",
    headers: {
      "user-agent":
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_11_1) AppleWebKit/601.2.4 (KHTML, like Gecko) Version/9.0.1 Safari/601.2.4 facebookexternalhit/1.1 Facebot Twitterbot/1.0",
    },
    marker: "/og/video/home.hevc.mp4",
  },
  { path: "/og/video/home.hevc.mp4", status: 206, ct: "video/mp4", headers: { range: "bytes=0-99" } },
  { path: "/og/video/garage-encoding.hevc.mp4", status: 206, ct: "video/mp4", headers: { range: "bytes=0-99" } },
  { path: "/og/video/garage-encoding.av1.webm", status: 200, ct: "video/webm" },
  { path: "/index.html", status: 301 },
  { path: "/favicon.ico", status: 200, ct: "image/svg+xml" },
  // ?peek=1 so the oracle never advances the visitor count
  { path: "/hit?peek=1", status: 200, ct: "image/svg+xml", marker: "<svg" },
  { path: "/.well-known/api-catalog", status: 200, ct: "application/linkset+json" },
  { path: "/.well-known/agent-card.json", status: 200, ct: "application/json", marker: "discovery-only" },
  // The ARD manifest, at the spec's path; its predecessor's 301s here. `cors` is the
  // load-bearing assertion: a manifest served without Access-Control-Allow-Origin
  // returns the right body with the right type, and a registry fetching from a
  // browser context still cannot read it, so every other column reads as a pass.
  { path: "/.well-known/ard.json", status: 200, ct: "application/json", marker: "urn:air:aadhar.sh:mcp:site", cors: "*" },
  { path: "/.well-known/ai-catalog.json", status: 301 },
  { path: "/.well-known/mcp.json", status: 301 },
  // The TDMRep file (W3C CG Final Report), which says text and data mining is
  // allowed site-wide. The marker is the reservation key, and `cors` holds for
  // the same reason as the ARD rows: a browser-side checker must read it.
  { path: "/.well-known/tdmrep.json", status: 200, ct: "application/json", marker: '"tdm-reservation"', cors: "*" },
  // A built document since 2026-09-25 (lib/island.ts): the marker is the island
  // mount, and the row after the JSON is the fragment that fills it.
  { path: "/whoareyou", status: 200, ct: "text/html", marker: "data-island=/whoareyou/values.html", fullPage: true },
  { path: "/whoareyou.json", status: 200, ct: "application/json" },
  { path: "/whoareyou/values.html", status: 200, ct: "text/html", marker: "Cloudflare colo", fragment: true },
  { path: "/whoareyou", status: 200, ct: "text/markdown", headers: { accept: "text/markdown" }, marker: "System Properties" },
  // A built document since 2026-09-16, so the marker is the placeholder its
  // inline script fills, and the row beside it is the endpoint that fills it.
  { path: "/security", status: 200, ct: "text/html", marker: "data-sc=colo", fullPage: true },
  { path: "/security.json", status: 200, ct: "application/json", marker: '"httpProtocol"' },
  // /security is static prose about the headers, so it earns a hand twin
  // (src/content/md/security.md). Both halves asserted for the same reason the
  // generated ones below are: the .md URL proves the build staged it, the
  // negotiated form proves routeSecurity reaches it.
  { path: "/security.md", status: 200, ct: "text/markdown", marker: "Security Center" },
  { path: "/security", status: 200, ct: "text/markdown", headers: { accept: "text/markdown" }, marker: "http-message-signatures-directory" },
  // A built document since 2026-09-29. A local Worker holds no signing key, so
  // the island answers the can't-reach-Curius panel; the footer rides in it.
  { path: "/reading", status: 200, ct: "text/html", marker: "data-island=/reading/list.html", fullPage: true },
  { path: "/reading/list.html", status: 200, ct: "text/html", marker: "fetched by", fragment: true },
  { path: "/updates", status: 200, ct: "text/html" },
  // The twins the generated tier earned. Both halves are asserted because they
  // fail independently: the .md URL proves the build staged a twin at all, and the
  // negotiated form proves serveStaticPage found it at the page's own URL. These
  // pages carried `flags.agents: true` while answering HTML to both.
  { path: "/updates.md", status: 200, ct: "text/markdown", marker: "Recently installed" },
  { path: "/restore.md", status: 200, ct: "text/markdown", marker: "Restore point" },
  { path: "/photos.md", status: 200, ct: "text/markdown" },
  // The four Worker-rendered surfaces that advertised flags.agents while serving
  // no twin at all, found 2026-08-12 by probing the twin per route rather than
  // trusting the site-wide count. Each marker is a load-bearing sentence rather
  // than a title, so a twin that degrades into a stub fails here.
  { path: "/writing.md", status: 200, ct: "text/markdown", marker: "plain text file" },
  { path: "/lens.md", status: 200, ct: "text/markdown", marker: "Execution checks stay neutral" },
  { path: "/coffee.md", status: 200, ct: "text/markdown", marker: "Booking fails closed" },
  // A built document since 2026-09-30, its open slots an island cal renders. A
  // local Worker holds no ICAL_URL, so every working-hours slot reads as free
  // and the fragment always carries a day. /coffee/pick is the no-script page
  // with the same list inline.
  { path: "/coffee", status: 200, ct: "text/html", marker: "data-island=/coffee/slots.html", fullPage: true },
  { path: "/coffee/", status: 301, location: "/coffee" }, // the slashed-path rule beats cal's root as a duplicate 200
  { path: "/coffee/slots.html", status: 200, ct: "text/html", marker: "xp-day-label", fragment: true },
  { path: "/coffee/pick", status: 200, ct: "text/html", marker: 'id="bookform"' },
  { path: "/around.md", status: 200, ct: "text/markdown", marker: "Nothing here is an endorsement" },
  { path: "/updates", status: 200, ct: "text/markdown", headers: { accept: "text/markdown" } },
  { path: "/restore", status: 200, ct: "text/markdown", headers: { accept: "text/markdown" } },
  { path: "/updates.json", status: 200, ct: "application/json" },
  // /garage/dyno renders from a series fetched off the machine-owned `perf-history`
  // branch. The local harness has no KV and GitHub is unreachable from it, so
  // these rows assert the DEGRADED path on purpose: the seeded baseline history
  // is bundled, so the page must still render a chart with the fetch failing.
  // A built document since 2026-09-25 (lib/island.ts): the marker is the island
  // mount, the row after it the fragment that fills it, and the Markdown row
  // pins the negotiation the exact route skipped until then.
  { path: "/garage/dyno", status: 200, ct: "text/html", marker: "data-island=/garage/dyno/pulls.html", fullPage: true },
  { path: "/garage/dyno/pulls.html", status: 200, ct: "text/html", marker: "Recent pulls", fragment: true },
  { path: "/garage/dyno", status: 200, ct: "text/markdown", headers: { accept: "text/markdown" }, marker: "tracks the Worker bundle" },
  { path: "/garage/dyno.json", status: 200, ct: "application/json" },
  // The old names, kept because `agents: true` published them and the well-known
  // cards carrying that projection are cached 30 days. Each is an exact route in
  // routes.ts that 301s to its /garage/dyno name, so neither may fall through to
  // the asset layer.
  { path: "/perf", status: 301 },
  { path: "/perf.json", status: 301 },
  { path: "/restore", status: 200, ct: "text/html" },
  { path: "/lens", status: 200, ct: "text/html", marker: "The Other Web", fullPage: true },
  { path: "/lens/", status: 301, location: "/lens" }, // slashless canonical: the slashed-path rule 301s to /lens
  { path: "/lens-boot.js", status: 200, ct: ["text/javascript", "application/javascript"], marker: "requestSubmit" },
  { path: "/lens-webmcp.js", status: 200, ct: ["text/javascript", "application/javascript"], marker: "lens_read_screen" },
  { path: "/lens.js", status: 200, ct: ["text/javascript", "application/javascript"], marker: "replaceState" },
  { path: "/lens-browser.js", status: 200, ct: ["text/javascript", "application/javascript"], marker: "LensBrowser" },
  // `readable` is the minification tripwire (see MINIFIED_MAX_RATIO): 43,643 B
  // served against a 99,322 B source on 2026-10-17.
  { path: "/luna.css", status: 200, ct: "text/css", marker: "axp-desktop", readable: builtOutput ? "src/styles/luna.css" : undefined },
  // the retired SW's unregister stub: must keep serving 200 for a year+
  { path: "/sw.js", status: 200, ct: ["text/javascript", "application/javascript"], marker: "unregister" },
  // build-output oracle (prod only, since dev serves the readable public/ tree):
  // a deploy that skipped build.ts ships each shell script as its readable
  // source with no banner and 404s every .src twin. The banner marker and the
  // `readable` size check are two independent tripwires for that bypass.
  // Measured 2026-10-17, served (minified) against readable source, in bytes:
  //   nav.js 19,106 / 61,284   nav-run.js 16,573 / 33,459   nav-tray.js 6,239 / 11,135
  //   nav-pipes.js 10,266 / 22,560   nav-tips.js 6,718 / 11,251   tooltip.js 7,001 / 26,824
  ...(builtOutput
    ? [
        { path: "/nav.js", status: 200, ct: ["text/javascript", "application/javascript"], marker: "minified at deploy", readable: "src/client/nav.ts" },
        {
          path: "/nav-run.js",
          status: 200,
          ct: ["text/javascript", "application/javascript"],
          marker: "minified at deploy",
          readable: "src/client/nav-run.ts",
        },
        {
          path: "/nav-tray.js",
          status: 200,
          ct: ["text/javascript", "application/javascript"],
          marker: "minified at deploy",
          readable: "src/client/nav-tray.ts",
        },
        {
          path: "/nav-pipes.js",
          status: 200,
          ct: ["text/javascript", "application/javascript"],
          marker: "minified at deploy",
          readable: "src/client/nav-pipes.ts",
        },
        {
          path: "/nav-tips.js",
          status: 200,
          ct: ["text/javascript", "application/javascript"],
          marker: "minified at deploy",
          readable: "src/client/nav-tips.ts",
        },
        {
          path: "/nav-sound.js",
          status: 200,
          ct: ["text/javascript", "application/javascript"],
          marker: "minified at deploy",
          readable: "src/client/nav-sound.ts",
        },
        {
          path: "/tooltip.js",
          status: 200,
          ct: ["text/javascript", "application/javascript"],
          marker: "minified at deploy",
          readable: "src/client/tooltip.ts",
        },
        // Every client script's readable twin redirects to its .ts file on GitHub:
        // one row per script in the client asset registry. /lwe/ask.src.js has its
        // own row further down.
        ...twinOracleRows()
          .filter((row) => row.path !== "/lwe/ask.src.js")
          .map((row) => ({ ...row })),
        // A stylesheet's readable source is its file on GitHub. The Location names
        // the deployed commit, which differs per build, so the contract test
        // contract-repo-twins-are-the-files-the-build-stopped-shipping holds the URL.
        { path: "/luna.src.css", status: 302 },
      ]
    : []),
  // Representation contracts: a machine path keeps its type even when a caller
  // sends a browser Accept header. /lens/fetch and /lens/shot both reach a third
  // party as AadharshBot, so both need RN_SIGNING_KEY_JWK. Locally that secret is
  // absent and /lens/fetch answers its own 502 with "AadharshBot signing key is
  // unavailable": honest, but not this assertion.
  // On a cache miss both store their result in RN_KV under a key with no
  // version in it (lens-pipeline.ts), and /lens/shot opens a browser.
  { path: "/lens/fetch?url=https://example.com", status: 200, ct: "application/json", headers: { accept: "text/html" }, remote: true, writesOnGet: true },
  { path: "/lens/shot?url=https://example.com", status: [200, 503], flaky: true, remote: true, writesOnGet: true },
  { path: "/lens/browser?url=javascript%3Aalert(1)", status: 400, ct: "application/json", headers: { accept: "text/html" } },
  // Both need no Browser Run and no secret, so they assert locally: the recipe
  // allowlist refuses an unknown id rather than serving a plain render the
  // caller would read as post-interaction, and the published catalog answers
  // without a url so anyone can read what this route will run before it runs.
  { path: "/lens/browser?url=https%3A%2F%2Fexample.com&do=notarecipe", status: 400, ct: "application/json" },
  { path: "/lens/browser?recipes=1", status: 200, ct: "application/json" },
  { path: "/lens/compare.json?left=javascript%3Aalert(1)&right=https%3A%2F%2Fexample.com", status: 400, ct: "application/json" },
  // /lens/wire opens a real CDP browser session, so the only rows worth sweeping
  // here are the ones that must be refused BEFORE any budget is spent. Both are
  // free: the guard runs before the engine check, so they answer 400 identically
  // on a harness with no BROWSER binding and on production with one. There is
  // deliberately no success row — a green run is not worth a browser-minute out
  // of an allowance of ten a day, and /lens/shot's row above is already marked
  // remote+flaky for exactly that reason.
  { path: "/lens/wire?url=javascript%3Aalert(1)", status: 400, ct: "application/json" },
  { path: "/lens/wire", status: 400, ct: "application/json" },
  { path: "/mcp", status: 405, ct: "application/json" },
  // A listed resource read covers dispatcher injection and identity bytes:
  // Horizon normally serves a precompressed document. Its preview image URL
  // identifies the returned HTML without pinning the page's copy.
  {
    path: "/mcp",
    method: "POST",
    status: 200,
    ct: "application/json",
    headers: { "content-type": "application/json" },
    marker: "https://aadhar.sh/og/garage-horizon.jpg",
    body: JSON.stringify({ jsonrpc: "2.0", id: "resource", method: "resources/read", params: { uri: base + "/garage/horizon" } }),
  },
  // The music resource is the one listed surface whose HTML representation
  // leaves the site, so this row is what proves the read asks for the declared
  // Markdown rather than following the browser's Spotify redirect.
  {
    path: "/mcp",
    method: "POST",
    status: 200,
    ct: "application/json",
    headers: { "content-type": "application/json" },
    marker: "# Right now",
    body: JSON.stringify({ jsonrpc: "2.0", id: "music-resource", method: "resources/read", params: { uri: base + "/rn" } }),
  },
  // A built document since 2026-09-25 (lib/island.ts): the marker is the island
  // mount. The fragment row only pins the shape, because the harness's local D1
  // carries no serendipity schema, so the pool read fails and the fragment
  // answers 503 without the island marker, which is the loader's failure arm.
  { path: "/serendipity", status: 200, ct: "text/html", marker: "data-island=/serendipity/events.html", fullPage: true },
  // a local D1 has no serendipity tables, so a HEAD that renders live is a 500 here
  { path: "/serendipity", method: "HEAD", status: 200, ct: "text/html" },
  { path: "/serendipity", method: "DELETE", status: 405, ct: "application/json", marker: "method_not_allowed" },
  { path: "/serendipity/mcp-info.src.html", method: "DELETE", status: 405, ct: "application/json", marker: "method_not_allowed" },
  { path: "/serendipity/", status: 301, location: "/serendipity" }, // the slashed-path rule, not a duplicate 200
  { path: "/serendipity/events.html", status: [200, 503], ct: "text/html" },
  // The agents page is a plain bake since 2026-09-25: a fixed tool list, no island.
  { path: "/serendipity/mcp-info", status: 200, ct: "text/html", marker: "list_events", fullPage: true },
  // An empty batch is invalid, not an all-notification batch to accept silently.
  ...["/mcp", "/serendipity/mcp"].map((path) => ({
    path,
    method: "POST",
    status: 200,
    ct: "application/json",
    headers: { "content-type": "application/json" },
    body: "[]",
    marker: "Invalid Request",
  })),

  // ── the terminal programs ──────────────────────────────────────────────
  // `plain=1` keeps every assertion off the ANSI escapes.
  // The console page retired 2026-09-16. 410, and the body names the exchange it
  // used to show, so an old link is told where to go rather than shrugged at.
  { path: "/terminal", status: 410, ct: "text/plain", marker: "POST https://aadhar.sh/mcp" },
  { path: "/terminal/", status: 410, ct: "text/plain", marker: "POST https://aadhar.sh/mcp" },
  { path: "/finger?plain=1", status: 200, ct: "text/plain", marker: "finger - aadharsh@aadhar.sh" },
  // Driving. Two keys switch to the writing pane and open its first note, and
  // the frame prints the state that produced it. If the key loop silently stops
  // applying, every other row here still passes — the frame renders fine, it
  // just renders the wrong one.
  { path: "/finger?plain=1&keys=2%3Ccr%3E", status: 200, ct: "text/plain", marker: "pane=writing" },
  { path: "/finger?plain=1&help=1", status: 200, ct: "text/plain", marker: "driving this thing" },
  { path: "/photos.txt?plain=1", status: 200, ct: "text/plain", marker: "photos - the archive" },
  { path: "/lens.txt?plain=1", status: 200, ct: "text/plain", marker: "the other web" },
  // A refused target must be refused BEFORE anything is fetched, and must come
  // back as a frame rather than a stack trace.
  { path: "/lens.txt?plain=1&url=javascript%3Aalert(1)", status: 200, ct: "text/plain", marker: "refused" },
  { path: "/radar?plain=1", status: 200, ct: "text/plain", marker: "no antenna" },
  { path: "/dict?plain=1", status: 200, ct: "text/plain", marker: "fail silently" },
  { path: "/dict?plain=1&url=javascript%3Aalert(1)", status: 200, ct: "text/plain", marker: "refused" },
  { path: "/cache?plain=1", status: 200, ct: "text/plain", marker: "behavioral revalidation" },
  { path: "/cache?plain=1&url=javascript%3Aalert(1)", status: 200, ct: "text/plain", marker: "refused" },
  // The self-audit is the dogfood: the tool that grades other origins grades
  // its author by default, and prints the bill.
  { path: "/agent-ready?plain=1", status: 200, ct: "text/plain", marker: "what this cost to build" },
  { path: "/agent-ready.txt", status: 200, ct: "text/plain", marker: "doors a machine can walk through" },
  { path: "/encode?plain=1", status: 200, ct: "text/plain", marker: "what did your encoder" },
  { path: "/encode?plain=1&url=javascript%3Aalert(1)", status: 200, ct: "text/plain", marker: "refused" },
  // No marker, on purpose: this path matches no run_worker_first row, so it is
  // the ASSET layer's 404 (empty content-type), never handleTool's. handleTool's
  // own 404 (the index frame listing every real program) is only reachable by a
  // direct call and is pinned in the contract suite instead.
  { path: "/nope-not-a-tool", status: 404 },
  // The old /terminal/<tool> namespace (never shipped, a 301 while the console
  // lived) is gone with it.
  { path: "/terminal/dict", status: 410 },
  // .txt is the frame's explicit representation, the exact parallel to .md.
  { path: "/dict.txt", status: 200, ct: "text/plain", marker: "fail silently" },
  { path: "/finger.txt", status: 200, ct: "text/plain", marker: "aadharsh@aadhar.sh" },
  { path: "/lens.txt", status: 200, ct: "text/plain", marker: "the other web" },
  { path: "/photos.txt", status: 200, ct: "text/plain", marker: "the archive" },
  // The browser arm of a tool route. One renderer feeds both, so this asserts
  // the HTML wrapper is there and carries the frame, not that a second layout exists.
  { path: "/dict", status: 200, ct: "text/html", headers: { accept: "text/html" }, marker: "tool-out", fullPage: true },

  { path: "/search", status: 200, ct: "text/html", marker: "Search aadhar.sh", fullPage: true },
  { path: "/search.json?q=photo", status: 200, ct: "application/json" },
  { path: "/search.json?q=scheduler.yield", status: 200, ct: "application/json", marker: '"url":"/garage/horizon"' },

  // /ask — NLWeb. Four rows, because the ways this endpoint can be wrong are not
  // reachable from one request. Streaming DEFAULTS ON, so the bare row asserts
  // an event stream and the JSON row has to ask for it off; a regression that
  // flipped that default would otherwise pass both. The 501 row is the honesty
  // check: mode=generate needs a model this origin does not run, and answering
  // it as `list` would be a 200 nobody could tell was wrong.
  { path: "/ask?query=photos&streaming=0", status: 200, ct: "application/json", marker: "schema_object" },
  { path: "/ask?query=photos", status: 200, ct: "text/event-stream", marker: "message_type" },
  { path: "/ask", status: 400, ct: "application/json", marker: "query is required" },
  { path: "/ask?query=photos&mode=generate&streaming=0", status: 501, ct: "application/json", marker: "supported_modes" },

  // The NLWeb lens, pointed at THIS origin. A self-scan dispatches in-process
  // rather than over the network, so it needs no bot signature and works on a
  // local base — which makes this one row an end-to-end proof that /ask answers
  // and that the reader grades what it answers.
  { path: "/lens/nlweb?url=https://aadhar.sh&q=photos", status: 200, ct: "application/json", marker: "schema_object" },
  // The SSRF guard, on the new route specifically. `not-a-url` would NOT do:
  // validateLensTarget prepends https:// to a bare token, so it parses as a
  // hostname and the row would assert nothing. A blocked host is refused before
  // any fetch, which is the property worth pinning here.
  { path: "/lens/nlweb?url=http://localhost", status: 400, ct: "application/json", marker: "no-fetch list" },
  // The Markdown lens against THIS origin, which self-dispatches in-process like
  // the row above. It asserts the REPLAY ran rather than any particular verdict:
  // a local Worker serves no Markdown twins (they are build output the dev farm
  // does not derive), so pinning `reach` here would pin a dev-only artifact and
  // go red the day the farm learned to build them.
  { path: "/lens/markdown?url=https://aadhar.sh/bot", status: 200, ct: "application/json", marker: "claude-code" },
  // The SSRF guard on this route specifically, same reasoning as the nlweb row:
  // a blocked host is refused before any fetch leaves.
  { path: "/lens/markdown?url=http://localhost", status: 400, ct: "application/json", marker: "no-fetch list" },
  // 200 text/plain when the x402 gate is unconfigured; 402 json once X402_PAY_TO is set.
  // NO `encoding` pin here, deliberately, and the reason generalises to the
  // text/plain rows further down. Measured 2026-09-26 by booting the harness and
  // probing this route while the Worker served NO twin: it still answered
  // `content-encoding: br`, because miniflare re-encodes the types it deems
  // compressible and production's edge compresses them on the fly too. So an
  // encoding pin on a text/plain row passes whether or not a twin was served,
  // which is the one thing it exists to catch. What does discriminate is the
  // `vary` and the weakened `-br` etag servePrecompressedAsset adds, and
  // contract-llms-full-ships-its-q11-twin asserts those against a fake asset
  // layer instead.
  { path: "/llms-full.txt", status: [200, 402], ct: ["text/plain", "application/json"] },
  // Built documents since 2026-09-25 (lib/island.ts): the marker is the island
  // mount, and the row after it is the fragment that fills it. A local Worker has
  // no read token, so the fragment is the meter-unreadable invoice.
  { path: "/ledger", status: 200, ct: "text/html", marker: "data-island=/ledger/lines.html", fullPage: true },
  { path: "/ledger/lines.html", status: 200, ct: "text/html", marker: "Total due", fragment: true },
  // /inbox and /lens/census are built documents since 2026-09-25 too. A local D1
  // holds no mentions and no census, so each island answers its empty panel.
  { path: "/inbox", status: 200, ct: "text/html", marker: "data-island=/inbox/mail.html", fullPage: true },
  { path: "/inbox/mail.html", status: 200, ct: "text/html", marker: "Local Folders", fragment: true },
  { path: "/lens/census", status: 200, ct: "text/html", marker: "data-island=/lens/census/table.html", fullPage: true },
  { path: "/lens/census/table.html", status: 200, ct: "text/html", fragment: true },
  // A local Worker may have no analytics to read, and answers 503. In production a
  // 503 means the binding is gone.
  { path: "/ledger.json", status: isLocal ? [200, 503] : 200, ct: "application/json" },
  // Browser RUM is retired. Keep both old ledger paths dark so a stale loader
  // cannot silently reconnect to a proxy or collector added as a static asset.
  { path: "/ledger/rum.js", status: 404 },
  { path: "/ledger/rum", status: 404 },
  { path: "/writing", status: 200, ct: "text/html" },
  { path: "/writing/", status: 301, location: "/writing" }, // the slashed-path rule 301s to /writing
  { path: `/writing/${SLUG}`, status: 200, ct: "text/html" },
  { path: `/writing/${SLUG}.txt`, status: 200, ct: "text/plain" },
  { path: "/writing/posts.json", status: 200, ct: "application/json", encoding: "br" },
  { path: "/rn", status: 302 },
  // /rn has no page to twin, so its Markdown is rendered live. The negotiated
  // form is the one that matters: it is the arm that stops an agent following
  // `agents: true` off-site into Spotify's HTML. Neither row is `remote`,
  // because an empty local KV still produces a valid document (the payload's
  // error state is prose, not a failure).
  { path: "/rn.md", status: 200, ct: "text/markdown", marker: "https://aadhar.sh/rn/tracks" },
  { path: "/rn", status: 200, ct: "text/markdown", headers: { accept: "text/markdown" }, marker: "https://aadhar.sh/rn/tracks" },
  // 503 with no playlist set (an empty local KV), 200 with one; the
  // .html fragment below keeps its 200 either way
  { path: "/rn/tracks", status: [200, 503], ct: "application/json", headers: { accept: "text/html" }, originTrial: false },
  { path: "/rn/tracks.html", status: 200, ct: "text/html", fragment: true },
  { path: "/rn/admin", status: 403 },
  { path: "/bot", status: 200, ct: "text/html" },
  { path: "/about", status: 200, ct: "text/html", marker: "Archetype" },
  // an exact-row page: its slashed twin reaches the Worker only through
  // SLASHED_TWINS's /*/ row, and the asset layer answered it with a 307 before
  { path: "/about/", status: 301, location: "/about" },
  // a slashed miss gets one 404, not a 301 to a second one
  { path: "/no-such-page/", status: 404 },
  { path: "/now", status: 200, ct: "text/html", marker: "nownownow.com" },
  { path: "/contact", status: 200, ct: "text/html", marker: "coffee@aadhar.sh" },
  { path: "/privacy", status: 200, ct: "text/html", marker: "serendipity-uid" },
  { path: "/developers", status: 200, ct: "text/html", marker: "/openapi.json" },
  { path: "/developers", status: 200, ct: "text/markdown", headers: { accept: "text/markdown" }, marker: "# aadhar.sh API documentation" },
  { path: "/privacy.md", status: 200, ct: "text/markdown", marker: "# Privacy" },
  // A local KV has no snapshot, so the island says "none yet"; production names
  // the last crawl's time. The label alone holds in both.
  { path: "/around", status: 200, ct: "text/html", marker: "data-island=/around/snapshot.html", fullPage: true },
  { path: "/around/snapshot.html", status: 200, ct: "text/html", marker: "Last crawl:</strong>", fragment: true },
  { path: "/around", status: 200, ct: "text/markdown", headers: { accept: "text/markdown" }, marker: "neighbourhood" },
  // serves the KV snapshot the daily cron writes; a local KV has none, and the
  // route says so ("no snapshot yet; the daily crawl hasn't run") with a 503.
  { path: "/around/json", status: 200, ct: "application/json", remote: true },
  { path: "/around/changes.json", status: 200, ct: "application/json" },
  { path: "/photos/query.json?q=XT", status: 200, ct: "application/json" },
  { path: "/coffee/availability.json", status: [200, 503], ct: "application/json", flaky: true },
  // A 404 gets one more look (lib/not-found.ts). Each redirect rule, once,
  // through the real Worker on the built tree: a superseded /a/ hash, a share
  // card asked for as .png, a terminal tool asked for as .md, an MCP card
  // probe. Then the two 404 shapes: a page miss names its closest sitemap
  // pages, and a probe gets the sitemap pointer and no suggestions.
  { path: "/a/icons.00000000.svg", status: 301 },
  { path: "/og/garage-pqc.png", status: 301 },
  { path: "/finger.md", status: 301 },
  { path: "/.well-known/mcp", status: 301 },
  { path: "/garage/resampe", status: 404, ct: "text/plain", marker: "/garage/resample" },
  // An API-shaped miss (.json, /api/, /v1/) answers JSON to a client that does
  // not name HTML (this sweep sends */*), and gets the HTML page in a browser.
  { path: "/.well-known/ai-plugin.json", status: 404, ct: "application/json", marker: "/sitemap.xml" },
  { path: "/.well-known/ai-plugin.json", status: 404, ct: "text/html", headers: { accept: "text/html,*/*;q=0.8" }, marker: "/sitemap.xml" },
  { path: "/garage/resampe", status: 404, ct: "text/html", headers: { accept: "text/html,*/*;q=0.8" }, marker: 'href="/garage/resample"' },
  { path: "/v1/nope", status: 404, ct: "application/json", marker: '"code": "not_found"' },
  // The API contract (lib/api-contract.ts): a wrong method is a JSON 405. There
  // is no version to pin (LEAVES_OUT in lib/public-api.ts), so a pin changes nothing.
  { path: "/search.json?q=fhe", method: "DELETE", status: 405, ct: "application/json", marker: "method_not_allowed" },
  { path: "/search.json?q=fhe", status: 200, ct: "application/json", headers: { "api-version": "1999-01-01" }, marker: '"results"' },
  // The anonymous OAuth surfaces left on 2026-10-13 (LEAVES_OUT): every endpoint
  // is keyless, so there was nothing for their tokens to unlock.
  { path: "/.well-known/oauth-protected-resource", status: 404 },
  { path: "/.well-known/oauth-authorization-server", status: 404 },
  { path: "/oauth2/token", status: 404 },
  // the same miss in the format an agent asked for (lib/http.ts negotiation)
  { path: "/garage/resampe", status: 404, ct: "text/markdown", headers: { accept: "text/markdown" }, marker: "# 404 Not Found" },
  { path: "/garage/resampe", status: 404, ct: "application/json", headers: { accept: "application/json" }, marker: '"code": "not_found"' },
  // the OpenAPI description is a static file, and the usual guesses point at it
  { path: "/openapi.json", status: 200, ct: "application/json", marker: '"operationId"' },
  { path: "/swagger.json", status: 301 },
  // and so do the usual guesses at the developer guide
  { path: "/docs", status: 301 },
  { path: "/api-docs", status: 301 },
  // the listings are retired: every listing URL 301s to the /photos archive
  { path: "/images", status: 301 },
  { path: "/images/", status: 301 },
  { path: "/images/full", status: 301 },
  { path: "/images/full/", status: 301 },
  // the archive page builds its manifest by LISTING the R2 bucket, so an empty
  // local bucket is a 503 ("photo manifest unavailable"). /images/manifest.json
  // stays local-checkable because it is built from the committed photo index, and
  // since 2026-09-26 it is STAGED at deploy, so the row asserts the q11 twin: a
  // plain body here means the route fell back to the per-request handler.
  { path: "/photos", status: 200, ct: "text/html", marker: "handwritten worker", remote: true },
  { path: "/photos/", status: 301 },
  // the first album, removed 2026-10-07 with its photos so the photo bucket fits
  // R2's 10 GB free tier: its page must be gone, not served empty
  { path: "/cota-wec", status: 404 },
  { path: "/run", status: 200, ct: "text/html", marker: "datalist" },
  { path: "/run?cmd=garage", status: 302 },
  { path: "/run?cmd=xyzzy-not-a-page", status: 200, ct: "text/html", marker: "cannot find" },
  { path: "/images/manifest.json", status: 200, ct: "application/json", encoding: "br" },
  { path: "/images/metadata.json", status: 200, ct: "application/json", encoding: "br" },
  { path: `/images/meta/${META}.json`, status: 200, ct: "application/json" },
  // the original archive (a lossless JPEG XL in R2), deliberately not in the repo.
  { path: `/images/full/${FULL}`, status: 200, ct: "image/jxl", remote: true },
  // its retired JPEG URL redirects from the bundled index, before R2 is asked
  { path: `/images/full/${FULL_JPEG}`, status: 301 },
  // legacy thumb URL 301s into /i/; the hashed twin serves immutable bytes
  { path: `/images/${THUMB}`, status: 301 },
  ...(HASHED ? [{ path: HASHED, status: 200, ct: "image/avif" }] : []),
  // static section pages that are already URL-skeuomorphic (must not regress)
  { path: "/garage", status: 200, ct: "text/html" },
  // dispatch.ts's slashed-path rule; the asset layer's drop-trailing-slash would 307 (gotcha 78)
  { path: "/garage/", status: 301, location: "/garage" },
  { path: "/garage/horizon/", status: 301, location: "/garage/horizon" }, // a static page under a prefix route
  { path: "/garage/scroll", status: 200, ct: "text/html" },
  { path: "/garage/workers", status: 200, ct: "text/html", marker: "run_worker_first" },
  { path: "/garage/wire", status: 200, ct: "text/html", marker: "x-edge-cache" },
  { path: "/garage/enc/z-zc90.jpg", status: 200, ct: "image/jpeg" }, // the JPEG cell /lwe/encoding actually loads
  { path: "/lwe", status: 200, ct: "text/html" },
  { path: "/lwe/", status: 301, location: "/lwe" }, // as /garage/
  { path: "/lwe/fhe/", status: 301, location: "/lwe/fhe" },
  { path: "/lwe/utf8", status: 200, ct: "text/html" },
  { path: "/pixel-peeper", status: 200, ct: "text/html", marker: "compression eye exam" },
  { path: "/pixel-peeper/manifest.json", status: 200, ct: "application/json" },
  // /access is registered with every manifest flag false until its talk has
  // happened, so nothing else in the gate covers it. This is the only assertion
  // that the route resolves at all. The marker is the table the graph is a view
  // over: if that table stops shipping, the page silently becomes a blank canvas.
  { path: "/access", status: 200, ct: "text/html", marker: "Device list, flat" },
  { path: "/access.md", status: 200, ct: "text/markdown", marker: "Device list, flat", encoding: "br" },
  // /dotfiles: the page, its twin, and the one sub-resource, the curl-able script
  // with every box ticked. The script marker is the last line the renderer
  // writes, so a truncated projection reads as the failure it is.
  { path: "/dotfiles", status: 200, ct: "text/html", marker: "Advanced settings:" },
  { path: "/dotfiles.md", status: 200, ct: "text/markdown", marker: "How this list was made", encoding: "br" },
  { path: "/dotfiles/macos.sh", status: 200, ct: "text/plain", marker: "log out and back in for the rest" },
  { path: "/friends", status: 200, ct: "text/html", marker: "Go click around their sites" },
  { path: "/friends.md", status: 200, ct: "text/markdown", marker: "Go click around their sites", encoding: "br" },
  // The brotli q11 twins for static text assets, one row per routing shape that
  // reaches servePrecompressedAsset, since each is a different way for a twin to be
  // built and then not served. feed.xml is the control for the design decision in
  // that function: headers come from the PLAIN asset, so the application/rss+xml
  // that _headers sets on the .xml path must survive a body that came from the .br.
  { path: "/garage/horizon.md", status: 200, ct: "text/markdown", encoding: "br" }, // page prefix, extension bail
  { path: "/lwe/llms.txt", status: 200, ct: "text/plain", encoding: "br" }, // page prefix, .txt
  // Their own _headers rules overlap /*.md, and overlapping rules join their
  // values, so a Content-Type in both would arrive doubled.
  { path: "/resume.md", status: 200, ct: "text/markdown", marker: "# Aadharsh Pannirselvam" },
  { path: "/.well-known/agent-skills/serendipity-events/SKILL.md", status: 200, ct: "text/markdown" },
  { path: "/garage/feed.xml", status: 200, ct: "application/rss+xml", encoding: "br" }, // page prefix, _headers type survives
  { path: "/images/exif.json", status: 200, ct: "application/json", encoding: "br" }, // /images/<index>.json prefix
  { path: "/images/meta/L1000069_3.json", status: 200, ct: "application/json", encoding: "br" }, // existing meta route
  { path: "/search-index.json", status: 200, ct: "application/json", encoding: "br" }, // exact route
  { path: "/llms.txt", status: 200, ct: "text/plain", encoding: "br" }, // exact route, _headers 30d rule
  { path: "/sitemap.xml", status: 200, ct: "application/xml", encoding: "br" }, // exact route
  // The five shapes that joined on 2026-09-16, each a different door into the
  // same lookup: a section's script (minified now, with its readable twin), a
  // vendored library under a section, a section page's readable twin, a ROOT
  // readable twin (its own "/*.src.*" row and prefix route), and a static
  // discovery card (the "/.well-known/*" fold). The .src.* rows assert a
  // comment the minifier strips, so a minified file served at the readable
  // URL would fail on the marker rather than pass on the encoding.
  { path: "/lwe/ask.js", status: 200, ct: ["text/javascript", "application/javascript"], marker: "minified at deploy", encoding: "br" },
  { path: "/lwe/ask.src.js", status: 302 }, // src/client/lwe/ask.ts on GitHub (lib/repo-twins.ts)
  { path: "/garage/horizon.src.html", status: 302 }, // src/pages/garage/horizon.html on GitHub (lib/repo-twins.ts)
  // The homepage's readable source is src/pages/index.html on GitHub (lib/repo-twins.ts).
  { path: "/index.src.html", status: 302 },
  { path: "/.well-known/mcp/server-card.json", status: 200, ct: "application/json", marker: '"tools"', encoding: "br" },
  { path: "/.well-known/mcp-registry-auth", status: 200, ct: "text/plain", marker: "v=MCPv1; k=ed25519; p=" },
  { path: "/.well-known/ard.json", status: 200, ct: "application/json", encoding: "br", cors: "*" },
  // "q11 everywhere", 2026-09-26: the favicons and /resume.json got a rule and a
  // twin, and the readable twins under /writing, /lens and /serendipity got a
  // route. The serendipity row is the one that was broken outright: the page's
  // own banner names that URL as its View Source, and it answered 404.
  { path: "/section-icons/lens.svg", status: 200, ct: "image/svg+xml", encoding: "br" },
  { path: "/resume.json", status: 200, ct: "application/json", encoding: "br" },
  { path: "/writing/in-flux.src.html", status: 200, ct: "text/html", marker: "<html lang", encoding: "br" },
  { path: "/serendipity/mcp-info.src.html", status: 200, ct: "text/html", marker: "<html lang", encoding: "br" },
  // The same failure a section later, found by served:check on its first run
  // (2026-10-01): /dotfiles postdated the text-twin allowlist, so its readable
  // twin had no .br, fell through to the asset layer and answered 307.
  { path: "/dotfiles/index.src.html", status: 302 }, // src/pages/dotfiles/index.html on GitHub
  // The IndexNow key file. Engines fetch it to verify a submission came from
  // the host, so a 404 here turns every post-release submission into a 403.
  { path: "/57f3182c72aa0d0075d7128bf27cb016.txt", status: 200, ct: "text/plain", marker: "57f3182c72aa0d0075d7128bf27cb016" },
];

// One negotiation row per agents:true surface, DERIVED from the registry rather
// than listed, so a surface flagged tomorrow is swept the day it is flagged. Six
// of them (/ledger, /inbox, /reading, /lens/census, /serendipity, /search)
// answered an agent's `Accept: text/markdown` with HTML until 2026-09-30, and no
// row here asked. The expected type is agent-representation.ts's rule: Markdown,
// or the mimeType a surface declares for the form its route renders live.
// Twins are build output, so only a built tree can answer these; paths that
// already carry a hand-written Markdown row above are left to that row.
const AGENT_ROWS = (() => {
  if (!builtOutput) return [];
  const { surfaces } = JSON.parse(readFileSync(new URL("config/site-manifest.json", ROOT), "utf8"));
  const covered = new Set(
    ROUTES.filter((r) => /text\/markdown/.test(r.headers?.accept ?? "") && !/q=0(?![.\d])/.test(r.headers?.accept ?? "")).map((r) => r.path),
  );
  const rows = agentSurfaces(surfaces)
    .filter((s) => !covered.has(s.path))
    .map((s) => ({ path: s.path, status: 200, ct: agentRepresentation(s), headers: { accept: "text/markdown" }, remote: false }));
  // And the twin at its own URL, which is the cacheable form and the one a
  // page's rel=alternate names. /lens/census.md, for one, lives under a
  // run_worker_first prefix, so the Worker has to hand it through.
  const listed = new Set(ROUTES.map((r) => r.path));
  for (const s of agentSurfaces(surfaces).filter(needsBuiltTwin)) {
    const md = s.path === "/" ? "/index.md" : `${s.path}.md`;
    if (!listed.has(md)) rows.push({ path: md, status: 200, ct: "text/markdown", headers: { accept: "*/*" }, remote: false });
  }
  // A registry that stopped parsing would sweep nothing and pass.
  if (agentSurfaces(surfaces).length < 40) throw new Error("verify-routes: read fewer than 40 agents:true surfaces from site-manifest.json");
  return rows;
})();

// One row per page that loads nav.js, and so WebMCP, DERIVED from src/pages
// like AGENT_ROWS is from the registry. Through the real router rather than a
// synthetic Response handed to withSecurityHeaders, so a route that answers
// around that function fails here (Chrome then leaves document.modelContext
// undefined and the page registers no tools).
const ORIGIN_TRIAL_ROWS = pagesLoadingWebmcp(ROOT).map((path) => ({ path, status: 200, ct: "text/html", originTrial: true, remote: false }));
if (ORIGIN_TRIAL_ROWS.length < 40) throw new Error("verify-routes: found fewer than 40 pages that load nav.js");

function cacheBust(path) {
  const sep = path.includes("?") ? "&" : "?";
  return base + path + sep + "cb=" + Math.floor(Math.random() * 1e9);
}

function statusOk(want, got) {
  return Array.isArray(want) ? want.includes(got) : want === got;
}

function probeHeaders(r) {
  const headers: Record<string, string> = { accept: "*/*" };
  if (r.encoding) headers["accept-encoding"] = r.encoding;
  return { ...headers, ...r.headers };
}

async function probe(r) {
  const url = cacheBust(r.path);
  try {
    const res = await fetch(url, {
      method: r.method,
      body: r.body,
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS),
      // An `encoding` row offers br explicitly. Node's fetch does not by default,
      // and the LOCAL asset layer then re-encodes any MIME type it deems
      // compressible to what the client did offer: measured 2026-08-31, the
      // same Worker response that arrives as br on /access.md (text/markdown,
      // not on its list) arrived as gzip on /llms.txt, /search-index.json and
      // /garage/feed.xml when br was not offered, and as br on all four when it
      // was. Production passes origin brotli through untouched (every /a/ asset
      // lands at exactly its q11 size), so this is the harness, and the row's
      // claim is the one a real client makes: offer br, get the q11 twin. Gotcha 89.
      headers: probeHeaders(r),
    });
    const ct = res.headers.get("content-type") || "";
    let body = "",
      bytes = null;
    // read the body when we need a marker or a size assertion on a text response
    if ((r.marker || r.readable || r.fullPage || r.fragment) && /text|json|javascript|markdown|svg|css/.test(ct)) {
      const full = await res.text();
      bytes = Buffer.byteLength(full);
      body = full.slice(0, 200000);
    }
    const okStatus = statusOk(r.status, res.status);
    // Markdown is compared whole. RFC 7763 requires the charset, and without it
    // Cloudflare's crawler read our UTF-8 as Latin-1 and indexed "Â·" for "·"
    // (2026-12-15). Bare workerd adds it by itself, so only a preview or
    // production can fail this (gotcha 141).
    const okCt =
      (!r.ct || (Array.isArray(r.ct) ? r.ct.some((c) => ct.startsWith(c)) : ct.startsWith(r.ct))) &&
      (!ct.startsWith("text/markdown") || ct === "text/markdown; charset=utf-8");
    // `encoding` pins the content-encoding the Worker put on the wire. It exists
    // for the q11 twins: a twin that is built, uploaded and never served still
    // returns a correct body of the right type, only larger, and every other
    // assertion here reads that as a pass. That is exactly how /garage and /lwe
    // shipped 16% fat for weeks in July 2026 (see serveStaticPage's index note).
    const enc = (res.headers.get("content-encoding") || "").toLowerCase();
    const okEnc = !r.encoding || enc === r.encoding;
    const okMarker = !r.marker || body.includes(servedMarker(r.path, r.marker));
    const cors = res.headers.get("access-control-allow-origin");
    const okCors = !r.cors || cors === r.cors;
    const trial = res.headers.get("origin-trial");
    const trials = new Set((trial ?? "").split(",").map((token) => token.trim()));
    const okTrial = r.originTrial === undefined || (r.originTrial ? ORIGIN_TRIALS.every((token) => trials.has(token)) : trial === null);
    const location = res.headers.get("location");
    const okLocation = !r.location || (location !== null && new URL(location, base).pathname === r.location);
    const maxBytes = r.readable ? Math.floor(statSync(new URL(r.readable, ROOT)).size * MINIFIED_MAX_RATIO) : null;
    const okBytes = maxBytes === null || (bytes !== null && bytes <= maxBytes);
    // The doctype leads the document, but build.ts stamps a one-line banner
    // pointing at the readable .src.html twin ahead of it.
    //
    // Allowing a leading comment is safe rather than a loosened contract. Per the
    // HTML5 "initial" insertion mode a comment before DOCTYPE is legal and does
    // not force quirks mode, and that is verified rather than assumed: on live
    // production the homepage reports document.childNodes[0].nodeType === 8,
    // document.doctype.name === "html", and document.compatMode === "CSS1Compat".
    // Still anchored, so a document that merely mentions a doctype later fails.
    // `</html>` is NOT part of this contract, because it is an optional end tag
    // and the build stopped emitting it when keep_closing_tags went false
    // (2026-09-08, 16,270 B raw across 55 pages). Everything this check is FOR
    // survives that: the doctype still anchors the document, so
    // document.doctype.name is "html" and compatMode is CSS1Compat either way.
    //
    // What is genuinely given up is that a TRUNCATED response no longer looks
    // different from a complete one at the last byte. The oracle still catches
    // truncation through the marker assertions, which is where it was really
    // being caught; this line only ever caught it by accident. (The size check
    // can't: it is an upper bound, and a truncated body passes it.)
    const okFullPage =
      !r.fullPage || (/^(?:<!--[\s\S]*?-->\s*)?<!doctype html[\s>]/i.test(body) && /<html\b/i.test(body) && /<head\b/i.test(body) && /<body\b/i.test(body));
    const okFragment = !r.fragment || (!/<(?:!doctype|html|head|body)\b/i.test(body) && (!r.fragmentRoot || body.includes(r.fragmentRoot)));
    const pass = okStatus && okCt && okEnc && okMarker && okCors && okTrial && okLocation && okBytes && okFullPage && okFragment;
    return {
      path: r.path,
      status: res.status,
      ct,
      enc,
      wantEnc: r.encoding,
      cors,
      wantCors: r.cors,
      location,
      wantLocation: r.location,
      okLocation,
      pass,
      flaky: !!r.flaky,
      okStatus,
      okCt,
      okEnc,
      okMarker,
      okCors,
      okTrial,
      wantTrial: r.originTrial,
      okBytes,
      okFullPage,
      okFragment,
      bytes,
      want: r.status,
      wantCt: r.ct,
      marker: r.marker,
      maxBytes,
      readable: r.readable,
    };
  } catch (e) {
    return { path: r.path, status: 0, ct: "", pass: false, flaky: !!r.flaky, error: String((e && e.message) || e), want: r.status };
  }
}

async function main() {
  const all = [...ROUTES, ...AGENT_ROWS, ...ORIGIN_TRIAL_ROWS];
  // VERIFY_ONLY: comma-separated paths, the only rows to probe. check-routes-workerd.ts
  // reruns its declared gaps this way on a second boot.
  const only = process.env.VERIFY_ONLY ? new Set(process.env.VERIFY_ONLY.split(",")) : null;
  const routes = all.filter(
    (r) => !(r.remote && !remoteRows) && (!remoteOnly || (r.remote && !("writesOnGet" in r && r.writesOnGet))) && (only === null || only.has(r.path)),
  );
  // A filter that matched nothing would sweep nothing and pass.
  if (routes.length === 0) throw new Error("verify-routes: no rows left to probe");
  const skipped = all.filter((r) => r.remote && !remoteRows).length;
  console.log(
    `\nRoute oracle vs ${base}` +
      (skipped ? `  (${skipped} remote-only route(s) skipped)` : "") +
      (remoteOnly ? "  (remote rows only)" : "") +
      "\n" +
      "=".repeat(60),
  );
  const results: Awaited<ReturnType<typeof probe>>[] = [];
  // small concurrency to be quick without hammering the edge
  const queue = [...routes];
  const workers = Array.from({ length: 6 }, async () => {
    while (queue.length) {
      const r = queue.shift();
      results.push(await probe(r));
    }
  });
  await Promise.all(workers);
  results.sort((a, b) => routes.findIndex((x) => x.path === a.path) - routes.findIndex((x) => x.path === b.path));

  let hardFails = 0;
  for (const r of results) {
    const tag = r.pass ? "PASS" : r.flaky ? "flaky" : "FAIL";
    if (!r.pass && !r.flaky) hardFails++;
    const why = r.pass
      ? ""
      : [
          r.okStatus === false ? `status ${r.status}!=${JSON.stringify(r.want)}` : "",
          r.okCt === false ? `ct "${r.ct}"!^"${String(r.ct).startsWith("text/markdown") ? "text/markdown; charset=utf-8" : r.wantCt}"` : "",
          r.okEnc === false ? `content-encoding "${r.enc || "none"}" != "${r.wantEnc}" (twin built but not served?)` : "",
          r.okMarker === false ? `missing marker "${r.marker}"` : "",
          r.okCors === false ? `access-control-allow-origin "${r.cors || "none"}" != "${r.wantCors}"` : "",
          r.okTrial === false
            ? r.wantTrial
              ? "origin-trial is missing a token from ORIGIN_TRIALS"
              : "origin-trial is present on a response that should carry none"
            : "",
          r.okLocation === false ? `location "${r.location || "none"}" does not name ${r.wantLocation}` : "",
          r.okBytes === false ? `size ${r.bytes}B > ${r.maxBytes}B, ${MINIFIED_MAX_RATIO} of ${r.readable} (unminified? build bypassed?)` : "",
          r.okFullPage === false ? "full-page contract missing document wrapper" : "",
          r.okFragment === false ? "fragment contract returned a document wrapper" : "",
          r.error ? `err ${r.error}` : "",
        ]
          .filter(Boolean)
          .join(", ");
    console.log(`${tag.padEnd(5)} ${String(r.status).padEnd(4)} ${r.path}${why ? "   <- " + why : ""}`);
  }

  // NO BASELINE FILE. A production run used to write tools/verify-baseline.<host>.json
  // and nothing ever read it, in this repo or in CI, from the day it was added.
  // Deleted 2026-08-23 along with the committed aadhar.sh copy, on this evidence:
  //
  //   - the ROUTES table is the expectation and it is strictly richer. Every row
  //     asserts a status, and rows carry things a recording cannot (status
  //     UNIONS like [200, 503], `flaky`, body markers, byte caps).
  //   - regenerating it against production after eight months found 52 new rows,
  //     0 removed, and exactly ONE differing row: /coffee/availability.json at
  //     503 rather than 200, which is the calendar fail-closed path the table
  //     itself already declares as `status: [200, 503], flaky: true`.
  //
  // So its whole recorded lifetime of drift was one row the oracle calls
  // transient by design. A recording of observed production BLESSES whatever
  // production did at capture time, including a downstream outage, which is the
  // opposite of what an assertion does. Add a row to ROUTES instead.
  // VERIFY_REPORT: a path for the rows as JSON, so a caller that sorts them
  // (routes:check, against its declared gaps) never parses the table.
  if (process.env.VERIFY_REPORT) {
    writeFileSync(process.env.VERIFY_REPORT, JSON.stringify(results.map((r) => ({ path: r.path, pass: r.pass, flaky: r.flaky }))));
  }
  console.log("=".repeat(60));
  console.log(`${results.length} routes, ${hardFails} hard failure(s).`);
  process.exit(hardFails ? 1 : 0);
}

await main();
