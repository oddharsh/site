import { WorkerEntrypoint, tracing } from "cloudflare:workers";
import type { Env, SiteRequest } from "./lib/env.ts";
import type { SpanName } from "./lib/span-vocabulary.ts";
import calWorker from "../../cal/src/index.ts";
import { cronAround, handleAroundChangesJson, handleAroundJson, handleAroundSnapshot, refreshAroundSnapshot, renderAroundPage } from "./around.ts";
import { handleBotPage } from "./bot.ts";
import { renderAboutPage, renderContactPage, renderDevelopersPage, renderNowPage, renderPrivacyPage } from "./trust.ts";
import { cronCensus, handleCensus, handleCensusJson, handleCensusTable, renderCensusPage } from "./census.ts";
import { handleCoffeeAvailability } from "./coffee.ts";
import { handleHit } from "./counter.ts";
import { handlePhotoGrid, serveMarkdown, warmGridData } from "./home.ts";
import { handleGuestbook, handleGuestbookEntries, handleGuestbookJson } from "./guestbook.ts";
import { handleInbox, handleInboxMail } from "./inbox.ts";
import { handleWebmention, handleWebmentionDecision } from "./webmention.ts";
import { handlePixelPeeperCrowd, handlePixelPeeperRun } from "./pixel-peeper-crowd.ts";
import { cronSendWebmentions } from "./webmention-send.ts";
import { handleLedgerJson, handleLedgerLines, renderLedgerPage } from "./ledger.ts";
import { handlePrefetchActivation, handleSpeculationJson } from "./speculation.ts";
import { handleVitals } from "./vitals.ts";
import { handleLens, handleLensBrowser, handleLensCompare, handleLensFetch, handleLensShot } from "./lens.ts";
import { handleLensWire } from "./lens-wire.ts";
import { handleLensNlweb } from "./lens-nlweb.ts";
import { handleLensTools } from "./lens-tools.ts";
import { handleLensMarkdown } from "./lens-markdown.ts";
import { serveAssetWith404Clamp, serveFreshAsset, servePrecompressedShell, servePrecompressedAsset, serveStaticPage } from "./lib/assets.ts";
import { serveBuiltPage } from "./lib/built-page.ts";
import { repoTwinRedirect } from "./lib/repo-twins.ts";
import { BOT_UA, handleSignatureDirectory, withBotPolicyCache } from "./lib/botauth.ts";
import { PAGE_CACHE_CONTROL } from "./lib/const.ts";
import { HOMEPAGE_DISCOVERY_LINK, offersDictionary, withDictionaryOffer } from "./lib/security.ts";
import { isLinkPreviewBot, previewCardHtml, WORK_CALENDAR_CARD } from "./lib/link-preview.ts";
import { ogVideoFor, serveOgVideo, withOgVideo } from "./lib/og-video.ts";
import { methodGuard, wantsMarkdown } from "./lib/http.ts";
import { handleSiteMcp } from "./mcp.ts";
import { SHELL_PRELOAD_LINK } from "./lib/shell-assets.ts";
import { cronJob } from "./lib/cron.ts";
import { installTracing, span } from "./lib/trace.ts";
import { IMAGES_MANIFEST_HEADERS, getThumbHashes, handleAlbum, handleImagesManifest, handlePhotoQuery, handlePhotos, servePhotoFromR2 } from "./photos.ts";
import type { Album } from "./albums.ts";
import { createDispatch, isEdgeCacheable } from "./dispatch.ts";
import type { RouteHandler } from "./dispatch.ts";
import {
  AROUND_SNAPSHOT_URL,
  CAL_HOST,
  CENSUS_TABLE_URL,
  DYNO_PULLS_URL,
  GUESTBOOK_ENTRIES_URL,
  INBOX_MAIL_URL,
  LEDGER_LINES_URL,
  READING_LIST_URL,
  WHOAREYOU_VALUES_URL,
} from "./routes.ts";
import type { ExactPath, PrefixLabel } from "./routes.ts";
import { handleReading, handleReadingList } from "./reading.ts";
import { handleGithubJson } from "./github.ts";
import { handleClaimsJson } from "./claims.ts";
import { cronEnrichReadingHn } from "./reading-hn.ts";
import { handleRun } from "./run.ts";
import { cronEnrichTracks, handleRn, handleRnAdmin, handleRnArt, handleRnMarkdown, handleRnSet, handleRnTracks, handleRnTracksHtml } from "./rn.ts";
import { cronHomeProbe } from "./perf-probe.ts";
import { handleDynoJson, handleDynoPulls, renderDynoPage } from "./dyno.ts";
import { handleAsk } from "./nlweb.ts";
import { handleSearch, handleSearchJson } from "./search.ts";
import { handleSecurityJson, renderSecurityCenter } from "./security.ts";
import { handleTool } from "./terminal.ts";
import { handleSystemRestore, handleUpdatesJson, handleWindowsUpdate } from "./updates.ts";
import { handleWhoareyouJson, handleWhoareyouValues, renderWhoareyouPage } from "./whoareyou.ts";
import { handleWritingIndex, handleWritingPost } from "./writing.ts";
import { handleLlmsFull } from "./x402.ts";
import {
  cronSerendipity,
  handleSerendipity,
  MCP_INFO_PATH as SERENDIPITY_MCP_INFO,
  SERENDIPITY_SECURITY_HEADERS,
  serendipityCsp,
  withSerendipitySecurityHeaders,
} from "../../serendipity/serendipity.ts";
import { scriptHashesFor } from "./lib/csp-hashes.ts";

// Hand the runtime's tracer to the one span helper (cal and serendipity use it
// too). THIS is the only module that may import it: the rest of the worker is
// also imported by the contract suite outside workerd, which cannot resolve the
// `cloudflare:` scheme (gotcha 16, and lib/trace.ts's header). Module-scope, so
// it completes at isolate init before any handler runs; without it every span
// is a harmless direct call, which is exactly the behavior the tests and
// `wrangler dev` get.
installTracing(tracing);

// One instance per census roster host; see census-workflow.ts for why the class
// sits in its own module and why the unit is an instance rather than a step.
export { CensusWorkflow } from "./census-workflow.ts";

// The named entrypoint is the only one configured to consult Workers Cache in
// production. A cache hit returns before this method runs; a miss gets the
// exact same dispatcher, security headers, and observability as the gateway.
// A hit carries the Link header of whichever request filled it, so the default
// entrypoint restamps the dictionary offer for this request (gotcha 139).
export class CachedPages extends WorkerEntrypoint<Env> {
  async fetch(request) {
    return serveWorkerRequest(request, this.env, this.ctx);
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    // Measure outside CachedPages so a hit cannot replay its fill time.
    const document = request.headers.get("sec-fetch-dest") === "document";
    const start = document ? performance.now() : 0;
    const response =
      isEdgeCacheable(request, url) && ctx.exports?.CachedPages
        ? withDictionaryOffer(await ctx.exports.CachedPages.fetch(request), offersDictionary(request))
        : await serveWorkerRequest(request, env, ctx, url);
    if (!document || response.status !== 200 || !response.headers.get("content-type")?.startsWith("text/html")) return response;
    const timed = new Response(response.body, response);
    timed.headers.append("server-timing", `site;dur=${(performance.now() - start).toFixed(1)}`);
    return timed;
  },

