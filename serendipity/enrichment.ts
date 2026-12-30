import { jsonResponse } from "../src/worker/lib/http.ts";
import { asList, asRecord, asText } from "../src/worker/lib/parse.ts";
import { EVENT_TAGS_DDL, askClef, buildTagRequest, tagInputHash } from "./event-tags.ts";
import { ATTENDEE_COMPANIES_DDL, ATTENDEE_COMPANIES_STAMP_DDL, COMPANY_MAX_P_NULL, COMPANY_MODEL, askClairic, buildCompanyRequest } from "./companies.ts";
import { ATTENDEE_ROLES_DDL, ATTENDEE_ROLES_STAMP_DDL, ROLE_MODEL, askRole, buildRoleRequest } from "./roles.ts";
import { adminRefusal } from "./admin.ts";

// ── event tags: Clef's topic + format, decided once and stored ──────────────
// serendipity/event-tags.ts carries the argument. What lives here is the D1 half:
// which events are owed a tag, and writing the answers down.
//
// An event is owed a tag when it has none, or when the hash of the request it
// WOULD send differs from the hash stored beside its tag. Its description has
// to have been attempted first (desc_synced_at), otherwise every event would be
// tagged on its name alone and then re-tagged a tick later when the description
// landed, paying twice for the worse answer.
//
// Soonest upcoming first, then most recent past: an upcoming event is what an
// agent is filtering for right now, and a past one is backfill.
const TAG_DEFAULT = 12;
const TAG_MAX = 30;
// Hashing is cheap and native, but the candidate scan is still bounded so a pool
// of thousands cannot turn one tick into a CPU problem on Workers Free.
const TAG_SCAN = 300;

export async function tagEvents(d, env, limit) {
  if (!env?.AI) return { skipped: "no AI binding" };
  await d.raw.prepare(EVENT_TAGS_DDL).run();
  const rows = await d
    .prepare(
      `SELECT e.id, e.name, e.description, e.location, t.input_hash
       FROM events e LEFT JOIN event_tags t ON t.event_id = e.id
      WHERE e.description IS NOT NULL OR e.desc_synced_at IS NOT NULL
      ORDER BY (e.start_at IS NOT NULL AND datetime(e.start_at) >= datetime('now')) DESC,
               CASE WHEN datetime(e.start_at) >= datetime('now') THEN datetime(e.start_at) END ASC,
               datetime(e.start_at) DESC
      LIMIT ?`,
    )
    .all(TAG_SCAN);
  const owed: { id: string; request: ReturnType<typeof buildTagRequest>; hash: string }[] = [];
  for (const r of rows) {
    const request = buildTagRequest(r);
    const hash = await tagInputHash(request);
    if (hash !== r.input_hash) owed.push({ id: r.id, request, hash });
  }
  const batch = owed.slice(0, limit);
  // Concurrent, one event per call (see buildTagRequest for why not one call
  // for all of them). At most TAG_MAX, well inside Workers AI's rate limits.
  const results = await Promise.all(batch.map((o) => askClef(o.request, env)));
  const S: any[] = [];
  const failed: Record<string, number> = {};
  results.forEach((r, i) => {
    if ("error" in r) {
      failed[r.error] = (failed[r.error] || 0) + 1;
      return;
    }
    const t = r.tag;
    S.push(
      d.stmt(
        `INSERT INTO event_tags (event_id, topic, topic_confidence, format, format_confidence, model, input_hash, probabilities, tagged_at)
       VALUES (?,?,?,?,?,?,?,?,datetime('now'))
       ON CONFLICT(event_id) DO UPDATE SET topic=excluded.topic, topic_confidence=excluded.topic_confidence,
         format=excluded.format, format_confidence=excluded.format_confidence, model=excluded.model,
         input_hash=excluded.input_hash, probabilities=excluded.probabilities, tagged_at=excluded.tagged_at`,
        batch[i].id,
        t.topic,
        t.topic_confidence,
        t.format,
        t.format_confidence,
        t.model,
        batch[i].hash,
        JSON.stringify(t.probabilities),
      ),
    );
  });
  if (S.length) await d.batch(S);
  // `remaining` is counted within the scan window, which is the honest bound:
  // past TAG_SCAN rows this run did not look, so it cannot say.
  return { scanned: rows.length, asked: batch.length, tagged: S.length, failed, remaining: owed.length - S.length };
}

