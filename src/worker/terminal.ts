// terminal.ts — the terminal apps at /finger, /photos, /lens, /radar, /dict, /cache,
// /agent-ready and /encode, and the key-driven session model behind
// them. lib/tui.ts draws the frames; this file decides what goes in them.
//
// ── what this is for ──────────────────────────────────────────────────────
// Every other agent surface on this site hands back a document or a JSON blob:
// one shot, no follow-up. A TUI is the other shape. An agent arrives knowing
// nothing, reads a frame that names its own controls, presses a key, and reads
// the next frame — which is how a person learns an unfamiliar program, and it
// needs no schema shipped ahead of time. The frame IS the documentation.
//
// ── where the state lives ─────────────────────────────────────────────────
// The programs keep their state in the URL: ?pane=writing&cursor=3&open=lattice
// is the whole thing. No Durable Object, no KV entry, no token, no TTL.
//
// Four things fall out of the URL model:
//
//   1. Sessions FORK. Two agents explore from the same frame without colliding.
//   2. A state from last week still resolves, because it was never a live object
//      anybody had to keep holding. Bookmarkable, replayable, diffable.
//   3. It is inspectable. A site whose argument is "here is what the machine
//      sees" should not hand an agent an opaque blob and ask for it back.
//   4. Any isolate can serve any frame. No affinity, nothing to fail over.
//
// This is MCP's 2026-07-28 stateless revision (lib/mcp-protocol.ts serves both
// eras) applied one layer up: MCP made a single tool call stateless, and this
// makes a whole session over those tools stateless too.
//
// The rule if a program ever needs more: small and addressable stays in the URL,
// growing and opaque gets a Durable Object. A pane and a cursor fit a query
// string forever; a transcript outgrows the ~2KB practical ceiling.

import { agentReadyFrame } from "./agent-ready.ts";
import { unsafeHtml } from "./lib/html.ts";
import { asList, asRecord, asScalarText, asText } from "./lib/parse.ts";
import { ENCODE_CAP, encodeReadout, fetchImageBytes, parseAvif, parseJpeg, sniff } from "./encode.ts";
import { probeRevalidation } from "./cache-lint.ts";
import { readDoors } from "./lib/doors.ts";
import { MEASURED, auditUrl } from "./dict.ts";
import { RADAR_LIMITS, radarFrame, readSamples } from "./radar.ts";
import { readAroundChanges } from "./around.ts";
import { getPublicAvailability } from "../../cal/src/slots.ts";
import { LENS_BUDGETS, LENS_INSPECT, lensFetch, lensObservationSummary } from "./lens.ts";
import { defineLens } from "./lens-pipeline.ts";
import type { LensOutcome } from "./lens-pipeline.ts";
import { lunaPage } from "./lib/chrome.ts";
import { CANONICAL_HOST } from "./lib/const.ts";
import { cappedRequestBody, esc } from "./lib/http.ts";
import { AGENT_SURFACES } from "./lib/site-manifest.ts";
import { COLS, blank, emit, fit, keys as keyHints, kv, meter, rows, rule, s, table, plainFrame, wrap } from "./lib/tui.ts";
import type { Line, SpanStyle } from "./lib/tui.ts";
import { photoCount, photoFacets, queryPhotos } from "./photos.ts";
import { currentPlaylistId, getTracksSWR } from "./rn.ts";
import { getCuriusCached } from "./reading.ts";
import { SEARCH_FAILED, SearchUnavailable, searchSite } from "./search.ts";
import { readCheckpoints } from "./updates.ts";
import { readPosts } from "./writing.ts";

// The frame is 80 columns because that is what a terminal is, and because an
// agent's context window pays for every column of padding it never reads.
const INNER = COLS - 4;

// ── keys ──────────────────────────────────────────────────────────────────
// A key sequence arrives as one string. Single code points are single keys;
// the named forms exist because <cr> is typeable in a URL and \r is not, and an
// agent composing a query string should not have to percent-encode a control
// character to press Enter.
const NAMED = { cr: "\r", enter: "\r", esc: "\x1b", tab: "\t", sp: " ", up: "k", down: "j", left: "h", right: "l" };

// 32 keys per request. Enough to drive anywhere in these apps from cold, and
// small enough that no single request can make the pane loader run away — the
// loader is memoized per pane, so the real ceiling is one load per pane, but a bound that
// does not depend on reading the memo table is the one worth stating.
const MAX_KEYS = 32;

// ── fast plain-text frame layout ──────────────────────────────────────────
// Static idle frames (/dict, /radar, /cache, /encode, /lens) and /finger's
// overview contain plain BMP/ASCII prose, so formatting them directly avoids
// tui.ts's per-word grapheme split arrays and Span allocations on cold isolates.
// Every helper produces the exact same bytes as emit(plainFrame(...)).
type TerminalFrame = {
  title: string;
  body?: Line[];
  status?: Line | Line[];
  text?: string;
};

const plainTrunc = (text: string, w: number): string => (w <= 0 ? "" : text.length <= w ? text : `${text.slice(0, w - 1)}…`);

const plainFit = (text: string, w: number): string => {
  const cut = plainTrunc(text, w);
  return cut.length < w ? cut + " ".repeat(w - cut.length) : cut;
};

const plainRule = (w: number, label = ""): string => {
  if (!label) return "─".repeat(w);
  const text = ` ${label} `;
  return `──${text}${"─".repeat(Math.max(0, w - 2 - text.length))}`;
};

const plainKv = (label: string, value: string | number | boolean | null | undefined, w: number, gutter = 18): string => {
  const val = value == null ? "—" : String(value);
  return `${plainFit(label, Math.min(gutter, w))}${plainTrunc(val, Math.max(0, w - gutter))}`;
};

function plainWrap(text: string, w: number): string[] {
  const words = text.replace(/\s+/g, " ").trim().split(" ").filter(Boolean);
  if (!words.length) return [];
  const out: string[] = [];
  let cur = "";
  for (let i = 0; i < words.length; i++) {
    const word = words[i];
    if (!cur) {
      cur = word;
    } else if (cur.length + 1 + word.length <= w) {
      cur += ` ${word}`;
    } else {
      out.push(cur);
      cur = word;
    }
  }
  if (cur) out.push(cur);
  const fitted: string[] = [];
  for (let i = 0; i < out.length; i++) {
    const row = out[i];
    if (row.length <= w) {
      fitted.push(row);
    } else {
      for (let j = 0; j < row.length; j += w) fitted.push(row.slice(j, j + w));
    }
  }
  return fitted;
}

const plainKeys = (pairs: readonly [string, string][]): string => pairs.map(([key, label]) => `${key} ${label}`).join("  ");

function plainDoc(title: string, bodyLines: string[], statusLines?: string[]): string {
  const out: string[] = [];
  if (title) {
    out.push(title.replace(/[ \t]+$/, ""));
    out.push("");
  }
  for (let i = 0; i < bodyLines.length; i++) {
    const line = bodyLines[i];
    out.push(line ? `  ${line}`.replace(/[ \t]+$/, "") : "");
  }
  if (statusLines !== undefined) {
    out.push("");
    for (let i = 0; i < statusLines.length; i++) {
      const line = statusLines[i];
      out.push(line ? `  ${line}`.replace(/[ \t]+$/, "") : "");
    }
  }
  return out.join("\n");
}

// Memoised idle frames for stateless tool landing screens. Built lazily on
// first hit per isolate so cold startup pays zero and warm requests pay O(1).
const _idleFrames = new Map<string, TerminalFrame>();
function cachedIdleFrame(key: string, build: () => TerminalFrame): TerminalFrame {
  let frame = _idleFrames.get(key);
  if (!frame) {
    frame = build();
    _idleFrames.set(key, frame);
  }
  return frame;
}

export function tokenizeKeys(input) {
  const out: string[] = [];
  const text = String(input ?? "").slice(0, 256);
  let i = 0;
  while (i < text.length && out.length < MAX_KEYS) {
    if (text[i] === "<") {
      const close = text.indexOf(">", i);
      const name = close > i ? text.slice(i + 1, close).toLowerCase() : "";
      if (name && Object.hasOwn(NAMED, name)) {
        out.push(NAMED[name]);
        i = close + 1;
        continue;
      }
    }
    const code = text.codePointAt(i);
    if (code === undefined) break;
    const cp = String.fromCodePoint(code);
    out.push(cp);
    i += cp.length;
  }
  return out;
}

