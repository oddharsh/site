// The site Worker's config, projected into the older wrangler.jsonc shape.
//
// cloudflare.config.ts replaced wrangler.jsonc on 2026-09-28 and is the only
// authored config. The site deploys through cf (.github/deploy-cf.sh), which
// reads it directly. The projection stays for the readers written against the
// old field names: the bare workerd boot (workerd-boot.ts), check-infra, and
// the contract tests. Until wrangler left on 2026-12-26 it was also written out
// as .wrangler.site.jsonc for the commands that couldn't read TypeScript.
//
// Local dev is the same translation of a second pair, config/dev/, which
// devSiteConfig() returns for tools/dev.ts to boot in bare workerd. It
// was proven against the deleted wrangler.jsonc before that file went: the
// projection deep-equalled the parsed jsonc on every key except the no-op
// `dependencies_instrumentation` (see the note at `project`).
//
// FAIL CLOSED. A binding or export type this does not know throws, because the
// failure it prevents is silent: a Worker booted without a binding production
// has reads as a route bug, not a config bug.
import { dirname, posix } from "node:path";
import { fileURLToPath } from "node:url";
import { asList, asRecord, asText } from "../../src/worker/lib/parse.ts";

export const REPO = dirname(dirname(dirname(fileURLToPath(import.meta.url))));

// The tree the site Worker serves as static assets, relative to the root.
// tools/build.ts writes it, tools/lib/build-output.ts uploads it, and the
// projection below hands it to `workerd serve` and the route oracle.
export const ASSETS_DIRECTORY = ".build/public";

// The build every published byte comes from, cold: BUILD_CACHE=0 keeps a local
// cache entry (tools/lib/build-cache.ts) out of anything that ships.
// .github/deploy-cf.sh and package.json's deploy scripts run it, and
// workerd-boot.ts runs it through the projection's `build.command`.
export const BUILD_COMMAND = "BUILD_CACHE=0 bun tools/build.ts";

// The site's tooling, in the shape wrangler.config.ts held until 2026-12-07,
// for the legacy projection. The build bundles and minifies the Worker itself
// (tools/build.ts step 9, tools/lib/worker-bundle.ts), so `noBundle` uploads
// that file as it is, and `uploadSourceMaps` keeps original stack locations in
// Workers Logs.
export const SITE_TOOLING = Object.freeze({ build: Object.freeze({ command: BUILD_COMMAND }), noBundle: true, uploadSourceMaps: true });

// The tree local dev serves: tools/dev-stage.ts symlinks the source into it, and
// devSiteConfig() hands it to `workerd serve`.
export const DEV_ASSETS_DIRECTORY = ".dev-assets";

// LOCAL DEV is the same Worker with a small overlay, authored in
// config/dev/cloudflare.config.ts (its header has the why). Paths in it are
// relative to that file's directory, so the projection rebases `main` back to
// the root.
export const DEV_CONFIG_DIR = "config/dev";
export const COUNTER_CONFIG_DIR = "counter";
export const READER_CONFIG_DIR = "lens-reader";
export const ASK_CONFIG_DIR = "lwe-ask";

// Bindings with NO local mode. A Workers AI binding starts wrangler's remote
// proxy whether or not it says `remote: false`, and the proxy needs a credential,
// so a harness carrying one cannot boot where none exists. Measured 2026-10-01
// with AI added for the event tags: the route oracle, credentials hidden, died on
// "Failed to start the remote proxy session" with the binding and booted in 4.9s
// without it, and `remote: false` died the same way. CI holds no Cloudflare
// credential on purpose, so the credential-free boots drop these and the code
// behind them degrades as it does for a missing binding (the tag pass skips).
// Analytics SQL joined on 2026-10-05, measured the same way: "Analytics SQL
// bindings always access remote resources", and the oracle died on the same
// proxy error until it was dropped. Without it ledger.ts reads `unbound` and
// takes the token door, which a credential-free boot does not have either.
// Vectorize, lwe-ask's index, joined on 2026-12-26: workerd has no local one.
export const REMOTE_ONLY_KEYS = Object.freeze(["ai", "analytics", "vectorize"]);

/** The projection minus every binding that would need a credential to boot. */
export function withoutRemoteOnly(config: Record<string, unknown>): Record<string, unknown> {
  const out = { ...config };
  for (const key of REMOTE_ONLY_KEYS) delete out[key];
  return out;
}

const need = (value: unknown, what: string): Record<string, unknown> => {
  const record = asRecord(value);
  if (!record) throw new Error(`site-config: ${what} is not an object`);
  return record;
};
const text = (value: unknown, what: string): string => {
  const s = asText(value);
  if (s === null) throw new Error(`site-config: ${what} is not a string`);
  return s;
};

