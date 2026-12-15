import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { ROOT, assert, test } from "./contract-shared.ts";

test("retargeting a stacked PR to main clears the release check without another push", () => {
  const input = readFileSync(new URL(".github/workflows/release-eligibility.yml", ROOT));
  const workflow = JSON.parse(execFileSync("bun", ["-e", "console.log(JSON.stringify(Bun.YAML.parse(await Bun.stdin.text())))"], { input, encoding: "utf8" }));
  for (const event of ["opened", "edited", "synchronize", "reopened"]) assert.ok(workflow.on.pull_request.types.includes(event));
  const check = (base: string) => spawnSync("bash", ["-euc", workflow.jobs.base.steps[0].run], { env: { GITHUB_BASE_REF: base }, encoding: "utf8" });
  for (const base of ["codex/parent", "Main", "main-next", ""]) {
    const result = check(base);
    assert.equal(result.status, 1);
    assert.match(result.stdout, /retarget.*main/);
  }
  assert.equal(check("main").status, 0);
});