// ── state ─────────────────────────────────────────────────────────────────
const FINGER_PANES = ["overview", "writing", "reading", "listening", "photos", "around", "coffee", "deploys", "search"];

// "plan" is a real finger daemon's .plan file, not one of the nine numbered
// panes: no digit key reaches it, help doesn't list it, and it never appears in
// FINGER_PANES. That is the accurate behavior — the original protocol had no
// menu either, you fingered a name and got whatever was in the file. Reachable
// only by already knowing to ask: ?pane=plan.
const HIDDEN_PANES = new Set(["plan"]);

const clampInt = (raw, min, max, fallback) => {
  const n = Number.parseInt(raw ?? "", 10);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
};
const str = (raw, max) => String(raw ?? "").slice(0, max);

export function readState(url, app) {
  const params = url.searchParams;
  const pane = str(params.get("pane"), 24);
  return {
    app,
    pane: FINGER_PANES.includes(pane) || HIDDEN_PANES.has(pane) ? pane : FINGER_PANES[0],
    cursor: clampInt(params.get("cursor"), 0, 4999, 0),
    open: str(params.get("open"), 160),
    q: str(params.get("q"), 120),
    url: str(params.get("url"), 512),
    doors: params.get("doors") === "1",
    at: str(params.get("at"), 300),
    session: str(params.get("session"), 64),
    left: str(params.get("left"), 512),
    right: str(params.get("right"), 512),
    film: str(params.get("film"), 60),
    camera: str(params.get("camera"), 60),
    lens: str(params.get("lens"), 60),
    page: clampInt(params.get("page"), 0, 200, 0),
    quit: false,
    help: params.get("help") === "1",
  };
}

/** The canonical URL for a state: what the frame tells the caller to send next. */
export function stateUrl(state, extra = {}) {
  const params = new URLSearchParams();
  const put = (key, value, skip?) => {
    if (value !== undefined && value !== null && value !== "" && value !== skip) params.set(key, String(value));
  };
  if (state.app === "finger") {
    put("pane", state.pane, FINGER_PANES[0]);
    put("cursor", state.cursor, 0);
    put("open", state.open);
    put("q", state.q);
  } else if (state.app === "photos") {
    put("q", state.q);
    put("film", state.film);
    put("camera", state.camera);
    put("lens", state.lens);
    put("page", state.page, 0);
    put("cursor", state.cursor, 0);
    put("open", state.open);
  } else if (state.app === "lens" || state.app === "dict" || state.app === "cache" || state.app === "agent-ready" || state.app === "encode") {
    put("url", state.url);
    if (state.doors) put("doors", "1");
    put("left", state.left);
    put("right", state.right);
  }
  for (const [key, value] of Object.entries(extra)) put(key, value);
  const qs = params.toString();
  // The tool's own root path, because that is where it lives. This string is
  // the resumable state a caller sends back, so it has to be the real URL.
  return `/${state.app}${qs ? `?${qs}` : ""}`;
}

/**
 * The status-bar line that prints the current state.
 *
 * LABELLED, because a frame legitimately contains several /<tool> URLs —
 * cross-references between the programs, examples in the help screen — and an
 * agent told to "pass the url back" has to be able to tell which one is the
 * state. Unlabelled, the first match in the frame is whichever URL happens to
 * appear earliest in the body, which is not the state and is not stable.
 */
const stateLine = (state, trailer = "") => [s("state ", "label"), s(stateUrl(state), "accent"), ...(trailer ? [s(`   ${trailer}`, "dim")] : [])];

// ── finger: the panes ─────────────────────────────────────────────────────
// Each pane declares how to LOAD its data and how to turn that data into a list
// of rows. The list is what j/k moves through and what Enter opens, so a pane
// that has no list (overview) simply returns none and the movement keys become
// no-ops there rather than special cases in the key loop.

const dash = (value) => (value === null || value === undefined || value === "" ? [s("—", "dim")] : [s(String(value))]);

const PANES = {
  async overview(env, _ctx, _request, _state) {
    // Every source here is a bundled file or an asset read, deliberately: the
    // first frame of the flagship app should not wait on Spotify, Curius, or a
    // calendar. Those load on the pane that shows them, and nowhere else.
    const [posts, total, checkpoints] = await Promise.all([readPosts(env), photoCount(env), readCheckpoints(env)]);
    return { posts, photoCount: total, checkpoints, list: [] };
  },
  async writing(env) {
    const posts = await readPosts(env);
    return { posts, list: posts.map((p) => ({ id: p.slug, label: p.title || p.slug, meta: p.date || "" })) };
  },
  async reading(env, ctx, request) {
    const payload = asRecord(await getCuriusCached(request, env, ctx).catch(() => null));
    const links = asList(payload?.links)
      .slice(0, 200)
      .flatMap((l): Record<string, unknown>[] => {
        const link = asRecord(l);
        return link ? [link] : [];
      });
    return {
      links,
      stale: !!payload?.stale,
      list: links.map((l, i) => ({ id: String(i), label: asText(l.title) ?? undefined, meta: asText(l.domain) || "" })),
    };
  },
  async listening(env, ctx) {
    const pid = await currentPlaylistId(env);
    const payload = await getTracksSWR(env, ctx, pid, { buildOnMiss: true }).catch(() => null);
    const tracks = Array.isArray(payload?.tracks) ? payload.tracks : [];
    return { tracks, payload, list: tracks.map((t, i) => ({ id: String(i), label: t.name || "", meta: (t.artists || []).map((a) => a.name).join(", ") })) };
  },
  async photos(env) {
    return { facets: await photoFacets(env), list: [] };
  },
  async around(env) {
    const changes = (await readAroundChanges(env, 40).catch(() => null)) as {
      changes?: { host?: string; url?: string; kind?: string; ts?: string; observedAt?: string; detail?: string; summary?: string }[];
    } | null;
    const rowsOut = Array.isArray(changes?.changes) ? changes.changes : [];
    return { changes: rowsOut, list: rowsOut.map((c, i) => ({ id: String(i), label: c.host || c.url || "", meta: c.kind || "" })) };
  },
  async coffee(env, ctx) {
    return { availability: await getPublicAvailability(env, ctx).catch(() => null), list: [] };
  },
  async deploys(env) {
    const { points } = await readCheckpoints(env);
    const recent = [...(points || [])].reverse().slice(0, 60);
    return { points: recent, list: recent.map((p) => ({ id: String(p.vnum), label: p.title || p.slug || "", meta: p.ymd || "" })) };
  },
  async search(env, _ctx, _request, state) {
    if (!state.q.trim()) return { results: [], list: [] };
    const found = await searchSite(env, state.q, 30).catch((error: unknown) => {
      if (!(error instanceof SearchUnavailable)) throw error;
      console.error("finger: search index unreadable", error.cause);
      return null;
    });
    if (!found) return { failed: true, list: [] };
    const results = found.results;
    return { results, total: found.total, list: results.map((r, i) => ({ id: String(i), label: r.title, meta: r.kind || "" })) };
  },
  async plan() {
    return { list: [] };
  },
};

// ── finger: rendering one pane ────────────────────────────────────────────

/** A selectable list, with the cursor row painted like the title bar. */
function listBody(list, state, { empty = "nothing here yet.", metaWidth = 16 } = {}) {
  if (!list.length) return [[s(empty, "dim")]];
  const cursor = Math.min(state.cursor, list.length - 1);
  // A frame is 24 rows on a classic terminal and the chrome eats 8, so the
  // window scrolls to keep the cursor inside 14 rows rather than emitting every
  // row and trusting the caller to scroll. An agent pays for every row.
  const view = 14;
  const start = Math.max(0, Math.min(cursor - Math.floor(view / 2), list.length - view));
  const slice = list.slice(Math.max(0, start), Math.max(0, start) + view);
  const out = slice.map((item, i) => {
    const index = Math.max(0, start) + i;
    const selected = index === cursor;
    const style: SpanStyle | null = selected ? "strong" : null;
    const marker = selected ? "▶ " : "  ";
    const meta = item.meta ? fit([s(String(item.meta), selected ? "strong" : "dim")], metaWidth) : [];
    const label = fit([s(marker + String(item.label ?? ""), style)], INNER - metaWidth);
    return [...label, ...meta];
  });
  if (list.length > view) out.push([s(`  ${cursor + 1} of ${list.length}`, "dim")]);
  return out;
}

