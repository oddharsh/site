// worker-bundle.ts: bundle the staged site Worker into the one file wrangler
// uploads. Bun.build joins the modules, unminified, and oxc minifies the result
// with the options every client script ships with. Wrangler runs with
// `noBundle` (wrangler.config.ts) and uploads these bytes as they are.
//
// WHY NOT WRANGLER'S ESBUILD. Measured 2026-12-06 on the same staged tree, gzip
// -9 of the Worker: esbuild 318.24 KiB; Rolldown 313.36; Bun.build plus oxc
// 313.01. Crossing layout with minifier showed the minifier is the difference:
// oxc took 6.0 to 6.3 KiB off either bundler's layout, and its renaming alone
// was 4.9 KiB of that. Startup CPU (`wrangler check startup`, 15 to 20
// interleaved runs each, two rounds) did not separate the three. Bun is the
// pinned toolchain and oxc-minify is already a root pin, so this adds neither.
// The Worker never reaches a browser: what it buys is one minifier across the
// site and a smaller upload, not visitor latency.
//
// TWO SOURCE MAPS, ONE UPLOADED. Bun maps the bundle to the staged modules and
// oxc maps the minified file to the bundle. composeSourceMaps folds them into
// one map from the minified file to the staged modules, which is what wrangler
// uploads (`uploadSourceMaps`) so Workers Logs frames name source lines. A
// segment oxc emits for a column the bundle never mapped is dropped rather than
// guessed (tools/tests/contract-the-worker-bundle-composes-its-maps.test.ts).
import { decode, encode } from "@jridgewell/sourcemap-codec";
import type { SourceMapMappings, SourceMapSegment } from "@jridgewell/sourcemap-codec";
import { minifySync } from "oxc-minify";
import { mkdir, realpath, writeFile } from "node:fs/promises";
import { basename, dirname } from "node:path";
import { OXC_MINIFY_OPTIONS } from "./oxc-minify-options.ts";

type RawMap = { version: number; sources: string[]; sourcesContent?: (string | null)[]; names: string[]; mappings: string };

// The Worker is one ES module with no globals another file finds by name, so
// unlike a client script it parses as a module and renames its top level. Its
// exports keep their names: the runtime resolves the default handler, the
// CachedPages entrypoint and the CensusWorkflow class by export name.
export const WORKER_OXC_OPTIONS = { ...OXC_MINIFY_OPTIONS, module: true, mangle: { toplevel: true }, sourcemap: true } as const;

// A segment that points into a source: four fields, or five with a name. A
// one-field segment marks generated code with no source.
type Positioned = [number, number, number, number] | [number, number, number, number, number];
const positioned = (seg: SourceMapSegment): seg is Positioned => seg.length >= 4;