// secret-gated: POST /serendipity/tag[?n=12], secret in x-sync-key. The cron
// reaches it by self-dispatch so the tag pass gets its own subrequest ceiling.
export async function handleTag(request, env, d) {
  const refused = await adminRefusal(request, env);
  if (refused) return refused;
  const n = parseInt(new URL(request.url).searchParams.get("n") || "", 10);
  const limit = Math.min(TAG_MAX, Math.max(1, Number.isFinite(n) ? n : TAG_DEFAULT));
  const r = await tagEvents(d, env, limit);
  return jsonResponse({ ok: !("skipped" in r), ...r });
}

// ── bio passes: Clairic reads the company, Clef the role, out of each bio ───
// serendipity/companies.ts and roles.ts have the requests and the
// measurements. Same shape as the tag pass: one answer per bio, stored beside
// the hash of the request that produced it, asked again only when that hash
// moves. The two passes share askOwedBios, so both walk the pool in one order.
//
// Never-asked bios first, people at an upcoming event first among them, then
// the oldest answers, with no upcoming key: a big upcoming roster ranked
// above them would hold the scan window for good. The oldest-first tail is what makes an instructions
// change re-ask the whole pool through a bounded scan: every answer from
// before the change is older than every answer after it. A bio edited after
// its answer is re-asked only once its turn in that rotation comes round.
//
// 40 a run per pass, each one Workers AI call: 160 a day on the 6-hourly
// tick, so the 5,116 bios of 2026-10-30 take about a month by cron alone and
// the roster's upcoming people a tick or two. POST /serendipity/companies?n=45
// (or /roles) by hand is the faster backfill.
const BIO_PASS_DEFAULT = 40;
const BIO_PASS_MAX = 45;
const BIO_PASS_SCAN = 300;

// The people a bio pass can ask about, for askOwedBios. Its WHERE must match
// the query's word for word, or SQLite won't use it. Migration 0006.
export const ATTENDEE_BIO_INDEX_DDL =
  "CREATE INDEX IF NOT EXISTS idx_attendees_bio ON attendees(id, bio_short) WHERE bio_short IS NOT NULL AND trim(bio_short) <> ''";

// Eight in flight, the width the baseline tools measured with no failures.
// clef.ts records "Capacity temporarily exceeded" at 29 concurrent calls.
const BIO_PASS_WIDTH = 8;

/** The bios a pass owes an answer, asked `width` at a time. Each answer comes
 *  back with the attendee and the hash its row must store; failures are
 *  counted by cause. The table and stamp names are constants, never input. */