const OVERVIEW_PLAN_LINES = plainWrap(
  "Researching how machines use the internet, and applied cryptography, at Archetype. This site is the workshop: prototypes in /garage, chat-style explainers in /lwe, photographs shot on a Fuji X-T50, and whatever I am reading. Everything here is public and readable by machines on purpose.",
  INNER,
);

function renderOverviewText(data, state): string {
  const { posts, photoCount, checkpoints } = data;
  const latest = (checkpoints.points || [])[checkpoints.points.length - 1];
  const bodyLines = [
    plainRule(INNER, "identity"),
    plainKv("login", "aadharsh", INNER),
    plainKv("name", "Aadharsh Pannirselvam", INNER),
    plainKv("host", "aadhar.sh", INNER),
    plainKv("shell", "a resto-mod Windows XP desktop, served from a Cloudflare Worker", INNER),
    "",
    plainRule(INNER, "plan"),
    ...OVERVIEW_PLAN_LINES,
    "",
    plainRule(INNER, "what this host knows"),
    plainKv("writing", `${posts.length} note${posts.length === 1 ? "" : "s"}`, INNER),
    plainKv("photographs", `${photoCount} published`, INNER),
    plainKv("public surfaces", `${AGENT_SURFACES.length} listed for agents`, INNER),
    plainKv("deploys logged", `${(checkpoints.points || []).length}`, INNER),
    latest ? plainKv("last shipped", `${latest.ymd || ""}: ${latest.title || latest.slug || ""}`, INNER) : "",
  ];
  const statusLines = [
    plainKeys([
      ["1-9", "pane"],
      ["j/k", "move"],
      ["<cr>", "open"],
      ["/", "search"],
      ["?", "help"],
      ["q", "quit"],
    ]),
    `state ${stateUrl(state)}   pane 1/${FINGER_PANES.length} · overview`,
  ];
  return plainDoc("finger - aadharsh@aadhar.sh", bodyLines, statusLines);
}

function renderOverview(data) {
  const { posts, photoCount, checkpoints } = data;
  const latest = (checkpoints.points || [])[checkpoints.points.length - 1];
  return rows(
    rule(INNER, "identity"),
    kv("login", "aadharsh", INNER),
    kv("name", "Aadharsh Pannirselvam", INNER),
    kv("host", "aadhar.sh", INNER),
    kv("shell", "a resto-mod Windows XP desktop, served from a Cloudflare Worker", INNER),
    blank(),
    rule(INNER, "plan"),
    ...OVERVIEW_PLAN_LINES.map((row) => [s(row)]),
    blank(),
    rule(INNER, "what this host knows"),
    kv("writing", `${posts.length} note${posts.length === 1 ? "" : "s"}`, INNER),
    kv("photographs", `${photoCount} published`, INNER),
    kv("public surfaces", `${AGENT_SURFACES.length} listed for agents`, INNER),
    kv("deploys logged", `${(checkpoints.points || []).length}`, INNER),
    latest ? kv("last shipped", `${latest.ymd || ""}: ${latest.title || latest.slug || ""}`, INNER) : blank(),
  );
}

function renderWriting(data, state) {
  if (state.open) {
    const post = data.posts.find((p) => p.slug === state.open);
    if (!post) return [[s("no such note.", "dim")]];
    return rows(
      rule(INNER, post.title || post.slug),
      kv("slug", post.slug, INNER),
      kv("date", post.date, INNER),
      kv("read", `https://aadhar.sh/writing/${post.slug}`, INNER, { style: "accent" }),
      blank(),
      // The note's TEXT is deliberately not inlined. /writing/<slug>.txt already
      // serves it as plain text with no chrome at all, which is strictly better
      // than the same bytes reflowed into an 80-column box, and a frame that
      // duplicated it would make the archive's total size the frame's size.
      ...wrap("The full text is one fetch away, unwrapped and unstyled, at the .txt URL above. This frame is the index card.", INNER).map((row) => [
        s(row, "dim"),
      ]),
    );
  }
  return listBody(data.list, state, { empty: "no notes published yet.", metaWidth: 12 });
}

function renderReading(data, state) {
  if (state.open) {
    const link = data.links[Number(state.open)];
    if (!link) return [[s("no such saved link.", "dim")]];
    return rows(
      ...wrap(link.title || "", INNER).map((row) => [s(row, "strong")]),
      blank(),
      kv("domain", link.domain, INNER),
      kv("url", link.link, INNER, { style: "accent" }),
      kv("saved", link.created || link.date, INNER),
    );
  }
  return rows(
    data.stale ? [s("(showing a cached snapshot; Curius did not answer)", "warn")] : blank(),
    listBody(data.list, state, { empty: "no saved links.", metaWidth: 22 }),
  );
}

function renderListening(data, state) {
  if (!data.tracks.length) return [[s("the playlist is not answering right now.", "dim")]];
  if (state.open) {
    const track = data.tracks[Number(state.open)];
    if (!track) return [[s("no such track.", "dim")]];
    return rows(
      ...wrap(track.name || "", INNER).map((row) => [s(row, "strong")]),
      blank(),
      kv("artists", (track.artists || []).map((a) => a.name).join(", "), INNER),
      kv("album", track.album?.name || track.album, INNER),
      kv("listen", track.url || track.external_url, INNER, { style: "accent" }),
    );
  }
  return listBody(data.list, state, { empty: "nothing playing.", metaWidth: 26 });
}

function renderPhotoFacets(data) {
  const { facets } = data;
  const top = (list, n) => list.slice(0, n);
  const max = (list) => Math.max(1, ...list.map((f) => f.count));
  const section = (title, list, n) => rows(rule(INNER, title), ...top(list, n).map((f) => meter(f.name, f.count, max(list), INNER, { labelWidth: 26 })));
  return rows(
    kv("archive", `${facets.total} photographs`, INNER),
    blank(),
    section("film simulation", facets.film, 8),
    blank(),
    section("lens", facets.lens, 6),
    blank(),
    section("body", facets.camera, 4),
    blank(),
    [s("browse the frames themselves at /photos", "dim")],
  );
}

function renderAround(data, state) {
  if (!data.changes.length) return [[s("no observed changes in the window.", "dim")]];
  if (state.open) {
    const change = data.changes[Number(state.open)];
    if (!change) return [[s("no such observation.", "dim")]];
    return rows(
      kv("host", change.host || change.url, INNER, { style: "accent" }),
      kv("kind", change.kind, INNER),
      kv("seen", change.ts || change.observedAt, INNER),
      blank(),
      ...wrap(change.detail || change.summary || "", INNER).map((row) => [s(row)]),
    );
  }
  return listBody(data.list, state, { empty: "quiet neighborhood.", metaWidth: 18 });
}

function renderCoffee(data) {
  const avail = data.availability;
  if (!avail) return [[s("availability is unavailable right now.", "bad")]];
  if (!avail.available) {
    return rows([s("CLOSED: the calendar could not be read, so no slot is offered.", "warn")]);
  }
  const slots = (avail.slots || []).slice(0, 12);
  return rows(
    kv("timezone", avail.timezone || avail.tz, INNER),
    kv("open slots", String((avail.slots || []).length), INNER),
    blank(),
    slots.length
      ? table({
          cols: [{ title: "start", width: 26 }, { title: "end" }],
          rows: slots.map((slot) => [String(slot.start || ""), String(slot.end || "")]),
          width: INNER,
        })
      : [[s("no slots in the published window.", "dim")]],
    blank(),
    [s("book one at https://aadhar.sh/coffee", "accent")],
  );
}

function renderDeploys(data, state) {
  if (state.open) {
    const point = data.points.find((p) => String(p.vnum) === state.open);
    if (!point) return [[s("no such restore point.", "dim")]];
    return rows(
      kv("version", `v${point.vnum}`, INNER),
      kv("shipped", point.ymd, INNER),
      kv("tag", point.slug, INNER),
      blank(),
      ...wrap(point.title || "", INNER).map((row) => [s(row)]),
    );
  }
  return listBody(data.list, state, { empty: "no deploy log.", metaWidth: 12 });
}

