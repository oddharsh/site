import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ contract }) => ({
  id: "workerd-lane-pick-ignores-its-machinery",
  plants:
    "lanePick() stops reading the lane's machinery, so a pull request that changes tools/test-workerd.ts or config/workerd-gaps.json runs only the suite's pick in workerd",
  mutations: [
    {
      file: "tools/lib/workerd-lane.ts",
      find: "  const machinery = moved.filter((f) => MACHINERY.includes(f));",
      replace: "  const machinery: string[] = [];",
    },
  ],
  run: contract("contract-the-workerd-lane-runs-what-the-suite-picked"),
  expect: /changed and the lane stayed narrowed/,
});
