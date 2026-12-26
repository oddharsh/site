// webmention.ts — the inbound half of Webmention (W3C REC, 2017): the open
// web's way to tell this site "I linked to you." Spiritually a trackback, which
// makes it period-correct for a site that renders as Windows XP, and it is the
// only standard mechanism by which someone else's page can appear on aadhar.sh.
//
// The lifecycle, and where each guarantee comes from:
//
//   1. POST /webmention {source, target}  — form-encoded, unauthenticated. The
//      open web is the sender, so there is no account to hold.
//   2. Cheap synchronous gate: is `target` one of MY pages, and one flagged
//      webmention:true in site-manifest.json? Is `source` a public http(s) URL?
//      Is this IP under budget? Then 202 Accepted and the work moves to
//      ctx.waitUntil — the spec explicitly allows async verification, and it
//      keeps a slow third-party fetch off the request path.
//   3. Verify (the anti-forgery step): fetch `source` as AadharshBot and confirm
//      it ACTUALLY links to `target`. This is why webmention isn't spam by
//      construction — you cannot claim a link that isn't there. The fetch reuses
//      Lens's SSRF guard (validateLensTarget) and capped reader, because
//      "fetch an attacker-supplied URL" is already a solved problem in this
//      codebase and solving it twice is how the second copy gets it wrong.
//   4. Store as PENDING and email the host a signed approve/decline pair, using
//      the same HMAC construction cal uses for booking approvals. Nothing is
//      displayed unmoderated: verification stops forgeries, moderation stops the
//      verified-but-garbage.
//   5. GET /webmention/approve?t=&sig= flips it live; /decline marks it
//      declined. Either link acts only on a PENDING mention, so a decision is
//      final: a re-send of a declined mention stays declined and mails nobody,
//      and a decline link can't take down a mention that is already live.
//
// Re-sending is the spec's own edit/delete signal, so a repeat send re-verifies
// and, when the source no longer links here (or is gone), retracts the mention.
// A displayed mention should still be TRUE, the same reason /around re-crawls.
import { fetchFollowingPublicRedirects, privateHostBlocked, validateLensTarget } from "./lib/public-fetch.ts";
import { readResponseCapped } from "./lib/crawl.ts";
import { commentEnd, inertElementEnd, openersBefore } from "./lib/inert-html.ts";
import { cappedRequestBody, esc, extractMeta, extractTitle } from "./lib/http.ts";
import { mf2All, mf2First, mf2Strings, mf2Values, parseMf2 } from "./lib/mf2.ts";
import { readPosts } from "./writing.ts";
import { overBudget, rateLimitedHeaders } from "./lib/ratelimit.ts";
import { sign, verify } from "./lib/sign.ts";
import { resendSend } from "../../cal/src/email.ts";
import { WEBMENTION_PATHS, WEBMENTION_SECTIONS } from "./lib/site-manifest.ts";
import type { Read } from "./lib/island.ts";
import { dropRegions } from "./lib/text.ts";
import { span } from "./lib/trace.ts";
import { sortLine, sortMention, sortSubjectTag } from "./webmention-sort.ts";

// One bucket, one ceiling, matching the /lens posture. Fails OPEN without the
// binding (dev): this is abuse control, and the SSRF guard is what enforces
// safety. `max` is mirrored in cloudflare.config.ts's rate-limit bindings and a contract test
// pins the pair, the same as every /lens budget.
export const WEBMENTION_BUDGET = { name: "webmention", binding: "WEBMENTION_RL", max: 10 };
const SOURCE_BYTE_CAP = 512 * 1024; // a blog post that needs more isn't a mention
const SOURCE_TIMEOUT_MS = 8000;
const EXCERPT_MAX = 320;

