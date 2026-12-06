// The oracle for tools/upload-version.ts: run `wrangler versions upload` and
// the prototype against the same recording stub of the Cloudflare API, then
// list every difference in what the two sent. It needs no credentials and
// touches no real account: both clients talk to a Bun.serve on 127.0.0.1.
//
//   bun tools/upload-version-diff.ts
//
// The stub asks each client to upload EVERY asset, so the comparison covers
// each file's manifest hash, its upload Content-Type (which decides the type
// Cloudflare serves it with) and its bytes, alongside the version metadata,
// the module parts and the request headers. The route oracle can't see most
// of that: it never requests an asset no route serves.
//
// wrangler builds .build/ first (its build.command), and the prototype reads
// that same tree after it. Exits 1 on any difference outside EXPECTED.
import { execFile } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { isDeepStrictEqual } from "node:util";
import { REPO } from "./lib/site-config.ts";
import { wranglerCommand } from "./lib/wrangler-bin.ts";
import { asRecord } from "../src/worker/lib/parse.ts";
import { plan, upload } from "./upload-version.ts";

// Differences that follow from the prototype's design, each with its reason.
const EXPECTED: Record<string, string> = {
  "module index.js bytes": "Bun.build bundles where wrangler runs esbuild; sizes are reported below",
  "module index.js.map bytes": "a different bundler writes a different source map",
  "request GET /workers/services/<name>": "wrangler reads the Worker's tag before uploading; the prototype skips that pre-check",
  "request GET /workers/scripts/<name>/secrets": "wrangler's remote-secret pre-check; bindings_inherit=strict enforces the same on the API",
  "request GET /workflows/<name>": "wrangler's Workflow ownership pre-check (checkWorkflowConflicts)",
  "request GET /workers/workers/<name>": "wrangler reads the preview settings after the upload to print the URL",
};
const BUCKET_FILES = 50;

type Recorded = {
  requests: string[];
  manifest?: Record<string, unknown>;
  assets: Map<string, { contentType: string; digest: bigint | number }>;
  version?: { search: string; apiDate: string | null; metadata: Record<string, unknown>; parts: { name: string; type: string; bytes: Uint8Array }[] };
};

const b64url = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
const jwt = (claims: object) => `${b64url({ alg: "none" })}.${b64url({ exp: 9_999_999_999, ...claims })}.stub`;
const ok = (result: unknown) => Response.json({ success: true, errors: [], messages: [], result });

/**
 * The parts of a multipart/form-data body, with the headers each part was sent
 * with. Request.formData() can't serve here: Bun infers a file part's type from
 * its filename and drops the Content-Type the client wrote (bun 1.4.6, found
 * 2026-12-06 when a planted wrong .avif type compared equal).
 */
async function multipart(req: Request): Promise<{ name: string; type: string | null; bytes: Buffer }[]> {
  const boundary = /boundary=(?:"([^"]+)"|([^;\s]+))/.exec(req.headers.get("content-type") ?? "");
  if (!boundary) throw new Error("stub: a multipart request with no boundary");
  const delimiter = Buffer.from(`--${boundary[1] ?? boundary[2]}`);
  const body = Buffer.from(await req.arrayBuffer());
  const out: { name: string; type: string | null; bytes: Buffer }[] = [];
  for (let at = body.indexOf(delimiter); at !== -1;) {
    const start = at + delimiter.length;
    if (body.subarray(start, start + 2).toString() === "--") break;
    const headerEnd = body.indexOf("\r\n\r\n", start);
    const next = headerEnd === -1 ? -1 : body.indexOf(delimiter, headerEnd);
    if (next === -1) throw new Error("stub: a truncated multipart body");
    const headers = body.subarray(start, headerEnd).toString("utf8");
    const name = /;\s*name="([^"]*)"/.exec(headers)?.[1];
    if (name === undefined) throw new Error(`stub: a multipart part with no name: ${headers}`);
    out.push({ name, type: /^content-type:\s*(.+)$/im.exec(headers)?.[1].trim() ?? null, bytes: body.subarray(headerEnd + 4, next - 2) });
    at = next;
  }
  return out;
}

