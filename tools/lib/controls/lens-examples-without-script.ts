import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ contract }) => ({
  id: "lens-examples-without-script",
  plants: "Lens example controls stop being links without JavaScript",
  mutations: [
    { file: "src/worker/lens.ts", find: '<a class="lx-chip" data-url="${esc(target)}"', replace: '<button class="lx-chip" data-url="${esc(target)}"' },
  ],
  run: contract("contract-lens-examples-are-real-links"),
  expect: /all eight Lens examples must be links with scan URLs/,
});