  async scheduled(event, env, ctx) {
    env = withBotPolicyCache(env);
    // Each arm runs inside a named span. This is the single highest-value place
    // to trace in the whole worker, because a cron has NO response: there is no
    // Server-Timing header to read, no status code, no visitor to complain. Every
    // one of these jobs is also written to swallow its own failures on purpose
    // (a crawl that cannot reach a neighbor skips it and retries next tick), so
    // without the span a job silently degrading for weeks looks exactly like a
    // job that is fine.
    //
    // The job is AWAITED, not just waitUntil'd: a scheduled event's generous
    // budget applies to work the handler is still awaiting, while a handler
    // that returns immediately leaves its waitUntil tail at the runtime's
    // post-return grace — which is what cut the census sweep off at its first
    // batch on the owner-refresh path. waitUntil still receives the promise
    // too, so failure semantics are unchanged.
    //
    // WHICH MEANS A CATCH ON THE RETURNED PROMISE DOES NOT CLEAR A FAILURE.
    // `await cron(...).catch(() => {})` catches the awaited copy, keeps the next
    // job on the tick running, and still ends the invocation as an exception,
    // because the copy waitUntil holds rejects uncaught. Measured 2026-10-14 in
    // local workerd with three scheduled handlers: this exact shape reports
    // `exception`, a bare throw reports `exception`, and catching before
    // waitUntil sees the promise reports `ok`. The :07/:37 tick relies on the
    // first half (ordering) and keeps the second (the status is the cheapest
    // alarm this Worker has). The daily tick's old comment claimed only the
    // rethrow was dropped, and every day for a month its status said otherwise.
    // The name is the CRON SLICE of SpanName rather than a type parameter, and
    // both halves of that are load-bearing. Left with implicit-any parameters
    // this helper erased the inference it wraps: the callback's return widened
    // to `unknown` and the `.catch()` three of these calls rely on became an
    // error on `unknown`. Made generic instead, `SpanSurface<N>` stays deferred
    // and the compiler cannot prove `cron.schedule` belongs, so even the
    // correct attribute fails. A closed union resolves the surface to `cron`
    // and says the true thing about this helper: it opens cron spans only.
    const cron = (name: Extract<SpanName, `cron.${string}`>, work: () => Promise<unknown>) => {
      const p = span(name, work, { "cron.schedule": event.cron });
      ctx.waitUntil(p);
      return p;
    };
    // Dispatch via cronJob() (lib/cron.ts): minute+hour signatures, immune to
    // Cloudflare's cron-expression normalization ("* * 1" can come back
    // "* * MON", and the old exact match sent three straight weekly censuses
    // into the else-branch). Unknown expressions get their own traced event
    // instead of silently running somebody else's job.
    const job = cronJob(event.cron);
    if (job === "home_probe") {
      await cron("cron.home_probe", () => cronHomeProbe(env, ctx)); // :07/:37 — the two homepage fragments' KV latency -> Analytics Engine
      // Same tick, because Workers Free caps an account at five triggers and
      // this needs no schedule of its own: it fills a bounded batch of album
      // covers per run and converges in a few ticks (rn.ts cronEnrichTracks).
      // Caught, so a Spotify wobble cannot cost the probe its measurement, and
      // ordered second for the same reason.
      await cron("cron.rn_enrich", () => cronEnrichTracks(env, ctx)).catch(() => {});
      // Third on the same tick, for the same reason: /reading's Hacker News
      // threads, a bounded batch per run (reading-hn.ts has the subrequest sum
      // all three jobs share). Last, so an Algolia wobble costs neither of the
      // other two.
      await cron("cron.reading_hn", () => cronEnrichReadingHn(env)).catch(() => {});
    } else if (job === "census") {
      // SUNDAYS 08:17 UTC. Cloudflare numbers weekdays Quartz-style, 1 = Sunday
      // through 7 = Saturday, where most cron systems use 0 = Sunday, so the `1`
      // in "17 8 * * 1" schedules Sunday. Nine comments across three files read
      // Monday for six weeks while production fired on Sunday, and nothing could
      // catch it because cronJob() matches minute+hour and is right either way.
      // The pairing is pinned in contract-the-perf-probe now. Prefer the
      // three-letter form in anything new.
      await cron("cron.census", () => cronCensus(env)); // the longitudinal census: one CensusWorkflow instance per roster host (census.ts)
    } else if (job === "around") {
      // 05:41 UTC daily: crawl the /around neighborhood. One of the two jobs that
      // probe somebody else's server, each alone in its own invocation because
      // together they needed more than the 50 subrequests one gets (lib/cron.ts).
      //
      // NOT caught, and neither is webmention_send below. The catch these two
      // used to carry was there so one job's failure could not skip the other,
      // and with one job per tick there is nothing left for it to protect. A
      // rejection now ends the invocation as an exception, which the Analytics
      // API reports with no observability scope at all: that status, read with
      // exactly 50 subrequests beside it, is how the shared tick was found.
      await cron("cron.around", () => cronAround(env));
    } else if (job === "webmention_send") {
      // 05:53 UTC daily: tell the sources this site cites that they were cited.
      // withSelfFetch, not the bare env: this job reads this site's OWN pages, and
      // a plain fetch() to our own hostname from inside the worker is blocked as
      // recursion (error 1042 — perf-probe.ts documents the same limit). It failed
      // by returning "", so every page was skipped and the run wrote nothing at
      // all. Measured 2026-08-28: both webmention tables empty since the feature
      // shipped, while /around had run that morning.
      await cron("cron.webmention_send", () => cronSendWebmentions(withSelfFetch(env, ctx)));
    } else if (job === "serendipity") {
      // 00/06/12/18:23 UTC — re-sync every enabled Luma feed into the
      // serendipity pool (serendipity.ts cronSerendipity): events, then the
      // next few guest lists plus a bounded historical-roster backfill, then
      // descriptions. Four times daily keeps the pool honest AND the stored Luma
      // session warm; without this tick the pool only refreshes on a cookie
      // re-paste. Odd minute, same collision-avoidance as the others.
      const self = ctx.exports?.default;
      await cron("cron.serendipity", () => cronSerendipity(env, self ? (url, init) => self.fetch(new Request(url, init)) : null));
    } else {
      // A new CronJob without a branch above reaches here and fails to compile.
      const _unmatched: null = job;
      await cron("cron.unmatched", async () => ({ ok: false, cron: event.cron }));
    }
  },
};

