// ── webmention (outbound) ───────────────────────────────────────────────────
import { assert, test } from "../../../tools/tests/contract-shared.ts";
import { routeFetch } from "../../../tools/lib/fetch-routes.ts";
import { PROFILES } from "../../../tools/photos/shell-data.ts";
import { SELF_LINK_HOSTS, citationsIn, cronSendWebmentions, mentionablePages } from "../webmention-send.ts";

test("outbound citations exclude the shell, self-links, and non-public URLs", () => {
  const origin = "https://aadhar.sh";
  const page = `
    <head><link rel="canonical" href="https://aadhar.sh/garage/chunks"><a href="https://head-link.example/nope">head</a></head>
    <body>
      <!-- axp:desktop --><div id="axp-desktop"></div><!-- /axp:desktop -->
      <p>Concepts credit <a href="https://github.com/officialunofficial/mkit">officialunofficial/mkit</a>,
         and the streaming docs at <a href="https://mkit.makechain.net/streaming">makechain</a>.</p>
      <p>See also <a href="https://docs.makechain.net/#anchor">the docs</a> and
         <a href="/garage/encoding">my own page</a> and <a href="mailto:a@b.c">mail</a>.</p>
      <p>Dupe: <a href="https://github.com/officialunofficial/mkit">same repo again</a></p>
      <p>Blocked: <a href="http://127.0.0.1/x">local</a> <a href="http://169.254.169.254/meta">metadata</a></p>
      <p>Hover cards, not citations:
         <a interestfor="pop-singer" href="https://www.google.com/search?q=Singer+Porsche+911" rel="external">Singer</a>
         <a class="car-link" href="https://www.google.com/search?q=Tuthill+911K" rel="external">Tuthill</a>
         <a data-car-credit="© Tuthill" href="https://www.google.com/search?q=HWA+AMG+EVO" class=car-link rel=external>HWA</a>
         <a class='btn car-link' href="https://www.google.com/search?q=Evoluto">Evoluto</a></p>
      <p>Not a hover card: <a class=side-car-linked href="https://cars.example/f355">F355</a></p>
      <!-- axp:shell -->
        <a href="https://github.com/oddharsh">GitHub</a>
        <a href="https://open.spotify.com/user/aadharsh2010">Music</a>
        <a href="https://www.instagram.com/aadharsh.hif">Photos</a>
      <!-- /axp:shell -->
    </body>`;
  const found = citationsIn(page, origin);
  // Set membership is exact. CodeQL reads Array.includes(<url literal>) as a
  // substring host check (js/incomplete-url-substring-sanitization).
  const sent = new Set(found);

  assert.ok(sent.has("https://github.com/officialunofficial/mkit"), "a real citation is sent");
  assert.ok(sent.has("https://mkit.makechain.net/streaming"), "a second real citation is sent");
  assert.ok(
    found.some((u) => u.startsWith("https://docs.makechain.net/")),
    "anchors are normalized, not dropped",
  );
  assert.equal(found.filter((u) => u.includes("officialunofficial")).length, 1, "deduped");
  assert.ok(sent.has("https://cars.example/f355"), "another class that holds the letters car-link is a citation");

  for (const bad of [
    "oddharsh",
    "spotify",
    "instagram",
    "aadhar.sh/garage",
    "127.0.0.1",
    "169.254",
    "mailto",
    "head-link",
    // an anchor that exists to open a hover card is chrome. These
    // point at Google SEARCH pages, so a webmention to them would
    // be noise rather than credit.
    "google.com/search",
  ]) {
    assert.ok(!found.some((u) => u.includes(bad)), `must not send to ${bad}`);
  }
});

test("outbound self-link list stays in sync with the desktop shell profiles", async () => {
  // The filter is only correct while it knows every profile the canonical shell
  // compiler stamps on every page; a new profile must be excluded here too.
  const urls = PROFILES.map((profile) => profile.url);
  assert.ok(urls.length >= 5);
  for (const raw of urls) {
    const u = new URL(raw);
    const bare = (u.host + u.pathname).replace(/^www\./, "").replace(/\/$/, "");
    assert.ok(
      SELF_LINK_HOSTS.some((self) => bare === self || bare.startsWith(self + "/")),
      `shell-data.ts PROFILES has ${bare} but webmention-send.js SELF_LINK_HOSTS does not exclude it`,
    );
  }
});

// ── the send loop itself ────────────────────────────────────────────────────
// Everything above tests the pure filters. Nothing tested the LOOP, which is how
// the outbound half shipped and then did nothing at all for weeks: fetchOwnPage
// called plain fetch() at our own origin, a Worker cannot do that (error 1042),
// the catch turned it into "", and every page was skipped. Measured 2026-08-28,
// both D1 tables empty since the feature shipped. These pin the loop's four
// load-bearing behaviours: it reads pages through the injected dispatcher, it
// records what every probe learned, it rotates, and it stays inside the platform
// budget.

// A stand-in for `webmentions_sent` alone: enough SQL to answer the two shapes
// this loop issues, and nothing more.
function sentTable() {
  const rows: any[] = [];
  const run = (sql, args) => {
    const s = sql.replace(/\s+/g, " ").trim();
    if (/^CREATE/i.test(s)) return { meta: { changes: 0 } };
    if (/^SELECT source, target, last_sent_at/i.test(s)) return { results: rows.map((r) => ({ ...r })) };
    if (/^INSERT INTO webmentions_sent/i.test(s)) {
      const [source, target, endpoint, status, last_sent_at] = args;
      const found = rows.find((r) => r.source === source && r.target === target);
      if (found) Object.assign(found, { endpoint, status, last_sent_at });
      else rows.push({ source, target, endpoint, status, last_sent_at });
      return { meta: { changes: 1 } };
    }
    return { results: [], meta: { changes: 0 } };
  };
  return {
    rows,
    prepare(sql) {
      let bound: any[] = [];
      const api = {
        bind: (...a: any[]) => {
          bound = a;
          return api;
        },
        run: async () => run(sql, bound),
        all: async () => run(sql, bound),
        first: async () => run(sql, bound),
      };
      return api;
    },
  };
}

