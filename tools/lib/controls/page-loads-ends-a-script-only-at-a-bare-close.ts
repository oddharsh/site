import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ contract }) => ({
  id: "page-loads-ends-a-script-only-at-a-bare-close",
  plants: "pageLoads ends an inline script only at </script>, so </script > runs it on and an /a/ path in the prose after it counts as an import (91fc3551)",
  mutations: [
    { file: "tools/lib/user-bytes.ts", find: '([\\\\s\\\\S]*?)${closeTagSource("script")}`, "gi");', replace: '([\\\\s\\\\S]*?)<\\\\/script>`, "gi");' },
  ],
  run: contract("contract-raw-text-ends-agree-across-readers"),
  expect: /seed 2449225041, case 0, close "<\/ScRiPT\\t\\n bar>", pageLoads/,
});
