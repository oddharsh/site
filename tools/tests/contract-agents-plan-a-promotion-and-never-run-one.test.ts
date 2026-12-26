import { readFileSync } from "node:fs";
import { Glob } from "bun";
import { ROOT, assert, test } from "./contract-shared.ts";

// Claude Code matches a Bash rule against the whole command, with `*` standing
// for any run of characters. Until 2026-12-26 the rules denied deploy:promote
// by its leading flag, which blocked the targeted dry-run the skills prescribe
// (`--version <id> ... --dry-run`) and let any other leading flag through.
const settings: { permissions: { deny: string[] } } = JSON.parse(readFileSync(new URL(".claude/settings.json", ROOT), "utf8"));
const bashRules = settings.permissions.deny.flatMap((rule) => {
  const match = /^Bash\((.*)\)$/.exec(rule);
  return match ? [new RegExp(`^${match[1].replace(/[.+?^${}()|[\]\\]/g, "\\$&").replaceAll("*", ".*")}$`)] : [];
});
const denied = (command: string) => bashRules.some((rule) => rule.test(command));

test("every deploy:promote spelling is denied, leading flag or not", () => {
  for (const command of [
    "bun run deploy:promote",
    "bun run deploy:promote --version 0123abcd-0000-4000-8000-000000000000 --steps 100",
    "bun run deploy:promote --rollback",
    "bun run deploy:promote --yes --version 0123abcd --to 10",
    "bun run deploy:promote --status",
    "bun tools/deploy-promote.ts --to 100",
  ]) {
    assert.equal(denied(command), true, command);
  }
});

test("deploy:plan forces --dry-run and every plan the skills show is allowed", () => {
  const scripts: Record<string, string> = JSON.parse(readFileSync(new URL("package.json", ROOT), "utf8")).scripts;
  assert.equal(scripts["deploy:plan"], "bun tools/deploy-promote.ts --dry-run");
  const shown: string[] = [];
  for (const path of new Glob(".claude/skills/*/SKILL.md").scanSync({ cwd: new URL(".", ROOT).pathname })) {
    for (const line of readFileSync(new URL(path, ROOT), "utf8").split("\n")) {
      if (line.startsWith("bun run deploy:plan")) shown.push(line.replace(/\s+#.*$/, ""));
    }
  }
  assert.deepEqual(shown.sort(), ["bun run deploy:plan --status", "bun run deploy:plan --version <version-id> --steps 100"]);
  for (const command of shown) assert.equal(denied(command), false, command);
});
