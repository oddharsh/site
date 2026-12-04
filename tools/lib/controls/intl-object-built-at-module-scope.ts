import type { ControlFile } from "../controls.ts";

// One of a group; encodebody-dropped-in-workerd.ts says what the group covers.
export const control: ControlFile = ({ contract }) => ({
  id: "intl-object-built-at-module-scope",
  plants: "guestbook.ts builds its Intl.Segmenter at module scope again, so ICU loads on every isolate's startup",
  gotcha: 92,
  mutations: [
    {
      file: "src/worker/guestbook.ts",
      find: "let graphemes: Intl.Segmenter | undefined;\n",
      replace: "let graphemes: Intl.Segmenter | undefined = new Intl.Segmenter();\n",
    },
  ],
  run: contract("contract-no-intl-object-at-module-scope"),
  expect: /importing every Worker module builds no Intl object/,
});
