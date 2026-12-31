// ── CodeQL static guards: comment closers and DOM-record taint collapse ──────
// Two CodeQL classes surfaced repeatedly on main (alerts 160 and 162, gotchas
// 144 and 145), and CodeQL only runs after merge. Holding them in the contract
// suite catches both on the PR, before the alert is ever filed.
import { parse } from "acorn";
import type { AnyNode } from "acorn";
import { browserJavaScripts } from "../lib/browser-source.ts";
import { repoFiles } from "../lib/repo-files.ts";
import { ROOT, assert, readFile, test } from "./contract-shared.ts";

const DOM_PROPS = new Set(["textContent", "innerText", "dataset"]);
const HTML_SINKS = new Set(["innerHTML", "outerHTML"]);

function walkAst(node: unknown, visit: (n: AnyNode) => void) {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const item of node) walkAst(item, visit);
    return;
  }
  const rec = node as Record<string, unknown>;
  if (typeof rec.type === "string") visit(node as AnyNode);
  for (const [k, v] of Object.entries(rec)) {
    if (k === "loc" || k === "start" || k === "end") continue;
    if (v && typeof v === "object") walkAst(v, visit);
  }
}

function parseProgram(code: string, isModule: boolean) {
  const opts = { ecmaVersion: "latest" as const, locations: true, allowHashBang: true };
  try {
    return parse(code, { ...opts, sourceType: isModule ? "module" : "script" });
  } catch {
    return parse(code, { ...opts, sourceType: isModule ? "script" : "module" });
  }
}

function readsDomText(node: unknown): boolean {
  let found = false;
  walkAst(node, (n) => {
    if (found) return;
    if (n.type === "MemberExpression" && !n.computed && n.property.type === "Identifier" && DOM_PROPS.has(n.property.name)) {
      found = true;
    } else if (
      n.type === "CallExpression" &&
      n.callee.type === "MemberExpression" &&
      !n.callee.computed &&
      n.callee.property.type === "Identifier" &&
      n.callee.property.name === "getAttribute"
    ) {
      found = true;
    }
  });
  return found;
}

/** Inline classic/module <script> bodies inside an HTML file, with 1-based line offsets. */
function inlineScripts(html: string): { code: string; lineOffset: number }[] {
  // Blank HTML comments while preserving newlines so a `<script>` mentioned in a
  // comment isn't read as an element and reported line numbers stay exact.
  const withoutComments = html.replace(/<!--[\s\S]*?(?:-->|--!>)/g, (m) => m.replace(/[^\n]/g, " "));
  const out: { code: string; lineOffset: number }[] = [];
  for (const m of withoutComments.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script(?=[ \t\n\f\r/>])[^>]*>/gi)) {
    const attrs = m[1] ?? "";
    if (/\bsrc\s*=/i.test(attrs)) continue;
    const typeAttr = attrs.match(/\btype\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
    const kind = (typeAttr?.[1] ?? typeAttr?.[2] ?? typeAttr?.[3] ?? "").trim().toLowerCase();
    if (kind && kind !== "module" && kind !== "text/javascript" && kind !== "application/javascript") continue;
    const code = m[2] ?? "";
    if (!code.trim()) continue;
    const lineOffset = withoutComments.slice(0, m.index).split("\n").length - 1;
    out.push({ code, lineOffset });
  }
  return out;
}

/**
 * Find regexes in `code` that match an HTML comment end `-->` without also
 * accepting `--!>` (HTML5 comment-end-bang state, gotcha 144). Literal marker
 * regexes like `/<!-- axp:shell -->/` fail neither test probe and stay quiet.
 */
export function incompleteCommentRegexes(file: string, code: string, lineOffset = 0): string[] {
  const ast = parseProgram(code, !file.endsWith(".html"));
  const problems: string[] = [];
  const check = (pattern: string, flags: string, line: number) => {
    if (!pattern.includes("-->")) return;
    let re: RegExp;
    try {
      re = new RegExp(pattern, flags.replace(/[gy]/g, ""));
    } catch {
      return;
    }
    const missesCloser = re.test("-->") && !re.test("--!>");
    const missesComment = re.test("<!--x-->") && !re.test("<!--x--!>");
    if (missesCloser || missesComment) {
      problems.push(`${file}:${line + lineOffset}: regex /${pattern}/${flags} matches --> without --!> (gotcha 144)`);
    }
  };
  walkAst(ast, (n) => {
    if (n.type === "Literal" && "regex" in n && n.regex) {
      check(n.regex.pattern, n.regex.flags, n.loc?.start.line ?? 1);
    } else if (n.type === "NewExpression" && n.callee.type === "Identifier" && n.callee.name === "RegExp") {
      const [pat, fl] = n.arguments;
      if (pat?.type === "Literal" && typeof pat.value === "string") {
        const flags = fl?.type === "Literal" && typeof fl.value === "string" ? fl.value : "";
        check(pat.value, flags, n.loc?.start.line ?? 1);
      }
    }
  });
  return problems;
}

/**
 * Find computed property writes (`obj[key] = ...`) onto a DOM-populated record
 * object inside a script that writes `.innerHTML`/`.outerHTML` (gotcha 145).
 * Assigning through a computed key collapses static taint onto every field of
 * `obj`, including numeric coordinates that are never HTML-escaped.
 */
