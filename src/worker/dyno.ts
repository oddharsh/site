import { BOT_UA } from "./lib/botauth.ts";
import { swrKV } from "./lib/cache.ts";
import { lunaPage } from "./lib/chrome.ts";
import { html, unsafeHtml } from "./lib/html.ts";
import { PENDING, isPending, island, islandResponse, islandScript } from "./lib/island.ts";
import { asNumber } from "./lib/parse.ts";
import { esc, jsonResponse } from "./lib/http.ts";
import { span } from "./lib/trace.ts";
import seed from "./dyno-seed.json" with { type: "json" };
import { DYNO_PULLS_URL } from "./routes.ts";

// The machine-owned branch. `perf-history.yml` appends one line on nights with
// commits in the last 25 hours and force-pushes nothing; /garage/dyno only ever reads.
//
// A BRANCH rather than D1 or a commit to main, and the reason is the repo's own
// rules rather than preference. `main` carries a ruleset with zero bypass
// actors, so no workflow may push to it; D1 writes need a Cloudflare Edit token,
// and CI's Cloudflare token is read-only by rule. A branch outside both
// rulesets (main's and production's) is the only write target a nightly job can
// reach without weakening something load-bearing.
const HISTORY_URL = "https://raw.githubusercontent.com/oddharsh/site/perf-history/history.jsonl";

const KV_KEY = "dyno:history";
const KV_TTL = 6 * 3600; // the source updates once a night; 6h is generous
const FETCH_BUDGET_MS = 3000;

// Rows come back stale-while-revalidate. The isValid guard is load-bearing: a
// GitHub outage that returned an empty array would otherwise overwrite a good
// cached history with nothing, and this page's entire value is the part of the
// series that already happened.
async function readHistory(env, ctx) {
  const rows = await swrKV(env, ctx, KV_KEY, KV_TTL, () => fetchHistory(), {
    cacheTtl: 300,
    isValid: (v) => Array.isArray(v) && v.length > 0,
  });
  return Array.isArray(rows) ? rows : [];
}

async function fetchHistory() {
  // Attributes are set on the span object rather than passed up front, because
  // the only things worth recording here (how many rows came back, whether
  // GitHub answered) are not known until after the fetch.
  return span("dyno.fetch", async (s) => {
    let res;
    try {
      res = await fetch(HISTORY_URL, {
        headers: { "user-agent": BOT_UA, accept: "text/plain" },
        signal: AbortSignal.timeout(FETCH_BUDGET_MS),
      });
    } catch (e) {
      s.setAttribute("dyno.outcome", "unreachable");
      return null;
    }
    s.setAttribute("dyno.status", res.status);
    if (!res.ok) {
      s.setAttribute("dyno.outcome", "http-error");
      return null;
    }
    const text = await res.text();
    const rows: any[] = [];
    let malformed = 0;
    for (const line of text.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      // One malformed line must not cost the whole series. The file is
      // append-only from a single writer, so a bad line means an interrupted
      // push, and the rows around it are still true.
      try {
        rows.push(JSON.parse(trimmed));
      } catch {
        malformed++;
      }
    }
    s.setAttribute("dyno.rows", rows.length);
    if (malformed) s.setAttribute("dyno.malformed", malformed);
    s.setAttribute("dyno.outcome", "ok");
    return rows;
  });
}

// Seed rows are hand-entered history from tools/perf-budget.ts's baseline
// comment; nightly rows are measured. Merging them here rather than seeding the branch
// keeps every hand-entered number in the repo, where a PR review can see it.
// Dedupe on ts so a nightly row always wins over a seeded one for the same day.
export function mergeHistory(nightly) {
  const byTs = new Map();
  for (const r of seed) byTs.set(r.ts, r);
  for (const r of nightly) if (r && r.ts) byTs.set(r.ts, r);
  return [...byTs.values()].sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0));
}

const W = 620,
  H = 210,
  PAD_L = 46,
  PAD_R = 12,
  PAD_T = 14,
  PAD_B = 26;
const PLOT_W = W - PAD_L - PAD_R;
const PLOT_H = H - PAD_T - PAD_B;

const kib = (b) => b / 1024;
const day = (ts) => Date.parse(`${ts}T00:00:00Z`);

