// ── posts.json has one loader ───────────────────────────────────────────────
// Five Worker modules fetched /writing/posts.json on their own, each with its
// own parse, and three swallowed a failed read in an empty catch, so a broken
// asset read as "no posts". The registry is build output that tools/build.ts
// already parses, so a read that fails at runtime is a broken deploy or a failed
// ASSETS read. readPosts parses it once and throws, naming the cause.
import { readdirSync } from "node:fs";
import { readPosts } from "../writing.ts";
import { assert, readFileSync, test } from "../../../tools/tests/contract-shared.ts";

const serving = (body: string, status = 200) => ({ ASSETS: { fetch: async () => new Response(body, { status }) } });

test("readPosts returns each registry entry as slug, title and date", async () => {
  const body = JSON.stringify([{ slug: "in-flux", title: "a note on this notepad", date: "2026-06-06", extra: 1 }]);
  assert.deepEqual(await readPosts(serving(body)), [{ slug: "in-flux", title: "a note on this notepad", date: "2026-06-06" }]);
  assert.deepEqual(await readPosts(serving("[]")), []);
});

test("readPosts throws on a failed read or a registry it can't trust, naming the cause", async () => {
  await assert.rejects(readPosts(serving("not found", 404)), { message: "posts.json: ASSETS answered HTTP 404" });
  await assert.rejects(readPosts(serving("{")), SyntaxError);
  await assert.rejects(readPosts(serving("{}")), { message: "posts.json: expected an array of posts" });
  await assert.rejects(readPosts(serving('[{"slug":"a","title":"A"}]')), { message: "posts.json: entry 0 lacks a slug, title or date" });
  await assert.rejects(readPosts(serving('[{"slug":"","title":"A","date":"2026-01-01"}]')), {
    message: "posts.json: entry 0 lacks a slug, title or date",
  });
});

// A reader is any fetch or grab call whose argument names the registry, which
// covers ASSETS.fetch("https://…/writing/posts.json"), new URL("/writing/posts.json", …)
// and x402's grab("/writing/posts.json"). routes.ts's probe and writing.ts's
// task-pane href name the path without reading it.
test("only writing.ts reads /writing/posts.json in the Worker", () => {
  const reads = /\b(?:fetch|grab)\(\s*[^)]*\/writing\/posts\.json/;
  const readers = readdirSync("src/worker", { recursive: true, encoding: "utf8" })
    .filter((path) => path.endsWith(".ts") && !path.includes("tests/"))
    .filter((path) => reads.test(readFileSync(`src/worker/${path}`, "utf8")));
  assert.deepEqual(readers.sort(), ["writing.ts"]);
});