async function askOwedBios<Q extends object, P>(
  d,
  limit: number,
  pass: {
    table: "attendee_companies" | "attendee_roles";
    stamp: "extracted_at" | "classified_at";
    build: (bio: string) => Q;
    ask: (request: Q) => Promise<{ prediction: P } | { error: string }>;
  },
) {
  // The three groups of the order above, each its own branch so each reads
  // only its own rows: upcoming rosters from idx_events_start (the date bound
  // lets the index narrow; the datetime test is the real one), never-asked
  // bios from idx_attendees_bio, oldest answers from the stamp index. Sorting
  // one join of the whole pool read 42,255 D1 rows a call on 2026-12-11; this
  // read 6,738 on a copy of the same data, 14,981 once nothing is never-asked.
  // The upcoming people come round again in the second branch, so the first
  // copy wins.
  const BIO = "a.bio_short IS NOT NULL AND trim(a.bio_short) <> ''";
  const neverAsked = `NOT EXISTS (SELECT 1 FROM ${pass.table} c WHERE c.attendee_id = a.id)`;
  const picked = await d
    .prepare(
      `SELECT id, bio_short, input_hash FROM (
         SELECT * FROM (SELECT a.id, a.bio_short, NULL AS input_hash
             FROM events e CROSS JOIN event_attendees ea ON ea.event_id = e.id CROSS JOIN attendees a ON a.id = ea.attendee_id
            WHERE e.start_at >= date('now', '-1 day') AND datetime(e.start_at) >= datetime('now') AND ${BIO} AND ${neverAsked}
            LIMIT ?1)
         UNION ALL SELECT * FROM (SELECT a.id, a.bio_short, NULL FROM attendees a WHERE ${BIO} AND ${neverAsked} LIMIT ?1)
         UNION ALL SELECT * FROM (SELECT a.id, a.bio_short, c.input_hash
             FROM ${pass.table} c CROSS JOIN attendees a ON a.id = c.attendee_id
            WHERE ${BIO} ORDER BY c.${pass.stamp} ASC LIMIT ?1))
       LIMIT ?1`,
    )
    .all(BIO_PASS_SCAN);
  type Picked = { id: string; bio_short: string; input_hash: string | null };
  const rows = [...new Map<string, Picked>(picked.map((r: Picked) => [r.id, r])).values()];
  const owed: { id: string; request: Q; hash: string }[] = [];
  for (const r of rows) {
    const request = pass.build(r.bio_short);
    const hash = await tagInputHash(request);
    if (hash !== r.input_hash) owed.push({ id: r.id, request, hash });
  }
  const batch = owed.slice(0, limit);
  const answered: { id: string; hash: string; prediction: P }[] = [];
  const failed: Record<string, number> = {};
  for (let i = 0; i < batch.length; i += BIO_PASS_WIDTH) {
    const slice = batch.slice(i, i + BIO_PASS_WIDTH);
    const results = await Promise.all(slice.map((o) => pass.ask(o.request)));
    results.forEach((r, j) => {
      if ("error" in r) failed[r.error] = (failed[r.error] || 0) + 1;
      else answered.push({ id: slice[j].id, hash: slice[j].hash, prediction: r.prediction });
    });
  }
  // `remaining` is bounded by the scan window, as in tagEvents.
  return { scanned: rows.length, asked: batch.length, answered, failed, remaining: owed.length - answered.length };
}

export async function extractCompanies(d, env, limit) {
  if (!env?.AI) return { skipped: "no AI binding" };
  await d.raw.batch([ATTENDEE_COMPANIES_DDL, ATTENDEE_COMPANIES_STAMP_DDL, ATTENDEE_BIO_INDEX_DDL].map((sql) => d.raw.prepare(sql)));
  const r = await askOwedBios(d, limit, {
    table: "attendee_companies",
    stamp: "extracted_at",
    build: buildCompanyRequest,
    ask: (q) => askClairic(q, env),
  });
  const S = r.answered.map(({ id, hash, prediction: p }) =>
    d.stmt(
      `INSERT INTO attendee_companies (attendee_id, company, p_null, confidence, model, input_hash, extracted_at)
       VALUES (?,?,?,?,?,?,datetime('now'))
       ON CONFLICT(attendee_id) DO UPDATE SET company=excluded.company, p_null=excluded.p_null, confidence=excluded.confidence,
         model=excluded.model, input_hash=excluded.input_hash, extracted_at=excluded.extracted_at`,
      id,
      p.guess,
      p.pNull,
      p.confidence,
      COMPANY_MODEL,
      hash,
    ),
  );
  if (S.length) await d.batch(S);
  // `named` is how many answers the roster will show.
  const named = r.answered.filter(({ prediction: p }) => p.pNull <= COMPANY_MAX_P_NULL && p.guess).length;
  return { scanned: r.scanned, asked: r.asked, extracted: S.length, named, failed: r.failed, remaining: r.remaining };
}

