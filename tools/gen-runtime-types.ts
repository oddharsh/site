#!/usr/bin/env bun
// gen-runtime-types.ts — the Workers runtime declarations, generated from the
// PINNED workerd rather than depended on as a package.
//
// WHY. `@cloudflare/workers-types` was 12 of the 29 Dependabot PRs in the
// thirty days to 2026-09-02, each a date-stamped release describing a runtime
// this repo does not yet run on, and each needing the hand relock commit
// (bun run deps:relock, retired 2026-10-06). workerd ships the same
// declarations itself: its package's worker.mjs is a types worker that answers
// `GET /<date>+<flags>` with the surface at that compatibility date and flag
// set, offline. `wrangler types` booted it through Miniflare until 2026-12-07;
// this script now serves it on the root workerd pin directly, so the types
// describe the workerd that runs the route oracle, the cal harness and dev.
//
// Measured the day it moved off wrangler, 2026-12-07: all three files came out
// byte-identical below the header line, which changed only in the workerd it
// names (wrangler's 1.20261203.1 against the root pin's 1.20261202.1). The run
// went from 4.5 to 5.0 s on wrangler to 1.4 to 1.7 s, 3 forced runs each on one
// laptop that day; a cached run is 0.05 s.
//
// Measured before switching, 2026-09-02, wrangler 4.127.1 / workerd
// 1.20260828.1: all four Worker programs (site, cf-garage, lwe-ask,
// lens-reader) produced the SAME diagnostics against the generated file as
// against the package, 259 / 0 / 0 / 3, every line identical. The package
// carried 23 names the generated set does not (Buffer, process, setImmediate,
// the Performance* family, two Hyperdrive and one Browser Run shape): none of
// them is referenced anywhere in the tree, which is what an identical count
// proves.
//
// A SHARED FILE IS ASSERTED rather than assumed. The runtime section is a
// function of compatibility date and flags, and the Workers here sit on
// different dates with different flag sets. On 2026-09-02, generated
// separately, their runtime sections came back byte-identical below the header
// line. The site now has its own file (AUX_OUT, below, says why), and this
// script regenerates lwe-ask and lens-reader alongside it and FAILS if those
// two diverge, because that is the day the programs need a file each and a
// silent divergence would type one Worker against another's runtime.
//
// CF-GARAGE GETS ITS OWN FILE, FROM ITS OWN CONFIG, since 2026-09-26. The file
// carries an `Env` INFERRED from cloudflare.config.ts's `env` block (so a
// binding renamed there and not in the source is a type error without any
// regeneration) plus the runtime surface at cf-garage's own compatibility date
// and flags. `cf workers types` writes the Env half, and this script appends
// the runtime half; tsconfig.cf-garage.json includes the result in place of
// the site's file.
//
// Measured 2026-09-26 (wrangler 3572193, workerd 1.20260925.1): the
// runtime section at 2026-06-16 + nodejs_compat,new_module_registry is
// BYTE-IDENTICAL to the site's at 2026-06-01 + enable_request_signal,
// new_module_registry (604,981 B each). nodejs_compat adds nothing to the
// generated declarations, since workerd's types describe the Workers globals
// and leave `node:*` to @types/node. So the switch buys the Env, not a
// different runtime, and it will start buying the runtime the day cf-garage's
// date or flags move somewhere the site's do not.
//
// RUNTIME ONLY for the other three. Their Env would type COUNTER and the two
// Workflows by importing `.build/src/worker/index`, which is build output that
// does not exist in a fresh checkout; src/worker/lib/env.ts's header has the
// long version of why the site's Env is hand-written and checked against
// cloudflare.config.ts instead.
//
// The output is NOT COMMITTED. It is a pure function of the workerd pin and
// the config, the same argument the Markdown twins and the search index won,
// so `bun run typecheck` runs this first and config/.generated/ is ignored.
// Running tsc on one of these programs without it fails on the missing include
// rather than silently checking against nothing.
//
// IT IS CACHED ON ITS INPUTS, because typecheck runs it every time. The first
// line of the output names a key over everything the surface can depend on:
// the workerd version and the bytes of the three configs (which carry the
// dates and flags); cf-garage's key adds the cf version, which writes its Env.
// A matching key skips the run; anything else regenerates. Note what the key
// does NOT cover, on purpose: a config edit that leaves the file byte-identical
// cannot change the output, and a workerd that moved without its version
// moving cannot happen under an exact pin.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { installedCfCommand } from "./lib/cf.ts";
import { parseJsonc } from "./lib/jsonc.ts";
import { startWorkerd } from "./lib/workerd-boot.ts";
import { workerdBin } from "./lib/workerd-serve.ts";
import { asList, asRecord, asText } from "../src/worker/lib/parse.ts";

