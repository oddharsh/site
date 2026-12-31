// ── a workflow step that keeps an exit code lets `set -e` step aside first ───
//
// GitHub runs a bash `run:` block as `bash -e {0}` (`bash --noprofile --norc
// -eo pipefail {0}` under `shell: bash`), so `-e` is on before the first line.
// A step that wants a command's exit code as data, to write it to
// $GITHUB_OUTPUT or branch on it, never sees a nonzero one unless `-e` is off:
// the shell exits on the command and the `$?` line after it never runs.
// `set -uo pipefail` reads as if it dropped `-e`, and it does not.
//
// minify-repick.yml's Compare step was written that way, and the differential
// it runs exits 1 whenever a page differs, which a re-pick always makes
// (/garage/round-trip prints script sizes). It failed on all 4 scheduled runs
// from 2026-12-03 to 2026-12-06 and never opened its PR, while main shipped
// plain oxc for 3 scripts with stale picks (gotcha 131). Every other step that
// reads `$?` wraps the command in `set +e` / `set -e`; this holds them to it.
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { ROOT, assert, test } from "./contract-shared.ts";
import { repoFiles } from "../lib/repo-files.ts";

type Step = { name?: string; run?: string };

const parse = (rel: string): unknown =>
  JSON.parse(
    execFileSync(
      "bun",
      ["-e", "console.log(JSON.stringify(Bun.YAML.parse(require('node:fs').readFileSync(process.argv[1], 'utf8'))))", fileURLToPath(new URL(rel, ROOT))],
      {
        encoding: "utf8",
      },
    ),
  );

// The `run:` blocks of a workflow's jobs or a composite action's steps.
function runSteps(rel: string): Step[] {
  const doc = parse(rel) as { jobs?: Record<string, { steps?: Step[] }>; runs?: { steps?: Step[] } };
  const steps = [...Object.values(doc.jobs ?? {}).flatMap((job) => job.steps ?? []), ...(doc.runs?.steps ?? [])];
  return steps.filter((step) => typeof step.run === "string");
}

// Lines of `script` that read `$?` while `-e` is on. `-e` starts on and moves
// with each `set` line: `set +e` turns it off, a flag cluster holding `e`
// (`-e`, `-euo`) back on, and `-uo` leaves it where it was. `cmd || x=$?` is
// fine with `-e` on, since a command left of `||` does not trip it.
function exitCodesLostToSetE(script: string): string[] {
  let errexit = true;
  const lost: string[] = [];
  for (const raw of script.split("\n")) {
    const line = raw.trim();
    if (line.startsWith("#")) continue;
    const set = /^set\s+(.*)$/.exec(line);
    if (set) {
      for (const [, , sign, flags] of set[1].matchAll(/(^|\s)([-+])([a-zA-Z]+)/g)) {
        if (flags !== "o" && flags.includes("e")) errexit = sign === "-";
      }
      continue;
    }
    if (errexit && line.includes("$?") && !/\|\|[^|]*\$\?/.test(line)) lost.push(line);
  }
  return lost;
}

test("the scanner flags a `$?` read under -e and passes the two spellings that keep it", () => {
  // The step minify-repick.yml shipped: `-uo` leaves -e on.
  assert.deepEqual(exitCodesLostToSetE('set -uo pipefail\nbun run diff > out.txt\necho "exit=$?" >> "$GITHUB_OUTPUT"'), ['echo "exit=$?" >> "$GITHUB_OUTPUT"']);
  assert.deepEqual(exitCodesLostToSetE("set -euo pipefail\nset +e\nbun run diff\nverdict=$?\nset -e\necho $?"), ["echo $?"]);
  assert.deepEqual(exitCodesLostToSetE("status=0\nbun run diff || status=$?\n# a comment about $? is not a read"), []);
});

test("every workflow step that reads an exit code has turned -e off first", () => {
  const files = repoFiles([".github/workflows/*.yml", ".github/actions/*/action.yml"]);
  const steps = files.flatMap((rel) => runSteps(rel).map((step) => ({ rel, step })));
  // FLOOR: a parser that found no steps would pass. On 2026-12-26, after the
  // wrangler legs left, the tree held 10 steps that read `$?`.
  const reading = steps.filter(({ step }) => step.run?.includes("$?"));
  assert.ok(reading.length >= 10, `found only ${reading.length} steps reading $?; the scanner is broken`);

  const lost = steps.flatMap(({ rel, step }) => exitCodesLostToSetE(step.run ?? "").map((line) => `${rel} (${step.name ?? "unnamed step"}): ${line}`));
  assert.deepEqual(lost, [], `-e exits before these lines run; wrap the command in \`set +e\` / \`set -e\`:\n  ${lost.join("\n  ")}`);
});
