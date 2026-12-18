import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ contract }) => ({
  id: "browser-sample-skips-on-no-changed-page",
  plants: "sampled() drops the 1-in-n slice whenever no page changed, so a Worker change behind a page's fetch goes unread on its PR",
  gotcha: 132,
  mutations: [
    {
      file: "tools/lib/browser-pages.ts",
      find: "  if (!o.n || o.identical) return [];",
      replace: "  if (!o.n || o.identical || o.pages.length === 0) return [];",
    },
  ],
  run: contract("contract-browser-check-reads-the-pages-a-diff-reaches"),
  expect: /no changed page but different served bytes still samples its slice/,
});
