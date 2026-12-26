#!/usr/bin/env bash
# hook-when.sh: run a Claude Code hook only when its input holds one of the
# words it looks for.
#
#   bash tools/hook-when.sh push-gate.ts push create
#
# Every Bash call an agent makes starts push-gate.ts before it and
# conflict-hook.ts after it, and nearly every one of those starts bun to find
# out the command isn't a push or a merge. This reads the same JSON and looks for
# the words with the shell's own matching, so bun starts only for a command the
# hook could act on. Stdin, stderr and the exit code pass through, so a blocked
# push still blocks.
#
# The words are a superset of what each hook's regex matches, held by
# contract-hooks-start-only-for-commands-they-read. A word that shows up
# somewhere else (a path, a command's output) costs one bun start.
#
# The hooks' own `if` field ("Bash(git *)") would skip even this shell, but it
# takes one pattern each, and `git push && gh pr create` ran a handler per
# pattern that matched (probed 2026-12-26 on Claude Code 2.1.358).
#
# bash, because a dash without pipefail exits 2 on the line below, and 2 from a
# PreToolUse hook blocks the call.
set -euo pipefail

script=$1
shift
input=$(cat)
for word; do
  case $input in
  *"$word"*)
    printf '%s' "$input" | bun "${0%/*}/$script"
    exit
    ;;
  esac
done
exit 0
