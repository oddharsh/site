import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ contract }) => ({
  id: "webmention-runs-a-bogus-comment-to-the-end",
  plants: "documentContent runs a bogus comment to the end of the page instead of its first >, so a real link after one is refused",
  mutations: [{ file: "src/worker/webmention.ts", find: "end = close === -1 ? -1 : close + 1;", replace: "end = -1;" }],
  run: contract("contract-webmention-foreign-content"),
  expect: /9: a bogus comment ran past its >/,
});
