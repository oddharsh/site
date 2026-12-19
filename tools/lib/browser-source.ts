// Whitespace-preserving TypeScript erasure for browser islands, keeping comments
// intact in readable `.src.js` twins. Runs in-process with zero Node subprocess:
// under Node 26 it calls `node:module`'s `stripTypeScriptTypes`; under Bun it
// loads `amaro` (the same SWC-based stripper Node embeds). amaro is a direct
// dependency, pinned to spokeshave's version by contract-amaro-matches-spokeshave,
// so `bun build --compile --aot` can compile it from a constant specifier.
import * as nodeModule from "node:module";

type StripFn = (source: string) => string;

let cachedStrip: StripFn | null = null;

function resolveStripper(): StripFn {
  if (cachedStrip) return cachedStrip;
  const native = (nodeModule as { stripTypeScriptTypes?: (code: string, opts?: { mode?: "strip" | "transform" }) => string }).stripTypeScriptTypes;
  if (native) {
    cachedStrip = (source: string) => native(source, { mode: "strip" });
    return cachedStrip;
  }
  const amaro = nodeModule.createRequire(import.meta.url)("amaro") as {
    transformSync: (code: string, opts?: { mode?: "strip-only" | "transform" }) => { code: string };
  };
  cachedStrip = (source: string) => amaro.transformSync(source, { mode: "strip-only" }).code;
  return cachedStrip;
}

/** Path to the active erasure package manifest (for build-cache keying). */
export function eraserVersionPath(): string {
  return nodeModule.createRequire(import.meta.url).resolve("amaro/package.json");
}

function eraseOne(file: string, source: string, strip: StripFn): string {
  if (!file.endsWith(".ts")) return source;
  const original = source.split("\n");
  try {
    return (
      strip(source)
        .split("\n")
        // An erased type declaration leaves a whitespace-only line. Remove only
        // those lines' padding; authored blank lines inside template literals keep
        // their bytes. This also keeps generated HTML free of trailing whitespace.
        .map((line, i) => (/^[\t ]+$/.test(line) && original[i]?.trim() ? "" : line))
        .join("\n")
    );
  } catch (error) {
    throw new Error(`browser TypeScript erasure failed: ${file}: ${(error as Error).message}`, { cause: error });
  }
}

export function browserJavaScripts(sources: ReadonlyMap<string, string>): Map<string, string> {
  if (sources.size === 0) return new Map();
  const strip = resolveStripper();
  const out = new Map<string, string>();
  for (const [file, source] of sources) out.set(file, eraseOne(file, source, strip));
  return out;
}

export function browserJavaScript(source: string, filename: string): string {
  return filename.endsWith(".ts") ? browserJavaScripts(new Map([[filename, source]])).get(filename)! : source;
}
