// ── the Worker bundle maps every minified token back to its source line ──────
//
// Build step 9 bundles the Worker with Bun.build and minifies it with oxc, and
// each emits its own source map. Workers Logs symbolicates a frame with the
// ONE map wrangler uploads, which it finds through the bundle's trailing
// `//# sourceMappingURL=` comment and nothing else (gotcha 128). A composed map
// that pointed into Bun's intermediate file, or a bundle without the comment,
// would deploy fine and leave every stack frame pointing at minified code.
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decode, encode } from "@jridgewell/sourcemap-codec";
import { assert, test } from "./contract-shared.ts";
import { bundleWorker, composeSourceMaps, sortedMetafile } from "../lib/worker-bundle.ts";

test("composition looks each segment up in the inner map, and drops what it cannot place", () => {
  const inner = {
    version: 3,
    sources: ["a.ts"],
    sourcesContent: ["src"],
    names: ["fromSource"],
    mappings: encode([
      [
        [0, 0, 5, 2],
        [4, 0, 5, 9, 0],
        [8, 0, 6, 0],
      ],
    ]),
  };
  const outer = {
    version: 3,
    sources: ["index.js"],
    names: ["fromBundle"],
    mappings: encode([
      [
        [0, 0, 0, 0], // lands on inner's first segment
        [3, 0, 0, 6, 0], // inside inner's second segment, which carries a name
        [7, 0, 0, 9, 0], // inside the third, which has none: outer's name stands
        [9, 0, 1, 0], // inner has no line 1: dropped, never guessed
        [12], // maps nothing: dropped
      ],
    ]),
  };
  const composed = composeSourceMaps(outer, inner);
  assert.deepEqual(composed.sources, ["a.ts"]);
  assert.deepEqual(composed.sourcesContent, ["src"]);
  assert.deepEqual(composed.names, ["fromSource", "fromBundle"]);
  assert.deepEqual(decode(composed.mappings), [
    [
      [0, 0, 5, 2],
      [3, 0, 5, 9, 0],
      [7, 0, 6, 0, 1],
    ],
  ]);
});

test(
  "a bundled two-module Worker names its map and maps minified code to the source line",
  { skip: typeof Bun === "undefined" && "Bun.build needs Bun" },
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "worker-bundle-"));
    writeFileSync(join(dir, "lib.ts"), `export function shout(who: string): string {\n  const message = "hello " + who;\n  return message.toUpperCase();\n}\n`);
    // Request fields and two calls keep `shout` a function in the output: oxc
    // 0.163.0 folds a lone `shout("a")` to `HELLO A`, leaving no call to map.
    writeFileSync(
      join(dir, "entry.ts"),
      `import { shout } from "./lib.ts";\nexport default { fetch: (request: Request) => new Response(shout(request.url) + shout(request.method)) };\n`,
    );
    const { modules } = await bundleWorker(join(dir, "entry.ts"), join(dir, "out/index.js"));
    assert.equal(modules, 2);

    const code = readFileSync(join(dir, "out/index.js"), "utf8");
    assert.ok(code.endsWith("\n//# sourceMappingURL=index.js.map\n"), "wrangler uploads no map for a bundle without this comment");
    assert.ok(!code.includes("shout") && !code.includes("message"), "oxc renamed nothing; the minifier did not run");

    const map = JSON.parse(readFileSync(join(dir, "out/index.js.map"), "utf8"));
    assert.deepEqual(map.sources, ["../lib.ts", "../entry.ts"], "sources are relative to the bundle, as wrangler's were");
    const [line] = decode(map.mappings);
    const at = (column: number) => line.findLast((seg) => seg[0] <= column);
    // `.toUpperCase` sits at lib.ts line 3, column 18 (1-based): 0-based 2, 17.
    const method = code.indexOf("toUpperCase");
    assert.ok(method >= 0, `oxc folded the fixture's call away, so there is nothing to map; make its input opaque again: ${code}`);
    assert.deepEqual(at(method)?.slice(1, 4), [0, 2, 17]);
    // The call to the renamed function carries the source name it had.
    const callee = code.search(/\w+\(\w+\.url\)/);
    assert.ok(callee >= 0, `oxc inlined the fixture's call, so there is no callee to map: ${code}`);
    const call = at(callee);
    assert.equal(map.names[call?.[4] ?? -1], "shout");
  },
);

test("the metafile is written in path order, whatever order Bun's parser threads finished in", () => {
  const sorted = sortedMetafile({ inputs: { "b.ts": 2, "a.ts": 1 }, outputs: { "./index.js": { bytes: 9, inputs: { "b.ts": 2, "a.ts": 1 } } } });
  assert.equal(JSON.stringify(sorted), '{"inputs":{"a.ts":1,"b.ts":2},"outputs":{"./index.js":{"bytes":9,"inputs":{"a.ts":1,"b.ts":2}}}}');
});