function renderSearch(data, state) {
  if (!state.q.trim()) {
    return rows(
      [s("type a query to search this host.", "dim")],
      blank(),
      [s("  /finger?pane=search&q=lattice", "accent")],
      blank(),
      ...wrap("Searches the public pages, writing, garage notes, and utility descriptions. The same index /search serves.", INNER).map((row) => [
        s(row, "dim"),
      ]),
    );
  }
  if (data.failed) return wrap(SEARCH_FAILED, INNER).map((row) => [s(row, "dim")]);
  if (state.open) {
    const hit = data.results[Number(state.open)];
    if (!hit) return [[s("no such result.", "dim")]];
    return rows(
      ...wrap(hit.title || "", INNER).map((row) => [s(row, "strong")]),
      kv("url", hit.url, INNER, { style: "accent" }),
      kv("kind", hit.kind, INNER),
      blank(),
      ...wrap(hit.snippet || hit.description || "", INNER).map((row) => [s(row)]),
    );
  }
  return rows(
    [s(`${data.total} match${data.total === 1 ? "" : "es"} for "${state.q}"`, "label")],
    blank(),
    listBody(data.list, state, { empty: "nothing matched.", metaWidth: 14 }),
  );
}

function renderPlan() {
  return rows(
    rule(INNER, ".plan"),
    kv("last edited", "2026-08-18", INNER),
    blank(),
    ...wrap(
      "Most finger daemons died with the machines they ran on. This one didn't, because the daemon is an HTTP handler now and a .plan file is a function that returns a string. Same convention, different transport.",
      INNER,
    ).map((row) => [s(row)]),
    blank(),
    ...wrap(
      "Nothing on this host links here, and that's correct: a real .plan was never in a menu. You fingered a name and got whatever was in the file. If you're reading this you read the source, guessed ?pane=plan, or someone told you. All three are the protocol working as intended.",
      INNER,
    ).map((row) => [s(row)]),
    blank(),
    rule(INNER, "still true"),
    [s("  still writing at /writing", "dim")],
    [s("  still shooting on the X-T50", "dim")],
    [s("  still at Archetype", "dim")],
    ...wrap("the deploy log at ?pane=deploys is more honest than this file, since a machine writes that one and I write this one", INNER).map((row) => [
      s("  " + row, "dim"),
    ]),
    blank(),
    [s("-- aadharsh", "strong")],
  );
}

const RENDER = {
  overview: renderOverview,
  writing: renderWriting,
  reading: renderReading,
  listening: renderListening,
  photos: renderPhotoFacets,
  around: renderAround,
  coffee: renderCoffee,
  deploys: renderDeploys,
  search: renderSearch,
  plan: renderPlan,
};

// ── the key loop ──────────────────────────────────────────────────────────
// Pane data is memoized per pane for the life of one request, which is what
// makes a sequence like "2jj5kk1" cost three loads rather than seven. It also
// means a sequence that returns to a pane sees the data it saw the first time,
// which is the correct reading of "these keys were pressed at one moment".
async function driveFinger(env, ctx, request, state, tokens) {
  const loaded = new Map();
  const load = async (name) => {
    if (!loaded.has(name)) loaded.set(name, await PANES[name](env, ctx, request, state));
    return loaded.get(name);
  };

  let data = await load(state.pane);
  for (const key of tokens) {
    const digit = "123456789".indexOf(key);
    if (digit >= 0 && digit < FINGER_PANES.length) {
      state.pane = FINGER_PANES[digit];
      state.cursor = 0;
      state.open = "";
      data = await load(state.pane);
      continue;
    }
    const list = data.list || [];
    if (key === "j" && list.length) state.cursor = Math.min(state.cursor + 1, list.length - 1);
    else if (key === "k" && list.length) state.cursor = Math.max(state.cursor - 1, 0);
    else if (key === "g") state.cursor = 0;
    else if (key === "G" && list.length) state.cursor = list.length - 1;
    else if ((key === "\r" || key === "l") && list.length) state.open = list[Math.min(state.cursor, list.length - 1)]?.id ?? "";
    else if (key === "h" || key === "\x1b") state.open = "";
    else if (key === "?") state.help = true;
    else if (key === "q") state.quit = true;
    else if (key === "/") state.pane = "search";
    if (state.pane === "search" && key === "/") data = await load("search");
  }
  return data;
}

function fingerStatus(state, data) {
  const index = FINGER_PANES.indexOf(state.pane) + 1;
  const hints = state.open
    ? [
        ["h", "back"],
        ["j/k", "move"],
        ["1-9", "pane"],
        ["q", "quit"],
      ]
    : [
        ["1-9", "pane"],
        ["j/k", "move"],
        ["<cr>", "open"],
        ["/", "search"],
        ["?", "help"],
        ["q", "quit"],
      ];
  const trailer = index ? `pane ${index}/${FINGER_PANES.length} · ${state.pane}` : `.plan · not one of the 9`;
  return [keyHints(hints), stateLine(state, trailer)];
}

function helpBody() {
  return rows(
    rule(INNER, "driving this thing"),
    ...wrap(
      "Every frame is one HTTP request. Send a key with ?k= (one key) or ?keys= (a sequence, up to 32). The state that produced a frame is printed in its status bar, so you can bookmark it, fork it, or hand it to somebody else.",
      INNER,
    ).map((row) => [s(row)]),
    blank(),
    rule(INNER, "keys"),
    kv("1-9", "jump to a pane", INNER, { gutter: 10 }),
    kv("j / k", "move the cursor down / up", INNER, { gutter: 10 }),
    kv("g / G", "first / last row", INNER, { gutter: 10 }),
    kv("<cr>", "open the row under the cursor", INNER, { gutter: 10 }),
    kv("h", "back out of an opened row", INNER, { gutter: 10 }),
    kv("/", "the search pane (add &q=…)", INNER, { gutter: 10 }),
    kv("?", "this screen", INNER, { gutter: 10 }),
    kv("q", "quit", INNER, { gutter: 10 }),
    blank(),
    rule(INNER, "panes"),
    ...FINGER_PANES.map((name, i) => kv(`${i + 1}`, name, INNER, { gutter: 10 })),
    blank(),
    rule(INNER, "examples"),
    [s("  curl aadhar.sh/finger", "accent")],
    [s("  curl 'aadhar.sh/finger?keys=2jj<cr>'", "accent")],
    [s("  curl 'aadhar.sh/finger?pane=search&q=lattice'", "accent")],
    [s("  curl 'aadhar.sh/photos?film=acros'", "accent")],
    [s("  curl 'aadhar.sh/lens?url=https://example.com'", "accent")],
  );
}

function quitBody() {
  return rows(
    blank(),
    [s("  connection closed.", "strong")],
    blank(),
    ...wrap(
      "Nothing was stored, so there is nothing to resume. Start again at /finger, or jump straight back to wherever you were with the URL that frame printed.",
      INNER,
    ).map((row) => [s("  " + row, "dim")]),
    blank(),
  );
}

export async function fingerFrame(env, ctx, request, state, tokens): Promise<TerminalFrame> {
  if (state.quit) return { title: "finger - aadharsh@aadhar.sh", body: quitBody(), status: keyHints([["/finger", "reconnect"]]) };
  const data = await driveFinger(env, ctx, request, state, tokens);
  if (state.help)
    return {
      title: "finger - help",
      body: helpBody(),
      status: keyHints([
        ["any pane key", "leave help"],
        ["q", "quit"],
      ]),
    };
  if (state.pane === "overview" && !state.open) {
    return { title: "finger - aadharsh@aadhar.sh", text: renderOverviewText(data, state) };
  }
  const body = RENDER[state.pane](data, state);
  return { title: `finger - aadharsh@aadhar.sh`, body, status: fingerStatus(state, data) };
}

// ── photos ────────────────────────────────────────────────────────────────
const PAGE = 12;

