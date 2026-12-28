// Pure scaling and gating logic for tools/cpu-sweep-workerd.ts (Node- and
// Bun-safe, with no bun:ffi or workerd dependency so test:node runs it too).

export const GATE_MS = 8;
export const STALE_MS = 4;
export const FLOOR_MAX_MS = 1.0;

export const DEFAULT_ROUTES = [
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

export type RouteSummary = {
  route: string;
  status: number;
  medianCpuMs: number;
  medianWallMs: number;
  samples: number[];
  bytes: number;
};

export type WorkerdReport = {
  runtime: "workerd";
  machine: string;
  control: {
    route: string;
    medianCpuMs: number;
    iqrMs: number;
    samples: number[];
  };
  routes: RouteSummary[];
};

export type WorkerdBudget = {
  machines: Record<string, { factor: number; runs: number }>;
  reference?: { drift: number; routes: Record<string, number> };
  routes: Record<string, { ceilingMs: number; why: string }>;
};

export type JudgedRow = RouteSummary & {
  ms: number;
  rawMs: number;
  ceilingMs: number;
};

export type WorkerdVerdict = {
  gateMs: number;
  machine: string;
  calibration: { calibrated: boolean; scale: number };
  control: { route: string; medianCpuMs: number; iqrMs: number; samples: number[] };
  reference: { drift: number; routes: number };
  noisy: boolean;
  offModel: boolean;
  inconclusive: boolean;
  judged: boolean;
  over: JudgedRow[];
  unknown: string[];
  broken: JudgedRow[];
  stale: JudgedRow[];
  rows: JudgedRow[];
  failed: boolean;
};

export function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

export function iqr(values: number[]): number {
  if (values.length < 4) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const q1 = sorted[Math.floor((sorted.length - 1) * 0.25)];
  const q3 = sorted[Math.floor((sorted.length - 1) * 0.75)];
  return q3 - q1;
}

/** Scales a workerd sweep against `budget` and computes the gate verdict. */
export function judgeWorkerdSweep(report: WorkerdReport, budget: WorkerdBudget, knownRoutes: readonly string[] = DEFAULT_ROUTES): WorkerdVerdict {
  const machine = report.machine.trim();
  const calibrated = machine in budget.machines;
  const scale = calibrated ? budget.machines[machine].factor : 1;
  const known = new Set([...knownRoutes, ...report.routes.map((r) => r.route)]);

  const rows: JudgedRow[] = report.routes
    .map((r) => {
      const rawMs = r.samples.length ? median(r.samples) : r.medianCpuMs;
      return {
        ...r,
        rawMs,
        ms: rawMs * scale,
        ceilingMs: budget.routes[r.route]?.ceilingMs ?? GATE_MS,
      };
    })
    .sort((a, b) => b.ms - a.ms);

  const controlIqr = report.control.samples.length ? iqr(report.control.samples) : report.control.iqrMs;
  const over = rows.filter((r) => r.ms > r.ceilingMs);
  const unknown = [...new Set([...Object.keys(budget.routes), ...Object.keys(budget.reference?.routes ?? {})])].filter((r) => !known.has(r));
  const broken = rows.filter((r) => budget.routes[r.route] && r.status >= 500);
  const stale = rows.filter((r) => budget.routes[r.route] && r.ms < STALE_MS && !broken.includes(r));
  const noisy = controlIqr * scale > FLOOR_MAX_MS;

  const refs = calibrated && budget.reference ? budget.reference.routes : {};
  const ratios = rows.filter((r) => r.route in refs).map((r) => r.ms / refs[r.route]);
  const drift = ratios.length ? median(ratios) - 1 : 0;
  const offModel = budget.reference !== undefined && ratios.length > 0 && Math.abs(drift) > budget.reference.drift;
  const inconclusive = noisy || offModel;
  const judged = calibrated && !inconclusive;
  const failed = (judged && over.length > 0) || unknown.length > 0 || broken.length > 0;

  return {
    gateMs: GATE_MS,
    machine,
    calibration: { calibrated, scale },
    control: { ...report.control, iqrMs: Number(controlIqr.toFixed(3)) },
    reference: { drift, routes: ratios.length },
    noisy,
    offModel,
    inconclusive,
    judged,
    over,
    unknown,
    broken,
    stale,
    rows,
    failed,
  };
}