// The handler for each exact route, keyed by its id in routes.ts. The ROUTE
// LIST is data and lives there, where cloudflare.config.ts, build.ts and the
// contract suite can read it; this module cannot be loaded outside workerd
// (gotcha 16), so it binds handlers and nothing else. `Record<ExactPath, …>`
// is what makes that safe: a route with no handler is a missing key and a
// handler with no route is an excess one, and both are compile errors.
//
// The annotation is also what checks each handler's signature. Inferred, an
// object of handlers would take whatever each function happens to be, and a
// handler returning something that is not a Response would pass silently.
const EXACT_HANDLERS: Record<ExactPath, RouteHandler> = {
  "/favicon.ico": routeFavicon,

  "/.well-known/api-catalog": routeApiCatalog,
  "/.well-known/agent-card.json": routeAgentCard,
  "/.well-known/http-message-signatures-directory": handleSignatureDirectory,

  "/hit": handleHit,

  "/whoareyou": routeWhoareyou,
  "/whoareyou.json": handleWhoareyouJson,
  [WHOAREYOU_VALUES_URL]: handleWhoareyouValues,
  "/security": routeSecurity,
  "/security.json": handleSecurityJson,
  "/reading": handleReading,
  [READING_LIST_URL]: handleReadingList,
  "/github.json": handleGithubJson,
  "/claims.json": handleClaimsJson,
  "/updates": routeUpdates,
  "/updates.json": handleUpdatesJson,
  "/restore": routeRestore,
  "/garage/dyno": routeDyno,
  [DYNO_PULLS_URL]: handleDynoPulls,
  "/garage/dyno.json": handleDynoJson,
  // /perf shipped as the original name and lived for about an hour. The 301s are
  // not for humans: `agents: true` puts a surface in the MCP resources projection,
  // and _headers caches the well-known cards for 30 days, so an agent can hold the
  // old path long after a deploy could purge it. Same argument as the /images ->
  // /i/ redirects, on a shorter clock.
  "/perf": (_request, _env, _ctx, url) => Response.redirect(url.origin + "/garage/dyno", 301),
  "/perf.json": (_request, _env, _ctx, url) => Response.redirect(url.origin + "/garage/dyno.json", 301),

  "/lens": routeLens,
  "/lens/fetch": handleLensFetch,
  "/lens/shot": handleLensShot,
  "/lens/browser": handleLensBrowser,
  "/lens/wire": handleLensWire,
  "/lens/tools": handleLensTools,
  "/lens/nlweb": handleLensNlweb,
  "/lens/markdown": handleLensMarkdown,
  "/lens/compare.json": handleLensCompare,
  "/lens/census": routeCensus,
  [CENSUS_TABLE_URL]: handleCensusTable,
  "/lens/census.json": handleCensusJson,

  "/mcp": handleSiteMcp,

  // The tools. Top-level, because that is where this site puts utilities: /lens,
  // /photos, /coffee and /reading all live here, while every content page nests.
  // Each tool answers HTML to a browser and a frame to everything else, with an
  // explicit .txt representation alongside — the same contract as the .md twins.
  //
  // /terminal, the console page that showed one /mcp exchange, retired on
  // 2026-09-16. It rendered per request (no twin, no delta, edge-compressed at
  // about q4) to show bytes that came out identical every time, and the exchange
  // it demonstrated reads better from /mcp itself. A 410 rather than a redirect,
  // because no surviving page is the same thing; the body says where to go. One
  // `/terminal*` run_worker_first row covers the bare path and everything under it.
  "/terminal": routeTerminalGone,
  "/terminal/": routeTerminalGone,

  "/finger": handleTool,
  "/finger.txt": handleTool,
  "/radar": handleTool,
  "/radar.txt": handleTool,
  "/dict": handleTool,
  "/dict.txt": handleTool,
  "/cache": handleTool,
  "/cache.txt": handleTool,
  "/agent-ready": handleTool,
  "/agent-ready.txt": handleTool,
  "/encode": handleTool,
  "/encode.txt": handleTool,
  // /photos and /lens already own their HTML pages, so they gain only the frame
  // representation rather than a second competing route.
  "/photos.txt": handleTool,
  "/lens.txt": handleTool,

  "/search": routeSearch,
  "/search.json": handleSearchJson,

  // /ask — NLWeb's REST convention, over the same corpus /search reads. It sits
  // at the top level beside search because NLWeb specifies the path:
  // a client knocks on <origin>/ask and nothing else, so this is one of the few
  // routes here whose SPELLING is load-bearing.
  "/ask": handleAsk,

  // the x402 bot paywall: llms.txt's map is free, the full corpus costs $0.01
  // by machine payment (ungated until X402_PAY_TO is set).
  "/llms-full.txt": handleLlmsFull,

  // the crawl ledger: the month's AI-bot traffic as an invoice, issued
  // monthly, collected never.
  "/ledger": routeLedger,
  [LEDGER_LINES_URL]: handleLedgerLines,
  "/ledger.json": handleLedgerJson,

  // the prefetch activation beacon's receiver (speculation.ts). A credentialless
  // HEAD from the browser when a speculated document is actually navigated to.
  "/ledger/prefetch": handlePrefetchActivation,
  // the ledger read back per path: speculations against activations, so the
  // eager candidates are chosen from what got navigated to (speculation.ts).
  "/ledger/speculation.json": handleSpeculationJson,
  // field Core Web Vitals from /garage/horizon's inline observer (vitals.ts)
  "/ledger/vitals": handleVitals,

  "/writing": routeWritingIndex,

  // webmention: the open web's way to say "I linked to you." The endpoint takes
  // the POST; the approve/decline pair are HMAC-signed host actions (same
  // construction as cal's booking approvals); /inbox displays what I approved.
  "/webmention": handleWebmention,
  "/webmention/approve": handleWebmentionDecision,
  "/webmention/decline": handleWebmentionDecision,
  "/inbox": handleInbox,
  [INBOX_MAIL_URL]: handleInboxMail,

  "/rn": handleRn,
  // /rn has no page of its own to twin, so its Markdown is rendered live from
  // the same payload /rn/tracks serves. This is the URL form; /rn negotiates.
  "/rn.md": handleRnMarkdown,
  "/rn/tracks": handleRnTracks,
  "/rn/tracks.html": handleRnTracksHtml,
  "/rn/admin": handleRnAdmin,
  "/rn/set": handleRnSet,

  // everyone's /pixel-peeper picks, pooled in SOCIAL_DB
  "/pixel-peeper/runs": handlePixelPeeperRun,
  "/pixel-peeper/crowd.json": handlePixelPeeperCrowd,

  // automated visitors sign in, say why they came; SOCIAL_DB again
  "/guestbook": handleGuestbook,
  [GUESTBOOK_ENTRIES_URL]: handleGuestbookEntries,
  "/guestbook.json": handleGuestbookJson,

  "/bot": routeBot,
  "/about": routeTrustPage(renderAboutPage),
  "/now": routeTrustPage(renderNowPage),
  "/contact": routeTrustPage(renderContactPage),
  "/privacy": routeTrustPage(renderPrivacyPage),
  "/developers": routeTrustPage(renderDevelopersPage),
  "/around": routeAround,
  [AROUND_SNAPSHOT_URL]: handleAroundSnapshot,
  "/around/json": handleAroundJson,
  "/around/changes.json": handleAroundChangesJson,

  "/photos": routePhotos,
  "/photos/": routePhotosRedirect,
  "/photos/query.json": handlePhotoQuery,
  // the homepage grid's random twelve, fetched by the inline hydrator
  "/photos/grid.html": handlePhotoGrid,
  "/coffee/availability.json": handleCoffeeAvailability,
  "/run": routeRun,

  // the Apache-styled listings are retired (owner decree 2026-07-02): /photos
  // is the browse surface, so every listing URL 301s there instead of 404ing.
  "/images": routePhotosRedirect,
  "/images/": routePhotosRedirect,
  "/images/full": routePhotosRedirect,
  "/images/full/": routePhotosRedirect,
  "/images/manifest.json": routeImagesManifest,
  "/images/metadata.json": routeImagesMetadata,
  // Root-level text assets, served from their build-time q11 twin. The first
  // three were edge-compressed at ~q4 until 2026-08-31; search-index.json is the
  // one /search fetches on every query, and the largest of them.
  "/search-index.json": routeTextTwin,
  "/llms.txt": routeTextTwin,
  "/sitemap.xml": routeTextTwin,
  "/resume.json": routeTextTwin,

  "/index.html": routeIndexHtml,
  "/": routeHomepage,
};