/** A projected config's plain-text vars, which project() writes as strings, or none when it has no vars key. */
export function configVars(config: Record<string, unknown>): Record<string, string> {
  if (config.vars === undefined) return {};
  const vars: Record<string, string> = {};
  for (const [name, value] of Object.entries(need(config.vars, "vars"))) vars[name] = text(value, `vars.${name}`);
  return vars;
}

// One constant specifier per config, so `bun build --compile --aot` compiles
// each into the executable; a computed specifier names a file it can't see.
// Until 2026-12-18 this imported `<url>?v=<sha256 of the file>` so a
// long-lived process would see an edit, but nothing edits a config mid-run,
// and the dev pair already imported production's config by a plain specifier.
const CONFIGS = {
  ".": () => import("../../cloudflare.config.ts"),
  [DEV_CONFIG_DIR]: () => import("../../config/dev/cloudflare.config.ts"),
  [COUNTER_CONFIG_DIR]: () => import("../../counter/cloudflare.config.ts"),
  [READER_CONFIG_DIR]: () => import("../../lens-reader/cloudflare.config.ts"),
  [ASK_CONFIG_DIR]: () => import("../../lwe-ask/cloudflare.config.ts"),
};

async function loadConfig(dir: keyof typeof CONFIGS) {
  const file = dir === "." ? "cloudflare.config.ts" : `${dir}/cloudflare.config.ts`;
  return need(asRecord((await CONFIGS[dir]()).default), `${file} default export`);
}

// Round-tripped through JSON, so a caller gets exactly what parseJsonc handed
// it when this was a file: plain data, typed the way JSON.parse types it.
export async function siteConfig() {
  const top = await loadConfig(".");
  return JSON.parse(JSON.stringify(project(top, SITE_TOOLING, { assetsDirectory: ASSETS_DIRECTORY })));
}

/** The local-dev config: config/dev's, projected with root-relative paths. */
export async function devSiteConfig() {
  const top = await loadConfig(DEV_CONFIG_DIR);
  return JSON.parse(JSON.stringify(project(top, {}, { baseDir: DEV_CONFIG_DIR, dev: true, assetsDirectory: DEV_ASSETS_DIRECTORY })));
}

type ProjectOptions = {
  // The directory the pair was authored in, relative to the repository root.
  // Wrangler resolves `entrypoint` against it, and the projection writes it
  // relative to the root, where its output sits.
  baseDir?: string;
  // Honour each binding's `dev: { remote }`. The TS schema documents those as
  // options that "only apply during local development", so only the dev
  // projection reads them. The production projection also boots the route
  // oracle's harness, which holds no credential, and a remote binding there
  // would need one.
  dev?: boolean;
  // The served tree, owned by a constant: ASSETS_DIRECTORY for the site,
  // DEV_ASSETS_DIRECTORY for dev.
  assetsDirectory?: string;
};