function stub(scriptName: string, secrets: string[]) {
  const runs: Record<string, Recorded> = {};
  let current: Recorded = { requests: [], assets: new Map() };
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      const path = url.pathname.replace(/^\/client\/v4/, "").replace(/^\/accounts\/[0-9a-f]+/, "");
      const generic = path.replaceAll(`/${scriptName}`, "/<name>").replace(/\/workflows\/[^/]+$/, "/workflows/<name>");
      current.requests.push(`${req.method} ${generic}`);
      if (path === `/workers/services/${scriptName}`)
        return ok({ default_environment: { environment: "production", script: { tag: "stub", tags: [], last_deployed_from: "wrangler" } } });
      if (path === `/workers/scripts/${scriptName}/secrets`) return ok(secrets.map((name) => ({ name, type: "secret_text" })));
      if (path.startsWith("/workflows/")) return ok({ name: path.split("/").pop(), script_name: scriptName });
      if (path === `/workers/workers/${scriptName}`) return ok({ subdomain: { enabled: false, previews_enabled: true } });
      if (path === "/workers/subdomain") return ok({ subdomain: "stub" });
      if (path === `/workers/scripts/${scriptName}/assets-upload-session`) {
        const manifest = asRecord(asRecord(await req.json())?.manifest) ?? {};
        current.manifest = manifest;
        const hashes = [...new Set(Object.values(manifest).map((e) => String(asRecord(e)?.hash)))].sort();
        const buckets: string[][] = [];
        for (let i = 0; i < hashes.length; i += BUCKET_FILES) buckets.push(hashes.slice(i, i + BUCKET_FILES));
        return ok({ jwt: jwt({ phase: "upload" }), buckets });
      }
      if (path === "/workers/assets/upload") {
        for (const part of await multipart(req)) current.assets.set(part.name, { contentType: String(part.type), digest: Bun.hash(part.bytes) });
        return ok({ jwt: jwt({ phase: "complete" }) });
      }
      if (path === `/workers/scripts/${scriptName}/versions`) {
        const parts: { name: string; type: string; bytes: Uint8Array }[] = [];
        let metadata: Record<string, unknown> = {};
        for (const part of await multipart(req)) {
          if (part.name === "metadata") metadata = asRecord(JSON.parse(part.bytes.toString("utf8"))) ?? {};
          else parts.push({ name: part.name, type: String(part.type), bytes: new Uint8Array(part.bytes) });
        }
        current.version = { search: url.search, apiDate: req.headers.get("cloudflare-workers-script-api-date"), metadata, parts };
        return ok({
          id: "00000000-0000-4000-8000-000000000000",
          number: 1,
          metadata: { has_preview: true },
          resources: { script: { etag: "stub" } },
          startup_time_ms: 0,
        });
      }
      return Response.json({ success: false, errors: [{ code: 10000, message: `stub: no route for ${req.method} ${path}` }], result: null }, { status: 404 });
    },
  });
  return {
    base: `http://127.0.0.1:${server.port}/client/v4`,
    record(label: string) {
      current = { requests: [], assets: new Map() };
      runs[label] = current;
      return current;
    },
    stop: () => server.stop(true),
  };
}

/** gzip sizes under node's zlib, the figure wrangler prints and tools/perf-budget.ts reads (gotcha 38). */
async function nodeGzip(files: Record<string, Uint8Array>): Promise<Record<string, number>> {
  const dir = mkdtempSync(join(tmpdir(), "upload-version-diff-"));
  for (const [name, bytes] of Object.entries(files)) writeFileSync(join(dir, name), bytes);
  const script = `const z=require("node:zlib"),fs=require("node:fs");const o={};for(const n of ${JSON.stringify(Object.keys(files))})o[n]=z.gzipSync(fs.readFileSync(${JSON.stringify(dir)}+"/"+n)).length;console.log(JSON.stringify(o))`;
  const { stdout } = await promisify(execFile)("node", ["-e", script]);
  return JSON.parse(stdout);
}

const top = (await import(join(REPO, "cloudflare.config.ts"))).default;
const scriptName: string = top.worker.name;
const secrets = Object.entries(top.worker.env as Record<string, { type: string }>)
  .filter(([, b]) => b.type === "secret")
  .map(([name]) => name);
const api = stub(scriptName, secrets);

const wrangler = api.record("wrangler");
const [cmd, argv] = wranglerCommand(["versions", "upload", "--x-new-config", "--x-provision=false", "--x-auto-create=false", "--strict"]);
try {
  await promisify(execFile)(cmd, argv, {
    cwd: REPO,
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, CLOUDFLARE_API_BASE_URL: api.base, CLOUDFLARE_API_TOKEN: "stub", WRANGLER_SEND_METRICS: "false", CI: "1" },
  });
} catch (error) {
  await api.stop();
  const e = error as { stdout?: string; stderr?: string };
  console.error(`wrangler versions upload failed against the stub:\n${e.stdout ?? ""}\n${e.stderr ?? ""}`);
  process.exit(1);
}

const ours = api.record("prototype");
await upload(await plan(), { base: api.base, token: "stub" });
await api.stop();

const rows: { key: string; same: boolean; note?: string }[] = [];
const row = (key: string, same: boolean, note?: string) => rows.push({ key, same, note });

