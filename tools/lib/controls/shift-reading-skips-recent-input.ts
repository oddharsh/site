import type { ControlFile } from "../controls.ts";

export const control: ControlFile = (_kit) => ({
  id: "shift-reading-skips-recent-input",
  plants:
    "browser:check skips layout shifts marked hadRecentInput, which Chrome sets on a shift within 500 ms of input, so a phone page that moves right after load reads 0",
  gotcha: 102,
  mutations: [
    {
      file: "tools/check-browser.ts",
      find: "      seen.shift += entry.value;",
      replace: "      if (entry.hadRecentInput) continue;\n      seen.shift += entry.value;",
    },
  ],
  run: ["bun", "tools/check-browser.ts", "--only", "/search", "--viewport", "phone"],
  expect: /browser:check is BLIND\. shift: a 300px block pushed in above \/search's content read 0 at/,
});
