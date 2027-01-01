// ── webmention (inbound) ────────────────────────────────────────────────────
import {
  testGlobals,
  WM_SECRET,
  assert,
  context,
  deferredContext,
  fakeD1,
  readFile,
  staticAssets,
  test,
  wmEnv,
  wmPost,
} from "../../../tools/tests/contract-shared.ts";
import { routeFetch } from "../../../tools/lib/fetch-routes.ts";
import { absoluteHttpUrl } from "../lib/http.ts";
import { handleWebmention, handleWebmentionDecision, readApprovedMentions } from "../webmention.ts";
import { WEBMENTION_PATHS } from "../lib/site-manifest.ts";
import { handleInbox, handleInboxMail, renderInboxPage } from "../inbox.ts";
import { handleWritingIndex } from "../writing.ts";
import { sign } from "../lib/sign.ts";

test("webmention rejects targets that do not accept mentions", async () => {
  const env = wmEnv(fakeD1());
  // /ledger is a real page but is not flagged webmention in the registry.
  for (const target of ["https://aadhar.sh/ledger", "https://elsewhere.example/post", "https://aadhar.sh/writing/nope"]) {
    const res = await handleWebmention(wmPost("https://mari.example/post", target), env, context());
    assert.equal(res.status, 400, `should reject target ${target}`);
  }
});

test("webmention rejects private, non-http, and same-origin sources", async () => {
  const env = wmEnv(fakeD1());
  const target = "https://aadhar.sh/garage/chunks";
  for (const source of ["http://127.0.0.1/x", "http://169.254.169.254/latest/meta-data", "javascript:alert(1)", "https://aadhar.sh/writing/in-flux"]) {
    const res = await handleWebmention(wmPost(source, target), env, context());
    assert.equal(res.status, 400, `should reject source ${source}`);
  }
});

