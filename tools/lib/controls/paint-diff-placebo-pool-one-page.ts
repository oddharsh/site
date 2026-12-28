import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ contract }) => ({
  id: "paint-diff-placebo-pool-one-page",
  plants: "paint:diff pools only the first placebo page, so a Worker delay that leans every page by 7 of 9 pairs reads as noise",
  mutations: [
    { file: "tools/lib/paint-diff.ts", find: "pages.flatMap((p) => p.base),", replace: "pages[0].base," },
    { file: "tools/lib/paint-diff.ts", find: "pages.flatMap((p) => p.head),", replace: "pages[0].head," },
  ],
  run: contract("contract-paint-diff-flags-a-move-and-not-noise"),
  expect: /a shared lean must move the pool/,
});
