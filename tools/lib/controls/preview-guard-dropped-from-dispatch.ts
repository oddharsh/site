import type { ControlFile } from "../controls.ts";

// One of a group; encodebody-dropped-in-workerd.ts says what the group covers.
export const control: ControlFile = ({ contract }) => ({
  id: "preview-guard-dropped-from-dispatch",
  plants: "the dispatcher stops calling the preview guard, so a POST on a preview URL reaches its handler",
  mutations: [
    {
      file: "src/worker/dispatch.ts",
      find: "      const denied = previewDenial(pathname, request.method);\n      if (denied) return denied;\n",
      replace: "",
    },
  ],
  run: contract("contract-the-dispatch-pipeline"),
  expect: /a POST on a preview is refused/,
});
