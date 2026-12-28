import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ BUILD }) => ({
  id: "conflict-marker-in-garage-page",
  plants: "a rebase leaves a conflict marker in a served page (the 2026-07-27 compression.html residue)",
  mutations: [
    {
      file: "src/pages/garage/compression.html",
      find: '<script type="application/json" id="luq-data">',
      replace: '<<<<<<< HEAD\n<script type="application/json" id="luq-data">',
    },
  ],
  run: BUILD,
  expect: /compression\.html:\d+: git conflict marker in a served file/,
});
