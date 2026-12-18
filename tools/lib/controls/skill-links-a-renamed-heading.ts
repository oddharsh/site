import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ contract }) => ({
  id: "skill-links-a-renamed-heading",
  plants: "a skill links to a heading its target doc no longer has",
  mutations: [
    {
      file: "docs/MAINTENANCE.md",
      find: "## Rotate Cal's calendar or approval secret",
      replace: "## Rotate Cal's secrets",
    },
  ],
  run: contract("contract-skills-point-at-what-exists"),
  expect: /\.claude\/skills\/release\/SKILL\.md: links to #rotate-cals-calendar-or-approval-secret in docs\/MAINTENANCE\.md, which has no heading by that name/,
});