// The handler for each prefix route. Their ORDER, patterns and the reasons for
// both are in routes.ts's PREFIX_ROUTES; dispatch walks that order.
const PREFIX_HANDLERS: Record<PrefixLabel, RouteHandler> = {
  "/coffee/<path>": routeCoffee,
  "/serendipity/<path>": routeSerendipity,
  "/writing/<slug>": routeWritingPost,
  "/writing/<file>.<ext>": routeTextTwin,
  "/section-icons/<name>.svg": routeTextTwin,
  "/terminal/<anything>": routeTerminalGone,
  // Matches the whole prefix and lets the handler 404 a bad shape, rather than
  // duplicating its hash/width/format grammar here. One regex, in rn.ts, is
  // what keeps this from becoming an open image proxy.
  "/rn/art/<hash>-<width>-<v>.<ext>": handleRnArt,
  "/images/meta/<stem>.json": routeImagesMeta,
  "/images/<index>.json": routeTextTwin,
  "/<page>.md": routeTextTwin,
  "/<path>.src.<ext>": routeSourceTwin,
  "/.well-known/<card>": routeTextTwin,
  "/images/full/<key>": servePhotoFromR2,
  "/images/<thumb>": routeImageThumb,
  "/og/video/<clip>": (request: SiteRequest, env: Env, _ctx: ExecutionContext, url: URL) => serveOgVideo(request, env.ASSETS, url),
  // A sub-resource under a static section (images, ask.js, /dotfiles/macos.sh)
  // is matched out by serveStaticPage's extension test and passes straight
  // through to the asset layer.
  "/garage/<page>": routeStaticPage,
  "/lwe/<page>": routeStaticPage,
  "/pixel-peeper/<page>": routeStaticPage,
  "/access": routeStaticPage,
  "/dotfiles": routeStaticPage,
  "/friends": routeStaticPage,
  "/a/<asset>": routeShellAsset,
};

// The pipeline every request meets (dispatch.ts), handed the handlers above.
// Self-dispatch and the album pages are armed there, from routes.ts and
// albums.ts, so neither needs a wrapper in the tables.
const { serveWorkerRequest, withSelfFetch } = createDispatch({
  exact: EXACT_HANDLERS,
  prefix: PREFIX_HANDLERS,
  album: routeAlbum,
  calHost: routeCalHost,
});

// These two applications (cal and serendipity) remain separate source modules,
// but the public route boundary is owned by this Worker. Keeping the delegation
// here means the app-specific cache, auth, and persistence policies stay local
// to each module.
//
// The one exception is the booking page itself. GET /coffee is a BUILT document
// since 2026-09-30 (build.ts step 5b bakes cal's bookingPage), served here with
// the page policy every generated document takes, and its slot list arrives
// from /coffee/slots.html, which cal still renders per request. Where no bake is
// staged (bun run dev serves the unbuilt tree) cal renders the same shell.
async function routeCoffee(request: SiteRequest, env: Env, ctx: ExecutionContext, url: URL) {
  if ((request.method === "GET" || request.method === "HEAD") && url.pathname === "/coffee") {
    return serveBuiltPage(request, env, url, {
      headers: { "cache-control": PAGE_CACHE_CONTROL, link: SHELL_PRELOAD_LINK, "referrer-policy": "strict-origin-when-cross-origin" },
      live: () => calWorker.fetch(request, env, ctx),
    });
  }
  return calWorker.fetch(request, env, ctx);
}

async function routeCalHost(request: SiteRequest, env: Env, ctx: ExecutionContext, url: URL) {
  const path = url.pathname.replace(/(?<!\/)\/+$/, "") || "/";
  if (path === "/") return noStoreRedirect("https://aadhar.sh/coffee");

  const workLink = Boolean(env.WORK_CALENDAR_SLUG) && path === `/${env.WORK_CALENDAR_SLUG}`;
  const calendarLink = Boolean(env.CALENDAR_LINK_SLUG) && path === `/${env.CALENDAR_LINK_SLUG}`;
  if (workLink || calendarLink) {
    try {
      let href: string;
      if (workLink) {
        // The stored secret is always the calendar.app.google SHORT link — the
        // stable, trusted seed. But that short link costs the visitor an extra
        // browser round trip: it 30x-bounces to the full calendar.google.com
        // appointment URL. We resolve that bounce server-side once, cache the
        // final URL in KV, and redirect straight to it — collapsing two
        // client-visible navigations into one. If resolution fails for any
        // reason, we fall back to the short link, so behavior never regresses.
        const seed = new URL(env.WORK_CALENDAR_URL || "");
        if (seed.protocol !== "https:" || seed.hostname !== "calendar.app.google") {
          throw new Error("unexpected work-calendar target");
        }
        href = (await resolveWorkCalendar(seed.href, env, ctx)) || seed.href;
      } else {
        // CALENDAR_LINK_URL is stored as the full calendar.google.com
        // appointment URL, so there is no short-link bounce to resolve or cache.
        href = env.CALENDAR_LINK_URL || "";
        if (!isResolvedCalendarUrl(href)) throw new Error("unexpected calendar-link target");
      }
      // A link-preview bot gets our card instead of following Google's to a
      // generic one; people keep the redirect (lib/link-preview.ts).
      if (isLinkPreviewBot(request.headers.get("user-agent"))) {
        return new Response(
          previewCardHtml({
            ...WORK_CALENDAR_CARD,
            url: `https://${CAL_HOST.host}${path}`,
            href,
          }).html,
          {
            headers: {
              "content-type": "text/html; charset=utf-8",
              "cache-control": "no-store",
              "referrer-policy": "no-referrer",
            },
          },
        );
      }
      return noStoreRedirect(href);
    } catch {
      // Fail closed: an absent or malformed target must not become an open
      // redirect, and should not reveal whether the slug was correct.
      return new Response("not found", { status: 404 });
    }
  }

  // Keep the existing legacy Cal endpoint behavior for /coffee, /slots, and
  // signed host actions while the alias remains a separate exact path.
  return routeCoffee(request, env, ctx, url);
}

