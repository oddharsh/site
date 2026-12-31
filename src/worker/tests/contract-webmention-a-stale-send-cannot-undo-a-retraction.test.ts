// ── a slow verification can't undo what a newer send of the same pair saw ───
//
// processMention fetches the source, then writes once. Two sends of the same
// pair run side by side under waitUntil, so their writes can land in either
// order. A TLA-ts model of that (2026-12-18) found this order:
//
//   1. send A arrives while the source links here; its fetch reads that page
//   2. the sender removes the link and sends B, which verifies and retracts
//   3. A's write lands last and stores the mention again, as pending, and
//      mails the host about a page that no longer links here
//
// These run the real handler against real SQLite, hold A's fetch response
// until B has finished, and stamp each send's arrival with a fixed clock.
import { WM_SECRET, assert, deferredContext, test, testGlobals, wmPost } from "../../../tools/tests/contract-shared.ts";
import { routeFetch } from "../../../tools/lib/fetch-routes.ts";
import { handleWebmention, handleWebmentionDecision } from "../webmention.ts";
import { sign } from "../lib/sign.ts";

const TARGET = "https://aadhar.sh/writing/in-flux";
const LINKING = `<html><head><title>Resto-mod web</title></head><body><p class="e-content">A note on <a href="${TARGET}">in flux</a>.</p></body></html>`;
const UNLINKED = "<html><body><p>the link is gone</p></body></html>";

type Sqlite = { query: (sql: string) => { all: (...p: unknown[]) => any[]; run: (...p: unknown[]) => { changes: number } } };

async function openSqlite(): Promise<Sqlite | null> {
  try {
    const { Database } = await import("bun:sqlite");
    const raw = new Database(":memory:");
    return { query: (sql) => raw.query(sql) };
  } catch {
    /* not bun */
  }
  try {
    const { DatabaseSync } = await import("node:sqlite");
    const raw = new DatabaseSync(":memory:");
    return {
      query: (sql) => ({
        all: (...p) => raw.prepare(sql).all(...(p as any[])),
        run: (...p) => ({ changes: Number(raw.prepare(sql).run(...(p as any[])).changes) }),
      }),
    };
  } catch {
    return null;
  }
}

// The D1 surface webmention.ts uses (prepare, bind, run, first), over SQLite, so
// the statements' conflict and WHERE clauses run for real. One database for the
// file, so each test uses its own source URL.
const shared = openSqlite().then((sqlite) => {
  if (!sqlite) return null;
  return {
    rows: (source: string) => sqlite.query("SELECT status, title FROM webmentions WHERE source = ? AND status IN ('pending', 'approved')").all(source),
    prepare(sql: string) {
      let bound: unknown[] = [];
      const statement = {
        bind: (...args: unknown[]) => {
          bound = args;
          return statement;
        },
        run: async () => ({ meta: { changes: sqlite.query(sql).run(...bound).changes } }),
        all: async () => ({ results: sqlite.query(sql).all(...bound) }),
        first: async () => sqlite.query(sql).all(...bound)[0] ?? null,
      };
      return statement;
    },
  };
});

// One pair's world: the source page (each fetch reads it on arrival and answers
// when released), the mail the host gets, and a send stamped at a given time.
async function pair(source: string, page: string) {
  const db = await shared;
  if (!db) return null;
  const world = { page, mails: [] as string[], fetches: [] as (() => void)[] };
  const fetch = routeFetch({
    [source]: () =>
      new Promise<Response>((resolve) => {
        const snapshot = world.page;
        world.fetches.push(() => resolve(new Response(snapshot, { headers: { "content-type": "text/html" } })));
      }),
    "https://api.resend.com/": async (request) => {
      world.mails.push(((await request.json()) as { subject: string }).subject);
      return Response.json({ id: "m1" });
    },
  });
  const env = {
    SOCIAL_DB: db,
    SIGNING_SECRET: WM_SECRET,
    RESEND_API_KEY: "re_test",
    HOST_EMAIL: "host@aadhar.example",
    ASSETS: { fetch: async () => Response.json([{ slug: "in-flux", title: "in flux", date: "2026-01-01" }]) },
  };
  const send = async (at: number) => {
    const now = Date.now;
    testGlobals.Date.now = () => at;
    try {
      const ctx = deferredContext();
      assert.equal((await handleWebmention(wmPost(source, TARGET), env, ctx)).status, 202);
      return ctx;
    } finally {
      testGlobals.Date.now = now;
    }
  };
  return { db, env, world, send, [Symbol.dispose]: () => fetch[Symbol.dispose]() };
}

test("a send verified before the link was removed can't store the mention after the retraction", async (t) => {
  const source = "https://mari.example/removed";
  using p = await pair(source, LINKING);
  if (!p) return t.skip("no SQLite in this runtime");

  const a = await p.send(1_000);
  p.world.page = UNLINKED;
  const b = await p.send(2_000);
  p.world.fetches[1]();
  await b.settle();
  p.world.fetches[0]();
  await a.settle();

  assert.deepEqual(p.db.rows(source), [], "the stale send stored a mention whose source no longer links here");
  assert.deepEqual(p.world.mails, [], "the host was mailed about a retracted mention");
});

test("a send that saw no link can't retract a mention a newer send stored", async (t) => {
  const source = "https://mari.example/added";
  using p = await pair(source, UNLINKED);
  if (!p) return t.skip("no SQLite in this runtime");

  const a = await p.send(1_000);
  p.world.page = LINKING;
  const b = await p.send(2_000);
  p.world.fetches[1]();
  await b.settle();
  p.world.fetches[0]();
  await a.settle();

  assert.deepEqual(p.db.rows(source), [{ status: "pending", title: "Resto-mod web" }]);
  assert.equal(p.world.mails.length, 1);
});

