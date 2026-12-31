// ── /serendipity's dashboard is a built document, with its events as an island ─
// It rendered per request until 2026-09-25, behind a 60 s edge cache, with
// script-src 'unsafe-inline'. build.ts step 5b now bakes the shell, and the
// pool arrives from /serendipity/events.html. What this pins:
//   - the shell is deterministic and bakes no pool value;
//   - the island is cookie-free and edge-cached, and a mutation evicts it;
//   - the island waits on the database once, however it picks its cards;
//   - a flash ?msg= view still renders live, whole, for the person who acted;
//   - serendipity's policy keeps img-src https: whichever script-src it carries.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { ISLAND_MARKER, islandPreload, islandScript } from "../island.ts";
import {
  EVENTS_URL,
  handleSerendipity,
  MCP_INFO_PATH,
  renderMcpInfoPage,
  renderSerendipityPage,
  serendipityFindEvents,
  SERENDIPITY_SECURITY_HEADERS,
  serendipityCsp,
} from "../../../../serendipity/serendipity.ts";

const EVENTS = [
  {
    id: "e1",
    name: "Future <script>",
    start_at: "2099-01-02T18:00:00Z",
    location: "NYC",
    user_status: "going",
    cover_url: null,
    attendee_count: 4,
    host_count: 1,
    contributors: "alice",
  },
  {
    id: "e2",
    name: "Past thing",
    start_at: "2001-01-02T18:00:00Z",
    location: "SF",
    user_status: "invited",
    cover_url: null,
    attendee_count: 0,
    host_count: 0,
    contributors: "",
  },
];

type Sent = { sql: string; params: unknown[]; round: number };
const SCHEMA = readFileSync(new URL("../../../../serendipity/migrations/0001_init.sql", import.meta.url), "utf8");

// The pool in real SQLite, behind the part of D1 the pages use. `sent` numbers
// each statement's round: one sent after an answer came back opens the next.
function poolDb(events: Array<Omit<(typeof EVENTS)[number], "start_at"> & { start_at: string | null }> = EVENTS, sent: Sent[] = []) {
  const raw = new DatabaseSync(":memory:");
  raw.exec(SCHEMA);
  for (const label of ["alice", "bob", "cy"]) raw.prepare("INSERT INTO user_cookies (user_key, cookies_json, label) VALUES (?, '{}', ?)").run(label, label);
  for (const e of events) {
    raw
      .prepare("INSERT INTO events (id, name, start_at, location, user_status, cover_url) VALUES (?, ?, ?, ?, ?, ?)")
      .run(e.id, e.name, e.start_at, e.location, e.user_status, e.cover_url);
    if (e.contributors) raw.prepare("INSERT INTO event_contributions (event_id, user_key) VALUES (?, ?)").run(e.id, e.contributors);
    for (let i = 0; i < e.attendee_count + e.host_count; i++) {
      raw.prepare("INSERT INTO attendees (id, name) VALUES (?, 'Ada')").run(`${e.id}-${i}`);
      raw.prepare("INSERT INTO event_attendees (event_id, attendee_id, is_host) VALUES (?, ?, ?)").run(e.id, `${e.id}-${i}`, i < e.host_count ? 1 : 0);
    }
  }
  let round = 1;
  let answered = false;
  const send = async <T>(sql: string, params: unknown[], read: () => T) => {
    if (answered) round++;
    answered = false;
    sent.push({ sql, params, round });
    await new Promise((ok) => {
      setImmediate(ok);
    });
    answered = true;
    return read();
  };
  return {
    prepare: (sql: string) => ({
      bind: (...params: unknown[]) => ({
        all: () => send(sql, params, () => ({ results: raw.prepare(sql).all(...(params as never[])) })),
        first: () => send(sql, params, () => raw.prepare(sql).get(...(params as never[])) ?? null),
      }),
    }),
  };
}

