#!/usr/bin/env bun
// build-output.ts: bundle the site Worker with Bun, and write the Build Output
// Specification tree (.cloudflare/output/v1/) that `cf ... --prebuilt` uploads.
//
//   bun tools/build.ts && bun run bundle:worker
//   cf workers versions create --prebuilt
//
// Until 2026-12-06 wrangler did both halves: esbuild bundled
// .build/src/worker/index.ts during `deploy`, and `build --x-cf-build-output`
// wrote this tree. Measured that day against wrangler 4.171.0's tree for the
// same .build/: worker.config.json and the asset tree are identical, `cf workers
// versions create --prebuilt --dry-run` accepts the result, and the two bundles
// answered the route oracle (421 rows) and a 333-path response diff alike,
// outside the 18 to 20 responses that differ between two servers of the SAME
// bundle. Bun's bundle is 953,511 bytes against esbuild's 941,002 (brotli q11
// puts them 121 B apart), and `cf workers check` read the same startup CPU, a
// median of 17.65 ms for each over 20 runs.
//
// Reads tools/build.ts's output and never runs it, so a caller that already
// built pays for one build.
import type { ConfigContext } from "@cloudflare/config";
import { BuildOutputWorkerConfigSchema, resolveAndParseConfig } from "@cloudflare/config";
import { cleanBuildOutputDir, getWorkerBundleDir, getWorkerConfigPath, writeAssets, writeRootConfig, writeWorkerConfig } from "@cloudflare/build-output-utils";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { asList, asRecord, asText } from "../../src/worker/lib/parse.ts";
import { REPO } from "./site-config.ts";

export type Metafile = {
  inputs: Record<string, { bytes: number }>;
  outputs: Record<string, { bytes: number; inputs: Record<string, { bytesInOutput: number }> }>;
};

// What cf uploads: the mainModule and its map, the map being how wrangler's
// `uploadSourceMaps: true` kept original stack frames in Workers Logs. A
// "complete" manifest names every module, so nothing else in the bundle
// directory is uploaded.
export const MAIN_MODULE = "index.js";
const MANIFEST = {
  type: "complete",
  mainModule: MAIN_MODULE,
  modules: { [MAIN_MODULE]: { type: "esm" }, [`${MAIN_MODULE}.map`]: { type: "sourcemap" } },
} as const;

// The config could branch on this context, and it does not: cloudflare.config.ts
// default-exports an object. mode is undefined because that is wrangler's
// default, and wrangler wrote the tree this one is byte-compared against.
const BUILD_CONTEXT = { isPreview: false, mode: undefined } satisfies ConfigContext;

async function siteWorker() {
  const { default: authored } = await import(join(REPO, "cloudflare.config.ts"));
  const parsed = await resolveAndParseConfig(authored, BUILD_CONTEXT);
  if (!parsed.success) throw new Error(`build-output: cloudflare.config.ts did not parse: ${JSON.stringify(parsed.error)}`);
  const { worker, ...settings } = parsed.data;
  if (!worker) throw new Error("build-output: cloudflare.config.ts declares no `worker`");
  return { worker, settings };
}

/** Bundle the staged Worker into `outdir`/index.js (+ .map) and return Bun's esbuild-shaped metafile. */
async function bundleWorker(outdir: string): Promise<Metafile> {
  const { worker } = await siteWorker();
  if (!worker.entrypoint) throw new Error("build-output: cloudflare.config.ts names no worker.entrypoint to bundle");
  const entrypoint = join(REPO, worker.entrypoint);
  if (!existsSync(entrypoint))
    throw new Error(`build-output: no ${worker.entrypoint} to bundle. Run \`bun tools/build.ts\` first; it stages the Worker there.`);
  const built = await Bun.build({
    entrypoints: [entrypoint],
    outdir,
    naming: MAIN_MODULE,
    target: "browser",
    format: "esm",
    conditions: ["workerd", "worker", "browser"],
    // nodejs_compat is on by default from compatibilityDate 2026-08-04, so
    // workerd resolves node:* itself; the bundle imports none today.
    external: ["cloudflare:*", "node:*"],
    minify: true,
    sourcemap: "external",
    metafile: true,
  });
  if (!built.success) throw new Error(`build-output: Bun.build failed:\n${built.logs.map((log) => log.message).join("\n")}`);
  // SAFETY: `metafile: true` above makes Bun.build return one, in esbuild's shape.
  return built.metafile as Metafile;
}