export async function photosFrame(env, ctx, state, tokens) {
  for (const key of tokens) {
    if (key === "n") {
      state.page += 1;
      state.cursor = 0;
      state.open = "";
    } else if (key === "p") {
      state.page = Math.max(0, state.page - 1);
      state.cursor = 0;
      state.open = "";
    } else if (key === "h" || key === "\x1b") state.open = "";
    else if (key === "q") state.quit = true;
  }
  if (state.quit) return { title: "photos", body: quitBody(), status: keyHints([["/photos", "reconnect"]]) };

  const result = await queryPhotos(
    env,
    {
      q: state.q,
      film: state.film,
      camera: state.camera,
      lens: state.lens,
      limit: PAGE,
      offset: state.page * PAGE,
    },
    ctx,
  );

  // j/k move within the page that was just fetched, so the cursor is applied
  // AFTER the query rather than before it — otherwise a cursor from the previous
  // page's length could point past the end of this one.
  for (const key of tokens) {
    if (key === "j") state.cursor = Math.min(state.cursor + 1, Math.max(0, result.photos.length - 1));
    else if (key === "k") state.cursor = Math.max(0, state.cursor - 1);
    else if (key === "\r" || key === "l") state.open = result.photos[Math.min(state.cursor, result.photos.length - 1)]?.stem || "";
  }

  const filters =
    [state.q && `q=${state.q}`, state.film && `film=${state.film}`, state.camera && `camera=${state.camera}`, state.lens && `lens=${state.lens}`]
      .filter(Boolean)
      .join("  ") || "none";

  if (state.open) {
    const photo = result.photos.find((p) => p.stem === state.open) || (await queryPhotos(env, { q: state.open, limit: 1 }, ctx)).photos[0];
    if (!photo) return { title: "photos", body: [[s("no such frame.", "dim")]], status: keyHints([["h", "back"]]) };
    const meta = photo.metadata || {};
    const recipe = meta.recipe || {};
    return {
      title: `photos - ${photo.stem}`,
      body: rows(
        ...wrap(photo.alt || "", INNER).map((row) => [s(row)]),
        blank(),
        rule(INNER, "exposure"),
        kv("body", meta.camera, INNER),
        kv("lens", meta.lens, INNER),
        kv("shutter", meta.shutter, INNER),
        kv("aperture", meta.aperture, INNER),
        kv("iso", meta.iso, INNER),
        kv("focal length", meta.focal, INNER),
        kv("shot", meta.date, INNER),
        blank(),
        rule(INNER, "recipe"),
        // The recipe card is the whole point of publishing this metadata: it is
        // the set of in-camera settings a look was made with, so somebody can
        // re-shoot it. Rendered verbatim, in the camera's own field names.
        ...(Object.keys(recipe).length
          ? Object.entries(recipe).map(([field, value]) => kv(field, value, INNER, { gutter: 24 }))
          : [[s("no recipe recorded for this frame.", "dim")]]),
        blank(),
        kv("full size", photo.full, INNER, { style: "accent" }),
      ),
      status: [
        keyHints([
          ["h", "back"],
          ["q", "quit"],
        ]),
        stateLine(state),
      ],
    };
  }

  const shown = result.photos;
  const from = result.offset + 1;
  const to = Math.min(result.offset + shown.length, result.total);
  return {
    title: "photos - the archive",
    body: rows(
      kv("filters", filters, INNER, { gutter: 10 }),
      kv("showing", result.total ? `${from}-${to} of ${result.total}` : "0 of 0", INNER, { gutter: 10 }),
      blank(),
      shown.length
        ? table({
            cols: [{ title: "", width: 2 }, { title: "frame", width: 16 }, { title: "film", width: 17 }, { title: "caption" }],
            rows: shown.map((photo, i) => {
              const sel = i === Math.min(state.cursor, shown.length - 1);
              const style: SpanStyle | null = sel ? "strong" : null;
              return [
                [s(sel ? "▶" : "", style)],
                [s(photo.stem, style)],
                [s(photo.metadata?.film || "—", sel ? "strong" : "dim")],
                [s(photo.alt || "", style)],
              ];
            }),
            width: INNER,
          })
        : [[s("no frame matches those filters.", "dim")]],
      blank(),
      [s("filter with &q= &film= &camera= &lens=  ·  facets at /finger?pane=photos", "dim")],
    ),
    status: [
      keyHints([
        ["j/k", "move"],
        ["<cr>", "open"],
        ["n/p", "page"],
        ["q", "quit"],
      ]),
      stateLine(state),
    ],
  };
}

// ── lens ──────────────────────────────────────────────────────────────────
const verdictStyle = (level) => (level >= 4 ? "ok" : level >= 2 ? "warn" : "bad");

function lensReadout(obs) {
  const doorNames = Object.entries(obs.surfaces || {})
    .filter(([, on]) => on)
    .map(([name]) => name);
  return rows(
    kv("url", obs.finalUrl || obs.url, INNER, { style: "accent" }),
    obs.redirected ? kv("redirected", "yes, from " + obs.url, INNER) : blank(),
    kv("status", obs.status, INNER),
    kv("content type", obs.contentType, INNER),
    kv("title", obs.title, INNER),
    blank(),
    rule(INNER, "how it reads to a machine"),
    kv("readiness", obs.levelName ? [s(`${obs.levelName} (${obs.readiness})`, verdictStyle(obs.level))] : dash(null), INNER),
    kv("tier", obs.tier, INNER),
    kv("words", obs.wordCount, INNER),
    kv("bytes", obs.bytes, INNER),
    obs.parseTruncated
      ? kv(
          "parsed",
          [s(`first ${Math.round(obs.parsedBytes / 1024)} KB of ${Math.round(obs.bytes / 1024)} KB; words and cost are for that prefix`, "warn")],
          INNER,
        )
      : blank(),
    kv("fetch", obs.elapsedMs == null ? null : `${obs.elapsedMs} ms`, INNER),
    blank(),
    rule(INNER, "agent doors"),
    kv("open", obs.doors ? `${obs.doors}` : "0", INNER),
    kv("which", doorNames.length ? doorNames.join(", ") : null, INNER),
    blank(),
    obs.cost
      ? kv("cost to read", `$${obs.cost.usdPerRead} per scan (${obs.cost.tokens.toLocaleString()} tokens, ${obs.cost.model})`, INNER, { gutter: 14 })
      : [s("cost is only priced for HTML bodies.", "dim")],
  );
}

// ── the lens pipeline, as a terminal frame ────────────────────────────────
// Every tool here that points at a URL bills Lens's inspect budget, so each one
// runs through the lens pipeline (lens-pipeline.ts): the same SSRF guard, the
// same budget and the same 429 wording as /lens/fetch and the MCP tools,
// whichever door was used. The frame is just the encoder.
function terminalLens<V>(work: (url: string, env) => Promise<V>) {
  return defineLens({
    budget: "inspect",
    targets: (input: { url: string }) => input.url,
    run: async ({ target, env }) => ({ ok: true, value: { url: target, value: await work(target, env) } }),
  });
}

const TERMINAL_DICT = terminalLens((url, env) => auditUrl(url, env));
const TERMINAL_CACHE = terminalLens((url, env) => probeRevalidation(url, env));
const TERMINAL_AGENT_READY = terminalLens((url, env) => agentReadyFrame(url, env));
const TERMINAL_ENCODE = terminalLens((url, env) => fetchImageBytes(url, env, lensFetch));

function refusalFrame(tool: string, o: LensOutcome<unknown>, opts: { failed?: string; refusedStatus?: Line | Line[] } = {}): TerminalFrame {
  if (o.kind === "refused" && o.reason === "over_budget") {
    return { title: `${tool} - rate limited`, body: wrap(o.error, INNER).map((row) => [s(row, "warn")]), status: [] };
  }
  if (o.kind === "refused") {
    return { title: `${tool} - refused`, body: wrap(o.error, INNER).map((row) => [s(row, "bad")]), status: opts.refusedStatus || [] };
  }
  return { title: `${tool} - failed`, body: [[s(opts.failed || "the target could not be read.", "bad")]], status: [] };
}

