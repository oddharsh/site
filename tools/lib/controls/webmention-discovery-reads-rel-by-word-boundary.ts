import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ contract }) => ({
  id: "webmention-discovery-reads-rel-by-word-boundary",
  plants: 'endpoint discovery matches rel by word boundary, so rel="not-webmention" is taken as the endpoint (a1700d5e, webmention.rocks test 12)',
  mutations: [
    { file: "src/worker/webmention-send.ts", find: '.some((t) => t.toLowerCase() === "webmention");', replace: ".some((t) => /\\bwebmention\\b/i.test(t));" },
  ],
  run: contract("contract-webmention-discovery-skips-every-decoy"),
  expect: /seed 2708475230, case 0:/,
});
