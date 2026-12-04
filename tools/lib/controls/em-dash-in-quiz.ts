import type { ControlFile } from "../controls.ts";

export const control: ControlFile = (_kit) => ({
  id: "em-dash-in-quiz",
  plants: "an em dash in a quiz question, which the house voice bans",
  gotcha: 32,
  mutations: [
    {
      file: "src/pages/garage/compression.html",
      find: 'and gets \\"gzip, br\\". What does that value tell you?"',
      replace: 'and gets \\"gzip, br\\" — what does that value tell you?"',
    },
  ],
  run: ["bun", "tools/check-page-contracts.ts"],
  expect: /contains em dashes/,
});