export async function lensFrame(env, request, state, ctx): Promise<TerminalFrame> {
  if (!state.url) {
    return cachedIdleFrame("lens", () => {
      const title = "lens - the other web";
      return {
        title,
        text: plainDoc(
          title,
          [
            ...plainWrap(
              "Inspect any public URL the way a machine does: what it returns, how much of it is readable, and which agent doors it leaves open.",
              INNER,
            ),
            "",
            "  curl 'aadhar.sh/lens?url=https://example.com'",
            "",
            ...plainWrap(
              `Private, local, and non-HTTP targets are refused. Lookups are rate-limited to ${LENS_BUDGETS.inspect.max}/min per address, shared with /lens/fetch, so knocking on the cheaper door does not buy a second budget.`,
              INNER,
            ),
          ],
          [plainKeys([["&url=", "inspect a target"]])],
        ),
      };
    });
  }
  const inspected = await LENS_INSPECT.run({ url: state.url, skipBotViews: true }, request, env, ctx);
  if (inspected.kind !== "ok") {
    return refusalFrame("lens", inspected, {
      failed: "the target could not be inspected.",
      refusedStatus: keyHints([["&url=", "try another target"]]),
    });
  }
  const obs = lensObservationSummary(inspected.value);
  const target = { url: obs.url };
  // ── walking through the doors lens just knocked on ──────────────────────
  // lens reports that an origin HAS an llms.txt, a markdown twin, an MCP
  // endpoint. &doors=1 reads what is actually behind them. It belongs here,
  // because knocking and walking through are the same job at two depths.
  let doorsBody = blank();
  if (state.doors) {
    const doors = await readDoors(target.url, env).catch(() => null);
    if (doors) {
      const door = (label, probe, detail) => {
        const mark: [string, SpanStyle] = probe.ok ? ["  open ", "ok"] : probe.unreadable ? ["unread ", "warn"] : ["  shut ", "dim"];
        return [...fit([s(mark[0], mark[1]), s(label)], 30), s(detail || "", "dim")];
      };
      doorsBody = rows(
        blank(),
        rule(INNER, "what is behind them"),
        door("llms.txt", doors.llms, doors.llms.ok ? `${doors.llms.bytes} bytes` : doors.llms.why || doors.llms.wrongType),
        door(
          "markdown twin",
          doors.markdown,
          doors.markdown.ok ? `${doors.markdown.bytes} bytes` : doors.markdown.wrongType ? `answered ${doors.markdown.wrongType}` : doors.markdown.why,
        ),
        door("agent card", doors.agentCard, doors.agentCard.ok ? "present" : doors.agentCard.why || doors.agentCard.wrongType),
        door("api catalog", doors.apiCatalog, doors.apiCatalog.ok ? "present" : doors.apiCatalog.why || doors.apiCatalog.wrongType),
        door("mcp tools/list", doors.mcp, doors.mcp.ok ? `${doors.mcp.count} tools` : doors.mcp.detail || "no server"),
        doors.mcp.ok && doors.mcp.tools.length
          ? rows(
              blank(),
              // LISTED, NEVER CALLED. tools/list asks a server to describe itself;
              // tools/call is execution on somebody else's infrastructure.
              rule(INNER, "their tools: listed, never called"),
              ...doors.mcp.tools.slice(0, 8).map((t) => [...fit([s(t.name, "strong")], 24), s(t.description, "dim")]),
            )
          : blank(),
      );
    }
  }

  return {
    title: `lens - ${obs.finalUrl || obs.url}`,
    body: rows(lensReadout(obs), doorsBody),
    status: [
      keyHints([
        ["&url=", "another target"],
        ["&doors=1", "read through them"],
      ]),
      stateLine(state),
    ],
  };
}

// ── radar: the instrument for a sensor somebody else is holding ───────────
function radarIdleFrame(): TerminalFrame {
  return cachedIdleFrame("radar", () => {
    const title = "radar - post readings, get an instrument";
    return {
      title,
      text: plainDoc(
        title,
        [
          ...plainWrap(
            "A server has no antenna and neither does an agent, so this half does not sense anything. POST signal readings and it draws them: concentric bands by strength, a meter and a trend per source.",
            INNER,
          ),
          "",
          "  node tools/photos/radar-sample.ts --at https://aadhar.sh",
          '  curl -X POST aadhar.sh/radar -d \'{"samples":[{"name":"AP","rssi":-58}]}\'',
          "",
          plainRule(INNER, "the shape"),
          plainKv("name", "whatever you want on the label", INNER, 10),
          plainKv("rssi", "dBm, negative; anything else is dropped rather than fatal", INNER, 10),
          plainKv("kind", "optional tag, e.g. wifi or ble", INNER, 10),
          plainKv("history", "optional trailing readings, for the trend sparkline", INNER, 10),
          "",
          plainRule(INNER, "what it will not pretend to know"),
          ...plainWrap(
            "RSSI is a scalar: it carries distance-ish information and no bearing. The rings are real; the angles are a hash of the name, stable so nothing jumps between frames, and meaningless. Bands are findphone's field calibration.",
            INNER,
          ),
          "",
          ...plainWrap(
            "Nothing is stored. Post the whole set each time, which also means device names travel in the request, so use --anonymize when pointing the sampler at a public host.",
            INNER,
          ),
        ],
        [
          plainKeys([
            ["POST", "readings"],
            [`${RADAR_LIMITS.samples}`, "max sources"],
          ]),
        ],
      ),
    };
  });
}

// ── dict: will a browser ever actually use your dictionary? ───────────────
const VERDICT_STYLE: Record<string, SpanStyle> = { ok: "ok", warn: "warn", veto: "bad" };
const VERDICT_MARK: Record<string, string> = { ok: "  ok  ", warn: " warn ", veto: " VETO " };

export async function dictFrame(env, request, state, ctx): Promise<TerminalFrame> {
  if (!state.url.trim()) {
    return cachedIdleFrame("dict", () => {
      const title = "dict - compression dictionary lint";
      return {
        title,
        text: plainDoc(
          title,
          [
            ...plainWrap(
              "Compression dictionaries fail silently. Chromium declines to register a perfectly good one because of a cache directive on it, and nothing tells you: no console warning, no header, no failed request. Your site just serves full responses forever while you believe it is serving deltas.",
              INNER,
            ),
            "",
            "  curl 'aadhar.sh/dict?url=https://example.com/app.js'",
            "",
            plainRule(INNER, "what it checks"),
            ...plainWrap(
              "The rules that decide registration, applied to the response headers of the resource you point it at, plus the other half of the handshake: whether a delta-serving response varies on available-dictionary. A cache that does not is not a slow page, it is ERR_CONTENT_DECODING_FAILED.",
              INNER,
            ),
            "",
            plainRule(INNER, "measured on this origin"),
            ...MEASURED.map(([label, value]) => plainKv(label, value, INNER, 26)),
            "",
            ...plainWrap(
              "There is deliberately no delta calculator here. workerd's node:zlib has zstdCompressSync and SILENTLY IGNORES its dictionary option (measured 2026-08-05: identical byte counts with the right dictionary, a wrong one, and none). A delta computed here would be plain zstd reporting a saving that does not exist.",
              INNER,
            ),
          ],
          [plainKeys([["&url=", "audit a resource"]])],
        ),
      };
    });
  }

  const gated = await TERMINAL_DICT.run({ url: state.url }, request, env, ctx);
  if (gated.kind !== "ok") return refusalFrame("dict", gated);
  const { url, value: audit } = gated.value;
  const target = { url };
  if (!audit.ok || !audit.dictionary || !audit.consumer) {
    return {
      title: "dict - unreadable",
      body: [[s(audit.unreadable ? `could not reach it: ${audit.why}` : audit.why, audit.unreadable ? "warn" : "bad")]],
      status: stateLine(state),
    };
  }

  const { dictionary, consumer } = audit;
  return {
    title: `dict - ${target.url}`,
    body: rows(
      kv("status", audit.status, INNER, { gutter: 16 }),
      kv("cache-control", dictionary.cacheControl || "(none)", INNER, { gutter: 16 }),
      blank(),
      rule(INNER, "as a dictionary"),
      // Every rule prints, including the ones that passed. A lint that shows only
      // failures leaves you unsure whether it looked.
      ...dictionary.results.map((r) => [s(VERDICT_MARK[r.verdict], VERDICT_STYLE[r.verdict]), ...fit([s(r.title, "strong")], 26), s(r.detail, "dim")]),
      blank(),
      dictionary.registers
        ? [
            s(
              dictionary.warns.length ? "  Chromium will register this, but read the warnings above." : "  Chromium will register this.",
              dictionary.warns.length ? "warn" : "ok",
            ),
          ]
        : [s(`  Chromium will NOT register this: ${dictionary.vetoes.map((v) => v.title).join(", ")}.`, "bad")],
      blank(),
      rule(INNER, "as a delta-served response"),
      kv("content-encoding", consumer.encoding || "(none)", INNER, { gutter: 20 }),
      kv("vary", consumer.vary || "(none)", INNER, { gutter: 20 }),
      consumer.isDelta && !consumer.variesOnDictionary ? [s("  serving a delta WITHOUT vary: available-dictionary; a shared cache will hand", "bad")] : blank(),
      consumer.isDelta && !consumer.variesOnDictionary
        ? [s("  this to a client with no dictionary: ERR_CONTENT_DECODING_FAILED, not a slow page.", "bad")]
        : blank(),
    ),
    status: [[s("verdict ", "label"), s(dictionary.registers ? "registers" : "never registers", dictionary.registers ? "ok" : "bad")], stateLine(state)],
  };
}

