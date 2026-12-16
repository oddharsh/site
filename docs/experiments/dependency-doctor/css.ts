// CSS minifier doctor: Lightning CSS's own knobs one at a time, then other
// engines and bespoke passes on the same inputs.
//
//   CSS_CAPTURE_DIR=/tmp/css-in BUILD_CACHE=0 bun run build   capture every input build minifies
//   CSS_ENGINES_DIR=/tmp/css-engines bun docs/experiments/dependency-doctor/css.ts /tmp/css-in
//
// Inputs: every (filename, source) pair tools/lib/css-parse.ts minified during
// one uncached build, with the build's @custom-media definitions appended.
// Metric: summed Brotli q11 bytes per input, the proxy for the wire (pages and
// /a/ stylesheets also get dictionary deltas, which this ignores).
// Control: "baseline (repeat)".
// Oracle, two levels:
//   1. safe: the output passes parseCss itself (no new warnings, tolerated
//      selectors kept, gotcha 82's timeline shorthand absent).
//   2. same: re-minified by Lightning with the baseline options, it equals the
//      baseline's own output, so the candidate only respelled what Lightning
//      already normalizes. A "differs" input changed structure (merged, reordered
//      or dropped rules) and needs a browser check before it can ship.
import { readdirSync, readFileSync } from "node:fs";
import { brotliCompressSync, constants } from "node:zlib";
import { Features, transform } from "lightningcss";
import { parseCss, tightenCss as tighten } from "../../../tools/lib/css-parse.ts";
import { reorder } from "./css-order.ts";

type Input = { filename: string; source: string };
type Minifier = (input: Input) => Promise<string> | string;

const dir = process.argv[2];
if (!dir) throw new Error("usage: css.ts <capture dir>");
const inputs: Input[] = readdirSync(dir)
  .filter((name) => name.endsWith(".json"))
  .sort()
  .map((name) => JSON.parse(readFileSync(`${dir}/${name}`, "utf8")));

const CUSTOM_MEDIA = readFileSync(new URL("../../../src/styles/custom-media.css", import.meta.url), "utf8");
const brotli = (text: string) => brotliCompressSync(text, { params: { [constants.BROTLI_PARAM_QUALITY]: 11 } }).length;
const version = (major: number, minor = 0) => (major << 16) | (minor << 8);

const lightning =
  (extra: Record<string, unknown> = {}) =>
  (input: Input) =>
    Buffer.from(
      transform({
        filename: input.filename,
        code: Buffer.from(input.source + "\n" + CUSTOM_MEDIA),
        minify: true,
        drafts: { customMedia: true },
        include: Features.CustomMediaQueries,
        ...extra,
      }).code,
    ).toString();

const baseline = lightning();
// Every other engine gets Lightning's UNMINIFIED output, so custom media is
// already resolved and the engine is the only variable.
const resolved = lightning({ minify: false });

// esbuild, csso, clean-css and cssnano are not dependencies of the site; install them beside the harness:
//   mkdir $CSS_ENGINES_DIR && cd $CSS_ENGINES_DIR && bun add --exact clean-css cssnano csso esbuild postcss
const ENGINES = process.env.CSS_ENGINES_DIR;
if (!ENGINES) throw new Error("set CSS_ENGINES_DIR to the folder holding clean-css and cssnano");
const { transform: esbuildTransform } = await import(`${ENGINES}/node_modules/esbuild/lib/main.js`);
const csso = await import(`${ENGINES}/node_modules/csso/lib/index.js`);
const { default: CleanCSS } = await import(`${ENGINES}/node_modules/clean-css/index.js`);
const { default: postcss } = await import(`${ENGINES}/node_modules/postcss/lib/postcss.mjs`);
const { default: cssnano } = await import(`${ENGINES}/node_modules/cssnano/src/index.js`);
const { default: advanced } = await import(`${ENGINES}/node_modules/cssnano/src/presets/advanced.js`);
const nano = (preset: unknown, from: Minifier) => async (input: Input) =>
  (await postcss([cssnano(preset ? { preset } : {})]).process(await from(input), { from: undefined })).css;
const clean = (level: number) => (input: Input) => {
  const out = new CleanCSS({ level }).minify(resolved(input));
  if (out.errors.length) throw new Error(out.errors.join("; "));
  return out.styles;
};
const bunMinify = async (input: Input) => {
  const path = `${dir}/../bun-entry.css`;
  await Bun.write(path, resolved(input));
  const out = await Bun.build({ entrypoints: [path], minify: true });
  if (!out.success) throw new Error(out.logs.map((log) => log.message).join("\n"));
  return out.outputs[0].text();
};

