// ── wrangler runs only where cf cannot ──────────────────────────────────────
import { ROOT, assert, readFile, readdir, test } from "./contract-shared.ts";
import { repoFiles } from "../lib/repo-files.ts";

// cf is the Cloudflare CLI here (tools/lib/cf.ts, `bun run cf`). Each entry
// below is a place wrangler still runs, with the measurement that kept it.
// They were tested side by side on 2026-12-09; the ones that matched moved to
// cf (vitals-report, both tail scripts, lwe-ask's dev, the runbook's reads).
// The Workers AI evals and observe-check left on 2026-12-18: they only took a
// token from wrangler, and cf's login now supplies it (apiToken in lib/cf.ts).
// A new wrangler call fails this test until it earns an entry the same way: run
// the cf command beside it and write down what differed.
const TOOLS_THAT_REACH_WRANGLER: Record<string, string> = {
  // wrangler-site's secret commands moved to tools/secret-version.ts on
  // 2026-12-18 (same request as wrangler 4.175.0, byte for byte). Its other
  // workflow and version reads matched cf 1.4.0 on 2026-12-26.
  "tools/wrangler-site.ts": "no runbook calls it since 2026-12-26; it goes when wrangler does",
  "tools/canary-wrangler.ts": "is the canary that evaluates wrangler itself",
  "tools/check-routes-harness.ts": "imports createTestHarness, which only the wrangler package exports",
};

// Empty since lens-reader's dev moved to bare workerd (tools/dev.ts) on 2026-12-26.
const PACKAGE_SCRIPTS_THAT_RUN_WRANGLER: Record<string, string> = {};

// Shell scripts, workflows and runbooks, which the first two scans never open:
// until 2026-12-26 add-photos.sh and 4 skills ran wrangler with nothing here
// naming them.
const TEXT_THAT_RUNS_WRANGLER: Record<string, string> = {
  ".github/deploy-wrangler.sh": "the wrapper deploy-cf.sh replaced; no live build calls it, and it goes when wrangler does",
};

// The gateway module and the ways a tool reaches past it to the package.
const REACHES_WRANGLER = /from "(?:\.\.?\/)(?:lib\/)?wrangler-bin\.ts"|from "wrangler"|"wrangler", "bin"/;
const RUNS_WRANGLER = /(?:^|[\s;&|(])wrangler\s/;
// A command line, so prose about wrangler stays allowed: the runner is spelled
// out, or the path to the installed binary is.
const INVOKES_WRANGLER = /\b(?:bun run|bunx|bun x|npx|pnpm exec) (?:--\S+ )*wrangler(?::site)? [a-z<]|node_modules\/(?:\.bin\/wrangler\b|wrangler\/bin)/;

test("the wrangler matchers read the shapes tools use and nothing else", () => {
  assert.ok(REACHES_WRANGLER.test(`import { WRANGLER_ENTRY } from "./lib/wrangler-bin.ts";`));
  assert.ok(REACHES_WRANGLER.test(`import { wranglerCommand } from "../lib/wrangler-bin.ts";`));
  assert.ok(REACHES_WRANGLER.test(`import { createTestHarness } from "wrangler";`));
  assert.ok(REACHES_WRANGLER.test(`join(wt, "node_modules", "wrangler", "bin", "wrangler.js")`));
  assert.ok(!REACHES_WRANGLER.test(`import { wranglerErrorLines } from "./lib/wrangler-error.ts";`));
  assert.ok(!REACHES_WRANGLER.test(`// see wrangler-bin.ts`));
  assert.ok(RUNS_WRANGLER.test("wrangler dev --x-new-config"));
  assert.ok(RUNS_WRANGLER.test("bun x && wrangler deploy"));
  assert.ok(!RUNS_WRANGLER.test("bun tools/wrangler-site.ts"));
  assert.ok(!RUNS_WRANGLER.test("bun tools/canary-wrangler.ts --ref x"));
  assert.ok(INVOKES_WRANGLER.test(`WRANGLER="$PROJECT_DIR/node_modules/.bin/wrangler"`));
  assert.ok(INVOKES_WRANGLER.test(`OLD=$(bun run wrangler:site kv key get playlist-id --remote)`));
  assert.ok(INVOKES_WRANGLER.test("bunx wrangler tail aadhar-sh"));
  assert.ok(!INVOKES_WRANGLER.test("`bun run dev:remote` ran `wrangler dev` until 2026-12-07"));
  assert.ok(!INVOKES_WRANGLER.test("bun run cf kv keys get playlist-id"));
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

test("only the listed scripts, workflows and runbooks run wrangler", async () => {
  // The runbooks are the skills and MAINTENANCE.md. Other docs quote old
  // wrangler runs as records, which stay as they were.
  const files = repoFiles(["*.sh", "*.yml", ".claude/skills/*.md", "docs/MAINTENANCE.md"]);
  // A scan that finds nothing proves nothing about a file it never opened, so
  // the control names one file of each kind it has to read.
  for (const file of ["tools/photos/add-photos.sh", ".claude/skills/playlist/SKILL.md", "docs/MAINTENANCE.md", ".github/workflows/ci.yml"]) {
    assert.ok(files.includes(file), `control: the scan opens ${file}`);
  }
  const found: string[] = [];
  for (const file of files) if (INVOKES_WRANGLER.test(await readFile(new URL(file, ROOT), "utf8"))) found.push(file);
  assert.deepEqual(
    found.sort(),
    Object.keys(TEXT_THAT_RUNS_WRANGLER).sort(),
    "a script or runbook runs wrangler that this list doesn't name, or a listed one stopped. Use `bun run cf`, or test it beside wrangler and add the entry.",
  );
});
