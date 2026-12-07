// Keep current dependency version claims aligned with their manifests. The
// reader and relock writer share the same alias scanner, scoped to the current
// baseline so historical measurements and major-version prose stay untouched.
// Every dependency needs a claim or an explicit versionless policy; removed
// dependencies invalidate both aliases and exemptions.
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseToml } from "./toml.ts";
import { asRecord, asText } from "../../src/worker/lib/parse.ts";
import { EXACT_PIN } from "./exact-pin.ts";

// Default to THIS repo, so callers cannot pass the wrong kind of root. The
// contract-test caller holds a URL rather than a path, and path.join on a URL
// fails in a way that reads like a missing file.
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

// The heading the claims live under. Scoping to it keeps the intro prose, which
// discusses review policy rather than pins, out of the scan entirely.
export const BASELINE_HEADING = "## Current baseline";

// prose name -> manifest key. This mapping is the one copy the check adds, and
// it is the thing the check exists to hold, so it is explicit rather than
// inferred (nobody writes "oxc-minify" or "lightningcss" in a sentence).
export const DOC_ALIASES = [
  // wrangler left this table on 2026-09-14, when the pin became a pkg.pr.new
  // COMMIT of workers-sdk main rather than a release number; see VERSIONLESS.
  { prose: "Oxc Minify", pkg: "oxc-minify" },
  { prose: "Lightning CSS", pkg: "lightningcss" },
  { prose: "@types/bun", pkg: "@types/bun" },
  { prose: "@cloudflare/config", pkg: "@cloudflare/config" },
  { prose: "@cloudflare/build-output-utils", pkg: "@cloudflare/build-output-utils" },
  { prose: "cf", pkg: "cf" },
  { prose: "workerd", pkg: "workerd" },
  { prose: "esbuild", pkg: "esbuild" },
  // playwright-core left VERSIONLESS on 2026-09-10. Its exemption rested on two
  // claims and one had gone stale: "only gen-og-cards.ts uses it, no CI job and
  // no deploy path touches it" was true when written and had grown to nine
  // callers plus og-cards.yml, which drives it in CI and COMMITS the PNGs it
  // bakes. The surviving claim, that it drives the locally installed Chrome, is
  // an argument about the BROWSER rather than about the library, and the library
  // is the half a lockfile can hold still.
  { prose: "playwright-core", pkg: "playwright-core" },
  { prose: "everystate", pkg: "everystate" },
  { prose: "acorn", pkg: "acorn" },
  { prose: "@jridgewell/sourcemap-codec", pkg: "@jridgewell/sourcemap-codec" },
];

// Documented on purpose WITHOUT a version, each for a stated reason. An entry
// here is a decision; a package in neither list fails the reverse direction.
export const VERSIONLESS = new Map<string, string>([
  [
    "av2-tone",
    "a git dependency pinned to a full commit sha of github.com/oddharsh/av2-tone since 2026-10-14: the AV2 tooling that moved out of tools/photos (the pinned libavif + AVM build, the tuned encoder patches, the WebAssembly decoder, GDF on Metal), unpublished on npm (its package.json is private), so the sha in package.json is the identity and bun.lock records the tarball's sha512. It is version 0.0.0 by design until the Rust decoder publishes to crates.io, and the prose names the shape rather than a number",
  ],
  [
    "spokeshave",
    "a git dependency pinned to a full commit sha of github.com/oddharsh/spokeshave since 2026-11-21: the minifier portfolio (Oxc, SWC, terser and two chains, judged by brotli bytes and an effect-trace oracle) whose picks config/minify-picks.json records. Unpublished on npm (its package.json is private), so the sha in package.json is the identity and bun.lock records the tarball's sha512. It is version 0.0.0, and the prose names the shape and the engine pins it carries rather than its own number",
  ],
  [
    "timbrado",
    "a git dependency pinned to a full commit sha of github.com/oddharsh/timbrado since 2026-09-15: the tool extracted from the canary legs (the watch runner, a Rust engine built on demand since 0.2.0; the reporter; the digest), unpublished on npm like halflight, so the sha in package.json is the identity and bun.lock records the tarball's sha512. Bumping it is a hand edit of the sha plus a relock, and the prose names the shape rather than a number",
  ],
  [
    "wrangler",
    "pinned to a COMMIT of cloudflare/workers-sdk main through a pkg.pr.new tarball URL since 2026-09-14, so there is no release number to state: the sha in the URL is the identity, bun.lock records the tarball's sha512, and `bun run check-wrangler` holds the URL, the lockfile and the installed version together. The prose names the channel and the reason; a number written there would be the tarball's own version, which the next nightly advance moves",
  ],
]);

