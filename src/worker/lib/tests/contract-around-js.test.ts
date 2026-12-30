// ── around.ts ────────────────────────────────────────────────────────────────
import { PENDING } from "../island.ts";
import { assert, test } from "../../../../tools/tests/contract-shared.ts";
import { NEIGHBORS, diffAroundRows, persistAroundHistory, renderAroundPage, renderAroundSnapshot } from "../../around.ts";

// Every degradation in the neighbourhood crawler is designed to be QUIET: a
// disallowing robots.txt is a legitimate skip, and a neighbour that has gone
// dark simply stops contributing rows. That is correct behaviour and it is also
// why nothing here announces a regression, which is how the module reached 24.9%
// line coverage while owning the site's only scheduled crawl.

test("around diffAroundRows() reports nothing without two snapshots to compare", () => {
  const row = { status: 200, title: "t", body_hash: "a" };
  assert.deepEqual(diffAroundRows(null, row), [], "no current snapshot is not a change");
  assert.deepEqual(diffAroundRows(row, null), [], "no previous snapshot is not a change either");
  assert.deepEqual(diffAroundRows(row, row), [], "an identical pair is not a change");
});

test("around diffAroundRows() names the field that moved", () => {
  const before = { status: 200, title: "Old", description: "d", final_url: "u", content_type: "text/html", robots: "allow" };
  const after = { ...before, title: "New" };
  const changes = diffAroundRows(after, before);
  assert.equal(changes.length, 1, "one field moved, one change reported");
  assert.equal(changes[0].field, "title");
  assert.equal(changes[0].before, "Old");
  assert.equal(changes[0].after, "New");

  const twoMoved = diffAroundRows({ ...before, title: "New", status: 301 }, before);
  assert.deepEqual(twoMoved.map((c) => c.field).sort(), ["status", "title"]);
});

test("around a content change requires BOTH snapshots to be live", () => {
  // The sharp rule in that function, and the one worth pinning: body_hash is
  // only compared when the neighbour was reachable on both sides. Without it
  // every outage and every recovery would report "content changed", because an
  // error page hashes differently from the real one — and the whole point of
  // this surface is that a quiet degradation stays legible rather than drowning
  // in noise it generated itself.
  const live = { status: 200, body_hash: "aaa" };
  const alsoLive = { status: 200, body_hash: "bbb" };
  const down = { status: 500, body_hash: "err" };
  const errored = { status: 200, error: "timeout", body_hash: "zzz" };

  const real = diffAroundRows(alsoLive, live);
  assert.ok(
    real.some((c) => c.field === "content"),
    "two live snapshots with different bodies IS a content change",
  );

  for (const [current, previous, label] of [
    [live, down, "recovering from an outage"],
    [down, live, "going down"],
    [live, errored, "recovering from a fetch error"],
    [errored, live, "hitting a fetch error"],
  ] as const) {
    const changes = diffAroundRows(current, previous);
    assert.ok(!changes.some((c) => c.field === "content"), `${label} must not be reported as a content change`);
  }
});

test("around the neighbour roster is well formed", () => {
  assert.ok(NEIGHBORS.length >= 10, `expected the roster, found ${NEIGHBORS.length}`);
  const urls = new Set();
  for (const n of NEIGHBORS) {
    assert.ok(n.name && typeof n.name === "string", "every neighbour is named");
    const u = new URL(n.url);
    assert.equal(u.protocol, "https:", `${n.name} must be crawled over https`);
    assert.ok(!urls.has(u.href), `${n.name} duplicates ${u.href}`);
    urls.add(u.href);
  }
});

test("around persists DDL, observations, and retention in one ordered D1 batch", async () => {
  const batches: Array<Array<{ sql: string }>> = [];
  const db = {
    prepare(sql) {
      return {
        sql,
        bind() {
          return this;
        },
      };
    },
    async batch(statements) {
      batches.push(statements);
      return statements.map(() => ({ success: true }));
    },
  };
  const report = {
    crawledAt: "2026-08-30T12:00:00.000Z",
    results: [
      { url: "https://one.example/", name: "One", status: 200 },
      { url: "https://two.example/", name: "Two", status: 200 },
    ],
  };

  const result = await persistAroundHistory({ RESTORE_DB: db }, report);

  assert.deepEqual(result, { ok: true, written: 2 });
  assert.equal(batches.length, 1, "one crawl must make one D1 batch call");
  assert.equal(batches[0].length, 6, "three DDL statements, two observations, and retention");
  assert.ok(batches[0].slice(0, 3).every((statement) => statement.sql.startsWith("CREATE ")));
  assert.ok(batches[0].slice(3, 5).every((statement) => statement.sql.startsWith("INSERT OR REPLACE ")));
  assert.match(batches[0][5].sql, /^DELETE FROM /);
});

test("each row's link names where it goes", () => {
  // The link column was a bare ↗, which a screen reader reads as "north east
  // arrow, link" on every row, with nothing to tell one firm's site from the
  // next. Found by the second specification.website audit, 2026-10-17. Its
  // header cell is named too, since the arrow alone reads the same way there.
  const [a, b] = NEIGHBORS;
  const result = (n) => ({ name: n.name, url: n.url, status: 200, title: "t", description: "", elapsedMs: 10 });
  const html = renderAroundSnapshot({ crawledAt: "2026-10-17T00:00:00Z", results: [result(a), result(b)] }).html;
  const links = [...html.matchAll(/<td class="link"><a ([^>]*)>-&gt;<\/a>/g)].map((m) => m[1]);
  assert.equal(links.length, 2, "one -> per row");
  for (const [i, n] of [a, b].entries()) {
    const label = /aria-label="([^"]+)"/.exec(links[i])?.[1] ?? "";
    assert.ok(label.includes(n.name) && label.includes(new URL(n.url).host), `the ${n.name} row's link must name the firm and its host, got "${label}"`);
    assert.match(label, /new tab/, "and say it opens a new tab, since target=_blank does");
  }
  assert.match(html, /<th aria-label="Link">-&gt;<\/th>/);
});

test("around with no snapshot keeps the placeholder's unnamed rows and says none yet", async () => {
  // The failure-honesty rule src/worker/around.ts states at renderAroundSnapshot: no
  // snapshot never invents a row. It keeps the placeholder's rows, so the swap
  // moves nothing below it (gotcha 98), and only the crawl line changes.
  const empty = renderAroundSnapshot(null).html;
  const placeholder = renderAroundSnapshot(PENDING).html;
  assert.match(empty, /<strong>Last crawl:<\/strong> none yet, check back tomorrow &middot;/);
  assert.match(placeholder, /<strong>Last crawl:<\/strong> … &middot;/);
  assert.equal(empty.replace("none yet, check back tomorrow", "…"), placeholder, "everything but the crawl line is the placeholder");
  for (const n of NEIGHBORS) {
    assert.ok(!empty.includes(n.name), `${n.name} must not appear when there is no data`);
  }
  const shell = await (await renderAroundPage()).text();
  assert.match(shell, /<meta name="robots" content="noindex">/, "the page is not indexable");
  // The built shell's placeholder names no firm either: it is a frame, not a guess.
  for (const n of NEIGHBORS) {
    assert.ok(!shell.includes(`class="firm">${n.name}`), `the baked placeholder must not name ${n.name}`);
  }
});