test("webmention verifies the source really links back, then moderates before publishing", async () => {
  const db = fakeD1();
  const env = wmEnv(db);
  const target = "https://aadhar.sh/writing/in-flux"; // a post, via the /writing section flag
  const source = "https://mari.example/resto-mod-web";

  // 1. a source that does NOT link back is verified away and never stored.
  let page = "<html><a href='https://example.com'>elsewhere</a></html>";
  using _fetch = routeFetch({ [source]: () => new Response(page, { headers: { "content-type": "text/html" } }) });
  let ctx1 = deferredContext();
  let res = await handleWebmention(wmPost(source, target), env, ctx1);
  assert.equal(res.status, 202, "the sender is always accepted; verification is async");
  await ctx1.settle();
  assert.deepEqual(
    db.rows.map((r) => r.status),
    ["retracted"],
    "an unverified mention must never be stored, only a tombstone for the pair",
  );

  // 2. a source that DOES link back is stored, but only as pending.
  page = `<html><head><title>Resto-mod web</title><meta name="author" content="Mari"></head>
       <body><p class="e-content">A lovely note about <a class="u-in-reply-to" href="${target}">in flux</a> and its ideas.</p></body></html>`;
  const ctx2 = deferredContext();
  res = await handleWebmention(wmPost(source, target), env, ctx2);
  assert.equal(res.status, 202);
  await ctx2.settle();
  assert.equal(db.rows.length, 1);
  assert.equal(db.rows[0].status, "pending", "nothing is displayed unmoderated");
  assert.equal(db.rows[0].kind, "reply", "u-in-reply-to reads as a reply");
  assert.equal(db.rows[0].author, "Mari");
  const upserts = db.statements.filter((sql) => /^INSERT INTO webmentions/i.test(sql) && !/VALUES \(\?, \?, \?, 'retracted'/.test(sql));
  assert.equal(upserts.length, 1, "a verified mention is stored by one upsert");
  assert.match(upserts[0], /RETURNING status/i, "the upsert returns the moderation status it preserved");
  assert.equal(
    db.statements.filter((sql) => /^SELECT status FROM webmentions/i.test(sql)).length,
    0,
    "the verified path must not spend a second D1 call rereading moderation status",
  );

  // 3. it stays out of /inbox until approved.
  let inbox = await handleInboxMail(new Request("https://aadhar.sh/inbox/mail.html"), env, context());
  let html = await inbox.text();
  assert.ok(!html.includes("Resto-mod web"), "a pending mention must not render");
  // The mail is an island since 2026-09-25; the built shell is what advertises
  // the endpoint, with a relative target so one bake is right on every host.
  assert.match((await renderInboxPage()).headers.get("link") || "", /<\/webmention>; rel="webmention"/, "the inbox advertises the endpoint");

  // 4. a forged approval is refused; only the HMAC-signed one works.
  const id = db.rows[0].id;
  const badUrl = new URL(`https://aadhar.sh/webmention/approve?t=${id}&sig=nope`);
  const forged = await handleWebmentionDecision(new Request(badUrl), env, context(), badUrl);
  assert.equal(forged.status, 403, "nobody can approve their own mention");
  assert.equal(db.rows[0].status, "pending");

  const sig = await sign(`${id}|approve`, WM_SECRET);
  const okUrl = new URL(`https://aadhar.sh/webmention/approve?t=${id}&sig=${sig}`);
  const approved = await handleWebmentionDecision(new Request(okUrl), env, context(), okUrl);
  assert.equal(approved.status, 200);
  assert.equal(db.rows[0].status, "approved");

  // 5. now it renders, links out to the source, and is filed under its page.
  inbox = await handleInboxMail(new Request("https://aadhar.sh/inbox/mail.html"), env, context());
  html = await inbox.text();
  assert.ok(html.includes("Resto-mod web"), "an approved mention renders");
  assert.ok(html.includes(`href="${source}"`), "the row links out to the source");
  assert.ok(html.includes("/writing/in-flux"), "filed under the page it mentions");

  // 6. re-sending a live mention refreshes its content without resetting moderation.
  const ctx3 = deferredContext();
  res = await handleWebmention(wmPost(source, target), env, ctx3);
  assert.equal(res.status, 202);
  await ctx3.settle();
  inbox = await handleInboxMail(new Request("https://aadhar.sh/inbox/mail.html"), env, context());
  html = await inbox.text();
  assert.ok(html.includes("Resto-mod web"), "the upsert must return and preserve approved status");

  // 7. re-sending after the link is removed retracts it (the spec's delete signal).
  page = "<html><p>rewritten, no link anymore</p></html>";
  const ctx4 = deferredContext();
  res = await handleWebmention(wmPost(source, target), env, ctx4);
  assert.equal(res.status, 202);
  await ctx4.settle();
  assert.deepEqual(
    db.rows.map((r) => r.status),
    ["retracted"],
    "a mention whose source dropped the link is retracted",
  );
});

test("/inbox degrades honestly when the mention store is unbound", async () => {
  const res = await handleInboxMail(new Request("https://aadhar.sh/inbox/mail.html"), { ASSETS: staticAssets({}) }, context());
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /not connected/i, "says the store is missing rather than pretending there is no mail");
});

// A D1 that records each statement's verb. The caller answers the SELECT.
function stubD1(select: (verbs: string[]) => unknown) {
  const verbs: string[] = [];
  const statement = (sql: string) => ({
    bind: () => statement(sql),
    run: async () => void verbs.push(sql.trim().split(/\s+/)[0]),
    all: async () => {
      verbs.push(sql.trim().split(/\s+/)[0]);
      return select(verbs);
    },
  });
  return { verbs, prepare: statement };
}

test("the inbox reads a missing table as no mentions, and never creates it", async () => {
  const db = stubD1((verbs) => {
    if (verbs.includes("CREATE")) return { results: [] };
    throw new Error("D1_ERROR: no such table: webmentions: SQLITE_ERROR");
  });
  assert.deepEqual(await readApprovedMentions({ SOCIAL_DB: db }), { state: "empty" });
  assert.deepEqual(db.verbs, ["SELECT"]);
});

test("any other D1 error reads as an error, a missing webmentions_sent included", async () => {
  for (const message of ["D1_ERROR: no such column: approved_at at offset 7: SQLITE_ERROR", "D1_ERROR: no such table: webmentions_sent: SQLITE_ERROR"]) {
    const db = stubD1(() => {
      throw new Error(message);
    });
    assert.deepEqual(await readApprovedMentions({ SOCIAL_DB: db }), { state: "error" }, message);
  }
});

