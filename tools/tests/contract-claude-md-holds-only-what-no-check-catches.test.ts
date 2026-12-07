// ── CLAUDE.md holds only what no check catches ──────────────────────────────
// Every agent session loads CLAUDE.md whole. It was cut from 470,922 B to
// 9,570 B in October 2026 and had crept back to 12,236 B by 2026-12-04. A
// blinded ablation that day (2 tasks, 3 runs per condition) scored that file
// no better than a 301 B one: summed medians 18 of 20 against 19. So a rule
// that can be a test, lint or hook goes there instead, and this budget makes
// growing the file a decision someone has to make in the diff.
import { ROOT, assert, readFile, test } from "./contract-shared.ts";
import { lstat, readlink } from "node:fs/promises";

const BUDGET_BYTES = 2048;

test("CLAUDE.md stays inside its byte budget", async () => {
  const text = await readFile(new URL("CLAUDE.md", ROOT), "utf8");
  const bytes = Buffer.byteLength(text);
  assert.ok(bytes > 0, "CLAUDE.md is empty");
  assert.ok(bytes <= BUDGET_BYTES, `CLAUDE.md is ${bytes} B, over its ${BUDGET_BYTES} B budget; turn a rule into a check, or raise the budget in this diff`);
});

test("AGENTS.md is a symlink to CLAUDE.md, so both names read one file", async () => {
  const link = new URL("AGENTS.md", ROOT);
  assert.equal((await lstat(link)).isSymbolicLink(), true);
  assert.equal(await readlink(link), "CLAUDE.md");
});
