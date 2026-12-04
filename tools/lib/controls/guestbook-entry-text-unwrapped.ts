import type { ControlFile } from "../controls.ts";

export const control: ControlFile = (_kit) => ({
  id: "guestbook-entry-text-unwrapped",
  plants: "a guestbook entry's visitor text can't break inside a word, so the seeded 280-character unbroken note drags /guestbook sideways on a phone",
  gotcha: 125,
  mutations: [
    {
      file: "src/worker/guestbook.ts",
      find: "border-bottom: 1px solid var(--rule); overflow-wrap: anywhere; }",
      replace: "border-bottom: 1px solid var(--rule); }",
    },
  ],
  run: ["node", "tools/check-browser.ts", "--only", "/guestbook", "--viewport", "phone"],
  expect: /FAIL {2}scroll \/guestbook {2}320px: main#main\.content is \d+px in a 288px box: .*blockquote\.\S+ text \+\d+px/,
});