function noStoreRedirect(location) {
  return new Response(null, {
    status: 302,
    headers: {
      location,
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
    },
  });
}

// The final calendar.google.com URL a calendar.app.google short link resolves
// to, cached so only the first visitor after a TTL window pays the resolution
// latency. 24h is well inside how long Google keeps an appointment-schedule URL
// stable, and a miss just re-resolves — never a hard failure.
const WORK_CAL_CACHE_KEY = "workcal:resolved";
const WORK_CAL_TTL = 86400; // 24h

// Resolve the short link to its full destination, reading/writing the KV cache.
// Returns a validated calendar.google.com URL string, or null (caller falls
// back to the short link). Never throws.
async function resolveWorkCalendar(shortUrl: string, env: Env, ctx: ExecutionContext) {
  if (env.RN_KV) {
    try {
      // No cacheTtl, and the reason is specific to this key rather than a habit.
      // It is the only KV value here written WITH an expirationTtl, and KV caches
      // negative lookups on the same timer, so a colo that reads it in the moment
      // after the 24h window lapses would pin the miss: every visitor for the rest
      // of that window re-walks the redirect chain and re-writes, which costs more
      // than the cold read it was meant to save. Whether the colo's own write
      // clears that miss is not documented either way, and this route is a shared
      // booking link, so two visits landing at one colo inside any window worth
      // setting is the rare case rather than the common one. Measure the
      // negative-lookup behaviour before revisiting.
      const cached = await env.RN_KV.get(WORK_CAL_CACHE_KEY);
      if (cached && isResolvedCalendarUrl(cached)) return cached;
    } catch {
      // A KV failure falls through to resolving the calendar URL live.
    }
  }
  const resolved = await followToCalendar(shortUrl);
  if (resolved && env.RN_KV) {
    // Warm the cache off the response path when we can; the visitor should not
    // wait on the KV write.
    const write = env.RN_KV.put(WORK_CAL_CACHE_KEY, resolved, { expirationTtl: WORK_CAL_TTL });
    if (ctx && ctx.waitUntil) ctx.waitUntil(write.catch(() => {}));
    else {
      try {
        await write;
      } catch {
        // A failed cache write means the next visit resolves the URL again.
      }
    }
  }
  return resolved;
}

// Follow the short link's 30x chain by header only (redirect: "manual"), never
// fetching the heavy calendar page body. Stops as soon as it lands on
// calendar.google.com. Bounded hops + timeout so a slow/hostile upstream can't
// stall the redirect. Identifies honestly as AadharshBot.
async function followToCalendar(startUrl) {
  let current = startUrl;
  for (let hop = 0; hop < 4; hop++) {
    let resp;
    try {
      resp = await fetch(current, {
        method: "GET",
        redirect: "manual",
        headers: { "user-agent": BOT_UA },
        signal: AbortSignal.timeout(4000),
      });
    } catch {
      return null;
    }
    if (resp.status < 300 || resp.status >= 400) return null; // not a redirect; give up
    const loc = resp.headers.get("location");
    if (!loc) return null;
    try {
      current = new URL(loc, current).href;
    } catch {
      return null;
    }
    if (isResolvedCalendarUrl(current)) return current;
  }
  return null;
}

function isResolvedCalendarUrl(href) {
  try {
    const u = new URL(href);
    return u.protocol === "https:" && u.hostname === "calendar.google.com";
  } catch {
    return false;
  }
}

// The dashboard's plain GET is a built document since 2026-09-25, with its
// events as an island (serendipity.ts says why). It keeps serendipity's own CSP,
// whose img-src admits the cover proxy's https fallback, with the build's hashes
// in place of 'unsafe-inline', so withSecurityHeaders sees a bespoke policy and
// leaves it. The headers go in through serveStaticPage rather than through
// withSerendipitySecurityHeaders, because that REBUILDS the Response from an
// object init, which drops encodeBody on a precompressed body and double-encodes
// it (gotcha 13). A flash ?msg= view and every other path stay live, and so does
// local dev, where no bake is staged and the build map has no entry. A HEAD takes
// the built page too: until 2026-12-15 it rendered live from D1, so it carried
// other headers than the GET and was a 500 where D1 has no tables.
async function routeSerendipity(request: SiteRequest, env: Env, ctx: ExecutionContext, url: URL) {
  // The readable twin of a built page here (/serendipity/mcp-info.src.html),
  // which that page's own first line names as its View Source. This prefix wins
  // before the generic "/<path>.src.<ext>" row, and handleSerendipity has no
  // such file, so it answered 404 until 2026-09-26.
  if (/^\/serendipity\/[^/]+\.src\.html$/i.test(url.pathname)) return methodGuard(request, ["GET"]) ?? servePrecompressedAsset(request, env, url);
  // The dashboard's plain GET and the agents page, both built at deploy; a
  // flash ?msg= belongs to the dashboard only.
  const built = (url.pathname === "/serendipity" && !url.searchParams.has("msg")) || url.pathname === SERENDIPITY_MCP_INFO;
  if ((request.method === "GET" || request.method === "HEAD") && built) {
    const hashes = scriptHashesFor(url.pathname);
    if (hashes) {
      const scriptSrc = ["'self'", ...hashes.map((h) => `'sha256-${h}'`)].join(" ");
      const response = await serveStaticPage(request, env, url, {
        headers: { ...SERENDIPITY_SECURITY_HEADERS, ...GENERATED_PAGE_HEADERS, "content-security-policy": serendipityCsp(scriptSrc) },
      });
      if (response.status !== 404) return response;
      try {
        await response.body?.cancel();
      } catch {
        // Cancel only frees a body nobody reads; one already closed has nothing to free.
      }
    }
  }
  const response = await handleSerendipity(request, env, ctx, url);
  return withSerendipitySecurityHeaders(response);
}

