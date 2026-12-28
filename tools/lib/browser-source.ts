// Whitespace-preserving TypeScript erasure for browser islands, keeping comments
// intact in readable `.src.js` twins. Runs in-process with zero Node subprocess:
// under Node 26 it calls `node:module`'s `stripTypeScriptTypes`; under Bun it
// loads `amaro` (the same SWC-based stripper Node embeds). amaro is a direct
// dependency, pinned to spokeshave's version by contract-amaro-matches-spokeshave,
// so `bun build --compile --aot` can compile it from a constant specifier.
import * as nodeModule from "node:module";
import { asRecord, asText } from "../../src/worker/lib/parse.ts";

type StripFn = (source: string) => string;

type Stripper = { strip: StripFn; identity: string };

let cachedStripper: Stripper | null = null;

function resolveStripper(): Stripper {
  if (cachedStripper) return cachedStripper;
  const native = (nodeModule as { stripTypeScriptTypes?: (code: string, opts?: { mode?: "strip" | "transform" }) => string }).stripTypeScriptTypes;
  if (native) {
    // Node's embedded amaro moves with Node, not with the root pin.
    const embedded: string | undefined = process.versions.amaro;
    cachedStripper = {
      strip: (source: string) => native(source, { mode: "strip" }),
      identity: `node:module amaro ${embedded ?? `of node ${process.version}`}`,
    };
    return cachedStripper;
  }
  const require = nodeModule.createRequire(import.meta.url);
  const transformSync = asRecord(require("amaro"))?.transformSync;
  if (!(transformSync instanceof Function)) throw new Error("amaro exports no transformSync; reinstall with bun install --frozen-lockfile");
  const version = asText(asRecord(require("amaro/package.json"))?.version);
  if (version === null) throw new Error("amaro/package.json carries no version");
  const strip = (source: string): string => {
    const code = asRecord(transformSync(source, { mode: "strip-only" }))?.code;
    const text = asText(code) ?? (code === "" ? "" : null);
    if (text === null) throw new Error(`amaro transformSync returned no code string, got ${JSON.stringify(code)}`);
    return text;
  };
  cachedStripper = { strip, identity: `amaro ${version}` };
  return cachedStripper;
}

/** The stripper this runtime erases with, for the build cache's key. */
export function eraserIdentity(): string {
  return resolveStripper().identity;
}

/** Path to the root amaro pin's manifest, the stripper Bun erases with. */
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
        // An erased type declaration leaves a whitespace-only line, or since
        // amaro 2.0 a `;` and padding when it opened a statement (the `;` keeps
        // the next line from joining the previous one). Trim only lines erasure
        // changed; authored lines inside template literals keep their bytes.
        // This also keeps generated HTML free of trailing whitespace.
        .map((line, i) => (line !== original[i] && /^[\t ]*;?[\t ]*$/.test(line) ? line.trimEnd() : line))
        .join("\n")
    );
  } catch (error) {
    throw new Error(`browser TypeScript erasure failed: ${file}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
}

export function browserJavaScripts(sources: ReadonlyMap<string, string>): Map<string, string> {
  if (sources.size === 0) return new Map();
  const { strip } = resolveStripper();
  const out = new Map<string, string>();
  for (const [file, source] of sources) out.set(file, eraseOne(file, source, strip));
  return out;
}

export function browserJavaScript(source: string, filename: string): string {
  if (!filename.endsWith(".ts")) return source;
  const erased = browserJavaScripts(new Map([[filename, source]])).get(filename);
  if (erased === undefined) throw new Error(`browser TypeScript erasure returned nothing for ${filename}`);
  return erased;
}
