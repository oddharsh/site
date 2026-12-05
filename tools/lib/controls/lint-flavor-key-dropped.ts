import type { ControlFile } from "../controls.ts";

export const control: ControlFile = (_kit) => ({
  id: "lint-flavor-key-dropped",
  plants: 'bunfig.toml loses flavor = "eslint" while an .oxlintrc.json sits above it, as the main checkout\'s does',
  gotcha: 104,
  mutations: [
    { file: "bunfig.toml", find: '\nflavor = "eslint"\n', replace: "\n" },
    { file: ".oxlintrc.json", create: "{}\n" },
  ],
  run: ["bun", "tools/check-bun-lint.ts"],
  expect: /bun lint should read bunfig\.toml's \[lint\] alone \(gotcha 104\), and `bun lint --doctor` exited 1: error: Cannot use the configuration file/,
});
