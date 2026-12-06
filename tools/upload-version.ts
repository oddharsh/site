// Upload the site Worker as a new VERSION through the Cloudflare REST API, with
// no wrangler at runtime. It does what `bun run deploy:version` (`wrangler
// versions upload`) does: sync .build/public through an assets upload session,
// then POST the bundle and its metadata to /workers/scripts/<name>/versions. A
// version moves no traffic; Cloudflare serves it only at its preview URL.
//
// A PROTOTYPE, started 2026-12-06 to measure whether the release path could
// leave wrangler. It is not wired into CI or Workers Builds, and nothing calls
// it but a person. tools/upload-version-diff.ts is its oracle: it records what
// wrangler sends to a stub API and what this sends, and lists every difference.
//
//   bun tools/upload-version.ts                 dry: print the plan, touch no network
//   bun tools/upload-version.ts --out <dir>     dry, and write metadata.json, manifest.json and the bundle
//   bun tools/upload-version.ts --live          upload (CLOUDFLARE_API_TOKEN with Workers Scripts Edit)
//
// It reads .build/ as `bun run build` leaves it and never builds; run the build
// first. It never creates a resource: the only writes are the asset upload
// session and the version itself, and `bindings_inherit=strict` makes the API
// refuse a version whose secret it can't inherit rather than invent one.
//
// What wrangler does that this skips, each a pre-check before the upload: the
// CI tag match (WORKERS_CI only), the remote secret-override warning, the
// Workflow ownership check (`checkWorkflowConflicts`), retries with backoff on
// each request, and the single-file asset upload mode a session JWT can ask
// for, which this refuses rather than ignores.
import { readdirSync, readFileSync, lstatSync, mkdirSync, writeFileSync } from "node:fs";
import { extname, join } from "node:path";
import { parseArgs } from "node:util";
import { blake3 } from "./lib/blake3.ts";
import { REPO } from "./lib/site-config.ts";
import { asRecord, asText } from "../src/worker/lib/parse.ts";

export const API = "https://api.cloudflare.com/client/v4";

// wrangler 4.171.0 sends this header only when the Worker exports a Workflow
// (`WORKFLOW_EXPORTS_SCRIPT_API_DATE`); without it the API rejects the
// `exports.<Name>.type = "workflow"` entry. Recheck on a wrangler bump.
const WORKFLOW_EXPORTS_SCRIPT_API_DATE = "2026-11-09";
// Cloudflare's per-asset ceiling, which wrangler enforces before the upload.
const MAX_ASSET_BYTES = 25 * 1024 * 1024;
// wrangler's bulk upload concurrency (BULK_UPLOAD_CONCURRENCY).
const UPLOAD_CONCURRENCY = 3;

type ManifestEntry = { hash: string; size: number };
type Module = { name: string; type: string; bytes: Uint8Array<ArrayBuffer> };

export type Plan = {
  accountId: string;
  scriptName: string;
  /** The version metadata with `assets.jwt` empty; upload() fills it from the session. */
  metadata: Record<string, unknown> & {
    bindings: Record<string, unknown>[];
    compatibility_date: string;
    assets: { jwt: string; config: Record<string, unknown> };
  };
  manifest: Record<string, ManifestEntry>;
  /** Manifest hash to the file it names and the Content-Type its upload part carries. */
  files: Map<string, { path: string; contentType: string }>;
  modules: Module[];
  headers: Record<string, string>;
};

const need = (value: unknown, what: string): Record<string, unknown> => {
  const record = asRecord(value);
  if (!record) throw new Error(`upload-version: ${what} is not an object`);
  return record;
};
const text = (value: unknown, what: string): string => {
  const s = asText(value);
  if (s === null) throw new Error(`upload-version: ${what} is not a string`);
  return s;
};