test("every page that accepts a mention also advertises where to send it", async () => {
  // Accepting a webmention it never advertises makes a page undiscoverable to a
  // spec-compliant sender, which is the same as not accepting it. /writing was
  // exactly that for one deploy: flagged in the registry, 202 on POST, and no
  // Link header on the folder itself. Tie the two together so they cannot drift.
  const headers = await readFile("public/_headers", "utf8");
  const advertisedByHeaders = headers
    .split(/\n(?=\S)/)
    .filter((block) => /Link:.*rel="webmention"/.test(block))
    .map((block) => block.split("\n")[0].trim());

  const coveredByStatics = (path) => advertisedByHeaders.some((rule) => (rule.endsWith("/*") ? path.startsWith(rule.slice(0, -1)) : rule === path));

  // The worker-rendered ones, asked through their REAL handler rather than the
  // inner render, so an edge-cache wrapper that drops the header on its way out
  // still fails. A path that is neither covered by _headers nor named here fails
  // outright: a page can join WEBMENTION_PATHS with one manifest flag, and the
  // whole point of this test is that the flag is not enough on its own.
  const workerRendered = {
    // An empty registry, since every deploy ships one and readPosts throws without it.
    "/writing": () => handleWritingIndex(new Request("https://aadhar.sh/writing"), { ASSETS: staticAssets({ "/writing/posts.json": [] }) }, context()),
    "/inbox": () => handleInbox(new Request("https://aadhar.sh/inbox"), { ASSETS: staticAssets({}) }),
  };

  for (const path of WEBMENTION_PATHS) {
    if (coveredByStatics(path)) continue;
    const render = workerRendered[path];
    assert.ok(render, `no advertisement path known for ${path}`);
    const priorCaches = globalThis.caches;
    testGlobals.caches = { default: { match: async () => undefined, put: async () => {} } };
    let res;
    try {
      res = await render();
    } finally {
      if (priorCaches === undefined) delete globalThis.caches;
      else testGlobals.caches = priorCaches;
    }
    assert.match(res.headers.get("link") || "", /rel="webmention"/, `${path} accepts mentions, so it must say where to send them`);
  }
});

// The author markup on the first webmention this site ever received, verbatim
// from webmention.rocks receiver test 1 (2026-08-28). Kept as a fixture rather
// than paraphrased, because both bugs it caught live in the exact shape: an
// h-card whose only content is a linked photo, and an h-entry p-name a few
// hundred characters later that is the POST title rather than anybody's name.
const REAL_HCARD = (target) => `<html><head><title>Webmention Rocks!</title></head><body>
  <div class="post-container h-entry">
    <div class="post-main"><a href="${target}" class="u-in-reply-to">${target}</a></div>
    <div class="post-main">
      <div class="left p-author h-card">
        <a href="/">
          <img src="/assets/webmention-rocks-icon.png" width="80" class="u-photo" alt="Webmention Rocks!">
        </a>
      </div>
      <div class="right">
        <h1 class="p-name"><a href="/receive/1">Receiver Test #1</a></h1>
        <div class="e-content"><p>This test verifies that you accept a Webmention request.</p></div>
      </div>
    </div>
  </div></body></html>`;

async function storeFrom(html, source = "https://webmention.rocks/receive/1/abc") {
  const db = fakeD1();
  const target = "https://aadhar.sh/writing/in-flux";
  using _fetch = routeFetch({
    [source]: () => new Response(typeof html === "function" ? html(target) : html, { headers: { "content-type": "text/html" } }),
  });
  const ctx = deferredContext();
  await handleWebmention(wmPost(source, target), wmEnv(db), ctx);
  await ctx.settle();
  return db.rows[0];
}

test("an h-card that wraps only a photo names its author, and never blank", async () => {
  // The regression, measured on the real thing: the p-author pattern matched and
  // then captured the whitespace between that div's ">" and the "<a" on the next
  // line. Whitespace is truthy, so the fallback chain stopped and the hostname
  // floor never ran; clean() reduced the winner to "". Stored author was "".
  const row = await storeFrom(REAL_HCARD);
  assert.ok(row, "the mention is stored");
  assert.equal(row.author, "Webmention Rocks!", "the u-photo alt is what mf2 says carries the name here");
});

