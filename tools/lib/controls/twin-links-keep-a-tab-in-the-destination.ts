import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ contract }) => ({
  id: "twin-links-keep-a-tab-in-the-destination",
  plants: "a twin link keeps a tab inside its href, so java\\tscript: survives as a link the URL parser reads as javascript:",
  mutations: [
    {
      file: "tools/lib/html-to-md.ts",
      find: 'const linkTarget = (href: string | undefined) => (href || "").replace(/[\\t\\n\\r]/g, "");',
      replace: 'const linkTarget = (href: string | undefined) => href || "";',
    },
  ],
  run: contract("contract-twins-never-link-an-executing-scheme"),
  expect: /seed 1963, case 0:/,
});
