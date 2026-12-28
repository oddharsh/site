import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { ROOT, assert, test } from "./contract-shared.ts";

const input = readFileSync(new URL(".github/workflows/promote-production.yml", ROOT));
const { jobs } = JSON.parse(execFileSync("bun", ["-e", "console.log(JSON.stringify(Bun.YAML.parse(await Bun.stdin.text())))"], { input, encoding: "utf8" }));
const sha = "a".repeat(40);
function execute(script: string, stubs: string, data: string, release = sha) {
  return spawnSync("bash", ["-euc", stubs + "\n" + script], {
    encoding: "utf8",
    env: { PATH: process.env.PATH, RELEASE_SHA: release, GITHUB_REPOSITORY: "owner/site", DATA: data },
  });
}
test("manual promotion requires a successful main push of this exact commit", () => {
  const step = jobs.promote.steps.find((s: { name: string }) => s.name.includes("manual release"));
  assert.equal(step.if, "github.event_name == 'workflow_dispatch'");
  const run = (change: Record<string, unknown>, release = sha) =>
    execute(
      step.run,
      'gh(){ echo "$DATA"; }',
      JSON.stringify({ workflow_runs: [{ head_sha: sha, head_branch: "main", event: "push", conclusion: "success", ...change }] }),
      release,
    );
  assert.equal(run({}).status, 0);
  for (const change of [{ event: "pull_request" }, { head_sha: "b".repeat(40) }, { conclusion: "failure" }, { head_branch: "fork" }])
    assert.equal(run(change).status, 1);
  assert.equal(run({}, "main").status, 1);
});
test("the live check needs eight complete samples of the promoted SHA on one version", () => {
  const steps = jobs["after-release"].steps;
  const script = steps.find((s: { name: string }) => s.name.startsWith("Wait for Workers")).run;
  const run = (last: string) =>
    execute(
      script,
      `curl(){
if [[ $i == 8 ]]; then [[ "$DATA" != fail ]] || return 1; echo "$DATA"; else echo '{"build":{"version":"v1","commit":"${sha}"}}'; fi
}
sleep(){ SECONDS=1300; }`,
      last,
    );
  const sample = (commit: string, version: string) => JSON.stringify({ build: { commit, version } });
  assert.equal(run(sample(sha, "v1")).status, 0);
  for (const data of ["fail", "{}", sample(sha, "v2"), sample("old", "v1"), sample(sha, "")]) {
    const result = run(data);
    assert.equal(result.status, 1);
    assert.match(result.stdout, /Could not verify/);
  }
  assert.ok(steps.some((s: { run?: string }) => s.run?.includes("served:check") && s.run.includes('--commit "$RELEASE_SHA"')));
});
