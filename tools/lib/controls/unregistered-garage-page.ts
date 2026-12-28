import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ BUILD }) => ({
  id: "unregistered-garage-page",
  plants: "a new garage page with no site-manifest.json entry",
  gotcha: 79,
  mutations: [{ file: "src/pages/garage/control-probe.html", create: "<!doctype html><title>probe</title><p>probe</p>\n" }],
  run: BUILD,
  expect: /\/garage\/control-probe exists on disk but is not registered in site-manifest\.json/,
});