export function computedDomRecordWrites(file: string, code: string, lineOffset = 0): string[] {
  const ast = parseProgram(code, !file.endsWith(".html"));
  let writesHtml = false;
  const domRecords = new Set<string>();
  walkAst(ast, (n) => {
    if (
      n.type === "AssignmentExpression" &&
      n.left.type === "MemberExpression" &&
      !n.left.computed &&
      n.left.property.type === "Identifier" &&
      HTML_SINKS.has(n.left.property.name)
    ) {
      writesHtml = true;
    }
    if (n.type === "VariableDeclarator" && n.id.type === "Identifier" && n.init?.type === "ObjectExpression" && n.init.properties.length > 0) {
      if (readsDomText(n.init)) domRecords.add(n.id.name);
    }
  });
  if (!writesHtml || domRecords.size === 0) return [];
  const problems: string[] = [];
  walkAst(ast, (n) => {
    if (
      n.type === "AssignmentExpression" &&
      n.left.type === "MemberExpression" &&
      n.left.computed &&
      n.left.object.type === "Identifier" &&
      domRecords.has(n.left.object.name) &&
      n.left.property.type !== "Literal"
    ) {
      const line = (n.loc?.start.line ?? 1) + lineOffset;
      problems.push(
        `${file}:${line}: computed write ${n.left.object.name}[...] on a DOM-populated record collapses static taint onto every field (gotcha 145); assign named properties instead`,
      );
    }
  });
  return problems;
}

test("CONTROL: incomplete comment regexes are flagged while --!>-aware and literal marker regexes pass", () => {
  assert.equal(incompleteCommentRegexes("a.ts", "const r = /-->/g;").length, 1);
  assert.equal(incompleteCommentRegexes("a.ts", "const r = /<!--[\\s\\S]*?-->/g;").length, 1);
  assert.equal(incompleteCommentRegexes("a.ts", 'const r = new RegExp("<!--([\\\\s\\\\S]*?)-->", "g");').length, 1);
  assert.deepEqual(incompleteCommentRegexes("a.ts", "const r = /-->|--!>/g;"), []);
  assert.deepEqual(incompleteCommentRegexes("a.ts", "const r = /--!?>/g;"), []);
  assert.deepEqual(incompleteCommentRegexes("a.ts", "const r = /<!--[\\s\\S]*?(?:-->|--!>)/g;"), []);
  assert.deepEqual(incompleteCommentRegexes("a.ts", "const r = /<!-- axp:shell -->[\\s\\S]*?<!-- \\/axp:shell -->/g;"), []);
});

test("CONTROL: computed writes onto a DOM-populated record near innerHTML are flagged while named writes and dictionaries pass", () => {
  const bad = 'const n = { id: tr.dataset.id, why: c[5].textContent.trim() }; n[key] = n.why.slice(1); el.innerHTML = `<rect x="${n.x}"/>`;';
  assert.equal(computedDomRecordWrites("p.html", bad).length, 1);
  const fixed = 'const n = { id: tr.dataset.id, why: c[5].textContent.trim() }; n.bet = n.why.slice(1); el.innerHTML = `<rect x="${n.x}"/>`;';
  assert.deepEqual(computedDomRecordWrites("p.html", fixed), []);
  const dict = 'const labels = {}; labels[key] = btn.textContent.trim(); el.innerHTML = "";';
  assert.deepEqual(computedDomRecordWrites("p.html", dict), []);
});

test("every HTML comment regex under src/ closes --!> as well as --> (gotcha 144)", async () => {
  const files = repoFiles(["src/"]).filter(
    (f) => /\.(ts|js|mjs|html)$/.test(f) && !f.endsWith(".d.ts") && !f.startsWith("src/dict/") && !/\.test\.|\/tests?\//.test(f),
  );
  assert.ok(files.length >= 60, `only ${files.length} source files under src/; the walk stopped reaching the tree`);
  const tsMap = new Map<string, string>();
  const other = new Map<string, string>();
  for (const f of files) {
    const text = await readFile(new URL(f, ROOT), "utf8");
    if (f.endsWith(".ts")) tsMap.set(f, text);
    else other.set(f, text);
  }
  const erased = browserJavaScripts(tsMap);
  const problems: string[] = [];
  for (const [f, code] of erased) problems.push(...incompleteCommentRegexes(f, code));
  for (const [f, text] of other) {
    if (f.endsWith(".html")) {
      for (const s of inlineScripts(text)) problems.push(...incompleteCommentRegexes(f, s.code, s.lineOffset));
    } else {
      problems.push(...incompleteCommentRegexes(f, text));
    }
  }
  assert.deepEqual(problems, []);
});

test("no script under src/ writes a computed key onto a DOM-populated record before innerHTML (gotcha 145)", async () => {
  const files = repoFiles(["src/pages/", "src/client/"]).filter((f) => /\.(ts|js|html)$/.test(f) && !f.endsWith(".d.ts") && !/\.test\.|\/tests?\//.test(f));
  assert.ok(files.length >= 40, `only ${files.length} client/page files; the walk stopped reaching the tree`);
  const tsMap = new Map<string, string>();
  const other = new Map<string, string>();
  for (const f of files) {
    const text = await readFile(new URL(f, ROOT), "utf8");
    if (f.endsWith(".ts")) tsMap.set(f, text);
    else other.set(f, text);
  }
  const erased = browserJavaScripts(tsMap);
  const problems: string[] = [];
  for (const [f, code] of erased) problems.push(...computedDomRecordWrites(f, code));
  for (const [f, text] of other) {
    if (f.endsWith(".html")) {
      for (const s of inlineScripts(text)) problems.push(...computedDomRecordWrites(f, s.code, s.lineOffset));
    } else {
      problems.push(...computedDomRecordWrites(f, text));
    }
  }
  assert.deepEqual(problems, []);
});
