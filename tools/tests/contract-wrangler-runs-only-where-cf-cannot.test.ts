// ── wrangler runs only where cf cannot ──────────────────────────────────────
import { ROOT, assert, readFile, readdir, test } from "./contract-shared.ts";

// cf is the Cloudflare CLI here (tools/lib/cf.ts, `bun run cf`). Each entry
// below is a place wrangler still runs, with the measurement that kept it.
// They were tested side by side on 2026-12-09; the ones that matched moved to
// cf (vitals-report, both tail scripts, lwe-ask's dev, the runbook's reads).
// A new wrangler call fails this test until it earns an entry the same way: run
// the cf command beside it and write down what differed.
const TOOLS_THAT_REACH_WRANGLER: Record<string, string> = {
  "tools/ask-rank-eval.ts": "reports Workers AI latency; a cf spawn adds ~350 ms per call (618 vs 265 ms median, 8 paired calls)",
  "tools/ask-facts-eval.ts": "one Workers AI call a question under --clef; same spawn cost as ask-rank-eval",
  "tools/webmention-sort-eval.ts": "reports Workers AI latency; same spawn cost as ask-rank-eval",
  "tools/observe-check.ts": "reads invocations over up to 30 days from GraphQL; cf's SQL dataset starts 27 days back, and cf has no GraphQL command",
  "tools/wrangler-site.ts": "`versions secret put` makes a version without deploying it; `cf workers secrets update` calls the script-level endpoint",
  "tools/canary-wrangler.ts": "is the canary that evaluates wrangler itself",
  "tools/check-routes-harness.ts": "imports createTestHarness, which only the wrangler package exports",
};

const PACKAGE_SCRIPTS_THAT_RUN_WRANGLER: Record<string, string> = {
  "lens-reader/package.json dev": "lens-reader is outside the workspace, so cf finds no dev server there",
};

// The gateway module and the ways a tool reaches past it to the package.
const REACHES_WRANGLER = /from "(?:\.\.?\/)(?:lib\/)?wrangler-bin\.ts"|from "wrangler"|"wrangler", "bin"/;
const RUNS_WRANGLER = /(?:^|[\s;&|(])wrangler\s/;

test("the wrangler matchers read the shapes tools use and nothing else", () => {
  assert.ok(REACHES_WRANGLER.test(`import { apiToken } from "./lib/wrangler-bin.ts";`));
  assert.ok(REACHES_WRANGLER.test(`import { wranglerCommand } from "../lib/wrangler-bin.ts";`));
  assert.ok(REACHES_WRANGLER.test(`import { createTestHarness } from "wrangler";`));
  assert.ok(REACHES_WRANGLER.test(`join(wt, "node_modules", "wrangler", "bin", "wrangler.js")`));
  assert.ok(!REACHES_WRANGLER.test(`import { wranglerErrorLines } from "./lib/wrangler-error.ts";`));
  assert.ok(!REACHES_WRANGLER.test(`// see wrangler-bin.ts`));
  assert.ok(RUNS_WRANGLER.test("wrangler dev --x-new-config"));
  assert.ok(RUNS_WRANGLER.test("bun x && wrangler deploy"));
  assert.ok(!RUNS_WRANGLER.test("bun tools/wrangler-site.ts"));
  assert.ok(!RUNS_WRANGLER.test("bun tools/canary-wrangler.ts --ref x"));
});

test("only the listed tools reach wrangler", async () => {
  const found: string[] = [];
  for (const dir of ["tools", "tools/lib"]) {
    for (const name of await readdir(new URL(`${dir}/`, ROOT))) {
      if (!name.endsWith(".ts") || name.endsWith(".test.ts") || name.endsWith(".d.ts")) continue;
      const rel = `${dir}/${name}`;
      if (rel === "tools/lib/wrangler-bin.ts") continue;
      if (REACHES_WRANGLER.test(await readFile(new URL(rel, ROOT), "utf8"))) found.push(rel);
    }
  }
  assert.ok(found.length > 0, "control: the scan found the gateway's callers");
  assert.deepEqual(
    found.sort(),
    Object.keys(TOOLS_THAT_REACH_WRANGLER).sort(),
    "a tool reaches wrangler that this list doesn't name, or a listed one stopped. Use tools/lib/cf.ts, or test the cf command beside it and add the entry with what differed.",
  );
});

test("only the listed package scripts run wrangler", async () => {
  const root = JSON.parse(await readFile(new URL("package.json", ROOT), "utf8"));
  const manifests = ["package.json", ...(root.workspaces ?? []).map((w: string) => `${w}/package.json`), "lens-reader/package.json"];
  const found: string[] = [];
  for (const manifest of manifests) {
    const scripts: Record<string, string> = JSON.parse(await readFile(new URL(manifest, ROOT), "utf8")).scripts ?? {};
    for (const [name, command] of Object.entries(scripts)) if (RUNS_WRANGLER.test(command)) found.push(`${manifest} ${name}`);
  }
  assert.ok(manifests.length > 2, "control: the workspaces were read");
  assert.deepEqual(
    found.sort(),
    Object.keys(PACKAGE_SCRIPTS_THAT_RUN_WRANGLER).sort(),
    "a package script runs wrangler that this list doesn't name, or a listed one stopped. Use cf, or test it beside wrangler and add the entry.",
  );
});
