// Which minifier pipeline each client script ships with, decided once on a
// workstation and replayed by every build.
//
// spokeshave (github.com/oddharsh/spokeshave) runs oxc, SWC and terser, plus
// two chains of them, on a file and keeps the smallest brotli output that its
// effect-trace oracle says behaves like the source. On 2026-11-21 that was
// 2,040 B (1.55%) under oxc alone across the 27 scripts, and Chrome found the
// picks matched oxc on all 77 pages (tools/check-minify-diff.ts).
//
// The build does not run the portfolio itself, for two measured reasons. It is
// slow cold (26 s for pretext.lib.js alone), and CI and Workers Builds run with
// the build cache off. And until 2026-12-15 the oracle bounded each step at
// 500 ms of wall time, so a slower machine could reject a candidate a faster
// one accepted and mint different /a/ bytes from the same commit. A pick is a
// record of a decision, so it lives in config/minify-picks.json, keyed by the
// bytes it was made for.
//
// A pick is fresh while its code digest and the versions of the engines in
// its pipeline match. A stale pick ships oxc output (what the site shipped
// before spokeshave) and the build says so; `bun run minify:pick` re-picks.
//
// The code digest (codeDigest, below) hashes the program, so a comment or
// whitespace edit keeps a pick fresh. It hashed the raw source until
// 2026-12-01, when comments PR 1988 added to client scripts staled 12 picks
// and dropped renameable class names from 1,300 to 1,118, although all 5 site
// pipelines gave byte-identical output on every one of them.
//
// Bun is left out of the site's pipelines. It won one file by 5 B, and its
// output depends on the Bun pin, which the nightly bumper moves, so that pick
// would go stale every night.
//
// After the pipeline, spokeshave's compression-aware renamer renames bindings
// to whatever names brotli compresses best, and proves the result is the same
// program (alpha-equivalent). The search takes about 3 minutes across the 26
// own scripts, so a pick stores its result as a rename map and the build
// replays the map, re-checking equivalence as it does. On 2026-11-22 the
// renames took another 511 B off the 26 own scripts.
import { parse } from "acorn";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { EngineName, Pipeline } from "spokeshave";
import type { RenameMap } from "spokeshave/rename";
import { asRecord } from "../../src/worker/lib/parse.ts";

export const PICKS_PATH = "config/minify-picks.json";

export const SITE_PIPELINES: readonly Pipeline[] = [["oxc"], ["swc"], ["terser"], ["shave"], ["oxc", "terser"], ["swc", "oxc"]];

export type Pick = {
  pipeline: string;
  code_sha256: string;
  engines: Partial<Record<EngineName, string>>;
  // [binding ordinal, name] pairs applied to the pipeline's output. A renamed
  // pick also depends on terser, whose scope analysis numbers the bindings,
  // and on the renamer's own code, whose rules decide which bindings count:
  // adding pinAfter on 2026-11-22 shifted every ordinal after a pinned one.
  renames: RenameMap;
  // sha256 of spokeshave's src/rename.ts when the map was searched; set when
  // `renames` is not empty.
  renamer?: string;
  // Whether the portfolio ran it as an ES module (top level mangled, strict
  // parse). The same source minifies differently as a script, so a pick made
  // under the other kind is stale.
  module: boolean;
  // For the reader of the file; the build ignores them.
  brotli_oxc: number;
  brotli_pick: number;
};

export type Picks = Record<string, Pick>;

// On disk a rename map is one string: the names in ordinal order, split by
// spaces, with UNRENAMED for an ordinal the map skips. Stored as pairs, the
// formatter gave each one 4 lines, so 1,990 renames filled 7,960 of the
// file's 8,421 lines; it has 429 now (2026-12-19). A name is an identifier,
// so it can't be UNRENAMED or hold a space.
const UNRENAMED = "-";

type StoredPicks = Record<string, Omit<Pick, "renames"> & { renames: string }>;

export const encodeRenames = (map: RenameMap): string => {
  const names: string[] = [];
  for (const [ordinal, name] of map) {
    if (ordinal < names.length) throw new Error(`rename ordinals must increase, got ${ordinal} after ${names.length - 1}`);
    if (name === UNRENAMED || name === "" || name.includes(" ")) throw new Error(`rename ${ordinal} is not an identifier: ${JSON.stringify(name)}`);
    while (names.length < ordinal) names.push(UNRENAMED);
    names.push(name);
  }
  return names.join(" ");
};

