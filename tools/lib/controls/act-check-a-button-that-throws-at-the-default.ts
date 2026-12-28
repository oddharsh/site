import type { ControlFile } from "../controls.ts";

// The crash act:check missed on 2026-11-27 (gotcha 142). A minifier bug
// overwrote `bank`, so the flash button threw at the slider's default of 7 and
// returned early once the slider had been moved to 0. The minifier no longer
// makes that mistake (oxc-minify 0.163.0, read 2026-12-15), so this overwrites
// the variable in the page.
export const control: ControlFile = (_kit) => ({
  id: "act-check-a-button-that-throws-at-the-default",
  plants: "the flash button on /lwe/fuse throws while the version slider is at its default, and is quiet once the slider has moved to its far end",
  gotcha: 142,
  mutations: [{ file: "src/pages/lwe/fuse.html", find: "var was=floor;floor=v;draw();", replace: "var was=floor;floor=v;bank=was;draw();" }],
  run: ["bun", "tools/check-interactions.ts", "--only", "/lwe/fuse"],
  expect: /FAIL {2}error {2}\/lwe\/fuse {2}button#fz-flash .*appendChild is not a function/,
});
