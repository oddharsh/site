import type { ControlFile } from "../controls.ts";

export const control: ControlFile = (_kit) => ({
  id: "round-trip-output-loses-its-reserved-height",
  plants: "/garage/round-trip's results region loses the height it reserves, so the script that fills it after first paint pushes everything below it down",
  gotcha: 98,
  mutations: [
    {
      file: "src/pages/garage/round-trip.html",
      find: "#rt-out{min-height:443px}\n@media (max-width:640px){.rt-legs,.rt-panes{grid-template-columns:1fr}#rt-out{min-height:904px}}",
      replace: "@media (max-width:640px){.rt-legs,.rt-panes{grid-template-columns:1fr}}",
    },
    // A local fetch answers about 30 ms either side of first paint, and a fill that
    // beats the paint moves nothing: on 2027-01-02 the check read 0.035, then 0.
    {
      file: "src/pages/garage/round-trip.html",
      find: 'Promise.all([fetch("/garage/round-trip.md").then(text), lib])',
      replace: 'Promise.all([new Promise(function(r){ setTimeout(r, 500); }).then(function(){ return fetch("/garage/round-trip.md"); }).then(text), lib])',
    },
  ],
  run: ["bun", "tools/check-browser.ts", "--only", "/garage/round-trip", "--viewport", "desktop"],
  expect: /FAIL {2}shift {2}\/garage\/round-trip {2}/,
});
