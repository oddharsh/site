// `bun run deps:pin` replaced Dependabot's npm blocks on 2026-10-06, after
// dependabot-core#16220 made the npm updater refuse a bun.lock tree. These pin
// the policy it carried over (age window, deprecations, the named groups), plus
// the prereleases it has followed since 2026-12-26, against a synthetic registry, so no test here touches the network.
//
// THE CONTROL IS THE FIRST TEST: a registry with a newer, old-enough release
// must produce a bump. Every other test asserts an absence, and a planner that
// proposed nothing at all would pass every one of those.
import test from "node:test";
import assert from "node:assert/strict";

import { CATCH_ALL, branchFor, compareSemver, groupFor, newestEligible, planBumps, rewriteManifest, updateType } from "../lib/deps-plan.ts";

const DAY = 86400;
const NOW = Date.parse("2026-10-06T12:00:00Z");
const ago = (hours) => new Date(NOW - hours * 3600e3).toISOString();

/** A registry document from [version, hoursAgo, deprecated?] triples. */
function doc(...entries: any[]) {
  const versions: Record<string, any> = {};
  const time: Record<string, any> = {};
  for (const [v, hours, deprecated] of entries) {
    versions[v] = deprecated ? { deprecated } : {};
    time[v] = ago(hours);
  }
  return { versions, time };
}

const manifest = (path, devDependencies) => ({ path, json: { devDependencies } });

test("control: an old-enough newer release is proposed", () => {
  const bumps = planBumps({
    manifests: [manifest("package.json", { "oxc-minify": "0.151.0" })],
    registry: new Map([["oxc-minify", doc(["0.151.0", 400], ["0.152.0", 200], ["0.153.0", 32])]]),
    nowMs: NOW,
    minAgeSeconds: DAY,
  });
  assert.deepEqual(bumps, [{ pkg: "oxc-minify", from: "0.151.0", to: "0.153.0", type: "minor", group: "minifiers", manifests: ["package.json"] }]);
});

test("a release younger than the window is invisible, and the next-newest wins", () => {
  // bun refuses to resolve an exact pin younger than minimumReleaseAge, so a
  // PR naming 0.153.0 at 7 hours old could not be installed by anyone.
  assert.equal(newestEligible(doc(["0.151.0", 400], ["0.152.0", 200], ["0.153.0", 7]), "0.151.0", NOW, DAY), "0.152.0");
  assert.equal(newestEligible(doc(["0.151.0", 400], ["0.153.0", 7]), "0.151.0", NOW, DAY), null);
});

test("a version with no publish time is treated as too young", () => {
  const d = doc(["1.0.0", 400]);
  d.versions["1.1.0"] = {};
  assert.equal(newestEligible(d, "1.0.0", NOW, DAY), null);
});

test("prereleases are followed from a release pin, and give way to their release", () => {
  const d = doc(["7.0.0", 400], ["7.1.0-beta.1", 100], ["7.0.1", 100]);
  assert.equal(newestEligible(d, "7.0.0", NOW, DAY), "7.1.0-beta.1");
  assert.equal(newestEligible(d, "7.1.0-beta.0", NOW, DAY), "7.1.0-beta.1");
  assert.equal(newestEligible(doc(["7.1.0-beta.1", 100], ["7.1.0", 30]), "7.1.0-beta.1", NOW, DAY), "7.1.0");
  // A prerelease of the version already pinned is older than the pin.
  assert.equal(newestEligible(doc(["7.1.0", 100], ["7.1.0-rc.1", 200]), "7.1.0", NOW, DAY), null);
});

test("releasesOnly skips a prerelease from a release pin, and follows one from a prerelease pin", () => {
  const d = doc(["7.0.0", 400], ["7.1.0-beta.1", 100], ["7.0.1", 100]);
  assert.equal(newestEligible(d, "7.0.0", NOW, DAY, { releasesOnly: true }), "7.0.1");
  assert.equal(newestEligible(d, "7.1.0-beta.0", NOW, DAY, { releasesOnly: true }), "7.1.0-beta.1");
});

test("a playwright-core alpha does not hide its next release, while a neighbor's beta is proposed", () => {
  const bumps = planBumps({
    manifests: [manifest("package.json", { "playwright-core": "1.66.1", cf: "1.2.0" })],
    registry: new Map([
      ["playwright-core", doc(["1.66.1", 400], ["1.66.2", 100], ["1.67.0-alpha-2026-12-24", 48])],
      ["cf", doc(["1.2.0", 400], ["1.5.0-beta.1", 100])],
    ]),
    nowMs: NOW,
    minAgeSeconds: DAY,
  });
  assert.deepEqual(
    bumps.map((b) => [b.pkg, b.to, b.type]),
    [
      ["cf", "1.5.0-beta.1", "prerelease"],
      ["playwright-core", "1.66.2", "patch"],
    ],
  );
});

