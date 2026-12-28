// ── Accept negotiation agrees with a reference reading of RFC 9110 ──────────
// Until 2026-08-27 (4f5bfc5b) wantsMarkdown broke a q tie toward HTML, so
// `text/markdown, text/html, */*`, the header Claude Code, Copilot CLI and
// Microsoft Copilot send, got markup. The literal cases pinned that header and
// not the rule, so this generates headers and checks both negotiators against
// a second parser written from section 12.5.1 rather than from http.ts:
//
//   - a type counts only when named exactly, with q > 0; a wildcard never does
//   - its weight comes from the most specific matching range (the highest q
//     among equally specific ones)
//   - it wins against HTML (text/html or XHTML, whichever weighs more) on
//     higher q, and on a tie when it is listed before both
import { assert, test } from "../../../../tools/tests/contract-shared.ts";
import type { Rng } from "../../../../tools/lib/sim-world.ts";
import { rng } from "../../../../tools/lib/sim-world.ts";
import { wantsJson, wantsMarkdown } from "../http.ts";

const TYPES = ["text/markdown", "text/html", "application/xhtml+xml", "application/json", "text/*", "application/*", "*/*", "text/plain"];
const QS = ["", ";q=0", ";q=0.5", ";q=0.9", ";q=1", ";q=1.0", ";q=0.50", ";q=0.000", ";Q=0.8"];

interface Range {
  type: string;
  q: number;
}

// The reference parser: one entry per comma, parameters split on semicolons.
function parse(accept: string): Range[] {
  return accept
    .split(",")
    .map((entry) => entry.split(";").map((part) => part.trim().toLowerCase()))
    .filter(([media]) => media.includes("/"))
    .map(([media, ...params]) => {
      const weight = params.find((p) => p.startsWith("q="));
      return { type: media, q: weight === undefined ? 1 : Number(weight.slice(2)) };
    });
}

function specificity(range: string, type: string) {
  if (range === type) return 2;
  if (range === "*/*") return 0;
  if (range.endsWith("/*") && type.startsWith(range.slice(0, -1))) return 1;
  return -1;
}

function weight(ranges: Range[], type: string) {
  const ranked = ranges.map((r) => ({ q: r.q, rank: specificity(r.type, type) })).filter((r) => r.rank >= 0);
  const top = Math.max(-1, ...ranked.map((r) => r.rank));
  return Math.max(0, ...ranked.filter((r) => r.rank === top).map((r) => r.q));
}

function prefers(accept: string, type: string) {
  const ranges = parse(accept);
  const at = (t: string) => ranges.findIndex((r) => r.type === t);
  if (at(type) === -1) return false;
  const q = weight(ranges, type);
  if (q <= 0) return false;
  const html = Math.max(weight(ranges, "text/html"), weight(ranges, "application/xhtml+xml"));
  if (q !== html) return q > html;
  const htmlAt = [at("text/html"), at("application/xhtml+xml")].filter((i) => i !== -1);
  return htmlAt.every((i) => at(type) < i);
}

function header(r: Rng) {
  const entries: string[] = [];
  for (let k = r.int(1, 5); k > 0; k--) {
    const type = r.pick(TYPES);
    const media = r.int(0, 3) === 0 ? type.toUpperCase() : type;
    const charset = r.int(0, 4) === 0 ? r.pick([";charset=utf-8", " ; charset=utf-8"]) : "";
    entries.push(media + charset + r.pick(QS).replace(";", r.pick([";", " ;", "; "])));
  }
  return entries.join(r.pick([",", ", ", " , "]));
}

const ask = (accept: string) => new Request("https://aadhar.sh/", { headers: { accept } });

test("wantsMarkdown and wantsJson agree with the reference on generated headers", () => {
  const seed = 0x4f5bfc5b;
  const r = rng(seed);
  for (let n = 0; n < 6000; n++) {
    const accept = header(r);
    assert.equal(wantsMarkdown(ask(accept)), prefers(accept, "text/markdown"), `seed ${seed}, case ${n}: wantsMarkdown on ${JSON.stringify(accept)}`);
    assert.equal(wantsJson(ask(accept)), prefers(accept, "application/json"), `seed ${seed}, case ${n}: wantsJson on ${JSON.stringify(accept)}`);
  }
});

test("the header three agent clients send gets Markdown, and a browser's does not", () => {
  assert.equal(wantsMarkdown(ask("text/markdown, text/html, */*")), true);
  assert.equal(wantsMarkdown(ask("text/html, text/markdown, */*")), false);
  assert.equal(wantsMarkdown(ask("text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8")), false);
  assert.equal(wantsMarkdown(ask("text/markdown;q=0, */*")), false);
});
