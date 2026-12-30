// ── claims: every present-tense claim carries a verified date ─────────────────
//
// A page or a comment that says "currently" is true on a date it doesn't name.
// src/worker/claims.json gives each one a record, and the page's hover shows
// the date (src/worker/claims.ts). This holds the tree to the registry in both
// directions, and fails once a hand measurement is older than
// MEASURED_MAX_AGE_DAYS: from that day the claim has to be re-checked, moved
// onto a contract test, or reworded so it stops claiming.
import { assert, readFileSync, test } from "../../../tools/tests/contract-shared.ts";
import { fileURLToPath } from "node:url";
import { claimFiles, scanHtml, scanTree } from "../../../tools/lib/claims-scan.ts";
import { CLAIMS, claimTitle, expiresOn, MEASURED_MAX_AGE_DAYS, REGISTRY } from "../claims.ts";
import { renderBotPage } from "../bot.ts";
import { renderNowPage } from "../trust.ts";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const genericMatch = (g: { file: string; text: string }, file: string, context: string) =>
  g.file === file && context.toLowerCase().includes(g.text.toLowerCase());
const isGeneric = (file: string, context: string) => REGISTRY.generic.some((g) => genericMatch(g, file, context));
const tree = scanTree(ROOT, isGeneric);
// /bot and /now render from templates in code, so their copy is read as served. The
// render waits for a test, because workerd refuses to read a Response body at
// module scope and this file also runs in test:workerd.
let scanned: Promise<{ hits: typeof tree.hits; marks: typeof tree.marks }> | undefined;
const scan = () =>
  (scanned ??= Promise.all([renderBotPage().then((r) => r.text()), renderNowPage().then((r) => r.text())]).then(([botHtml, nowHtml]) => {
    const served = [scanHtml("src/worker/bot.ts (rendered /bot)", botHtml), scanHtml("src/worker/trust.ts (rendered /now)", nowHtml)];
    return { hits: [...tree.hits, ...served.flatMap((s) => s.hits)], marks: [...tree.marks, ...served.flatMap((s) => s.marks)] };
  }));
const where = (h: { file: string; line: number }) => `${h.file}:${h.line}`;

test("the scan reads pages, Markdown and code", async () => {
  const { hits } = await scan();
  const files = claimFiles(ROOT);
  // Floors set 2026-11-30, when the scan read 46 pages.
  assert.ok(files.html.length > 40, `read ${files.html.length} pages`);
  assert.ok(files.md.length > 10, `read ${files.md.length} Markdown files`);
  assert.ok(files.ts.length > 100, `read ${files.ts.length} code files`);
  assert.ok(hits.length > 40, `found ${hits.length} claim words; the scanner is reading the wrong place`);
});

test("every claim word is marked by a record or listed as generic", async () => {
  const { hits } = await scan();
  const open = hits.filter((h) => !h.marked && !isGeneric(h.file, h.context));
  const lines = open.map((h) => `  ${where(h)}: "${h.word}" in "${h.context}"`);
  assert.equal(
    open.length,
    0,
    `${open.length} unmarked claim(s). Give each a record in src/worker/claims.json and mark it ` +
      `(claimSpan on a page, \`claim: <id>\` in Markdown or a comment), list it under generic, or reword it:\n${lines.join("\n")}`,
  );
});

test("every mark names a record, and a page mark carries the record's title", async () => {
  const { marks } = await scan();
  assert.ok(marks.some((m) => m.title !== null) && marks.some((m) => m.title === null), "expected both page spans and claim: tags");
  for (const m of marks) {
    const c = CLAIMS.get(m.id);
    assert.ok(c, `${where(m)}: claim "${m.id}" is not in src/worker/claims.json`);
    if (m.title !== null) assert.equal(m.title, claimTitle(c), `${where(m)}: ${m.id}'s title drifted from its record; rebuild the span with claimSpan`);
  }
});

test("every record is marked somewhere, and every generic entry still matches", async () => {
  const { hits, marks } = await scan();
  const used = new Set(marks.map((m) => m.id));
  for (const c of REGISTRY.claims) assert.ok(used.has(c.id), `${c.id} is in claims.json but marks nothing`);
  for (const g of REGISTRY.generic) {
    const matches = hits.some((h) => genericMatch(g, h.file, h.context));
    assert.ok(matches, `generic entry ${g.file} "${g.text}" matches no claim word; delete it`);
  }
});

test(`no measured record is older than ${MEASURED_MAX_AGE_DAYS} days`, () => {
  const today = new Date().toISOString().slice(0, 10);
  assert.equal(expiresOn("2026-01-01"), "2026-06-30");
  for (const c of REGISTRY.claims) {
    const check = c.check;
    if (check.kind !== "measured") continue;
    assert.ok(check.on <= today, `${c.id}: verified ${check.on}, which is after today (${today})`);
    assert.ok(
      expiresOn(check.on) > today,
      `${c.id}: verified ${check.on}, expired ${expiresOn(check.on)}. Re-check it and update check.on, move it onto a contract test, or reword the claim`,
    );
  }
});

test("every test-kind record has its case in contract-claims-hold, and every case its record", () => {
  const source = readFileSync(new URL("../../../tools/tests/contract-claims-hold.test.ts", import.meta.url), "utf8");
  const cases = new Set([...source.matchAll(/^test\("claim ([a-z0-9-]+)"/gm)].map((m) => m[1]));
  const tested = REGISTRY.claims.filter((c) => c.check.kind === "test").map((c) => c.id);
  assert.ok(tested.length > 0, "no test-kind records");
  for (const id of tested) assert.ok(cases.has(id), `${id} is a test-kind claim with no test("claim ${id}") in contract-claims-hold`);
  for (const id of cases) assert.equal(CLAIMS.get(id)?.check.kind, "test", `contract-claims-hold tests "${id}", which is not a test-kind record`);
});
