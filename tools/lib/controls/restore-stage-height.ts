import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ contract }) => ({
  id: "restore-stage-height",
  plants: "System Restore drops its explicit mobile list height so #srList shifts the page on hydration",
  mutations: [
    {
      file: "src/worker/updates.ts",
      find: ".sr-list{height:170px;max-height:170px}",
      replace: ".sr-list{max-height:170px}",
    },
  ],
  run: contract("contract-restore-reserves-stage-height"),
  expect: /phone \.sr-list must reserve explicit height before hydration/,
});