// ── storage ────────────────────────────────────────────────────────────────
// Its own database (SOCIAL_DB / aadhar-social), deliberately NOT the deploy-log
// DB: social content is third-party, moderated, and mutable, while the
// checkpoints table is the site's own append-only history. Created lazily like
// census.ts and around.ts do, so a fresh binding self-provisions instead of
// requiring a migration step before the route works. migrations/0001_webmentions.sql
// carries the same DDL for anyone who prefers to apply it up front.
const TABLE = "webmentions";
// The status column's only values. pending -> approved and pending -> declined
// are the host's moves; the column has no CHECK constraint, so adding declined
// and retracted needed no migration. retracted is a tombstone: the sender's
// page stopped linking here, and the row stays so a slower, older send of the
// same pair can't write over it (received_at orders them; see processMention).
type MentionStatus = "pending" | "approved" | "declined" | "retracted";
// Keyed by binding: one isolate holds one D1, but bun test runs every file in
// one process, each with its own database (issue 2333).
const ensured = new WeakSet();
async function ensureTable(db) {
  if (ensured.has(db)) return;
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS ${TABLE} (
      id TEXT PRIMARY KEY,
      source TEXT NOT NULL,
      target TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'mention',
      author TEXT,
      author_url TEXT,
      title TEXT,
      excerpt TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      received_at INTEGER NOT NULL,
      approved_at INTEGER,
      UNIQUE (source, target)
    )`,
    )
    .run();
  ensured.add(db);
}

// A mention is identified by (source, target), so a re-send updates the existing
// row instead of minting a duplicate. Deterministic id keeps the signed
// approve/decline links stable across re-sends of the same pair.
async function mentionId(source, target) {
  const data = new TextEncoder().encode(`${source}|${target}`);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return new Uint8Array(digest).subarray(0, 12).toHex();
}

export async function handleWebmention(request, env, ctx) {
  if (request.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: { "access-control-allow-origin": "*", "access-control-allow-methods": "POST, OPTIONS", "access-control-allow-headers": "content-type" },
    });
  }
  if (request.method !== "POST") {
    // GET on the endpoint is a human poking at it; say what it is rather than 405ing blankly.
    return text(
      "This is the Webmention endpoint for aadhar.sh. POST source= and target= (application/x-www-form-urlencoded). See https://www.w3.org/TR/webmention/",
      405,
      { allow: "POST, OPTIONS" },
    );
  }

  const capped = await cappedRequestBody(request);
  if (!capped) return text("That body is too large for a source and a target.", 413);
  let form;
  try {
    form = await capped.formData();
  } catch {
    return text("Send application/x-www-form-urlencoded with source and target.", 400);
  }
  const source = String(form.get("source") || "").trim();
  const target = String(form.get("target") || "").trim();

  if (!source || !target) return text("Both source and target are required.", 400);
  if (source === target) return text("source and target must differ.", 400);

  // target must be a real, mention-enabled page on THIS origin. Checking the
  // registry (not just the origin) means turning mentions on for a section is a
  // manifest flag, not a code change — and a target we don't accept gets a plain
  // 400 rather than a silently-swallowed mention.
  const origin = new URL(request.url).origin;
  const targetPath = sameOriginPath(target, origin);
  if (!targetPath) return text("target must be a URL on this site.", 400);
  if (!(await acceptsWebmention(targetPath, env))) {
    return text("That page does not accept webmentions.", 400);
  }

  // source must be a public http(s) URL — the same guard Lens uses before it
  // fetches anything a stranger names.
  const checked = validateLensTarget(source);
  if (!checked.ok) return text(`source: ${checked.error}`, 400);

  // …and then it must be an ABSOLUTE one, which that guard deliberately does not
  // require. validateLensTarget prepends https:// to a schemeless string, because
  // the /lens box is a place a visitor TYPES "example.com" and means a website.
  // An endpoint that machines POST to is the opposite case: the spec's `source`
  // is a URL, and guessing at a scheme accepts input that was never one.
  //
  // Measured against production 2026-08-28, running webmention.rocks receiver
  // test 2, whose entire contract is "HTTP 400 for all the requests it receives":
  // `source=/some/path` became `https:///some/path`, passed every check, and came
  // back 202. The mention then died quietly in verification, so the only visible
  // symptom was a conformance test failing. `https:///x` gets in the same way and
  // is checked here too: it carries a scheme and no host at all.
  //
  // The lens guard is left alone on purpose. Both surfaces are right about their
  // own callers, and the difference is who is doing the typing.
  if (!absoluteHttpUrl(source)) return text("source must be an absolute http(s) URL.", 400);
  if (sameOriginPath(checked.url, origin)) return text("source must be on another site.", 400);

  if (await overBudget(WEBMENTION_BUDGET, request, env)) {
    return text("Too many webmentions from this address; try again in a minute.", 429, rateLimitedHeaders(WEBMENTION_BUDGET));
  }

  // Accepted: everything past here is slow (a third-party fetch, D1, email), and
  // the spec is explicit that verification may be async. The sender gets 202
  // immediately and never waits on my moderation.
  // Stamped when the send arrives, not when its write lands: a sender sends
  // after each edit, so a later arrival saw the page no earlier than an older
  // one, while their fetches can finish in either order.
  const seenAt = Date.now();
  const job = processMention(checked.url, origin + targetPath, seenAt, request, env).catch((e: unknown) =>
    console.error("webmention processing failed", e instanceof Error && e.message ? e.message : e),
  );
  if (ctx?.waitUntil) ctx.waitUntil(job);
  else await job;

  // 202 and NO Location header. The spec ties Location to 201, where it must
  // point at a status URL the sender can poll; on a 200 or 202 it has no
  // defined meaning, and webmention.rocks receiver test #1 fails a 202 that
  // carries one. /inbox was never a status URL for this mention anyway, since
  // a pending mention deliberately does not appear there. It stays in the body,
  // which is where a human poking at the endpoint will read it.
  return text("Accepted. It will appear at /inbox once verified and approved.", 202);
}