// ── cache: does your validator actually revalidate? ───────────────────────
const CACHE_MARK: Record<string, string> = { ok: "  ok  ", warn: " warn ", veto: " VETO ", "bad-but-explained": " 200  " };
const CACHE_STYLE: Record<string, SpanStyle> = { ok: "ok", warn: "warn", veto: "bad", "bad-but-explained": "warn" };

export async function cacheFrame(env, request, state, ctx): Promise<TerminalFrame> {
  if (!state.url.trim()) {
    return cachedIdleFrame("cache", () => {
      const title = "cache - a behavioral revalidation lint";
      return {
        title,
        text: plainDoc(
          title,
          [
            ...plainWrap(
              "Plenty of origins serve an ETag that can never match: compression or a template nonce varies per response, so every If-None-Match comes back 200 with a full body. The headers look perfect and nothing warns, while your cache revalidates forever and never once succeeds.",
              INNER,
            ),
            "",
            "  curl 'aadhar.sh/cache?url=https://example.com/app.css'",
            "",
            plainRule(INNER, "what it does"),
            ...plainWrap(
              "No header grading. It fetches the target twice to see whether the validator survives two identical requests, then replays it with If-None-Match and reports what the origin actually did. For HTML it also asks for a second representation and checks the Vary header against the answer: the shared-cache trap this site hit in production (#195).",
              INNER,
            ),
            "",
            plainKv("cost", "3-4 subrequests, headers only; bodies are cancelled unread", INNER, 8),
            plainKv("shares", `Lens's ${LENS_BUDGETS.inspect.max}/min per-address budget`, INNER, 8),
          ],
          [plainKeys([["&url=", "probe a resource"]])],
        ),
      };
    });
  }

  const gated = await TERMINAL_CACHE.run({ url: state.url }, request, env, ctx);
  if (gated.kind !== "ok") return refusalFrame("cache", gated);
  const { url, value: probe } = gated.value;
  const target = { url };
  if (!probe.ok || !probe.verdict || !probe.observations) {
    return {
      title: "cache - unreadable",
      body: [[s(probe.unreadable ? `could not reach it: ${probe.why}` : probe.why, probe.unreadable ? "warn" : "bad")]],
      status: stateLine(state),
    };
  }

  const { verdict } = probe;
  return {
    title: `cache - ${target.url}`,
    body: rows(
      kv("status", probe.status, INNER, { gutter: 16 }),
      kv("cache-control", probe.observations.first.headers["cache-control"] || "(none)", INNER, { gutter: 16 }),
      blank(),
      rule(INNER, "what the origin actually did"),
      ...verdict.findings.map((f) => [
        s(CACHE_MARK[f.verdict] || "  ??  ", CACHE_STYLE[f.verdict] || "dim"),
        ...fit([s(f.id, "strong")], 16),
        s(f.detail, "dim"),
      ]),
      blank(),
      verdict.healthy
        ? [s("  Revalidation works: a warm client pays headers, not bodies.", "ok")]
        : [s(`  Revalidation is broken here: ${verdict.vetoes.map((v) => v.id).join(", ")}.`, "bad")],
    ),
    status: [[s("verdict ", "label"), s(verdict.healthy ? "revalidates" : "never revalidates", verdict.healthy ? "ok" : "bad")], stateLine(state)],
  };
}

// ── agent-ready: the scorecard, pointed at anyone including us ────────────
export async function agentReadyRoute(env, request, state, ctx): Promise<TerminalFrame> {
  // No url means audit THIS origin and show the bill. That default is the
  // dogfood: the tool that grades other people grades its author first.
  if (!state.url.trim()) {
    return agentReadyFrame(`https://${CANONICAL_HOST}/`, env, { self: true });
  }
  const gated = await TERMINAL_AGENT_READY.run({ url: state.url }, request, env, ctx);
  return gated.kind === "ok" ? gated.value.value : refusalFrame("agent-ready", gated);
}

// ── encode: what did your encoder actually do? ────────────────────────────
export async function encodeFrame(env, request, state, ctx): Promise<TerminalFrame> {
  if (!state.url.trim()) {
    return cachedIdleFrame("encode", () => {
      const title = "encode - what did your encoder actually do?";
      return {
        title,
        text: plainDoc(
          title,
          [
            ...plainWrap(
              "Point it at a JPEG or an AVIF and it reads the container: quantization tables, the scan script, component sampling factors, the av1C record. No pixels are decoded, which is the only reason this can run in a Worker at all.",
              INNER,
            ),
            "",
            "  curl 'aadhar.sh/encode?url=https://example.com/photo.jpg'",
            "",
            plainRule(INNER, "what it will tell you"),
            plainKv("chroma", "JPEG 4:4:4 is a byte tax; AVIF 4:4:4 wins at equal bytes", INNER, 12),
            plainKv("scan", "baseline vs progressive, and how many scans", INNER, 12),
            plainKv("quality", "estimated against the IJG Annex K table, with the deviation shown", INNER, 12),
            plainKv("depth", "8-bit vs 10-bit AVIF: the latter measured ~6% smaller here, free", INNER, 12),
            plainKv("metadata", "ICC/EXIF/XMP riding along on a thumbnail", INNER, 12),
            "",
            ...plainWrap(
              "Quality is an ESTIMATE and the frame says so. There is no quality number in a JPEG, only quantization tables, and every tool that prints one is inferring it. The method and its deviation are shown so the number can be argued with.",
              INNER,
            ),
          ],
          [plainKeys([["&url=", "read an image"]])],
        ),
      };
    });
  }

  const gated = await TERMINAL_ENCODE.run({ url: state.url }, request, env, ctx);
  if (gated.kind !== "ok") return refusalFrame("encode", gated);
  const { url, value: got } = gated.value;
  const target = { url };
  if (!got.ok) {
    return {
      title: "encode - unreadable",
      body: [[s(got.unreadable ? `could not fetch it: ${got.why}` : got.why, got.unreadable ? "warn" : "bad")]],
      status: stateLine(state),
    };
  }

  // Sniffed from magic bytes, never from content-type: a mislabelled response is
  // common and the parse has to match the actual container.
  const kind = sniff(got.bytes);
  const info = kind === "jpeg" ? parseJpeg(got.bytes) : kind === "avif" ? parseAvif(got.bytes) : null;
  if (!info) {
    return {
      title: `encode - ${kind || "unknown container"}`,
      body: rows(
        [s(kind === "heif" ? "HEIF/HEIC container." : kind ? `${kind} container.` : "unrecognised container.", "warn")],
        blank(),
        ...wrap(
          kind === "heif"
            ? "The EXIF and recipe are reachable in here without decoding, but the encode facts live in boxes this lint does not read yet. JPEG and AVIF are the two it knows."
            : "This reads JPEG and AVIF. Both are answerable from the container; PNG and WebP would need their own readers.",
          INNER,
        ).map((row) => [s(row, "dim")]),
      ),
      status: stateLine(state),
    };
  }
  const inspected = got.truncated ? { ...info, truncated: true } : info;

  return {
    title: `encode - ${target.url}`,
    body: encodeReadout(inspected, got.declaredLength),
    status: [
      [s("read ", "label"), s(`${Math.min(got.bytes.length, ENCODE_CAP).toLocaleString()} bytes of container`, "dim"), s("  no pixels decoded", "dim")],
      stateLine(state),
    ],
  };
}

