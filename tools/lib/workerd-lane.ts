// ── which contract tests must also pass in workerd, and what a miss means ──
//
// The contract suite runs under bun. Production runs in workerd. A test that
// exercises code the Worker ships (anything reachable from a Worker entry) is
// run a second time inside workerd by tools/test-workerd.ts, and these pure
// functions decide what each result means:
//
//   - membership: a test is in the lane when one of its own imports, or one of
//     the names it takes from contract-shared.ts, comes from a module the Worker
//     bundle contains. A test that reads build output (the quiz answer-key check
//     reads .build/public) is not, because workerd only serves those bytes.
//   - verdict: in the lane, a test that passes under bun and not in workerd is
//     "host" when it touched a host-only package or a node API workerd stubs
//     (it needs a process, so it stays a bun test), and otherwise a "finding".
//     A finding is either a listed gap in config/workerd-gaps.json or new.
//     A listed gap that no longer reproduces is "stale", so the list can't rot.
//
// Decided 2026-11-21: classify host-ness by recorded touches and workerd's own
// "not implemented" errors, never by the failure's message alone. Matching
// messages sorted 208 failures as host and left about 30 wrangler-config reads
// (whose stub returned a value, then failed later as "config.worker is not an
// object") posing as findings.

export type Status = "pass" | "fail" | "skip";

export interface WorkerdResult {
  name: string;
  status: Status;
  error?: string;
  touched: string[];
}

export interface Gap {
  /** `<file> :: <test name>`, or `<file> :: <load>` for a file that won't load. */
  test: string;
  /** Where the difference lives. */
  cause: "workerd" | "lane" | "test-code";
  why: string;
  /** Upstream issue or PR, when there is one. */
  link?: string;
}

export type Verdict = { kind: "agree" } | { kind: "host"; via: string } | { kind: "known"; gap: Gap } | { kind: "new"; status: Status; error: string };

/** Errors workerd raises for node APIs it stubs, which only a host process has. */
const WORKERD_HOST_ERROR =
  /method is not implemented|Dynamic require of "node:(child_process|vm|worker_threads)"|Module not found: file:\/\/\/tmp\/|createRequire\(\.\.\.\)\.resolve is not a function|at new DatabaseSync \(node:sqlite/;

export const LOAD = "<load>";
export const testKey = (file: string, name: string) => `${file} :: ${name}`;

const BUN_RUNTIME = "bun:wrap";

/**
 * Module to the modules it imports, from a Bun.build metafile. With `splitting`,
 * a bundled dynamic import is `external` with its output chunk as `path`, and
 * `entryPoint` names the source module (bun-types documents this; esbuild gives
 * the source as `path`). Filtering on `external` alone drops every lazy edge,
 * and with it the tests that reach Worker code only through one. `bun:wrap` is
 * Bun's own runtime helper: as a node it joins every file that needs it to the
 * Worker's modules.
 */
export function importGraph(metafile: Pick<Bun.BuildMetafile, "inputs">): Record<string, string[]> {
  const graph: Record<string, string[]> = {};
  for (const [path, input] of Object.entries(metafile.inputs)) {
    if (path === BUN_RUNTIME) continue;
    graph[path] = input.imports.flatMap((i) => {
      if (i.path === BUN_RUNTIME) return [];
      if (i.entryPoint !== undefined) return [i.entryPoint];
      return i.external ? [] : [i.path];
    });
  }
  return graph;
}

/** Every module reachable from the entries in an import graph. */
export function reachable(graph: Record<string, string[]>, entries: string[]): Set<string> {
  const seen = new Set<string>();
  const queue = [...entries];
  for (let i = 0; i < queue.length; i++) {
    const m = queue[i];
    if (seen.has(m)) continue;
    seen.add(m);
    for (const next of graph[m] ?? []) if (!seen.has(next)) queue.push(next);
  }
  return seen;
}

/** Local name to source module, for each name a file imports with `import { ... } from`. */
export function namedImports(source: string, resolve: (spec: string) => string): Map<string, string> {
  const out = new Map<string, string>();
  for (const m of source.matchAll(/import\s+(?:type\s+)?(?:\w+\s*,\s*)?\{([^}]*)\}\s*from\s*"([^"]+)"/g)) {
    const from = resolve(m[2]);
    for (const part of m[1].split(",")) {
      const words = part
        .replace(/^\s*type\s+/, "")
        .trim()
        .split(/\s+as\s+/);
      const local = words.at(-1)?.trim();
      if (local) out.set(local, from);
    }
  }
  return out;
}

