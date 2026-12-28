import type { ControlFile } from "../controls.ts";

export const control: ControlFile = (_kit) => ({
  id: "sanitizer-demo-parses-on-load",
  plants: "/garage/horizon's Sanitizer demo parses its default onerror= markup into the page on load, so every visit logs a script-src-attr violation",
  gotcha: 99,
  mutations: [
    {
      file: "src/pages/garage/horizon.html",
      find: '    });\n\n    on("tc39-go", () => {',
      replace: '    });\n    $("san-unsafe").innerHTML = $("san-in").value;\n\n    on("tc39-go", () => {',
    },
  ],
  run: ["bun", "tools/check-browser.ts", "--only", "/garage/horizon", "--viewport", "desktop"],
  expect: /FAIL {2}csp {4}\/garage\/horizon {2}script-src-attr/,
});