// /favicon.ico — serve the inline traffic-cone SVG directly. without this,
// legacy/bot probes for /favicon.ico would fetch the full homepage.
function routeFavicon() {
  return new Response(
    `<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'><rect x='4' y='25' width='24' height='3' rx='0.5' fill='#1a1a1a'/><path d='M 16 4 L 9 25 L 23 25 Z' fill='#ff6600'/><path d='M 11.3 18 L 20.7 18 L 21.7 21 L 10.3 21 Z' fill='#ffffff'/><path d='M 13.7 11 L 18.3 11 L 19 13 L 13 13 Z' fill='#ffffff'/></svg>`,
    { headers: { "content-type": "image/svg+xml; charset=utf-8", "cache-control": "public, max-age=31536000, immutable" } },
  );
}

// Agent-discovery docs: extensionless files need the Worker to name their type.
// RFC 9727 section 7.4 registers the profile parameter that marks a linkset as
// an API catalog; public/_headers carries the same value.
const API_CATALOG_TYPE = 'application/linkset+json; profile="https://www.rfc-editor.org/info/rfc9727"';
function routeApiCatalog(request: SiteRequest, env: Env) {
  return serveFreshAsset(request, env, API_CATALOG_TYPE);
}

function routeAgentCard(request: SiteRequest, env: Env) {
  return serveFreshAsset(request, env, "application/json; charset=utf-8");
}

function routePhotosRedirect(_request, _env, _ctx, url) {
  return Response.redirect(url.origin + "/photos", 301);
}

// /terminal retired 2026-09-16 (the comment on its EXACT_HANDLERS rows says
// why). 410 rather than 404 so a bookmark or an old link reads as "removed on
// purpose" and is told where the thing it wanted now lives. Cached a day: the answer will not change.
function routeTerminalGone() {
  return new Response(
    "410 Gone: the /terminal console page retired on 2026-09-16.\n\n" +
      "What it showed is the live exchange: POST https://aadhar.sh/mcp (JSON-RPC, tools/list then tools/call).\n" +
      "The catalogue as a document: https://aadhar.sh/.well-known/mcp/server-card.json\n" +
      "Every tool also answers a plain GET at its own path: /finger, /photos, /lens, /radar, /dict, /cache, /agent-ready, /encode\n",
    {
      status: 410,
      headers: {
        "content-type": "text/plain; charset=utf-8",
        "cache-control": "public, max-age=86400",
        "x-robots-tag": "noindex",
      },
    },
  );
}

function routeWritingPost(request: SiteRequest, env: Env, ctx: ExecutionContext, url: URL) {
  const slug = url.pathname.slice("/writing/".length);
  return serveBuiltPage(request, env, url, {
    headers: WRITING_PAGE_HEADERS,
    live: () => handleWritingPost(request, slug, env, ctx),
  });
}

// stale-while-revalidate rather than must-revalidate, matching the `/garage/*` and
// `/lwe/*` rules in _headers and for the same reason: it is the difference between a
// page that can be its own compression dictionary and one whose offer every browser
// throws away. The window is also the dictionary's lifetime. See the long note there,
// and the measured policy table in lib/assets.ts.
const GENERATED_PAGE_HEADERS = {
  "cache-control": PAGE_CACHE_CONTROL,
  "link": SHELL_PRELOAD_LINK,
};

const UTILITY_SHELL_HEADERS = {
  "cache-control": "public, max-age=300, s-maxage=300",
  "link": SHELL_PRELOAD_LINK,
};

function routeRun(request: SiteRequest, env: Env, ctx: ExecutionContext, url: URL) {
  // A command answers with its own redirect; the bare page is noindex.
  return serveBuiltPage(request, env, url, {
    headers: { ...UTILITY_SHELL_HEADERS, "x-robots-tag": "noindex" },
    divert: () => (url.searchParams.get("cmd") ? handleRun(request, env, ctx, url) : null),
  });
}

// A query answers HTML and keeps its own headers: the twin describes the form
// and names /search.json for results, and it has no rendering of one query. The
// bare form's Markdown twin is noindex while its HTML carries no robots header,
// which is how this route has always answered, so the noindex is declared for
// the negotiated request alone.
function routeSearch(request: SiteRequest, env: Env, ctx: ExecutionContext, url: URL) {
  return serveBuiltPage(request, env, url, {
    headers: wantsMarkdown(request) ? { ...UTILITY_SHELL_HEADERS, "x-robots-tag": "noindex" } : UTILITY_SHELL_HEADERS,
    divert: () => (url.searchParams.get("q") ? handleSearch(request, env, ctx, url) : null),
  });
}

// /security is a built document since 2026-09-16 (security.ts's header says
// why); the three per-connection values it shows arrive from /security.json.
// Its Markdown twin carries the page's own noindex, as every representation of a
// built page carries its policy (lib/built-page.ts): a Markdown rendering of a
// noindex page should not be the indexable copy of it. The live arm is for `bun
// run dev`, which stages no bake; the build refuses to ship without the file.
const PRIVATE_PAGE_HEADERS = {
  ...GENERATED_PAGE_HEADERS,
  "x-robots-tag": "noindex",
  "referrer-policy": "strict-origin-when-cross-origin",
};

function routeSecurity(request: SiteRequest, env: Env, _ctx: ExecutionContext, url: URL) {
  return serveBuiltPage(request, env, url, { headers: PRIVATE_PAGE_HEADERS, live: () => renderSecurityCenter() });
}

// /whoareyou is a built document since 2026-09-25, with its per-request values
// as an island from /whoareyou/values.html (whoareyou.ts says why and what moved).
// Same shape as routeSecurity above, down to the twin carrying the page's noindex.
function routeWhoareyou(request: SiteRequest, env: Env, _ctx: ExecutionContext, url: URL) {
  return serveBuiltPage(request, env, url, { headers: PRIVATE_PAGE_HEADERS, live: () => renderWhoareyouPage() });
}

// /garage/dyno is a built document since 2026-09-25, with its chart and table as
// an island from /garage/dyno/pulls.html (dyno.ts says why). It takes the same
// headers as the other garage pages, since the shell only moves on a deploy.
function routeDyno(request: SiteRequest, env: Env, _ctx: ExecutionContext, url: URL) {
  return serveBuiltPage(request, env, url, { headers: GENERATED_PAGE_HEADERS, live: () => renderDynoPage() });
}

// /lens/census is a built document since 2026-09-25 (census.ts says why). The
// owner's ?refresh=KEY view renders live and whole, because its banner belongs
// to the request that asked for the sweep. /inbox is the same shape, and its
// route lives in inbox.ts so the contract suite can call it (gotcha 16).
function routeCensus(request: SiteRequest, env: Env, ctx: ExecutionContext, url: URL) {
  return serveBuiltPage(request, env, url, {
    headers: { ...GENERATED_PAGE_HEADERS, "x-robots-tag": "index" },
    divert: () => (url.searchParams.has("refresh") ? handleCensus(request, env, ctx, url) : null),
    live: () => renderCensusPage(),
  });
}