// A null version keeps git/path dependencies in the census without inventing
// a semantic version. TOML syntax is parsed once for both the audit and relocker.
export type DependencyVersions = Record<string, string | null>;
export function parseCargoDeps(toml: string): DependencyVersions {
  const raw = parseToml(toml).dependencies;
  if (raw === undefined) return {};
  const dependencies = asRecord(raw);
  if (!dependencies) throw new Error("Cargo dependencies must be a table");
  return Object.fromEntries(
    Object.entries(dependencies).map(([name, value]) => {
      const spec = asRecord(value);
      const version = spec ? spec.version : value;
      if (spec && version === undefined && !(value instanceof Date)) return [name, null];
      const text = asText(version);
      if (text === null) throw new Error(`Cargo dependency ${name} must declare a string version or a source table`);
      return [name, text];
    }),
  );
}

// Each separately owned manifest has its own aliases and versionless policies.
// Empty projects stay in the census so new dependencies require a decision.
export const SUB_MANIFEST_POLICY = [
  {
    manifest: "lens-reader/package.json",
    kind: "npm",
    aliases: [
      { prose: "@mozilla/readability", pkg: "@mozilla/readability" },
      // htmlparser2 became a DIRECT dependency on 2026-08-23, when src/dom.ts
      // replaced linkedom's DOM layer and left the parser underneath it. The
      // reverse direction found it the same minute, which is the third time
      // that direction has caught a real gap.
      { prose: "htmlparser2", pkg: "htmlparser2" },
      // linkedom is a devDependency now, kept as the parity oracle for
      // test/dom-differential.test.ts. It stays claimed so a bump to the
      // reference still has to be a documented decision.
      { prose: "linkedom", pkg: "linkedom" },
    ],
    versionless: new Map(),
  },
  {
    manifest: "cal/package.json",
    kind: "npm",
    aliases: [],
    // No dependencies since 2026-09-02: the suite runs on bun:test over the
    // root's wrangler, so there is nothing here for the prose to name.
    versionless: new Map(),
  },
  {
    manifest: "cf-garage/package.json",
    kind: "npm",
    aliases: [],
    versionless: new Map([
      [
        "wrangler",
        "the root catalog's pkg.pr.new commit URL, referenced so the `cf` CLI finds a dev server in cf-garage's own manifest; check-wrangler verifies the shared resolution and bump-wrangler-pin moves the catalog, so the root line in DEPENDENCIES.md is its version",
      ],
    ]),
  },
  {
    manifest: "config/dev/package.json",
    kind: "npm",
    aliases: [],
    versionless: new Map([
      [
        "wrangler",
        "the root catalog's pkg.pr.new commit URL, referenced so `cf dev` (tools/dev.ts) finds a dev server in config/dev's own manifest; check-wrangler verifies the shared resolution and bump-wrangler-pin moves the catalog, so the root line in DEPENDENCIES.md is its version",
      ],
    ]),
  },
  {
    manifest: "tools/photos/zenc/Cargo.toml",
    kind: "cargo",
    aliases: [{ prose: "zenjpeg", pkg: "zenjpeg" }],
    versionless: new Map([
      [
        "halflight",
        "Pinned by git revision in Cargo.toml and Cargo.lock, with no semantic version to state; docs/DEPENDENCIES.md records its manual update and output-parity requirements",
      ],
      ["image", 'Cargo reads a bare "0.25" as a caret range, so there is no exact pin to state; it decodes pipeline input and never touches output bytes'],
      [
        "serde_json",
        'Cargo reads a bare "1.0" as a caret range. It arrived with the histogram bake in #373 and was undocumented until this check\'s reverse direction found it, which is the second time that direction has caught a real gap',
      ],
    ]),
  },
];

const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// A claim is an alias followed by a THREE-component version. Two components is
// prose about a major line ("TypeScript 7.0 ships no stable API"), not a claim.
// The optional backtick matters: this doc writes package names as `code` far
// more often than bare, so requiring `name 1.2.3` would silently match nothing
// for every entry written in the file's own house style. Found the moment the
// sub-manifest entries were added, where every name is backticked.
const claimPattern = (prose) => new RegExp(`(?<![\\w-])${escape(prose)}\`?\\s+v?(\\d+\\.\\d+\\.\\d+[\\w.-]*)`, "gi");

export function findClaims(doc: string, aliases: DocAlias[] = DOC_ALIASES): DocClaim[] {
  const claims: DocClaim[] = [];
  for (const { prose, pkg } of aliases) {
    for (const m of doc.matchAll(claimPattern(prose))) {
      claims.push({ prose, pkg, version: m[1], index: m.index });
    }
  }
  return claims;
}

