import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ contract }) => ({
  id: "act-check-shard-drops-a-page",
  plants: "pageShard() numbers its shards from 0 while --shard counts from 1, so the first shard's pages are operated nowhere and both jobs stay green",
  mutations: [
    {
      file: "tools/lib/browser-pages.ts",
      find: "return i + 1 === of;",
      replace: "return i === of;",
    },
  ],
  run: contract("contract-browser-check-reads-the-pages-a-diff-reaches"),
  expect: /every page lands in one shard/,
});
