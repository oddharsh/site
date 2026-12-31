// HTTP representation vault. It captures bounded, normalized observations of
// a public URL under several request profiles. Raw response bodies are parsed
// only long enough to derive a title/word count and are never persisted.

import { lensFetch } from "./lens.ts";
import { extractTitle } from "./lib/http.ts";
import { fetchFollowingPublicRedirects, validateLensTarget } from "./lib/public-fetch.ts";
import { mapWithConcurrency, readResponseCapped } from "./lib/crawl.ts";
import { stripTags } from "./lib/text.ts";

const BODY_CAP = 1024 * 1024;
const PROFILES = {
  browser: {
    accept: "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
    userAgent: "Mozilla/5.0 (compatible; aadhar.sh representation vault)",
  },
  bot: {
    accept: "text/html,application/xhtml+xml,application/xml;q=0.9,text/plain;q=0.8,*/*;q=0.7",
    userAgent: "AadharshBot/1.0 (+https://aadhar.sh/bot)",
  },
  markdown: {
    accept: "text/markdown;q=1,text/html;q=0.1,*/*;q=0.01",
    userAgent: "AadharshBot/1.0 (+https://aadhar.sh/bot)",
  },
  identity: { accept: "*/*", userAgent: "aadhar.sh representation vault", identity: true },
};

// The vault's columns, in order. The schema, the insert, the fields a compare reads
// and the names a tool answers with are all read off this record. Add a column to the
// production table (ALTER TABLE) before a deploy writes it: CREATE TABLE IF NOT EXISTS
// leaves the table that's there alone, and the insert would name a column it lacks.
const COLUMNS = {
  id: "TEXT PRIMARY KEY",
  url: "TEXT NOT NULL",
  profile: "TEXT NOT NULL",
  observed_at: "INTEGER NOT NULL",
  final_url: "TEXT",
  status: "INTEGER",
  content_type: "TEXT",
  content_encoding: "TEXT",
  content_length: "INTEGER",
  cache_control: "TEXT",
  vary: "TEXT",
  etag: "TEXT",
  last_modified: "TEXT",
  server: "TEXT",
  age: "TEXT",
  cf_cache_status: "TEXT",
  body_bytes: "INTEGER",
  body_hash: "TEXT",
  truncated: "INTEGER NOT NULL DEFAULT 0",
  title: "TEXT",
  word_count: "INTEGER",
};
const NAMES = Object.keys(COLUMNS);
const TABLE = `CREATE TABLE IF NOT EXISTS http_representation_vault (${NAMES.map((name) => `${name} ${COLUMNS[name]}`).join(", ")})`;
const INSERT = `INSERT OR REPLACE INTO http_representation_vault (${NAMES.join(",")}) VALUES (${NAMES.map(() => "?").join(",")})`;
// Which capture a row is; every other column is something the capture observed.
const IDENTITY = new Set(["id", "url", "profile", "observed_at"]);

const PERSISTENCE = "normalized headers, metadata, and body digests only";
const UNCONFIGURED = "representation vault is not configured on this deployment";

function error(message) {
  return { _error: String(message).slice(0, 400) };
}

const ensureTable = (db) => db.prepare(TABLE).run();
const storeStatement = (db, row) => db.prepare(INSERT).bind(...NAMES.map((name) => row[name]));
async function readRow(db, id) {
  const { results } = await db
    .prepare("SELECT * FROM http_representation_vault WHERE id = ? LIMIT 1")
    .bind(String(id || ""))
    .all();
  return results?.[0];
}

function profileNames(value) {
  const names = Array.isArray(value) && value.length ? value : ["browser", "markdown", "identity"];
  const unique = [...new Set(names.map((name) => String(name)))];
  return unique.length <= 4 && unique.every((name) => Object.hasOwn(PROFILES, name)) ? unique : null;
}

