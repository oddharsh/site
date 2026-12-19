// ── /serendipity's dashboard is a built document, with its events as an island ─
// It rendered per request until 2026-09-25, behind a 60 s edge cache, with
// script-src 'unsafe-inline'. build.ts step 5b now bakes the shell, and the
// pool arrives from /serendipity/events.html. What this pins:
//   - the shell is deterministic and bakes no pool value;
//   - the island is cookie-free and edge-cached, and a mutation evicts it;
//   - a flash ?msg= view still renders live, whole, for the person who acted;
//   - serendipity's policy keeps img-src https: whichever script-src it carries.
import assert from "node:assert/strict";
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
    user_status: null,
    cover_url: null,
    attendee_count: 0,
    host_count: 0,
    contributors: "",
  },
];

function fakeDb(events: Array<Omit<(typeof EVENTS)[number], "start_at"> & { start_at: string | null }> = EVENTS, counted: string[][] = []) {
  return {
    prepare(sql) {
      return {
        bind: (ids?: string) => ({
          all: async () => {
            if (/FROM events e/.test(sql) && /event_attendees/.test(sql)) {
              assert.match(sql, /event_contributions/);
              const selected: string[] = JSON.parse(ids ?? "[]");
              counted.push(selected);
              return { results: events.filter(({ id }) => selected.includes(id)) };
            }
            if (/FROM events e/.test(sql)) {
              if (!/event_contributions/.test(sql)) return { results: events.map(({ id, start_at, user_status }) => ({ id, start_at, user_status })) };
              assert.doesNotMatch(sql, /event_attendees/);
              return { results: events.map(({ attendee_count, host_count, ...event }) => event) };
            }
            if (!/FROM event_attendees/.test(sql)) return { results: [] };
            const selected: string[] = JSON.parse(ids ?? "[]");
            counted.push(selected);
            return {
              results: events
                .filter(({ id }) => selected.includes(id))
                .map(({ id, attendee_count, host_count }) => ({ event_id: id, attendee_count, host_count })),
            };
          },
          first: async () => (/COUNT\(\*\) AS n/.test(sql) ? { n: 3 } : null),
        }),
      };
    },
  };
}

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
    const env = { SERENDIPITY_DB: fakeDb() };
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

test("the dashboard and find_events count attendees only for events they return", async () => {
  const archived = Array.from({ length: 31 }, (_, i) => ({ ...EVENTS[1], id: `past-${i}` }));
  const counted: string[][] = [];
  const env = { SERENDIPITY_DB: fakeDb([EVENTS[0], ...archived], counted) };
  await withCache(async (_c, ctx) => {
    const res = await handleSerendipity(new Request("https://aadhar.sh" + EVENTS_URL), env, ctx);
    assert.match(await res.text(), /Past \(30 of 31\)/);
  });
  assert.deepEqual(counted.shift(), ["e1", ...archived.slice(0, 30).map(({ id }) => id)]);

  const result = await serendipityFindEvents(env, { when: "all", rsvp: "all", limit: 1 });
  assert.equal(result.total, 32);
  assert.equal(result.returned, 1);
  assert.equal(result.events[0].going, 4);
  assert.equal(result.events[0].hosts, 1);
  assert.deepEqual(counted, [["e1"]]);
});

test("a flash ?msg= view still renders live and whole", async () => {
  await withCache(async (_c, ctx) => {
    const res = await handleSerendipity(new Request("https://aadhar.sh/serendipity?msg=Thanks%20for%20contributing"), { SERENDIPITY_DB: fakeDb() }, ctx);
    assert.equal(res.status, 200);
    const body = await res.text();
    assert.match(body, /class="banner ok">Thanks for contributing/);
    assert.match(body, /2 events in the pool/, "the live view carries its own events, no island");
    assert.doesNotMatch(body, /data-island=/);
  });
});

test("an empty pool hides the toolbar in both renders", async () => {
  await withCache(async (_c, ctx) => {
    const live = await (await handleSerendipity(new Request("https://aadhar.sh/serendipity?msg=x"), { SERENDIPITY_DB: fakeDb([]) }, ctx)).text();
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
    const live = await handleSerendipity(new Request("https://aadhar.sh" + MCP_INFO_PATH), { SERENDIPITY_DB: fakeDb() }, ctx);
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
    const response = await handleSerendipity(new Request("https://aadhar.sh" + EVENTS_URL), { SERENDIPITY_DB: fakeDb(events) }, ctx);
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
