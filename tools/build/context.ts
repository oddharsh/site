// context.ts — shared build I/O, compression caches, HTML inline transforms,
// client-edge helpers, and authored/config scanners for tools/build.ts.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { promisify } from "node:util";
import { brotliCompress, brotliDecompressSync, constants as zlibConstants, zstdDecompressSync } from "node:zlib";
import { minifyHtml as shaveHtml, minifyJs as shaveJs, shaveVersion } from "spokeshave/shave";
import { transport } from "spokeshave/transport";
import { DCZ_ZSTD_LEVEL } from "../../src/worker/lib/dictionary-names.ts";
import { asRecord, asText } from "../../src/worker/lib/parse.ts";
import { sourceDigest } from "../lib/build-cache.ts";
import type { buildCache } from "../lib/build-cache.ts";
import { readDocument } from "../lib/html-to-md.ts";
import { isJsonScriptType, minifyJsonScript } from "../lib/json-script.ts";
import { AUTHORED_ROOTS } from "../lib/served-tree.ts";
import { siteConfig } from "../lib/site-config.ts";
import { inTestsDir } from "../lib/test-roots.ts";
import { zstdCompressDictionaryBatch } from "../lib/zstd-batch.ts";

/** File-write boundary owned by tools/build.ts (the declared staged writer). */
export type BuildIO = {
  write(path: string, data: string | Uint8Array): Promise<void>;
};

export type BuildCache = ReturnType<typeof buildCache>;
export type DictionaryJob = { bytes: Uint8Array; dictionary: Uint8Array };
export type CssMinifier = (filename: string, sourceText: string) => string;

const brotliCompressAsync = promisify(brotliCompress);
const requireFromTools = createRequire(new URL("../build.ts", import.meta.url));

/** Asynchronous brotli q11 encoder over the libuv pool (window 24, RFC 7932 §4). */
export function compressQ11(bytes: Uint8Array, dictionary?: Uint8Array): Promise<Buffer> {
  const options = {
    dictionary,
    params: {
      [zlibConstants.BROTLI_PARAM_QUALITY]: 11,
      [zlibConstants.BROTLI_PARAM_LGWIN]: 24,
      [zlibConstants.BROTLI_PARAM_SIZE_HINT]: bytes.length,
    },
  };
  return brotliCompressAsync(bytes, options);
}

