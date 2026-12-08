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
import { dashTokens, enoughFresh, freshness, readPicks, replayPick } from "../lib/minify-picks.ts";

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

test("every fresh pick behaves like its source, and a planted bug does not", { skip: needs }, async () => {
  const { engineVersions } = await import("spokeshave");
  const { compare } = await import("spokeshave/oracle");
  const versions = await engineVersions();
  const picks = readPicks();
  const stale: string[] = [];
  let checked = 0;
  const rows = minifiedScripts();
  for (const row of rows) {
    const source = readFileSync(minifyInput(row.file), "utf8");
    const state = freshness(picks[row.file], source, versions, row.module);
    if (state.kind === "stale") {
      // The build shipped oxc for this one; minify:pick re-picks it.
      stale.push(`${row.file} (${state.reason})`);
      continue;
    }
    const kind = row.module ? "module" : "script";
    // replayPick re-proves its renames alpha-equivalent; this checks the whole
    // shipped file against the readable source.
    const shipped = await replayPick(state.pick, source, { filename: row.file, module: row.module });
    const verdict = await compare({ code: source, kind }, { code: shipped, kind });
    assert.equal(verdict.kind, "same", `${row.file} (${state.pick.pipeline}): ${JSON.stringify(verdict)}`);
    // Renames must not mint a `--name` token, which step 5c would count as a
    // taken custom-property name and shift CSS names site-wide.
    const unrenamed = await replayPick({ ...state.pick, renames: [] }, source, { filename: row.file, module: row.module });
    assert.deepEqual([...dashTokens(shipped)].sort(), [...dashTokens(unrenamed)].sort(), `${row.file}: renames changed its --name tokens`);
    checked++;
  }
  if (stale.length) console.log(`minify picks: stale, so not checked: ${stale.join(", ")}`);
  // Count what was checked, so a run where every pick went stale fails here
  // rather than passing on nothing.
  assert.ok(enoughFresh(checked, rows.length), `only ${checked} of ${rows.length} picks were fresh enough to check`);

  // The control: nav.js's guard flag flipped in its shipped bytes must read as
  // a different program, or the oracle above is not looking. A stale nav.js
  // pick ships oxc with no renames, so the control plants into that instead;
  // replaying a stale rename map throws before anything is planted.
  const source = readFileSync(minifyInput("nav.js"), "utf8");
  const state = freshness(picks["nav.js"], source, versions, false);
  const pick = state.kind === "fresh" ? state.pick : { ...picks["nav.js"], pipeline: "oxc", renames: [] };
  const shipped = await replayPick(pick, source, { filename: "nav.js", module: false });
  const planted = shipped.replace(/__axpNav=(!0|true)/, "__axpNav=!1");
  assert.notEqual(planted, shipped, "the control's plant site moved; pick another");
  assert.equal((await compare({ code: source, kind: "script" }, { code: planted, kind: "script" })).kind, "different");
});
