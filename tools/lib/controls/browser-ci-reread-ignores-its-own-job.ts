import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ contract }) => ({
  id: "browser-ci-reread-ignores-its-own-job",
  plants: "sameReading() stops comparing the check's own job, so a PR that changes act-check's flags reads 1 page in 5 under them",
  mutations: [
    {
      file: "tools/lib/browser-pages.ts",
      find: "  return base !== undefined && base === reading(workflow.head, JOB[check]);",
      replace: "  return base !== undefined;",
    },
  ],
  run: contract("contract-browser-check-reads-the-pages-a-diff-reaches"),
  expect: /an edit to the check's own job, or to the workflow's top level, rereads every page/,
});
