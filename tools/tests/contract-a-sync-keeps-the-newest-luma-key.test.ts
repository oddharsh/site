// ── a sync keeps the newest Luma session key ─────────────────────────
// Luma can issue a new session key on any response, and the owner can paste a
// new one at any moment. These run the whole cron over real SQLite and record
// the key each request carries, since both ways to lose a key sit between one
// pass and the next rather than inside cookieJar().
import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { assert, test } from "./contract-shared.ts";
import { routeFetch } from "../lib/fetch-routes.ts";
import { cronSerendipity } from "../../serendipity/serendipity.ts";

const MIGRATIONS = new URL("../../serendipity/migrations/", import.meta.url);
const jarOf = (key: string) => JSON.stringify({ cookies: [{ name: "luma.auth-session-key", value: key }] });

/** The migrated pool behind the part of D1 the cron calls, holding one
 *  contributor on `usr-a.k0` and two upcoming events they are going to. */
function pool() {
  const raw = new DatabaseSync(":memory:");
  for (const file of readdirSync(MIGRATIONS).sort()) raw.exec(readFileSync(new URL(file, MIGRATIONS), "utf8"));
  raw.prepare("INSERT INTO user_cookies (user_key, cookies_json, label) VALUES ('u', ?, 'test')").run(jarOf("usr-a.k0"));
  const event = raw.prepare("INSERT INTO events (id, name, start_at, user_status) VALUES (?, ?, ?, 'going')");
  event.run("evt-1", "First", "2099-01-01T18:00:00Z");
  event.run("evt-2", "Second", "2099-01-02T18:00:00Z");
  const stmt = (sql: string, args: unknown[] = []) => {
    const all = async () => ({ results: raw.prepare(sql).all(...(args as never[])) });
    return { bind: (...a: unknown[]) => stmt(sql, a), all, run: all, first: async () => (await all()).results[0] ?? null };
  };
  return {
    env: { SERENDIPITY_DB: { prepare: (sql: string) => stmt(sql), batch: (stmts: ReturnType<typeof stmt>[]) => Promise.all(stmts.map((s) => s.all())) } },
    paste: (key: string) => raw.prepare("UPDATE user_cookies SET cookies_json = ? WHERE user_key = 'u'").run(jarOf(key)),
    storedKey: () => JSON.parse(String(raw.prepare("SELECT cookies_json FROM user_cookies").get()?.cookies_json)).cookies[0].value,
  };
}

/** One cron tick against a Luma that has nothing to list. `respond` sees each
 *  request's endpoint and returns the key to issue, or null for none. Returns
 *  `endpoint key` for every request, in order. */
async function tick(env: ReturnType<typeof pool>["env"], respond: (endpoint: string) => string | null) {
  const sent: string[] = [];
  using _fetch = routeFetch({
    "https://api2.luma.com/": (request) => {
      const url = new URL(request.url);
      const endpoint = [url.pathname.split("/").pop(), url.searchParams.get("event_api_id")].filter(Boolean).join(":");
      sent.push(`${endpoint} ${request.headers.get("cookie")?.replace("luma.auth-session-key=", "")}`);
      const issued = respond(endpoint);
      return Response.json({ entries: [], has_more: false }, { headers: issued ? { "set-cookie": `luma.auth-session-key=${issued}; Path=/` } : {} });
    },
  });
  await cronSerendipity(env);
  return sent;
}

test("cookies pasted while the feed is fetching survive the sync's own write", async () => {
  const { env, paste, storedKey } = pool();
  let calls = 0;
  const sent = await tick(env, () => {
    if (++calls > 1) return null;
    paste("usr-a.PASTED");
    return "usr-a.rot1";
  });
  assert.equal(storedKey(), "usr-a.PASTED");
  assert.deepEqual(
    sent.map((line) => line.split(" ")[1]),
    ["usr-a.k0", "usr-a.rot1", "usr-a.PASTED", "usr-a.PASTED", "usr-a.PASTED", "usr-a.PASTED"],
  );
});

test("every request in a tick sends the key the response before it issued", async () => {
  const { env, storedKey } = pool();
  let issued = 0;
  const sent = await tick(env, () => `usr-a.rot${++issued}`);
  assert.deepEqual(
    sent.map((line) => line.split(" ")[1]),
    ["usr-a.k0", "usr-a.rot1", "usr-a.rot2", "usr-a.rot3", "usr-a.rot4", "usr-a.rot5"],
  );
  assert.equal(storedKey(), "usr-a.rot6");
});

test("cookies pasted during the guest sweep are what the rest of the tick sends", async () => {
  const { env, paste, storedKey } = pool();
  const sent = await tick(env, (endpoint) => {
    if (endpoint !== "get-guest-list:evt-1") return null;
    paste("usr-a.PASTED");
    return "usr-a.rot1";
  });
  assert.equal(storedKey(), "usr-a.PASTED");
  assert.deepEqual(
    sent.map((line) => line.split(" ")[1]),
    ["usr-a.k0", "usr-a.k0", "usr-a.k0", "usr-a.PASTED", "usr-a.PASTED", "usr-a.PASTED"],
  );
});