test("an approved mention whose link is removed doesn't come back as pending from a stale send", async (t) => {
  const source = "https://mari.example/approved";
  using p = await pair(source, LINKING);
  if (!p) return t.skip("no SQLite in this runtime");

  const first = await p.send(1_000);
  p.world.fetches[0]();
  await first.settle();
  const { id } = await p.db.prepare("SELECT id FROM webmentions WHERE source = ?").bind(source).first();
  const link = new URL(`https://aadhar.sh/webmention/approve?t=${id}&sig=${await sign(`${id}|approve`, WM_SECRET)}`);
  assert.equal((await handleWebmentionDecision(new Request(link), p.env, deferredContext(), link)).status, 200);
  assert.deepEqual(p.db.rows(source), [{ status: "approved", title: "Resto-mod web" }]);

  const a = await p.send(3_000);
  p.world.page = UNLINKED;
  const b = await p.send(4_000);
  p.world.fetches[2]();
  await b.settle();
  p.world.fetches[1]();
  await a.settle();

  assert.deepEqual(p.db.rows(source), [], "the retracted mention came back");
  assert.equal(p.world.mails.length, 1, "the stale send mailed the host a second time");
});

test("a retracted mention linked again goes back to pending and mails again, and its old link answers 404 meanwhile", async (t) => {
  const source = "https://mari.example/relinked";
  using p = await pair(source, LINKING);
  if (!p) return t.skip("no SQLite in this runtime");
  const settled = async (at: number) => {
    const ctx = await p.send(at);
    p.world.fetches.at(-1)?.();
    await ctx.settle();
  };

  await settled(1_000);
  const { id } = await p.db.prepare("SELECT id FROM webmentions WHERE source = ?").bind(source).first();
  p.world.page = UNLINKED;
  await settled(2_000);
  assert.deepEqual(p.db.rows(source), []);
  const link = new URL(`https://aadhar.sh/webmention/approve?t=${id}&sig=${await sign(`${id}|approve`, WM_SECRET)}`);
  const stale = await handleWebmentionDecision(new Request(link), p.env, deferredContext(), link);
  assert.equal(stale.status, 404, "a link to a retracted mention should say it's gone");

  p.world.page = LINKING;
  await settled(3_000);
  assert.deepEqual(p.db.rows(source), [{ status: "pending", title: "Resto-mod web" }]);
  assert.equal(p.world.mails.length, 2);
});

// /privacy promises this. From 2026-11-06, when declining stopped deleting the
// row, to 2026-12-27 a declined mention kept its sender's name, URL, title and words.
test("a declined mention and a retracted one keep their 2 URLs and nothing else about the sender", async (t) => {
  const stored = (source: string) =>
    shared.then((db) =>
      db!.prepare("SELECT status, source, target, author, author_url, title, excerpt FROM webmentions WHERE source = ?").bind(source).first(),
    );
  const forgotten = { target: TARGET, author: null, author_url: null, title: null, excerpt: null };

  const declined = "https://mari.example/declined";
  using d = await pair(declined, LINKING);
  if (!d) return t.skip("no SQLite in this runtime");
  const sent = await d.send(1_000);
  d.world.fetches[0]();
  await sent.settle();
  const { author, title } = await stored(declined);
  assert.deepEqual({ author, title }, { author: "mari.example", title: "Resto-mod web" }, "control: a pending mention holds the details the host decides on");
  const { id } = await d.db.prepare("SELECT id FROM webmentions WHERE source = ?").bind(declined).first();
  const link = new URL(`https://aadhar.sh/webmention/decline?t=${id}&sig=${await sign(`${id}|decline`, WM_SECRET)}`);
  assert.equal((await handleWebmentionDecision(new Request(link), d.env, deferredContext(), link)).status, 200);
  assert.deepEqual(await stored(declined), { status: "declined", source: declined, ...forgotten });
  const again = await d.send(2_000);
  d.world.fetches[1]();
  await again.settle();
  assert.deepEqual(await stored(declined), { status: "declined", source: declined, ...forgotten }, "a re-send stored the sender's details again");

  const retracted = "https://mari.example/retracted";
  using r = await pair(retracted, LINKING);
  const linked = await r!.send(3_000);
  r!.world.fetches[0]();
  await linked.settle();
  r!.world.page = UNLINKED;
  const unlinked = await r!.send(4_000);
  r!.world.fetches[1]();
  await unlinked.settle();
  assert.deepEqual(await stored(retracted), { status: "retracted", source: retracted, ...forgotten });
});

test("a retraction clears tombstones older than ten minutes and keeps newer ones", async (t) => {
  const old = "https://mari.example/gone-long-ago";
  const recent = "https://mari.example/gone-recently";
  const sweeper = "https://mari.example/gone-now";
  const tombstones = async () =>
    (
      await (await shared)!
        .prepare("SELECT source FROM webmentions WHERE status = 'retracted' AND source LIKE 'https://mari.example/gone%' ORDER BY source")
        .bind()
        .all()
    ).results.map((r) => r.source);
  for (const [source, at] of [
    [old, 1_000],
    [recent, 1_000 + 5 * 60_000],
    [sweeper, 1_000 + 10 * 60_000 + 1],
  ] as const) {
    using p = await pair(source, UNLINKED);
    if (!p) return t.skip("no SQLite in this runtime");
    const ctx = await p.send(at);
    p.world.fetches[0]();
    await ctx.settle();
  }
  assert.deepEqual(await tombstones(), [sweeper, recent]);
});