// The last segment on `line` that starts at or before `column`, the same
// greatest-lower-bound rule a stack-trace symbolicator applies.
const lowerBound = (line: SourceMapSegment[] | undefined, column: number): SourceMapSegment | undefined => {
  if (!line) return undefined;
  let lo = 0;
  let hi = line.length - 1;
  let found: SourceMapSegment | undefined;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (line[mid][0] <= column) {
      found = line[mid];
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return found;
};

// outer maps the final file to the intermediate one; inner maps the
// intermediate file to the sources. The result maps the final file straight to
// inner's sources, carrying inner's sources, contents and names.
export function composeSourceMaps(outer: RawMap, inner: RawMap): RawMap {
  const innerLines = decode(inner.mappings);
  const names: string[] = [];
  const nameIndex = new Map<string, number>();
  const nameOf = (name: string): number => {
    let i = nameIndex.get(name);
    if (i === undefined) {
      i = names.push(name) - 1;
      nameIndex.set(name, i);
    }
    return i;
  };
  const lines: SourceMapMappings = decode(outer.mappings).map((segments) => {
    const out: SourceMapSegment[] = [];
    for (const seg of segments) {
      if (!positioned(seg)) continue;
      const hit = lowerBound(innerLines[seg[2]], seg[3]);
      if (!hit || !positioned(hit)) continue;
      // inner's name is the source identifier; outer's is the bundle's, which
      // is the same text because Bun.build does not rename. Prefer inner's.
      const name = hit.length === 5 ? inner.names[hit[4]] : seg.length === 5 ? outer.names[seg[4]] : undefined;
      out.push(name === undefined ? [seg[0], hit[1], hit[2], hit[3]] : [seg[0], hit[1], hit[2], hit[3], nameOf(name)]);
    }
    return out;
  });
  return { version: 3, sources: inner.sources, sourcesContent: inner.sourcesContent, names, mappings: encode(lines) };
}

// Bun.build lists a metafile's inputs in the order its parser threads finish,
// so two builds of one tree wrote the same entries in different orders
// (build:equivalence, seed 1, 2026-12-06) while the bundle stayed identical.
// Sorted by path, the file is a function of the tree like the rest of .build.
type Metafile = { inputs: Record<string, unknown>; outputs: Record<string, { inputs: Record<string, unknown>; [field: string]: unknown }> };
const byKey = <T>(record: Record<string, T>): Record<string, T> => Object.fromEntries(Object.entries(record).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
export const sortedMetafile = (meta: Metafile): Metafile => ({
  inputs: byKey(meta.inputs),
  outputs: byKey(Object.fromEntries(Object.entries(meta.outputs).map(([name, out]) => [name, { ...out, inputs: byKey(out.inputs) }]))),
});

// Writes outFile, outFile.map and bundle-meta.json (Bun's metafile, which has
// esbuild's shape) beside it. Map sources are relative to outFile's directory,
// as wrangler's were (`../src/worker/index.ts` from .build/worker/).
// `minify: false` writes Bun's readable output as is, for `bun run dev`
// (tools/dev.ts), so stack traces and the inspector show source lines.
export async function bundleWorker(entry: string, outFile: string, opts: { minify: boolean } = { minify: true }): Promise<{ bytes: number; modules: number }> {
  const outDir = dirname(outFile);
  const name = basename(outFile);
  // Bun realpaths each source but takes the relative path against outdir as
  // given, so an outdir reached through a symlink (macOS's /var/folders tmpdir
  // is /private/var) wrote `../../../private/var/...` into the map. Resolving
  // outdir the same way keeps sources at `../lib.ts`; the contract test's
  // two-module case fails without it on macOS.
  await mkdir(outDir, { recursive: true });
  const built = await Bun.build({
    entrypoints: [entry],
    outdir: await realpath(outDir),
    naming: name,
    target: "browser",
    format: "esm",
    minify: false,
    sourcemap: "external",
    metafile: true,
    // The two runtime namespaces workerd provides. Nothing in the Worker
    // imports an npm package at runtime (perf-budget's metafile listing has no
    // node_modules input), so conditions only matter if one arrives.
    external: ["cloudflare:*", "node:*"],
    conditions: ["workerd", "worker", "browser"],
  });
  if (!built.success) throw new Error(`worker-bundle: Bun.build failed: ${built.logs.map(String).join("; ")}`);
  const js = built.outputs.find((o) => o.kind === "entry-point");
  const map = built.outputs.find((o) => o.kind === "sourcemap");
  if (!js || !map || !built.metafile) throw new Error("worker-bundle: Bun.build returned no entry point, source map or metafile");

  if (!opts.minify) {
    const code = `${await js.text()}\n//# sourceMappingURL=${name}.map\n`;
    await Promise.all([writeFile(outFile, code), writeFile(`${outFile}.map`, await map.text())]);
    return { bytes: Buffer.byteLength(code), modules: Object.keys(built.metafile.inputs).length };
  }
  const minified = minifySync(name, await js.text(), WORKER_OXC_OPTIONS);
  if (minified.errors.length) throw new Error(`worker-bundle: oxc failed: ${minified.errors.map((e) => e.message).join("; ")}`);
  if (!minified.map) throw new Error("worker-bundle: oxc returned no source map");
  const composed = composeSourceMaps(minified.map as RawMap, JSON.parse(await map.text()));

  // Wrangler finds the map through this comment when it uploads a file it did
  // not bundle (scanSourceMaps in the pinned wrangler's cli.js); without it,
  // upload_source_maps uploads nothing.
  const code = `${minified.code}\n//# sourceMappingURL=${name}.map\n`;
  await Promise.all([
    writeFile(outFile, code),
    writeFile(`${outFile}.map`, JSON.stringify(composed)),
    writeFile(`${outDir}/bundle-meta.json`, JSON.stringify(sortedMetafile(built.metafile))),
  ]);
  return { bytes: Buffer.byteLength(code), modules: Object.keys(built.metafile.inputs).length };
}
