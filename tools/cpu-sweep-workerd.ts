#!/usr/bin/env bun
// cpu-sweep-workerd.ts — cold-isolate CPU per request on REAL bare workerd.
//
//   bun run cpu:sweep:workerd
//   bun run cpu:sweep:workerd -- --routes /finger,/search.json?q=brotli --samples 3
//   bun run cpu:sweep:workerd -- --markdown --out .build/cpu-sweep-workerd.json
//
// Unlike tools/cpu-sweep.ts (which runs the bundle in Node V8 with stubbed
// bindings and warm-icu.ts), this boots a fresh bare workerd isolate per sample
// (real V8, real ASSETS, real HTMLRewriter, real WebCrypto, real aadhar-counter
// Durable Object), sends one warmup request (/robots.txt) so V8/ICU init is not
// billed to the route, and measures the exact kernel CPU delta (user + system)
// of the workerd PID around the target route request via tools/lib/pid-cpu.ts.
//
// Runs side-by-side with tools/cpu-sweep.ts until CI collects 20 calibrated runs
// to fit workerd machine factors and ceilings in config/cpu-budget.json.
import { existsSync, writeFileSync } from "node:fs";
import { cpus } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { pidCpuMs } from "./lib/pid-cpu.ts";
import { bootSite } from "./lib/workerd-boot.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const CONTROL = "/robots.txt";

const DEFAULT_ROUTES = [
  "/",
  "/finger",
  "/photos/query.json",
  "/photos/query.json?q=red+car",
  "/photos/query.json?q=classic+chrome+bridge&limit=100",
  "/search?q=brotli",
  "/search.json?q=brotli",
  "/search.json?q=what+does+he+think+about+agents",
  "/ask?query=dictionary",
  "/coffee/slots.html",
  "/reading/list.html",
  "/dict",
  "/radar",
  "/encode",
  "/cache",
  "/this-page-does-not-exist",
  "POST /mcp search_site",
];

type RouteSample = {
  route: string;
  status: number;
  cpuMs: number;
  wallMs: number;
  bytes: number;
};

type RouteSummary = {
  route: string;
  status: number;
  medianCpuMs: number;
  medianWallMs: number;
  samples: number[];
  bytes: number;
};

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function iqr(values: number[]): number {
  if (values.length < 4) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const q1 = sorted[Math.floor((sorted.length - 1) * 0.25)];
  const q3 = sorted[Math.floor((sorted.length - 1) * 0.75)];
  return q3 - q1;
}

function requestSpec(route: string): { path: string; init?: RequestInit } {
  if (route === "POST /mcp search_site") {
    return {
      path: "/mcp",
      init: {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "search_site", arguments: { query: "brotli" } } }),
      },
    };
  }
  return { path: route };
}

/** Measures one cold-isolate request on a fresh bare workerd boot. */
export async function measureColdWorkerdRoute(bundleDir: string, route: string): Promise<RouteSample> {
  const boot = await bootSite({ root: ROOT, bundle: bundleDir, seed: false });
  try {
    // One warmup request on the control path so process/V8/ASSETS init is not
    // charged to the route under test.
    const warm = await fetch(`${boot.url}${CONTROL}`);
    await warm.arrayBuffer();

    const spec = requestSpec(route);
    const cpuBefore = pidCpuMs(boot.pid);
    const wallBefore = performance.now();
    const res = await fetch(`${boot.url}${spec.path}`, spec.init);
    const body = await res.arrayBuffer();
    const wallMs = performance.now() - wallBefore;
    const cpuMs = Math.max(0, pidCpuMs(boot.pid) - cpuBefore);

    return { route, status: res.status, cpuMs, wallMs, bytes: body.byteLength };
  } finally {
    await boot.stop();
  }
}

async function main() {
  const { values } = parseArgs({
    options: {
      routes: { type: "string" },
      samples: { type: "string", default: "3" },
      control: { type: "string", default: "5" },
      bundle: { type: "string", default: ".build/worker" },
      out: { type: "string", default: ".build/cpu-sweep-workerd.json" },
      markdown: { type: "boolean", default: false },
    },
  });

  const bundleDir = resolve(ROOT, values.bundle);
  if (!existsSync(join(bundleDir, "index.js"))) {
    throw new Error(`cpu-sweep-workerd: ${join(bundleDir, "index.js")} missing; run \`bun run build\` first`);
  }
  const routes = values.routes ? values.routes.split(",").filter(Boolean) : DEFAULT_ROUTES;
  const samples = Math.max(1, Number.parseInt(values.samples, 10) || 3);
  const controlSamples = Math.max(1, Number.parseInt(values.control, 10) || 5);
  const model = cpus()[0]?.model ?? "unknown";

  const controlRuns: number[] = [];
  for (let i = 0; i < controlSamples; i++) {
    controlRuns.push((await measureColdWorkerdRoute(bundleDir, CONTROL)).cpuMs);
  }

  const summaries: RouteSummary[] = [];
  for (const route of routes) {
    const runs: RouteSample[] = [];
    for (let i = 0; i < samples; i++) runs.push(await measureColdWorkerdRoute(bundleDir, route));
    summaries.push({
      route,
      status: runs[0].status,
      medianCpuMs: median(runs.map((r) => r.cpuMs)),
      medianWallMs: median(runs.map((r) => r.wallMs)),
      samples: runs.map((r) => Number(r.cpuMs.toFixed(3))),
      bytes: runs[0].bytes,
    });
  }
  summaries.sort((a, b) => b.medianCpuMs - a.medianCpuMs);

  const report = {
    runtime: "workerd",
    machine: model,
    control: {
      route: CONTROL,
      medianCpuMs: Number(median(controlRuns).toFixed(3)),
      iqrMs: Number(iqr(controlRuns).toFixed(3)),
      samples: controlRuns.map((v) => Number(v.toFixed(3))),
    },
    routes: summaries,
  };
  writeFileSync(resolve(ROOT, values.out), JSON.stringify(report, null, 2) + "\n");

  if (values.markdown) {
    console.log(`### workerd CPU sweep (${model})`);
    console.log(`Control \`${CONTROL}\`: median ${report.control.medianCpuMs.toFixed(2)} ms, IQR ${report.control.iqrMs.toFixed(2)} ms\n`);
    console.log("| Route | Status | Cold CPU (ms) | Wall (ms) | Bytes |");
    console.log("|---|---:|---:|---:|---:|");
    for (const s of summaries) {
      console.log(`| \`${s.route}\` | ${s.status} | ${s.medianCpuMs.toFixed(2)} | ${s.medianWallMs.toFixed(2)} | ${s.bytes} |`);
    }
  } else {
    console.log(
      `cpu-sweep-workerd (${model}) — control ${CONTROL}: median ${report.control.medianCpuMs.toFixed(2)} ms (IQR ${report.control.iqrMs.toFixed(2)} ms)`,
    );
    for (const s of summaries) {
      console.log(`  ${s.medianCpuMs.toFixed(2).padStart(6)} ms CPU  ${s.medianWallMs.toFixed(2).padStart(6)} ms wall  [${s.status}]  ${s.route}`);
    }
  }
}

if (import.meta.main) await main();