const eventIds = (body: string) => [...body.matchAll(/<a class="ev[^>]* href="\/serendipity\/event\/([\w-]+)"/g)].map((m) => m[1]);

// caches.default, which neither test runtime provides.
function fakeCache() {
  const store = new Map(),
    deleted: any[] = [];
  return {
    deleted,
    store,
    default: {
      match: async (k) => store.get(k.url)?.clone(),
      put: async (k, v) => {
        store.set(k.url, v);
      },
      delete: async (k) => {
        deleted.push(k.url);
        return store.delete(k.url);
      },
    },
  };
}

async function withCache(fn) {
  const real = globalThis.caches,
    c = fakeCache();
  globalThis.caches = c as unknown as CacheStorage;
  const waits: any[] = [];
  try {
    return await fn(
      c,
      {
        waitUntil(p) {
          waits.push(p);
        },
      },
      () => Promise.all(waits),
    );
  } finally {
    globalThis.caches = real;
  }
}

test("the dashboard shell is deterministic, carries its island, and bakes no pool value", async () => {
  const a = await renderSerendipityPage().text();
  assert.equal(a, await renderSerendipityPage().text(), "two renders differ, so the build would bake whichever it got");
  assert.ok(a.includes(`data-island="${EVENTS_URL}"`));
  assert.ok(a.includes(islandPreload(EVENTS_URL).html), "the fragment must be preloaded from <head>");
  assert.ok(a.includes(islandScript().html));
  assert.match(a, /id="ev-search"/, "the toolbar is in the shell, so a search typed before the swap survives it");
  assert.doesNotMatch(a, /<a class="ev|\d+ events? in the pool|data-cover=/);
  // Placeholder cards are inert: no link to an event that does not exist.
  assert.match(a, /<div class="ev" aria-hidden="true">/);
});

test("/serendipity/events.html is a cookie-free, edge-cached island", async () => {
  await withCache(async (c, ctx, settle) => {
    const env = { SERENDIPITY_DB: poolDb() };
    const res = await handleSerendipity(new Request("https://aadhar.sh" + EVENTS_URL), env, ctx);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get(ISLAND_MARKER), "1");
    assert.equal(res.headers.get("cache-control"), "public, max-age=60, s-maxage=60");
    assert.equal(res.headers.get("set-cookie"), null, "a shared fragment must never mint a visitor's uid");
    const body = await res.text();
    assert.match(body, /2 events in the pool, fed by 3 contributors/);
    assert.match(body, /<a class="ev"/);
    assert.match(body, /1 host · 4 going/);
    assert.ok(body.includes("Future &lt;script&gt;") && !body.includes("Future <script>"), "event names are escaped");
    await settle();
    assert.equal(c.store.size, 1, "the fragment is stored for the next visitor in this colo");
    // A mutation evicts the island.
    await handleSerendipity(new Request("https://aadhar.sh/serendipity/add-event", { method: "POST", body: new FormData() }), env, ctx);
    await settle();
    assert.ok(c.deleted.includes("https://aadhar.sh" + EVENTS_URL));
  });
});

test("the events list leads each group with RSVPs and stops the past at 30", async () => {
  const on = (day: number) => new Date(Date.UTC(2020, 0, day)).toISOString();
  const past = (id: string, day: number, user_status: string) => ({ ...EVENTS[1], id, user_status, start_at: on(day) });
  const browsed = Array.from({ length: 29 }, (_, i) => past(`browsed-${i}`, 100 - i, "invited"));
  const list = async (events) => {
    const res = await withCache(async (_c, ctx) => handleSerendipity(new Request("https://aadhar.sh" + EVENTS_URL), { SERENDIPITY_DB: poolDb(events) }, ctx));
    return res.text();
  };
  const ahead = [
    { ...EVENTS[0], id: "invited-soon", user_status: "invited" },
    { ...EVENTS[0], id: "going-later", start_at: "2099-02-02T18:00:00Z" },
    { ...EVENTS[0], id: "going-undated", start_at: null },
  ];
  const full = await list([...ahead, ...browsed, past("going-old", 1, "going")]);
  assert.match(full, /33 events in the pool/);
  assert.match(full, /Upcoming \(3\)/);
  assert.match(full, /Past \(30\)/);
  assert.deepEqual(eventIds(full), ["going-undated", "going-later", "invited-soon", "going-old", ...browsed.map((e) => e.id)]);
  const over = await list([...browsed, past("going-old", 1, "going"), past("going-new", 2, "going")]);
  assert.match(over, /Past \(30 of 31\)/);
  assert.deepEqual(eventIds(over), ["going-new", "going-old", ...browsed.slice(0, 28).map((e) => e.id)]);
});

test("the events list waits on the database once, where find_events goes back for its counts", async () => {
  const listed: Sent[] = [];
  await withCache(async (_c, ctx) => {
    await handleSerendipity(new Request("https://aadhar.sh" + EVENTS_URL), { SERENDIPITY_DB: poolDb(EVENTS, listed) }, ctx);
  });
  assert.deepEqual([...new Set(listed.map((s) => s.round))], [1]);

  const found: Sent[] = [];
  const result = await serendipityFindEvents({ SERENDIPITY_DB: poolDb(EVENTS, found) }, { when: "all", rsvp: "all", limit: 1 });
  assert.deepEqual([...new Set(found.map((s) => s.round))], [1, 2]);
  assert.equal(result.total, 2);
  assert.equal(result.returned, 1);
  assert.equal(result.events[0].going, 4);
  assert.equal(result.events[0].hosts, 1);
  // D1 bills by the row, so it counts guests only for the event it returns.
  const counted = found.filter((s) => /FROM event_attendees/.test(s.sql));
  assert.deepEqual(
    counted.map((s) => s.params),
    [[JSON.stringify(["e1"])]],
  );
});

test("a flash ?msg= view still renders live and whole", async () => {
  await withCache(async (_c, ctx) => {
    const res = await handleSerendipity(new Request("https://aadhar.sh/serendipity?msg=Thanks%20for%20contributing"), { SERENDIPITY_DB: poolDb() }, ctx);
    assert.equal(res.status, 200);
    const body = await res.text();
    assert.match(body, /class="banner ok">Thanks for contributing/);
    assert.match(body, /2 events in the pool/, "the live view carries its own events, no island");
    assert.doesNotMatch(body, /data-island=/);
  });
});

test("an empty pool hides the toolbar in both renders", async () => {
  await withCache(async (_c, ctx) => {
    const live = await (await handleSerendipity(new Request("https://aadhar.sh/serendipity?msg=x"), { SERENDIPITY_DB: poolDb([]) }, ctx)).text();
    assert.match(live, /The pool is empty/);
    assert.doesNotMatch(live, /id="ev-search"/);
  });
  // The built shell cannot know, so a :has() rule hides it once the island says so.
  assert.match(await renderSerendipityPage().text(), /\.toolbar:has\(\+ \[data-island\] \.empty\)\{display:none\}/);
});

test("serendipity's policy keeps its img-src whichever script-src it carries", () => {
  const hashed = serendipityCsp("'self' 'sha256-abc='");
  assert.match(hashed, /script-src 'self' 'sha256-abc='; /);
  assert.doesNotMatch(hashed, /unsafe-inline'; img/);
  assert.match(hashed, /img-src 'self' data: https:/, "the cover proxy's https fallback must stay loadable");
  assert.equal(SERENDIPITY_SECURITY_HEADERS["content-security-policy"], serendipityCsp("'self' 'unsafe-inline'"));
});

test("the agents page is a deterministic bake, and the live arm still renders it", async () => {
  // Baked by tools/bake-worker-pages.ts (build.ts step 5b) since 2026-09-25
  // with no island, because nothing on it is read per request. The live arm stays for local dev's missing bake.
  const a = await renderMcpInfoPage().text();
  assert.equal(a, await renderMcpInfoPage().text(), "two renders differ, so the build would bake whichever it got");
  assert.match(a, /list_events/);
  assert.match(a, /https:\/\/aadhar\.sh\/serendipity\/mcp/, "the endpoint it tells an agent to call");
  await withCache(async (_c, ctx) => {
    const live = await handleSerendipity(new Request("https://aadhar.sh" + MCP_INFO_PATH), { SERENDIPITY_DB: poolDb() }, ctx);
    assert.equal(live.status, 200);
    assert.equal(await live.text(), a, "the bake and the live render are the same bytes");
  });
});

test("shared event HTML normalizes offsets and zoneless dates, labels UTC, and tolerates invalid dates", async () => {
  const events = [
    { ...EVENTS[0], id: "offset", start_at: "2026-10-02T21:00:00-04:00" },
    { ...EVENTS[0], id: "zoneless", start_at: "2026-10-03 01:00:00" },
    { ...EVENTS[0], id: "invalid", start_at: "invalid" },
    { ...EVENTS[0], id: "unknown", start_at: null },
  ];
  await withCache(async (_c, ctx) => {
    const response = await handleSerendipity(new Request("https://aadhar.sh" + EVENTS_URL), { SERENDIPITY_DB: poolDb(events) }, ctx);
    const body = await response.text();
    assert.equal((body.match(/datetime="2026-10-03T01:00:00.000Z"/g) || []).length, 2);
    assert.match(body, /Sat, Oct 3 · 1:00 AM UTC<\/time>/);
    assert.match(body, /data-start="2026-10-03T01:00:00.000Z"/);
    assert.match(body, /date TBD/);
    assert.equal(response.headers.get("set-cookie"), null);
  });
});

test("event detail pages ship the same UTC time markup and client as the dashboard", async () => {
  const db = {
    prepare(sql) {
      const bound = {
        all: async () => ({ results: [] }),
        first: async () => (/SELECT id, name, description/.test(sql) ? { ...EVENTS[0], start_at: "2026-10-03 01:00:00" } : null),
      };
      return { ...bound, bind: () => bound };
    },
  };
  const response = await handleSerendipity(new Request("https://aadhar.sh/serendipity/event/e1"), { SERENDIPITY_DB: db }, { waitUntil() {} });
  const body = await response.text();
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("set-cookie"), null, "reading an event sets no cookie");
  assert.match(body, /<time data-event-time datetime="2026-10-03T01:00:00.000Z">Sat, Oct 3 · 1:00 AM UTC<\/time>/);
  assert.match(body, /<script type="module" src="\/serendipity.js"><\/script>/);
  assert.match(await renderSerendipityPage().text(), /<script type="module" src="\/serendipity.js"><\/script>/);
});

test("both contribution forms reject oversized and malformed bodies before writing", async () => {
  await withCache(async (_cache, ctx) => {
    for (const path of ["cookies", "add-event"]) {
      for (const [length, reason] of [
        ["99999999", "That form was too large"],
        ["1", "Couldn't read the form"],
      ]) {
        const request = new Request("https://aadhar.sh/serendipity/" + path, {
          method: "POST",
          body: "x",
          headers: { "content-length": length, "content-type": "text/plain" },
        });
        const response = await handleSerendipity(request, { SERENDIPITY_DB: {} }, ctx);
        assert.equal(response.status, 303);
        assert.equal(response.headers.get("location"), "/serendipity/contribute?msg=" + encodeURIComponent(reason));
      }
    }
  });
});

test("a file in the links field does not become a Luma URL", async () => {
  await withCache(async (_cache, ctx) => {
    const body = new FormData();
    body.append("links", new Blob(["https://lu.ma/example"]), "links.txt");
    const request = new Request("https://aadhar.sh/serendipity/add-event", { method: "POST", body });
    const response = await handleSerendipity(request, { SERENDIPITY_DB: {} }, ctx);
    assert.equal(response.status, 303);
    assert.match(decodeURIComponent(response.headers.get("location") || ""), /Paste at least one Luma event/);
  });
});

// Every page here but the dashboard set it for 2 years until 2026-12-27, though
// only a contribution stores anything under it. /privacy says when it's set.
test("the first contribution sets the contributor cookie, and the next one keeps it", async () => {
  await withCache(async (_cache, ctx) => {
    const contribute = (headers: Record<string, string>) => {
      const body = new FormData();
      body.append("links", "");
      return handleSerendipity(new Request("https://aadhar.sh/serendipity/add-event", { method: "POST", body, headers }), { SERENDIPITY_DB: {} }, ctx);
    };
    const first = (await contribute({})).headers.get("set-cookie") ?? "";
    assert.match(first, /^serendipity-uid=[0-9a-f]{48}; Path=\/serendipity; HttpOnly; Secure; SameSite=Lax; Max-Age=63072000$/);
    assert.equal((await contribute({ cookie: first.split(";")[0] })).headers.get("set-cookie"), null);
  });
});

// Until 2026-12-15 only the POST arms looked at the method, so DELETE rendered
// the dashboard from D1: a 200 in production, a 500 wherever D1 has no tables.
test("a method serendipity does not serve is a 405 that never reaches D1", async () => {
  const env = {
    SERENDIPITY_DB: {
      prepare() {
        throw new Error("no such table: events");
      },
    },
  };
  const ask = (path: string, method: string) => handleSerendipity(new Request("https://aadhar.sh" + path, { method }), env, { waitUntil() {} });
  const page = "GET, HEAD";
  const pages = [
    "/serendipity",
    "/serendipity/",
    "/serendipity?msg=x",
    "/serendipity/contribute",
    "/serendipity/mcp-info",
    "/serendipity/event/e1",
    "/serendipity/cover",
    EVENTS_URL,
  ];
  for (const path of pages) {
    for (const method of ["POST", "PUT", "DELETE", "OPTIONS"]) {
      const refused = await ask(path, method);
      assert.equal(refused.status, 405, `${method} ${path}`);
      assert.equal(refused.headers.get("allow"), page, `${method} ${path}`);
      assert.equal(refused.headers.get("set-cookie"), null, "a refusal mints no uid");
    }
  }
  const writes = ["sync", "sync-descriptions", "enrich", "tag", "companies", "roles", "cookies", "add-event"];
  for (const name of writes) {
    for (const method of ["GET", "HEAD", "DELETE"]) {
      const refused = await ask("/serendipity/" + name, method);
      assert.equal(refused.status, 405, `${method} ${name}`);
      assert.equal(refused.headers.get("allow"), "POST", `${method} ${name}`);
    }
  }
  // The controls: a served method gets past the guard, an unknown path stays a
  // 404 whatever the method, and /mcp keeps its own protocol answers.
  assert.equal((await ask("/serendipity/mcp-info", "HEAD")).status, 200);
  await withCache(async () => assert.equal((await ask("/serendipity/sync", "POST")).status, 403, "the secret gate answers"));
  assert.equal((await ask("/serendipity/nope", "GET")).status, 404);
  assert.equal((await ask("/serendipity/nope", "DELETE")).status, 404);
  assert.equal((await ask("/serendipity/mcp", "OPTIONS")).status, 204);
});
