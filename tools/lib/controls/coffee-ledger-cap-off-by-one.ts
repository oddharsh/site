import type { ControlFile } from "../controls.ts";

export const control: ControlFile = (_kit) => ({
  id: "coffee-ledger-cap-off-by-one",
  plants: "the coffee ledger lets a day take one booking past its daily cap",
  mutations: [
    {
      file: "cal/src/ledger.ts",
      find: 'if (day >= limits.daily || week >= limits.weekly) return "cap";',
      replace: 'if (day > limits.daily || week >= limits.weekly) return "cap";',
    },
  ],
  // cal's suite reads cal/bunfig.toml, so it runs from cal/, with the limit its test script sets.
  run: ["bun", "--cwd=cal", "test", "--timeout=120000", "test/ledger-properties.test.ts"],
  expect: /CapHeld: 2 holders on \d{4}-\d{2}-\d{2}, daily limit 1/,
});
