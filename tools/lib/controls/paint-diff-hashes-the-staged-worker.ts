import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ contract }) => ({
  id: "paint-diff-hashes-the-staged-worker",
  plants:
    "servedHash() skips .build/worker, the bundle wrangler uploads, so a PR that changes only the Worker reads as serving identical bytes and paint:diff never launches Chrome",
  gotcha: 129,
  mutations: [
    {
      file: "tools/lib/changed-pages.ts",
      find: "  for (const top of SERVED) {",
      replace: '  for (const top of SERVED.filter((p) => p !== ".build/worker")) {',
    },
  ],
  run: contract("contract-paint-diff-skips-only-identical-served-bytes"),
  expect: /a change under \.build\/worker read as identical/,
});
