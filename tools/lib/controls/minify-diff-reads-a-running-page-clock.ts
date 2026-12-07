import type { ControlFile } from "../controls.ts";

// The check reads the moderate row of /garage/speculation's demo, whose bar
// scales one real interval (pointerdown to click) against the largest. On a
// stepped clock every click reads 100%; on Chrome's own clock the two events
// share a tick on most clicks and the bar reads 0%. Eight records on one
// build of 2026-12-07 read 0% on 74 of 88 clicks without the stepped clock,
// and no record read 100% on all 11; the CI-mode run caught it at 4 of 11
// (gotcha 133). About a minute: a build and one page.
const CHECK = [
  "const page = JSON.parse(require('fs').readFileSync(process.argv[1], 'utf8'));",
  'const widths = page.steps.flatMap((s) => [...s.dom.matchAll(/moderate \\(today\\)<\\/span><span class="sp-bar" style="width: ([0-9.]+)%;/g)].map((m) => m[1]));',
  "const off = widths.filter((w) => w !== '100').length;",
  "console.log('speculation: ' + off + ' of ' + widths.length + ' moderate bars read under 100%');",
  "process.exit(widths.length > 0 && off === 0 ? 0 : 1);",
].join(" ");

export const control: ControlFile = (kit) => ({
  id: "minify-diff-reads-a-running-page-clock",
  gotcha: 133,
  plants:
    "the page differential leaves performance.now on Chrome's clock again, so a timing demo reads differently in each record and a re-pick PR blames the minifier",
  mutations: [
    {
      file: "tools/check-minify-diff.ts",
      find: '    Object.defineProperty(performance, "now", { value: () => ++t, configurable: true });\n',
      replace: "",
    },
  ],
  run: [
    "sh",
    "-c",
    `${kit.BUILD.join(" ")} >/dev/null && d=$(mktemp -d) && bun tools/check-minify-diff.ts record "$d" --only /garage/speculation --classes >/dev/null && bun -e "${CHECK.replaceAll('"', '\\"')}" "$d/%2Fgarage%2Fspeculation.json"`,
  ],
  expect: /speculation: [1-9]\d* of \d+ moderate bars read under 100%/,
});