// requests, as a set: asset buckets go out concurrently in either client
const wranglerRequests = new Set(wrangler.requests);
const oursRequests = new Set(ours.requests);
for (const r of new Set([...wranglerRequests, ...oursRequests]))
  row(
    `request ${r}`,
    wranglerRequests.has(r) && oursRequests.has(r),
    wranglerRequests.has(r) ? (oursRequests.has(r) ? undefined : "wrangler only") : "prototype only",
  );

const w = wrangler.version;
const o = ours.version;
if (!w || !o) throw new Error(`a client sent no version: wrangler ${Boolean(w)}, prototype ${Boolean(o)}`);
row("version query string", w.search === o.search, `${w.search} | ${o.search}`);
row("header Cloudflare-Workers-Script-Api-Date", w.apiDate === o.apiDate, `${w.apiDate} | ${o.apiDate}`);

for (const key of new Set([...Object.keys(w.metadata), ...Object.keys(o.metadata)])) {
  if (key === "bindings") continue;
  row(`metadata ${key}`, isDeepStrictEqual(w.metadata[key], o.metadata[key]));
}
row("metadata key order", isDeepStrictEqual(Object.keys(w.metadata), Object.keys(o.metadata)));
const byName = (m: Record<string, unknown>) => new Map((m.bindings as Record<string, unknown>[]).map((b) => [String(b.name), b]));
const wb = byName(w.metadata);
const ob = byName(o.metadata);
for (const name of new Set([...wb.keys(), ...ob.keys()])) {
  const same = isDeepStrictEqual(wb.get(name), ob.get(name));
  if (!same) row(`binding ${name}`, false, `${JSON.stringify(wb.get(name))} | ${JSON.stringify(ob.get(name))}`);
}
row(`bindings (${wb.size})`, [...wb].every(([n, b]) => isDeepStrictEqual(b, ob.get(n))) && wb.size === ob.size);
row("bindings order", isDeepStrictEqual([...wb.keys()], [...ob.keys()]));

const wp = new Map(w.parts.map((p) => [p.name, p]));
const op = new Map(o.parts.map((p) => [p.name, p]));
for (const name of new Set([...wp.keys(), ...op.keys()])) {
  row(`module ${name} content-type`, wp.get(name)?.type === op.get(name)?.type, `${wp.get(name)?.type} | ${op.get(name)?.type}`);
  row(`module ${name} bytes`, Buffer.compare(wp.get(name)?.bytes ?? new Uint8Array(), op.get(name)?.bytes ?? new Uint8Array()) === 0);
}

const wm = wrangler.manifest ?? {};
const om = ours.manifest ?? {};
const manifestDiffs = [...new Set([...Object.keys(wm), ...Object.keys(om)])].filter((path) => !isDeepStrictEqual(wm[path], om[path]));
row(`asset manifest (${Object.keys(wm).length} paths)`, manifestDiffs.length === 0, manifestDiffs.slice(0, 5).join(", "));

const typeDiffs: string[] = [];
const byteDiffs: string[] = [];
for (const hash of new Set([...wrangler.assets.keys(), ...ours.assets.keys()])) {
  const a = wrangler.assets.get(hash);
  const b = ours.assets.get(hash);
  const path = Object.keys(wm).find((p) => asRecord(wm[p])?.hash === hash) ?? hash;
  if (a?.contentType !== b?.contentType) typeDiffs.push(`${path}: ${a?.contentType} | ${b?.contentType}`);
  if (a?.digest !== b?.digest) byteDiffs.push(path);
}
row(`asset upload Content-Type (${wrangler.assets.size} files)`, typeDiffs.length === 0, typeDiffs.join("\n    "));
row(`asset upload bytes (${wrangler.assets.size} files)`, byteDiffs.length === 0, byteDiffs.slice(0, 5).join(", "));

const unexpected = rows.filter((r) => !r.same && !EXPECTED[r.key]);
for (const r of rows) {
  const mark = r.same ? "same    " : EXPECTED[r.key] ? "expected" : "DIFFERS ";
  const note = r.same ? "" : `  ${EXPECTED[r.key] ?? r.note ?? ""}`;
  console.log(`${mark} ${r.key}${note}`);
}

const sizes = await nodeGzip({ "wrangler.js": wp.get("index.js")?.bytes ?? new Uint8Array(), "prototype.js": op.get("index.js")?.bytes ?? new Uint8Array() });
const kib = (n: number) => `${(n / 1024).toFixed(2)} KiB`;
console.log(
  `\nindex.js: wrangler/esbuild ${kib(wp.get("index.js")?.bytes.length ?? 0)} (gzip ${kib(sizes["wrangler.js"])}), prototype/Bun.build ${kib(op.get("index.js")?.bytes.length ?? 0)} (gzip ${kib(sizes["prototype.js"])}), node zlib`,
);
console.log(`${unexpected.length} unexpected difference(s)`);
process.exit(unexpected.length === 0 ? 0 : 1);
