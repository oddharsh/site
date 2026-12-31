import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ contract }) => ({
  id: "body-stylesheet-holds-the-first-frame",
  gotcha: 118,
  plants: "the build stops refusing a stylesheet in the body, which holds first paint for its download",
  mutations: [
    { file: "tools/photos/gen-desktop-partial.ts", find: '<link\\b(?=[^>]*\\brel="stylesheet")(?![^>]*\\bmedia="print")[^>]*>|<script', replace: "<script" },
  ],
  run: contract("contract-the-shell-holds-its-first-frame"),
  expect: /an in-body stylesheet passed/,
});
