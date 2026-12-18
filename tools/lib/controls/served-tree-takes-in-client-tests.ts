import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ contract }) => ({
  id: "served-tree-takes-in-client-tests",
  plants: "the served tree stops skipping src/ tests/ directories, so client tests would ship from the site root",
  gotcha: 105,
  mutations: [{ file: "tools/lib/served-tree.ts", find: '(entry.isDirectory() && entry.name === "tests" && root.startsWith("src/"))', replace: "false" }],
  run: contract("contract-tests-live-beside-what-they-cover"),
  expect: /a colocated test would be served/,
});