export function digestFile(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

export function toolVersion(pkg: string): string {
  const pkgPath = requireFromTools.resolve(`${pkg}/package.json`);
  const version = asText(asRecord(JSON.parse(readFileSync(pkgPath, "utf8")))?.version);
  if (version === null) throw new Error(`${pkgPath}: version must be a non-empty string`);
  return `${pkg}@${version}`;
}

export function resolveFromTools(spec: string): string {
  return requireFromTools.resolve(spec);
}

/** Creates the cached brotli q11 and zstd raw-dictionary encoders. */
export function createEncoders(cache: BuildCache, runtime: string) {
  // This is a checked-in encoder input, separate from the optional local
  // build cache. Every hit decodes against the final staged bytes.
  const frames = transport(readFileSync(new URL("../../config/shave.pack", import.meta.url)));
  const Q11 = {
    name: `brotli ${frames.version} ${createHash("sha256").update(compressQ11.toString()).digest("hex")} ${runtime}`,
    keyOf: (bytes: Buffer) => [bytes],
    verify: (bytes: Buffer, out: Buffer) => brotliDecompressSync(out).equals(bytes),
    encode: async ([bytes]: Buffer[]) => [frames.twin(bytes) ?? (await compressQ11(bytes))],
  };

  const brotliQ11 = async (bytes: Buffer): Promise<Buffer> => (await cache.many([bytes], Q11))[0];

  const twinHeadStart = (body: string | Buffer): void => {
    brotliQ11(Buffer.isBuffer(body) ? body : Buffer.from(body)).catch(() => {});
  };

  const digests = new WeakMap<Uint8Array, string>();
  const digestOf = (bytes: Uint8Array): string => {
    let d = digests.get(bytes);
    if (!d) digests.set(bytes, (d = createHash("sha256").update(bytes).digest("hex")));
    return d;
  };

  const ZSTD = {
    name: `zstd ${frames.version} level${DCZ_ZSTD_LEVEL} raw-dictionary ${runtime}`,
    keyOf: ({ bytes, dictionary }: DictionaryJob) => [digestOf(dictionary), bytes],
    verify: ({ bytes, dictionary }: DictionaryJob, out: Buffer) => zstdDecompressSync(out, { dictionary }).equals(bytes),
    encode: async (jobs: DictionaryJob[]) => {
      const hits = jobs.map((job) => frames.delta(job));
      const missing = jobs.filter((_, i) => !hits[i]);
      const encoded = await zstdCompressDictionaryBatch(missing);
      let next = 0;
      return hits.map((hit) => hit ?? encoded[next++]);
    },
  };

  const zstdBatch = (jobs: DictionaryJob[]): Promise<Buffer[]> => cache.many(jobs, ZSTD);

  const dcbBatch = (jobs: DictionaryJob[]) =>
    cache.many(jobs, {
      name: `dcb raw dictionary ${Q11.name}`,
      keyOf: ZSTD.keyOf,
      verify: ({ bytes, dictionary }, out) => {
        const options = { dictionary, maxOutputLength: bytes.length };
        return brotliDecompressSync(out, options).equals(bytes);
      },
      encode: (missing) => Promise.all(missing.map(({ bytes, dictionary }) => compressQ11(bytes, dictionary))),
    });
  return { brotliQ11, twinHeadStart, zstdBatch, dcbBatch };
}

// ── client edge helpers ──────────────────────────────────────────────────────

/** Pulls the client-edge declaration body out of luna.css so there is one definition. */
export function clientEdgeDecl(luna: string): string | null {
  const m = /\.window>\.content,\.window>\.body\{(border:\d+px solid (?:#ece9d8|var\(--face,#ece9d8\))[^}]*outline-offset:-\d+px)\}/.exec(luna);
  return m ? m[1] : null;
}

/** The geometry mirror a non-blocking-luna page carries; the edge goes after it. */
export const GEOMETRY_MIRROR = /^([ \t]*)(\.window\s*>\s*\.content(?:\s*,\s*\.window\s*>\s*\.body)?\s*\{[^}]*overflow:\s*auto[^}]*\})[ \t]*$/m;

/** Inserts the client edge right after the geometry mirror, matching the file's spacing. */
export function clientEdgeMirror(source: string, decl: string): string | null {
  const m = GEOMETRY_MIRROR.exec(source);
  if (!m) return null;
  const [, indent, rule] = m;
  const sel = rule.slice(0, rule.indexOf("{")).trim();
  const spaced = sel.includes(" > ");
  const body = spaced ? decl.replace(/([:,])(?! )/g, "$1 ").replace(/;/g, "; ") : decl;
  const line = spaced
    ? `${indent}/* client edge — generated by build.ts from luna.css */\n${indent}${sel} { ${body}; }`
    : `${indent}/* client edge — generated by build.ts from luna.css */\n${indent}${sel}{${body}}`;
  return source.slice(0, m.index + m[0].length) + "\n" + line + source.slice(m.index + m[0].length);
}

// ── authored tree & wrangler config scanners ─────────────────────────────────

export const SERVED_SOURCES = AUTHORED_ROOTS;

export async function servedFiles(filter?: (rel: string) => boolean): Promise<string[]> {
  const out: string[] = [];
  for (const root of SERVED_SOURCES) {
    for (const rel of await readdir(root, { recursive: true })) {
      if (filter && !filter(rel)) continue;
      out.push(`${root}/${rel}`);
    }
  }
  return out;
}

export async function shellFiles(): Promise<string[]> {
  return [
    ...(await readdir("src/client", { recursive: true }))
      .filter((r) => /\.(?:js|ts)$/.test(r) && !r.endsWith(".d.ts") && !inTestsDir(r))
      .map((r) => `src/client/${r}`),
    ...(await readdir("src/styles", { recursive: true })).filter((r) => r.endsWith(".css")).map((r) => `src/styles/${r}`),
  ];
}

export function jsoncStringArray(configSrc: string, key: string): string[] {
  const block = (configSrc.match(new RegExp(`"${key}"\\s*:\\s*\\[([\\s\\S]*?)\\]`)) || [, ""])[1];
  return [...block.replace(/\/\/[^\n]*/g, "").matchAll(/"([^"]+)"/g)].map((m) => m[1]);
}

export function runWorkerFirst(configSrc: string): string[] {
  return jsoncStringArray(configSrc, "run_worker_first");
}

export async function siteConfigText(): Promise<string> {
  return JSON.stringify(await siteConfig(), null, 2);
}

// ── inline HTML block minification ───────────────────────────────────────────

const RAW_HTML_TAGS = new Set(["pre", "script", "style", "textarea"]);

export function findHtmlTagEnd(source: string, start: number): number {
  let quote = "";
  for (let i = start + 1; i < source.length; i++) {
    const ch = source[i];
    if (quote) {
      if (ch === quote) quote = "";
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ">") {
      return i;
    }
  }
  throw new Error("HTML inline transform: unterminated tag at byte " + start);
}

export function scriptType(openTag: string): string {
  const match = openTag.match(/\btype\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>]+))/i);
  return (match ? match[1] || match[2] || match[3] || "" : "").toLowerCase();
}

