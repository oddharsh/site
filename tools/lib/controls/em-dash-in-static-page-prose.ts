import type { ControlFile } from "../controls.ts";

export const control: ControlFile = (_kit) => ({
  id: "em-dash-in-static-page-prose",
  plants: "an em dash in a static page's heading, outside any quiz",
  gotcha: 32,
  mutations: [{ file: "src/pages/garage/vt-b.html", find: "<h1>Page B: the verdict</h1>", replace: "<h1>Page B — the verdict</h1>" }],
  run: ["bun", "tools/check-page-contracts.ts"],
  expect: /src\/pages\/garage\/vt-b\.html \(text\): .*Page B — the verdict/,
});