export async function classifyRoles(d, env, limit) {
  if (!env?.AI) return { skipped: "no AI binding" };
  await d.raw.batch([ATTENDEE_ROLES_DDL, ATTENDEE_ROLES_STAMP_DDL, ATTENDEE_BIO_INDEX_DDL].map((sql) => d.raw.prepare(sql)));
  const r = await askOwedBios(d, limit, {
    table: "attendee_roles",
    stamp: "classified_at",
    build: buildRoleRequest,
    ask: (q) => askRole(q, env),
  });
  const S = r.answered.map(({ id, hash, prediction: p }) =>
    d.stmt(
      `INSERT INTO attendee_roles (attendee_id, role, confidence, probabilities, model, input_hash, classified_at)
       VALUES (?,?,?,?,?,?,datetime('now'))
       ON CONFLICT(attendee_id) DO UPDATE SET role=excluded.role, confidence=excluded.confidence, probabilities=excluded.probabilities,
         model=excluded.model, input_hash=excluded.input_hash, classified_at=excluded.classified_at`,
      id,
      p.role,
      p.confidence,
      JSON.stringify(p.probabilities),
      ROLE_MODEL,
      hash,
    ),
  );
  if (S.length) await d.batch(S);
  // `stated` is how many bios came back with a kind of work, which is what
  // moves a person in the ranking.
  const stated = r.answered.filter(({ prediction: p }) => p.role !== "not_stated").length;
  return { scanned: r.scanned, asked: r.asked, classified: S.length, stated, failed: r.failed, remaining: r.remaining };
}

// secret-gated: POST /serendipity/companies[?n=40] and /serendipity/roles[?n=40],
// secret in x-sync-key. Reached from the cron by self-dispatch, like /tag, so
// each pass gets its own subrequest ceiling.
export async function handleBioPass(request, env, d, run: (d, env, limit: number) => Promise<object>) {
  const refused = await adminRefusal(request, env);
  if (refused) return refused;
  const n = parseInt(new URL(request.url).searchParams.get("n") || "", 10);
  const limit = Math.min(BIO_PASS_MAX, Math.max(1, Number.isFinite(n) ? n : BIO_PASS_DEFAULT));
  const r = await run(d, env, limit);
  return jsonResponse({ ok: !("skipped" in r), ...r });
}

