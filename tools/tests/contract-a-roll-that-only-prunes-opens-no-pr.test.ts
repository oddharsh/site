// ── a dictionary roll proposes what it adopted, never a prune on its own ──────
// In the 30 days to 2026-12-26, 25 of 72 merged roll PRs only deleted expired
// snapshots. A prune gives no visitor a delta, and each of those PRs still ran CI
// twice. This runs the workflow's own step against a temporary git repository.
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ROOT, assert, test } from "./contract-shared.ts";

const workflow = JSON.parse(
  execFileSync(
    "bun",
    [
      "-e",
      "console.log(JSON.stringify(Bun.YAML.parse(require('node:fs').readFileSync(process.argv[1], 'utf8'))))",
      fileURLToPath(new URL(".github/workflows/dictionary-roll.yml", ROOT)),
    ],
    { encoding: "utf8" },
  ),
);
const decide = workflow.jobs.roll.steps.find((step) => step.id === "diff").run;
const COMMITTED = ["src/dict/a-dict/nav.js", "src/dict/p-dict/about.html.br", "src/dict/f-dict/family.dict.br"];
const IGNORED = ".DS_Store";

function decision(roll: { adopts?: string[]; prunes?: string[] }): string {
  const repo = mkdtempSync(join(tmpdir(), "roll "));
  try {
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args], { cwd: repo });
    const write = (path: string) => {
      mkdirSync(dirname(join(repo, path)), { recursive: true });
      writeFileSync(join(repo, path), path);
    };
    COMMITTED.forEach(write);
    writeFileSync(join(repo, ".gitignore"), IGNORED);
    git("init", "--quiet");
    git("add", ".");
    git("-c", "commit.gpgsign=false", "commit", "--quiet", "-m", "fixture");
    roll.adopts?.forEach(write);
    for (const path of roll.prunes ?? []) rmSync(join(repo, path));
    const output = join(repo, "output");
    const run = spawnSync("bash", ["-e", "-c", decide], { cwd: repo, env: { ...process.env, GITHUB_OUTPUT: output }, encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
    return readFileSync(output, "utf8").trim();
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
}

test("a roll that only pruned, or changed nothing, opens no PR", () => {
  assert.equal(decision({ prunes: COMMITTED }), "changed=false");
  assert.equal(decision({}), "changed=false");
  // git commit would fail on a file git add skips.
  assert.equal(decision({ adopts: [`src/dict/p-dict/${IGNORED}`] }), "changed=false");
});

test("a roll that adopted a file in any of the three sets opens one, prunes included", () => {
  for (const adopts of ["src/dict/a-dict/nav.new.js", "src/dict/p-dict/about.new.html.br", "src/dict/f-dict/previous/family.dict.br"])
    assert.equal(decision({ adopts: [adopts], prunes: [COMMITTED[1]] }), "changed=true", adopts);
});
