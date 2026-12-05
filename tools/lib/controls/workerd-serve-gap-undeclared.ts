import type { ControlFile } from "../controls.ts";

// One of a group; encodebody-dropped-in-workerd.ts says what the group covers.
export const control: ControlFile = (_kit) => ({
  id: "workerd-serve-gap-undeclared",
  plants: "routes:check:workerd loses its /coffee/pick gap, so a row that fails under bare workerd is no longer expected to",
  // The arm's only job is to fail on a row nobody declared; this shows it does
  // on the real oracle run. perf-budget first, since the arm serves its bundle.
  mutations: [
    {
      file: "tools/check-routes-workerd.ts",
      find: '  ["/coffee/pick", { why: "COUNTER binds a class in aadhar-counter (script_name), which serve refuses", link: "https://github.com/oddharsh/site/issues/2041" }],\n',
      replace: "",
    },
  ],
  run: ["sh", "-c", "bun run perf-budget && bun run routes:check:workerd"],
  expect: /NEW +\/coffee\/pick +<- fails under workerd serve/,
});
