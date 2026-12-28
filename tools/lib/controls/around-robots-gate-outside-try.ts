import type { ControlFile } from "../controls.ts";

// One of a group; encodebody-dropped-in-workerd.ts says what the group covers.
export const control: ControlFile = ({ contract }) => ({
  id: "around-robots-gate-outside-try",
  plants: "the /around robots gate moves back outside its try, so one neighbor's spent budget rejects the whole crawl",
  gotcha: 36,
  mutations: [
    { file: "src/worker/around.ts", find: '        const gate = await span("around.robots_gate", () => botRobotsPolicy(url, env));\n', replace: "" },
    {
      file: "src/worker/around.ts",
      find: "      const t0 = Date.now();\n      try {\n        // honor robots.txt first.",
      replace:
        '      const t0 = Date.now();\n      const gate = await span("around.robots_gate", () => botRobotsPolicy(url, env));\n      try {\n        // honor robots.txt first.',
    },
  ],
  run: contract("contract-no-cron-tick-outspends-the-subrequest-cap"),
  expect: /cronAround rejected \(Too many subrequests for this job.s ledger.*\): one neighbor.s refused subrequest must not reject the whole crawl/,
});
