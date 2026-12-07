// workerd-serve.ts — boot the site Worker in bare workerd, with no Miniflare.
//
// workerd 1.20261129.1, the build the wrangler pin carries, ships `workerd serve
// <wrangler.json>`. tools/check-routes-workerd.ts (routes:check) boots the
// dry-run bundle through it and runs the route oracle. First run 2026-12-03 at
// 7e4e2d89, beside the Miniflare run routes:check was then: 419 of 421 rows
// agreed (oddharsh/site#2041), and the other 2 needed aadhar-counter.
import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { asRecord, asText } from "../../src/worker/lib/parse.ts";

const REPO = dirname(dirname(dirname(fileURLToPath(import.meta.url))));

// Resolved through wrangler and its Miniflare, so this is the binary the
// canary's harness boots under Miniflare and the one compat-date.ts reads. A
// second workerd pin would break deps-plan.ts's one-workerd rule and let the
// route oracle run on a workerd production's wrangler never ships.
// realpath first: node_modules/wrangler is a symlink into bun's isolated store,
// and node's createRequire resolves from the link's directory, where miniflare
// isn't, while bun follows the link.
export function workerdBin(root: string = REPO): string {
  const fromWrangler = createRequire(realpathSync(join(root, "node_modules", "wrangler", "package.json")));
  const fromMiniflare = createRequire(fromWrangler.resolve("miniflare/package.json"));
  return join(dirname(fromMiniflare.resolve("workerd/package.json")), "bin", "workerd");
}