// /ledger and /around are built documents since 2026-09-25, each with its live
// half as an island (ledger.ts and around.ts say why). The dev fallback is the
// same as routeDyno's.
function routeLedger(request: SiteRequest, env: Env, _ctx: ExecutionContext, url: URL) {
  return serveBuiltPage(request, env, url, { headers: GENERATED_PAGE_HEADERS, live: () => renderLedgerPage() });
}

// The owner's ?bust=SECRET still works at the page URL: it re-crawls and
// overwrites this colo's cached snapshot before the shell goes out, so the
// island the shell then fetches is the new crawl. A wrong or absent secret does
// nothing and the static page is served as usual.
async function routeAround(request: SiteRequest, env: Env, _ctx: ExecutionContext, url: URL) {
  if (url.searchParams.has("bust")) {
    const busted = await refreshAroundSnapshot(request, env, url);
    try {
      await busted?.body?.cancel();
    } catch {
      // Cancel only frees a body nobody reads; one already closed has nothing to free.
    }
  }
  return serveBuiltPage(request, env, url, {
    headers: { ...GENERATED_PAGE_HEADERS, "x-robots-tag": "noindex" },
    live: () => renderAroundPage(),
  });
}

function routeLens(request: SiteRequest, env: Env, ctx: ExecutionContext, url: URL) {
  // A target-bearing Lens response spends crawler/browser budget and contains
  // third-party data, so it remains the live no-store Worker path. The bare,
  // deterministic shell is now a built q11/DCZ/304 static page.
  return serveBuiltPage(request, env, url, {
    headers: GENERATED_PAGE_HEADERS,
    divert: () => (url.searchParams.get("url") ? handleLens(request, env, ctx, url) : null),
  });
}

function routeWritingIndex(request: SiteRequest, env: Env, ctx: ExecutionContext, url: URL) {
  return serveBuiltPage(request, env, url, {
    headers: WRITING_PAGE_HEADERS,
    live: () => handleWritingIndex(request, env, ctx),
  });
}

// /photos and /bot are in the generated-page tier, same shape as /writing above:
// the build emits their HTML (build.ts step 1e), so they earn the q11 twin and
// the dcz delta tiers, and the dynamic handler stays as the fallback for a build
// that somehow shipped without them. Both are build-renderable because /photos
// renders from the bundled pool plus the committed alt.json, and /bot's
// renderBotPage() takes no arguments at all.
//
// /photos gets a SHORTER stale window than the rest. The generated policy's 7 days is
// free for a garage page, which changes when something is written; /photos changes
// every time a photo is added, and a returning browser inside the window lists the
// older set. A day bounds that while still leaving a dictionary lifetime long enough
// to matter for the repeat visit dictionaries exist for. Owner call, 2026-07-29.
const PHOTOS_PAGE_HEADERS = {
  ...GENERATED_PAGE_HEADERS,
  "cache-control": "public, max-age=0, s-maxage=86400, stale-while-revalidate=86400",
};

// /updates and /restore: generated at deploy, dynamic handler as the 404 fallback.
// Same shape as /photos and /writing. They take the standard generated policy — no
// shortened window like /photos needs, because their data cannot change between
// deploys, so a stale copy inside the 7 days is a copy of the same log.
function routeUpdates(request: SiteRequest, env: Env, ctx: ExecutionContext, url: URL) {
  return serveBuiltPage(request, env, url, {
    headers: GENERATED_PAGE_HEADERS,
    live: () => handleWindowsUpdate(request, env, ctx),
  });
}

function routeRestore(request: SiteRequest, env: Env, ctx: ExecutionContext, url: URL) {
  return serveBuiltPage(request, env, url, {
    headers: GENERATED_PAGE_HEADERS,
    live: () => handleSystemRestore(request, env, ctx),
  });
}

function routePhotos(request: SiteRequest, env: Env, ctx: ExecutionContext, url: URL) {
  return serveBuiltPage(request, env, url, {
    headers: PHOTOS_PAGE_HEADERS,
    live: () => handlePhotos(request, env, ctx),
  });
}

function routeAlbum(album: Album, request: SiteRequest, env: Env, ctx: ExecutionContext, url: URL) {
  return serveBuiltPage(request, env, url, {
    headers: PHOTOS_PAGE_HEADERS,
    live: () => handleAlbum(album, request, env, ctx),
  });
}

function routeBot(request: SiteRequest, env: Env, ctx: ExecutionContext, url: URL) {
  return serveBuiltPage(request, env, url, {
    headers: GENERATED_PAGE_HEADERS,
    live: () => handleBotPage(request, env, ctx),
  });
}

// The trust pages (trust.ts) are fixed documents: build.ts bakes each one, and
// the live render is the fallback for a tree that staged nothing.
function routeTrustPage(render: () => Promise<Response>): RouteHandler {
  return (request: SiteRequest, env: Env, _ctx: ExecutionContext, url: URL) =>
    serveBuiltPage(request, env, url, {
      headers: GENERATED_PAGE_HEADERS,
      live: () => render(),
    });
}

const WRITING_PAGE_HEADERS = {
  ...GENERATED_PAGE_HEADERS,
  "link": `${SHELL_PRELOAD_LINK}, </webmention>; rel="webmention"`,
};

// The staged manifest and its q11 twin (build.ts step 1e), with the live handler
// as the 404 fallback for a tree that staged nothing, which is `bun run dev`.
// IMAGES_MANIFEST_HEADERS overrides the one-year immutable cache _headers puts on
// /images/*; photos.ts carries the measurement and the reason.
async function routeImagesManifest(request: SiteRequest, env: Env, _ctx: ExecutionContext, url: URL) {
  const response = await servePrecompressedAsset(request, env, url, { headers: IMAGES_MANIFEST_HEADERS });
  if (response.status !== 404) return response;
  try {
    await response.body?.cancel();
  } catch {
    // Cancel only frees a body nobody reads; one already closed has nothing to free.
  }
  return handleImagesManifest();
}

function routeImagesMetadata(request: SiteRequest, env: Env, _ctx: ExecutionContext, url: URL) {
  return servePrecompressedAsset(request, env, url, {
    headers: { "cache-control": "public, max-age=60, s-maxage=60, must-revalidate" },
    notFoundBody: '{"error":"not found"}',
    notFoundType: "application/json; charset=utf-8",
  });
}

function routeImagesMeta(request: SiteRequest, env: Env, _ctx: ExecutionContext, url: URL) {
  return servePrecompressedAsset(request, env, url, {
    notFoundBody: '{"error":"not found"}',
    notFoundType: "application/json; charset=utf-8",
  });
}

