import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ contract }) => ({
  id: "test-inputs-places-git-by-the-cwd-map",
  plants: "accesses() places a git call by the cwd map alone, so a child that execs before its parent's clone returns runs in this repo",
  gotcha: 127,
  mutations: [
    {
      file: "tools/test-inputs.ts",
      find: "for (const { access, moves } of unplaced.get(pid) ?? []) access.path = moves.reduce((at, move) => resolve(at, move), dirfd[1]);",
      replace: "",
    },
  ],
  run: contract("contract-test-inputs-select-what-a-diff-can-reach"),
  expect: /a fixture repo's git was placed in this one/,
});
