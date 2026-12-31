#!/usr/bin/env bun
// cpu-sweep-workerd.ts — cold-isolate CPU per request on REAL bare workerd.
//
//   bun run cpu:sweep:workerd [--gate] [--markdown] [--budget file] [--out file]
//   bun run cpu:sweep:workerd -- --routes /finger,/search.json?q=brotli --samples 3
//   bun run cpu:sweep:workerd -- --replay .build/cpu-sweep-workerd.json --gate
//
// Unlike tools/cpu-sweep.ts (which runs the bundle in Node V8 with stubbed
// bindings and warm-icu.ts), this boots a fresh bare workerd isolate per sample
// (real V8, real ASSETS, real HTMLRewriter, real WebCrypto, real aadhar-counter
// Durable Object), sends one warmup request (/robots.txt) so V8/ICU init is not
// billed to the route, and measures the exact kernel CPU delta (user + system)
// of the workerd PID around the target route request via tools/lib/pid-cpu.ts.
//
// Under --gate, readings are scaled to AMD EPYC 7763 ms using
// config/cpu-budget-workerd.json, checked for host noise (control IQR) and
// runner drift (median ratio across reference routes), and judged against each
// route's ceiling (or GATE_MS for unbudgeted routes).
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { cpus } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { DEFAULT_ROUTES, FLOOR_MAX_MS, GATE_MS, STALE_MS, iqr, judgeWorkerdSweep, median } from "./lib/cpu-sweep-workerd-gate.ts";
import type { RouteSummary, WorkerdBudget, WorkerdReport } from "./lib/cpu-sweep-workerd-gate.ts";
import { pidCpuMs } from "./lib/pid-cpu.ts";
import { bootSite } from "./lib/workerd-boot.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const CONTROL = "/robots.txt";