/** One API binding per `env` entry, in the order wrangler's createWorkerUploadForm emits the types. */
function apiBindings(env: Record<string, unknown>, scriptName: string): Record<string, unknown>[] {
  const ORDER = [
    "inherit",
    "plain_text",
    "kv_namespace",
    "durable_object_namespace",
    "workflow",
    "r2_bucket",
    "d1",
    "ratelimit",
    "analytics_engine",
    "browser",
    "analytics",
    "ai",
    "images",
    "version_metadata",
    "assets",
  ];
  const out: Record<string, unknown>[] = [];
  for (const [name, raw] of Object.entries(env)) {
    const b = need(raw, `env.${name}`);
    switch (b.type) {
      case "secret":
        out.push({ name, type: "inherit" });
        break;
      case "text":
        out.push({ name, type: "plain_text", text: text(b.value, `env.${name}.value`) });
        break;
      case "kv":
        out.push({ name, type: "kv_namespace", namespace_id: text(b.id, `env.${name}.id`) });
        break;
      case "durable-object": {
        const owner = text(b.worker, `env.${name}.worker`);
        out.push({
          name,
          type: "durable_object_namespace",
          class_name: text(b.exportName, `env.${name}.exportName`),
          ...(owner !== scriptName && { script_name: owner }),
        });
        break;
      }
      case "workflow":
        out.push({
          type: "workflow",
          name,
          workflow_name: text(b.name, `env.${name}.name`),
          class_name: text(b.exportName, `env.${name}.exportName`),
          script_name: text(b.worker, `env.${name}.worker`),
        });
        break;
      case "r2":
        out.push({ name, type: "r2_bucket", bucket_name: text(b.name, `env.${name}.name`) });
        break;
      case "d1":
        out.push({ name, type: "d1", database_id: text(b.id, `env.${name}.id`) });
        break;
      case "rate-limit": {
        const simple = need(b.simple, `env.${name}.simple`);
        out.push({ name, type: "ratelimit", namespace_id: text(b.namespace, `env.${name}.namespace`), simple: { limit: simple.limit, period: simple.period } });
        break;
      }
      case "analytics-engine-dataset":
        out.push({ name, type: "analytics_engine", dataset: text(b.name, `env.${name}.name`) });
        break;
      case "browser":
      case "analytics-sql":
      case "ai":
      case "images":
      case "version-metadata":
      case "assets": {
        const type = { browser: "browser", "analytics-sql": "analytics", ai: "ai", images: "images", "version-metadata": "version_metadata", assets: "assets" }[
          b.type
        ];
        out.push({ name, type });
        break;
      }
      default:
        throw new Error(
          `upload-version: env.${name} has binding type ${JSON.stringify(b.type)}, which this prototype does not map; teach it rather than dropping the binding`,
        );
    }
  }
  return out.sort((x, y) => ORDER.indexOf(String(x.type)) - ORDER.indexOf(String(y.type)));
}

function apiExports(exportsDecl: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [name, raw] of Object.entries(exportsDecl)) {
    const e = need(raw, `exports.${name}`);
    if (e.type === "worker") out[name] = { type: "worker", cache: { enabled: need(e.cache, `exports.${name}.cache`).enabled } };
    else if (e.type === "workflow") out[name] = { type: "workflow", name: text(e.name, `exports.${name}.name`) };
    else throw new Error(`upload-version: exports.${name} has type ${JSON.stringify(e.type)}; this prototype maps worker and workflow exports only`);
  }
  return out;
}

/**
 * A matcher for the subset of .assetsignore syntax the site uses: comments,
 * blank lines, `/anchored` names, and bare names that match a path segment at
 * any depth (gitignore semantics, which wrangler gets from the `ignore`
 * package). Anything else throws, so a new pattern can't be silently misread.
 */
function assetsIgnore(directory: string): (relative: string) => boolean {
  const lines = ["/.assetsignore", "/_redirects", "/_headers"];
  try {
    lines.push(...readFileSync(join(directory, ".assetsignore"), "utf8").split(/\r?\n/));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const anchored = new Set<string>();
  const anywhere = new Set<string>();
  for (const raw of lines) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    const name = line.startsWith("/") ? line.slice(1) : line;
    if (/[*?[\]!\\/]/.test(name))
      throw new Error(`upload-version: .assetsignore pattern ${JSON.stringify(line)} needs a full gitignore matcher; this prototype takes bare names only`);
    (line.startsWith("/") ? anchored : anywhere).add(name);
  }
  return (relative) => {
    const segments = relative.split("/");
    return anchored.has(segments[0]) || segments.some((s) => anywhere.has(s));
  };
}

/**
 * The Content-Type wrangler's upload part carries: the `mime` package's type,
 * with `; charset=utf-8` on text/*, or `application/null` when mime has none.
 * Bun.file().type is a second mime table, and it calls every type it doesn't
 * know application/octet-stream. tools/upload-version-diff.ts compares the two
 * over every staged file; MIME_OVERRIDES holds each extension where they parted
 * on 2026-12-06 (40 .jxl tiles, 1 .bin). A new extension can part them again,
 * and only the differential says so.
 */
