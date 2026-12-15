import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { bunLintProblem, lintConfigProblem } from "./check-bun-lint.ts";
import { installedMatchesPin, readPin } from "./lib/bun-pin.ts";

const root = fileURLToPath(new URL("../", import.meta.url));
const install = "bun install --frozen-lockfile";

export function dependencyProblems(dir: string): string[] {
  const pins: Record<string, string> = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).devDependencies;
  const issues: string[] = [];
  for (const [name, pin] of Object.entries(pins)) {
    try {
      const { version } = JSON.parse(readFileSync(join(dir, "node_modules", name, "package.json"), "utf8"));
      // A Git SHA or catalog reference is not a package version.
      if (/^\d+\.\d+\.\d+$/.test(pin) && version !== pin) issues.push(`${name} expected ${pin}, found ${version}`);
    } catch {
      issues.push(`${name} missing or unreadable`);
    }
  }
  return issues;
}

export function checkBun(pin: string, running: { version: string; revision: string }) {
  const result = installedMatchesPin(pin, process.execPath, running);
  if (!result.ok) throw new Error(`${result.why} at ${process.execPath}`);
}

async function doctor() {
  let failures = 0;
  async function check(name: string, probe: () => void | Promise<void>, remedy: string) {
    try {
      await probe();
      console.log(`PASS  ${name}`);
    } catch (error) {
      failures++;
      console.error(`FAIL  ${name}  ${error instanceof Error ? error.message : String(error)}\n      ${remedy}`);
    }
  }

  const run = (script: string) => () => {
    execFileSync(process.execPath, ["run", script], { cwd: root, stdio: "inherit" });
  };
  await check("Bun", () => checkBun(readPin(root).version, Bun), "Install with bash .github/install-bun.sh ~/.bun/bin and check PATH");
  await check(
    "Bun lint",
    () => {
      const issue = bunLintProblem() ?? lintConfigProblem(root);
      if (issue) throw new Error(issue);
    },
    "Check the Bun executable and inherited lint config",
  );
  await check(
    "Node",
    () => {
      const expected = readFileSync(join(root, ".node-version"), "utf8").trim();
      const actual = execFileSync("node", ["--version"], { encoding: "utf8" }).trim();
      if (actual.slice(1).split(".")[0] !== expected) throw new Error(`expected major ${expected}, running ${actual}`);
    },
    "Use the Node version in .node-version",
  );
  await check(
    "Root dependencies",
    () => {
      const problems = dependencyProblems(root);
      if (problems.length) throw new Error(problems.join(", "));
    },
    install,
  );
  await check("Wrangler", run("check-wrangler"), install);
  await check(
    "Native workerd",
    async () => {
      const { askWorkerd } = await import("./lib/workerd-probe.ts");
      const { siteConfig } = await import("./lib/site-config.ts");
      const site = await siteConfig();
      const answer = await askWorkerd('export default {fetch(){return new Response("ready")}}', {
        date: site.compatibility_date,
        flags: site.compatibility_flags,
      });
      if (answer !== "ready") throw new Error("Unexpected probe response");
    },
    "Check loopback access and the workerd installation, including its native postinstall",
  );
  await check("Derived artifacts", run("derive:check"), "Follow the reported regeneration commands");
  if (failures) process.exitCode = 1;
}

if (import.meta.main) await doctor();