const REPO = dirname(dirname(fileURLToPath(import.meta.url)));
export const OUT = join(REPO, "config", ".generated", "workers-runtime.d.ts");
// TWO FILES SINCE 2026-10-01. The site took `webcrypto_modern_algorithms` for
// AadharshBot's native ML-DSA signature (sig2), which adds the ML-DSA/ML-KEM
// surface to its runtime: 623,650 bytes against the auxiliaries' 621,909 on
// the day it landed. The divergence check below did exactly its job and refused
// to type lwe-ask and lens-reader against a runtime they do not run, so those
// two now share AUX_OUT, and THEY are the pair that must agree.
export const AUX_OUT = join(REPO, "config", ".generated", "workers-runtime-aux.d.ts");
const KEY_PREFIX = "// gen-runtime-types key ";

// Order is read below: the first writes OUT, the second writes AUX_OUT, and
// every config after the second must generate the same surface as it.
const CONFIGS = [
  { name: "site", config: "cloudflare.config.ts" },
  { name: "lwe-ask", config: "lwe-ask/cloudflare.config.ts" },
  { name: "lens-reader", config: "lens-reader/cloudflare.config.ts" },
];
const CF_GARAGE_CONFIG = "cf-garage/cloudflare.config.ts";

const MARKER = "// Begin runtime types";
const FORCE = process.argv.includes("--force");

const packageVersion = (name: string): string => JSON.parse(readFileSync(join(REPO, "node_modules", name, "package.json"), "utf8")).version;
const WORKERD_VERSION = packageVersion("workerd");

const inputsKey = () => {
  const h = createHash("sha256");
  h.update(WORKERD_VERSION);
  for (const c of CONFIGS) h.update("\0" + c.config + "\0").update(readFileSync(join(REPO, c.config)));
  return h.digest("hex").slice(0, 16);
};

// ── cf-garage: cf writes the Env, this script appends the runtime ──────────
//
// The path is cf's (and was wrangler's) constant, resolved against the working
// directory, which is why the spawn runs in cf-garage/. `.cloudflare/` is
// gitignored by the root rule.
export const CF_GARAGE_OUT = join(REPO, "cf-garage", ".cloudflare", "types", "index.d.ts");
// Kept beside this script's other output rather than inside the file, because
// cf owns that file and rewrites it whenever it reads the config.
const CF_GARAGE_KEY = join(REPO, "config", ".generated", "cf-garage-types.key");

const cfGarageKey = () =>
  createHash("sha256")
    .update(WORKERD_VERSION + "\0" + packageVersion("cf") + "\0")
    .update(readFileSync(join(REPO, CF_GARAGE_CONFIG)))
    .digest("hex")
    .slice(0, 16);

// The Env half only: `cf workers types --include-runtime=false`, 0.66 s, no
// credential, no network, and it writes no build tree. Its runtime half would
// come from the workerd that cf's @cloudflare/runtime-types pins
// (1.20261127.1 under cf 1.0.0-rc.7), a third workerd beside the root pin and
// wrangler's, so the runtime half comes from the root pin below instead.
// Measured 2026-12-07: the Env half matches what `wrangler build --x-new-config
// --x-cf-build-output` wrote, byte for byte, both "Generated by @cloudflare/config".
function cfGarageEnv(): string {
  rmSync(CF_GARAGE_OUT, { force: true });
  const [cmd, argv] = installedCfCommand(["workers", "types", "--include-runtime=false"]);
  const out = spawnSync(cmd, argv, { cwd: join(REPO, "cf-garage"), encoding: "utf8" });
  const text = existsSync(CF_GARAGE_OUT) ? readFileSync(CF_GARAGE_OUT, "utf8") : "";
  if (out.status !== 0 || !text.includes("InferEnv<")) {
    process.stderr.write(`${out.stdout ?? ""}${out.stderr ?? ""}`);
    throw new Error(`gen-runtime-types: \`cf workers types --include-runtime=false\` in cf-garage/ exited ${out.status} and left no inferred Env`);
  }
  return text;
}