// verify → parse → store pending → email the host.
async function processMention(source, target, seenAt, request, env) {
  const fetched = await fetchSource(source);

  // Retraction path: the source is gone (410/404) or no longer links here.
  // Both mean the mention should stop being displayed, per the spec's
  // update/delete semantics. It leaves a tombstone, even for a pair never
  // stored, because an older send of the same pair may still be fetching.
  // fetched.url, not `source`: relative and protocol-relative hrefs resolve
  // against where the document actually came FROM, which differs whenever the
  // source redirected.
  if (!fetched.ok || !linksTo(fetched.html, target, fetched.url)) {
    await retract(env, source, target, seenAt, fetched.ok ? "source no longer links here" : `source unreachable (${fetched.status})`);
    return;
  }

  const parsed = parseSource(fetched.html, fetched.url, target);
  const id = await mentionId(source, target);
  const db = env.SOCIAL_DB;
  if (!db) {
    console.warn("webmention verified but SOCIAL_DB is unbound; dropping", source);
    return;
  }
  await ensureTable(db);

  // A re-send of an already-approved mention refreshes its content but keeps it
  // approved — re-moderating an edit I already blessed would be busywork. A
  // declined one keeps its decline too, so a spammer who re-sends mails nobody.
  // A retracted one is linked again, so it goes back to pending.
  // The WHERE drops a send that arrived before the row's last write: its fetch
  // may have finished late, but what it saw is older. No row comes back then.
  const row: { status: MentionStatus } | null = await db
    .prepare(
      `INSERT INTO ${TABLE} (id, source, target, kind, author, author_url, title, excerpt, status, received_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)
     ON CONFLICT(source, target) DO UPDATE SET
       kind = excluded.kind, author = excluded.author, author_url = excluded.author_url,
       title = excluded.title, excerpt = excluded.excerpt, received_at = excluded.received_at,
       status = CASE ${TABLE}.status WHEN 'retracted' THEN 'pending' ELSE ${TABLE}.status END
     WHERE excluded.received_at >= ${TABLE}.received_at
     RETURNING status`,
    )
    .bind(id, source, target, parsed.kind, parsed.author, parsed.authorUrl, parsed.title, parsed.excerpt, seenAt)
    .first();

  if (row?.status !== "pending") return; // already decided, or a stale send; no email

  await emailHost(env, request, { id, source, target, ...parsed });
}

// A tombstone only has to outlive the sends that arrived before it, and a send's
// fetch gives up after SOURCE_TIMEOUT_MS. Ten minutes covers that with room.
const TOMBSTONE_TTL_MS = 10 * 60_000;

async function retract(env, source, target, seenAt, why) {
  const db = env.SOCIAL_DB;
  if (!db) return;
  await ensureTable(db);
  // A declined row stays: it's the record that keeps a re-send quiet. Any other
  // row becomes a tombstone, unless a newer send already wrote it.
  const res = await db
    .prepare(
      `INSERT INTO ${TABLE} (id, source, target, status, received_at) VALUES (?, ?, ?, 'retracted', ?)
     ON CONFLICT(source, target) DO UPDATE SET status = 'retracted', approved_at = NULL, received_at = excluded.received_at
     WHERE ${TABLE}.status != 'declined' AND excluded.received_at >= ${TABLE}.received_at`,
    )
    .bind(await mentionId(source, target), source, target, seenAt)
    .run();
  if (res?.meta?.changes) console.log(`webmention retracted (${why})`, source, "->", target);
  // Retractions are also when old tombstones go: one older than
  // TOMBSTONE_TTL_MS lasts until the next retraction of any pair.
  await db
    .prepare(`DELETE FROM ${TABLE} WHERE status = 'retracted' AND received_at < ?`)
    .bind(seenAt - TOMBSTONE_TTL_MS)
    .run();
}

// ── fetching the source ────────────────────────────────────────────────────
// Identifies honestly as AadharshBot, follows redirects one hop at a time (a
// mention often comes from a shortened or canonical URL) and checks EVERY hop
// against the blocklist, so a public URL cannot redirect into private space.
// Caps both time and bytes. The check runs before each hop: checking only the
// final host still makes the blind request to a private one.
async function fetchSource(url) {
  try {
    const signal = AbortSignal.timeout(SOURCE_TIMEOUT_MS);
    const followed = await fetchFollowingPublicRedirects(
      url,
      () => ({
        headers: { "user-agent": "AadharshBot/1.0 (+https://aadhar.sh/bot)", accept: "text/html,application/xhtml+xml" },
        signal,
      }),
      (candidate) => {
        try {
          const u = new URL(candidate);
          if (u.protocol !== "http:" && u.protocol !== "https:") return { ok: false, error: "not http(s)" };
          if (privateHostBlocked(u.hostname)) return { ok: false, error: "private host" };
          return { ok: true };
        } catch {
          return { ok: false, error: "unparseable" };
        }
      },
    );
    if (!followed.ok) return { ok: false, status: 0, html: "", url: followed.url || url };
    const res = followed.response;
    const finalUrl = followed.finalUrl || res.url || url;
    if (!res.ok) return { ok: false, status: res.status, html: "", url: finalUrl };
    const body = await readResponseCapped(res, SOURCE_BYTE_CAP);
    return { ok: true, status: res.status, html: body?.text || body || "", url: finalUrl };
  } catch {
    return { ok: false, status: 0, html: "", url };
  }
}

