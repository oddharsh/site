// Pure planner and file rewriter for Cloudflare Workers compatibility dates.
//
// Dependabot has no ecosystem for Worker runtime compatibility dates, so
// `bun run compat:pin` (.github/workflows/compat-pin.yml) owns them in the same
// shape deps-pin.yml owns npm pins: one canonical list of Worker configs, one
// pure planner testable with no network, and one writer that preserves comments.
//
// `config/dev/cloudflare.config.ts` is deliberately NOT listed here because it
// spreads production's `cloudflare.config.ts` and inherits its date directly.

import { existsSync, readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { asText } from "../../src/worker/lib/parse.ts";

export type CompatFormat = "ts" | "jsonc" | "toml";

export type CompatConfigDecl = {
  /** Repo-relative path to the Worker configuration file. */
  path: string;
  /** Worker display name for reports and PR summaries. */
  worker: string;
  /** Config syntax carrying the compatibility date. */
  format: CompatFormat;
};

/** Every standalone Worker config that declares its own compatibility date. */
export const COMPAT_CONFIGS: readonly CompatConfigDecl[] = [
  { path: "cloudflare.config.ts", worker: "aadhar-sh", format: "ts" },
  { path: "counter/wrangler.jsonc", worker: "aadhar-counter", format: "jsonc" },
  { path: "cal/wrangler.test.toml", worker: "cal-aadhar-sh-tests", format: "toml" },
  { path: "cf-garage/cloudflare.config.ts", worker: "cf-garage", format: "ts" },
  { path: "lwe-ask/cloudflare.config.ts", worker: "lwe-ask", format: "ts" },
  { path: "lens-reader/cloudflare.config.ts", worker: "lens-reader", format: "ts" },
];

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

const PATTERNS: Record<CompatFormat, RegExp> = {
  ts: /^(\s*compatibilityDate:\s*")(\d{4}-\d{2}-\d{2})(",?)$/gm,
  jsonc: /^(\s*"compatibility_date":\s*")(\d{4}-\d{2}-\d{2})(",?)$/gm,
  toml: /^(\s*compatibility_date\s*=\s*")(\d{4}-\d{2}-\d{2})(")$/gm,
};

export function isIsoDate(value: string): boolean {
  if (!ISO_DATE.test(value)) return false;
  const parsed = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(parsed) && new Date(parsed).toISOString().slice(0, 10) === value;
}

/** Extract the single declared compatibility date from a config file. Throws if absent or ambiguous. */
export function readCompatDate(text: string, format: CompatFormat, label = "config"): string {
  const matches = [...text.matchAll(PATTERNS[format])];
  if (matches.length !== 1) {
    throw new Error(`${label}: expected exactly 1 compatibility date declaration, found ${matches.length}`);
  }
  return matches[0][2];
}

/** Rewrite the single declared compatibility date while preserving all surrounding lines and comments. */
export function rewriteCompatDate(text: string, format: CompatFormat, target: string, label = "config"): string {
  if (!isIsoDate(target)) throw new Error(`invalid compatibility date ${JSON.stringify(target)} (expected YYYY-MM-DD)`);
  // Validate uniqueness before replacing so an unexpected file shape fails closed.
  readCompatDate(text, format, label);
  return text.replace(PATTERNS[format], `$1${target}$3`);
}

export type CompatCurrent = CompatConfigDecl & { current: string };
export type CompatUpdate = CompatConfigDecl & { from: string; to: string };
export type CompatPlan = {
  target: string;
  entries: CompatCurrent[];
  updates: CompatUpdate[];
};

/** Plan forward-only bumps for every config whose date lags behind `target`. */
export function planCompatDateBump(entries: readonly CompatCurrent[], target: string): CompatPlan {
  if (!isIsoDate(target)) throw new Error(`invalid target compatibility date ${JSON.stringify(target)}`);
  const updates: CompatUpdate[] = [];
  for (const entry of entries) {
    if (!isIsoDate(entry.current)) throw new Error(`${entry.path}: invalid current date ${JSON.stringify(entry.current)}`);
    if (entry.current < target) updates.push({ path: entry.path, worker: entry.worker, format: entry.format, from: entry.current, to: target });
  }
  return { target, entries: [...entries], updates };
}

/**
 * Resolve the pinned workerd package's declared `compatibilityDate`, clamped to
 * today's UTC date so a pre-dated runtime build never proposes a future date.
 */
export function resolveWorkerdCompatDate(
  root: string,
  todayUtc = new Date().toISOString().slice(0, 10),
): { workerdVersion: string; workerdDate: string; target: string } {
  const wranglerPkg = join(root, "node_modules", "wrangler", "package.json");
  let workerdEntry: string | null = null;
  if (existsSync(wranglerPkg)) {
    try {
      workerdEntry = createRequire(wranglerPkg).resolve("workerd");
    } catch {
      workerdEntry = null;
    }
  }
  // Fallback for Bun's isolated store when resolving through symlinks.
  if (!workerdEntry) {
    const bunDir = join(root, "node_modules", ".bun");
    if (existsSync(bunDir)) {
      const hit = readdirSync(bunDir).find((d) => d.startsWith("workerd@"));
      if (hit) workerdEntry = join(bunDir, hit, "node_modules", "workerd", "lib", "main.js");
    }
  }
  if (!workerdEntry || !existsSync(workerdEntry)) {
    throw new Error("could not locate installed workerd package; run `bun install --frozen-lockfile` first");
  }
  const mod = createRequire(import.meta.url)(workerdEntry) as { compatibilityDate?: unknown; version?: unknown };
  const workerdDate = asText(mod.compatibilityDate, "");
  const workerdVersion = asText(mod.version, "unknown");
  if (!isIsoDate(workerdDate)) {
    throw new Error(`installed workerd (${workerdVersion}) exported invalid compatibilityDate ${JSON.stringify(mod.compatibilityDate)}`);
  }
  const target = workerdDate <= todayUtc ? workerdDate : todayUtc;
  return { workerdVersion, workerdDate, target };
}

/** Read all declared Worker configs from `root`. */
export function readAllCompatConfigs(root: string): CompatCurrent[] {
  return COMPAT_CONFIGS.map((decl) => {
    const text = readFileSync(join(root, decl.path), "utf8");
    return { ...decl, current: readCompatDate(text, decl.format, decl.path) };
  });
}