test("an entry title is never mistaken for an author", async () => {
  // p-name inside an h-card is the author's name; p-name inside an h-entry is the
  // POST's name. A pattern that cannot see which parent it sits under reads the
  // title, which is worse than falling back to the hostname because it is
  // confidently wrong. On the fixture above that mistake reads "Receiver Test #1".
  const row = await storeFrom(REAL_HCARD);
  assert.notEqual(row.author, "Receiver Test #1");
});

test("a source with no author markup falls back to its host, never to nothing", async () => {
  const target = "https://aadhar.sh/writing/in-flux";
  const row = await storeFrom(
    `<html><head><title>A post</title></head><body>
    <p>see <a href="${target}">this</a></p></body></html>`,
    "https://mari.example/post",
  );
  assert.equal(row.author, "mari.example", "the documented floor: an unknown author reads as the site it came from");
});

test("a p-author with real text still wins over the floor", async () => {
  const target = "https://aadhar.sh/writing/in-flux";
  const row = await storeFrom(
    `<html><body>
    <div class="h-card p-author"><a class="p-name" href="/">Mari Kondo</a></div>
    <p>see <a href="${target}">this</a></p></body></html>`,
    "https://mari.example/post",
  );
  assert.equal(row.author, "Mari Kondo");
});

test("a source that is not an absolute URL is refused, not guessed at", async () => {
  // webmention.rocks receiver test 2 grades one thing: HTTP 400 for every
  // invalid parameter. `source=/some/path` came back 202 from production on
  // 2026-08-28, because validateLensTarget prepends https:// to a schemeless
  // string — correct for the /lens box, where a visitor types "example.com" and
  // means a website, and wrong for an endpoint machines POST to. It became
  // "https:///some/path", passed every check, and then died quietly in
  // verification, so the only symptom was a conformance failure.
  const env = wmEnv(fakeD1());
  const target = "https://aadhar.sh/writing/in-flux";
  for (const source of ["/some/path", "some/path", "https:///no-host", "//protocol-relative/x", "example.com/post"]) {
    const res = await handleWebmention(wmPost(source, target), env, context());
    assert.equal(res.status, 400, `source ${JSON.stringify(source)} must be refused, not inferred`);
  }
  // and the shape that IS a URL still gets through to verification. Stubbed,
  // because a 202 hands the work to waitUntil and the suite refuses to let a
  // real fetch escape a test.
  using _fetch = routeFetch({
    "https://mari.example/post": () => new Response(`<html><body><a href="${target}">x</a></body></html>`, { headers: { "content-type": "text/html" } }),
  });
  const ctx = deferredContext();
  assert.equal((await handleWebmention(wmPost("https://mari.example/post", target), env, ctx)).status, 202);
  await ctx.settle();
});

test("absoluteHttpUrl accepts only what a machine could have sent", () => {
  for (const ok of ["https://a.example/x", "http://a.example", "https://a.example:443/x?q=1#f"]) {
    assert.equal(absoluteHttpUrl(ok), true, ok);
  }
  for (const bad of ["/path", "path", "", "https:///x", "ftp://a.example/x", "javascript:alert(1)", "//a.example/x", "mailto:a@b.c", null, undefined]) {
    assert.equal(absoluteHttpUrl(bad), false, JSON.stringify(bad));
  }
});

// A multipart body can send a file where a URL belongs. String() turned one
// into "[object File]" and carried on with it (found 2026-12-31, when
// noImplicitAny gave the form a type and the lint could see it).
test("a file sent as source or target reads as missing", async () => {
  for (const field of ["source", "target"]) {
    const body = new FormData();
    body.set("source", "https://notes.example/a");
    body.set("target", "https://aadhar.sh/garage/chunks");
    body.set(field, new File(["x"], "a.txt"));
    const res = await handleWebmention(new Request("https://aadhar.sh/webmention", { method: "POST", body }), wmEnv(fakeD1()), deferredContext());
    assert.equal(res.status, 400);
    assert.match(await res.text(), /Both source and target are required/, field);
  }
});