const MIME_OVERRIDES: Record<string, string | null> = { jxl: "image/jxl", bin: "application/octet-stream" };
function contentType(path: string): string {
  const ext = extname(path).slice(1).toLowerCase();
  let type: string | null = Object.hasOwn(MIME_OVERRIDES, ext) ? MIME_OVERRIDES[ext] : Bun.file(path).type.split(";")[0];
  if (type === "application/octet-stream" && !Object.hasOwn(MIME_OVERRIDES, ext)) type = null;
  if (type === null) return "application/null";
  return type.startsWith("text/") ? `${type}; charset=utf-8` : type;
}

function assetManifest(directory: string) {
  const ignored = assetsIgnore(directory);
  const manifest: Record<string, ManifestEntry> = {};
  const files = new Map<string, { path: string; contentType: string }>();
  for (const relative of readdirSync(directory, { recursive: true, encoding: "utf8" }).sort()) {
    if (ignored(relative)) continue;
    const path = join(directory, relative);
    const stat = lstatSync(path);
    if (stat.isSymbolicLink() || stat.isDirectory()) continue;
    if (stat.size > MAX_ASSET_BYTES) throw new Error(`upload-version: ${relative} is ${stat.size} bytes, over the ${MAX_ASSET_BYTES}-byte asset limit`);
    const bytes = readFileSync(path);
    const hash = Buffer.from(blake3(Buffer.from(bytes.toString("base64") + extname(path).slice(1))))
      .toString("hex")
      .slice(0, 32);
    manifest[`/${relative}`] = { hash, size: stat.size };
    files.set(hash, { path, contentType: contentType(path) });
  }
  return { manifest, files };
}

