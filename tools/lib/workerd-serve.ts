// workerd-serve.ts — boot the site Worker in bare workerd, with no Miniflare.
//
// workerd 1.20261129.1, the build the wrangler pin carries, ships `workerd serve
// <wrangler.json>`. tools/check-routes-workerd.ts boots the dry-run bundle
// through it and runs the route oracle routes:check runs through Miniflare, so a
// row the two disagree on is either a Miniflare shim or a workerd gap. First run
// 2026-12-03 at 7e4e2d89: 419 of 421 rows agreed (oddharsh/site#2041).
import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { asRecord, asText } from "../../src/worker/lib/parse.ts";

const REPO = dirname(dirname(dirname(fileURLToPath(import.meta.url))));

// Resolved through wrangler and its Miniflare, so this is the binary routes:check
// boots under Miniflare and the one compat-date.ts reads. A second workerd pin
// would break deps-plan.ts's one-workerd rule and make the two arms differ in
// the runtime as well as the shim, which is the one variable this arm isolates.
// realpath first: node_modules/wrangler is a symlink into bun's isolated store,
// and node's createRequire resolves from the link's directory, where miniflare
// isn't, while bun follows the link.
export function workerdBin(): string {
  const fromWrangler = createRequire(realpathSync(join(REPO, "node_modules", "wrangler", "package.json")));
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

/**
 * The capnp config for the rows serve refuses: the site Worker beside each Worker
 * whose class it binds by `script_name`, in one process, so the binding is the
 * cross-Worker one production makes (`serviceName`). It carries only what those
 * rows read: vars, KV and the Cache API, wired the way serve wires them
 * (workerd's src/workerd/server/cli/wrangler.rs, kv_services and cache_service,
 * checked at v1.20261202.1). Every other binding stays with the serve arm. Paths
 * in `embed` resolve against the capnp file's directory; disks live under `data`.
 */
export function crossScriptCapnp(site: Record<string, unknown>, siteModule: string, owners: readonly Owner[], data: string): string {
  const q = (s: string) => JSON.stringify(s);
  const name = asText(site.name, "main");
  const flags = Array.isArray(site.compatibility_flags) ? site.compatibility_flags.map((f) => q(String(f))) : [];
  const vars = Object.entries(asRecord(site.vars) ?? {}).map(([key, value]) =>
    // A non-string var (or an empty one) goes as JSON, which a string survives too.
    asText(value) === null ? `(name = ${q(key)}, json = ${q(JSON.stringify(value))})` : `(name = ${q(key)}, text = ${q(asText(value, ""))})`,
  );
  const kv = (Array.isArray(site.kv_namespaces) ? site.kv_namespaces : []).map((value) => {
    const binding = asText(asRecord(value)?.binding, "?");
    const namespace = asText(asRecord(value)?.id, binding);
    return `(name = ${q(binding)}, kvNamespace = (name = ${q(`${name}-kv`)}, props = (json = ${q(JSON.stringify({ namespace }))})))`;
  });
  const objects = crossScriptBindings(site).map(
    (b) => `(name = ${q(b.name)}, durableObjectNamespace = (className = ${q(b.className)}, serviceName = ${q(b.owner)}))`,
  );
  const disk = (service: string, path: string) => `(name = ${q(service)}, disk = (path = ${q(`${data}/${path}`)}, writable = true))`;
  const services = [
    `(name = ${q(name)}, worker = (
      modules = [(name = ${q(siteModule)}, esModule = embed ${q(siteModule)})],
      compatibilityDate = ${q(asText(site.compatibility_date, "?"))},
      compatibilityFlags = [${flags.join(", ")}],
      cacheApiOutbound = ${q(`${name}-cache`)},
      bindings = [${[...vars, ...kv, ...objects].join(", ")}]))`,
    `(name = ${q(`${name}-cache`)}, cache = (path = ${q(`${data}/cache`)}))`,
    `(name = ${q(`${name}-kv`)}, worker = (
      modules = [(name = "kv.js", bundled = "/workerd/kv.js")],
      compatibilityDate = "2026-01-01",
      durableObjectNamespaces = [(className = "KVNamespace", uniqueKey = "KVNamespace", enableSql = true)],
      durableObjectStorage = (localDisk = ${q(`${name}-kv-storage`)}),
      bindings = [(name = "SHARD", durableObjectNamespace = (className = "KVNamespace")), (name = "BLOBS", service = ${q(`${name}-kv-blobs`)})]))`,
    disk(`${name}-kv-storage`, "kv"),
    disk(`${name}-kv-blobs`, "kv/blobs"),
    ...owners.flatMap((owner) => [
      `(name = ${q(owner.name)}, worker = (
      modules = [(name = ${q(owner.module)}, esModule = embed ${q(owner.module)})],
      compatibilityDate = ${q(owner.compatibilityDate)},
      durableObjectNamespaces = [${owner.classes.map((c) => `(className = ${q(c.className)}, uniqueKey = ${q(`${owner.name}-${c.className}`)}, enableSql = ${c.sql})`).join(", ")}],
      durableObjectStorage = (localDisk = ${q(`${owner.name}-do-storage`)})))`,
      disk(`${owner.name}-do-storage`, owner.name),
    ]),
  ];
  return `using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
  services = [
    ${services.join(",\n    ")}],
  sockets = [(name = "http", address = "127.0.0.1:0", http = (), service = ${q(name)})]);
`;
}
