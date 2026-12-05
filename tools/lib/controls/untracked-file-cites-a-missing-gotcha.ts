import type { ControlFile } from "../controls.ts";

// One of a group; untracked-script-skips-strict-mode.ts says what the group covers.
export const control: ControlFile = ({ contract }) => ({
  id: "untracked-file-cites-a-missing-gotcha",
  plants: "a new file, not yet added, citing a gotcha with no entry (the git grep half of the sweep)",
  gotcha: 91,
  // Built, like dangling-gotcha-citation above, so this file cites nothing.
  mutations: [{ file: "tools/control-probe.ts", create: `// gotcha ${999}\nexport {};\n`, untracked: true }],
  run: contract("contract-gotcha-numbers-resolve"),
  expect: /references to gotchas that do not exist: .*999/,
});