// The configs are cloudflare.config.ts, a program rather than data, so the
// runtime fields are read by IMPORTING it: this script runs under bun, which
// runs TypeScript, and `defineConfig` returns the object it was given. A regex
// over the source would be a second parser of a format that is explicitly
// allowed to be a function.
type Surface = { compatibilityDate: string; compatibilityFlags: string[] };
async function runtimeFields(config: string): Promise<Surface> {
  let date: string | null;
  let flags: unknown[];
  if (config.endsWith(".ts")) {
    const worker = asRecord(asRecord((await import(join(REPO, config))).default)?.worker);
    if (!worker) throw new Error(`gen-runtime-types: ${config} does not default-export a config object with a \`worker\``);
    date = asText(worker.compatibilityDate);
    flags = asList(worker.compatibilityFlags);
  } else {
    const source = readFileSync(join(REPO, config), "utf8");
    const parsed = config.endsWith(".toml") ? Bun.TOML.parse(source) : parseJsonc(source);
    date = asText(parsed.compatibility_date);
    flags = asList(parsed.compatibility_flags);
  }
  if (!date) throw new Error(`gen-runtime-types: no compatibility date read from ${config}`);
  return { compatibilityDate: date, compatibilityFlags: flags.map((flag) => String(flag)) };
}

// ── the runtime half, from workerd's own types worker ──────────────────────
//
// What `wrangler types` and @cloudflare/runtime-types 0.1.36 do, without
// Miniflare: serve the pinned workerd's worker.mjs and GET
// `/<date>+<flag>+<flag>`. Two rules come from runtime-types'
// generateRuntimeTypes and are copied, since that package resolves its own
// workerd: `nodejs_compat*` flags are dropped (the types worker cannot
// generate `node:*`, which @types/node covers), and from 2026-08-04, the date
// workerd turns Node.js compatibility on by default, `no_nodejs_compat` and
// `no_nodejs_compat_v2` are added to keep it off. The header line keeps their
// format, flags sorted, so tooling that reads it still parses it.
function typesPath(surface: Surface): string {
  const flags = surface.compatibilityFlags.filter((flag) => !flag.includes("nodejs_compat"));
  if (surface.compatibilityDate >= "2026-08-04") flags.push("no_nodejs_compat", "no_nodejs_compat_v2");
  return `/${surface.compatibilityDate}${flags.length > 0 ? `+${flags.join("+")}` : ""}`;
}

function runtimeHeader(surface: Surface): string {
  const flags = [...surface.compatibilityFlags].sort();
  return `// Runtime types generated with workerd@${WORKERD_VERSION} ${surface.compatibilityDate}${flags.length > 0 ? ` ${flags.join(",")}` : ""}\n${MARKER}\n`;
}

// The types worker's own settings, the ones runtime-types boots it with.
const TYPES_CAPNP = `using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
  services = [(name = "types", worker = (modules = [(name = "worker.mjs", esModule = embed "worker.mjs")], compatibilityDate = "2024-01-01", compatibilityFlags = ["nodejs_compat", "rtti_api"]))],
  sockets = [(name = "http", address = "127.0.0.1:0", http = (), service = "types")]);
`;

