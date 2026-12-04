import type { ControlFile } from "../controls.ts";

export const control: ControlFile = (_kit) => ({
  id: "lint-reads-an-eslint-config",
  plants: 'an eslint.config.js beside bunfig.toml, which flavor = "eslint" lets apply on top of [lint]',
  gotcha: 104,
  mutations: [{ file: "eslint.config.js", create: "export default [];\n" }],
  run: ["bun", "tools/check-bun-lint.ts"],
  expect: /bun lint should read bunfig\.toml's \[lint\] alone \(gotcha 104\), and `bun lint --doctor` exited 2: error: Key "rules"/,
});
