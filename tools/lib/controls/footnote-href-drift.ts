import type { ControlFile } from "../controls.ts";

export const control: ControlFile = (_kit) => ({
  id: "footnote-href-drift",
  plants: "a footnote whose marker href no longer matches its note, so the hover bubble shows stale text",
  mutations: [
    {
      file: "src/pages/control-footnote.html",
      create: '<p>Body<a class="note-ref" href="#Old note.">1</a>.</p><ol class="footnotes"><li id="New note.">New note.</li></ol>\n',
    },
  ],
  run: ["bun", "tools/check-page-contracts.ts"],
  expect: /footnote marker 1's href "#Old note\." doesn't match footnote 1's id "New note\."/,
});
