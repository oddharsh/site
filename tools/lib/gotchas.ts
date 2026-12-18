// The reader for docs/GOTCHAS.md's `Checked by:` lines, shared by the two
// contracts that hold those lines to the code: contract-gotcha-numbers-resolve
// (each named file cites the gotcha back) and
// contract-every-checked-gotcha-has-a-control (some control plants the defect).

const NOTHING = /^nothing \((judgment|fails loudly|how to measure)\)\.$/;
const CHECKS = /^`[^`]+`(, `[^`]+`)*\.$/;

/** One entry's `Checked by:` line: the files it names (none for `nothing (...)`), or why it can't be read. */
export type CheckedBy = { n: string; files: string[] } | { n: string; problem: string };

/** Every entry's `Checked by:` value, or the problem with it. */
export function checkedBy(section: string): CheckedBy[] {
  return section.split(/\n(?=\d+\. \*\*)/).flatMap((entry): CheckedBy[] => {
    const n = entry.match(/^(\d+)\. \*\*/)?.[1];
    if (!n) return [];
    const lines = [...entry.matchAll(/^ +Checked by: (.*)$/gm)].map((m) => m[1]);
    if (lines.length !== 1) return [{ n, problem: `${lines.length} Checked by lines` }];
    const [value] = lines;
    if (NOTHING.test(value)) return [{ n, files: [] }];
    if (!CHECKS.test(value)) return [{ n, problem: `unreadable Checked by: ${value}` }];
    return [{ n, files: [...value.matchAll(/`([^`]+)`/g)].map((m) => m[1]) }];
  });
}
