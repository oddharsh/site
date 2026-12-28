import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ contract }) => ({
  id: "claim-title-drifts",
  plants: "a page's claim span keeps an old title after its record changed",
  mutations: [
    {
      file: "src/pages/garage/vt-check.html",
      find: 'data-claim="site-view-transitions-off" title="Verified by a contract test on every release"',
      replace: 'data-claim="site-view-transitions-off" title="Verified 2026-07-30: by hand"',
    },
  ],
  run: contract("contract-every-claim-has-a-fresh-record"),
  expect: /site-view-transitions-off's title drifted from its record/,
});
