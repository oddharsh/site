import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ BUILD }) => ({
  id: "serendipity-min-sentinel-renamed",
  plants: "an edit to the /*min*/ sentinel, so the Worker CSS pass skips Serendipity's literal",
  mutations: [{ file: "serendipity/serendipity.ts", find: "  return `/*min*/", replace: "  return `/*MIN*/" }],
  run: BUILD,
  expect: /worker CSS: found only 0 \/\*min\*\/ literals under serendipity/,
});
