import type { ControlFile } from "../controls.ts";

// One of a group; untracked-script-skips-strict-mode.ts says what the group covers.
export const control: ControlFile = ({ contract }) => ({
  id: "untracked-git-census-reads-the-index",
  plants: "a new check, not yet added, that collects files with bare git ls-files",
  gotcha: 91,
  // Built: written out, the argv would trip the census guard on this file.
  mutations: [
    {
      file: "tools/control-probe.ts",
      create: `import { execFileSync } from "node:child_process";\nexport const probe = execFileSync("git", [${'"ls-files"'}, "-z"], { encoding: "utf8" });\n`,
      untracked: true,
    },
  ],
  run: contract("contract-git-scans-see-untracked-files"),
  expect: /tools\/control-probe\.ts:2: export const probe = execFileSync/,
});