type RouteSample = {
  route: string;
  status: number;
  cpuMs: number;
  wallMs: number;
  bytes: number;
};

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
      budget: { type: "string", default: join(ROOT, "config/cpu-budget-workerd.json") },
      replay: { type: "string" },
      out: { type: "string", default: ".build/cpu-sweep-workerd.json" },
      markdown: { type: "boolean", default: false },
      gate: { type: "boolean", default: false },
    },
  });

  const budget: WorkerdBudget = JSON.parse(readFileSync(resolve(ROOT, values.budget), "utf8"));
  let report: WorkerdReport;

  if (values.replay) {
    report = JSON.parse(readFileSync(resolve(ROOT, values.replay), "utf8"));
  } else {
    const bundleDir = resolve(ROOT, values.bundle);
    if (!existsSync(join(bundleDir, "index.js"))) {
      throw new Error(`cpu-sweep-workerd: ${join(bundleDir, "index.js")} missing; run \`bun run build\` first`);
    }
    const routes = values.routes ? values.routes.split(",").filter(Boolean) : DEFAULT_ROUTES;
    const samples = Math.max(1, Number.parseInt(values.samples, 10) || 3);
    const controlSamples = Math.max(1, Number.parseInt(values.control, 10) || 5);
    const model = cpus()[0]?.model.trim() ?? "unknown";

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

    report = {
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
  }

  const v = judgeWorkerdSweep(report, budget);
  const { calibrated, scale } = v.calibration;
  writeFileSync(
    resolve(ROOT, values.out),
    JSON.stringify(
      {
        ...report,
        gateMs: v.gateMs,
        calibration: v.calibration,
        reference: v.reference,
        inconclusive: v.inconclusive,
        unknown: v.unknown,
        stale: v.stale.map((r) => r.route),
        broken: v.broken.map((r) => r.route),
        judgedRows: v.rows.map((r) => ({
          route: r.route,
          status: r.status,
          ms: Number(r.ms.toFixed(3)),
          rawMs: Number(r.rawMs.toFixed(3)),
          ceilingMs: r.ceilingMs,
        })),
      },
      null,
      2,
    ) + "\n",
  );

  const units = calibrated
    ? `EPYC 7763 ms (x${scale.toFixed(3)} for this CPU model)`
    : "raw ms: config/cpu-budget-workerd.json has no factor for this CPU model, so the gate judges nothing";
  const pct = (x: number) => `${x > 0 ? "+" : ""}${Math.round(x * 100)}%`;
  const verdict = v.noisy
    ? `inconclusive: the control's spread was ${(v.control.iqrMs * scale).toFixed(2)} ms (over ${FLOOR_MAX_MS})`
    : v.offModel && budget.reference
      ? `inconclusive: its ${v.reference.routes} reference routes read a median ${pct(v.reference.drift)} off their usual EPYC 7763 ms (over ±${Math.round(budget.reference.drift * 100)}%), so this runner is off its model`
      : `${v.over.length} of ${v.rows.length} routes over their ceiling, against a ${(v.control.iqrMs * scale).toFixed(2)} ms floor`;
  const brokenNote = (r: { route: string; status: number }) =>
    `${r.route} answered ${r.status}, so this timed its error page: fix the route, or the local workerd harness in tools/lib/workerd-boot.ts`;
  const notes = [
    ...v.broken.map(brokenNote),
    ...v.unknown.map((r) => `config/cpu-budget-workerd.json names ${r}, which the sweep doesn't know`),
    ...v.stale.map((r) => `${r.route} reads ${r.ms.toFixed(2)} ms, under ${STALE_MS} ms, half the gate: drop its entry from config/cpu-budget-workerd.json`),
  ];

  if (values.markdown) {
    const md =
      [
        `### CPU per request, cold isolate (workerd)\n\n${verdict}. Units: ${units}, on ${v.machine}.\n`,
        `| Route | Status | Cold CPU (ms) | Ceiling | Wall (ms) | Bytes |\n|---|---:|---:|---:|---:|---:|`,
        ...v.rows.map(
          (r) =>
            `| \`${r.route}\` | ${r.status} | ${r.ms > r.ceilingMs ? "**" + r.ms.toFixed(2) + "**" : r.ms.toFixed(2)} | ${r.ceilingMs} | ${r.medianWallMs.toFixed(2)} | ${r.bytes} |`,
        ),
        `\nControl \`${CONTROL}\`: median ${(v.control.medianCpuMs * scale).toFixed(2)} ms, IQR ${(v.control.iqrMs * scale).toFixed(2)} ms.`,
        ...notes.map((n) => `\n- ${n}`),
      ].join("\n") + "\n";
    process.stdout.write(md);
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, md);
  } else {
    console.log(
      `cpu-sweep-workerd: ${verdict}; units: ${units}; ${v.machine}; control ${CONTROL} ${(v.control.medianCpuMs * scale).toFixed(2)} ms (IQR ${(v.control.iqrMs * scale).toFixed(2)} ms)`,
    );
    for (const r of v.rows) {
      console.log(
        `  ${r.ms > r.ceilingMs ? "over " : "     "} ${r.ms.toFixed(2).padStart(6)} ms  ceiling ${String(r.ceilingMs).padStart(4)}  [${r.status}]  ${r.route}`,
      );
    }
    for (const n of notes) console.log(`  note: ${n}`);
  }

  const annotate = (level: "error" | "warning", text: string) =>
    console.log(process.env.GITHUB_ACTIONS ? `::${level} title=CPU per route (workerd)::${text}` : `cpu-sweep-workerd: ${text}`);
  if (values.gate) {
    if (!calibrated) annotate("warning", `--gate judged nothing: config/cpu-budget-workerd.json has no factor for "${v.machine}"`);
    else if (v.inconclusive) annotate("warning", `--gate judged nothing, because the run was ${verdict}`);
    else {
      for (const r of v.over) {
        annotate(
          "error",
          `${r.route} read ${r.ms.toFixed(2)} ms, over ${budget.routes[r.route] ? `the ${r.ceilingMs} ms ceiling config/cpu-budget-workerd.json allows it` : `the ${GATE_MS} ms gate`}`,
        );
      }
    }
    for (const r of v.broken) annotate("error", brokenNote(r));
    for (const r of v.unknown) annotate("error", `config/cpu-budget-workerd.json names ${r}, which the sweep doesn't know`);
  }
  process.exit(values.gate && v.failed ? 1 : 0);
}

if (import.meta.main) await main();
