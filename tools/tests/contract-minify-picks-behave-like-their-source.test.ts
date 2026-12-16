// ── each client script's minifier pick behaves like its readable source ─────
//
// config/minify-picks.json names the pipeline and renames each script ships
// with (tools/lib/minify-picks.ts). The build checks only that the renames are
// alpha-equivalent, so this is where the behavior check lives: replay every fresh pick on the build's
// type-erased source and run spokeshave's effect-trace oracle on the pair. The
// oracle runs both in node:vm with recording stubs for every global, fires
// every callback, and compares calls, writes, throws and leftover globals.
//
// It is the weaker of the two checks. On 2026-11-21 it caught 17% of seeded
// bugs, where the Chrome page differential (tools/check-minify-diff.ts, run by
// hand before a pick changes) caught 58%. It runs on every push because it
// costs about 2 s; the Chrome one takes about 15 minutes.
import { existsSync, readFileSync } from "node:fs";
import { assert, test } from "./contract-shared.ts";
import { minifiedScripts, minifyInput } from "../lib/client-assets.ts";
import { dashTokens, enoughFresh, freshness, readPicks, renamePick, replayPick } from "../lib/minify-picks.ts";
import type { Freshness } from "../lib/minify-picks.ts";

const needs = typeof Bun === "undefined" ? "spokeshave's engines need Bun" : !existsSync(minifyInput("nav.js")) && "needs a build";

test("every client script has a pick, and the picks name no other file", () => {
  const rows = minifiedScripts()
    .map((r) => r.file)
    .sort();
  assert.deepEqual(Object.keys(readPicks()).sort(), rows);
});

test("a run is enough when at least half its picks were fresh, and never when none were", () => {
  assert.equal(enoughFresh(14, 27), true);
  assert.equal(enoughFresh(13, 27), false);
  assert.equal(enoughFresh(14, 28), true);
  assert.equal(enoughFresh(13, 28), false);
  assert.equal(enoughFresh(1, 1), true);
  assert.equal(enoughFresh(0, 1), false);
  assert.equal(enoughFresh(0, 0), false);
});

type Script = ReturnType<typeof minifiedScripts>[number];

// One freshness per script, shared by its own test and the count below, so
// either can run alone.
const inputs = new Map<string, Promise<{ source: string; state: Freshness }>>();
const inputOf = (row: Script) => {
  const load = async () => {
    const { engineVersions } = await import("spokeshave");
    const source = readFileSync(minifyInput(row.file), "utf8");
    return { source, state: freshness(readPicks()[row.file], source, await engineVersions(), row.module) };
  };
  const known = inputs.get(row.file) ?? load();
  inputs.set(row.file, known);
  return known;
};

test("at least half the picks are fresh, so the checks below cover something", { skip: needs }, async () => {
  const rows = minifiedScripts();
  const stale: string[] = [];
  for (const row of rows) {
    const { state } = await inputOf(row);
    // The build shipped oxc for this one; minify:pick re-picks it.
    if (state.kind === "stale") stale.push(`${row.file} (${state.reason})`);
  }
  if (stale.length) console.log(`minify picks: stale, so not checked: ${stale.join(", ")}`);
  const fresh = rows.length - stale.length;
  assert.ok(enoughFresh(fresh, rows.length), `only ${fresh} of ${rows.length} picks were fresh enough to check`);
});

// A test per script, so the suite's 30 s limit bounds one script's check. As one
// test, all 27 shared it: about 8.5 s of CPU, which ran past 30 s of wall time
// in 18 of 18 runs on a Mac at loads of 150 to 411 (2026-12-15).
for (const row of minifiedScripts()) {
  test(`${row.file}'s fresh pick behaves like its source`, { skip: needs }, async () => {
    const { compare } = await import("spokeshave/oracle");
    const { source, state } = await inputOf(row);
    if (state.kind === "stale") return; // counted above
    const kind = row.module ? "module" : "script";
    const unrenamed = await replayPick({ ...state.pick, renames: [] }, source, { filename: row.file, module: row.module });
    // renamePick re-proves its renames alpha-equivalent; this checks the whole
    // shipped file against the readable source.
    const shipped = await renamePick(state.pick, unrenamed, row.module);
    const verdict = await compare({ code: source, kind }, { code: shipped, kind });
    assert.equal(verdict.kind, "same", `${row.file} (${state.pick.pipeline}): ${JSON.stringify(verdict)}`);
    // Renames must not mint a `--name` token, which step 5c would count as a
    // taken custom-property name and shift CSS names site-wide.
    assert.deepEqual([...dashTokens(shipped)].sort(), [...dashTokens(unrenamed)].sort(), `${row.file}: renames changed its --name tokens`);
  });
}

// The control: nav.js's guard flag flipped in its shipped bytes must read as
// a different program, or the oracle above is not looking. A stale nav.js
// pick ships oxc with no renames, so the control plants into that instead;
// replaying a stale rename map throws before anything is planted.
test("a bug planted in nav.js's shipped bytes reads as a different program", { skip: needs }, async () => {
  const { compare } = await import("spokeshave/oracle");
  const row = minifiedScripts().find((r) => r.file === "nav.js")!;
  const { source, state } = await inputOf(row);
  const pick = state.kind === "fresh" ? state.pick : { ...readPicks()["nav.js"], pipeline: "oxc", renames: [] };
  const shipped = await replayPick(pick, source, { filename: "nav.js", module: false });
  const planted = shipped.replace(/__axpNav=(!0|true)/, "__axpNav=!1");
  assert.notEqual(planted, shipped, "the control's plant site moved; pick another");
  assert.equal((await compare({ code: source, kind: "script" }, { code: planted, kind: "script" })).kind, "different");
});
