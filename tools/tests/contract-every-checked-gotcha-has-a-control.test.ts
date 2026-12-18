// ── every gotcha that names a check has a control that plants its defect ─────
// contract-gotcha-numbers-resolve holds a `Checked by:` line to half its claim:
// the named file exists and cites the gotcha back. The other half, that the file
// goes red when the mistake comes back, only a control proves (tools/lib/controls.ts,
// gotcha 90). On 2026-12-18, 24 of the 104 gotchas that name a check had a
// control that claims them (`gotcha: N`); 22 more had a control on the same
// check for some other defect, and 58 had none near their check at all.
//
// UNCONTROLLED is that gap, written down so it can only shrink. A row at or
// below BACKLOG_CEILING may say "backlog"; a gotcha written after this test
// lands gets a control in its own PR, or a row with the reason a clone can't
// run its check. A row that excuses nothing fails, so the list can't keep a
// gotcha that has since gained a control or stopped naming a check: AnTT's
// recursion audit (anthropics/rattle, antt/tools/recursion-audit) fails on an
// idle excuse the same way.
import { readFileSync } from "node:fs";
import { CONTROLS } from "../lib/controls.ts";
import type { Control } from "../lib/controls.ts";
import { checkedBy } from "../lib/gotchas.ts";
import type { CheckedBy } from "../lib/gotchas.ts";
import { ROOT, assert, test } from "./contract-shared.ts";

/** The highest gotcha number when this test landed. Rows above it can't say "backlog". */
const BACKLOG_CEILING = 142;

/** Gotchas that name a check and have no control claiming them, each with why. */
const UNCONTROLLED: ReadonlyMap<number, string> = new Map([
  [3, "backlog"],
  [14, "backlog"],
  [17, "backlog"],
  [20, "backlog"],
  [23, "backlog"],
  [24, "backlog"],
  [28, "backlog"],
  [40, "backlog; untracked-script-skips-strict-mode runs its check"],
  [42, "backlog"],
  [45, "backlog"],
  [46, "backlog"],
  [49, "backlog"],
  [50, "backlog; declared-deploy-loses-provision-pin, deploy-direct-loses-provision-pin run its check"],
  [52, "backlog"],
  [54, "backlog; suite-map-restored-on-main runs its check"],
  [55, "backlog; conflict-marker-in-garage-page, conflict-marker-in-serendipity and 5 more run its check"],
  [56, "backlog"],
  [57, "backlog"],
  [60, "backlog; declared-deploy-loses-provision-pin, deploy-direct-loses-provision-pin run its check"],
  [62, "backlog"],
  [64, "backlog"],
  [66, "backlog"],
  [67, "backlog"],
  [68, "backlog"],
  [69, "backlog"],
  [70, "backlog"],
  [71, "backlog"],
  [72, "backlog"],
  [73, "backlog"],
  [74, "backlog"],
  [75, "backlog"],
  [76, "backlog"],
  [77, "backlog"],
  [78, "backlog"],
  [81, "backlog"],
  [82, "backlog"],
  [83, "backlog"],
  [84, "backlog"],
  [85, "backlog"],
  [86, "backlog"],
  [87, "backlog"],
  [89, "backlog"],
  [93, "backlog"],
  [94, "backlog"],
  [95, "backlog"],
  [96, "backlog"],
  [97, "backlog; cut-grid-item-in-a-clipping-fold, guestbook-entry-text-unwrapped run its check"],
  [98, "backlog; cut-grid-item-in-a-clipping-fold, guestbook-entry-text-unwrapped run its check"],
  [99, "backlog; cut-grid-item-in-a-clipping-fold, guestbook-entry-text-unwrapped run its check"],
  [100, "backlog"],
  [101, "backlog"],
  [102, "backlog; cut-grid-item-in-a-clipping-fold, guestbook-entry-text-unwrapped run its check"],
  [103, "backlog; cut-grid-item-in-a-clipping-fold, guestbook-entry-text-unwrapped run its check"],
  [105, "backlog; served-tree-takes-in-client-tests, test-placed-away-from-what-it-covers run its check"],
  [106, "backlog; encodebody-dropped-at-a-call-site, static-page-twin-cache-policy run its check"],
  [107, "backlog"],
  [108, "backlog; act-check-a-button-that-throws-at-the-default runs its check"],
  [109, "backlog; cut-grid-item-in-a-clipping-fold, guestbook-entry-text-unwrapped run its check"],
  [110, "backlog; act-check-a-button-that-throws-at-the-default runs its check"],
  [112, "backlog; declared-deploy-loses-provision-pin, deploy-direct-loses-provision-pin run its check"],
  [113, "backlog"],
  [114, "backlog"],
  [115, "backlog"],
  [119, "backlog"],
  [121, "backlog"],
  [122, "backlog; act-check-a-button-that-throws-at-the-default runs its check"],
  [127, "backlog; test-inputs-drops-a-tests-own-listing, test-inputs-keeps-the-discovery-walk and 3 more run its check"],
  [128, "backlog"],
  [129, "backlog; paint-diff-hashes-the-staged-worker runs its check"],
  [130, "backlog; controls-skip-a-baseline-validate-dropped runs its check"],
  [131, "backlog"],
  [132, "backlog; browser-ci-reread-ignores-its-own-job, browser-sample-skips-on-no-changed-page run its check"],
  [134, "backlog"],
  [135, "backlog"],
  [136, "backlog"],
  [137, "backlog"],
  [138, "backlog"],
  [139, "backlog"],
  [141, "backlog; wasm-twin-serving runs its check"],
]);

