import type { ControlFile } from "../controls.ts";

export const control: ControlFile = (_kit) => ({
  id: "em-dash-in-worker-document-prose",
  plants: "an em dash in prose the Worker renders, which no file in src/pages holds",
  gotcha: 32,
  mutations: [
    {
      file: "src/worker/ledger.ts",
      find: "Here's the arithmetic anyway: every identified crawler hit",
      replace: "Here's the arithmetic anyway — every identified crawler hit",
    },
  ],
  run: ["bun", "tools/check-page-contracts.ts"],
  expect: /\/ledger \(text\): .*arithmetic anyway — every identified/,
});