export function project(top: Record<string, unknown>, tooling: Record<string, unknown>, opts: ProjectOptions = {}): Record<string, unknown> {
  const rebase = (p: string) => (opts.baseDir ? posix.join(opts.baseDir, p) : p);
  // Only the binding types below have a legacy `remote` key wired here. A
  // `dev.remote` on any other type throws rather than vanishing, because a
  // binding silently running local is the failure this module exists to stop.
  const REMOTE_WIRED = new Set(["browser", "images", "ai", "analytics"]);
  const devRemote = new Set<string>();
  const remote = (name: string) => (opts.dev && devRemote.has(name) ? { remote: true } : {});
  const worker = need(top.worker, "config.worker");
  const env = need(worker.env ?? {}, "worker.env");
  const exportsDecl = need(worker.exports ?? {}, "worker.exports");
  const assets = need(worker.assets ?? {}, "worker.assets");
  const obs = asRecord(worker.observability);
  const cache = asRecord(worker.cache);
  const build = asRecord(tooling.build);

  type Row = Record<string, unknown>;
  const kv: Row[] = [],
    ae: Row[] = [],
    r2: Row[] = [],
    d1: Row[] = [];
  const doBindings: Row[] = [],
    workflows: Row[] = [],
    ratelimits: Row[] = [];
  const vars: Record<string, string> = {};
  const secrets: string[] = [];
  let assetsBinding: string | undefined, versionBinding: string | undefined;
  let browserBinding: string | undefined, imagesBinding: string | undefined, aiBinding: string | undefined;
  let analyticsBinding: string | undefined;
  const vectorize: Record<string, unknown>[] = [];

  for (const [name, raw] of Object.entries(env)) {
    const b = need(raw, `env.${name}`);
    // Checked in BOTH projections, so a dev option the dev projection would
    // drop fails the first time anything reads the config, not only under dev.
    const devOpts = asRecord(b.dev);
    if (devOpts?.remote !== undefined) {
      if (!REMOTE_WIRED.has(String(b.type)))
        throw new Error(
          `site-config: env.${name} sets dev.remote on a ${JSON.stringify(b.type)} binding, which this projection has no remote key wired for; teach it rather than letting dev run it locally`,
        );
      if (devOpts.remote === true) devRemote.add(name);
    }
    switch (b.type) {
      case "assets":
        assetsBinding = name;
        break;
      case "version-metadata":
        versionBinding = name;
        break;
      case "browser":
        browserBinding = name;
        break;
      case "images":
        imagesBinding = name;
        break;
      case "ai":
        aiBinding = name;
        break;
      case "vectorize":
        vectorize.push({ binding: name, index_name: text(b.name, `env.${name}.name`) });
        break;
      case "analytics-sql":
        analyticsBinding = name;
        break;
      case "kv":
        kv.push({ binding: name, id: text(b.id, `env.${name}.id`) });
        break;
      case "analytics-engine-dataset":
        ae.push({ binding: name, dataset: text(b.name, `env.${name}.name`) });
        break;
      case "r2":
        r2.push({ binding: name, bucket_name: text(b.name, `env.${name}.name`) });
        break;
      case "d1":
        d1.push({ binding: name, database_name: text(b.name, `env.${name}.name`), database_id: text(b.id, `env.${name}.id`) });
        break;
      case "durable-object": {
        // A binding to ANOTHER Worker's class carries `script_name` in the legacy
        // shape. Dropping it would project COUNTER, which binds the class in
        // aadhar-counter, as a class this Worker implements, which is the one
        // thing it no longer does.
        const owner = text(b.worker, `env.${name}.worker`);
        const binding: Record<string, string> = { name, class_name: text(b.exportName, `env.${name}.exportName`) };
        if (owner !== worker.name) binding.script_name = owner;
        doBindings.push(binding);
        break;
      }
      case "workflow":
        workflows.push({ name: text(b.name, `env.${name}.name`), binding: name, class_name: text(b.exportName, `env.${name}.exportName`) });
        break;
      case "rate-limit": {
        const simple = need(b.simple, `env.${name}.simple`);
        ratelimits.push({ name, namespace_id: text(b.namespace, `env.${name}.namespace`), simple: { limit: simple.limit, period: simple.period } });
        break;
      }
      case "text":
        vars[name] = text(b.value, `env.${name}.value`);
        break;
      case "secret":
        secrets.push(name);
        break;
      default:
        throw new Error(
          `site-config: env.${name} has binding type ${JSON.stringify(b.type)}, which this projection does not know; teach it rather than dropping the binding`,
        );
    }
  }

  // Worker entrypoints carry their cache switch, and a DO carries its lifecycle
  // state, which is the legacy `exports` form wrangler.jsonc took in #1004 (step
  // 1 of moving Counter to its own Worker). A DO in `exports` cannot sit beside
  // a `migrations` array, so none is emitted. Workflows stay in the legacy
  // shape through `workflows`.
  const entrypoints: Record<string, unknown> = {};
  for (const [name, raw] of Object.entries(exportsDecl)) {
    const e = need(raw, `exports.${name}`);
    // aadhar-counter's `default` declares no cache switch, and its wrangler.jsonc
    // carried the bare `{ "type": "worker" }`.
    if (e.type === "worker")
      entrypoints[name] = e.cache === undefined ? { type: "worker" } : { type: "worker", cache: { enabled: need(e.cache, `exports.${name}.cache`).enabled } };
    else if (e.type === "durable-object") {
      // "transferred" is the tombstone state Counter's move to aadhar-counter
      // (#1006, 2026-09-29) used until the entry was removed; cloudflare.config.ts
      // declares none today. It has no storage of its own to project.
      if (e.state === "transferred") {
        entrypoints[name] = { type: "durable-object", state: "transferred", transferred_to: text(e.transferredTo, `exports.${name}.transferredTo`) };
        continue;
      }
      if (e.state !== undefined && e.state !== "created")
        throw new Error(`site-config: exports.${name} is a DO in state ${JSON.stringify(e.state)}; the projection knows created and transferred classes only`);
      if (e.storage !== "sqlite")
        throw new Error(`site-config: exports.${name} is a DO with storage ${JSON.stringify(e.storage)}; the projection only knows sqlite`);
      entrypoints[name] = { type: "durable-object", storage: "sqlite" };
    } else if (e.type !== "workflow") throw new Error(`site-config: exports.${name} has type ${JSON.stringify(e.type)}, which this projection does not know`);
  }

  const triggers = asList(worker.triggers).map((t, i) => need(t, `worker.triggers[${i}]`));
  for (const t of triggers)
    if (t.type !== "fetch" && t.type !== "scheduled") throw new Error(`site-config: trigger type ${JSON.stringify(t.type)} is not projected`);

  // Assembled key by key, in wrangler.jsonc's order, and a key is added only
  // when the TS config declares it, so an absent setting stays absent rather
  // than arriving as `undefined` beside the ones that are there.
  const out: Record<string, unknown> = {};
  out.name = text(worker.name, "worker.name");
  out.account_id = text(top.accountId, "accountId");
  out.main = rebase(text(worker.entrypoint, "worker.entrypoint"));
  if (build?.command) out.build = { command: text(build.command, "build.command") };
  out.compatibility_date = text(worker.compatibilityDate, "worker.compatibilityDate");
  out.compatibility_flags = asList(worker.compatibilityFlags);
  if (tooling.noBundle !== undefined) out.no_bundle = tooling.noBundle;
  if (tooling.uploadSourceMaps !== undefined) out.upload_source_maps = tooling.uploadSourceMaps;
  if (cache) out.cache = { enabled: cache.enabled, cross_version_cache: cache.crossVersionCache };
  if (Object.keys(entrypoints).length) out.exports = entrypoints;
  // NOTE, the one key the projection does not reproduce: wrangler.jsonc carried
  // `dependencies_instrumentation: { enabled: true }`, which the new format has
  // no field for. Wrangler reads it as `enabled !== false`, so absent and true
  // behave identically (cf-garage/cloudflare.config.ts has the read).
  out.workers_dev = worker.workersDev;
  out.preview_urls = worker.previewUrls;
  out.routes = triggers.filter((t) => t.type === "fetch").map((t) => ({ pattern: t.pattern, zone_name: t.zone }));
  // aadhar-counter serves no assets and records no traces, so both blocks are
  // projected only when the pair declares them.
  if (worker.assets !== undefined) {
    const assetsOut: Record<string, unknown> = { directory: text(opts.assetsDirectory, "the caller's assetsDirectory option") };
    if (assetsBinding) assetsOut.binding = assetsBinding;
    assetsOut.html_handling = assets.htmlHandling;
    assetsOut.run_worker_first = asList(assets.runWorkerFirst);
    out.assets = assetsOut;
  }
  if (obs) {
    const o: Record<string, unknown> = { enabled: obs.enabled };
    if (obs.traces !== undefined) {
      const traces = need(obs.traces, "observability.traces");
      o.traces = { enabled: traces.enabled, head_sampling_rate: traces.headSamplingRate };
    }
    // Carried so a `-c` command reads the same observability the TS config
    // deploys: Workers Issues, whose history is in cloudflare.config.ts.
    if (obs.issues !== undefined) o.issues = { enabled: need(obs.issues, "observability.issues").enabled };
    out.observability = o;
  }
  // aadhar-counter carries its Durable Object code update strategy here, which
  // the new schema has no field for (counter/cloudflare.config.ts says why).
  // Same key and shape in both formats.
  if (worker.unsafe !== undefined) out.unsafe = worker.unsafe;
  if (versionBinding) out.version_metadata = { binding: versionBinding };
  out.triggers = { crons: triggers.filter((t) => t.type === "scheduled").map((t) => t.schedule) };
  if (kv.length) out.kv_namespaces = kv;
  if (ae.length) out.analytics_engine_datasets = ae;
  if (r2.length) out.r2_buckets = r2;
  if (d1.length) out.d1_databases = d1;
  if (doBindings.length) out.durable_objects = { bindings: doBindings };
  if (workflows.length) out.workflows = workflows;
  if (browserBinding) out.browser = { binding: browserBinding, ...remote(browserBinding) };
  if (imagesBinding) out.images = { binding: imagesBinding, ...remote(imagesBinding) };
  if (aiBinding) out.ai = { binding: aiBinding, ...remote(aiBinding) };
  if (analyticsBinding) out.analytics = { binding: analyticsBinding, ...remote(analyticsBinding) };
  if (vectorize.length) out.vectorize = vectorize;
  if (ratelimits.length) out.ratelimits = ratelimits;
  if (Object.keys(vars).length) out.vars = vars;
  if (secrets.length) out.secrets = { required: secrets };
  return out;
}

/** aadhar-counter's config (counter/), projected with root-relative paths. */
export async function counterConfig() {
  const top = await loadConfig(COUNTER_CONFIG_DIR);
  return JSON.parse(JSON.stringify(project(top, {}, { baseDir: COUNTER_CONFIG_DIR })));
}

/** lens-reader's or lwe-ask's config, projected with root-relative paths, for `bun run dev <dir>`. */
export async function auxConfig(dir: typeof READER_CONFIG_DIR | typeof ASK_CONFIG_DIR) {
  const top = await loadConfig(dir);
  return JSON.parse(JSON.stringify(project(top, {}, { baseDir: dir })));
}
