#!/usr/bin/env bun
// minify-pick.ts: `bun run minify:pick`. Re-pick the minifier pipeline for
// every client script whose pick is stale, and write config/minify-picks.json.
//
//   bun run build && bun run minify:pick          # stale picks only
//   bun run minify:pick -- --all                  # every script, e.g. after a spokeshave bump
//
// Reads each script's type-erased source from .build (the minifier's input), so run
// a build first. Workstation only: the portfolio and the renamer take about 3.5 minutes cold, and
// the deploy build replays the result instead (tools/lib/minify-picks.ts says
// why). Before committing a changed pick, run the Chrome differential:
//
//   MINIFY_PICKS=off bun run build && bun tools/check-minify-diff.ts record /tmp/A1 --classes
//   bun tools/check-minify-diff.ts record /tmp/A2 --classes && bun tools/check-minify-diff.ts record /tmp/A3 --classes
//   bun run build && bun tools/check-minify-diff.ts record /tmp/B --classes
//   bun tools/check-minify-diff.ts diff /tmp/A1 /tmp/B /tmp/A2 /tmp/A3
//
// Every record takes --classes because build step 5e mints class names from
// the shipped scripts, so a changed pick renames classes on every page.
// Without it, the 2026-11-28 nav-run.js re-pick read as 80 of 80 pages
// differing, each one at a renamed class.
import { readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { engineVersions, minify } from "spokeshave";
import { renameForBrotli } from "spokeshave/rename";
import { minifiedScripts, minifyInput } from "./lib/client-assets.ts";
import { enginesFor, freshness, PICKS_PATH, readPicks, renameOptions, renamerDigest, SITE_PIPELINES, codeDigest } from "./lib/minify-picks.ts";
import type { Picks } from "./lib/minify-picks.ts";

const { values } = parseArgs({ options: { all: { type: "boolean", default: false } } });
const versions = await engineVersions();
const old = readPicks();
const picks: Picks = {};
let changed = 0;
for (const row of minifiedScripts()) {
  const source = readFileSync(minifyInput(row.file), "utf8");
  const state = freshness(old[row.file], source, versions, row.module);
  if (state.kind === "fresh" && !values.all) {
    picks[row.file] = state.pick;
    continue;
  }
  const result = await minify(source, {
    filename: row.file,
    kind: row.module ? "module" : "script",
    toplevel: row.module,
    pipelines: SITE_PIPELINES,
    markers: row.marker ? [row.marker] : [],
  });
  const oxc = result.candidates.find((c) => c.pipeline === "oxc");
  const chosen = result.candidates.find((c) => c.pipeline === result.pipeline);
  if (oxc?.brotli == null || chosen?.brotli == null) throw new Error(`${row.file}: no measured oxc or chosen candidate`);
  const pipeline = result.pipeline.split(">") as Parameters<typeof enginesFor>[0];
  // The search keeps a rename only when it shrinks q11 and proves the result
  // alpha-equivalent; otherwise it returns an empty map.
  const renamed = renameForBrotli(result.code, renameOptions(row.module));
  picks[row.file] = {
    pipeline: result.pipeline,
    code_sha256: codeDigest(source),
    module: row.module,
    engines: enginesFor(pipeline, versions, renamed.map),
    renames: renamed.map,
    // undefined, so JSON leaves the key out, when there is no map to tie it to.
    renamer: renamed.map.length ? renamerDigest() : undefined,
    brotli_oxc: oxc.brotli,
    brotli_pick: renamed.map.length ? renamed.after : chosen.brotli,
  };
  if (JSON.stringify({ ...old[row.file], brotli_oxc: 0 }) !== JSON.stringify({ ...picks[row.file], brotli_oxc: 0 })) changed++;
  const rejected = result.candidates
    .filter((c) => c.verdict.kind === "different" || c.verdict.kind === "engine-failed")
    .map((c) => `${c.pipeline} (${c.verdict.kind})`);
  console.log(
    `${row.file}: ${result.pipeline}, ${oxc.brotli} -> ${chosen.brotli} B brotli, ${renamed.map.length} renames -> ${picks[row.file].brotli_pick} B${state.kind === "stale" ? ` [${state.reason}]` : ""}${rejected.length ? `; rejected ${rejected.join(", ")}` : ""}`,
  );
}
const ordered = Object.fromEntries(Object.entries(picks).sort(([a], [b]) => a.localeCompare(b)));
writeFileSync(PICKS_PATH, JSON.stringify(ordered, null, 2) + "\n");
const total = (k: "brotli_oxc" | "brotli_pick") => Object.values(picks).reduce((sum, p) => sum + p[k], 0);
console.log(`minify:pick: ${changed} pick(s) changed; ${total("brotli_oxc")} -> ${total("brotli_pick")} B brotli across ${Object.keys(picks).length} scripts`);
