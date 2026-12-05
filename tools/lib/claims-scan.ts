// claims-scan.ts: every present-tense claim word in page copy and in code
// comments, and which record in src/worker/claims.json marks it.
//
// Pages mark a claim with claimSpan's markup (src/worker/claims.ts), so the
// word and its id sit together. Markdown and code have no span, so a block (a
// paragraph, or a run of comment lines) carries `claim: <id>` tags, and its
// unexplained hits take them in order. A hit that is a word for a state rather
// than a dated fact ("the route that is active", a live playlist) is matched
// against the registry's `generic` list by file and surrounding text instead.

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

// The words a reader takes as "true today". Pages get the wider set; code
// comments narrate history with "no longer" constantly, so they get the two
// that only ever mean the present.
export const PAGE_WORDS = /\b(currently|right\s+now|at\s+the\s+moment|no\s+longer)\b/gi;
export const COMMENT_WORDS = /\b(currently|right\s+now)\b/gi;
const TAG = /(?:\/\/|<!--)\s*claim: ([a-z0-9]+(?:-[a-z0-9]+)*)/g;
const COMMENT_LINE = /^\s*(\/\/|\/\*|\*)/;

export interface Hit {
  file: string;
  line: number;
  word: string;
  /** the surrounding text, tags and entities flattened, for messages and the generic list */
  context: string;
  /** the record id that marks it, or null */
  marked: string | null;
}
export interface Mark {
  file: string;
  line: number;
  id: string;
  /** the span's title for a page mark; null for a `claim:` tag */
  title: string | null;
}
export interface Scan {
  hits: Hit[];
  marks: Mark[];
}
export type IsGeneric = (file: string, context: string) => boolean;

const blank = (s: string) => s.replace(/[^\n]/g, " ");
const lineAt = (s: string, index: number) => s.slice(0, index).split("\n").length;
const unescape = (s: string) =>
  s
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");

/** One HTML document. Comments, scripts and styles are code, not copy. */
export function scanHtml(file: string, html: string): Scan {
  const copy = html
    .replace(/<!--[\s\S]*?-->/g, blank)
    .replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, blank)
    .replace(/&nbsp;/g, "      ");
  const marks: Mark[] = [];
  const markAt = new Map<number, string>();
  for (const m of copy.matchAll(/<span class="claim" data-claim="([^"]*)" title="([^"]*)">/g)) {
    marks.push({ file, line: lineAt(copy, m.index), id: m[1], title: unescape(m[2]) });
    markAt.set(m.index + m[0].length, m[1]);
  }
  const text = copy.replace(/<[^>]*>/g, blank);
  const hits: Hit[] = [];
  for (const m of text.matchAll(PAGE_WORDS)) {
    const context = unescape(text.slice(Math.max(0, m.index - 100), m.index + m[0].length + 100)).replace(/\s+/g, " ");
    hits.push({ file, line: lineAt(text, m.index), word: m[0], context, marked: markAt.get(m.index) ?? null });
  }
  return { hits, marks };
}

/** Markdown or code: blocks of lines, each block's tags shared by its hits. */
export function scanBlocks(file: string, source: string, kind: "md" | "ts", isGeneric: IsGeneric): Scan {
  const lines = source.split("\n");
  const inBlock = (l: string) => (kind === "md" ? l.trim() !== "" : COMMENT_LINE.test(l));
  const words = kind === "md" ? PAGE_WORDS : COMMENT_WORDS;
  const hits: Hit[] = [];
  const marks: Mark[] = [];
  let i = 0;
  while (i < lines.length) {
    if (!inBlock(lines[i])) {
      i++;
      continue;
    }
    const start = i;
    while (i < lines.length && inBlock(lines[i])) i++;
    const tags: string[] = [];
    const open: Hit[] = [];
    for (let n = start; n < i; n++) {
      for (const t of lines[n].matchAll(TAG)) {
        tags.push(t[1]);
        marks.push({ file, line: n + 1, id: t[1], title: null });
      }
      for (const w of lines[n].matchAll(words)) {
        const hit = { file, line: n + 1, word: w[0], context: lines[n].trim(), marked: null };
        hits.push(hit);
        if (!isGeneric(file, hit.context)) open.push(hit);
      }
    }
    open.forEach((hit, k) => (hit.marked = tags[k] ?? null));
  }
  return { hits, marks };
}

const walk = (root: string, dir: string, keep: (path: string) => boolean): string[] =>
  readdirSync(join(root, dir), { recursive: true })
    .map((p) => `${dir}/${String(p)}`)
    .filter(keep)
    .sort();

const isCode = (p: string) => p.endsWith(".ts") && !p.endsWith(".test.ts") && !p.includes("/tests/") && !p.includes("node_modules/");

/** The files the check reads, so a caller can assert it read some. */
export function claimFiles(root: string) {
  return {
    html: walk(root, "src/pages", (p) => p.endsWith(".html")),
    md: walk(root, "src/content", (p) => p.endsWith(".md")),
    ts: [...walk(root, "src/worker", isCode), ...walk(root, "tools", isCode), ...walk(root, "cal/src", isCode)],
  };
}

export function scanTree(root: string, isGeneric: IsGeneric): Scan {
  const files = claimFiles(root);
  const read = (f: string) => readFileSync(join(root, f), "utf8");
  const scans = [
    ...files.html.map((f) => scanHtml(f, read(f))),
    ...files.md.map((f) => scanBlocks(f, read(f), "md", isGeneric)),
    ...files.ts.map((f) => scanBlocks(f, read(f), "ts", isGeneric)),
  ];
  return { hits: scans.flatMap((s) => s.hits), marks: scans.flatMap((s) => s.marks) };
}
