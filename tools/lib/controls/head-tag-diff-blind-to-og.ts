import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ contract }) => ({
  id: "head-tag-diff-blind-to-og",
  plants: "the head-tag extractor stops reading og:* tags, so a PR that drops an og:image posts an empty diff",
  gotcha: 90,
  // The diff is advisory and fails on nothing, so blindness is its quiet
  // failure: "No change" reads the same whether the tags matched or went unread.
  mutations: [{ file: "tools/head-snapshot.ts", find: ' || name.startsWith("og:")', replace: "" }],
  run: contract("contract-head-tag-diff-reports-each-changed-tag"),
  expect: /a dropped og:image must be one row/,
});
