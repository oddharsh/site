// The build strips browser-island types with amaro (tools/lib/browser-source.ts),
// and spokeshave minifies with amaro too. Until 2026-12-18 the build reached
// amaro through spokeshave's own dependency, by a resolved path, which
// `bun build --compile --aot` refuses to load. amaro is a direct root pin now,
// and this keeps it on spokeshave's version, so a spokeshave bump that moves
// amaro fails here instead of giving the two tools different strippers.
import { ROOT, assert, readFileSync, test } from "./contract-shared.ts";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { eraserVersionPath } from "../lib/browser-source.ts";

const root = fileURLToPath(ROOT);
const json = (path: string) => JSON.parse(readFileSync(path, "utf8"));
const rootPin: unknown = json(join(root, "package.json")).devDependencies?.amaro;
const spokeshaveManifest = createRequire(join(root, "package.json")).resolve("spokeshave/package.json");
const spokeshavePin: unknown = json(spokeshaveManifest).dependencies?.amaro;

test("amaro is an exact root pin equal to spokeshave's", () => {
  assert.match(String(rootPin), /^\d+\.\d+\.\d+$/);
  assert.match(String(spokeshavePin), /^\d+\.\d+\.\d+$/, "spokeshave should pin amaro exactly; a range would let the two drift");
  assert.equal(rootPin, spokeshavePin);
});

test("the stripper and spokeshave load the same amaro version", () => {
  const spokeshaveAmaro = createRequire(spokeshaveManifest).resolve("amaro/package.json");
  assert.equal(json(eraserVersionPath()).version, rootPin);
  assert.equal(json(spokeshaveAmaro).version, rootPin);
});
