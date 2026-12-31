#!/usr/bin/env node
// Validate the authoring contract and the page wiring for both explanatory
// families. This stays separate from build.ts so editors can run it without
// staging the deploy tree. `validate` runs it as a background step (gotcha 32).

import { browserJavaScript } from "./lib/browser-source.ts";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

import { parseCss } from "./lib/css-parse.ts";
import { dashesInText, proseDashes } from "./lib/prose-dashes.ts";
import type { ProseDash } from "./lib/prose-dashes.ts";
import { configVars, siteConfig } from "./lib/site-config.ts";
import { footnoteProblems } from "./lib/footnotes.ts";
import { closeTagSource } from "./lib/html-raw-text.ts";
import { readManifest } from "./gen-manifest.ts";
import { validateUnderstanding } from "../pipelines/content/page-contract.ts";
import { pageHtml as renderLwePage } from "../pipelines/lwe/generate.ts";
import { pageHtml as renderGaragePage } from "../pipelines/garage/generate.ts";

const ROOT = new URL("../", import.meta.url).pathname;

async function filesIn(dir) {
  return (await readdir(join(ROOT, dir))).filter((file) => file.endsWith(".html")).sort();
}

// Case-insensitive, and tolerant of every shape of end tag, because HTML accepts
// `</script >`, `</script\t\n bar>` and `</script/>` as closes while `</scriptfoo>`
// is a different element. The close comes from tools/lib/html-raw-text.ts so
// every tool that answers this question answers it the same way.
const LUQ_BLOCK = new RegExp(`<script\\b[^>]*\\btype="application/json"[^>]*\\bid="luq-data"[^>]*>([\\s\\S]*?)${closeTagSource("script")}`, "gi");

function payload(html, file) {
  // The CAPTURE GROUP is the payload. Re-stripping the delimiters off the whole
  // match would mean writing the same two patterns a second time and keeping
  // them in agreement with these.
  const matches = [...html.matchAll(LUQ_BLOCK)];
  assert.equal(matches.length, 1, `${file}: expected exactly one luq-data block`);
  return JSON.parse(matches[0][1]);
}

async function checkPublishedPages(family, skip = new Set()) {
  for (const file of await filesIn(`src/pages/${family}`)) {
    if (file === "index.html" || skip.has(file)) continue;
    const path = `src/pages/${family}/${file}`;
    const html = await readFile(join(ROOT, path), "utf8");
    // quiz.js is an island: nav.js loads it as the reader nears data-near, so
    // the id it names must be on the page or the quiz never loads lazily.
    const islands = [...html.matchAll(/<script type="island" src="\/quiz\.js" data-near="#([\w-]+)"><\/script>/g)];
    assert.equal(islands.length, 1, `${path}: missing shared quiz runtime`);
    assert.match(html, new RegExp(`id="${islands[0][1]}"`), `${path}: quiz island's data-near target #${islands[0][1]} is missing`);
    assert.doesNotMatch(html, /<script src="\/quiz\.js"/, `${path}: quiz.js loads eagerly; declare it as an island`);
    if (family === "lwe") {
      assert.equal((html.match(/<link rel="stylesheet" href="\/luna\.css">/g) || []).length, 1, `${path}: missing parse-time Luna shell CSS`);
    }
    const data = payload(html, path);
    assert.equal(data.skin, family === "lwe" ? "lwe" : "garage", `${path}: wrong quiz skin`);
    const { skin, ...understanding } = data;
    validateUnderstanding(understanding, `${path}.understanding`);
    if (family === "garage") assert.match(html, /<section id="luq"/, `${path}: missing Garage quiz mount`);
  }
}

