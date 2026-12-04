import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ contract }) => ({
  id: "dict-measured-stale-prose",
  plants: "a dcb vs dcz figure moves and the page prose keeps the old one",
  mutations: [
    {
      file: "src/worker/dict-measured.ts",
      find: "breakEvenMbps / m.assumed.phoneDecodeSlowdown",
      replace: "breakEvenMbps * m.assumed.phoneDecodeSlowdown",
    },
  ],
  run: contract("contract-dict-measured-matches-the-page"),
  expect: /the prose no longer quotes \d+ Mbps \(phoneBreakEvenMbps\)/,
});
