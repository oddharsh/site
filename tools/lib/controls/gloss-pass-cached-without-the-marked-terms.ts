import type { ControlFile } from "../controls.ts";

// One of a group; encodebody-dropped-in-workerd.ts says what the group covers.
export const control: ControlFile = ({ contract }) => ({
  id: "gloss-pass-cached-without-the-marked-terms",
  plants: "glossify's alternation cache keys on `only` alone, so a pass built before any term was marked keeps matching marked terms",
  mutations: [
    {
      file: "src/worker/lens.ts",
      find: '  const id = (only ? only.join(",") : "*") + "|" + [...seen].sort().join(",");\n',
      replace: '  const id = only ? only.join(",") : "*";\n',
    },
  ],
  run: contract("contract-lens-glossary-and-robots-compile-once"),
  expect: /glossify marks each term once, longest spelling first, and honours `only`/,
});
