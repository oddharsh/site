import type { ControlFile } from "../controls.ts";

// One of a group; encodebody-dropped-in-workerd.ts says what the group covers.
export const control: ControlFile = ({ contract }) => ({
  id: "around-and-webmention-share-a-tick",
  plants: "the /around crawl and webmention-send share one cron tick again, 80 subrequests against a cap of 50",
  gotcha: 36,
  mutations: [{ file: "src/worker/lib/cron.ts", find: 'if (sig === "53 5") return "webmention_send";', replace: 'if (sig === "53 5") return "around";' }],
  run: contract("contract-no-cron-tick-outspends-the-subrequest-cap"),
  expect: /around should run on exactly one configured tick/,
});
