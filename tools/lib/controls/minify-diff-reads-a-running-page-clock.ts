import type { ControlFile } from "../controls.ts";

// Keep the end-to-end bar assertion (gotcha 133). On CI run 48903230319 every click
// happened to cross a tick, so the native clock passed that assertion.
// Require the recorder's specific clock error for the planted defect.
const CHECK = [
  "const page = JSON.parse(require('fs').readFileSync(process.argv[1], 'utf8'));",
  "for (const error of page.errors) console.error(error);",
  'const widths = page.steps.flatMap((s) => [...s.dom.matchAll(/moderate \\(today\\)<\\/span><span class="sp-bar" style="width: ([0-9.]+)%;/g)].map((m) => m[1]));',
  "const off = widths.filter((w) => w !== '100').length;",
  "console.log('speculation: ' + off + ' of ' + widths.length + ' moderate bars read under 100%');",
  "process.exit(page.errors.length === 0 && widths.length > 0 && off === 0 ? 0 : 1);",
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
  expect: /minify-diff: page clock did not step/,
});
