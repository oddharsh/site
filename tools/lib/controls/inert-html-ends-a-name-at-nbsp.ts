import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ contract }) => ({
  id: "inert-html-ends-a-name-at-nbsp",
  plants: "inertElementEnd ends a tag name at a non-breaking space, so </script\\u00a0x> closes a script",
  mutations: [
    {
      file: "src/worker/lib/inert-html.ts",
      find: 'const isSpace = (c: string | undefined) => c === " " || c === "\\t" || c === "\\n" || c === "\\f" || c === "\\r";',
      replace: "const isSpace = (c: string | undefined) => c !== undefined && /\\s/.test(c);",
    },
  ],
  run: contract("contract-webmention-a-link-is-only-a-rendered-link"),
  expect: /seed 3042489332, case 17:/,
});