const candidates: Record<string, Minifier> = {
  "baseline": baseline,
  "baseline (repeat)": baseline,
  "minify: false": resolved,
  "targets: current majors": lightning({ targets: { chrome: version(156), safari: version(26), firefox: version(150), edge: version(156) } }),
  "targets: widely available": lightning({ targets: { chrome: version(120), safari: version(17, 2), firefox: version(121), edge: version(120) } }),
  "lightning twice": (input) => lightning()({ ...input, source: baseline(input) }),
  "bun build --minify": bunMinify,
  "esbuild": async (input) => (await esbuildTransform(resolved(input), { loader: "css", minify: true })).code.trim(),
  "csso": (input) => csso.minify(resolved(input)).css,
  "csso, no restructure": (input) => csso.minify(resolved(input), { restructure: false }).css,
  "lightning > csso": (input) => csso.minify(baseline(input)).css,
  "csso > lightning": (input) => lightning()({ ...input, source: csso.minify(resolved(input)).css }),
  "clean-css level 1": clean(1),
  "clean-css level 2": clean(2),
  "cssnano default": nano(undefined, resolved),
  "cssnano advanced": nano(advanced, resolved),
  "lightning > cssnano default": nano(undefined, baseline),
  "sort selectors": (input) => reorder(baseline(input), { selectors: true, declarations: false }),
  "sort declarations (guarded)": (input) => reorder(baseline(input), { selectors: false, declarations: true }),
  "sort both": (input) => reorder(baseline(input), { selectors: true, declarations: true }),
  "tighten values": (input) => tighten(baseline(input)),
  "lightning > csso, no restructure": (input) => csso.minify(baseline(input), { restructure: false }).css,
  "csso, no restructure > tighten": (input) => tighten(csso.minify(resolved(input), { restructure: false }).css),
  "lightning > csso nr > tighten": (input) => tighten(csso.minify(baseline(input), { restructure: false }).css),
  "tighten values > sort selectors": (input) => reorder(tighten(baseline(input)), { selectors: true, declarations: false }),
};

// One verdict per input. An unsafe output counts at the baseline's size in the
// total, since a pick would fall back to Lightning there.
type Verdict = "same" | "reordered" | "differs" | "unsafe";
type Cell = { verdict: Verdict; brotli: number; raw: number; why?: string };
const OUT = process.env.CSS_DOCTOR_OUT;
const both = { selectors: true, declarations: true };
const canonical = inputs.map((input) => baseline(input));
const table = new Map<string, Cell[]>();
for (const [name, minify] of Object.entries(candidates)) {
  const cells: Cell[] = [];
  for (const [index, input] of inputs.entries()) {
    let out: string;
    try {
      out = await minify(input);
      parseCss(input.filename, out);
    } catch (error) {
      cells.push({ verdict: "unsafe", brotli: Infinity, raw: Infinity, why: `${input.filename}: ${String(error).slice(0, 110)}` });
      continue;
    }
    if (OUT) await Bun.write(`${OUT}/${name.replace(/[^\w]+/g, "-")}/${index}.css`, out);
    const renormalized = lightning()({ ...input, source: out });
    // "reordered": sorting both sides agrees, so only order moved.
    const verdict: Verdict =
      renormalized === canonical[index] ? "same" : reorder(renormalized, both) === reorder(canonical[index], both) ? "reordered" : "differs";
    cells.push({ verdict, brotli: brotli(out), raw: out.length });
  }
  table.set(name, cells);
}

const base = table.get("baseline");
if (!base) throw new Error("baseline never ran");
const count = (cells: Cell[], verdict: Verdict) => cells.filter((cell) => cell.verdict === verdict).length;
const total = (cells: Cell[], key: "brotli" | "raw") => cells.reduce((sum, cell, index) => sum + (cell.verdict === "unsafe" ? base[index][key] : cell[key]), 0);
const baseBrotli = total(base, "brotli");
const baseRaw = total(base, "raw");
console.log(`${inputs.length} inputs, ${inputs.reduce((sum, input) => sum + input.source.length, 0)} B of source; unsafe inputs count at the baseline's size`);
console.log(`${"candidate".padEnd(30)}${"brotli B".padStart(9)}${"Δ".padStart(8)}${"raw Δ".padStart(9)}${"wins".padStart(6)}  same/reordered/differs/unsafe`);
for (const [name, cells] of table) {
  const wins = cells.filter((cell, index) => cell.brotli < base[index].brotli).length;
  const brotliTotal = total(cells, "brotli");
  const verdicts = `${count(cells, "same")}/${count(cells, "reordered")}/${count(cells, "differs")}/${count(cells, "unsafe")}`;
  const firstUnsafe = cells.find((cell) => cell.why)?.why ?? "";
  console.log(
    `${name.padEnd(30)}${String(brotliTotal).padStart(9)}${String(brotliTotal - baseBrotli).padStart(8)}${String(total(cells, "raw") - baseRaw).padStart(9)}${String(wins).padStart(6)}  ${verdicts}  ${firstUnsafe}`,
  );
}

// Per input, the smallest candidate whose verdict is in `allowed`: what a pick
// file would ship under that level of proof.
const pick = (allowed: readonly Verdict[]) => {
  let sum = 0;
  const by = new Map<string, number>();
  for (const index of inputs.keys()) {
    let best = base[index].brotli;
    let winner = "baseline";
    for (const [name, cells] of table) {
      const cell = cells[index];
      if (allowed.includes(cell.verdict) && cell.brotli < best) {
        best = cell.brotli;
        winner = name;
      }
    }
    sum += best;
    by.set(winner, (by.get(winner) ?? 0) + 1);
  }
  const winners = [...by]
    .sort((a, b) => b[1] - a[1])
    .map(([name, n]) => `${name} ${n}`)
    .join(", ");
  console.log(`pick [${allowed.join(", ")}]: ${sum} B (${sum - baseBrotli}); ${winners}`);
};
pick(["same"]);
pick(["same", "reordered"]);
pick(["same", "reordered", "differs"]);