/** Write .cloudflare/output/v1/ for the site Worker: its config, the Bun bundle, and the asset tree. */
export async function writeBuildOutput(): Promise<{ bundleDir: string; metafile: Metafile }> {
  const { worker, settings } = await siteWorker();
  assertNothingToProvision(worker.env ?? {}, declaredBuckets());
  const { entrypoint: _entrypoint, ...workerConfig } = worker;

  await cleanBuildOutputDir(REPO);
  const bundleDir = getWorkerBundleDir(REPO);
  const metafile = await bundleWorker(bundleDir);
  await writeRootConfig({ root: REPO, settings, buildContext: BUILD_CONTEXT, producer: { name: "aadhar-sh tools/lib/build-output.ts", version: Bun.version } });
  await writeWorkerConfig({ root: REPO, config: workerConfig, manifest: MANIFEST });
  const assetsDirectory = join(REPO, ".build/public");
  await writeAssets({ root: REPO, sourceDirectory: assetsDirectory, filter: assetsFilter(assetsDirectory) });

  const written = JSON.parse(readFileSync(getWorkerConfigPath(REPO), "utf8"));
  if (!BuildOutputWorkerConfigSchema.safeParse(written).success) throw new Error("build-output: wrote a worker.config.json its own schema rejects");
  return { bundleDir, metafile };
}

// No deploy path may create a Cloudflare resource (config/infra.json, release).
// wrangler held that with --x-provision=false --x-auto-create=false. cf 1.0.0-rc.7
// has `deploy --provision=false` and nothing for `workers versions create`,
// which hard-codes resourcesProvision on (read in its dist, 2026-12-06): a KV
// or D1 binding without an id, or an R2 bucket name nothing created, gets
// created by the upload. So the tree refuses to exist with anything left to
// provision. Binding types cf can provision and this does not check throw,
// which is the fail-closed half: a new kind of binding needs a rule here first.
const PROVISION_CHECKED = new Set(["kv", "d1", "r2"]);
const NEVER_PROVISIONED = new Set([
  "ai",
  "analytics-engine-dataset",
  "analytics-sql",
  "assets",
  "browser",
  "durable-object",
  "images",
  "rate-limit",
  "secret",
  "text",
  "version-metadata",
  "workflow",
]);

export function assertNothingToProvision(env: Record<string, { type: string; id?: string; name?: string }>, buckets: ReadonlySet<string>): void {
  for (const [binding, value] of Object.entries(env)) {
    if (NEVER_PROVISIONED.has(value.type)) continue;
    if (!PROVISION_CHECKED.has(value.type)) {
      throw new Error(`build-output: ${binding} is a ${value.type} binding, which this guard has no rule for, and cf may provision it on upload`);
    }
    if (value.type === "r2") {
      if (!value.name || !buckets.has(value.name)) {
        throw new Error(
          `build-output: ${binding} names R2 bucket ${JSON.stringify(value.name)}, which config/infra.json does not declare, so the upload would create it`,
        );
      }
    } else if (!value.id) {
      throw new Error(`build-output: ${binding} (${value.type}) has no id in cloudflare.config.ts, so the upload would create one`);
    }
  }
}

function declaredBuckets(): Set<string> {
  const infra = JSON.parse(readFileSync(join(REPO, "config/infra.json"), "utf8"));
  return new Set(asList(asRecord(infra?.resources)?.r2_buckets).flatMap((entry) => asText(asRecord(entry)?.bucket) ?? []));
}

// Wrangler's copy filter, cut to the patterns this tree uses: it keeps
// .assetsignore, _headers and _redirects at the root and drops whatever
// .assetsignore names. Ours names bare entries (`md`, `_worker.js`), which
// gitignore matches at any depth, so a segment compare is the whole matcher. A
// pattern with a slash, glob or negation fails here instead of being half-read.
function assetsFilter(assetsDirectory: string): (relativePath: string) => boolean {
  const ignorePath = join(assetsDirectory, ".assetsignore");
  const lines = existsSync(ignorePath) ? readFileSync(ignorePath, "utf8").split(/\r?\n/) : [];
  const names = new Set(lines.map((line) => line.trim()).filter((line) => line !== "" && !line.startsWith("#")));
  for (const name of names) {
    if (/[/*?[\]!\\]/.test(name))
      throw new Error(`build-output: .assetsignore pattern ${JSON.stringify(name)} needs a gitignore matcher; this one compares bare names`);
  }
  return (relativePath) => !relativePath.split("/").some((segment) => names.has(segment));
}

if (import.meta.main) {
  const { bundleDir, metafile } = await writeBuildOutput();
  const bytes = Object.values(metafile.outputs).reduce((sum, output) => sum + output.bytes, 0);
  console.log(`build-output: ${Object.keys(metafile.inputs).length} modules -> ${bundleDir} (${bytes} bytes)`);
}