/** One workerd boot for every surface asked for; returns each runtime half (header, marker, declarations) in order. */
async function runtimeTypes(surfaces: Surface[]): Promise<string[]> {
  const dir = mkdtempSync(join(tmpdir(), "workers-runtime-"));
  try {
    copyFileSync(join(REPO, "node_modules", "workerd", "worker.mjs"), join(dir, "worker.mjs"));
    writeFileSync(join(dir, "config.capnp"), TYPES_CAPNP);
    const workerd = await startWorkerd(["serve", "config.capnp", "--experimental"], dir, ["http"], workerdBin(REPO));
    try {
      const origin = `http://127.0.0.1:${workerd.ports.get("http")}`;
      const halves: string[] = [];
      for (const surface of surfaces) {
        const response = await fetch(origin + typesPath(surface));
        const body = await response.text();
        if (!response.ok)
          throw new Error(`gen-runtime-types: workerd's types worker answered ${response.status} for ${typesPath(surface)}: ${body.slice(0, 500)}`);
        halves.push(runtimeHeader(surface) + body);
      }
      return halves;
    } finally {
      await workerd.stop();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// ── what is stale ──────────────────────────────────────────────────────────

const key = inputsKey();
const current = (file: string) => existsSync(file) && readFileSync(file, "utf8").startsWith(KEY_PREFIX + key + "\n");
const sharedStale = FORCE || !current(OUT) || !current(AUX_OUT);
const garageKey = cfGarageKey();
const garageStale = FORCE || !existsSync(CF_GARAGE_OUT) || !existsSync(CF_GARAGE_KEY) || readFileSync(CF_GARAGE_KEY, "utf8").trim() !== garageKey;

if (!garageStale) console.log(`gen-runtime-types: cf-garage/.cloudflare/types/index.d.ts is current (key ${garageKey})`);
if (!sharedStale) console.log(`gen-runtime-types: config/.generated/workers-runtime{,-aux}.d.ts are current (key ${key}); pass --force to regenerate`);
if (!garageStale && !sharedStale) process.exit(0);

const wanted = [...(sharedStale ? CONFIGS.map((c) => c.config) : []), ...(garageStale ? [CF_GARAGE_CONFIG] : [])];
const surfaces = await Promise.all(wanted.map(runtimeFields));
const garageEnv = garageStale ? cfGarageEnv() : "";
const halves = await runtimeTypes(surfaces);
const bodies = halves.map((half) => half.slice(half.indexOf(MARKER)));

// A floor on each, because a generator that writes an empty file passes every include.
halves.forEach((half, i) => {
  if (bodies[i].length < 400_000) throw new Error(`gen-runtime-types: ${wanted[i]} runtime surface is only ${bodies[i].length} bytes; expected ~650 KB`);
});

mkdirSync(dirname(OUT), { recursive: true });

if (sharedStale) {
  const [site, aux, ...others] = CONFIGS.map((c, i) => ({ ...c, text: "/* eslint-disable */\n" + halves[i], body: bodies[i] }));
  for (const other of others) {
    if (other.body !== aux.body) {
      throw new Error(
        `gen-runtime-types: ${other.config} generates a different runtime surface from ${aux.config} ` +
          `(${other.body.length} vs ${aux.body.length} bytes). The shared auxiliary file no longer fits both; ` +
          `give that program its own generated file rather than typing it against another Worker's runtime.`,
      );
    }
  }
  writeFileSync(OUT, KEY_PREFIX + key + "\n" + site.text);
  writeFileSync(AUX_OUT, KEY_PREFIX + key + "\n" + aux.text);
  console.log(
    `gen-runtime-types: ${site.body.length} bytes -> workers-runtime.d.ts, ${aux.body.length} bytes -> workers-runtime-aux.d.ts (workerd@${WORKERD_VERSION}; ${others.length + 1} auxiliary configs agree)`,
  );
}

if (garageStale) {
  const half = halves[halves.length - 1];
  writeFileSync(CF_GARAGE_OUT, garageEnv + "\n" + half);
  writeFileSync(CF_GARAGE_KEY, garageKey + "\n");
  console.log(
    `gen-runtime-types: ${bodies[bodies.length - 1].length} bytes + inferred Env -> cf-garage/.cloudflare/types/index.d.ts (workerd@${WORKERD_VERSION})`,
  );
}
