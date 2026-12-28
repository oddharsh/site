// ── compatibility date configs and automated compat:pin planner ──────────────
import { ROOT, assert, readFile, test } from "./contract-shared.ts";
import { readdirSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

import {
  COMPAT_CONFIGS,
  isIsoDate,
  planCompatDateBump,
  readAllCompatConfigs,
  readCompatDate,
  resolveWorkerdCompatDate,
  rewriteCompatDate,
} from "../lib/compat-date.ts";

const root = fileURLToPath(ROOT);

test("every standalone Worker config in the tree is declared in COMPAT_CONFIGS", () => {
  // Walk top-level and one-level-deep Worker config files so a new auxiliary
  // Worker cannot silently fall out of compat:pin's coverage.
  const candidates = [
    "cloudflare.config.ts",
    ...readdirSync(root, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.startsWith(".") && e.name !== "node_modules" && e.name !== "config")
      .flatMap((d) => {
        const sub = readdirSync(join(root, d.name));
        return sub
          .filter((f) => f === "cloudflare.config.ts" || f === "wrangler.jsonc" || f === "wrangler.toml" || f === "wrangler.test.toml")
          .map((f) => `${d.name}/${f}`);
      }),
  ].sort();
  const found = candidates.filter((rel) => statSync(join(root, rel)).isFile());
  const declared = COMPAT_CONFIGS.map((c) => c.path).sort();
  assert.deepEqual(declared, found, "COMPAT_CONFIGS must match every standalone Worker config in the repo");
});

test("every declared Worker config carries a valid ISO compatibility date and agrees with production", () => {
  const entries = readAllCompatConfigs(root);
  assert.equal(entries.length, COMPAT_CONFIGS.length);
  const site = entries.find((e) => e.path === "cloudflare.config.ts");
  assert.ok(site);
  for (const e of entries) {
    assert.ok(isIsoDate(e.current), `${e.path}: ${e.current} is not a valid YYYY-MM-DD date`);
    assert.equal(e.current, site.current, `${e.path} (${e.current}) drifted from cloudflare.config.ts (${site.current})`);
  }
});

test("resolveWorkerdCompatDate reads the installed workerd package and clamps future dates", () => {
  const resolved = resolveWorkerdCompatDate(root, "2026-11-28");
  assert.ok(isIsoDate(resolved.workerdDate), `unexpected workerdDate: ${resolved.workerdDate}`);
  assert.ok(resolved.target <= "2026-11-28");
  // Control: clamping holds when workerdDate sits ahead of todayUtc.
  const clamped = resolveWorkerdCompatDate(root, "2020-01-01");
  assert.equal(clamped.target, "2020-01-01");
});

test("readCompatDate and rewriteCompatDate preserve comments and fail closed on missing/duplicate keys", () => {
  const tsSample = '// keep comment\nconst w = {\n  compatibilityDate: "2026-06-01",\n};\n';
  assert.equal(readCompatDate(tsSample, "ts"), "2026-06-01");
  const tsRewritten = rewriteCompatDate(tsSample, "ts", "2026-11-17");
  assert.equal(tsRewritten, '// keep comment\nconst w = {\n  compatibilityDate: "2026-11-17",\n};\n');

  const jsoncSample = '{\n  // note\n  "compatibility_date": "2026-06-01",\n}\n';
  assert.equal(readCompatDate(jsoncSample, "jsonc"), "2026-06-01");
  assert.equal(rewriteCompatDate(jsoncSample, "jsonc", "2026-11-17"), '{\n  // note\n  "compatibility_date": "2026-11-17",\n}\n');

  const tomlSample = '# note\ncompatibility_date = "2026-06-01"\n';
  assert.equal(readCompatDate(tomlSample, "toml"), "2026-06-01");
  assert.equal(rewriteCompatDate(tomlSample, "toml", "2026-11-17"), '# note\ncompatibility_date = "2026-11-17"\n');

  // Controls: missing key, duplicate key, and bogus date each throw.
  assert.throws(() => readCompatDate("export default {};", "ts"), /expected exactly 1/);
  assert.throws(() => readCompatDate('compatibilityDate: "2026-06-01",\ncompatibilityDate: "2026-07-01",', "ts"), /expected exactly 1/);
  assert.throws(() => rewriteCompatDate(tsSample, "ts", "2026-02-30"), /invalid compatibility date/);
});

test("planCompatDateBump is forward-only and skips configs already at or ahead of target", () => {
  const plan = planCompatDateBump(
    [
      { path: "a", worker: "a", format: "ts", current: "2026-06-01" },
      { path: "b", worker: "b", format: "ts", current: "2026-11-17" },
      { path: "c", worker: "c", format: "ts", current: "2026-12-01" },
    ],
    "2026-11-17",
  );
  assert.deepEqual(
    plan.updates.map((u) => [u.path, u.from, u.to]),
    [["a", "2026-06-01", "2026-11-17"]],
  );
});

test("cloudflare.config.ts keeps request_signal_passthrough off", async () => {
  const text = await readFile(new URL("cloudflare.config.ts", ROOT), "utf8");
  assert.doesNotMatch(text, /["']request_signal_passthrough["']/, "request_signal_passthrough must stay off to protect waitUntil side effects");
});
