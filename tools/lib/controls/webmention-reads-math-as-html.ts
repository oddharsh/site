import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ contract }) => ({
  id: "webmention-reads-math-as-html",
  plants: "documentContent never opens a region at <math>, so a <style> inside it reads as raw text and its markup as prose",
  mutations: [{ file: "src/worker/webmention.ts", find: "|svg|math|noscript|", replace: "|svg|noscript|" }],
  run: contract("contract-webmention-foreign-content"),
  expect: /8: <style> in math read as raw text/,
});
