import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ contract }) => ({
  id: "codeql-skips-a-push-to-tools",
  plants: "CodeQL's push trigger ignores tools/**, so a change to analyzed code ships unscanned",
  mutations: [
    {
      file: ".github/workflows/codeql.yml",
      find: '      - "public/og/**"\n',
      replace: '      - "public/og/**"\n      - "tools/**"\n',
    },
  ],
  run: contract("contract-codeql-skips-only-what-it-never-reads"),
  expect: /tools\/\*\* would skip a push that changes code CodeQL analyzes/,
});