export const decodeRenames = (text: string): RenameMap =>
  text === "" ? [] : text.split(" ").flatMap((name, ordinal): RenameMap => (name === UNRENAMED ? [] : [[ordinal, name]]));

export const readPicks = (path = PICKS_PATH): Picks => {
  if (!existsSync(path)) return {};
  const stored: StoredPicks = JSON.parse(readFileSync(path, "utf8"));
  return Object.fromEntries(Object.entries(stored).map(([file, pick]) => [file, { ...pick, renames: decodeRenames(pick.renames) }]));
};

// The text of PICKS_PATH, sorted by file so a re-pick's diff touches only the
// scripts it moved.
export const picksJson = (picks: Picks): string => {
  const stored: StoredPicks = Object.fromEntries(
    Object.entries(picks)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([file, pick]) => [file, { ...pick, renames: encodeRenames(pick.renames) }]),
  );
  return JSON.stringify(stored, null, 2) + "\n";
};

export const sourceDigest = (source: string): string => createHash("sha256").update(source).digest("hex");

// Comments an engine reads, kept in the digest: `#__PURE__`-style annotations
// (oxc, SWC and terser drop or inline calls by them), and `/*!` or `@license`
// ones in case an engine's options ever keep legal comments. Every site engine
// prints no comments (spokeshave's engines.ts), so the rest can't reach the
// output.
const READ_COMMENT = /^!|[@#]/;
const POSITION = new Set(["start", "end"]);
const LIST_NODES = new Set(["Program", "BlockStatement", "StaticBlock"]);

const isEmptyStatement = (node: unknown): boolean => asRecord(node)?.type === "EmptyStatement";

const program = (source: string, sourceType: "module" | "script") => {
  const comments: [number, string][] = [];
  let tokens = 0;
  const ast = parse(source, {
    ecmaVersion: "latest",
    sourceType,
    allowHashBang: true,
    // An engine can keep `(function () {})()`'s parens as a parse hint.
    preserveParens: true,
    // Skip `;` tokens so a semicolon amaro leaves for an erased type
    // declaration never shifts a later @__PURE__ / /*! comment's index.
    onToken: (token) => {
      if (token.type.label !== ";") tokens++;
    },
    // Placed by token index, which is what an engine attaches it by.
    onComment: (block, text) => {
      if (READ_COMMENT.test(text)) comments.push([tokens, block ? `/*${text}*/` : `//${text}`]);
    },
  });
  return { ast, comments };
};

// sha256 of the program a source parses to: acorn's tree without positions,
// with parens and each literal's raw text, plus the comments an engine reads.
// Line breaks reach it only where they change the parse (ASI after `return`),
// so wrapping a line or adding a comment line inside `catch {}` keeps it.
// EmptyStatement nodes inside statement lists (the `;` amaro 2.0 leaves when
// erasing a top-level `import type` or `export interface`) are dropped too,
// while load-bearing empty bodies (`if (x);`, `while (x);`) stay because they
// are direct properties rather than list entries, and a `;` before `"use
// strict"` still changes the directive field. Tried hashing tokens plus a
// line-break flag first: 12 of the 13 scripts PR 1988 edits still changed it,
// because a comment line inside an empty catch put a break before `}`. A
// seeded differential (2,413 comment, whitespace and one-token edits across
// all 27 scripts, 2026-12-01) found no edit that kept this digest and changed
// any of SITE_PIPELINES' output.
export const codeDigest = (source: string): string => {
  let parsed: ReturnType<typeof program>;
  try {
    parsed = program(source, "module");
  } catch {
    // A classic script can use HTML comments or `await` as a name; a module
    // can't, so parse it as what it is. The tree's sourceType keeps the two apart.
    parsed = program(source, "script");
  }
  // A literal's value is derived from its `raw`, and a bigint's or regex's
  // value doesn't serialize, so the tree keeps only `raw`.
  const tree = JSON.stringify(parsed, function (this: { type?: string }, key: string, value: unknown) {
    if (POSITION.has(key) || (key === "value" && "raw" in this)) return undefined;
    if (
      Array.isArray(value) &&
      ((key === "body" && this.type !== undefined && LIST_NODES.has(this.type)) || (key === "consequent" && this.type === "SwitchCase"))
    ) {
      return value.filter((item) => !isEmptyStatement(item));
    }
    return value;
  });
  return sourceDigest(tree);
};

// Every engine spokeshave names, so a new one fails typecheck here before a pick can name it.
const ENGINE_NAMES: Record<EngineName, true> = { oxc: true, bun: true, swc: true, terser: true, shave: true };
const isEngineName = (name: string): name is EngineName => Object.hasOwn(ENGINE_NAMES, name);

/** Reads a pipeline written as engine names joined by ">", the way picks store it. */
export const parsePipeline = (text: string): Pipeline =>
  text.split(">").map((name) => {
    if (!isEngineName(name)) throw new Error(`minify picks: pipeline ${JSON.stringify(text)} names ${JSON.stringify(name)}, which is not a spokeshave engine`);
    return name;
  });

export const pipelineOf = (pick: Pick): Pipeline => parsePipeline(pick.pipeline);

export const renamerDigest = (): string => sourceDigest(readFileSync(fileURLToPath(import.meta.resolve("spokeshave/rename")), "utf8"));

// The engine versions a pick's bytes depend on: the engines it runs, plus
// terser when it renames.
export const enginesFor = (pipeline: Pipeline, versions: Record<EngineName, string>, renames: RenameMap = []): Partial<Record<EngineName, string>> =>
  Object.fromEntries([...new Set<EngineName>([...pipeline, ...(renames.length ? (["terser"] as const) : [])])].map((name) => [name, versions[name]]));

// The renamer's options, shared by the search and the replay so the binding
// ordinals in a map mean the same thing to both. `--` pins a decremented
// variable's name: step 5c reads every `--name` token in the staged tree as a
// taken custom-property name (lib/mangle-custom-properties.ts), and renaming
// md-to-html.js's `--n` to `--e` shifted CSS names on 75 of 77 pages
// (measured 2026-11-22).
export const renameOptions = (module: boolean) => ({ module, toplevel: module, pinAfter: ["--"] });

// The custom-property-shaped tokens step 5c would see in a text.
export const dashTokens = (text: string): Set<string> => new Set(text.match(/--[a-z0-9][a-z0-9-]*/g) ?? []);

// The bytes a fresh pick ships: its pipeline, then its renames. applyRenames
// throws if the map no longer fits or the result is not the same program.
export const replayPick = async (pick: Pick, source: string, script: { filename: string; module: boolean }): Promise<string> => {
  const { runPipeline } = await import("spokeshave");
  const code = await runPipeline(pipelineOf(pick), source, { filename: script.filename, kind: script.module ? "module" : "script", toplevel: script.module });
  return renamePick(pick, code, script.module);
};

// replayPick's second half, for a caller that also wants the pipeline's output
// before the renames and shouldn't run the engines twice to get it.
export const renamePick = async (pick: Pick, code: string, module: boolean): Promise<string> => {
  if (!pick.renames?.length) return code;
  const { applyRenames } = await import("spokeshave/rename");
  return applyRenames(code, pick.renames, renameOptions(module));
};

export type Freshness = { kind: "fresh"; pick: Pick } | { kind: "stale"; reason: string };

export const freshness = (pick: Pick | undefined, source: string, versions: Record<EngineName, string>, module: boolean): Freshness => {
  if (pick === undefined) return { kind: "stale", reason: "no pick" };
  if (pick.module !== module) return { kind: "stale", reason: `picked as a ${pick.module ? "module" : "script"}` };
  if (pick.code_sha256 !== codeDigest(source)) return { kind: "stale", reason: "the code changed" };
  if (pick.renames?.length && pick.renamer !== renamerDigest()) return { kind: "stale", reason: "spokeshave's renamer changed" };
  for (const [name, version] of Object.entries(enginesFor(pipelineOf(pick), versions, pick.renames ?? []))) {
    if (!isEngineName(name)) throw new Error(`minify picks: enginesFor returned ${JSON.stringify(name)}, which is not a spokeshave engine`);
    if (pick.engines[name] !== version) return { kind: "stale", reason: `${name} is ${version}, picked on ${pick.engines[name]}` };
  }
  return { kind: "fresh", pick };
};

// Whether a run checked enough fresh picks to mean anything: at least one, and
// at least half of the scripts that have one. A PR that edits a few scripts
// leaves their picks stale and still passes; a toolchain bump that stales most
// of them fails. A fixed count of 20 stopped a 5-PR stack on 2026-11-30 at 19
// of 27 fresh, and would block every PR once the site has fewer than 21 picks.
export const enoughFresh = (checked: number, eligible: number): boolean => checked > 0 && checked >= Math.ceil(eligible / 2);
