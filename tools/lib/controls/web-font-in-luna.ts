import type { ControlFile } from "../controls.ts";

export const control: ControlFile = ({ BUILD }) => ({
  id: "web-font-in-luna",
  plants: "luna.css downloads a face through @font-face url(), breaking the zero-font-bytes law",
  mutations: [
    {
      file: "src/styles/luna.css",
      find: '@property --taskbar-h{syntax:"<length>";inherits:true;initial-value:30px}',
      replace: '@property --taskbar-h{syntax:"<length>";inherits:true;initial-value:30px}\n@font-face{font-family:Probe;src:url(/probe.woff2)}',
    },
  ],
  run: BUILD,
  expect: /luna\.css: @font-face with url\(\)/,
});
