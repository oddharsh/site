import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ contract, NARROWED }) => ({
  id: "inbox-mail-prints-the-author-unescaped",
  plants: "the /inbox mail island prints a webmention's author without escaping it, so a sender's name can carry markup",
  gotcha: 111,
  mutations: [
    {
      file: "src/worker/inbox.ts",
      find: '<span class="oe-from">${esc(m.author || "someone")}</span>',
      replace: '<span class="oe-from">${m.author || "someone"}</span>',
    },
  ],
  run: NARROWED,
  expect: /contract-inbox-and-census-are-built-documents\.test\.ts:\n[\s\S]*\(fail\) the two islands carry the marker and their cache policies/,
});