test("a prerelease of the next major is a major, so it gets its own PR", () => {
  assert.equal(updateType("8.19.2", "9.0.0-beta.1"), "major");
  assert.equal(updateType("9.0.0-beta.1", "9.0.0-beta.2"), "prerelease");
  assert.equal(groupFor("acorn", updateType("8.19.2", "9.0.0-beta.1")), "acorn");
  assert.equal(groupFor("acorn", updateType("8.19.2", "8.20.0-beta.1")), CATCH_ALL);
});

test("deprecated versions are skipped", () => {
  assert.equal(newestEligible(doc(["1.0.0", 400], ["1.0.1", 100, "broken publish"]), "1.0.0", NOW, DAY), null);
});

test("only exact pins are planned", () => {
  const bumps = planBumps({
    manifests: [
      manifest("package.json", {
        wrangler: "https://pkg.pr.new/cloudflare/workers-sdk/wrangler@425662b",
        timbrado: "github:oddharsh/timbrado#c110b30",
        ranged: "^1.0.0",
      }),
    ],
    registry: new Map([
      ["wrangler", doc(["4.200.0", 400])],
      ["ranged", doc(["1.0.0", 400], ["1.2.0", 100])],
    ]),
    nowMs: NOW,
    minAgeSeconds: DAY,
  });
  assert.deepEqual(bumps, []);
});

test("a follower pin is never proposed alone, while its neighbor in the same manifest is", () => {
  const bumps = planBumps({
    manifests: [manifest("package.json", { amaro: "1.3.0", "oxc-minify": "0.151.0" })],
    registry: new Map([
      ["amaro", doc(["1.3.0", 400], ["2.0.1", 200])],
      ["oxc-minify", doc(["0.151.0", 400], ["0.152.0", 200])],
    ]),
    nowMs: NOW,
    minAgeSeconds: DAY,
  });
  assert.deepEqual(bumps, [{ pkg: "oxc-minify", from: "0.151.0", to: "0.152.0", type: "minor", group: "minifiers", manifests: ["package.json"] }]);
});

test("one package pinned in two manifests moves as one bump", () => {
  const [b, ...rest] = planBumps({
    manifests: [manifest("package.json", { typescript: "7.0.2" }), manifest("cal/package.json", { typescript: "7.0.2" })],
    registry: new Map([["typescript", doc(["7.0.2", 400], ["7.0.3", 100])]]),
    nowMs: NOW,
    minAgeSeconds: DAY,
  });
  assert.equal(rest.length, 0);
  assert.deepEqual(b.manifests, ["package.json", "cal/package.json"]);
});

test("named groups take majors; the rest split into minor-and-patch and one PR per major", () => {
  assert.equal(groupFor("wrangler", "major"), "cloudflare-toolchain");
  assert.equal(groupFor("cf", "patch"), "cloudflare-toolchain");
  assert.equal(groupFor("@cloudflare/config", "minor"), "cloudflare-toolchain");
  assert.equal(groupFor("workerd", "patch"), "cloudflare-toolchain");
  assert.equal(groupFor("smol-toml", "patch"), CATCH_ALL);
  assert.equal(groupFor("smol-toml", "major"), "smol-toml");
  assert.equal(branchFor("@types/bun"), "chore/deps-types-bun");
});

test("semver precedence orders releases above their prereleases", () => {
  const sorted = ["1.0.0", "1.0.0-rc.1", "1.0.0-beta.11", "1.0.0-beta.2", "0.9.9", "1.0.1"].sort(compareSemver);
  assert.deepEqual(sorted, ["0.9.9", "1.0.0-beta.2", "1.0.0-beta.11", "1.0.0-rc.1", "1.0.0", "1.0.1"]);
});

test("a manifest rewrite moves the pin and its override, and nothing else", () => {
  const text = `{
  "dependencies": {
    "htmlparser2": "12.0.0",
    "linkedom": "0.18.13"
  },
  "overrides": {
    "htmlparser2": "12.0.0"
  }
}
`;
  const out = rewriteManifest(text, "htmlparser2", "12.0.0", "12.1.0");
  assert.equal(out, text.replaceAll(`"htmlparser2": "12.0.0"`, `"htmlparser2": "12.1.0"`));
  // A different version of the same name is someone else's pin.
  assert.equal(rewriteManifest(text, "htmlparser2", "11.0.0", "12.1.0"), text);
});

test("a shared catalog pin is proposed once and references stay unchanged", () => {
  const bumps = planBumps({
    manifests: [
      { path: "package.json", json: { catalog: { example: "1.2.3" }, devDependencies: { example: "catalog:" } } },
      manifest("config/dev/package.json", { example: "catalog:" }),
    ],
    registry: new Map([["example", doc(["1.2.3", 400], ["1.2.4", 200])]]),
    nowMs: NOW,
    minAgeSeconds: DAY,
  });
  assert.equal(bumps.length, 1);
  assert.deepEqual(bumps[0].manifests, ["package.json"]);
  const before = '{"catalog":{"example":"1.2.3"},"devDependencies":{"example":"catalog:"}}';
  const after = JSON.parse(rewriteManifest(before, "example", bumps[0].from, bumps[0].to));
  assert.equal(after.catalog.example, "1.2.4");
  assert.equal(after.devDependencies.example, "catalog:");
});
