// ── claims: the test-kind claims, asserted ───────────────────────────────────
//
// Each case here is the check behind one `"kind": "test"` record in
// src/worker/claims.json, named "claim <id>". validate runs it on every commit
// that can reach production, which is why /claims.json dates these claims by
// the serving version's upload. contract-every-claim-has-a-fresh-record holds
// the case names and the records to each other.
import { assert, readFileSync, test } from "./contract-shared.ts";
import { readdirSync } from "node:fs";

const ROOT = new URL("../../", import.meta.url);
const read = (path: string) => readFileSync(new URL(path, ROOT), "utf8");
const list = (dir: string, ext: string) =>
  readdirSync(new URL(dir, ROOT), { recursive: true })
    .map(String)
    .filter((p) => p.endsWith(ext))
    .map((p) => `${dir}/${p}`);

test("claim site-view-transitions-off", () => {
  // The opt-in is a CSS rule, so read stylesheets and pages' <style> blocks,
  // where prose that names the rule (horizon's cards) cannot match.
  const css = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, "");
  const styles = (html: string) => [...html.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)].map((m) => css(m[1])).join("\n");
  const sources = [...list("src/styles", ".css").map((f) => [f, css(read(f))]), ...list("src/pages", ".html").map((f) => [f, styles(read(f))])];
  const mules = new Set(["src/pages/garage/vt-b.html", "src/pages/garage/vt-check.html"]);
  const optedIn = sources.filter(([, s]) => /@view-transition\s*\{/.test(s)).map(([f]) => f);
  assert.deepEqual(
    optedIn.filter((f) => !mules.has(f)),
    [],
    "only the vt-check mule pair may opt in",
  );
  assert.deepEqual(optedIn.filter((f) => mules.has(f)).sort(), [...mules].sort(), "the mule pair stopped opting in, so this test can no longer see an opt-in");
});

test("claim horizon-nightly-probe-sweep", () => {
  const canary = read(".github/workflows/canary.yml");
  assert.match(canary, /^ {2}schedule:\n {4}- cron: "[^"]+"/m, "canary.yml has no nightly schedule");
  assert.match(
    canary,
    /- name: Diff horizon's probes across stable and prerelease\n[\s\S]*?bun run canary:browsers/,
    "the canary leg that runs horizon's probes is gone",
  );
  assert.equal(JSON.parse(read("package.json")).scripts["canary:browsers"], "bun tools/canary-browsers.ts");
});