// The top-level keys `workerd serve` accepts, read from the binary instead of
// listed here, so the list moves with the wrangler pin. serve refuses any other
// key, and its error names the whole accepted set ("unknown field `__probe`,
// expected one of `$schema`, `name`, ..."). 19 keys on 1.20261129.1.
export function servableKeys(bin: string): string[] {
  const dir = mkdtempSync(join(tmpdir(), "workerd-keys-"));
  try {
    const probe = join(dir, "wrangler.json");
    writeFileSync(probe, '{"__probe":1}');
    const out = spawnSync(bin, ["serve", probe], { encoding: "utf8", timeout: 10_000 });
    const listed = /expected one of (.+?) at line/.exec(out.stderr)?.[1];
    if (listed === undefined) {
      throw new Error(`workerd-serve: ${bin} did not list its config keys; stderr began: ${out.stderr.trim().split("\n")[0]}`);
    }
    return [...listed.matchAll(/`([^`]+)`/g)].map((m) => m[1]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The site projection cut to what `workerd serve` boots, with each cut named. */
export function forWorkerdServe(
  config: Record<string, unknown>,
  keys: readonly string[],
  bundle: string,
): { config: Record<string, unknown>; dropped: string[] } {
  const out: Record<string, unknown> = {};
  const dropped: string[] = [];
  for (const [key, value] of Object.entries(config)) {
    if (keys.includes(key)) out[key] = value;
    else dropped.push(key);
  }
  // serve's `exports` takes only the durable-object variant; the site's
  // `default` and `CachedPages` are `type: "worker"`.
  const exportsDecl = asRecord(out.exports);
  if (exportsDecl) {
    const kept: Record<string, unknown> = {};
    for (const [name, decl] of Object.entries(exportsDecl)) {
      if (asText(asRecord(decl)?.type) === "durable-object") kept[name] = decl;
      else dropped.push(`exports.${name}`);
    }
    out.exports = kept;
  }
  // serve boots one config, so a Durable Object class in another Worker
  // (`script_name`, the site's COUNTER in aadhar-counter) has nothing to bind.
  const objects = asRecord(out.durable_objects);
  if (objects && Array.isArray(objects.bindings)) {
    const local = objects.bindings.filter((binding) => asText(asRecord(binding)?.script_name) === null);
    for (const binding of objects.bindings) {
      if (!local.includes(binding)) dropped.push(`durable_objects.${asText(asRecord(binding)?.name, "?")}`);
    }
    out.durable_objects = { ...objects, bindings: local };
  }
  // The wrangler dry-run bundle, as is: the bytes a deploy uploads, with no
  // second bundler between them and workerd.
  out.main = bundle;
  out.no_bundle = true;
  return { config: out, dropped };
}

export type Row = { path: string; pass: boolean; flaky: boolean };
export type Gap = { why: string; link: string };

/**
 * Sorts the oracle's rows against the declared gaps. A failure outside the gaps
 * is new. A gap whose row passes, or that names no row at all, is stale, so a
 * fixed gap fails the arm until its entry goes.
 */
export function sortRows(rows: readonly Row[], gaps: ReadonlyMap<string, Gap>): { known: string[]; fresh: Row[]; stale: string[] } {
  const known: string[] = [];
  const fresh: Row[] = [];
  for (const row of rows) {
    const failed = !row.pass && !row.flaky;
    if (failed) {
      if (gaps.has(row.path)) known.push(row.path);
      else fresh.push(row);
    }
  }
  const stale = [...gaps.keys()].filter((path) => !known.includes(path));
  return { known, fresh, stale };
}

/** A Worker that owns a class the site binds by `script_name`, bundled to one module. */
export type Owner = { name: string; module: string; compatibilityDate: string; classes: { className: string; sql: boolean }[] };

/** The site's Durable Object bindings to another Worker's class: [binding, class, owning Worker]. */
export function crossScriptBindings(site: Record<string, unknown>): { name: string; className: string; owner: string }[] {
  const bindings = asRecord(site.durable_objects)?.bindings;
  if (!Array.isArray(bindings)) return [];
  return bindings.flatMap((value) => {
    const binding = asRecord(value);
    const owner = asText(binding?.script_name);
    if (owner === null) return [];
    return [{ name: asText(binding?.name, "?"), className: asText(binding?.class_name, "?"), owner }];
  });
}

/** Text of the assets directory's control files, read by the caller, null when absent. */
export type AssetsFiles = { path: string; headers: string | null; redirects: string | null; ignore: string | null };

/**
 * The site as one capnp config, for what `workerd serve` cannot boot: a class
 * bound in another Worker (`script_name`, which loads each owner beside the site
 * and binds across them as production does) and a way to write seed rows into
 * D1 (`seed`, a Worker on its own socket sharing the site's D1), and a way to
 * fire one cron on demand (`trigger`, below). Everything else is wired the way
 * serve wires it, copied from workerd's src/workerd/server/cli/wrangler.rs
 * (checked at v1.20261202.1 and at 2026-11-27 source, which agree): vars, KV,
 * R2, D1, Workflows, rate limits, the Cache API and assets. Cron schedules are
 * left out: serve's cron Worker fires them by the wall clock, and nothing here
 * should run on its own. routes:check runs every row on this config, so a copy
 * that drifts from serve fails there. Paths in `embed` resolve against the
 * capnp file's directory; disks live under `data`.
 */
export function siteCapnp(
  site: Record<string, unknown>,
  boot: { siteModule: string; owners: readonly Owner[]; data: string; assets: AssetsFiles | null; seed: boolean; trigger?: boolean },
): string {
  const q = (s: string) => JSON.stringify(s);
  const json = (value: unknown) => q(JSON.stringify(value));
  const name = asText(site.name, "main");
  const { data } = boot;
  const list = (key: string) => (Array.isArray(site[key]) ? site[key] : []).map((value) => asRecord(value) ?? {});
  const flags = Array.isArray(site.compatibility_flags) ? site.compatibility_flags.map((f) => q(String(f))) : [];
  const vars = Object.entries(asRecord(site.vars) ?? {}).map(([key, value]) =>
    // A non-string var (or an empty one) goes as JSON, which a string survives too.
    asText(value) === null ? `(name = ${q(key)}, json = ${json(value)})` : `(name = ${q(key)}, text = ${q(asText(value, ""))})`,
  );
  const kv = list("kv_namespaces").map((k) => {
    const binding = asText(k.binding, "?");
    return `(name = ${q(binding)}, kvNamespace = (name = ${q(`${name}-kv`)}, props = (json = ${json({ namespace: asText(k.id, binding) })})))`;
  });
  const r2 = list("r2_buckets").map((r) => {
    const binding = asText(r.binding, "?");
    return `(name = ${q(binding)}, r2Bucket = (name = ${q(`${name}-r2`)}, props = (json = ${json({ bucket: asText(r.bucket_name, binding) })})))`;
  });
  const d1 = list("d1_databases").map((d) => {
    const binding = asText(d.binding, "?");
    const database = asText(d.preview_database_id) ?? asText(d.database_id, binding);
    return `(name = ${q(binding)}, wrapped = (moduleName = "cloudflare-internal:d1-api", innerBindings = [(name = "fetcher", service = (name = ${q(`${name}-d1`)}, props = (json = ${json({ database })})))]))`;
  });
  const limits = list("ratelimits").map((r) => {
    const simple = asRecord(r.simple) ?? {};
    const props = { namespace: asText(r.namespace_id, "?"), limit: simple.limit, period: simple.period };
    return `(name = ${q(asText(r.name, "?"))}, service = (name = ${q(`${name}-ratelimit`)}, entrypoint = "RateLimit", props = (json = ${json(props)})))`;
  });
  // A Workflow binding is the API over serve's Workflows Worker, whose engine
  // runs the class in this Worker (wrangler.rs, set_bindings and
  // set_workflows_engine).
  const workflows = list("workflows").map((w) => ({ name: asText(w.name, "?"), binding: asText(w.binding, "?"), className: asText(w.class_name, "?") }));
  const workflowsService = `${name}-workflows`;
  const workflowApi = (workflow: string) => `(name = ${q(workflowsService)}, entrypoint = "WorkflowBinding", props = (json = ${json({ workflow })}))`;
  const toWorkflows = workflows.map(
    (w) =>
      `(name = ${q(w.binding)}, wrapped = (moduleName = "cloudflare-internal:workflows-api", innerBindings = [(name = "fetcher", service = ${workflowApi(w.name)})]))`,
  );
  // workflowsEngine is wrangler.rs's wiring for the workerd this repo pins.
  // paint:diff and parity:diff serve HEAD's capnp on the base checkout's
  // workerd, so a pin that predates the field would refuse this config there.
  const engine =
    workflows.length === 0
      ? ""
      : `,
      workflowsEngine = (actorClass = (name = ${q(workflowsService)}, entrypoint = "Engine"), workflows = [${workflows.map((w) => `(className = ${q(w.className)}, name = ${q(w.name)}, bindingService = ${workflowApi(w.name)})`).join(", ")}])`;
  const objects = crossScriptBindings(site).map(
    (b) => `(name = ${q(b.name)}, durableObjectNamespace = (className = ${q(b.className)}, serviceName = ${q(b.owner)}))`,
  );
  const assets = asRecord(site.assets);
  const assetsBinding = asText(assets?.binding);
  const assetsService = `${name}-assets`;
  const toAssets = assetsBinding === null ? [] : [`(name = ${q(assetsBinding)}, service = (name = ${q(assetsService)}, entrypoint = "AssetWorker"))`];
  const disk = (service: string, path: string) => `(name = ${q(service)}, disk = (path = ${q(path === "" ? data : `${data}/${path}`)}, writable = true))`;
  // A bundled Worker as serve builds one: one module, its own date, and a disk
  // for any Durable Objects it holds.
  const bundled = (service: string, module: string, extra: string) =>
    `(name = ${q(service)}, worker = (modules = [(name = ${q(module)}, bundled = ${q(`/workerd/${module}`)})], compatibilityDate = "2026-01-01"${extra}))`;
  const services = [
    `(name = ${q(name)}, worker = (
      modules = [(name = ${q(boot.siteModule)}, esModule = embed ${q(boot.siteModule)})],
      compatibilityDate = ${q(asText(site.compatibility_date, "?"))},
      compatibilityFlags = [${flags.join(", ")}],
      cacheApiOutbound = ${q(`${name}-cache`)},
      bindings = [${[...vars, ...objects, ...kv, ...r2, ...toWorkflows, ...d1, ...limits, ...toAssets].join(",\n        ")}]${engine}))`,
    `(name = ${q(`${name}-cache`)}, cache = (path = ${q(`${data}/cache`)}))`,
  ];
  if (kv.length > 0) {
    services.push(
      bundled(
        `${name}-kv`,
        "kv.js",
        `, durableObjectNamespaces = [(className = "KVNamespace", uniqueKey = "KVNamespace", enableSql = true)], durableObjectStorage = (localDisk = ${q(`${name}-kv-storage`)}), bindings = [(name = "SHARD", durableObjectNamespace = (className = "KVNamespace")), (name = "BLOBS", service = ${q(`${name}-kv-blobs`)})]`,
      ),
      disk(`${name}-kv-storage`, "kv"),
      disk(`${name}-kv-blobs`, "kv/blobs"),
    );
  }
  if (r2.length > 0) {
    services.push(
      bundled(
        `${name}-r2`,
        "r2.js",
        `, durableObjectStorage = (localDisk = ${q(`${name}-r2-storage`)}), bindings = [(name = "BLOBS", service = ${q(`${name}-r2-blobs`)})]`,
      ),
      disk(`${name}-r2-storage`, ""),
      `(name = ${q(`${name}-r2-blobs`)}, bucket = (path = "r2", localDisk = ${q(`${name}-r2-storage`)}))`,
    );
  }
  if (d1.length > 0) {
    services.push(
      bundled(
        `${name}-d1`,
        "d1.js",
        `, durableObjectNamespaces = [(className = "D1Database", uniqueKey = "D1Database", enableSql = true)], durableObjectStorage = (localDisk = ${q(`${name}-d1-storage`)}), bindings = [(name = "DATABASE", durableObjectNamespace = (className = "D1Database"))]`,
      ),
      disk(`${name}-d1-storage`, "d1"),
    );
  }
  if (workflows.length > 0) {
    // The engine reports a step's NonRetryableError as the Worker's flags ask
    // (wrangler.rs, workflows_services).
    const keep = "workflows_preserve_non_retryable_error_message";
    const date = asText(site.compatibility_date, "?");
    const preserve = flags.includes(q(keep)) || (date >= "2026-05-14" && !flags.includes(q("workflows_replace_non_retryable_error_message")));
    const settings = Object.fromEntries(workflows.map((w) => [w.name, {}]));
    // workflow_namespace_key in workerd's cluster/compose.rs.
    const namespaces = workflows.map(
      (w) => `(name = ${q(`workflow:${w.name}`)}, durableObjectNamespace = (className = ${q(`miniflare-workflows-${w.name}`)}, serviceName = ${q(name)}))`,
    );
    services.push(
      bundled(
        workflowsService,
        "workflows.js",
        `, compatibilityFlags = [${preserve ? q(keep) : ""}], durableObjectStorage = (localDisk = ${q(`${workflowsService}-storage`)}), bindings = [${[...namespaces, `(name = "WORKFLOWS", json = ${json(settings)})`].join(", ")}]`,
      ),
      disk(`${workflowsService}-storage`, "workflows"),
    );
  }
  if (limits.length > 0) services.push(bundled(`${name}-ratelimit`, "ratelimit.js", ""));
  if (assets && boot.assets) {
    const config = {
      html_handling: assets.html_handling,
      not_found_handling: assets.not_found_handling,
      base_path: assets.base_path,
      run_worker_first: assets.run_worker_first,
      headers: boot.assets.headers,
      redirects: boot.assets.redirects,
      ignore: boot.assets.ignore,
    };
    services.push(`(name = ${q(assetsService)}, assets = (path = ${q(boot.assets.path)}, config = ${json(config)}, userWorker = (name = ${q(name)})))`);
  }
  for (const owner of boot.owners) {
    services.push(
      `(name = ${q(owner.name)}, worker = (
      modules = [(name = ${q(owner.module)}, esModule = embed ${q(owner.module)})],
      compatibilityDate = ${q(owner.compatibilityDate)},
      durableObjectNamespaces = [${owner.classes.map((c) => `(className = ${q(c.className)}, uniqueKey = ${q(`${owner.name}-${c.className}`)}, enableSql = ${c.sql})`).join(", ")}],
      durableObjectStorage = (localDisk = ${q(`${owner.name}-do-storage`)})))`,
      disk(`${owner.name}-do-storage`, owner.name),
    );
  }
  const sockets = [`(name = "http", address = "127.0.0.1:0", http = (), service = ${q(assets && boot.assets ? assetsService : name)})`];
  if (boot.seed) {
    // POST {binding, statements: [{sql, params}]} runs one D1 batch. Only this
    // config has it, on its own socket, so the site Worker gains no write route.
    const seeder = `export default { async fetch(request, env) { const { binding, statements } = await request.json(); const db = env[binding]; await db.batch(statements.map((s) => db.prepare(s.sql).bind(...s.params))); return new Response(null, { status: 204 }); } };`;
    services.push(
      `(name = "seed", worker = (modules = [(name = "seed.js", esModule = ${q(seeder)})], compatibilityDate = ${q(asText(site.compatibility_date, "?"))}, bindings = [${d1.join(", ")}]))`,
    );
    sockets.push(`(name = "seed", address = "127.0.0.1:0", http = (), service = "seed")`);
  }
  if (boot.trigger) {
    // POST {cron} runs the site's scheduled() once and answers its outcome. It
    // calls the handler over a service binding, as serve's own cron Worker does
    // (workerd's server/cron/cron.js, under service_binding_extra_handlers).
    const trigger = `export default { async fetch(request, env) { const { cron } = await request.json(); return Response.json(await env.SITE.scheduled({ cron, scheduledTime: new Date() })); } };`;
    services.push(
      `(name = "trigger", worker = (modules = [(name = "trigger.js", esModule = ${q(trigger)})], compatibilityDate = "2026-01-01", compatibilityFlags = ["service_binding_extra_handlers"], bindings = [(name = "SITE", service = ${q(name)})]))`,
    );
    sockets.push(`(name = "trigger", address = "127.0.0.1:0", http = (), service = "trigger")`);
  }
  return `using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
  services = [
    ${services.join(",\n    ")}],
  sockets = [${sockets.join(", ")}]);
`;
}
