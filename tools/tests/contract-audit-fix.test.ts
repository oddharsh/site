// ── audit-fix parses bun audit fix output without looping on blocked ranges ──
import { formatAuditPrBody, parseAuditFixOutput } from "../audit-fix.ts";
import { assert, test } from "./contract-shared.ts";

test("parseAuditFixOutput extracts fixable transitive upgrades", () => {
  const out = [
    "bun audit fix v1.5.0 (9749a871a)",
    "",
    "  🔍 Resolving...   🔍 semver [3/2] fixing:",
    "  ↑ semver 7.8.5 → 7.8.6",
    "",
    "Would fix 1 vulnerability in 1 package (checked 117) [280.00ms]",
  ].join("\n");
  assert.deepEqual(parseAuditFixOutput(out, "bun.lock"), {
    fixedCount: 1,
    remainingCount: 0,
    upgrades: [{ pkg: "semver", from: "7.8.5", to: "7.8.6", lockfile: "bun.lock" }],
  });
});

test("parseAuditFixOutput ignores upgrades blocked by a dependent's range", () => {
  const out = [
    "bun audit fix v1.5.0 (9749a871a)",
    "",
    "  🔍 Resolving...   🔍 domutils [3/2] fixing:",
    "  ↑ domutils 4.0.2 → 4.1.0",
    "",
    "blocked by a dependent's range:",
    "  ↑ domutils 4.0.2 → 4.1.0",
    "    css-select@7.0.0 depends on domutils@4.0.2",
    "",
    "  🔍 Resolving [3/6]   🔍 domhandler [11/10]   🔒 Saving lockfile... Fixed 0 vulnerabilities in 1 package (checked 15) [488.00ms]",
    "6 vulnerabilities remaining",
  ].join("\n");
  assert.deepEqual(parseAuditFixOutput(out, "lens-reader/bun.lock"), {
    fixedCount: 0,
    remainingCount: 6,
    upgrades: [],
  });
});

test("parseAuditFixOutput reads a clean audit as zero work", () => {
  const out = "bun audit fix v1.5.0 (9749a871a)\n\nNo vulnerabilities found (checked 117 packages) [361.00ms]\n";
  assert.deepEqual(parseAuditFixOutput(out, "bun.lock"), {
    fixedCount: 0,
    remainingCount: 0,
    upgrades: [],
  });
});

test("formatAuditPrBody lists upgrades and notes unfixable advisories when any remain", () => {
  const body = formatAuditPrBody([{ pkg: "semver", from: "7.8.5", to: "7.8.6", lockfile: "bun.lock" }], ["bun.lock"], 2);
  assert.match(body, /\| \[`semver`\]\(https:\/\/www\.npmjs\.com\/package\/semver\?activeTab=versions\) \| 7\.8\.5 \| \*\*7\.8\.6\*\* \| `bun\.lock` \|/);
  assert.match(body, /2 remaining advisory\(ies\)/);
});
