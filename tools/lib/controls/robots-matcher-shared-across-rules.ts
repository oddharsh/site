import type { ControlFile } from "../controls.ts";

// One of a group; encodebody-dropped-in-workerd.ts says what the group covers.
export const control: ControlFile = ({ contract }) => ({
  id: "robots-matcher-shared-across-rules",
  plants: "the robots matcher cache keys on nothing, so every rule tests the first rule's pattern",
  mutations: [
    {
      file: "src/worker/lib/robots.ts",
      find: "  let match = RULE_MATCHERS.get(rule);\n  if (!match) RULE_MATCHERS.set(rule, (match = compilePattern(rule.pattern)));\n",
      replace: "  let match = RULE_MATCHERS.get(RULE_MATCHERS);\n  if (!match) RULE_MATCHERS.set(RULE_MATCHERS, (match = compilePattern(rule.pattern)));\n",
    },
  ],
  run: contract("contract-lens-glossary-and-robots-compile-once"),
  expect: /one parsed robots.txt answers every path and bot by its own rules/,
});
