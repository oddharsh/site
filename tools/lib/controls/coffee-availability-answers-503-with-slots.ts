import type { ControlFile } from "../controls.ts";

// This control and two others (run-error-echoes-the-command-unescaped and
// mcp-parameter-loses-its-description) plant a defect in one route handler each
// and run the suite the way validate does on a PR: narrowed by the traced input map. Each
// handler reaches 1 to 6 test files since gotcha 111, so a selection that
// dropped the one test pinning it would pass here. In the controls job the
// map is the nightly one; with no map, `run` falls back to the whole suite,
// which proves only that the test catches the defect.
export const control: ControlFile = ({ contract, NARROWED }) => ({
  id: "coffee-availability-answers-503-with-slots",
  plants: "the /coffee/availability.json handler answers 503 when slots are open, so the booking widget reads the calendar as down",
  gotcha: 111,
  mutations: [{ file: "src/worker/coffee.ts", find: "const status = payload.available ? 200 : 503;", replace: "const status = 503;" }],
  run: NARROWED,
  expect:
    /contract-site-search-photo-query-and-the-utility-shells\.test\.ts:\n[\s\S]*\(fail\) coffee availability reuses the booking slot calculation and returns a safe shape/,
});
