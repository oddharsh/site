// ── inflight: open PRs are read over REST ─────────────────────────────────────
import { assert, test } from "./contract-shared.ts";
import { parsePrRows } from "../inflight.ts";

// tools/inflight.ts runs at every session start and names the open PRs that
// touch the same files. It read them with `gh pr list`, which is GraphQL, and
// Claude Code cloud sessions refuse GraphQL, so there it saw no PRs at all
// (2026-12-27). REST nests the head ref and lists files on a second route.

const pr = (number: number, ref: string, sha: string) => ({ number, title: `PR ${number}`, head: { ref, sha }, base: { ref: "main" } });

test("inflight: a REST PR list and its files parse into the rows collisions compare", () => {
  const files = new Map<number, unknown>([
    [2421, [{ filename: ".claude/skills/photos/SKILL.md" }, { filename: ".claude/skills/conflict-triage/SKILL.md" }]],
    [2422, [{ filename: "tools/conflict-triage.ts" }]],
  ]);
  const rows = parsePrRows([pr(2421, "claude/a", "b0017814"), pr(2422, "claude/b", "5ba36ad0")], (n) => files.get(n));
  assert.deepEqual(rows, [
    {
      number: 2421,
      title: "PR 2421",
      headRefName: "claude/a",
      headRefOid: "b0017814",
      files: [{ path: ".claude/skills/photos/SKILL.md" }, { path: ".claude/skills/conflict-triage/SKILL.md" }],
    },
    { number: 2422, title: "PR 2422", headRefName: "claude/b", headRefOid: "5ba36ad0", files: [{ path: "tools/conflict-triage.ts" }] },
  ]);
});

test("inflight: a REST row missing what collisions need is refused, never read as empty", () => {
  assert.throws(() => parsePrRows([{ number: 1, title: "t", head: { ref: "claude/a" } }], () => []), /pulls \[0\]\.head\.sha must be a string/);
  assert.throws(() => parsePrRows([pr(1, "claude/a", "abc")], () => undefined), /pulls\/1\/files did not return a JSON list/);
  assert.throws(() => parsePrRows([pr(1, "claude/a", "abc")], () => [{ path: "x" }]), /pulls\/1\/files \[0\]\.filename must be a non-empty string/);
  assert.throws(() => parsePrRows({}, () => []), /did not return a JSON list/);
});
