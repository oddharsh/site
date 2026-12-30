// ── nothing here runs or installs wrangler ──────────────────────────────────
// cf is the Cloudflare CLI (tools/lib/cf.ts, `bun run cf`) and workerd runs
// Worker code. wrangler left on 2026-12-26, after the last caller moved. The
// .claude/settings.json deny rules still name it, since `bunx wrangler` would
// fetch one from the registry.
import { ROOT, assert, readFile, test } from "./contract-shared.ts";
import { repoFiles } from "../lib/repo-files.ts";

const IMPORTS = /(?:from|import|import\(|resolve\()\s*"wrangler(?:\/[^"]*)?"|"wrangler", "bin"/;
const SCRIPT_RUNS = /(?:^|[\s;&|(])wrangler\s/;
// A command line, so prose about wrangler stays allowed: the runner is spelled
// out, or the path to the installed binary is.
const INVOKES = /\b(?:bun run|bunx|bun x|npx|pnpm exec) (?:--\S+ )*wrangler(?::site)? [a-z<]|node_modules\/(?:\.bin\/wrangler\b|wrangler\/bin)/;

test("the wrangler matchers read the shapes a caller uses and nothing else", () => {
  assert.ok(IMPORTS.test(`import { createTestHarness } from "wrangler";`));
  assert.ok(IMPORTS.test(`import { defineWranglerConfig } from "wrangler/experimental-config";`));
  assert.ok(IMPORTS.test(`require.resolve("wrangler/package.json")`));
  assert.ok(IMPORTS.test(`join(wt, "node_modules", "wrangler", "bin", "wrangler.js")`));
  assert.ok(!IMPORTS.test(`// moved from wrangler on 2026-12-26`));
  assert.ok(SCRIPT_RUNS.test("wrangler dev --x-new-config"));
  assert.ok(SCRIPT_RUNS.test("bun x && wrangler deploy"));
  assert.ok(!SCRIPT_RUNS.test("bun tools/dev.ts lwe-ask"));
  assert.ok(INVOKES.test(`WRANGLER="$PROJECT_DIR/node_modules/.bin/wrangler"`));
  assert.ok(INVOKES.test("bunx wrangler tail aadhar-sh"));
  assert.ok(!INVOKES.test("`bun run dev:remote` ran `wrangler dev` until 2026-12-07"));
  assert.ok(!INVOKES.test("bun run cf kv keys get playlist-id"));
});

test("no manifest or lockfile names wrangler, and no package script runs it", async () => {
  const manifests = repoFiles(["package.json", "*/package.json", "**/package.json"]);
  for (const file of ["package.json", "lens-reader/package.json"]) assert.ok(manifests.includes(file), `control: the scan opens ${file}`);
  const found: string[] = [];
  for (const file of manifests) {
    const { scripts = {}, catalog, overrides, ...rest } = JSON.parse(await readFile(new URL(file, ROOT), "utf8"));
    for (const [name, command] of Object.entries<string>(scripts)) if (SCRIPT_RUNS.test(command)) found.push(`${file} scripts.${name}`);
    for (const deps of [catalog, overrides, rest.dependencies, rest.devDependencies, rest.optionalDependencies, rest.peerDependencies])
      if (deps && "wrangler" in deps) found.push(`${file} declares it`);
  }
  for (const lock of ["bun.lock", "lens-reader/bun.lock"]) {
    const text = await readFile(new URL(lock, ROOT), "utf8");
    assert.match(text, /^ {4}"[^"]+": \["[^"]+@/m, `control: ${lock} lists packages`);
    if (/^ {4}"(?:[^"]+\/)?wrangler": \[/m.test(text)) found.push(`${lock} resolves it`);
  }
  assert.deepEqual(found, [], "use cf (tools/lib/cf.ts) or workerd (tools/lib/workerd-boot.ts)");
});

test("no module, script, workflow or runbook runs wrangler", async () => {
  // The runbooks are the skills and MAINTENANCE.md. Other docs quote old
  // wrangler runs as records, which stay as they were.
  const code = repoFiles(["*.ts", "**/*.ts"]).filter((file) => !file.endsWith("contract-nothing-runs-wrangler.test.ts"));
  const text = repoFiles(["*.sh", "*.yml", ".claude/skills/*.md", "docs/MAINTENANCE.md"]);
  // A scan that finds nothing proves nothing about a file it never opened, so
  // the control names one file of each kind it has to read.
  for (const file of ["tools/lib/cf.ts", "lens-reader/cloudflare.config.ts"]) assert.ok(code.includes(file), `control: the scan opens ${file}`);
  for (const file of ["tools/photos/add-photos.sh", ".claude/skills/playlist/SKILL.md", "docs/MAINTENANCE.md", ".github/workflows/ci.yml"])
    assert.ok(text.includes(file), `control: the scan opens ${file}`);
  const found: string[] = [];
  for (const file of code) if (IMPORTS.test(await readFile(new URL(file, ROOT), "utf8"))) found.push(file);
  for (const file of text) if (INVOKES.test(await readFile(new URL(file, ROOT), "utf8"))) found.push(file);
  assert.deepEqual(found, [], "use `bun run cf` or bare workerd");
});