// Time-proportional X, not index-proportional. A gap in the series is a gap in
// the chart, which is the honest rendering: the nightly job skips days with no
// commits (it should — measuring an unchanged tree twice adds a point and no
// information), so evenly spacing the points would draw a steady cadence the
// data does not have.
function scales(rows, pick) {
  const xs = rows.map((r) => day(r.ts));
  const ys = rows.map(pick).filter((v) => asNumber(v) !== null);
  const x0 = Math.min(...xs),
    x1 = Math.max(...xs);
  const yMax = Math.max(...ys) * 1.12;
  return {
    x: (ts) => PAD_L + (x1 === x0 ? PLOT_W : ((day(ts) - x0) / (x1 - x0)) * PLOT_W),
    y: (v) => PAD_T + PLOT_H - (v / yMax) * PLOT_H,
    yMax,
  };
}

function polyline(rows, sc, pick, cls) {
  const pts = rows.filter((r) => asNumber(pick(r)) !== null).map((r) => `${sc.x(r.ts).toFixed(1)},${sc.y(pick(r)).toFixed(1)}`);
  return pts.length < 2 ? "" : `<polyline class="${cls}" points="${pts.join(" ")}"/>`;
}

// Every point carries a <title>, which is the whole hover story on a chart with
// no JavaScript: the browser draws the tooltip natively. Hand-entered points get
// a wider dot because they are the ones with a note worth reading.
function dots(rows, sc, pick, cls) {
  return rows
    .filter((r) => asNumber(pick(r)) !== null)
    .map(
      (r) =>
        `<circle class="${cls}" cx="${sc.x(r.ts).toFixed(1)}" cy="${sc.y(pick(r)).toFixed(1)}" r="${r.source === "baseline-note" ? "3.2" : "1.7"}"><title>${esc(`${r.ts} · ${kib(pick(r)).toFixed(1)} KiB · ${r.sha}${r.note ? `: ${r.note}` : ""}`)}</title></circle>`,
    )
    .join("");
}

function chart(rows, pending) {
  // Three series on one axis. They span 58-666 KiB (2026-10-16), close enough
  // that a shared axis reads fine and far better than three stacked charts: the whole
  // question this page answers is how the parts move against each other.
  const series = [
    { key: "pages_br", cls: "s-pages", label: "all pages, Brotli" },
    { key: "worker_gzip", cls: "s-worker", label: "worker bundle, gzip" },
    { key: "assets_br", cls: "s-assets", label: "client assets, Brotli" },
  ];
  // The placeholder model (PENDING_ROWS below) carries no dates and no numbers,
  // so it draws the frame alone: the same viewBox, grid and legend, with no
  // lines and no tick values. That keeps the swap to the live chart from moving
  // anything, and it is not a guess at the series.
  const sc = pending
    ? { x: () => PAD_L, y: (v) => PAD_T + PLOT_H - v * PLOT_H, yMax: 1 }
    : scales(rows, (r) => Math.max(r.pages_br ?? 0, r.worker_gzip ?? 0, r.assets_br ?? 0));

  // The seeded prefix is drawn dashed. A number typed into a code comment and a
  // number a runner measured last night are not the same kind of fact, and a
  // chart that renders them identically is lying about which half of its own
  // history it can stand behind.
  const seeded = rows.filter((r) => r.source === "baseline-note");
  const measured = rows.filter((r) => r.source !== "baseline-note");
  // Join the two so the line does not break at the handover.
  const bridge = seeded.length && measured.length ? [seeded[seeded.length - 1], measured[0]] : [];

  const gridY = [0, 0.25, 0.5, 0.75, 1]
    .map((f) => {
      const v = sc.yMax * f;
      const y = sc.y(v).toFixed(1);
      return (
        `<line class="grid" x1="${PAD_L}" y1="${y}" x2="${W - PAD_R}" y2="${y}"/>` +
        `<text class="ytick" x="${PAD_L - 6}" y="${(+y + 3).toFixed(1)}">${pending ? "…" : Math.round(kib(v))}</text>`
      );
    })
    .join("");

  const first = rows[0],
    last = rows[rows.length - 1];
  const xTicks = [
    `<text class="xtick" x="${PAD_L}" y="${H - 8}" text-anchor="start">${esc(first.ts ?? "…")}</text>`,
    `<text class="xtick" x="${W - PAD_R}" y="${H - 8}" text-anchor="end">${esc(last.ts ?? "…")}</text>`,
  ].join("");

  const lines = pending
    ? ""
    : series
        .map((s) => {
          const pick = (r) => r[s.key];
          return (
            polyline(seeded, sc, pick, `${s.cls} dashed`) +
            polyline(bridge, sc, pick, `${s.cls} dashed`) +
            polyline(measured, sc, pick, s.cls) +
            dots(rows, sc, pick, s.cls)
          );
        })
        .join("");

  return `<svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(
    pending
      ? "Wire size over time, not read yet."
      : `Wire size over time, ${first.ts} to ${last.ts}. Worker bundle ${kib(last.worker_gzip ?? 0).toFixed(0)} KiB gzip.`,
  )}">
  ${gridY}
  <line class="axis" x1="${PAD_L}" y1="${PAD_T}" x2="${PAD_L}" y2="${PAD_T + PLOT_H}"/>
  ${lines}
  ${xTicks}
  <text class="yunit" x="${PAD_L - 6}" y="${PAD_T - 4}" text-anchor="end">KiB</text>
</svg>
<ul class="legend">
  ${series.map((s) => `<li><i class="${s.cls}"></i>${esc(s.label)}</li>`).join("\n  ")}
  <li><i class="s-dash"></i>dashed: recorded by hand before this series existed</li>
</ul>`;
}