// ── the index frame ───────────────────────────────────────────────────────
function indexFrame() {
  const app = (name, line) => rows([s(`  /${name}`, "accent")], ...wrap(line, INNER - 4).map((row) => [s("    " + row)]), blank());
  return {
    title: "aadhar.sh - terminal utilities",
    body: rows(
      ...wrap(
        "Three programs, drawn as terminal frames. Each one answers a plain GET, so curl works and so does an agent with nothing but an HTTP client. The same frames are callable over MCP at /mcp.",
        INNER,
      ).map((row) => [s(row)]),
      blank(),
      rule(INNER, "programs"),
      blank(),
      app(
        "finger",
        "Who runs this host: writing, reading, listening, photographs, neighborhood, availability, deploy log, and a search over all of it. Drivable: send keys, get the next frame.",
      ),
      app(
        "photos",
        "The photo archive, filterable by film simulation, body, lens, and caption. Opening a frame shows its exposure and the in-camera recipe it was shot with.",
      ),
      app("lens", "Inspect any public URL the way a machine does: readability, agent doors, and what one scan of it costs to read."),
      app(
        "cache",
        "Does your ETag ever actually 304? Fetches twice, replays the validator, and reports what the origin DID, the failure header-reading graders cannot see.",
      ),
      app(
        "encode",
        "What did your encoder actually do? Reads a JPEG or AVIF container (quantization tables, scan script, subsampling, bit depth) and says where bytes are being left on the table. No pixels decoded.",
      ),
      app("agent-ready", "How much of an origin can a machine actually use, and what this one cost to build. Doors are counted, never scored."),
      app(
        "dict",
        "Will a browser ever actually use the compression dictionary you are serving? The registration rules are undocumented, unguessable, and fail in total silence. This encodes them, measured.",
      ),
      app(
        "radar",
        "An instrument with no antenna: POST signal readings from a machine that has one and it draws them as bands, meters and trends. The sensor is yours; the display is here.",
      ),
      rule(INNER, "driving"),
      ...wrap(
        "?k=<one key> or ?keys=<up to 32>. Named keys: <cr> <esc> <tab> <sp>. Every frame prints the URL that produced it, so state is a link rather than a session. Add ?plain=1 to drop the ANSI colour.",
        INNER,
      ).map((row) => [s(row, "dim")]),
    ),
    status: keyHints([
      ["/finger", "start here"],
      ["?", "help inside any app"],
    ]),
  };
}

// ── HTTP ──────────────────────────────────────────────────────────────────
const TERMINAL_APPS = new Set(["finger", "photos", "lens", "radar", "dict", "cache", "agent-ready", "encode"]);

async function buildFrame(name, request, env, ctx, url) {
  const tokens = tokenizeKeys(url.searchParams.get("keys") ?? url.searchParams.get("k") ?? "");
  const state = readState(url, name);
  if (name === "finger") return fingerFrame(env, ctx, request, state, tokens);
  if (name === "photos") return photosFrame(env, ctx, state, tokens);
  if (name === "lens") return lensFrame(env, request, state, ctx);
  if (name === "radar") return radarIdleFrame();
  if (name === "dict") return dictFrame(env, request, state, ctx);
  if (name === "cache") return cacheFrame(env, request, state, ctx);
  if (name === "agent-ready") return agentReadyRoute(env, request, state, ctx);
  if (name === "encode") return encodeFrame(env, request, state, ctx);
  return null;
}

const frameLines = (frame) => plainFrame({ title: frame.title, body: frame.body, status: frame.status });

/** The frame as plain text: what curl, MCP, and the contract tests all read. */
export function frameText(frame: TerminalFrame) {
  return frame.text ?? emit(frameLines(frame));
}

// ── a tool asked for HTML ─────────────────────────────────────────────────
// The frame, in a <pre>, in the ordinary site window. What a browser needs from
// a TOOL route is the same text curl gets, made legible.
function toolPage(frame, path) {
  return lunaPage({
    title: `aadhar.sh${path}`,
    path: `aadhar.sh${path}`,
    width: 760,
    description: String(frame.title || "").slice(0, 140),
    robots: "noindex",
    cache: "no-store",
    css: `/*min*/\n.tool-out{font:12px/1.5 var(--font-mono);white-space:pre;overflow-x:auto;margin:0}`,
    headers: { "x-robots-tag": "noindex" },
    body: unsafeHtml(`<pre class="tool-out">${esc(frameText(frame))}</pre>`),
  });
}

// ── routing: a tool is a SERVICE, the frame is a REPRESENTATION ───────────
// Tools live at the ROOT, next to /lens and /photos and /coffee, because that is
// where this site puts utilities, while content pages nest. Filing them under
// /terminal/* would organise them by how they RENDER rather than by what they
// are, which is the wrong lesson for a site whose argument is "here is how you
// expose services to agents".
//
// So the frame joins .md as a REPRESENTATION rather than a location, and every
// tool answers three ways from one URL:
//
//   /dict                       Accept: text/html  -> the page
//   /dict                       anything else      -> the frame (curl, agents)
//   /dict.txt                                      -> the frame, explicitly
//
// Exactly the markdown-twin contract this site already runs on.
export const TOOL_NAMES = TERMINAL_APPS;

/** Shared by every tool route. */
async function serveFrame(name, request, env, ctx, url: URL, { explicitText = false } = {}) {
  // radar is the ONE tool that takes a POST, because it is the one whose input
  // this server cannot produce: the readings come from a machine with an
  // antenna. Everything else stays GET-only, so the surface does not quietly
  // become writable.
  if (request.method === "POST" && name === "radar") {
    const capped = await cappedRequestBody(request);
    if (!capped) return new Response("radar: that body is too large for its samples.\n", { status: 413 });
    let payload: { source?: unknown; samples?: unknown } | null = null;
    try {
      payload = await capped.json();
    } catch {
      payload = null;
    }
    const samples = readSamples(payload);
    const frame = radarFrame(samples, { source: asScalarText(payload?.source).slice(0, 60) });
    return new Response(frameText(frame) + "\n", {
      headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", "x-robots-tag": "noindex" },
    });
  }

  const frame = await buildFrame(name, request, env, ctx, url);
  if (!frame) return new Response("not found\n", { status: 404 });
  const wantsHtml = !explicitText && (request.headers.get("accept") || "").includes("text/html") && !url.searchParams.has("plain");

  if (wantsHtml) return toolPage(frame, url.pathname);
  // ANSI by default over plain HTTP, because the usual caller of a text/plain
  // route from a terminal IS a terminal. ?plain=1 drops it; MCP never asks for it.
  return new Response(frameText(frame) + "\n", {
    headers: {
      "content-type": "text/plain; charset=utf-8",
      // Frames are per-query and several are live (playlist, calendar, lens), so
      // no shared cache should hold one. The route also negotiates on Accept,
      // which a URL-keyed edge cache cannot represent — the trap lib/cache.ts
      // documents for the markdown twins.
      "cache-control": "no-store",
      "x-robots-tag": "noindex",
      vary: "accept",
    },
  });
}

/** Every tool in TOOL_NAMES, and its .txt representation. */
export async function handleTool(request, env, ctx, url = new URL(request.url)) {
  const raw = url.pathname.replace(/^\//, "").replace(/(?<!\/)\/+$/, "");
  const explicitText = raw.endsWith(".txt");
  const name = raw.replace(/\.txt$/, "");
  if (!TOOL_NAMES.has(name)) {
    // The index frame IS the 404 body: a wrong name gets every right one, with a
    // sentence each.
    return new Response(`no such tool: ${name}\n\n${frameText(indexFrame())}\n`, {
      status: 404,
      headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
    });
  }
  return serveFrame(name, request, env, ctx, url, { explicitText });
}

/** The MCP entry point: a frame as plain text, never coloured. */
export async function terminalToolFrame(app, args, request, env, ctx) {
  const url = new URL(`https://aadhar.sh/${app}`);
  for (const [key, value] of Object.entries(args || {})) {
    if (value !== undefined && value !== null && value !== "") url.searchParams.set(key, asScalarText(value).slice(0, 512));
  }
  const frame = await buildFrame(app, request, env, ctx, url);
  if (!frame) return { _error: `unknown tui program: ${app}` };
  return { frame: frameText(frame), url: url.pathname + url.search };
}