/** What keeps the entries, the controls and the ledger from agreeing, one line per problem. */
export function controlGaps(
  entries: readonly CheckedBy[],
  controls: readonly Pick<Control, "id" | "gotcha">[],
  ledger: ReadonlyMap<number, string>,
  ceiling: number,
): string[] {
  const claimants = new Map<number, string[]>();
  for (const c of controls) if (c.gotcha !== undefined) claimants.set(c.gotcha, [...(claimants.get(c.gotcha) ?? []), c.id]);
  const checked = new Map(entries.flatMap((e) => ("files" in e && e.files.length ? [[Number(e.n), e.files] as const] : [])));
  const problems: string[] = [];
  for (const [n, files] of checked) {
    if (claimants.has(n) || ledger.has(n)) continue;
    problems.push(
      `gotcha ${n} names ${files.join(", ")} but no control claims it: add tools/lib/controls/<id>.ts with \`gotcha: ${n}\`, then \`bun run controls -- <id>\` prints the words for \`expect\``,
    );
  }
  for (const [n, why] of ledger) {
    const by = claimants.get(n);
    if (by) problems.push(`gotcha ${n} is in UNCONTROLLED but ${by.join(", ")} claims it: delete its row`);
    else if (!checked.has(n)) problems.push(`gotcha ${n} is in UNCONTROLLED but names no check: delete its row`);
    else if (n > ceiling && why.startsWith("backlog"))
      problems.push(`gotcha ${n} is newer than the backlog (ceiling ${ceiling}): give it a control, or a row saying why a clone can't run its check`);
    else if (!why.trim()) problems.push(`gotcha ${n} is in UNCONTROLLED with no reason`);
  }
  return problems;
}

test("CONTROL: each way the ledger and the controls can disagree is reported by gotcha", () => {
  const entries: CheckedBy[] = [
    { n: "1", files: ["tools/a.ts"] },
    { n: "2", files: ["tools/b.ts"] },
    { n: "3", files: [] },
    { n: "4", files: ["tools/c.ts"] },
    { n: "5", problem: "0 Checked by lines" },
  ];
  const controls = [{ id: "plants-one", gotcha: 1 }, { id: "plants-nothing-claimed" }];
  // The clean case first, so the problems below aren't a reader that sees
  // everything. The expected lines build each number (`${2}`): written out, it
  // reads as a citation, and contract-gotcha-numbers-resolve fails on it.
  assert.deepEqual(
    controlGaps(
      entries,
      controls,
      new Map([
        [2, "backlog"],
        [4, "backlog"],
      ]),
      9,
    ),
    [],
  );
  const lines = controlGaps(
    entries,
    controls,
    new Map([
      [1, "backlog"],
      [3, "backlog"],
      [4, "backlog"],
      [9, "backlog"],
    ]),
    3,
  );
  assert.deepEqual(lines, [
    `gotcha ${2} names tools/b.ts but no control claims it: add tools/lib/controls/<id>.ts with \`gotcha: 2\`, then \`bun run controls -- <id>\` prints the words for \`expect\``,
    `gotcha ${1} is in UNCONTROLLED but plants-one claims it: delete its row`,
    `gotcha ${3} is in UNCONTROLLED but names no check: delete its row`,
    `gotcha ${4} is newer than the backlog (ceiling 3): give it a control, or a row saying why a clone can't run its check`,
    `gotcha ${9} is in UNCONTROLLED but names no check: delete its row`,
  ]);
  assert.deepEqual(
    controlGaps(
      entries,
      controls,
      new Map([
        [2, "backlog"],
        [4, "reads production, which a clone can't"],
      ]),
      3,
    ),
    [],
  );
});

test("every gotcha that names a check has a control claiming it, or a row in UNCONTROLLED", () => {
  const md = readFileSync(new URL("docs/GOTCHAS.md", ROOT), "utf8");
  const entries = checkedBy(md.slice(md.indexOf("\n## Gotchas")));
  // Floors, as in contract-gotcha-numbers-resolve: a reader that stopped
  // matching would read as all clear. 104 named a check on 2026-12-18.
  assert.ok(entries.filter((e) => "files" in e && e.files.length).length >= 100, "fewer than 100 gotchas name a check; the reader has stopped matching");
  assert.ok(CONTROLS.length >= 150, `only ${CONTROLS.length} controls registered`);
  assert.deepEqual(controlGaps(entries, CONTROLS, UNCONTROLLED, BACKLOG_CEILING), []);
});
