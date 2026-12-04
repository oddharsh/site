import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ contract }) => ({
  id: "ssrf-floor-refuses-names-starting-fc-or-fd",
  plants: "the unique-local check tests the host string for an fc or fd prefix, so it refuses fdic.gov and fcbarcelona.com along with fd00::1",
  mutations: [
    {
      file: "src/worker/lib/public-fetch.ts",
      find: "if (/^f[cd][0-9a-f]{2}:/.test(h)) return true;",
      replace: 'if (h.startsWith("fc") || h.startsWith("fd")) return true;',
    },
  ],
  run: contract("contract-public-fetch-keeps-fc-and-fd-names-public"),
  expect: /seed 64512, case 0: https:\/\/FCf\.com\/ was refused/,
});
