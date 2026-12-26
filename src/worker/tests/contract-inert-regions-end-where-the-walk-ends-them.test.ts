// ── an inert region ends where a plain walk of its open elements ends it ─────
// lib/inert-html.ts decides where a <template>, <svg> or <math> ends, and linksTo
// credits only the links outside one, so a region that ends early credits a
// forgery. Until 2026-12-26 each end tag walked down the open elements, and each
// region reread the page before it: 64 KB of "<svg></q></svg>" took 1.1 s in
// Node 26. Lookups replaced both. The reference below keeps the walk, for pages
// made of plain tags, and the two have to agree on every page.
import { assert, test } from "../../../tools/tests/contract-shared.ts";
import { rng } from "../../../tools/lib/sim-world.ts";
import { documentContent, linksTo } from "../webmention.ts";

const target = "https://aadhar.sh/writing/in-flux";
const source = "https://mari.example/notes/post";
const link = `<a href="${target}">x</a>`;

// None of these names is raw text or breaks out of svg, so only the open
// elements decide. <section> and <template> are HTML's special elements here,
// and <desc> and <mi> are where svg and math go back to HTML. In <x<svg> the
// region cuts the name x<svg to x.
const OPENS = [
  "svg",
  "svg",
  "svg",
  "math",
  "template",
  "template",
  "g",
  "g",
  "x",
  "x",
  "q",
  "section",
  "desc",
  "desc",
  "mi",
  "mi",
  "annotation-xml",
  "x<svg",
  "q<template",
];
const CLOSES = ["svg", "svg", "math", "template", "template", "g", "g", "x", "x", "q", "section", "desc", "mi", "annotation-xml", "nothing"];

type Open = { name: string; ns: "html" | "svg" | "math" };
const html = (node: Open) => node.ns === "html";
const holdsHtml = ({ name, ns }: Open) => (ns === "svg" && name === "desc") || (ns === "math" && name === "mi");
const stops = (node: Open) => (html(node) ? ["section", "template"].includes(node.name) : holdsHtml(node) || node.name === "annotation-xml");

// The tag that closes stack[0], as an index into `tags`, or -1.
function closeByWalk(tags: string[], root: number, name: Open["name"], before: string) {
  const stack: Open[] = [{ name, ns: name === "svg" || name === "math" ? name : "html" }];
  const opened = new Set([...before.matchAll(/<([a-z][^\s/>]*)/g)].map((m) => m[1]));
  for (let i = root + 1; i < tags.length; i++) {
    const top = stack[stack.length - 1];
    const tag = tags[i].replace(/[</>]*/, "").slice(0, -1);
    if (!tags[i].startsWith("</")) {
      const asHtml = html(top) || holdsHtml(top) || (top.name === "annotation-xml" && top.ns === "math" && tag === "svg");
      if (asHtml) stack.push({ name: tag, ns: tag === "svg" || tag === "math" ? tag : "html" });
      else stack.push({ name: tag, ns: top.ns });
      continue;
    }
    let k = stack.length - 1;
    if (!html(top)) {
      while (k >= 0 && !html(stack[k]) && stack[k].name !== tag) k--;
      if (k === -1 && tag !== "template" && opened.has(tag)) return -1;
      if (k === -1) continue;
    }
    if (html(stack[k])) {
      k = stack.length - 1;
      while (k >= 0 && !(html(stack[k]) && stack[k].name === tag) && !stops(stack[k])) k--;
      if (k === -1 || !html(stack[k]) || stack[k].name !== tag) continue;
    }
    if (k === 0) return i;
    stack.length = k;
  }
  return -1;
}

function contentByWalk(tags: string[]) {
  let out = "";
  for (let i = 0; i < tags.length; i++) {
    const [, cut, root] = tags[i].match(/^(<[xq])?<(svg|math|template)>$/) ?? [];
    if (!root) {
      out += tags[i];
      continue;
    }
    out += `${cut ?? ""} `;
    i = closeByWalk(tags, i, root, tags.slice(0, i).join("") + (cut ?? ""));
    if (i === -1) return out;
  }
  return out;
}

test("a region of plain tags ends where the walk ends it", () => {
  const r = rng(0x1229);
  let closed = 0;
  let open = 0;
  for (let n = 0; n < 20_000; n++) {
    const tags = Array.from({ length: r.int(2, 24) }, () => (r.int(0, 1) ? `<${r.pick(OPENS)}>` : `</${r.pick(CLOSES)}>`));
    const want = contentByWalk([...tags, "</end>"]);
    if (want.endsWith("</end>")) closed++;
    else open++;
    assert.equal(documentContent(`${tags.join("")}</end>`), want, tags.join(""));
  }
  assert.ok(closed > 3000 && open > 3000, `${closed} pages closed every region and ${open} left one open, so one side barely ran`);
});

// What each rule means for a link. Every verdict is the one the walk gave at
// 1b9ef6157; a prototype of the lookup got the two <x<svg> pages wrong.
test("an end tag still finds the element the stack walk found", () => {
  const cases: [string, boolean, string][] = [
    [`<svg><g><g></g></svg>${link}`, true, "</svg> closes past an open <g>"],
    [`<svg><svg><g></svg></g>${link}</svg>`, false, "the first </svg> closes the inner svg"],
    [`<svg><svg></svg></svg></svg>${link}`, true, "the second </svg> finds the outer svg again"],
    [`<svg><desc><i></i></svg>${link}`, true, "with <i> closed, no HTML element hides the svg"],
    [`<svg><desc><i></svg>${link}`, false, "<i> is HTML, so </svg> follows the HTML rules"],
    [`<template><i><div></i></div></i></template>${link}`, true, "<div> stops </i> until it closes"],
    [`<template><svg><g></template>${link}`, true, "</template> closes past plain svg elements"],
    [`<template><svg><desc><b></template>${link}`, false, "<desc> stops </template>"],
    [`<template><template></template>${link}</template>`, false, "the first </template> closes the inner one"],
    [`<x<svg></x></svg>${link}`, false, "the svg cuts <x<svg to <x, which </x> may close"],
    [`<x<svg></svg><svg></x></svg>${link}`, true, "past that svg the name is x<svg, so </x> closes nothing"],
  ];
  for (const [html, want, why] of cases) assert.equal(linksTo(html, target, source), want, `${why}: ${html}`);
});

// CPU time, so a loaded runner that parks this process does not count against it.
// Each page took under 80 ms on 2026-12-26 and 5 to 39 s before it, in Bun.
const BUDGET_MS = 1000;
const HALF = 128 * 1024;
const fill = (unit: string, size = HALF) => unit.repeat(Math.floor(size / unit.length));
const HOSTILE: [string, string][] = [
  ["svg regions with an unmatched end tag", fill("<svg></q></svg>", 2 * HALF)],
  ["unmatched end tags under open svg elements", `<svg>${fill("<g>")}${fill("</x>")}`],
  ["end tags a special element stops", `<template><i><div>${fill("<b>")}${fill("</i>")}`],
];
for (const [label, page] of HOSTILE) {
  test(`a hostile page of ${label} is read inside the budget`, () => {
    const start = process.cpuUsage();
    assert.equal(linksTo(page, target, source), false);
    const { user, system } = process.cpuUsage(start);
    const ms = (user + system) / 1000;
    assert.ok(ms < BUDGET_MS, `${label} took ${ms.toFixed(0)} ms of CPU on ${page.length >> 10} KB`);
  });
}
