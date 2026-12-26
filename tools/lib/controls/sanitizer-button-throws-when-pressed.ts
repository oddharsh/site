import type { ControlFile } from "../controls.ts";

export const control: ControlFile = (_kit) => ({
  id: "sanitizer-button-throws-when-pressed",
  plants: "/garage/horizon's Parse both ways button throws when pressed, which a page read only while it loads never sees",
  gotcha: 108,
  mutations: [
    {
      file: "src/pages/garage/horizon.html",
      find: '      $("san-unsafe").textContent = a.innerHTML',
      replace: '      $("san-missing").textContent = "";\n      $("san-unsafe").textContent = a.innerHTML',
    },
  ],
  run: ["bun", "tools/check-interactions.ts", "--only", "/garage/horizon", "--control", "san-go"],
  expect: /FAIL {2}error {2}\/garage\/horizon {2}button#san-go/,
});