// Regions whose text is NOT document content. An <a> written inside any of them
// is not a link: a comment is markup the author removed, a script is code, a
// template is inert until cloned, and a textarea's contents are the field's
// value. Scanning the raw source credited all four, which is the anti-forgery
// property failing in the direction that matters — anyone could claim a mention
// with markup that never renders as a link. Measured 2026-08-07 against the
// previous implementation: a link in a comment, in a <script>, and in a
// <textarea> were all credited.
//
// Stripping is the SAFE direction for this check. Removing too much loses a link
// and refuses a real mention; removing too little credits a fake one. So an
// unterminated region swallows the rest of the document on purpose.
//
// Each element region ends where the tokenizer ends it; lib/inert-html.ts reads
// that, and says which forgeries each of its rules closed. It also starts where
// the tokenizer starts one: <xmp>, <iframe>, <noembed>, <noframes> and <title>
// hold raw text too, <plaintext> runs to the end, and a name ends only at
// whitespace, `/` or `>`, so <svg-icon> is an ordinary element (2026-12-04).
// Any other `<!`, a `<?`, or a `</` without a letter after it opens a bogus
// comment that runs to the next `>`, so `<![CDATA[<a href=…>` hides its anchor
// outside foreign content (2026-12-04).
const INERT_OPEN =
  /<!--|<[!?]|<\/(?![a-zA-Z])|<(script|style|template|textarea|svg|math|noscript|xmp|iframe|noembed|noframes|title|plaintext)(?=[\t\n\f\r />])/gi;

export function documentContent(html) {
  const s = String(html ?? "");
  let out = "";
  let at = 0;
  const openers = openersBefore(s);
  INERT_OPEN.lastIndex = 0;
  for (let m = INERT_OPEN.exec(s); m; m = INERT_OPEN.exec(s)) {
    out += s.slice(at, m.index) + " ";
    const after = m.index + m[0].length;
    let end;
    if (m[1]) end = inertElementEnd(s, after, m[1].toLowerCase(), openers);
    else if (m[0] === "<!--") end = commentEnd(s, m.index);
    else {
      const close = s.indexOf(">", after);
      end = close === -1 ? -1 : close + 1;
    }
    if (end === -1) return out;
    at = end;
    INERT_OPEN.lastIndex = end;
  }
  return out + s.slice(at);
}

/** Compare on the parts of a URL that identify a page: scheme, host (which is
 *  case-insensitive), and path (which is not). Query and fragment are dropped —
 *  a mention of ?utm_source=x is a mention of the page. */
function canonicalForCompare(url) {
  return `${url.protocol}//${url.hostname.toLowerCase()}${url.pathname.replace(/\/$/, "")}`;
}

// An <a with no href matches too, with an empty group, and takes the rest of its
// tag. Any later "<a" before the same ">" could match only what this one could,
// and trying each took 817 ms on 64 KB of "<a " in Node 26 (2026-12-26).
const ANCHOR_HREF = /<a\b(?:[^>]*\bhref\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)|[^>]*)/gi;