// One own page carrying one citation, plus a target that advertises an endpoint
// and an endpoint that accepts. The third-party halves go through global fetch,
// which is what discoverEndpoint and postMention use.
const CITED = "https://example.org/cited";
const ENDPOINT = "https://example.org/wm";

function outboundHarness({ selfFetch = true, assets = false }: Record<string, any> = {}) {
  const posted: any[] = [];
  const page = (path) => new Response(`<html><body><p>credit <a href="${CITED}">them</a></p></body></html>`, { headers: { "content-type": "text/html" } });
  const env = {
    SOCIAL_DB: sentTable(),
    ASSETS: {
      fetch: async (input) => {
        const path = new URL(typeof input === "string" ? input : input.url).pathname;
        if (path === "/writing/posts.json") return Response.json([]);
        return assets ? page(path) : new Response("not found", { status: 404 });
      },
    },
  };
  if (selfFetch) Object.assign(env, { SELF_FETCH: async (req: Request) => page(new URL(req.url).pathname) });

  const fetchRoutes = routeFetch({
    [CITED]: () => new Response(`<html><head><link rel="webmention" href="${ENDPOINT}"></head></html>`, { headers: { "content-type": "text/html" } }),
    [ENDPOINT]: async (request) => {
      posted.push(await request.text());
      return new Response("", { status: 202 });
    },
  });
  return {
    env,
    posted,
    restore: () => {
      fetchRoutes[Symbol.dispose]();
    },
  };
}

test("outbound cron reads its own pages through the injected dispatcher", async () => {
  const h = outboundHarness();
  try {
    const out = await cronSendWebmentions(h.env, "https://aadhar.sh");
    assert.ok(out.pagesRead > 0, "a run must actually read its own pages");
    assert.ok(out.sent > 0, "and send the citations it found");

    const cite = h.env.SOCIAL_DB.rows.find((r) => r.target === CITED);
    assert.ok(cite, "every probe is recorded, so the next run can skip it");
    assert.equal(cite.endpoint, ENDPOINT);
    assert.equal(cite.status, 202, "the receiver's own verdict is what gets stored");
    assert.ok(
      h.posted.some((b) => b.includes("source=") && b.includes("target=")),
      "the POST carries the spec's two parameters",
    );
  } finally {
    h.restore();
  }
});

test("outbound cron with no dispatcher records nothing rather than pretending", async () => {
  // The failure mode being pinned: a page read that returns "" must not look like
  // a page with no citations. With neither seam present the run is a clean no-op.
  const h = outboundHarness({ selfFetch: false, assets: false });
  try {
    const out = await cronSendWebmentions(h.env, "https://aadhar.sh");
    assert.equal(out.pagesRead, 0);
    assert.equal(out.sent, 0);
    assert.ok(!h.env.SOCIAL_DB.rows.some((r) => r.target === CITED), "a page that could not be read must not be recorded as swept");
  } finally {
    h.restore();
  }
});

test("outbound cron stays inside the Workers subrequest budget and rotates", async () => {
  // Workers Free allows 50 per invocation and the full sweep is far larger than
  // that, so a run has to stop early — and the next one has to resume somewhere
  // new rather than re-sweeping the same first pages forever.
  const h = outboundHarness();
  try {
    const first = await cronSendWebmentions(h.env, "https://aadhar.sh");
    assert.ok(first.spent <= 40, `a run spent ${first.spent} subrequests, over the declared budget`);

    const firstPages = new Set(h.env.SOCIAL_DB.rows.filter((r) => r.source === r.target).map((r) => r.source));
    assert.ok(firstPages.size > 0, "a swept page is marked by its self-pair, which no citation can collide with");

    const second = await cronSendWebmentions(h.env, "https://aadhar.sh");
    const secondPages = new Set(h.env.SOCIAL_DB.rows.filter((r) => r.source === r.target).map((r) => r.source));
    assert.ok(secondPages.size > firstPages.size, "the second run must advance to pages the first never reached");
    assert.ok(second.spent <= 40);
  } finally {
    h.restore();
  }
});

test("a page that takes 2 weeks of runs to finish doesn't keep the others from being read", async () => {
  // /garage/horizon's shape: 216 citations, where a run asks about 15 to 17.
  const html = (body: string) => new Response(body, { headers: { "content-type": "text/html" } });
  const env = {
    SOCIAL_DB: sentTable(),
    ASSETS: { fetch: async () => Response.json([]) },
    OUTBOUND_TRANSPORT: async () => html(""),
    SELF_FETCH: async (req: Request) => {
      const cited = req.url === pages[0] ? 216 : 1;
      return html(Array.from({ length: cited }, (_, i) => `<a href="https://cited-${i}.example/">x</a>`).join(" "));
    },
  };
  const pages = await mentionablePages(env, "https://aadhar.sh");
  const realNow = Date.now;
  try {
    for (let night = 0; night < 30; night++) {
      Date.now = () => Date.UTC(2026, 11, 27 + night, 5, 53);
      await cronSendWebmentions(env, "https://aadhar.sh");
    }
  } finally {
    Date.now = realNow;
  }
  const read = env.SOCIAL_DB.rows.filter((r) => r.source === r.target).map((r) => r.source);
  assert.deepEqual(new Set(read), new Set(pages));
  assert.equal(env.SOCIAL_DB.rows.length - read.length, 216 + pages.length - 1, "every citation has an answer on record");
});