// Rendering every structured LWE spec catches a future schema omission before
// it can overwrite a page. The manually authored LWE pages are checked below.
const lweSpecFiles = (await readdir(join(ROOT, "pipelines/lwe/specs"))).filter((file) => file.endsWith(".json")).sort();
for (const file of lweSpecFiles) {
  const spec = JSON.parse(await readFile(join(ROOT, "pipelines/lwe/specs", file), "utf8"));
  const html = renderLwePage(spec);
  assert.match(html, /id="luq-data"/, `pipelines/lwe/specs/${file}: generator omitted quiz data`);
  assert.match(html, /<script type="island" src="\/quiz\.js" data-near="#compose"><\/script>/, `pipelines/lwe/specs/${file}: generator omitted quiz runtime`);
  assert.match(html, /<div class="compose" id="compose">/, `pipelines/lwe/specs/${file}: generator omitted the islands' #compose target`);
  assert.match(html, /id="axp-desktop"/, `pipelines/lwe/specs/${file}: generator omitted static desktop shell`);
  assert.match(html, /id="axp-taskbar"/, `pipelines/lwe/specs/${file}: generator omitted static taskbar shell`);
  assert.equal(
    (html.match(/<link rel="stylesheet" href="\/lwe-base\.css">/g) || []).length,
    1,
    `pipelines/lwe/specs/${file}: generator omitted shared LWE CSS`,
  );
  assert.equal(
    (html.match(/<link rel="stylesheet" href="\/luna\.css">/g) || []).length,
    1,
    `pipelines/lwe/specs/${file}: generator omitted parse-time Luna shell CSS`,
  );
  assert.doesNotMatch(html, /<style>[\s\S]*?\*\s*\{\s*box-sizing:/, `pipelines/lwe/specs/${file}: generator re-inlined shared LWE structure`);
  if (spec.demoJsFile) {
    const demo = browserJavaScript(await readFile(join(ROOT, "pipelines/lwe/specs", spec.demoJsFile), "utf8"), spec.demoJsFile).trimEnd();
    assert.ok(html.includes(`<script>\n${demo}\n</script>`), `pipelines/lwe/specs/${file}: generator omitted its external demo program`);
  }
  // Every LWE spec page is its generator's output byte for byte, the same pin
  // Garage carries.
  const published = await readFile(join(ROOT, "src/pages/lwe", `${spec.id}.html`), "utf8");
  assert.equal(html, published, `src/pages/lwe/${spec.id}.html: run node pipelines/lwe/generate.ts page ${spec.id}`);
}

const garageSpecFiles = (await readdir(join(ROOT, "pipelines/garage/specs"))).filter((file) => file.endsWith(".json")).sort();
assert.ok(garageSpecFiles.length > 0, "discover Garage specs before checking them");
for (const file of garageSpecFiles) {
  const spec = JSON.parse(await readFile(join(ROOT, "pipelines/garage/specs", file), "utf8"));
  assert.equal(spec.id, file.slice(0, -5), `${file}: spec id must match its filename`);
  const html = renderGaragePage(spec); // validates every spec, including a newly added file
  // Every Garage spec page is the generator's output byte for byte, so a hand
  // edit to the page (octane carried its own favicon and --axp-maxw for two
  // months) fails here instead of being dropped by the next regeneration.
  const published = await readFile(join(ROOT, "src/pages/garage", `${spec.id}.html`), "utf8");
  assert.equal(html, published, `src/pages/garage/${spec.id}.html: run node pipelines/garage/generate.ts page ${spec.id}`);
}

// Every Garage page has one title, held in site-manifest.json, and it follows
// the rules in pipelines/garage/README.md ("Titles"). Each page used to carry
// up to three, mostly fragments, until 2026-11-09.
const TITLE_BREAKS: [RegExp, string][] = [
  [/;/, "a semicolon"],
  [/:/, "a colon"],
  [/["“”]/, "quotation marks"],
  [/\binstead of\b|\brather than\b/i, "an instead-of contrast"],
  [/—/, "an em dash"],
  [/\.$/, "a trailing period"],
];
const garageTitles: { path: string; title: string }[] = readManifest().surfaces.filter((s) => s.path.startsWith("/garage/"));
assert.ok(garageTitles.length >= 25, `site-manifest.json yielded ${garageTitles.length} Garage titles; did its shape change?`);
const unescape = (s) =>
  s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&apos;|&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&");
for (const { path, title } of garageTitles) {
  for (const [rule, what] of TITLE_BREAKS) assert.doesNotMatch(title, rule, `${path}: the title has ${what}: ${title}`);
  const words = title.split(/\s+/).length;
  assert.ok(words <= 15, `${path}: the title runs ${words} words, over 15: ${title}`);
  const html = await readFile(join(ROOT, "src/pages", `${path}.html`), "utf8").catch(() => null);
  if (html === null) continue; // /garage/dyno is a document the Worker builds
  const h1 = unescape((html.match(/<h1>([\s\S]*?)<\/h1>/)?.[1] ?? "").replace(/\s*<span class="badge[^"]*">[^<]*<\/span>/, ""));
  assert.equal(h1, title, `${path}: the h1 says "${h1}" where site-manifest.json says "${title}"`);
  const head = unescape(html.match(/<title>([^<]*)<\/title>/)?.[1] ?? "");
  assert.equal(head, `aadhar.sh${path}: ${title}`, `${path}: the <title> says "${head}"`);
}
const garageFixture = {
  id: "contract-fixture",
  title: "Contract fixture",
  description: "A tiny generated page used to test the Garage scaffold.",
  status: "test",
  added: "2026-07-18",
  bodyHtml: '<h1>Contract fixture</h1><p class="garage-intro">The scaffold carries the shell and the check.</p>',
  pageCss: "",
  pageJs: "",
  editorial: {
    reader: "A site builder checking the page contract.",
    problem: "The builder needs proof that the scaffold carries the page's model.",
    thesis: "The scaffold should make the model testable before the page ships.",
    evidence: ["The generated document contains the quiz payload and runtime."],
    uncertainty: "The fixture tests wiring; it does not test a production experiment.",
  },
  understanding: {
    intro: "Reconstruct the scaffold before you close the hood.",
    questions: [
      {
        q: "What does this fixture prove?",
        options: [
          { t: "That the generator emits the shared page contract.", ok: true, why: "Right. The fixture checks the generated wiring." },
          { t: "That every experiment on a generated page is correct.", why: "The fixture tests wiring, not the truth of an experiment." },
          { t: "That a quiz can replace the page body.", why: "The body and the check serve different jobs." },
        ],
      },
      {
        q: "What should a real Garage page add?",
        options: [
          {
            t: "A concrete mechanism, evidence, and a stated uncertainty.",
            ok: true,
            why: "Right. The scaffold carries the shell; the author carries the experiment.",
          },
          { t: "A longer title and a status badge in the header.", why: "A title or a badge cannot explain a mechanism." },
          { t: "A score gate that blocks the page until the reader passes.", why: "The check diagnoses a second read and never blocks the page." },
        ],
      },
      {
        q: "What would falsify the scaffold contract?",
        options: [
          { t: "The generated page lacks its quiz payload or runtime.", ok: true, why: "Right. The generator promises both pieces." },
          { t: "The reader misses a question on the generated page.", why: "A miss points the reader back to the page; it does not falsify the scaffold." },
          { t: "The page has custom experiment CSS.", why: "Custom CSS is an explicit part of the Garage boundary." },
        ],
      },
    ],
  },
};
const garageHtml = renderGaragePage(garageFixture);
assert.match(garageHtml, /id="luq-data"/, "Garage scaffold omitted quiz data");
assert.match(garageHtml, /<script type="island" src="\/quiz\.js" data-near="#luq"><\/script>/, "Garage scaffold omitted quiz runtime");
assert.match(garageHtml, /id="luq"/, "Garage scaffold omitted quiz mount");
assert.match(garageHtml, /id="axp-desktop"/, "Garage scaffold omitted static desktop shell");
assert.match(garageHtml, /id="axp-taskbar"/, "Garage scaffold omitted static taskbar shell");
const garageCss = garageHtml.match(/<style>([\s\S]*?)<\/style>/)?.[1];
assert.ok(garageCss, "Garage scaffold omitted inline CSS");
// Parsed by the SAME engine and the same tolerated-warning family the build
// uses, so a scaffold cannot pass here and fail step 7b. This used to be
// esbuild's CSS loader, which disagrees with Lightning in both directions.
parseCss("garage scaffold inline <style>", garageCss);
assert.equal((garageHtml.match(/<link rel="stylesheet" href="\/prose\.css">/g) || []).length, 1, "Garage scaffold omitted the prose kit (/prose.css)");
assert.match(garageHtml, /<main id="main" class="content prose">/, "Garage scaffold omitted the prose class on its content");
assert.doesNotMatch(garageCss, /(^|[}\s])\*\s*\{\s*box-sizing|(^|[}\s])body\s*\{/, "Garage scaffold re-inlined page defaults that luna.css and prose.css own");

// Every windowed Garage page shares the prose kit and the page defaults rather
// than pasting them. vt-b and vt-check are windowless view-transition fixtures.
for (const file of (await readdir(join(ROOT, "src/pages/garage"))).filter((f) => f.endsWith(".html") && !f.startsWith("vt-"))) {
  const page = await readFile(join(ROOT, "src/pages/garage", file), "utf8");
  assert.equal(
    (page.match(/<link rel="stylesheet" href="\/prose\.css">/g) || []).length,
    1,
    `src/pages/garage/${file}: link /prose.css before the page's <style>`,
  );
  const inline = page.match(/<style>([\s\S]*?)<\/style>/)?.[1] ?? "";
  assert.doesNotMatch(
    inline,
    /(^|[}\s])\*\s*\{\s*box-sizing|(^|[}\s])body\s*\{/,
    `src/pages/garage/${file}: page defaults belong to luna.css and prose.css, not the page`,
  );
}

// The same holds outside Garage: every page that links luna.css render-blocking
// gets border-box sizing and the window measure from it, so none restates them.
// The homepage is the exception: it loads luna.css non-blocking, so it keeps its
// own copy for first paint.
const restatesDefaults = /(^|[}\s])\*\s*\{\s*box-sizing|\.window\s*\{[^}]*[{;\s]max-width:\s*var\(--axp-maxw\)/;
const pageFiles = (await readdir(join(ROOT, "src/pages"), { recursive: true })).filter(
  (f) => f.endsWith(".html") && f !== "index.html" && !f.startsWith("garage/vt-"),
);
for (const file of pageFiles) {
  const page = await readFile(join(ROOT, "src/pages", file), "utf8");
  const inline = [...page.matchAll(/<style>([\s\S]*?)<\/style>/g)].map((m) => m[1]).join("\n");
  assert.doesNotMatch(inline, restatesDefaults, `src/pages/${file}: border-box sizing and the .window max-width come from luna.css`);
}
// A page's :root must not redeclare a luna.css token. luna.css links after the
// page's <style>, so the page's value silently loses: /access once set --gold to
// amber and rendered its "partial" rows in luna's yellow. Page-only colors get
// page-only names. The homepage is exempt for the same first-paint reason.
const lunaTokens = new Set([...(await readFile(join(ROOT, "src/styles/luna.css"), "utf8")).matchAll(/(--[a-z0-9-]+)\s*:/g)].map((m) => m[1]));
for (const file of pageFiles) {
  const page = await readFile(join(ROOT, "src/pages", file), "utf8");
  const inline = [...page.matchAll(/<style>([\s\S]*?)<\/style>/g)].map((m) => m[1]).join("\n");
  const shadowed = [...inline.matchAll(/:root\s*\{([^}]*)\}/g)]
    .flatMap((m) => [...m[1].matchAll(/(--[a-z0-9-]+)\s*:/g)].map((d) => d[1]))
    .filter((t) => lunaTokens.has(t));
  assert.deepEqual(shadowed, [], `src/pages/${file}: :root redeclares luna.css tokens; use luna's or give the page color its own name`);
}
// A footnote's text lives in 3 places (marker href, <li> id, <li> body), and
// a mismatch fails silently: the hover bubble shows stale text and the click
// goes nowhere. tools/lib/footnotes.ts has the shape.
for (const file of pageFiles) {
  const page = await readFile(join(ROOT, "src/pages", file), "utf8");
  assert.deepEqual(footnoteProblems(page), [], `src/pages/${file}: footnotes out of step`);
}
assert.doesNotMatch(await readFile(join(ROOT, "src/styles/lwe-base.css"), "utf8"), restatesDefaults, "lwe-base.css restates page defaults luna.css owns");

// No em dash in any page's prose (gotcha 32), in the static pages and in every
// document the Worker renders. tools/lib/prose-dashes.ts says what counts as
// prose and why a value placeholder does not.
const dashProblems: string[] = [];
const reportDashes = (doc: string, found: ProseDash[]) => {
  for (const d of found) dashProblems.push(`${doc} (${d.where}): ${d.context}`);
};
for (const file of (await readdir(join(ROOT, "src/pages"), { recursive: true })).filter((f) => f.endsWith(".html")).sort()) {
  reportDashes(`src/pages/${file}`, proseDashes(await readFile(join(ROOT, "src/pages", file), "utf8")));
}
// The Worker's documents, rendered in this process with no bindings, so each
// data-backed one answers its fallback (the /reading empty state is one). Each
// island fragment is rendered beside its shell, since the shell bakes none of
// its text. A page in site-manifest.json with no file in src/pages must have a
// row here or in NOT_DOCUMENTS, so a new Worker page cannot skip the check.
{
  const worker = (m: string) => import(join(ROOT, "src/worker", m));
  const serendipity = () => import(join(ROOT, "serendipity/serendipity.ts"));
  // The posts and their text, from where the build copies them into /writing.
  const content = {
    async fetch(input: RequestInfo) {
      const file = Bun.file(join(ROOT, "src/content", new URL(new Request(input).url).pathname));
      return (await file.exists()) ? new Response(file) : new Response("not found", { status: 404 });
    },
  };
  // Workers Cache, as a cache that never hits: cachedRender then renders, which
  // is the path under test. Bun has no `caches`.
  const miss = { match: async () => undefined, put: async () => {} };
  (globalThis as { caches?: unknown }).caches ??= { default: miss, open: async () => miss };
  // No network either: /garage/dyno/pulls.html read GitHub and /agent-ready read
  // DNS over HTTPS on every run until 2026-12-26, so this check waited on both
  // hosts and read different text when one was down.
  (globalThis as { fetch: unknown }).fetch = async () => {
    throw new TypeError("pages:check renders offline");
  };
  const env = { ASSETS: content };
  const ctx = { waitUntil() {}, passThroughOnException() {} };
  const get = (path: string) => new Request(`https://aadhar.sh${path}`, { headers: { "accept": "text/html", "sec-fetch-dest": "document" } });
  const checkpoints = { points: JSON.parse(await readFile(join(ROOT, "src/worker/checkpoints.json"), "utf8")), state: "ok" };
  const posts: { slug: string }[] = JSON.parse(await readFile(join(ROOT, "src/content/writing/posts.json"), "utf8"));
  const calVars = configVars(await siteConfig());
  const WORKER_DOCUMENTS: Record<string, () => Promise<Response>> = {
    "/photos": async () => (await worker("photos.ts")).handlePhotos(get("/photos"), env, ctx),
    "/whoareyou": async () => (await worker("whoareyou.ts")).renderWhoareyouPage(),
    "/whoareyou/values.html": async () => (await worker("whoareyou.ts")).handleWhoareyouValues(get("/whoareyou/values.html"), env, ctx),
    "/security": async () => (await worker("security.ts")).renderSecurityCenter(),
    "/updates": async () => (await worker("updates.ts")).renderWindowsUpdate(checkpoints),
    "/restore": async () => (await worker("updates.ts")).renderSystemRestore(checkpoints),
    "/around": async () => (await worker("around.ts")).renderAroundPage(),
    "/around/snapshot.html": async () => (await worker("around.ts")).handleAroundSnapshot(get("/around/snapshot.html"), env, ctx),
    "/serendipity": async () => (await serendipity()).renderSerendipityPage(),
    "/serendipity/mcp-info": async () => (await serendipity()).renderMcpInfoPage(),
    "/coffee": async () => new Response((await import(join(ROOT, "cal/src/templates.ts"))).bookingPage({ ...calVars, BASE_PATH: "/coffee" })),
    "/writing": async () => (await worker("writing.ts")).renderWritingIndex(env),
    "/writing/no-such-note": async () => (await worker("writing.ts")).renderWritingPost("no-such-note", env),
    "/reading": async () => (await worker("reading.ts")).renderReadingPage(),
    "/reading/list.html": async () => (await worker("reading.ts")).handleReadingList(get("/reading/list.html"), env, ctx),
    "/lens": async () => (await worker("lens.ts")).renderLensShell(),
    "/garage/dyno": async () => (await worker("dyno.ts")).renderDynoPage(),
    "/garage/dyno/pulls.html": async () => (await worker("dyno.ts")).handleDynoPulls(get("/garage/dyno/pulls.html"), env, ctx),
    "/bot": async () => (await worker("bot.ts")).renderBotPage(),
    "/about": async () => (await worker("trust.ts")).renderAboutPage(),
    "/now": async () => (await worker("trust.ts")).renderNowPage(),
    "/contact": async () => (await worker("trust.ts")).renderContactPage(),
    "/privacy": async () => (await worker("trust.ts")).renderPrivacyPage(),
    "/developers": async () => (await worker("trust.ts")).renderDevelopersPage(),
    "/inbox": async () => (await worker("inbox.ts")).renderInboxPage(),
    "/inbox/mail.html": async () => (await worker("inbox.ts")).handleInboxMail(get("/inbox/mail.html"), env, ctx),
    "/search": async () => (await worker("search.ts")).renderSearchPage(),
    "/lens/census": async () => (await worker("census.ts")).renderCensusPage(),
    "/lens/census/table.html": async () => (await worker("census.ts")).handleCensusTable(get("/lens/census/table.html"), env),
    "/ledger": async () => (await worker("ledger.ts")).renderLedgerPage(),
    "/ledger/lines.html": async () => (await worker("ledger.ts")).handleLedgerLines(get("/ledger/lines.html"), env, ctx),
    "/guestbook": async () => (await worker("guestbook.ts")).renderGuestbookPage(),
    "/guestbook/entries.html": async () => (await worker("guestbook.ts")).handleGuestbookEntries(get("/guestbook/entries.html"), env),
    "/run": async () => (await worker("run.ts")).renderRun(),
  };
  for (const { slug } of posts) WORKER_DOCUMENTS[`/writing/${slug}`] = async () => (await worker("writing.ts")).renderWritingPost(slug, env);
  // The terminal tools put their whole page in one <pre class="tool-out">,
  // which proseDashes skips as code, so each is read twice: the document for
  // its <head>, and its .txt twin for the frame a reader sees.
  const TOOLS = ["finger", "radar", "dict", "cache", "encode", "agent-ready"];
  for (const tool of TOOLS) WORKER_DOCUMENTS[`/${tool}`] = async () => (await worker("terminal.ts")).handleTool(get(`/${tool}`), env, ctx);
  const NOT_DOCUMENTS: Record<string, string> = {
    "/rn": "a browser gets a 302 to the Spotify playlist; the page has no text of its own",
  };
  const manifestPages = readManifest().surfaces.map((s) => s.path);
  const pageFile = (path: string) => [`${path}.html`, `${path}/index.html`].some((f) => existsSync(join(ROOT, "src/pages", f)));
  const unchecked = manifestPages.filter((p) => p !== "/" && !pageFile(p) && !(p in WORKER_DOCUMENTS) && !(p in NOT_DOCUMENTS));
  assert.deepEqual(unchecked, [], `site-manifest.json pages with no file in src/pages and no row in WORKER_DOCUMENTS: ${unchecked.join(", ")}`);
  for (const [path, render] of Object.entries(WORKER_DOCUMENTS)) {
    const html = await (await render()).text();
    assert.ok(html.length > 0, `${path}: the renderer returned an empty body`);
    reportDashes(path, proseDashes(html));
  }
  for (const tool of TOOLS) {
    const frame = await (await (await worker("terminal.ts")).handleTool(get(`/${tool}.txt`), env, ctx)).text();
    // A frame's line ends are edges, the way an element's are in a document.
    reportDashes(`/${tool}.txt`, dashesInText(frame.replaceAll("\n", "\u0001"), "frame"));
  }
}
assert.equal(
  dashProblems.length,
  0,
  `page prose contains ${dashProblems.length} em dashes (gotcha 32); use a colon, comma, period or parentheses:\n  ${dashProblems.join("\n  ")}`,
);

const invalidUnderstanding = JSON.parse(JSON.stringify(garageFixture.understanding));
invalidUnderstanding.questions[0].options[1].ok = true;
assert.throws(
  () => validateUnderstanding(invalidUnderstanding, "negative-understanding-fixture"),
  /exactly one option/,
  "the contract must reject multiple correct options",
);

await checkPublishedPages("lwe");
await checkPublishedPages("garage", new Set(["vt-b.html", "vt-check.html"]));
console.log("page contracts ok: generated LWE + Garage scaffolds and published explainer wiring");
