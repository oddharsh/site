import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ contract }) => ({
  id: "skill-points-at-a-moved-file",
  plants: "a skill names a repo path that no longer exists",
  mutations: [
    {
      file: ".claude/skills/verify/SKILL.md",
      find: "Don't run `tools/verify-routes.ts` against dev.",
      replace: "Don't run `tools/verify-route.ts` against dev.",
    },
  ],
  run: contract("contract-skills-point-at-what-exists"),
  expect: /\.claude\/skills\/verify\/SKILL\.md: `tools\/verify-route\.ts` matches no file in the repo/,
});