// /garage/dyno is a BUILT document since 2026-09-25, in lib/island.ts's shape:
// build.ts step 5b renders the shell once, so the lede, the footnote and 4 KB of
// CSS ship as a q11 twin with a dcz delta, an ETag and hashed CSP. The part that
// comes from the perf-history branch (chart, callout, table) is the island,
// fetched after load from PULLS_URL. It rendered per request until then, which
// sent the whole page at the edge's on-the-fly brotli with no twin and no delta,
// for a series that changes once a night.
export const PULLS_URL = DYNO_PULLS_URL;

// The table shows the last 14 pulls. The live series has held more than that
// since 2026-08, so the placeholder draws exactly this many rows and the swap
// adds none.
const TABLE_ROWS = 14;

// The placeholder model: rows with no date, no commit and no numbers. The same
// renderer draws it, so the baked frame and the live fragment share markup, and
// nothing in it is a guess at the series.
const PENDING_ROWS = Array.from({ length: TABLE_ROWS }, () => ({ ts: null, sha: null, source: "pending" }));

const delta = (rows, key) => {
  const have = rows.filter((r) => asNumber(r[key]) !== null);
  if (have.length < 2) return null;
  const a = have[0][key],
    b = have[have.length - 1][key];
  return { a, b, pct: ((b - a) / a) * 100, from: have[0].ts, to: have[have.length - 1].ts };
};