export function wordCount(text) {
  const plain = stripTags(
    text
      .replace(/<script(?=[\t\n\f\r />])[^>]*>[\s\S]*?<\/script(?=[\t\n\f\r />])[^>]*>/gi, " ")
      .replace(/<style(?=[\t\n\f\r />])[^>]*>[\s\S]*?<\/style(?=[\t\n\f\r />])[^>]*>/gi, " "),
    " ",
  )
    .replace(/&(?:nbsp|amp|lt|gt|quot);/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
  return plain ? plain.split(" ").length : 0;
}

function headerInt(headers, name) {
  const value = headers.get(name);
  const parsed = value === null ? null : Number.parseInt(value, 10);
  return Number.isFinite(parsed) ? parsed : null;
}

async function fetchProfile(url, profile, env) {
  const spec = PROFILES[profile];
  const signal = AbortSignal.timeout(8000);
  let response;
  let finalUrl;
  try {
    if (profile === "bot" || profile === "markdown") {
      response = await lensFetch(url, env, signal, spec.accept);
      const final = validateLensTarget(response.url || url);
      if (!final.ok) return { error: "request redirected to a disallowed target" };
      finalUrl = final.url;
    } else {
      const headers = { accept: spec.accept, "user-agent": spec.userAgent };
      if (spec.identity) headers["accept-encoding"] = "identity";
      const followed = await fetchFollowingPublicRedirects(url, () => ({ method: "GET", headers, signal, cf: { cacheTtl: 0 } }), validateLensTarget, 20); // Preserve native fetch's twenty-redirect allowance for these profiles.
      if (!followed.ok) return { error: "request redirected to a disallowed target" };
      ({ response, finalUrl } = followed);
    }
  } catch {
    return { error: "request failed" };
  }
  const body = await readResponseCapped(response, BODY_CAP);
  const contentType = (response.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
  const textual = contentType.startsWith("text/") || contentType.includes("html") || contentType.includes("json") || contentType.includes("xml");
  const title = textual && (contentType.includes("html") || contentType === "text/html") ? extractTitle(body.text) : "";
  return {
    id: crypto.randomUUID(),
    url,
    profile,
    observed_at: Date.now(),
    final_url: finalUrl,
    status: response.status,
    content_type: contentType || null,
    content_encoding: response.headers.get("content-encoding"),
    content_length: headerInt(response.headers, "content-length"),
    cache_control: response.headers.get("cache-control"),
    vary: response.headers.get("vary"),
    etag: response.headers.get("etag"),
    last_modified: response.headers.get("last-modified"),
    server: response.headers.get("server"),
    age: response.headers.get("age"),
    cf_cache_status: response.headers.get("cf-cache-status"),
    body_bytes: body.bytesRead,
    body_hash: body.digest || null,
    truncated: body.truncated ? 1 : 0,
    title: title ? title.slice(0, 300) : null,
    word_count: textual ? wordCount(body.text) : null,
  };
}

// content_type is contentType to a tool's caller, and so on down the row.
function rowForOutput(row) {
  const named = NAMES.map((name) => [name.replace(/_(\w)/g, (_, letter) => letter.toUpperCase()), row[name]]);
  return { ...Object.fromEntries(named), observedAt: new Date(row.observed_at).toISOString(), truncated: !!row.truncated };
}

export async function captureRepresentation(args, env) {
  const target = validateLensTarget(args.url || "");
  if (!target.ok) return error(target.error);
  const profiles = profileNames(args.profiles);
  if (!profiles) return error("profiles must contain up to four of browser, bot, markdown, or identity");
  const db = env.RESTORE_DB;
  if (!db) return error(UNCONFIGURED);
  // Comparing profiles is explicit caller intent, but four simultaneous reads
  // would be an impolite burst at somebody else's origin. Two workers halve the
  // waterfall while preserving input order and a tight concurrency ceiling.
  // Only the batch write below needs the table, so its DDL rides beside them.
  const [, fetched] = await Promise.all([ensureTable(db), mapWithConcurrency(profiles, 2, (profile) => fetchProfile(target.url, profile, env))]);
  const successful = fetched.filter((row) => !row.error);
  const snapshots = fetched.map((row, index) => (row.error ? { url: target.url, profile: profiles[index], error: row.error } : rowForOutput(row)));
  // D1 batch is one transactional subrequest rather than one write round trip
  // per successful profile. Four is the public profile ceiling above.
  if (successful.length) await db.batch(successful.map((row) => storeStatement(db, row)));
  return { url: target.url, profiles, persistence: PERSISTENCE, snapshots };
}

export async function readRepresentation(args, env) {
  const db = env.RESTORE_DB;
  if (!db) return error(UNCONFIGURED);
  await ensureTable(db);
  const row = await readRow(db, args.snapshot_id);
  return row ? { snapshot: rowForOutput(row), persistence: PERSISTENCE } : error("snapshot_id was not found");
}

export async function compareRepresentation(args, env) {
  const db = env.RESTORE_DB;
  if (!db) return error(UNCONFIGURED);
  await ensureTable(db);
  const before = await readRow(db, args.snapshot_id);
  if (!before) return error("snapshot_id was not found");
  const target = validateLensTarget(args.url || before.url);
  if (!target.ok) return error(target.error);
  const current = await fetchProfile(target.url, before.profile, env);
  if (current.error) return error(`current representation could not be fetched: ${current.error}`);
  await storeStatement(db, current).run();
  const changes = {};
  for (const field of NAMES)
    if (!IDENTITY.has(field) && (before[field] ?? null) !== (current[field] ?? null))
      changes[field] = { before: before[field] ?? null, after: current[field] ?? null };
  return {
    url: target.url,
    profile: before.profile,
    previousSnapshotId: before.id,
    snapshotId: current.id,
    changed: Object.keys(changes).length > 0,
    changes,
    before: rowForOutput(before),
    after: rowForOutput(current),
    persistence: PERSISTENCE,
  };
}