// Isolate the baseline section. A missing heading is REPORTED rather than
// silently sliced: indexOf returning -1 would make slice(-1) one character,
// which scans clean and asserts nothing.
export function baselineSection(doc, heading = BASELINE_HEADING) {
  const at = doc.indexOf(heading);
  return at === -1 ? null : doc.slice(at);
}

// A scanner that stops matching must not report a clean pass over no claims.
// Each alias is also required individually; change the floor with the policy.
// 13 until 2026-10-15, when Oxlint and oxlint-tsgolint left with their claims,
// and 11 until 2026-11-17, when @oxlint/plugins left with its claim.
export const FLOOR_CLAIMS = 10;

// ONE manifest's worth of checking, in all four directions. Extracted from the
// root path on 2026-08-14 so the manifests outside package.json get the
// same rules rather than a weaker second implementation, which is the trap #386
// had just finished cleaning up after (two checks over one file, the weaker one
// reading as coverage that was not there).
//
// The root's message strings are preserved BYTE-FOR-BYTE through `manifest`,
// `membership`, `table` and `exemptList`, because the negative tests assert on
// them and a refactor that quietly reworded them would be asserting less while
// still passing.
export function auditManifest({ claims, claimed, problems, pins, aliases, versionless, manifest, membership, table, exemptList }) {
  // Every declared alias must still be pinned AND still be claimed. The two
  // halves stop the alias table going stale in opposite directions: a package
  // that leaves the manifest has to leave the table, and deleting its sentence
  // must not silently drop it from the check.
  for (const { prose, pkg: key } of aliases) {
    const pinned = pins[key];
    if (!Object.hasOwn(pins, key)) {
      problems.push(
        `${key} is declared in ${table} but ${manifest} no longer pins it. ` +
          `Remove it from the table, and say so in prose without restating a version: ` +
          `a stale number written inside its own correction is still a stale number.`,
      );
      continue;
    }
    // Exact pins only. Stripping a caret and comparing would let "^1.2.3" agree
    // with a doc claiming "1.2.3", which is a range the doc cannot honestly
    // state. A range-pinned package belongs in the exemption list with its
    // reason. Cargo counts a bare `"0.25"` as a caret range too, so it fails
    // here for the same reason a `^` would.
    if (pinned === null) {
      problems.push(`${key} has no semantic version in ${manifest}; move it to ${exemptList} with the reason.`);
      continue;
    }
    if (!/^\d+\.\d+\.\d/.test(pinned)) {
      problems.push(
        `${key} is range-pinned (${pinned}) but declared in ${table}, which is for exact pins. ` +
          `Move it to ${exemptList} with the reason the range is deliberate.`,
      );
      continue;
    }
    if (!claimed.has(key)) {
      problems.push(`docs/DEPENDENCIES.md no longer states a version for ${prose} (${key}).`);
    }
  }

  // Forward: every stated version matches the manifest.
  for (const { prose, pkg: key, version } of claims) {
    const pinned = pins[key];
    if (pinned && /^\d/.test(pinned) && pinned !== version) {
      problems.push(`docs/DEPENDENCIES.md states "${prose} ${version}" but ${manifest} pins ${key} at ${pinned}. ` + `Update the prose to ${pinned}.`);
    }
  }

  // Reverse: every dependency is documented, or exempted by name. This is the
  // direction a fixed alias table structurally cannot have, and it is what makes
  // a NEW dependency force a documentation decision rather than landing
  // unmentioned. It is how @noble/post-quantum was found undocumented.
  for (const key of Object.keys(pins)) {
    if (claimed.has(key) || versionless.has(key)) continue;
    problems.push(
      `${key} is ${membership} and docs/DEPENDENCIES.md does not state its version. ` +
        `Add a line for it, or add it to ${exemptList} in tools/lib/dependency-docs.ts with the reason.`,
    );
  }

  // An exemption for a package that has left is stale, and a stale exemption is
  // how a real gap gets waved through later.
  for (const key of versionless.keys()) {
    if (!Object.hasOwn(pins, key)) {
      problems.push(`${key} is exempted in ${exemptList} but is no longer ${membership}. Remove the exemption.`);
    }
  }
}