// ════════════════════════════════════════════════════════════════════════════
// Exa enrichment, ported from the Next app's lib/enrich.ts (Exa path only).
// Web-grounded, cited, never fabricates. name (+ any signal) → {company, role,
// location, bio, linkedin_url, work_history}. Stealth companies get a second
// neural drill.
// ════════════════════════════════════════════════════════════════════════════
const EXA = "https://api.exa.ai";
const SUMMARY_PROMPT = `Two parts. Output them in this exact order:

PART 1 — Bio (2-3 plain English sentences describing who this person is professionally, what they're working on now, and what they're known for. No bullet points, no key-value pairs, no markdown).

PART 2 — Then below, in this exact format on separate lines (use "unknown" when missing):
ROLE: <current job title>
COMPANY: <current company>
LOCATION: <city, region, country>
PAST: <up to 3 past roles, formatted as "Title at Company", comma-separated>`;
const STEALTH_PROMPT = `This person is reportedly building a stealth startup. Return EXACTLY these lines (use "unknown" if unsupported):
Domain: <one of: crypto, AI, biotech, devtools, consumer, fintech, climate, robotics, defense, hardware, social, other>
Thesis: <one short phrase — what problem or wedge, max 12 words>
Signal: <one direct quote from the text, max 25 words>`;
const GARBAGE = new Set([
  "in",
  "at",
  "of",
  "on",
  "the",
  "a",
  "an",
  "is",
  "and",
  "linkedin",
  "linkedin profile",
  "linkedin.com",
  "see profile",
  "profile",
  "n/a",
  "none",
  "unknown",
  "tbd",
]);
const cleanVal = (raw) => {
  if (!raw) return null;
  const s = raw
    .replace(/^[\s\-•*]+/, "")
    .replace(/^["']|["']$/g, "")
    .trim();
  if (!s || s.length < 3 || /^(unknown|n\/?a|none)$/i.test(s) || GARBAGE.has(s.toLowerCase())) return null;
  return s;
};
const fieldLine = (k: string) => new RegExp(`^\\s*${k}\\s*:\\s*(.+)$`, "im");
const STRUCTURED_KV = /^\s*(?:ROLE|COMPANY|LOCATION|PAST|BIO)\s*:/im;
const STRUCTURED_LINE = { ROLE: fieldLine("ROLE"), COMPANY: fieldLine("COMPANY"), LOCATION: fieldLine("LOCATION"), PAST: fieldLine("PAST") };
const STEALTH_LINE = { Domain: fieldLine("Domain"), Thesis: fieldLine("Thesis"), Signal: fieldLine("Signal") };
function parseStructured(text) {
  if (!text) return { role: null, company: null, location: null, bio: null, work_history: [] };
  const m = STRUCTURED_KV.exec(text);
  const proseEnd = m ? m.index : text.length;
  let bio =
    text
      .slice(0, proseEnd)
      .replace(/^\s*PART\s*1\b[\s:.—-]*(?:Bio\b[\s:.—-]*)?/i, "") // drop "PART 1 [— Bio:]" lead-in
      .replace(/\bPART\s*2\b[\s:.—-]*$/i, "") // drop trailing "PART 2"
      .replace(/^\s*(?:Bio|Summary)\s*:\s*/im, "")
      .replace(/\s+/g, " ")
      .trim() || null;
  const kv = m ? text.slice(proseEnd) : "";
  const line = (k: keyof typeof STRUCTURED_LINE) => {
    const lm = kv.match(STRUCTURED_LINE[k]);
    return cleanVal(lm?.[1]);
  };
  const role = line("ROLE"),
    company = line("COMPANY"),
    location = line("LOCATION"),
    past = line("PAST");
  const work: any[] = [];
  if (role || company) work.push({ title: role, company_name: company, current: true });
  if (past)
    for (const c of past.split(/\s*,\s*/).slice(0, 3)) {
      const [t, co] = c.split(/\s+at\s+/i).map(cleanVal);
      if (t || co) work.push({ title: t ?? null, company_name: co ?? null });
    }
  return { role, company, location, bio, work_history: work };
}
function parseStealth(text) {
  if (!text) return { domain: null, thesis: null, signal: null };
  const line = (k: keyof typeof STEALTH_LINE) => {
    const m = text.match(STEALTH_LINE[k]);
    if (!m) return null;
    const v = m[1].replace(/^["']|["']$/g, "").trim();
    return !v || /^unknown$/i.test(v) || /^n\/?a$/i.test(v) ? null : v;
  };
  return { domain: line("Domain"), thesis: line("Thesis"), signal: line("Signal") };
}
const isStealth = (c) => !!c && (/\bstealth\b/i.test(c) || /^(undisclosed|confidential|tbd)$/i.test(c.trim()));
async function exaPost(key, path, body) {
  const res = await fetch(`${EXA}${path}`, { method: "POST", headers: { "Content-Type": "application/json", "x-api-key": key }, body: JSON.stringify(body) });
  if (!res.ok) throw new Error(`Exa ${res.status}: ${(await res.text().catch(() => "")).slice(0, 200)}`);
  // Parsed HERE rather than at each of the four call sites, which is what
  // lib/parse.ts's header asks for: one place asks whether Exa sent an object,
  // and every reader downstream branches on a value it can trust. A non-object
  // body reaches them as `{}` and its `.results` as undefined, which every
  // caller already handles with `?? []`.
  return asRecord(await res.json()) ?? {};
}
const pickLinkedIn = (results) => results?.find((r) => r.url?.includes("linkedin.com/in/")) ?? null;
async function drillStealth(key, attendee, knownLinkedIn) {
  const seed = knownLinkedIn ? `${attendee.name} (${knownLinkedIn})` : attendee.name;
  const q = `${seed}${attendee.bio_short ? " " + attendee.bio_short : ""} building stealth startup — what are they working on, recent posts, tweets, interviews`;
  try {
    const data = await exaPost(key, "/search", {
      query: q,
      type: "neural",
      numResults: 5,
      startPublishedDate: new Date(Date.now() - 365 * 864e5).toISOString(),
      contents: { text: { maxCharacters: 3000 }, summary: { query: STEALTH_PROMPT } },
    });
    const ranked = asList(data.results)
      .flatMap((raw) => {
        const r = asRecord(raw);
        return r ? [{ r, p: parseStealth(asText(r.summary)) }] : [];
      })
      .filter(({ p }) => p.domain || p.thesis || p.signal)
      .sort(
        (a, b) => (b.p.domain ? 1 : 0) + (b.p.thesis ? 2 : 0) + (b.p.signal ? 2 : 0) - ((a.p.domain ? 1 : 0) + (a.p.thesis ? 2 : 0) + (a.p.signal ? 2 : 0)),
      );
    const top = ranked[0];
    return top
      ? {
          ...top.p,
          sources: ranked.slice(0, 3).flatMap(({ r }) => {
            const url = asText(r.url);
            return url ? [url] : [];
          }),
        }
      : null;
  } catch {
    return null;
  }
}
// enrich one attendee via Exa, store into enrichments. Returns {outcome, profile?}.
async function enrichViaExa(d, key, attendee, force) {
  if (!key) return { outcome: "not_found", error: "EXA_NOT_CONFIGURED" };
  if (!force) {
    const ex = await d.prepare("SELECT source FROM enrichments WHERE attendee_id = ?").get(attendee.id);
    if (ex && ex.source === "exa") return { outcome: "already_enriched" };
  }
  let linkedinUrl = null;
  if (attendee.linkedin_handle)
    linkedinUrl = attendee.linkedin_handle.startsWith("http")
      ? attendee.linkedin_handle
      : `https://www.linkedin.com${attendee.linkedin_handle.startsWith("/") ? "" : "/in/"}${attendee.linkedin_handle}`;
  const query = `${attendee.name}${attendee.bio_short ? " " + attendee.bio_short : ""}`;
  let text = null,
    summary = null;
  try {
    if (linkedinUrl) {
      const data = await exaPost(key, "/contents", { urls: [linkedinUrl], text: { maxCharacters: 4000 }, summary: { query: SUMMARY_PROMPT } });
      const hit = data.results?.[0];
      text = hit?.text ?? null;
      summary = hit?.summary ?? null;
    } else {
      const data = await exaPost(key, "/search", {
        query,
        type: "neural",
        numResults: 3,
        category: "linkedin profile",
        contents: { text: { maxCharacters: 4000 }, summary: { query: SUMMARY_PROMPT } },
      });
      const hit = pickLinkedIn(data.results);
      if (hit) {
        linkedinUrl = hit.url;
        text = hit.text ?? null;
        summary = hit.summary ?? null;
      }
    }
  } catch (err) {
    return { outcome: "not_found", error: err instanceof Error ? err.message : String(err) };
  }

  const p = parseStructured(summary ?? text);
  const freeform = (summary ?? text ?? "").replace(/\s+/g, " ").trim();
  let company = p.company,
    bio = p.bio ?? (freeform ? freeform.slice(0, 600) : null);
  let stealth: (ReturnType<typeof parseStealth> & { sources?: string[] }) | null = null;
  if (isStealth(company)) {
    stealth = await drillStealth(key, attendee, linkedinUrl);
    if (stealth && (stealth.domain || stealth.thesis)) {
      const flavor = [stealth.domain, stealth.thesis].filter(Boolean).join(" · ");
      company = company ? `${company} (${flavor})` : `Stealth (${flavor})`;
      bio = `[stealth signal] ${flavor}${stealth.signal ? ` — "${stealth.signal}"` : ""}${p.bio ? " · " + p.bio : ""}`;
    }
  }
  const found = !!(linkedinUrl || p.role || company || bio);
  await d
    .prepare(
      `INSERT INTO enrichments (attendee_id,linkedin_url,company,role,bio,location,work_history,education,emails,phone_numbers,source,raw_json,enriched_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,datetime('now'))
    ON CONFLICT(attendee_id) DO UPDATE SET linkedin_url=excluded.linkedin_url,company=excluded.company,role=excluded.role,bio=excluded.bio,
      location=excluded.location,work_history=excluded.work_history,source=excluded.source,raw_json=excluded.raw_json,enriched_at=datetime('now')`,
    )
    .run(
      attendee.id,
      linkedinUrl,
      company,
      p.role,
      bio,
      p.location,
      JSON.stringify(p.work_history),
      "[]",
      "[]",
      "[]",
      "exa",
      JSON.stringify({ summary, stealth }).slice(0, 4000),
    );
  return { outcome: found ? "success" : "not_found", profile: { company, role: p.role, location: p.location, linkedin_url: linkedinUrl, bio } };
}

// ── Parallel (parallel.ai) enrichment — the optional second provider ────────
// Synchronous Search API: POST /v1beta/search → ranked web excerpts. Unlike Exa
// (whose summary feature returns a structured ROLE/COMPANY block we parse), this
// returns raw excerpts, so role/company are best-effort regex'd out of a "<Title>
// at <Company>" pattern. Good enough to A/B against Exa; if Parallel wins the
// eval, the structured upgrade is its Task API (server-side output schema).
async function parallelSearch(key, objective, queries) {
  const r = await fetch("https://api.parallel.ai/v1beta/search", {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": key, "parallel-beta": "search-extract-2025-10-10" },
    body: JSON.stringify({ objective, search_queries: queries, max_results: 5, max_chars_per_result: 1500 }),
  });
  if (!r.ok) throw new Error(`Parallel ${r.status}: ${(await r.text().catch(() => "")).slice(0, 160)}`);
  // Parsed at the boundary, same as exaPost above.
  return asRecord(await r.json()) ?? {};
}
function guessRoleCompany(text) {
  if (!text) return { role: null, company: null };
  const m = text.match(
    /\b([A-Z][A-Za-z0-9/&+. -]{2,40}?(?:Engineer|Developer|Founder|Co-?founder|CEO|CTO|COO|CFO|CPO|President|VP|Director|Head|Manager|Lead|Designer|Researcher|Scientist|Partner|Investor|Analyst|Officer))\s+(?:at|@|,|\bof\b)\s+([A-Z][A-Za-z0-9/&+.' -]{1,40})/,
  );
  return m ? { role: m[1].trim(), company: m[2].trim() } : { role: null, company: null };
}
async function enrichViaParallel(d, key, attendee, force) {
  if (!key) return { outcome: "not_found", error: "PARALLEL_NOT_CONFIGURED" };
  if (!force) {
    const ex = await d.prepare("SELECT source FROM enrichments WHERE attendee_id = ?").get(attendee.id);
    if (ex && ex.source === "parallel") return { outcome: "already_enriched" };
  }
  const objective = `Identify the professional profile of ${attendee.name}${attendee.bio_short ? " (" + attendee.bio_short + ")" : ""}: current job title/role, current company or organization, and city/location. Prefer LinkedIn, company pages, and recent reputable sources.`;
  const queries = [
    `${attendee.name} LinkedIn`,
    `${attendee.name} ${attendee.bio_short || "role company"}`.trim(),
    `${attendee.name} founder OR engineer OR investor`,
  ];
  let results;
  try {
    results = (await parallelSearch(key, objective, queries)).results || [];
  } catch (err) {
    return { outcome: "not_found", error: err instanceof Error ? err.message : String(err) };
  }

  const linkedinUrl = (results.find((r) => /linkedin\.com\/in\//i.test(r.url || "")) || {}).url || null;
  const context = results
    .flatMap((r) => r.excerpts || [])
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
  const g = guessRoleCompany(context);
  const bio = context ? context.slice(0, 600) : null;
  const found = !!(linkedinUrl || g.role || g.company || bio);
  await d
    .prepare(
      `INSERT INTO enrichments (attendee_id,linkedin_url,company,role,bio,location,work_history,education,emails,phone_numbers,source,raw_json,enriched_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,datetime('now'))
    ON CONFLICT(attendee_id) DO UPDATE SET linkedin_url=excluded.linkedin_url,company=excluded.company,role=excluded.role,bio=excluded.bio,
      location=excluded.location,work_history=excluded.work_history,source=excluded.source,raw_json=excluded.raw_json,enriched_at=datetime('now')`,
    )
    .run(
      attendee.id,
      linkedinUrl,
      g.company,
      g.role,
      bio,
      null,
      "[]",
      "[]",
      "[]",
      "[]",
      "parallel",
      JSON.stringify({ objective, results: results.slice(0, 3) }).slice(0, 4000),
    );
  return { outcome: found ? "success" : "not_found", profile: { company: g.company, role: g.role, location: null, linkedin_url: linkedinUrl, bio } };
}

// secret-gated: POST /serendipity/enrich?key=SECRET&attendee=<id>  (single)
//                                         &event=<id>&limit=6      (bulk, un-enriched)
// provider=exa (default) | parallel — both optional; only the one whose API key
// is set will run. No agentcash / payment layer: each provider is a direct key.
const ENRICH_PROVIDERS = {
  exa: { keyEnv: "EXA_API_KEY", fn: enrichViaExa },
  parallel: { keyEnv: "PARALLEL_API_KEY", fn: enrichViaParallel },
};
// One attendee costs at most 4 ops: the already-enriched read, the Exa lookup,
// one more Exa call when the company reads as stealth, and the upsert. Counting
// every op against the 50-subrequest ceiling, the manual cap of 10 sits at ~41
// and the cron default of 6 at ~25. That overcounts, since production showed on
// 2026-10-14 that D1 calls don't count (gotcha 36).
const ENRICH_MAX = 10;
const ENRICH_CRON_BATCH = 6;
export function enrichBatchLimit(raw, fallback = ENRICH_CRON_BATCH, max = ENRICH_MAX) {
  const n = parseInt(asText(raw) ?? "", 10);
  return Math.min(Number.isFinite(n) && n > 0 ? n : fallback, max);
}

export async function handleEnrich(request, env, d) {
  const url = new URL(request.url);
  const refused = await adminRefusal(request, env);
  if (refused) return refused;
  const jerr = (msg, code) => jsonResponse({ error: msg }, code);
  const provider = (url.searchParams.get("provider") || "exa").toLowerCase();
  const P = ENRICH_PROVIDERS[provider];
  if (!P) return jerr(`unknown provider "${provider}" (use exa | parallel)`, 400);
  const key = env[P.keyEnv];
  if (!key) return jerr(`${P.keyEnv} not set — add it with: wrangler secret put ${P.keyEnv}`, 400);
  const COLS = "id, name, linkedin_handle, email, bio_short";
  let targets;
  const aid = url.searchParams.get("attendee"),
    eid = url.searchParams.get("event");
  if (aid) targets = await d.prepare(`SELECT ${COLS} FROM attendees WHERE id = ?`).all(aid);
  else if (eid) {
    const limit = enrichBatchLimit(url.searchParams.get("limit"));
    targets = await d
      .prepare(
        `SELECT a.id, a.name, a.linkedin_handle, a.email, a.bio_short
       FROM event_attendees ea JOIN attendees a ON a.id = ea.attendee_id
       LEFT JOIN enrichments en ON en.attendee_id = a.id
      WHERE ea.event_id = ? AND ea.is_host = 0 AND en.attendee_id IS NULL
      ORDER BY (SELECT COUNT(*) FROM event_attendees seen WHERE seen.attendee_id = a.id) DESC LIMIT ?`,
      )
      .all(eid, limit);
  } else if (url.searchParams.get("upcoming")) {
    // The whole pool was 16,839 attendees on 2026-08-22, against a paid
    // per-person API, and the question this data actually gets asked is "who is
    // going to X". So the automatic tier only looks at events still to come.
    //
    // SOONEST EVENT FIRST, then how often the person turns up across the pool.
    // The spec for this put frequency first; imminence beats it, because a
    // regular whose next event is in five weeks can wait and a stranger at
    // tonight's thing cannot.
    const limit = enrichBatchLimit(url.searchParams.get("limit"));
    targets = await d
      .prepare(
        `SELECT a.id, a.name, a.linkedin_handle, a.email, a.bio_short
       FROM event_attendees ea
       JOIN events e ON e.id = ea.event_id
       JOIN attendees a ON a.id = ea.attendee_id
       LEFT JOIN enrichments en ON en.attendee_id = a.id
      WHERE e.user_status = 'going' AND e.start_at IS NOT NULL
        AND datetime(e.start_at) >= datetime('now')
        AND ea.is_host = 0 AND en.attendee_id IS NULL
      GROUP BY a.id
      ORDER BY datetime(MIN(e.start_at)) ASC,
               (SELECT COUNT(*) FROM event_attendees seen WHERE seen.attendee_id = a.id) DESC
      LIMIT ?`,
      )
      .all(limit);
  } else return jerr("pass ?attendee=, ?event= or ?upcoming=1", 400);

  const out: any[] = [];
  for (const a of targets) out.push({ name: a.name, ...(await P.fn(d, key, a, !!aid)) });
  return jsonResponse({ ok: true, provider, enriched: out });
}