/** The island: chart, callout and recent pulls, for `rows` or the placeholder. */
export function renderDynoPulls(read) {
  const pending = isPending(read);
  const rows = pending ? PENDING_ROWS : read;
  const empty = !pending && rows.length < 2;
  const seededOnly = !pending && rows.length >= 2 && rows.every((r) => r.source === "baseline-note");
  const worker = pending ? null : delta(rows, "worker_gzip");
  const dots = "…";

  // An em dash for a row that carries no number, which is what a JSONL row
  // written before that column existed looks like. asNumber also refuses NaN,
  // so a corrupt cell reads as absent rather than plotting as zero. The
  // placeholder reads an ellipsis instead, since its cells are unread rather
  // than absent.
  const cell = (v) => (pending ? dots : asNumber(v) === null ? "—" : kib(asNumber(v)).toFixed(1));
  const source = (r) => (pending ? dots : r.source === "baseline-note" ? "by hand" : "measured");
  const table = rows
    .slice(-TABLE_ROWS)
    .reverse()
    .map(
      (r) => `<tr>
      <td class="mono">${esc(r.ts ?? dots)}</td>
      <td class="mono sha">${esc(r.sha ?? dots)}</td>
      <td class="num">${cell(r.worker_gzip)}</td>
      <td class="num">${cell(r.pages_br)}</td>
      <td class="num">${cell(r.assets_br)}</td>
      <td class="src">${source(r)}</td>
    </tr>`,
    )
    .join("\n    ");

  // The placeholder keeps the callout's box and its sentence, with the figures
  // unread, so the text below it does not jump when the numbers arrive.
  const callout =
    worker || pending
      ? `<div class="callout"><b>The worker bundle</b> moved from ${worker ? kib(worker.a).toFixed(0) : dots} to ${worker ? kib(worker.b).toFixed(0) : dots} KiB gzip between ${esc(worker ? worker.from : dots)} and
    ${esc(worker ? worker.to : dots)}, ${worker ? (worker.pct > 0 ? "up" : "down") : dots} ${worker ? Math.abs(worker.pct).toFixed(0) : dots}%.${
      seededOnly
        ? " The live nightly series couldn't be read right now, so only the hand-entered points from <code>perf-budget.ts</code> are shown below."
        : " Earlier jumps only showed up when someone hit a stale threshold. Because per-change checks measure 1 diff at a time, you spot slow drift by plotting the series."
    }</div>`
      : "";

  return unsafeHtml(`${empty ? `<div class="callout">Fewer than 2 pulls are available right now, so there's no series to plot yet.</div>` : ""}
    ${rows.length ? chart(rows, pending) : ""}
    ${callout}
    <h2>Recent pulls</h2>
    <table>
      <thead><tr><th>date</th><th>commit</th><th class="num">worker gzip</th><th class="num">pages br</th><th class="num">assets br</th><th>source</th></tr></thead>
      <tbody>
    ${table || `<tr><td colspan="6">No pulls recorded.</td></tr>`}
      </tbody>
    </table>`);
}

/** The shell build.ts bakes. It takes no arguments, so every build agrees. */
export function renderDynoPage() {
  const { head, mount } = island({
    id: "dy-pulls",
    url: PULLS_URL,
    placeholder: renderDynoPulls(PENDING),
    fallback: { says: "The chart and the recent pulls arrive", shows: "them", json: "/garage/dyno.json" },
  });
  return lunaPage({
    title: "aadhar.sh/garage/dyno: How much does this site actually weigh over time?",
    path: "Dyno",
    route: "/garage/dyno",
    width: 700,
    description:
      "A spec sheet is a claim, so let's strap the site onto a nightly dyno and chart how the worker bundle, pages, and client assets move over time.",
    explorerName: "Dyno",
    head,
    css: `/*min*/
h1{margin:0 0 3px}
.lede{font-size:var(--text-xs);color:var(--slate-45);margin:0 0 13px;line-height:1.5}
.chart{width:100%;height:auto;display:block;margin:2px 0 4px;overflow:visible}
.chart .grid{stroke:var(--surface-desktop);stroke-width:1}
.chart .axis{stroke:var(--slate-81);stroke-width:1}
.chart .ytick,.chart .xtick,.chart .yunit{font-family:var(--font-mono);font-size:7.5px;fill:#7a8798}
.chart .ytick{text-anchor:end}
/* Element-qualified on purpose. A bare .s-worker setting both stroke and fill
   outranks a plain "polyline{fill:none}" on specificity, which fills every line
   down to the axis and draws three coloured blobs instead of a chart. Splitting
   by element keeps one colour per series without an !important. */
.chart polyline{stroke-width:1.8;stroke-linejoin:round;stroke-linecap:round}
.chart polyline.dashed{stroke-dasharray:4 3;opacity:.62}
.chart polyline.s-worker{stroke:#7a4eb0;fill:none}
.chart polyline.s-pages{stroke:#2f6fb5;fill:none}
.chart polyline.s-assets{stroke:#3c8f24;fill:none}
.chart circle.s-worker{fill:#7a4eb0}
.chart circle.s-pages{fill:#2f6fb5}
.chart circle.s-assets{fill:#3c8f24}
.legend{list-style:none;display:flex;flex-wrap:wrap;gap:4px 14px;margin:0 0 13px;padding:0;font-size:var(--text-2xs);color:#5a6a7d}
.legend li{display:flex;align-items:center;gap:5px}
.legend i{width:13px;height:3px;border-radius:2px;flex:0 0 13px}
.legend i.s-worker{background:#7a4eb0}
.legend i.s-pages{background:#2f6fb5}
.legend i.s-assets{background:#3c8f24}
.legend i.s-dash{background:repeating-linear-gradient(90deg,var(--slate-67) 0 4px,transparent 4px 7px)}
.callout{border:1px solid var(--rule);background:linear-gradient(180deg,var(--row-alt),var(--surface-desktop));border-radius:4px;padding:10px 12px;margin:0 0 13px;font-size:var(--text-xs);color:var(--slate-38);line-height:1.55}
.callout b{font-family:var(--font-caption);color:#1e3a5f}
table{width:100%;border-collapse:collapse;font-size:var(--text-micro)}
th{text-align:left;font-family:var(--font-caption);font-size:var(--text-2xs);color:#5a6a7d;border-bottom:1px solid var(--rule);padding:4px 6px}
th.num,td.num{text-align:right}
td{padding:4px 6px;border-bottom:1px solid var(--mist-96);color:var(--slate-38)}
.mono{font-family:var(--font-mono);font-size:var(--text-2xs)}
td.sha{color:#7a4eb0}
td.src{font-size:var(--text-3xs);color:var(--slate-55)}
@media (max-width:340px){td,th{padding-inline:2px}}
@media (max-width:540px){table{display:block;overflow-x:auto}}
.foot{font-size:var(--text-micro);color:var(--slate-55);border-top:1px solid var(--surface-desktop);padding-top:9px;margin-top:13px;line-height:1.55}
/* the island's failure note, shown only if the pulls request failed */
.dy-fail{display:none;font-size:var(--text-micro);color:var(--slate-55);margin:0 0 13px}
#dy-pulls[data-state="failed"] + .dy-fail{display:block}
`,
    body: html`
    <h1>How much does this site actually weigh over time?</h1>
    <p class="lede">A dyno measures what an engine puts down on the rollers. Whenever <code>main</code> has
    commits in the last 25 hours, a nightly GitHub Action weighs the <a class="term" data-t="cloudflare-workers" href="https://developers.cloudflare.com/workers/" title="Code that runs on Cloudflare's servers around the world and answers each request directly, with no server of the site's own." rel="external">Cloudflare Workers</a>
    bundle (<a class="term" data-t="gzip" href="https://en.wikipedia.org/wiki/Gzip" title="The oldest compression format every browser accepts for web pages. It's fast and universal, and its files come out larger than brotli's or zstd's." rel="external">gzip</a>)
    plus pages and client assets (<a class="term" data-t="brotli" href="https://en.wikipedia.org/wiki/Brotli" title="A compression algorithm from Google built for the web. It ships with a built-in dictionary of common web text, which helps on small files." rel="external">Brotli</a>).
    It records 1 pull on active nights and skips quiet ones.</p>
    ${mount}
    <p class="dy-fail">The series didn't load. <a href="${PULLS_URL}">${PULLS_URL}</a> has it as plain HTML.</p>
    <p class="foot">Every measured count is deterministic for a given tree and build config (the 4 dashed points
    come from earlier hand notes). I don't plot sampled timings because <code>wrangler check startup</code> read
    9.6, 7.6, and 6.4&nbsp;ms across 3 runs on identical bytes (and 16.4&nbsp;ms on a 4th). The raw series is at
    <a href="/garage/dyno.json">/garage/dyno.json</a>.</p>
`,
    scripts: islandScript(),
  });
}

// The island. The series is the same for every visitor and moves once a night,
// so unlike /whoareyou's values it may be cached, for the five minutes the JSON
// endpoint already takes.
export async function handleDynoPulls(request, env, ctx) {
  const rows = mergeHistory(await readHistory(env, ctx));
  return islandResponse(renderDynoPulls(rows), { "cache-control": "public, max-age=300, s-maxage=300" });
}

export async function handleDynoJson(request, env, ctx) {
  const rows = mergeHistory(await readHistory(env, ctx));
  return jsonResponse(
    {
      generated: new Date().toISOString(),
      source: HISTORY_URL,
      count: rows.length,
      points: rows,
    },
    200,
    { "cache-control": "public, max-age=300, s-maxage=300" },
  );
}