// PURE, so the negative cases can run against two-line fixtures. Policy
// (aliases, exemptions, floor, heading) is a PARAMETER rather than a closed-over
// constant, so one rule can be exercised without reconstructing the whole real
// manifest to keep the others quiet. The defaults are the real policy, and the
// live check overrides none of them.
export function auditDependencyDocs({
  doc,
  pins,
  aliases = DOC_ALIASES,
  versionless = VERSIONLESS,
  floor = FLOOR_CLAIMS,
  heading = BASELINE_HEADING,
  subManifests = [],
}: {
  doc: string;
  pins: DependencyVersions;
  aliases?: DocAlias[];
  versionless?: Map<string, unknown>;
  floor?: number;
  heading?: string;
  subManifests?: AuditedManifest[];
}) {
  const problems: string[] = [];

  const baseline = baselineSection(doc, heading);
  if (baseline === null) {
    problems.push(
      `docs/DEPENDENCIES.md has no "${heading}" section, so there is nothing to check. ` +
        `If the heading was renamed, update BASELINE_HEADING in tools/lib/dependency-docs.ts.`,
    );
    return { claims: [], problems, pillow: null };
  }

  // Claims are gathered for EVERY manifest before the floor is judged. Checking
  // the floor against the root's claims alone would fail the moment a
  // sub-manifest alias existed, which is exactly what it did the first time this
  // ran: 8 root claims measured against a floor of 12 that counts all five
  // manifests. The floor is a scanner-broke tripwire, so it has to see the whole
  // scan.
  const claims = findClaims(baseline, aliases);
  const claimed = new Set(claims.map((c) => c.pkg));

  const subScans: { sub: AuditedManifest; subClaims: DocClaim[]; subClaimed: Set<string> }[] = [];
  for (const sub of subManifests) {
    if (sub.missing) continue;
    // Per manifest, against that manifest's OWN alias table. Reusing the root's
    // claims would scan for the root's names only, so every sub-manifest entry
    // would read as undocumented no matter what the prose said.
    const subClaims = findClaims(baseline, sub.aliases);
    subScans.push({ sub, subClaims, subClaimed: new Set(subClaims.map((c) => c.pkg)) });
    claims.push(...subClaims);
  }

  if (claims.length < floor) {
    problems.push(
      `only ${claims.length} version claim(s) matched in the baseline section, below the floor of ${floor}. ` +
        `The scanner has probably stopped matching rather than the doc having shrunk; check DOC_ALIASES against the prose.`,
    );
  }

  auditManifest({
    claims,
    claimed,
    problems,
    pins,
    aliases,
    versionless,
    manifest: "package.json",
    membership: "a root dependency",
    table: "DOC_ALIASES",
    exemptList: "VERSIONLESS",
  });

  // The manifests OUTSIDE the root (SUB_MANIFEST_POLICY, first added
  // 2026-08-14). Each is read with the same rules, its own alias table, and its
  // own exemptions. Passing them in rather than closing over them is what lets a
  // negative test exercise one manifest without reconstructing the others.
  for (const sub of subManifests) {
    if (!sub.missing) continue;
    problems.push(
      `${sub.manifest} is declared in SUB_MANIFEST_POLICY but could not be read. ` + `If it moved, update the path; if the project is gone, remove the entry.`,
    );
  }

  for (const { sub, subClaims, subClaimed } of subScans) {
    auditManifest({
      claims: subClaims,
      claimed: subClaimed,
      problems,
      pins: sub.pins,
      aliases: sub.aliases,
      versionless: sub.versionless,
      manifest: sub.manifest,
      membership: `a ${sub.manifest} dependency`,
      table: `SUB_MANIFESTS[${JSON.stringify(sub.manifest)}]`,
      exemptList: `that entry's versionless map`,
    });
  }

  // Pillow was the one non-npm pin the doc named, held to requirements.txt
  // here until 2026-09-15, when the last Python left the tree and the pin with
  // it. A doc that still states a Pillow version is a claim about a file that
  // does not exist, and it reads as one now.
  if (/(?<![\w-])Pillow\s+v?\d+\.\d+/i.test(baseline)) {
    problems.push("docs/DEPENDENCIES.md states a Pillow version, and there is no Python in the tree to pin it (retired 2026-09-15).");
  }

  return { claims, problems };
}

// The thin I/O shell. Everything decidable lives in auditDependencyDocs above.
export async function checkDependencyDocs(root = REPO_ROOT) {
  const read = (p) => readFile(path.join(root, p), "utf8");
  const [doc, pkgRaw] = await Promise.all([read("docs/DEPENDENCIES.md"), read("package.json")]);
  const pkg = JSON.parse(pkgRaw);

  // A manifest that cannot be READ is a problem rather than an empty pin set:
  // silently auditing {} would report a clean pass over a file somebody moved.
  const subManifests: AuditedManifest[] = [];
  for (const entry of SUB_MANIFEST_POLICY) {
    let raw;
    try {
      raw = await read(entry.manifest);
    } catch {
      subManifests.push({ ...entry, pins: {}, missing: true });
      continue;
    }
    const pins =
      entry.kind === "cargo"
        ? parseCargoDeps(raw)
        : (() => {
            const m = JSON.parse(raw);
            return { ...m.dependencies, ...m.devDependencies };
          })();
    subManifests.push({ ...entry, pins });
  }

  return auditDependencyDocs({
    doc,
    pins: { ...pkg.dependencies, ...pkg.devDependencies },
    subManifests,
  });
}

