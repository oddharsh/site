// ── a comment edit keeps a minify pick fresh, and a code edit stales it ─────
//
// A pick is keyed on codeDigest, the program its source parses to
// (tools/lib/minify-picks.ts). The literal cases pin what counts as code: a
// comment line in an empty catch and a rewrapped expression don't; a changed
// token, a line break that moves a semicolon, and a comment an engine reads
// do. The differential below checks the claim behind the key on the build's
// own twins: an edit that keeps the digest keeps a site pipeline's bytes.
import { existsSync, readFileSync } from "node:fs";
import { tokenizer } from "acorn";
import { assert, test } from "./contract-shared.ts";
import { minifiedScripts, minifyInput } from "../lib/client-assets.ts";
import { codeDigest, freshness, SITE_PIPELINES } from "../lib/minify-picks.ts";
import type { Pick } from "../lib/minify-picks.ts";

const BASE = `function bump(count) {
  try {
    localStorage.setItem("count", String(count));
  } catch {}
  return count + 1;
}
bump(1);
`;

const versions = { oxc: "1", bun: "1", swc: "1", terser: "1", shave: "1" };
const pick: Pick = { pipeline: "oxc", code_sha256: codeDigest(BASE), engines: { oxc: "1" }, renames: [], module: false, brotli_oxc: 0, brotli_pick: 0 };
const kindOf = (source: string) => freshness(pick, source, versions, false).kind;

test("a comment or whitespace edit keeps a pick fresh", () => {
  assert.equal(kindOf(BASE), "fresh");
  assert.equal(
    kindOf(BASE.replace("} catch {}", "} catch {\n    // private mode refuses storage; the count stays in memory\n  }")),
    "fresh",
    "a comment line in an empty catch staled the pick",
  );
  assert.equal(kindOf(`/** Bumps the stored count. */\n${BASE}`), "fresh");
  assert.equal(kindOf(BASE.replace("return count + 1;", "return count +\n    1;")), "fresh");
  // amaro 2.0 leaves `;` where a top-level `import type` or `export interface`
  // was erased; an empty statement inside a statement list is a minifier no-op.
  assert.equal(kindOf(`;\n${BASE}`), "fresh", "a top-level erased semicolon staled the pick");
  assert.equal(kindOf(BASE.replace("return count + 1;", ";\n  return count + 1;")), "fresh", "a block-level erased semicolon staled the pick");
});

test("a code edit, a semicolon-moving line break, or a comment an engine reads stales it", () => {
  const stale = { kind: "stale", reason: "the code changed" };
  assert.deepEqual(freshness(pick, BASE.replace("count + 1", "count + 2"), versions, false), stale);
  // Load-bearing empty bodies and directive-breaking semicolons still count as code.
  assert.notEqual(codeDigest("if (a) {}"), codeDigest("if (a);"), "a load-bearing empty body must not collapse");
  assert.notEqual(codeDigest('"use strict";\nbump(1);'), codeDigest(';\n"use strict";\nbump(1);'), "a semicolon before a directive changes strictness");
  // ASI: `return` followed by a line break returns undefined.
  assert.deepEqual(freshness(pick, BASE.replace("return count", "return\n    count"), versions, false), stale);
  // All 5 site pipelines drop this call once it is marked pure (checked 2026-12-01).
  assert.deepEqual(freshness(pick, BASE.replace("bump(1);", "/* @__PURE__ */ bump(1);"), versions, false), stale, "a @__PURE__ annotation kept the pick fresh");
  assert.deepEqual(freshness(pick, `/*! MIT */\n${BASE}`, versions, false), stale);
  // A classic script's HTML comment would be a syntax error in a module, so it parses as a script.
  assert.deepEqual(freshness(pick, `<!-- legacy\n${BASE}`, versions, false), stale);
});

test("a pick made as a script is stale once its row becomes a module, and the reverse", () => {
  assert.deepEqual(freshness(pick, BASE, versions, true), { kind: "stale", reason: "picked as a script" });
  assert.deepEqual(freshness({ ...pick, module: true }, BASE, versions, false), { kind: "stale", reason: "picked as a module" });
  assert.equal(freshness({ ...pick, module: true }, BASE, versions, true).kind, "fresh");
});

const needs = typeof Bun === "undefined" ? "spokeshave's engines need Bun" : !existsSync(minifyInput("nav.js")) && "needs a build";

test("on every built twin, a seeded comment edit keeps the digest and its pipeline's bytes", { skip: needs }, async () => {
  const { runPipeline } = await import("spokeshave");
  // Template parts and the gaps beside them are string bytes, not gaps between tokens.
  const TEMPLATE = new Set(["template", "`", "${", "invalidTemplate"]);
  const COMMENTS = ["/* note */", "// note\n", "\n// a whole comment line\n", "/*\n  two lines\n*/"];
  let seed = 1;
  const next = (n: number) => ((seed = (Math.imul(seed, 1103515245) + 12345) >>> 0), seed % n);
  let edits = 0;
  for (const row of minifiedScripts()) {
    const source = readFileSync(minifyInput(row.file), "utf8");
    const gaps: { at: number; breaks: boolean }[] = [];
    let previous: { end: number; label: string } | null = null;
    try {
      for (const t of tokenizer(source, { ecmaVersion: "latest", sourceType: "module", allowHashBang: true })) {
        if (previous && !TEMPLATE.has(previous.label) && !TEMPLATE.has(t.type.label) && t.type.label !== "eof") {
          gaps.push({ at: previous.end, breaks: source.slice(previous.end, t.start).includes("\n") });
        }
        previous = { end: t.end, label: t.type.label };
      }
    } catch {
      continue; // a classic-only script; the module twins and the rest still run
    }
    const options = { filename: row.file, kind: row.module ? "module" : "script", toplevel: row.module } as const;
    // A comment holding a line break goes only where a break already is: the
    // grammar forbids one before `=>` or after `return`, so anywhere else it
    // makes a different program. Seed 1 put one before `=>` on 2026-12-19.
    const comment = COMMENTS[next(COMMENTS.length)];
    const eligible = comment.includes("\n") ? gaps.filter((gap) => gap.breaks) : gaps;
    assert.ok(eligible.length > 0, `${row.file}: no gap takes ${JSON.stringify(comment)}`);
    const { at } = eligible[next(eligible.length)];
    const edited = source.slice(0, at) + comment + source.slice(at);
    assert.equal(codeDigest(edited), codeDigest(source), `${row.file}: a comment at ${at} changed the digest`);
    // One pipeline a twin, in turn. The claim is about each engine, so every
    // engine meets several twins; all five on each took 11.8 s of CI CPU.
    const pipeline = SITE_PIPELINES[edits % SITE_PIPELINES.length];
    assert.equal(
      await runPipeline(pipeline, edited, options),
      await runPipeline(pipeline, source, options),
      `${row.file}: ${pipeline.join(">")} output moved on a comment at ${at}`,
    );
    edits++;
  }
  // Count what ran, so a tokenizer that refuses every twin can't pass on nothing.
  assert.ok(edits >= 20, `only ${edits} twins tokenized`);
});