export function isJavaScriptScript(openTag: string): boolean {
  const type = scriptType(openTag);
  return !type || ["text/javascript", "application/javascript", "text/ecmascript", "application/ecmascript", "module"].includes(type);
}

/** Creates the memoized inline CSS/JS/JSON and HTML transforms plus html-to-md memo. */
export function createHtmlTransforms(cache: BuildCache, minifyCss: CssMinifier) {
  const SHAVE = `shave@${shaveVersion()}`;
  const INLINE_CSS = `${SHAVE} css-parse ${digestFile("tools/lib/css-parse.ts")} custom-media ${digestFile("src/styles/custom-media.css")} ${minifyCss.toString()}`;
  const INLINE_JS = `${SHAVE} inline-js`;
  const DOCUMENT = `${SHAVE} html`;
  const HTML_TO_MD = `html-to-md ${sourceDigest("tools/lib/html-to-md.ts")}`;

  const readDocumentMemo: typeof readDocument = (html, options) =>
    JSON.parse(cache.memo(HTML_TO_MD, [JSON.stringify(options ?? {}), html], () => JSON.stringify(readDocument(html, options))));

  const transformInlineHtmlBlocks = (source: string, label = "src/pages/index.html"): string => {
    let out = "";
    let cursor = 0;

    while (cursor < source.length) {
      const lt = source.indexOf("<", cursor);
      if (lt === -1) {
        out += source.slice(cursor);
        break;
      }

      out += source.slice(cursor, lt);
      if (source.startsWith("<!--", lt)) {
        const end = source.indexOf("-->", lt + 4);
        if (end === -1) throw new Error("HTML inline transform: unterminated comment at byte " + lt);
        out += source.slice(lt, end + 3);
        cursor = end + 3;
        continue;
      }

      const gt = findHtmlTagEnd(source, lt);
      const token = source.slice(lt, gt + 1);
      out += token;
      cursor = gt + 1;

      const match = token.match(/^<\s*(?:(\/)\s*)?([A-Za-z][^\s/>]*)/);
      if (!match || match[1] || !RAW_HTML_TAGS.has(match[2].toLowerCase())) continue;

      const tag = match[2].toLowerCase();
      const close = new RegExp("<\\/\\s*" + tag + "\\s*>", "i").exec(source.slice(cursor));
      if (!close) throw new Error("HTML inline transform: unterminated <" + tag + "> element");
      const closeAt = cursor + close.index;
      const body = source.slice(cursor, closeAt);

      if (tag === "style") {
        out += cache.memo(INLINE_CSS, [body], () => minifyCss(`${label} inline <style>`, body));
      } else if (tag === "script" && isJavaScriptScript(token)) {
        const isModule = scriptType(token) === "module";
        out += cache.memo(INLINE_JS, [String(isModule), body], () => {
          try {
            return shaveJs(body, { module: isModule });
          } catch (error) {
            throw new Error(`${label} inline <script>: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
          }
        });
      } else if (tag === "script" && isJsonScriptType(scriptType(token)) && !body.trim() && /\sdata-src=/i.test(token)) {
        out += body;
      } else if (tag === "script" && isJsonScriptType(scriptType(token))) {
        out += minifyJsonScript(`${label} inline <script type=${scriptType(token)}>`, body);
      } else {
        out += body;
      }

      out += source.slice(closeAt, closeAt + close[0].length);
      cursor = closeAt + close[0].length;
    }

    return out;
  };

  const minifiedPage = (staged: string, rel: string): string => {
    const twinRel = rel.replace(/\.html$/, ".src.html");
    const banner = `<!-- minified at deploy; readable source: /${twinRel} -->\n`;
    const body = transformInlineHtmlBlocks(staged, `public/${rel}`);
    return banner + cache.memo(DOCUMENT, [body], () => shaveHtml(body));
  };

  const inlineProbe = transformInlineHtmlBlocks(
    "<style>/* probe */ .x { color: red; }</style>\n" +
      "<script>/* probe */ const x = 1 + 2;</script>\n" +
      '<script type="application/ld+json">\n{ "x": 1 }\n</script>',
  );
  if (inlineProbe.includes("/* probe */") || !inlineProbe.includes('<script type="application/ld+json">{"x":1}</script>')) {
    throw new Error("inline CSS/JS/JSON transform self-test failed");
  }

  return { readDocumentMemo, transformInlineHtmlBlocks, minifiedPage };
}
