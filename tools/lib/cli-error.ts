// cli-error.ts, what a failed CLI spawn actually said.
//
// A ramp that dies mid-step has to explain itself in the terminal, because the
// alternative is what the first real ramp printed: thirty lines of ChildProcess
// internals around one line of usable error, which is a poor way to learn that
// traffic did not move. So the spawn's stderr is cut to its first few real lines.

/**
 * The readable lines of a failed cf spawn, capped so one chatty
 * failure cannot bury the ramp's own message under it.
 */
export function cliErrorLines(e: { stderr?: string; stdout?: string; message?: string }): string[] {
  return String(e?.stderr || e?.stdout || e?.message || "")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(0, 6);
}
