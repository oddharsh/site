// Whitespace-preserving TypeScript erasure for browser islands, keeping comments
// intact in readable `.src.js` twins. Runs in-process with zero Node subprocess:
// under Node 26 it calls `node:module`'s `stripTypeScriptTypes`; under Bun it
// loads `amaro` (the same SWC-based stripper Node embeds, pinned via spokeshave).
import * as nodeModule from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

type StripFn = (source: string) => string;

let cachedStrip: StripFn | null = null;

function resolveStripper(): StripFn {
  if (cachedStrip) return cachedStrip;
  const native = (nodeModule as { stripTypeScriptTypes?: (code: string, opts?: { mode?: "strip" | "transform" }) => string }).stripTypeScriptTypes;
  if (native) {
    cachedStrip = (source: string) => native(source, { mode: "strip" });
    return cachedStrip;
  }
  const req = nodeModule.createRequire(import.meta.url);
  let amaroPath: string;
  try {
    const spokeshavePkg = req.resolve("spokeshave/package.json");
    amaroPath = req.resolve("amaro", { paths: [dirname(spokeshavePkg)] });
  } catch {
    amaroPath = req.resolve("amaro");
  }
  const amaro = req(amaroPath) as { transformSync: (code: string, opts?: { mode?: "strip-only" | "transform" }) => { code: string } };
  cachedStrip = (source: string) => amaro.transformSync(source, { mode: "strip-only" }).code;
  return cachedStrip;
}

/** Path to the active erasure package manifest (for build-cache keying). */
export function eraserVersionPath(): string {
  const req = nodeModule.createRequire(import.meta.url);
  try {
    const spokeshavePkg = req.resolve("spokeshave/package.json");
    return req.resolve("amaro/package.json", { paths: [dirname(spokeshavePkg)] });
  } catch {
    return join(dirname(fileURLToPath(import.meta.url)), "browser-source.ts");
  }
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