/** wrangler's `package_dependencies`: the root manifest's pinned packages and the version installed. */
function packageDependencies(): Record<string, string>[] | undefined {
  const pkg = need(JSON.parse(readFileSync(join(REPO, "package.json"), "utf8")), "package.json");
  const all = { ...asRecord(pkg.dependencies), ...asRecord(pkg.devDependencies) };
  const out: Record<string, string>[] = [];
  for (const [name, spec] of Object.entries(all)) {
    const packageJsonVersion = text(spec, `package.json dependency ${name}`);
    if (/^(workspace|catalog|file|link):/.test(packageJsonVersion)) continue;
    let installed: Record<string, unknown> | null;
    try {
      installed = asRecord(JSON.parse(readFileSync(join(REPO, "node_modules", name, "package.json"), "utf8")));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    const installedVersion = asText(installed?.version);
    if (installedVersion) out.push({ name, packageJsonVersion, installedVersion });
  }
  return out.length > 0 ? out : undefined;
}

/** Bundle the staged Worker with Bun.build: one ESM module, `cloudflare:*` external, minified, linked map. */
async function bundle(entrypoint: string, tooling: Record<string, unknown>): Promise<Module[]> {
  if (tooling.keepNames !== false)
    throw new Error("upload-version: wrangler.config.ts keepNames is not false; Bun.build has no keep-names transform to match it");
  const result = await Bun.build({
    entrypoints: [join(REPO, entrypoint)],
    target: "browser",
    format: "esm",
    minify: tooling.minify === true,
    sourcemap: tooling.uploadSourceMaps === true ? "linked" : "none",
    external: ["cloudflare:*"],
    conditions: ["workerd", "worker", "browser"],
    naming: "index.js",
  });
  if (!result.success) throw new AggregateError(result.logs, "upload-version: Bun.build failed");
  const modules: Module[] = [];
  for (const output of result.outputs) {
    if (output.kind === "entry-point")
      modules.push({ name: "index.js", type: "application/javascript+module", bytes: new Uint8Array(await output.arrayBuffer()) });
    else if (output.kind === "sourcemap")
      modules.push({ name: "index.js.map", type: "application/source-map", bytes: new Uint8Array(await output.arrayBuffer()) });
    else throw new Error(`upload-version: Bun.build emitted a ${output.kind} (${output.path}); the upload takes one module and its map`);
  }
  return modules;
}

export async function plan(): Promise<Plan> {
  const top = need((await import(join(REPO, "cloudflare.config.ts"))).default, "cloudflare.config.ts default export");
  const tooling = need((await import(join(REPO, "wrangler.config.ts"))).default, "wrangler.config.ts default export");
  const worker = need(top.worker, "worker");
  const scriptName = text(worker.name, "worker.name");
  const assets = need(worker.assets, "worker.assets");
  const cache = need(worker.cache, "worker.cache");
  const exportsDecl = need(worker.exports ?? {}, "worker.exports");
  const directory = join(REPO, text(tooling.assetsDirectory, "wrangler.config.ts assetsDirectory"));

  const { manifest, files } = assetManifest(directory);
  const exports = apiExports(exportsDecl);
  const hasWorkflowExport = Object.values(exports).some((e) => need(e, "export").type === "workflow");
  const config: Record<string, unknown> = { html_handling: assets.htmlHandling, run_worker_first: assets.runWorkerFirst };
  for (const file of ["_redirects", "_headers"]) {
    try {
      config[file] = readFileSync(join(directory, file), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  const dependencies = packageDependencies();
  return {
    accountId: text(top.accountId, "accountId"),
    scriptName,
    metadata: {
      main_module: "index.js",
      bindings: apiBindings(need(worker.env ?? {}, "worker.env"), scriptName),
      compatibility_date: text(worker.compatibilityDate, "worker.compatibilityDate"),
      compatibility_flags: worker.compatibilityFlags ?? [],
      exports,
      // wrangler's keepSecrets: true and keepVars: false, so a secret set with
      // `versions secret put` survives the version and a dashboard var doesn't.
      keep_bindings: ["secret_text", "secret_key"],
      annotations: {},
      assets: { jwt: "", config },
      cache_options: { enabled: cache.enabled, cross_version_cache: cache.crossVersionCache },
      ...(dependencies && { package_dependencies: dependencies }),
    },
    manifest,
    files,
    modules: await bundle(text(worker.entrypoint, "worker.entrypoint"), tooling),
    headers: hasWorkflowExport ? { "Cloudflare-Workers-Script-Api-Date": WORKFLOW_EXPORTS_SCRIPT_API_DATE } : {},
  };
}

type Api = { base: string; token: string };

async function call(api: Api, path: string, init: RequestInit & { bearer?: string } = {}): Promise<Record<string, unknown>> {
  const res = await fetch(`${api.base}${path}`, {
    ...init,
    headers: { authorization: `Bearer ${init.bearer ?? api.token}`, ...(init.headers as Record<string, string>) },
    signal: AbortSignal.timeout(120_000),
  });
  const body = asRecord(await res.json().catch(() => null));
  if (!res.ok || body?.success !== true) {
    const errors = Array.isArray(body?.errors) ? body.errors.map((e) => `${String(asRecord(e)?.code)} ${String(asRecord(e)?.message)}`).join("; ") : "";
    throw new Error(`upload-version: ${init.method ?? "GET"} ${path}: HTTP ${res.status} ${errors}`);
  }
  return need(body.result, `${path} result`);
}

function jwtClaims(jwt: string): Record<string, unknown> {
  return need(JSON.parse(Buffer.from(jwt.split(".")[1] ?? "", "base64url").toString("utf8")), "assets session JWT claims");
}

/** Upload the plan's assets and then the version. Returns the new version's id. */
export async function upload(p: Plan, api: Api): Promise<{ versionId: string }> {
  const account = `/accounts/${p.accountId}`;
  const session = await call(api, `${account}/workers/scripts/${p.scriptName}/assets-upload-session`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ manifest: p.manifest }),
  });
  const sessionJwt = text(session.jwt, "assets session jwt");
  if (jwtClaims(sessionJwt).wrangler_single_asset_uploads === true)
    throw new Error("upload-version: the session asked for single-file uploads, which this prototype does not implement");
  const buckets = (Array.isArray(session.buckets) ? session.buckets : []).map((b, i) => {
    if (!Array.isArray(b)) throw new Error(`upload-version: assets bucket ${i} is not a list`);
    return b.map((hash) => text(hash, `assets bucket ${i} entry`));
  });

  let completion = buckets.flat().length === 0 ? sessionJwt : "";
  const pending = [...buckets];
  async function drain(): Promise<void> {
    for (let bucket = pending.shift(); bucket !== undefined; bucket = pending.shift()) {
      const form = multipart(
        bucket.map((hash) => {
          const file = p.files.get(hash);
          if (!file) throw new Error(`upload-version: the API asked for ${hash}, which the manifest does not name`);
          return { name: hash, filename: hash, type: file.contentType, body: readFileSync(file.path).toString("base64") };
        }),
      );
      const result = await call(api, `${account}/workers/assets/upload?base64=true`, {
        method: "POST",
        body: form.body,
        headers: { "content-type": form.contentType },
        bearer: sessionJwt,
      });
      completion = asText(result.jwt) || completion;
    }
  }
  await Promise.all(Array.from({ length: UPLOAD_CONCURRENCY }, drain));
  if (completion === "") throw new Error("upload-version: every bucket uploaded and no completion token came back");

  const form = multipart([
    { name: "metadata", body: JSON.stringify({ ...p.metadata, assets: { ...p.metadata.assets, jwt: completion } }) },
    ...p.modules.map((m) => ({ name: m.name, filename: m.name, type: m.type, body: m.bytes })),
  ]);
  const version = await call(api, `${account}/workers/scripts/${p.scriptName}/versions?bindings_inherit=strict`, {
    method: "POST",
    body: form.body,
    headers: { ...p.headers, "content-type": form.contentType },
  });
  return { versionId: text(version.id, "version id") };
}

type Part = { name: string; filename?: string; type?: string; body: string | Uint8Array };

/**
 * A multipart/form-data body built by hand, because a part's Content-Type is
 * what Cloudflare serves an asset with and Bun's FormData rewrites it:
 * application/json goes out as application/json;charset=utf-8 (bun 1.4.6,
 * 226 JSON assets in the 2026-12-06 differential).
 */
function multipart(parts: Part[]): { body: Uint8Array<ArrayBuffer>; contentType: string } {
  const boundary = `----upload-version-${crypto.randomUUID()}`;
  const chunks: Buffer[] = [];
  for (const part of parts) {
    if (!/^[\w.-]+$/.test(part.name)) throw new Error(`upload-version: form part name ${JSON.stringify(part.name)} would need quoting`);
    const disposition = `form-data; name="${part.name}"${part.filename === undefined ? "" : `; filename="${part.filename}"`}`;
    const type = part.type === undefined ? "" : `Content-Type: ${part.type}\r\n`;
    chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: ${disposition}\r\n${type}\r\n`), Buffer.from(part.body), Buffer.from("\r\n"));
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return { body: new Uint8Array(Buffer.concat(chunks)), contentType: `multipart/form-data; boundary=${boundary}` };
}

async function previewUrl(p: Plan, api: Api, versionId: string): Promise<string> {
  const { subdomain } = await call(api, `/accounts/${p.accountId}/workers/subdomain`);
  return `https://${versionId.slice(0, 8)}-${p.scriptName}.${text(subdomain, "workers.dev subdomain")}.workers.dev`;
}

const gzipBytes = (bytes: Uint8Array<ArrayBuffer>) => Bun.gzipSync(bytes).length;

function summary(p: Plan): string {
  const sizes = p.modules.map((m) => `${m.name} ${m.bytes.length} B (gzip ${gzipBytes(m.bytes)} B, bun zlib)`);
  return [
    `${p.scriptName}: ${Object.keys(p.manifest).length} assets, ${p.metadata.bindings.length} bindings, compat ${p.metadata.compatibility_date}`,
    ...sizes,
  ].join("\n");
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { live: { type: "boolean" }, out: { type: "string" } }, strict: true });
  const p = await plan();
  console.log(summary(p));
  if (values.out) {
    mkdirSync(values.out, { recursive: true });
    writeFileSync(join(values.out, "metadata.json"), `${JSON.stringify(p.metadata, null, 2)}\n`);
    writeFileSync(join(values.out, "manifest.json"), `${JSON.stringify(p.manifest, null, 2)}\n`);
    for (const m of p.modules) writeFileSync(join(values.out, m.name), m.bytes);
    console.log(`wrote ${values.out}`);
  }
  if (values.live) {
    const token = process.env.CLOUDFLARE_API_TOKEN;
    if (!token) throw new Error("upload-version: --live needs CLOUDFLARE_API_TOKEN");
    const api = { base: API, token };
    const { versionId } = await upload(p, api);
    console.log(`version ${versionId}\npreview ${await previewUrl(p, api, versionId)}`);
  } else if (!values.out) {
    console.log(
      JSON.stringify(
        { ...p.metadata, bindings: p.metadata.bindings.length, assets: { ...p.metadata.assets, config: Object.keys(p.metadata.assets.config) } },
        null,
        2,
      ),
    );
  }
}
