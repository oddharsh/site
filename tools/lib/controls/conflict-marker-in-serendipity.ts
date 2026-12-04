import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ BUILD }) => ({
  id: "conflict-marker-in-serendipity",
  plants: "a conflict marker in serendipity/, the root the scan read 0 files of while it looked for .js",
  gotcha: 79,
  // Inside a template literal, so the module still parses and only the scan
  // can catch it. Planted as bare code, Bun's parser failed the build first,
  // which read WRONG REASON on the tree before #1390 instead of BLIND.
  mutations: [
    {
      file: "serendipity/serendipity.ts",
      find: '  return `<!doctype html><html lang="en"><head>',
      replace: '  return `<!doctype html><html lang="en"><head>\n<<<<<<< HEAD',
    },
  ],
  run: BUILD,
  expect: /serendipity\/serendipity\.ts:\d+: git conflict marker in a served file/,
});