export function inLane(input: { directImports: string[]; sharedNames: string[]; sharedSource: Map<string, string>; workerModules: Set<string> }): boolean {
  if (input.directImports.some((m) => input.workerModules.has(m))) return true;
  return input.sharedNames.some((n) => input.workerModules.has(input.sharedSource.get(n) ?? ""));
}

export function verdict(input: { key: string; workerd: WorkerdResult; bun: Status | undefined; fileTouched: string[]; gaps: Map<string, Gap> }): Verdict {
  const { workerd, bun } = input;
  if (workerd.status === "pass") return { kind: "agree" };
  // Only a test bun passes can show a workerd difference; one bun also skips or
  // fails says nothing about workerd.
  if (bun !== "pass") return { kind: "agree" };
  const touched = [...workerd.touched, ...input.fileTouched];
  if (touched.length > 0) return { kind: "host", via: touched[0] };
  const error = workerd.error ?? "";
  if (WORKERD_HOST_ERROR.test(error)) return { kind: "host", via: WORKERD_HOST_ERROR.exec(error)?.[0] ?? "" };
  const gap = input.gaps.get(input.key);
  if (gap) return { kind: "known", gap };
  return { kind: "new", status: workerd.status, error: error.split("\n")[0] };
}

/** Listed gaps whose test now agrees, or no longer exists in the lane. */
export function staleGaps(gaps: Map<string, Gap>, stillDiffering: Set<string>): Gap[] {
  return [...gaps.values()].filter((g) => !stillDiffering.has(g.test));
}

/**
 * The lane's own machinery: a change to any of these can move every lane
 * verdict, though no test reads it under bun, so test-inputs' map can't see it.
 * `workerd` is the package, as bun.lock names it: its bump is what fixes a gap.
 */
export const MACHINERY = [
  "tools/test-workerd.ts",
  "tools/lib/workerd-lane.ts",
  "tools/lib/workerd-node-test.ts",
  "tools/lib/workerd-serve.ts",
  "tools/lib/site-config.ts",
  "tools/lib/no-network.ts",
  "config/workerd-gaps.json",
  "cloudflare.config.ts",
  "workerd",
];

/**
 * Which test files the lane may run. `picked` is the suite's own selection
 * (`test-inputs.ts select`) on a pull request, null on a push; `moved` is the
 * diff's paths and the packages its bun.lock lines name. A pick narrows the lane
 * unless the diff moved its machinery. Added 2026-12-07: the lane ran after the
 * suite in validate, a median 21 s on the critical path of every pull request,
 * mostly on diffs it can't reach.
 */
export function lanePick(picked: readonly string[] | null, moved: readonly string[]): { pick: Set<string> | null; why: string } {
  if (picked === null) return { pick: null, why: "no pick, so every lane test runs" };
  const machinery = moved.filter((f) => MACHINERY.includes(f));
  if (machinery.length) return { pick: null, why: `${machinery.join(", ")} changed, so every lane test runs` };
  return { pick: new Set(picked), why: `the suite picked ${picked.length} test file(s)` };
}

/** The gaps a narrowed run can judge: those whose test file it ran. */
export function gapsRun(gaps: Map<string, Gap>, ran: readonly string[]): Map<string, Gap> {
  const files = new Set(ran);
  return new Map([...gaps].filter(([key]) => files.has(key.slice(0, key.indexOf(" :: ")))));
}