// Does the source actually link to the target? Compare on href values so a bare
// mention of the URL in prose doesn't count as a link — the spec wants a real
// <a href>, and that distinction is the entire anti-forgery property.
//
// Hrefs are RESOLVED against the source URL rather than string-matched, so the
// spellings a real page uses all count: protocol-relative (//aadhar.sh/x) and an
// uppercase host were both refused before, and both are ordinary HTML.
export function linksTo(html, target, sourceUrl) {
  let wanted;
  try {
    wanted = canonicalForCompare(new URL(target));
  } catch {
    return false;
  }
  for (const m of documentContent(html).matchAll(ANCHOR_HREF)) {
    const raw = (m[1] ?? "").replace(/^["']|["']$/g, "").trim();
    if (!raw) continue;
    try {
      // `sourceUrl` is the base a browser would use. Without it a protocol-
      // relative href cannot be resolved at all.
      if (canonicalForCompare(new URL(raw, sourceUrl || undefined)) === wanted) return true;
    } catch {
      /* an unparseable href is not a link to anything */
    }
  }
  return false;
}

// ── parsing ────────────────────────────────────────────────────────────────
// microformats2 first (lib/mf2.ts), standard meta as the fallback, the domain as
// the floor. Never fabricate an author: an unknown author renders as the site it
// came from, which is honest and still useful.
//
// `name`, `url` and `published` are the h-entry's own. Only `title` and the
// author reach D1; `published` rides along to the moderation email, and the
// three are returned so a test can see what the parser read.
export function parseSource(html, sourceUrl, target) {
  const doc = parseMf2(html, sourceUrl);
  const entry = entryOf(doc, sourceUrl);
  const author = authorOf(html, sourceUrl, doc, entry);
  const name = squash(explicit(entry, "name")).slice(0, 200);
  const title = name || clean((extractTitle(html) || "").slice(0, 200)) || new URL(sourceUrl).hostname;
  return {
    kind: mentionKind(html, target),
    author: author.name,
    authorUrl: author.url,
    authorPhoto: author.photo,
    title,
    excerpt: excerptAround(html, target),
    name,
    url: httpUrl(mf2First(entry, "url")),
    published: squash(mf2First(entry, "published")).slice(0, 64),
  };
}

// The post the mention came from. A source page is usually one h-entry; when it
// carries several (a feed, a thread), the one whose u-url is the page itself is
// the post, and the first is the fallback.
function entryOf(doc, sourceUrl) {
  const entries = mf2All(doc).filter((i) => i.type.includes("h-entry"));
  const self = sameUrl(sourceUrl);
  return entries.find((e) => mf2Strings(e, "url").some((u) => sameUrl(u) === self)) || entries[0];
}

// A name the page SAID, rather than one mf2 implied. An implied name on an entry
// is its whole text, which is a fine name for a note and a bad title for a row.
function explicit(entry, prop) {
  if (!entry || entry.implied?.includes(prop)) return "";
  return mf2First(entry, prop);
}

// Who sent it. The floor is the hostname, which is honest and still useful, and
// the rule is that NOTHING may win this by being confidently wrong. The first
// real webmention this site received (webmention.rocks receiver test 1,
// 2026-08-28) broke that rule twice under the old regex reader:
//
//   1. An h-card wrapping only a photo, the ordinary IndieWeb shape, captured
//      whitespace as the author. Whitespace is truthy, so the hostname floor
//      never ran and the row stored an empty author.
//   2. A bare p-name fallback is worse than the hostname. Inside an h-card a
//      p-name is the author's name; inside an h-entry it is the POST's name.
//      A reader blind to the parent would have called the author "Receiver
//      Test #1".
//
// A real mf2 parse (lib/mf2.ts) replaced the regex on 2026-09-30, because the
// regex read visible text only. This site's own notes name their author as
// <data class="p-name" value="Aadharsh Pannirselvam">, which draws nothing.
// XRay, mf2py and microformats-parser all read the name.
//
// The rungs, in order. The first four are the IndieWeb authorship algorithm
// (https://indieweb.org/authorship-spec) without its one network step: we never
// fetch an author page, because this runs on a stranger's say-so.
//
//   1. the h-entry's author property
//   2. the author of an h-feed the entry sits in
//   3. rel=author
//   4. the page's representative h-card (uid = url = page, or url is a rel=me)
//   5. a top-level h-card whose url is the source site's home page, which is how
//      a personal site marks up its owner in a sidebar
//   6. <meta name="author">, then the host of any author URL found above, then
//      the source's host
//
// An author given as a URL is matched against the h-cards on the same page for
// its name, since that is where a site puts the card its u-author points at.
// Every candidate has to survive squash() as a non-empty string to win, and the
// photo is read but not stored (inbox.ts shows no avatars, by choice).
function authorOf(html, sourceUrl, doc, entry) {
  const all = mf2All(doc);
  const cards = all.filter((i) => i.type.includes("h-card"));
  const feed = entry && all.find((i) => i.type.includes("h-feed") && (i.children || []).includes(entry));
  const asItems = (card) => (card ? [{ item: card }] : []);
  const rungs = [
    () => mf2Values(entry, "author"),
    () => mf2Values(feed, "author"),
    () => (doc.rels.author || []).map((text) => ({ text })),
    () => asItems(representativeCard(doc, sourceUrl)),
    () => asItems(homeCard(doc, sourceUrl)),
  ];

  let found: { name: string; url: string; photo: string } | null = null;
  for (const rung of rungs) {
    for (const v of rung()) {
      found = resolveAuthor(v, cards);
      if (found) break;
    }
    if (found) break;
  }

  const url = httpUrl(found?.url) || new URL(sourceUrl).origin;
  const hostOf = (u) => new URL(u).hostname.replace(/^www\./, "");
  const name =
    [found?.name, extractMeta(html, "author"), found?.url && httpUrl(found.url) ? hostOf(found.url) : "", hostOf(sourceUrl)]
      .map((n) => squash(n || "").slice(0, 120))
      .find(Boolean) ?? hostOf(sourceUrl);
  return { name, url: url.slice(0, 500), photo: httpUrl(found?.photo) };
}

/** One author value to a {name, url, photo}, or null when it says nothing. An
 *  h-card is read directly; a URL looks for the h-card it names on this page;
 *  any other string is a name. */
function resolveAuthor(v, cards) {
  if ("item" in v) {
    const it = v.item;
    if (it.type.includes("h-card")) {
      const card = { name: mf2First(it, "name"), url: mf2First(it, "url"), photo: mf2First(it, "photo") };
      return squash(card.name) || httpUrl(card.url) ? card : null;
    }
    return squash(it.value) ? { name: it.value, url: "", photo: "" } : null;
  }
  const s = v.text.trim();
  if (!s) return null;
  if (!httpUrl(s)) return { name: s, url: "", photo: "" };
  const card = cards.find((c) => mf2Strings(c, "url").some((u) => sameUrl(u) === sameUrl(s)));
  return card ? { name: mf2First(card, "name"), url: s, photo: mf2First(card, "photo") } : { name: "", url: s, photo: "" };
}

// https://microformats.org/wiki/representative-h-card-parsing, over top-level
// cards only, as the spec says.
function representativeCard(doc, pageUrl) {
  const page = sameUrl(pageUrl);
  const top = doc.items.filter((i) => i.type.includes("h-card"));
  const urls = (c, p) => mf2Strings(c, p).map(sameUrl);
  const me = new Set((doc.rels.me || []).map(sameUrl));
  const byUid = top.find((c) => urls(c, "uid").includes(page) && urls(c, "url").includes(page));
  if (byUid) return byUid;
  const byMe = top.find((c) => urls(c, "url").some((u) => me.has(u)));
  if (byMe) return byMe;
  const byUrl = top.filter((c) => urls(c, "url").includes(page));
  return byUrl.length === 1 ? byUrl[0] : null;
}

function homeCard(doc, pageUrl) {
  const home = sameUrl(new URL("/", pageUrl).href);
  return doc.items.find((c) => c.type.includes("h-card") && mf2Strings(c, "url").some((u) => sameUrl(u) === home)) || null;
}

/** A URL comparable across spellings (host case, trailing slash, query), or ""
 *  when it does not parse. */
function sameUrl(raw) {
  try {
    return canonicalForCompare(new URL(raw));
  } catch {
    return "";
  }
}

/** The value itself when it is an absolute http(s) URL, else "". Anything
 *  stored as a URL is a stranger's string, and only these two schemes may be
 *  rendered as a link later. */
function httpUrl(raw) {
  const s = String(raw || "").trim();
  return absoluteHttpUrl(s) ? s.slice(0, 500) : "";
}

// The microformats2 class on the link that points at me decides how this reads
// in the inbox: a reply is a message, a like is a read receipt, a repost is a
// forward. Everything else is a plain mention.
function mentionKind(html, target) {
  const window = 400;
  // Same content-only view the link check uses: a commented-out u-in-reply-to
  // should not relabel a plain mention as a reply.
  const content = documentContent(html);
  const idx = content.indexOf(target);
  const near = idx === -1 ? content : content.slice(Math.max(0, idx - window), idx + window);
  if (/\bu-in-reply-to\b/i.test(near)) return "reply";
  if (/\bu-like-of\b/i.test(near)) return "like";
  if (/\bu-repost-of\b/i.test(near)) return "repost";
  if (/\bu-bookmark-of\b/i.test(near)) return "bookmark";
  return "mention";
}

// <svg> matters as much as <script> here: an inline icon carries a d="M9.64a1.998
// 2 0 0 0 2.83 0l1.25-1.25…" path, and a page like a GitHub gist is full of them.
// Left in, that geometry is what lands in the excerpt and makes a real mention
// read like spam.
const UNREAD_REGIONS = [
  ...["script", "style", "svg", "noscript"].map(
    (name) => new RegExp(`<${name}(?=[\\t\\n\\f\\r />])[\\s\\S]*?(?:</${name}(?=[\\t\\n\\f\\r />])[^>]*(>|$)|$)`, "gi"),
  ),
  /<!--[\s\S]*?(?:(-->|--!>)|$)/g,
];

// The capture of /class="[^"]*\be-content\b[^"]*"[^>]*>([\s\S]{0,1200})</i, in
// linear time. Every class before the same ">" shares what follows it, so each
// ">" and "<" is looked for once.
function entryContent(html: string) {
  let gt = 0;
  let lt = 0;
  for (const m of html.matchAll(/class="(?=([^"]*)")/gi)) {
    if (!/\be-content\b/i.test(m[1])) continue;
    const quote = m.index + m[0].length + m[1].length;
    if (gt <= quote) gt = html.indexOf(">", quote + 1);
    if (gt === -1) break;
    if (lt <= gt) lt = html.indexOf("<", gt + 1);
    if (lt === -1) break;
    const window = html.slice(gt + 1, gt + 1202);
    if (lt <= gt + 1201) return window.slice(0, window.lastIndexOf("<"));
  }
  return "";
}

// The sentence around the link, which is the part that actually says something
// about my page — far more useful than the post's opening line.
export function excerptAround(html, target) {
  const stripped = UNREAD_REGIONS.reduce(dropRegions, String(html));
  const hay = entryContent(stripped) || stripped;
  const idx = hay.indexOf(target);
  const start = idx === -1 ? 0 : Math.max(0, idx - 400);
  let slice = idx === -1 ? hay.slice(0, 1200) : hay.slice(start, idx + 400);

  // The window is cut at a byte offset, so it can open in the middle of a tag,
  // or worse, inside an attribute value: the tag stripper below only removes
  // COMPLETE tags, so a leading fragment survives as text. The target URL lives
  // in an href, which guarantees the cut lands mid-tag whenever it is centred on
  // a link. Detect it by which of < and > comes first, and drop both partials.
  if (start > 0) {
    const lt = slice.indexOf("<"),
      gt = slice.indexOf(">");
    if (gt !== -1 && (lt === -1 || gt < lt)) slice = slice.slice(gt + 1);
  }
  slice = slice.replace(/<[^>]*$/, "");

  const textOnly = clean(slice.replace(/<(?:[^>"']|"[^"]*"|'[^']*')*>/g, " "));
  return textOnly.slice(0, EXCERPT_MAX);
}

function clean(s) {
  return String(s || "")
    .replace(/&(?:amp|lt|gt|quot|#39|nbsp);/g, (m) => ({ "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'", "&nbsp;": " " })[m] || " ")
    .replace(/\s+/g, " ")
    .trim();
}
// For values lib/mf2.ts already decoded: a second decode would turn a page's
// literal "&amp;lt;" into "<".
function squash(s) {
  return String(s || "")
    .replace(/\s+/g, " ")
    .trim();
}

// ── moderation ─────────────────────────────────────────────────────────────
// The exact HMAC construction cal uses for booking approvals: only the holder of
// SIGNING_SECRET (me, via this email) can flip a mention live, so nobody can
// approve their own webmention by guessing a URL.
async function emailHost(env, request, m) {
  if (!env.SIGNING_SECRET || !env.RESEND_API_KEY || !env.HOST_EMAIL) {
    console.warn("webmention pending but mail/signing is unconfigured; approve at /inbox once wired", m.source);
    return;
  }
  const origin = new URL(request.url).origin;
  // Sorted only once an email will go out, so an unconfigured host spends no
  // Workers AI. The verdict labels the email and decides nothing.
  const sort = await span("webmention.sort", async (s) => {
    const r = await sortMention(env, m);
    s.setAttribute("webmention.sort_outcome", "error" in r ? r.error : "clef");
    if (!("error" in r)) {
      s.setAttribute("webmention.sort_verdict", r.verdict);
      s.setAttribute("webmention.sort_p_spam", r.probabilities.spam);
    }
    return r;
  });
  const approve = `${origin}/webmention/approve?t=${m.id}&sig=${await sign(`${m.id}|approve`, env.SIGNING_SECRET)}`;
  const decline = `${origin}/webmention/decline?t=${m.id}&sig=${await sign(`${m.id}|decline`, env.SIGNING_SECRET)}`;
  const html = `
    <p><strong>${esc(m.author)}</strong> ${esc(kindPhrase(m.kind))} <a href="${esc(m.target)}">${esc(m.target.replace(origin, ""))}</a></p>
    <p><a href="${esc(m.source)}">${esc(m.title)}</a>${m.published ? ` <span style="color:#888">published ${esc(m.published)}</span>` : ""}</p>
    ${m.excerpt ? `<blockquote style="border-left:3px solid #888;padding-left:.8em;margin-left:0;color:#333">${esc(m.excerpt)}</blockquote>` : ""}
    <p style="color:#555">${esc(sortLine(sort))}</p>
    <p>
      <a href="${approve}" style="display:inline-block;padding:8px 14px;background:#0a0;color:#fff;text-decoration:none;border-radius:3px">approve &amp; publish</a>
      &nbsp;&nbsp;
      <a href="${decline}" style="display:inline-block;padding:8px 14px;background:#900;color:#fff;text-decoration:none;border-radius:3px">decline</a>
    </p>
    <p style="color:#888;font-size:12px">verified: the source really does link to that page. signed url; only you can use these.</p>
  `;
  await resendSend(env, {
    from: "aadhar.sh <noreply@aadhar.sh>",
    to: [env.HOST_EMAIL],
    subject: `${sortSubjectTag(sort)}✉ ${m.author} ${kindPhrase(m.kind)} ${m.target.replace(origin, "")}`,
    html,
  });
}

function kindPhrase(kind) {
  return kind === "reply" ? "replied to" : kind === "like" ? "liked" : kind === "repost" ? "reposted" : kind === "bookmark" ? "bookmarked" : "mentioned";
}

export async function handleWebmentionDecision(request, env, ctx, url) {
  const decision = url.pathname.endsWith("/approve") ? "approve" : "decline";
  const id = url.searchParams.get("t") || "";
  const sig = url.searchParams.get("sig") || "";
  if (!id || !sig || !env.SIGNING_SECRET) return text("Invalid link.", 400);
  if (!(await verify(`${id}|${decision}`, sig, env.SIGNING_SECRET))) return text("That link is not valid.", 403);

  const db = env.SOCIAL_DB;
  if (!db) return text("The mention store is not connected.", 503);
  await ensureTable(db);

  const res =
    decision === "approve"
      ? await db.prepare(`UPDATE ${TABLE} SET status = 'approved', approved_at = ? WHERE id = ? AND status = 'pending'`).bind(Date.now(), id).run()
      : await db.prepare(`UPDATE ${TABLE} SET status = 'declined' WHERE id = ? AND status = 'pending'`).bind(id).run();
  if (res.meta.changes) {
    return decision === "approve" ? text("Approved. It's live at /inbox.", 200) : text("Declined. Nothing published, and a re-send stays declined.", 200);
  }
  // The link was signed for this id, so it was pending once; say what it is now.
  const row: { status: MentionStatus } | null = await db.prepare(`SELECT status FROM ${TABLE} WHERE id = ?`).bind(id).first();
  if (!row || row.status === "retracted") return text("No such mention. The sender may have retracted it.", 404);
  return text(`Already ${row.status}. This link changed nothing.`, 409);
}

// Never creates the table: this is a GET, and a preview URL runs it against the
// production database (lib/preview.ts). The CREATE it used to await cost a
// second D1 trip, median 102 ms over 37 production spans to 2026-12-26.
export async function readApprovedMentions(env, limit = 200): Promise<Read<Record<string, unknown>[]>> {
  if (!env.SOCIAL_DB) return { state: "unbound" };
  try {
    const r = await env.SOCIAL_DB.prepare(
      `SELECT source, target, kind, author, author_url, title, excerpt, approved_at
       FROM ${TABLE} WHERE status = 'approved' ORDER BY approved_at DESC LIMIT ?`,
    )
      .bind(Math.min(limit, 500))
      .all();
    const mentions = (r && r.results) || [];
    return mentions.length ? { state: "ok", value: mentions } : { state: "empty" };
  } catch (e) {
    // No table yet reads as no mentions. The D1 binding says "D1_ERROR: no such
    // table: webmentions: SQLITE_ERROR" (local workerd, 2026-12-26); the \b keeps
    // webmention-send.ts's webmentions_sent from matching.
    if (/no such table: webmentions\b/.test(String(e?.message || e))) return { state: "empty" };
    return { state: "error" };
  }
}

// ── which pages accept a mention ───────────────────────────────────────────
// Two sources, one rule. The registry names the pages directly (garage/lwe
// content). A section flagged webmention (/writing) also vouches for its leaf
// posts, which live in posts.json rather than the manifest — so a new note
// accepts mentions the moment it's published, with no second list to update.
const WEBMENTION_PATH_SET = new Set(WEBMENTION_PATHS);

export async function acceptsWebmention(path, env) {
  if (WEBMENTION_PATH_SET.has(path)) return true;
  if (!WEBMENTION_SECTIONS.includes("/writing") || !path.startsWith("/writing/")) return false;
  const slug = path.slice("/writing/".length);
  if (!slug || slug.includes("/") || slug.includes(".")) return false;
  return (await readPosts(env)).some((p) => p.slug === slug);
}

/** A URL a machine sent, rather than a string a person typed: it carries an
 *  http(s) scheme and a host of its own, and nothing is inferred.
 *
 *  The SHAPE is checked before the parse, and that order is the whole point.
 *  WHATWG parsing is forgiving about the slashes after a scheme, so
 *  `new URL("https:///some/path")` does not come back host-less the way it
 *  reads: it comes back with host `some` and path `/path`. So a parse-only
 *  check accepts it, and what it accepts is an instruction to fetch a hostname
 *  the sender never wrote. Found by the suite's network tripwire, which caught
 *  a test firing at `https://no-host/`. */
export function absoluteHttpUrl(raw) {
  const s = String(raw ?? "");
  // scheme, exactly two slashes, then something that is already the host
  if (!/^https?:\/\/[^/\\?#]/i.test(s)) return false;
  try {
    const u = new URL(s);
    return (u.protocol === "http:" || u.protocol === "https:") && !!u.hostname;
  } catch {
    return false;
  }
}

function sameOriginPath(raw, origin) {
  try {
    const u = new URL(raw);
    if (u.origin !== origin) return null;
    return u.pathname.replace(/(?<!\/)\/+$/, "") || "/";
  } catch {
    return null;
  }
}

function text(body, status, extra = {}) {
  return new Response(body + "\n", {
    status,
    headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", "access-control-allow-origin": "*", ...extra },
  });
}
