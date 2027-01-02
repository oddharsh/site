// The Markdown lens: what a named agent client actually gets back.
//
// The tab exists because a conformance grade and a reach number answer different
// questions and disagree in practice. Three of the seven agents on the public
// matrix send an Accept header where Markdown and HTML both arrive at q=1, so an
// origin that ranks strictly by q-value passes every check on the list and still
// hands those three HTML. These tests pin the properties that make the replay
// trustworthy rather than the grades it happens to produce today.
import { readFile } from "node:fs/promises";
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  AGENT_ACCEPTS,
  BROWSER_ACCEPT,
  handleLensMarkdown,
  isMarkdown,
  markdownAlternate,
  probePlan,
  sharedStorable,
  variesOnAccept,
  varyEveryVariant,
} from "../lens-markdown.ts";
import type { ProbeRow } from "../lens-markdown.ts";
import { wantsMarkdown } from "../lib/http.ts";

const worker = await readFile(new URL("../lens-markdown.ts", import.meta.url), "utf8");
const island = await readFile(new URL("../../client/lens-markdown.ts", import.meta.url), "utf8");

test("the markdown lens reaches the network with nothing but the URL", async () => {
  // Same shape as the wire lens's guard, for the same reason: this route aims a
  // visitor-supplied URL at the public internet ten times, so the ONE thing a
  // caller may influence is which URL. A second params.get() is how a header,
  // a method, or a body would arrive.
  const reads = worker.match(/params\.get\(/g) || [];
  assert.equal(reads.length, 1, "exactly one caller-supplied parameter is read");
  assert.ok(worker.includes('params.get("url")'), "and it is the target URL");

  // The target is validated by the lens pipeline, which imports the shared guard
  // and calls it on every target before any cache read, budget or fetch.
  const pipeline = await readFile(new URL("../lens-pipeline.ts", import.meta.url), "utf8");
  assert.ok(worker.includes('from "./lens-pipeline.ts"'), "runs through the lens pipeline");
  assert.ok(pipeline.includes('from "./lib/public-fetch.ts"'), "which imports the shared SSRF guard");
  assert.ok(pipeline.includes("validateLensTarget("), "and calls it");
  // Never a local copy. Two allowlists pass review on the day they are written
  // and drift the week after.
  assert.ok(!/function\s+validateLensTarget/.test(worker), "does not redefine validateLensTarget");
  assert.ok(!/function\s+privateHostBlocked/.test(worker), "does not redefine privateHostBlocked");
});

test("Vary is matched as a token, so accept-encoding is not Accept", () => {
  // The substring trap. `Vary: accept-encoding` contains the letters of "accept"
  // and means something else entirely; reading it as a pass grades an origin
  // that varies only on compression as one that negotiates representations.
  assert.equal(variesOnAccept("Accept"), true);
  assert.equal(variesOnAccept("accept"), true);
  assert.equal(variesOnAccept("Accept-Encoding, Accept"), true);
  assert.equal(variesOnAccept("*"), true);

  assert.equal(variesOnAccept("accept-encoding"), false);
  assert.equal(variesOnAccept("accept-encoding, available-dictionary"), false);
  assert.equal(variesOnAccept("Accept-Language"), false);
  assert.equal(variesOnAccept(""), false);
  assert.equal(variesOnAccept(null), false);
});

test("text/x-markdown counts and text/html never does", () => {
  assert.equal(isMarkdown("text/markdown"), true);
  assert.equal(isMarkdown("text/markdown; charset=utf-8"), true);
  // OpenCode ranks this variant second, so an origin answering in it is serving
  // Markdown and must not be graded as refusing.
  assert.equal(isMarkdown("text/x-markdown"), true);
  assert.equal(isMarkdown("TEXT/MARKDOWN"), true);
  assert.equal(isMarkdown("text/html"), false);
  assert.equal(isMarkdown("text/plain"), false);
  assert.equal(isMarkdown(""), false);
});

test("the rel=alternate probe reads the header and the element", () => {
  // RFC 8288 in the header, and the HTML element saying the same thing. This is
  // the path a client that sends no Accept header follows, so an origin can be
  // perfectly reachable by a real client while failing every other check.
  const viaHeader = markdownAlternate('</index.md>; rel="alternate"; type="text/markdown"', "");
  assert.equal(viaHeader?.href, "/index.md");
  assert.equal(viaHeader?.where, "Link header");

  const viaTag = markdownAlternate("", '<link rel="alternate" type="text/markdown" href="/page.md">');
  assert.equal(viaTag?.href, "/page.md");
  assert.equal(viaTag?.where, "<link> element");

  // A Link header carrying several relations must not hand back the wrong one.
  const mixed = markdownAlternate('</style.css>; rel=preload; as=style, </p.md>; rel="alternate"; type="text/markdown"', "");
  assert.equal(mixed?.href, "/p.md");

  // An alternate that is not Markdown is not a Markdown alternate. Both halves
  // have to match or an RSS feed grades as a Markdown twin.
  assert.equal(markdownAlternate('</feed.xml>; rel="alternate"; type="application/rss+xml"', ""), null);
  assert.equal(markdownAlternate("", '<link rel="stylesheet" type="text/markdown" href="/x.md">'), null);
  assert.equal(markdownAlternate("", ""), null);
});

test("the replay plan dedupes by Accept string and admits a browser control", () => {
  const { probes, agentProbe } = probePlan();
  const accepts = probes.map((p) => p.accept);

  assert.equal(new Set(accepts).size, accepts.length, "no Accept string is fetched twice");
  // Three agents share one header, so seven agent rows cost five requests. Two
  // identical requests could not honestly return different answers.
  assert.equal(probes.length, 10, "ten distinct requests: five checks plus five distinct agent headers");
  assert.equal(agentProbe.size, AGENT_ACCEPTS.length, "every agent maps to a probe");

  // The control is what separates "this origin chose HTML for you" from "this
  // origin has no Markdown for anybody". Without it in the plan there is no
  // baseline and reach cannot honestly be scored.
  assert.ok(accepts.includes(BROWSER_ACCEPT), "a browser control is fetched");

  // The subrequest budget is the reason this is bounded at all: Workers Free
  // allows 50 per invocation and KV operations count toward it (gotcha 36).
  assert.ok(probes.length + 2 < 50, "the whole run plus its KV read and write stays under the cap");
});

test("the replay overlaps only two probes and preserves its evidence order", async () => {
  let active = 0;
  let peak = 0;
  const accepts: any[] = [];
  const env = {
    SELF_FETCH: async (request) => {
      active++;
      peak = Math.max(peak, active);
      accepts.push(request.headers.get("accept"));
      await new Promise((resolve) => {
        setTimeout(resolve, 5);
      });
      active--;
      return new Response("<h1>control</h1>", { headers: { "content-type": "text/html", vary: "Accept" } });
    },
  };
  const target = encodeURIComponent("https://aadhar.sh/garage/horizon");
  const response = await handleLensMarkdown(new Request(`https://aadhar.sh/lens/markdown?url=${target}`), env);
  const payload = await response.json();
  const planned = probePlan().probes;

  assert.equal(response.status, 200);
  assert.equal(accepts.length, planned.length, "every distinct probe still runs exactly once");
  assert.equal(new Set(accepts).size, planned.length, "no Accept string is duplicated");
  assert.equal(peak, 2, "one origin sees at most two simultaneous requests");
  assert.deepEqual(
    payload.responses.map((row) => row.id),
    planned.map((probe) => probe.id),
    "completion timing cannot reorder the evidence",
  );
});

test("the browser control is never scored as an agent", () => {
  // Displayed, never counted. Leaving a browser in the scored set would reward
  // exactly the origin that serves humans and refuses every machine, which is
  // the mistake the bot-views tier already had to correct once.
  for (const a of AGENT_ACCEPTS) {
    assert.notEqual(a.accept, BROWSER_ACCEPT, `${a.key} is not the control`);
    // Every row must actually prefer Markdown, or the table reports a finding
    // about our own list rather than about the origin.
    assert.match(a.accept, /text\/(x-)?markdown/, `${a.key} advertises Markdown`);
    assert.match(a.verified, /^\d{4}-\d{2}-\d{2}$/, `${a.key} carries an observation date`);
    assert.ok(a.label && a.vendor, `${a.key} names a client and a vendor`);
  }
  assert.equal(new Set(AGENT_ACCEPTS.map((a) => a.key)).size, AGENT_ACCEPTS.length, "keys are unique");
});

test("the tie header the tab exists for is in the table", () => {
  // The load-bearing row. If this string ever leaves the table the tab keeps
  // working and quietly stops covering the case that motivated it: Markdown and
  // HTML both at q=1, with nothing in the header to break the tie.
  const tied = AGENT_ACCEPTS.filter((a) => a.accept === "text/markdown, text/html, */*");
  assert.ok(tied.length >= 3, "at least three shipping clients send the tied header");
  assert.ok(
    tied.some((a) => a.key === "claude-code"),
    "Claude Code among them",
  );
});

test("this origin serves Markdown to every agent client the lens replays", () => {
  // The tab pointed at us, as a test. /lens/markdown replays these exact headers
  // against any origin; this asserts our own negotiator answers all of them, so
  // the two can never disagree without something here going red.
  //
  // It is the regression test for the tie rule. `wantsMarkdown` required Markdown
  // to STRICTLY outrank HTML until 2026-08-27, which meant the three clients
  // sending `text/markdown, text/html, */*` got HTML while this origin passed
  // every conformance check on the public list.
  const asks = (accept) => wantsMarkdown(new Request("https://aadhar.sh/garage/horizon", { headers: { accept } }));

  for (const a of AGENT_ACCEPTS) {
    assert.equal(asks(a.accept), true, `${a.label} asks for Markdown and must get it`);
  }
});

test("the tie rule does not widen to anyone who did not ask", () => {
  const asks = (accept) => wantsMarkdown(new Request("https://aadhar.sh/garage/horizon", { headers: { accept } }));

  // A browser. It never names text/markdown, so the guard stops it before any
  // of the ranking runs, and this is the row that must never flip.
  assert.equal(asks(BROWSER_ACCEPT), false, "a browser navigation still gets HTML");
  assert.equal(asks("text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,*/*;q=0.8"), false);
  assert.equal(asks("*/*"), false, "a bare wildcard is not a request for Markdown");
  assert.equal(asks(""), false);

  // Ranked BELOW html. Unchanged by the tie rule, because there is no tie.
  assert.equal(asks("text/html, text/markdown;q=0.5"), false);
  assert.equal(asks("text/html;q=1.0, text/markdown;q=0.5"), false);

  // An explicit refusal stays a refusal. This is the case the substring-matching
  // servers get wrong, and the reason the lens checks it separately.
  assert.equal(asks("text/html, text/markdown;q=0"), false);
  assert.equal(asks("text/markdown;q=0, text/html"), false);

  // Order decides only a TIE, and only among types named EXACTLY. A wildcard
  // expresses no preference between two named types, so it cannot break one.
  assert.equal(asks("text/markdown, text/html"), true, "markdown first wins the tie");
  assert.equal(asks("text/html, text/markdown"), false, "html first wins the tie");
  assert.equal(asks("text/markdown, */*"), true, "the only named type is the markdown one");
  // xhtml is ranked as html, so these two are a tie decided by order like any
  // other. Both directions are pinned because only one of them can be wrong.
  assert.equal(asks("text/markdown, application/xhtml+xml"), true, "markdown was first");
  assert.equal(asks("application/xhtml+xml, text/markdown"), false, "xhtml was first");
});

test("explicit Accept weights outrank matching wildcards, including refusals", () => {
  const cases: [string, boolean][] = [
    ["text/markdown;q=0, */*;q=1", false],
    ["text/markdown;q=0, text/*;q=1", false],
    ["*/*;q=1, text/markdown;q=0", false],
    ["text/markdown;q=0.2, text/html;q=0.8, */*;q=1", false],
    ["text/markdown;q=0.2, text/*;q=0.8", false],
    ["text/markdown;q=0.8, text/html;q=0.2, application/xhtml+xml;q=0, */*;q=1", true],
    ["text/markdown;q=0.8, text/*;q=0, */*;q=0.1", true],
  ];
  for (const [accept, expected] of cases) {
    const request = new Request("https://aadhar.sh/garage/horizon", { headers: { accept } });
    assert.equal(wantsMarkdown(request), expected, accept);
  }
});

test("the pane builds foreign strings as nodes, never as markup", () => {
  // Every content-type, status and byte count in the replay table came off a
  // stranger's server, and so did the Markdown sample. Same discipline the tools
  // and nlweb panes keep.
  assert.ok(!/\.innerHTML\s*=/.test(island), "the island never assigns innerHTML");
  assert.match(island, /import \{[^}]*\bmk\b[^}]*\} from "\.\/lens-kit\.js"/, "rows are built with the kit's mk()");
  // The sample is Markdown, which may carry an HTML block verbatim.
  assert.match(island, /sample\.textContent\s*=/, "the Markdown sample is set as text");
});