// A page with an og:video clip answers the two preview fetchers that play one
// with a rewritten copy of its plain asset (lib/og-video.ts), and null for
// everyone else. The plain asset, because the dcz and q11 bodies
// serveStaticPage hands back are already compressed and a rewriter can't read
// them. Workers Cache never sees these requests (lib/cache.ts bails on them).
async function ogVideoPage(request: SiteRequest, env: Env, url: URL): Promise<Response | null> {
  const video = request.method === "GET" ? ogVideoFor(url.pathname, request.headers.get("user-agent")) : null;
  if (!video) return null;
  const page = await env.ASSETS.fetch(new Request(url.toString(), { headers: { "accept-encoding": "identity" } }));
  if (page.ok && (page.headers.get("content-type") ?? "").startsWith("text/html")) return withOgVideo(page, url.origin, video);
  return page;
}

async function routeStaticPage(request: SiteRequest, env: Env, _ctx: ExecutionContext, url: URL) {
  return (await ogVideoPage(request, env, url)) ?? serveStaticPage(request, env, url);
}

function routeShellAsset(request: SiteRequest, env: Env, _ctx: ExecutionContext, url: URL) {
  return servePrecompressedShell(request, env, url);
}

// The q11 twin for a static text asset outside /a/ and outside any page
// prefix. The reasoning, and the measurement that put these behind the
// Worker, is on servePrecompressedAsset.
function routeTextTwin(request: SiteRequest, env: Env, _ctx: ExecutionContext, url: URL) {
  return servePrecompressedAsset(request, env, url);
}

// A readable twin: a 302 to the repository for the ones git serves byte for
// byte (lib/repo-twins.ts), the build's copy for the rest.
function routeSourceTwin(request: SiteRequest, env: Env, _ctx: ExecutionContext, url: URL) {
  return repoTwinRedirect(url.pathname) ?? servePrecompressedAsset(request, env, url);
}

// legacy thumbnail URLs (/images/<stem>.<ext>[?v=N]) 301 into their content-
// addressed /i/ twins, so every old link, bookmark, and cached page keeps
// resolving for at least a year after the hash cutover. Unknown names fall
// through to the asset layer with the 404 cache-clamp.
async function routeImageThumb(request: SiteRequest, env: Env, _ctx: ExecutionContext, url: URL) {
  const m = url.pathname.match(/^\/images\/([^/]+?)(-400)?\.(avif|jpe?g)$/i);
  if (m) {
    const [, stem, small, ext] = m;
    const h = (await getThumbHashes(env))[stem];
    const isJpg = /^jpe?g$/i.test(ext);
    const key = small ? "s" : isJpg ? "j" : "a";
    if (h && h[key]) {
      const name = small ? `${stem}-400.${h[key]}.avif` : `${stem}.${h[key]}.${isJpg ? "jpg" : "avif"}`;
      return new Response(null, {
        status: 301,
        headers: {
          "location": `${url.origin}/i/${name}`,
          "cache-control": "public, max-age=86400",
        },
      });
    }
  }
  return serveAssetWith404Clamp(request, env);
}

function routeIndexHtml(_request, _env, _ctx, url) {
  url.pathname = "/";
  return Response.redirect(url.toString(), 301);
}

// `/` is a static document. Everything that varied per request left it (home.ts's
// header says where each piece went), so it takes the same path as /garage and
// /lwe: a q11 twin, a dcz delta against the page dictionary, and a real validator
// that answers 304.
//
// The policy is the ordinary generated-page one, and the whole point is that `/`
// is not special. It held `private, no-cache, must-revalidate` until 2026-07-31,
// from the era when the document was SSR'd per request, and that exception had
// two costs:
//
// COST ONE: no-cache bars reuse without revalidation, which is exactly the
// permission RFC 9842 requires, so Chromium refuses to keep a dictionary offered
// under it (measured across eight policies — the table lives in lib/assets.ts and
// tools/check-dictionary-support.ts). That left `/` as the ONE page outside the
// per-page dictionary tier, taking the family corpus's 6.3% where every other page
// gets 93-97%. Measured against production 2026-07-31: 8,780 B plain q11 versus
// 8,225 B against the family dictionary.
//
// COST TWO: no shared cache may hold it, so every single front-door hit runs the
// worker. Measured the same day from SJC, the 103-to-200 window (which IS the
// worker's think time) was 8.5-18.8 ms warm, with cold-isolate samples near 130 ms.
// Small, but paid on every visit including the cold external arrival that is the
// one navigation nothing can prerender.
//
// What the exception was buying was a front door that revalidates every time.
// `max-age=0` keeps that for the BROWSER: it still revalidates on every navigation
// and still answers 304 off the ETag. What changes is that a shared cache may
// serve the document, and may serve it stale inside the swr window. Priced
// deliberately: the document is identical for everyone, the per-visit parts
// (tracks, the random twelve, the visit count) are separate no-store fragments,
// and a deploy purges the edge, so the stale window in practice is bounded by the
// next deploy rather than by the header. swr is 604800 because Chromium sizes a
// registered dictionary's LIFETIME from that window, so shortening it would
// quietly re-break cost one.
//
// The /hit beacon is unaffected: it is a separate request, and the homepage's
// inline beacon defers to prerenderingchange on a speculative load.
// SHELL_PRELOAD_LINK first, then discovery. Cloudflare Early Hints harvests only
// the rel=preload entries out of this header and replays them as a 103, and
// without them here `/` was the ONE page on the site not getting that 103.
// Measured against production 2026-07-30: /whoareyou answered
//   HTTP/2 103
//   link: </a/luna.*.css>; as=style; rel=preload, </a/nav.*.js>; as=script; rel=preload
// and `/` answered with the ten discovery links and no preload at all.
//
// The 103 is close to inert on `/` itself: its 103-to-200 window is 8.5-18.8 ms,
// too short to complete the preload (shell-assets.ts has the measurement). The
// reasons to keep emitting the pair are the cold-isolate tail and that Cloudflare
// harvests these preloads for the 103 it replays on the routes that DO think. Do
// not re-derive a homepage win from it.
const HOMEPAGE_HEADERS = {
  ...GENERATED_PAGE_HEADERS,
  "link": `${SHELL_PRELOAD_LINK}, ${HOMEPAGE_DISCOVERY_LINK}`,
};

// HEAD does not fork here: both methods take the GET's own code, which decides
// the header set once. A hand-written HEAD header set (the retired
// homepageHeadResponse) drifted the way a duplicate on an unwatched path does:
// its markdown branch omitted x-markdown-tokens, which the GET sends. It hid
// because `/` is in
// CACHEABLE_PATHS (routes.ts) and the predicate admits HEAD, so a plain HEAD is
// answered from the stored GET entry; only the MARKDOWN head, which bails the
// cache, ever reached the duplicate.
async function routeHomepage(request: SiteRequest, env: Env, ctx: ExecutionContext, url: URL) {
  if (wantsMarkdown(request)) return serveMarkdown(request, env);
  const video = await ogVideoPage(request, env, url);
  if (video) return video;
  // warm the grid fragment's two memoised maps behind the document (home.ts says why)
  ctx.waitUntil(warmGridData(env));
  return serveStaticPage(request, env, url, { headers: HOMEPAGE_HEADERS });
}
