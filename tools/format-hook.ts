// Claude Code hook: after an agent writes or edits a file, run `bun fmt` on
// that one file, so agent edits land already formatted and `validate`'s
// format check has nothing to say about them. Then, for a .ts file, type-check
// the programs that own it and hand the agent any error past the baseline.
//
// Registered in .claude/settings.json on PostToolUse for Edit, Write and
// MultiEdit. bun fmt honours bunfig.toml's [fmt].ignorePatterns for explicit
// paths too (measured 2026-10-16: handed docs/GOTCHAS.md, luna.css,
// derivations.json and nav-run.js, it formatted none), so a protected file
// stays byte for byte as written (gotchas 71 to 74).
//
// It formats from the checkout that holds the edited file, the nearest
// bunfig.toml at or above it inside the project, because Bun reads
// ignorePatterns relative to the directory it runs in. A nested worktree under
// .claude/worktrees/ is its own checkout, and from the project root its
// src/pages/** is .claude/worktrees/<name>/src/pages/**, which no pattern
// matches (gotcha 134).
//
// A bun with no formatter (anything before 1.4.3-canary.20261013.1) fails the
// spawn, and that is ignored: `validate` still runs `bun run format:check`.
//
// The type check is the edited checkout's own `tools/typecheck.ts --file=`, so a
// worktree is held to its own baseline. Only its exit 2, an error in the edited
// file, becomes the hook's exit 2, which shows stderr to the agent; the edit has
// already landed either way. A checker that couldn't run, or one too old to know
// --file, exits 1 and says nothing here. It reports on the edited file alone,
// because a rename breaks its callers until they're edited too; the push gate
// and `validate` check the whole tree.

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { parseHookInput } from "./lib/hook-input.ts";

type HookInput = { cwd?: string; tool_input?: { file_path?: string } };

/** Where to run bun fmt and the file to hand it, or null when the edit landed outside the project. */
export function target(input: HookInput, root: string): { cwd: string; file: string } | null {
  const path = input.tool_input?.file_path;
  if (!path) return null;
  const abs = isAbsolute(path) ? path : resolve(input.cwd ?? root, path);
  const rel = relative(root, abs);
  if (!rel || rel.startsWith("..") || isAbsolute(rel) || !existsSync(abs)) return null;
  // abs is inside root, so the walk ends at root at the latest.
  const top = resolve(root);
  let cwd = dirname(abs);
  while (cwd !== top && !existsSync(join(cwd, "bunfig.toml"))) cwd = dirname(cwd);
  return { cwd, file: relative(cwd, abs) };
}

const TIMEOUT_MS = 6_000; // each of 3 spawns, under the hook's 20 s in settings.json

/** What the type check says about this edit, or null when it found nothing or couldn't run. */
function typeErrors(edit: { cwd: string; file: string }): string | null {
  if (!edit.file.endsWith(".ts") || !existsSync(join(edit.cwd, "tools/typecheck.ts"))) return null;
  // The Worker programs include the generated runtime types, which a fresh
  // checkout lacks; 44 ms when they're current (2026-12-31).
  const options = { cwd: edit.cwd, encoding: "utf8", timeout: TIMEOUT_MS } as const;
  if (spawnSync(process.execPath, ["tools/gen-runtime-types.ts"], options).status !== 0) return null;
  const checked = spawnSync(process.execPath, ["tools/typecheck.ts", `--file=${edit.file}`], options);
  return checked.status === 2 ? checked.stderr : null;
}

if (import.meta.main) {
  let errors: string | null = null;
  try {
    const input = parseHookInput(JSON.parse(readFileSync(0, "utf8")));
    const root = process.env.CLAUDE_PROJECT_DIR || input.cwd || process.cwd();
    const edit = target(input, root);
    if (edit) {
      spawnSync(process.execPath, ["fmt", "--no-error-on-unmatched-pattern", "--log-level=silent", edit.file], {
        cwd: edit.cwd,
        stdio: "ignore",
        timeout: TIMEOUT_MS,
      });
      errors = typeErrors(edit);
    }
  } catch {
    // A hook that throws shows the user an error on an unrelated edit.
  }
  if (errors) console.error(errors.trimEnd());
  process.exit(errors ? 2 : 0);
}