test("the kit's element builder puts a string in as text, never as markup", async () => {
  const { mk } = await import("../../client/lens-kit.ts");
  const made: { tag: string; className: string; inside: unknown[] }[] = [];
  const createElement = (tag: string) => {
    const node = { tag, className: "", inside: [] as unknown[], append: (...all: unknown[]) => void node.inside.push(...all) };
    made.push(node);
    return node;
  };
  const hostile = "<img src=x onerror=alert(1)>";
  const page = Object.getOwnPropertyDescriptor(globalThis, "document");
  Object.defineProperty(globalThis, "document", { configurable: true, value: { createElement } });
  try {
    mk("td", "lx-md-gets", mk("b", null, hostile), null, undefined, hostile);
  } finally {
    if (page) Object.defineProperty(globalThis, "document", page);
    else Reflect.deleteProperty(globalThis, "document");
  }
  // append() makes a text node of a string, so the markup never gets parsed
  assert.deepEqual(
    made.map(({ tag, className, inside }) => ({ tag, className, inside: inside.map((one) => (one === made[0] ? "the <b>" : one)) })),
    [
      { tag: "b", className: "", inside: [hostile] },
      { tag: "td", className: "lx-md-gets", inside: ["the <b>", hostile] },
    ],
  );
});

test("the pane makes exactly one request, and it is to our own route", () => {
  // The island must not reach a foreign origin from the visitor's browser: the
  // whole point is that the fetch happens from our edge, under an honest
  // identity, inside a budget. A second fetch here is how that gets bypassed.
  const fetches = island.match(/fetch\(/g) || [];
  assert.equal(fetches.length, 1, "one fetch");
  assert.ok(island.includes('fetch("/lens/markdown?url="'), "to our own route");
});

test("every lazily-loaded lens island has a cache rule in _headers", async () => {
  // Written because the comment that used to guard this failed three times. An
  // island with no rule inherits the platform default (max-age=0,
  // must-revalidate) and costs a silent 304 per load — nothing looks broken, so
  // nobody notices. lens-reader.js shipped that way, then lens-nlweb.js did too,
  // directly underneath a paragraph in that file describing the failure.
  //
  // The list is DERIVED from what lens.js actually loads rather than hand-kept,
  // because a hand-kept list goes stale in exactly the same silence.
  const lens = await readFile(new URL("../../client/lens.ts", import.meta.url), "utf8");
  const headers = await readFile(new URL("../../../public/_headers", import.meta.url), "utf8");

  const loaded = [...new Set([...lens.matchAll(/import\(["'`](\/lens-[a-z-]+\.js)["'`]\)/g)].map((m) => m[1]))];
  assert.ok(loaded.length >= 10, `expected the on-demand islands, found ${loaded.length}`);

  // Parsed into blocks rather than matched with a RegExp built from `path`.
  // Building one would need every metacharacter in the data escaped, and the
  // first cut escaped `.` while missing `\\` — CodeQL caught it. Nothing can
  // reach that construction here, since the capture above admits only
  // `[a-z-]`, but an assertion that is only safe because of a regex two lines
  // away is the kind that stops being safe when somebody widens the capture.
  // Parsing is also strictly stronger: it checks that the directive belongs to
  // THAT block rather than merely sitting on the next line.
  const rules = new Map();
  // Empty rather than null so the type is `string` throughout; both are falsy,
  // which is what the indented-line guard below actually tests.
  let block = "";
  for (const line of headers.split("\n")) {
    if (!line.trim() || line.trimStart().startsWith("#")) continue;
    if (/^\s/.test(line)) {
      if (block) rules.get(block).push(line.trim());
      continue;
    }
    block = line.trim();
    if (!rules.has(block)) rules.set(block, []);
  }

  for (const path of new Set(loaded)) {
    const directives = rules.get(path);
    assert.ok(directives, `${path} has no block in public/_headers`);
    assert.ok(
      directives.some((d) => d.toLowerCase().startsWith("cache-control:")),
      `${path} has a block in public/_headers but no Cache-Control rule`,
    );
  }
});

test("a shared cache may store what no-store and private do not forbid", () => {
  assert.equal(sharedStorable("public, max-age=0, s-maxage=86400"), true);
  assert.equal(sharedStorable(""), true, "no Cache-Control is still heuristically cacheable");
  assert.equal(sharedStorable(null), true);
  assert.equal(sharedStorable("no-store, must-revalidate"), false);
  assert.equal(sharedStorable("Private, max-age=60"), false);
  // no-cache permits storage (it only forces revalidation), so it is exposed.
  assert.equal(sharedStorable("no-cache"), true);
});

// One row per probe, in the [id, result] shape the handler passes. JSDoc is
// live in a .mjs file, and without it an array literal types as any[], not a tuple.

const raw = (id, result): ProbeRow => [id, result];

const row = (id, contentType, vary, cacheControl = "public, s-maxage=86400"): ProbeRow => [id, { ok: true, status: 200, contentType, vary, cacheControl }];

test("Vary is read off EVERY variant, not only the Markdown one", () => {
  // The shape this site served on 2026-09-22: Markdown names Accept, the
  // shared-cacheable HTML copy does not. The old single-response check passes it.
  const ours = [
    row("control", "text/html; charset=utf-8", "accept-encoding, available-dictionary"),
    row("markdown", "text/markdown; charset=utf-8", "accept", "no-store, must-revalidate"),
  ];
  const verdict = varyEveryVariant(ours);
  assert.equal(verdict.status, "fail");
  assert.match(verdict.detail, /text\/html for control/, "names the variant that leaks");
  assert.ok(!verdict.detail.includes("markdown for markdown"), "does not blame the variant that varies");

  assert.equal(varyEveryVariant([row("control", "text/html", "Accept-Encoding, Accept"), row("markdown", "text/markdown", "accept")]).status, "pass");

  // A bare Vary on a copy no shared cache may keep cannot reach anyone else.
  assert.equal(
    varyEveryVariant([row("control", "text/html", "accept-encoding", "private, max-age=60"), row("markdown", "text/markdown", "accept")]).status,
    "pass",
  );

  // One representation owes Vary nothing, however bare it is.
  assert.equal(varyEveryVariant([row("control", "text/html", ""), row("markdown", "text/html; charset=utf-8", "")]).status, "info");

  // Errors and non-2xx answers are not stored variants. A 406 carrying no Vary
  // must not turn a clean origin into a failing one.
  assert.equal(
    varyEveryVariant([
      row("control", "text/html", "accept"),
      row("markdown", "text/markdown", "accept"),
      raw("unservable", { ok: true, status: 406, contentType: "text/plain", vary: "", cacheControl: "" }),
      raw("q-zero", { ok: false, error: "timeout" }),
    ]).status,
    "pass",
  );
});

test("the handler grades a leaking HTML copy end to end", async () => {
  const env = {
    SELF_FETCH: async (request) => {
      const md = (request.headers.get("accept") || "").startsWith("text/markdown");
      return md
        ? new Response("# md", { headers: { "content-type": "text/markdown", vary: "accept", "cache-control": "no-store" } })
        : new Response("<h1>html</h1>", { headers: { "content-type": "text/html", vary: "accept-encoding", "cache-control": "public, s-maxage=86400" } });
    },
  };
  const target = encodeURIComponent("https://aadhar.sh/garage/horizon");
  const payload = await (await handleLensMarkdown(new Request(`https://aadhar.sh/lens/markdown?url=${target}`), env)).json();
  const byId = Object.fromEntries(payload.checks.map((c) => [c.id, c]));
  assert.equal(byId["varies-by-accept"].status, "pass", "the checklist's one-response read misses it");
  assert.equal(byId["vary-on-every-variant"].status, "fail", "and the every-variant read catches it");
  assert.equal(
    payload.responses.find((r) => r.id === "control").cacheControl,
    "public, s-maxage=86400",
    "the evidence carries the header the verdict rests on",
  );

  // The tab says in words which checks acceptmarkdown.com doesn't have, so a
  // check added here needs a word there.
  const { LensMarkdown } = await import("../../client/lens-markdown.ts");
  assert.equal(payload.checks.length, 4 + 3);
  assert.match(
    LensMarkdown.render(payload),
    /The four checks .* plus three it does not: <code>Vary<\/code> on every copy, an explicit <code>q=0<\/code> refusal, and the <code>rel=alternate<\/code> link/,
  );
});
