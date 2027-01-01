// ── every action reference under .github is pinned ───────────────────────────
// A step that runs `owner/repo@v7` runs whatever that repository pushes there
// next, so every third-party reference names a commit. The first scan here
// read lines, and three shapes GitHub still runs got past it (#655). Each one
// is a fixture below.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { auditActionPins, isPinned, usesIn } from "../lib/action-pins.ts";
import { repoFiles } from "../lib/repo-files.ts";
import { ROOT, assert, test } from "./contract-shared.ts";

const PIN = "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1";
const TAG = "attacker/evil-action@main";
const unpinned = (file: string) => `${file} uses ${TAG}, which names no 40-character commit; pin the commit and keep the version as a comment`;
const composite = (ref: string) => `runs:\n  using: composite\n  steps:\n    - uses: ${ref}\n`;

/** Audits a tree whose ci.yml runs `steps`, beside any other `files`. */
function audit(steps: string, files: Record<string, string> = {}) {
  const root = mkdtempSync(join(tmpdir(), "action-pins-"));
  try {
    for (const [path, text] of Object.entries({ ".github/workflows/ci.yml": `jobs:\n  j:\n    steps:\n${steps}\n`, ...files })) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), text);
    }
    return auditActionPins(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("the committed tree pins every third-party action and resolves every local one", () => {
  const { files, pinned, problems } = auditActionPins(fileURLToPath(ROOT));
  assert.deepEqual(problems, []);
  assert.deepEqual(files.toSorted(), repoFiles([".github/workflows/*.yml", ".github/actions/*/action.yml"]).toSorted());
  // FLOOR: a walk that found no reference would pass. 58 on 2026-12-26.
  assert.ok(pinned.length >= 40, `only ${pinned.length} pinned references found`);
});

test("every way YAML spells a step's action reads as the string GitHub runs", () => {
  const spellings = {
    "a flow-style step": `      - {name: x, uses: ${TAG}}`,
    "a value on the next line": `      - name: x\n        uses:\n          ${TAG}`,
    "an explicit key": `      - ? uses\n        : ${TAG}`,
    "a quoted key": `      - {"uses": "${TAG}"}`,
    "an escaped key": `      - "us\\x65s": ${TAG}`,
    "a folded value": `      - uses: >-\n          ${TAG}`,
    "an aliased value": `      - env:\n          REF: &ref ${TAG}\n        uses: *ref`,
  };
  for (const [name, step] of Object.entries(spellings)) {
    const { pinned, problems } = audit(`${step}\n      - uses: ${PIN} # v7.0.1`);
    assert.deepEqual(problems, [unpinned(".github/workflows/ci.yml")], name);
    assert.deepEqual(pinned, [PIN], name);
  }
});

test("a local action is followed at any depth and outside .github", () => {
  for (const dir of [".github/actions/toolchain/python", "ci-actions/setup-python"]) {
    const { problems } = audit(`      - uses: ./${dir}`, { [`${dir}/action.yml`]: composite(TAG) });
    assert.deepEqual(problems, [unpinned(`${dir}/action.yml`)]);
  }
});

test("a local reference that names no file in the checkout is a problem", () => {
  for (const ref of ["./.github/actions/gone", "./../../etc/evil"]) {
    assert.deepEqual(audit(`      - uses: ${ref}`).problems, [`.github/workflows/ci.yml uses ${ref}, and no action file sits there in this checkout`]);
  }
});

test("two composites that use each other are read once each", () => {
  const { files, problems } = audit("      - uses: ./a", { "a/action.yml": composite("./b"), "b/action.yml": composite("./a") });
  assert.deepEqual(files, [".github/workflows/ci.yml", "a/action.yml", "b/action.yml"]);
  assert.deepEqual(problems, []);
});

test("only a whole lower-case commit or an image digest is a pin", () => {
  const pins = [PIN, "github/codeql-action/init@cdf488f595d80d6e07e03d4674febd5ab45fa938", `docker://alpine@sha256:${"0".repeat(64)}`];
  for (const ref of pins) assert.equal(isPinned(ref), true, ref);
  const moving = ["actions/checkout@v7", `actions/checkout@${"a".repeat(39)}`, `actions/checkout@${"A".repeat(40)}`, "docker://alpine:3.18", "null", ">-"];
  for (const ref of moving) assert.equal(isPinned(ref), false, ref);
});

test("a document whose alias contains itself throws rather than hanging the walk", () => {
  assert.deepEqual(usesIn(composite(TAG)), [TAG]);
  assert.throws(() => usesIn("a: &loop\n  b: *loop"), /cyclic/);
});