// Re-exported for the callers that already import it from here;
// tools/lib/exact-pin.ts holds the one definition and says why it moved.
export { EXACT_PIN };

type DocAlias = { prose: string; pkg: string };
// What findClaims hands back: the prose name, the package it maps to, the version
// the doc states, and where the match started IN THE SLICE it was given.
type DocClaim = { prose: string; pkg: string; version: string; index: number };
type DocPinScan = { aliases: DocAlias[]; pins: DependencyVersions; versionless: Map<string, unknown> };
export type DocPinEdit = { pkg: string; prose: string; from: string; to: string; start: number };
type SubManifestScan = { missing?: boolean; aliases: DocAlias[]; pins: DependencyVersions; versionless?: Map<string, unknown> };
type AuditedManifest = SubManifestScan & { manifest: string; versionless: Map<string, unknown> };
type PlanDocPinRewritesInput = {
  doc: string;
  pins: DependencyVersions;
  aliases?: DocAlias[];
  versionless?: Map<string, unknown>;
  subManifests?: SubManifestScan[];
  heading?: string;
};

// The INVERSE of the claim audit above: given the pins, say exactly which spans
// of prose disagree and what they should read instead. `bun run deps:pin`
// applies these; nothing else writes to the doc.
//
// It reuses findClaims rather than matching versions itself, and that is the
// whole reason this lives here instead of as a sed in the relock script. The
// claim pattern separates the prose name from the version with `\s+`, so a
// sentence that WRAPS ("The pinned Oxlint\n1.79.0 does support…") is one claim
// to the scanner and two unrelated lines to any line-oriented tool. Measured
// 2026-08-26 on the oxlint 1.80.0 bump: a `s/Oxlint 1.79.0/` sweep fixed three
// of four mentions and left the wrapped one, which the contract test then
// caught. A rewriter that does not share the reader's pattern will keep finding
// new ways to disagree with it.
//
// Offsets are BASELINE-RELATIVE, because that is the slice findClaims reads.
// Adding the heading offset back is not bookkeeping: forgetting it silently
// rewrites whatever sits that far into the file, which for this doc is prose
// about something else entirely.
export function planDocPinRewrites({
  doc,
  pins,
  aliases = DOC_ALIASES,
  versionless = VERSIONLESS,
  subManifests = [],
  heading = BASELINE_HEADING,
}: PlanDocPinRewritesInput): { updated: string; edits: DocPinEdit[] } {
  const at = doc.indexOf(heading);
  if (at === -1) return { updated: doc, edits: [] };
  const baseline = doc.slice(at);

  const scans: DocPinScan[] = [{ aliases, pins, versionless }];
  for (const sub of subManifests) {
    if (sub.missing) continue;
    scans.push({ aliases: sub.aliases, pins: sub.pins, versionless: sub.versionless ?? new Map() });
  }

  const edits: DocPinEdit[] = [];
  for (const scan of scans) {
    for (const claim of findClaims(baseline, scan.aliases)) {
      // A deliberately versionless entry is documented WITHOUT a pin on
      // purpose, so a version sitting next to it is not ours to move.
      if (scan.versionless?.has?.(claim.pkg)) continue;
      const want = scan.pins[claim.pkg];
      // An unpinned or range-pinned package ("^1.62.1") has no single number
      // the prose could be wrong about. The audit already reports those; a
      // rewriter guessing at them would invent a pin nothing declares.
      if (!want || !EXACT_PIN.test(want)) continue;
      if (want === claim.version) continue;
      // The version is the last thing the pattern captures, so the first
      // occurrence at or after the match start is this claim's own.
      const rel = baseline.indexOf(claim.version, claim.index);
      if (rel === -1) continue;
      edits.push({ pkg: claim.pkg, prose: claim.prose, from: claim.version, to: want, start: at + rel });
    }
  }

  // Right to left, so each splice leaves every earlier offset valid.
  edits.sort((a, b) => b.start - a.start);
  let updated = doc;
  for (const e of edits) {
    updated = updated.slice(0, e.start) + e.to + updated.slice(e.start + e.from.length);
  }
  return { updated, edits: edits.slice().reverse() };
}
