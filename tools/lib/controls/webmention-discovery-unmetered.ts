import type { ControlFile } from "../controls.ts";

// One of a group; encodebody-dropped-in-workerd.ts says what the group covers.
export const control: ControlFile = ({ contract }) => ({
  id: "webmention-discovery-unmetered",
  plants: "discoverEndpoint's redirect follower loses the metered transport, so its hops escape the ledger",
  gotcha: 36,
  mutations: [
    {
      file: "src/worker/webmention-send.ts",
      find: "      20,\n      transport,\n    ); // Preserve native fetch's redirect allowance.",
      replace: "      20,\n    ); // Preserve native fetch's redirect allowance.",
    },
  ],
  run: contract("contract-no-cron-tick-outspends-the-subrequest-cap"),
  expect: /expected exactly one refused target, got none/,
});
