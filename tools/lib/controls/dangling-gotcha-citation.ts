import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ contract }) => ({
  id: "dangling-gotcha-citation",
  plants: "a comment cites a gotcha number with no entry",
  mutations: [
    {
      file: "tools/lib/clone-tree.ts",
      find: "// clone-tree.ts: copy a whole directory tree with one clonefile(2) call.",
      // Built, never written out: the literal citation in this file would
      // trip the same check on the unplanted tree. It hid until this file
      // was tracked, since that check greps tracked files only.
      replace: `// clone-tree.ts: copy a whole directory tree with one clonefile(2) call (gotcha ${999}).`,
    },
  ],
  run: contract("contract-gotcha-numbers-resolve"),
  expect: /references to gotchas that do not exist: .*999/,
});
