// Oxc minifier ablation in the shape of `vitest doctor`: hold OXC_MINIFY_OPTIONS
// fixed, flip ONE knob per candidate, and measure what ships.
//
//   bun run build                                   stages the readable twins this reads
//   bun docs/experiments/dependency-doctor/oxc.ts   RUNS=25 by default
//
// Inputs: the 27 client scripts' readable twins in .build/public, minified the
// way build step 3 falls back to when a file has no fresh pick.
// Metric: summed Brotli q11 bytes (the wire) beside raw bytes, and minify time
// as the median of RUNS interleaved rounds after one untimed warmup.
// Control: "baseline (repeat)" runs the baseline twice, so the time noise floor
// sits in the table beside every delta.
// Oracle: every output re-parses with acorn as the browser loads it (a module
// when it carries import or export) and keeps its registry marker.
import { readFileSync } from "node:fs";
import { brotliCompressSync, constants } from "node:zlib";
import { parse } from "acorn";
import { minifySync } from "oxc-minify";
import type { MinifyOptions } from "oxc-minify";
import { minifiedScripts } from "../../../tools/lib/client-assets.ts";
import { OXC_MINIFY_OPTIONS } from "../../../tools/lib/oxc-minify-options.ts";

const ROOT = new URL("../../../", import.meta.url).pathname;
const RUNS = Number(process.env.RUNS ?? 25);

const inputs = minifiedScripts().map(({ file, twin, marker, module }) => {
  const src = readFileSync(`${ROOT}.build/public${twin}`, "utf8");
  return { file, marker, module, src, runsAsModule: module || /^(export|import) /m.test(src) };
});

const base: MinifyOptions = OXC_MINIFY_OPTIONS;
const compress = OXC_MINIFY_OPTIONS.compress;
const candidates: Record<string, MinifyOptions> = {
  "baseline": base,
  "baseline (repeat)": base,
  "compress: false": { ...base, compress: false },
  "mangle: false": { ...base, mangle: false },
  "mangle.toplevel: true": { ...base, mangle: { toplevel: true } },
  "removeWhitespace: false": { ...base, codegen: { removeWhitespace: false, legalComments: "none" } },
  "compress.target: es2020": { ...base, compress: { ...compress, target: "es2020" } },
  "compress.unused: false": { ...base, compress: { ...compress, unused: false } },
  "compress.joinVars: false": { ...base, compress: { ...compress, joinVars: false } },
  "compress.sequences: false": { ...base, compress: { ...compress, sequences: false } },
  "compress.dropConsole: true": { ...base, compress: { ...compress, dropConsole: true } },
  "compress.maxIterations: 1": { ...base, compress: { ...compress, maxIterations: 1 } },
};

type Reading = { raw: number; brotli: number; ms: number; broken: string[] };

const measure = (options: MinifyOptions): Reading => {
  const reading: Reading = { raw: 0, brotli: 0, ms: 0, broken: [] };
  for (const input of inputs) {
    // Build step 3 mangles a module's top level; keep that unless the candidate turns mangling off.
    const perFile = input.module ? { ...options, module: true, mangle: options.mangle === false ? false : { toplevel: true } } : options;
    const started = performance.now();
    const result = minifySync(input.file.endsWith(".js") ? input.file : `${input.file}.js`, input.src, perFile);
    reading.ms += performance.now() - started;
    if (result.errors.length) {
      reading.broken.push(`${input.file}: ${result.errors[0].message}`);
      continue;
    }
    try {
      parse(result.code, { ecmaVersion: "latest", sourceType: input.runsAsModule ? "module" : "script" });
    } catch (error) {
      reading.broken.push(`${input.file}: reparse ${String(error)}`);
    }
    if (input.marker && !result.code.includes(input.marker)) reading.broken.push(`${input.file}: lost marker ${input.marker}`);
    reading.raw += result.code.length;
    reading.brotli += brotliCompressSync(result.code, { params: { [constants.BROTLI_PARAM_QUALITY]: 11 } }).length;
  }
  return reading;
};

const names = Object.keys(candidates);
const times = new Map<string, number[]>(names.map((name) => [name, []]));
const sizes = new Map<string, Reading>();
measure(base); // untimed warmup: napi load, JIT, page cache
for (let round = 0; round < RUNS; round++) {
  // Rotate the order each round so no candidate always runs first or last.
  const shift = round % names.length;
  for (const name of [...names.slice(shift), ...names.slice(0, shift)]) {
    const reading = measure(candidates[name]);
    times.get(name)?.push(reading.ms);
    sizes.set(name, reading);
  }
}

const median = (values: number[]) => values.toSorted((a, b) => a - b)[values.length >> 1];
const baseline = sizes.get("baseline");
const baselineMs = median(times.get("baseline") ?? []);
if (!baseline) throw new Error("baseline never ran");
console.log(`${inputs.length} files, ${inputs.reduce((sum, input) => sum + input.src.length, 0)} B of source, ${RUNS} rounds`);
console.log(
  `${"candidate".padEnd(28)}${"brotli B".padStart(9)}${"Δ".padStart(7)}${"raw B".padStart(9)}${"Δ".padStart(8)}${"ms".padStart(6)}${"range".padStart(9)}`,
);
for (const name of names) {
  const reading = sizes.get(name);
  const samples = times.get(name) ?? [];
  if (!reading) continue;
  const range = `${Math.min(...samples).toFixed(0)}-${Math.max(...samples).toFixed(0)}`;
  const broken = reading.broken.length ? `  BROKEN ${reading.broken.length}: ${reading.broken[0]}` : "";
  console.log(
    `${name.padEnd(28)}${String(reading.brotli).padStart(9)}${String(reading.brotli - baseline.brotli).padStart(7)}${String(reading.raw).padStart(9)}${String(reading.raw - baseline.raw).padStart(8)}${median(samples).toFixed(0).padStart(6)}${range.padStart(9)}  (baseline ${baselineMs.toFixed(0)} ms)${broken}`,
  );
}
