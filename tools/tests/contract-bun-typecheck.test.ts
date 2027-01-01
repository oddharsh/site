import assert from "node:assert/strict";
import test from "node:test";
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { baselineProblems, checkProgram, coverageProblems, overBaseline, programFiles } from "../typecheck.ts";
import { parseJsonc } from "../lib/jsonc.ts";

const BUN = process.versions.bun ? process.execPath : "bun";
const OPTIONS = { noEmit: true, target: "esnext", module: "esnext", moduleResolution: "bundler", strict: true, types: [], lib: ["esnext"] };

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "bun-typecheck-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const write = (file, content) => {
    mkdirSync(join(root, file, ".."), { recursive: true });
    writeFileSync(join(root, file), typeof content === "string" ? content : JSON.stringify(content));
  };
  return { root, write };
}

test("Bun checks imported source, counts only its owner, and separates named files", async (t) => {
  const { root, write } = fixture(t);
  write("tsconfig.json", { compilerOptions: OPTIONS, include: ["owned/main.ts"] });
  write("owned/main.ts", 'import { value } from "../shared/value"; export const count: number = value;');
  write("shared/value.ts", "export const value: string = 1;");
  const checked = await checkProgram(root, "tsconfig.json", ["owned/"], BUN);
  assert.deepEqual(checked.counts, { "owned/main.ts": 1 });
  assert.ok(checked.files.includes("shared/value.ts"));
  const named = new Set(await programFiles(root, "tsconfig.json", true, BUN));
  assert.ok(named.has("owned/main.ts"));
  assert.ok(!named.has("shared/value.ts"), "an import must not satisfy the lint's include contract");
  assert.match(coverageProblems(["shared/value.ts"], new Set(checked.files), named)[0], /only through imports/);
  assert.match(coverageProblems(["uncovered.ts"], new Set(checked.files), named)[0], /belongs to no/);
  assert.deepEqual(coverageProblems(["owned/main.ts"], new Set(checked.files), named), []);

  write("owned/main.ts", 'import { value } from "../shared/value"; export const count: string = value;');
  write("shared/value.ts", 'export const value: string = "valid";');
  assert.deepEqual((await checkProgram(root, "tsconfig.json", ["owned/"], BUN)).counts, {});
});

test("Bun uses extends, include, exclude, and checkJs when discovering named source", async (t) => {
  const { root, write } = fixture(t);
  write("base.json", { compilerOptions: { ...OPTIONS, allowJs: true, checkJs: true }, include: ["src/**/*"], exclude: ["src/excluded.ts"] });
  write("tsconfig.json", { extends: "./base.json" });
  write("src/main.js", "/** @" + 'type {number} */ export const value = "wrong";');
  write("src/excluded.ts", 'export const value: number = "wrong";');
  assert.deepEqual(await programFiles(root, "tsconfig.json", true, BUN), ["src/main.js"]);
  assert.deepEqual((await checkProgram(root, "tsconfig.json", ["src/"], BUN)).counts, { "src/main.js": 1 });
});

test("the baseline rejects new errors, increases, and unrecorded fixes within its scope", () => {
  const scope = (file) => file.startsWith("owned/");
  assert.deepEqual(baselineProblems({ "owned/a.ts": 2 }, { "owned/a.ts": 2, "other/b.ts": 1 }, scope), []);
  assert.match(baselineProblems({ "owned/a.ts": 1 }, {}, scope)[0], /baseline has none/);
  assert.match(baselineProblems({ "owned/a.ts": 2 }, { "owned/a.ts": 1 }, scope)[0], /up from 1/);
  assert.match(baselineProblems({ "owned/a.ts": 1 }, { "owned/a.ts": 2 }, scope)[0], /down from 2/);
  assert.match(baselineProblems({}, { "owned/a.ts": 1 }, scope)[0], /now clean/);
});

for (const [name, options, code] of [
  ["invalid compiler option", { ...OPTIONS, strct: true }, "export const value = 1;"],
  ["syntax error", OPTIONS, "export const value: = ;"],
  ["missing global types", { ...OPTIONS, types: ["missing-global-types"] }, "export const value = 1;"],
] as const) {
  test(`an incomplete check fails closed: ${name}`, async (t) => {
    const { root, write } = fixture(t);
    write("tsconfig.json", { compilerOptions: options, files: ["main.ts"] });
    write("main.ts", code);
    await assert.rejects(checkProgram(root, "tsconfig.json", [""], BUN), /could not complete|holds no files/);
  });
}

test("a missing checker and an empty program cannot report a clean check", async (t) => {
  const { root, write } = fixture(t);
  write("tsconfig.json", { compilerOptions: OPTIONS, files: [] });
  await assert.rejects(checkProgram(root, "tsconfig.json", [""], BUN), /could not complete|holds no files/);
  await assert.rejects(checkProgram(root, "tsconfig.json", [""], join(root, "missing-bun")), /could not complete/);
});

test("a Bun without the checker is named, with the install command", async (t) => {
  const { root, write } = fixture(t);
  write("tsconfig.json", { compilerOptions: OPTIONS, files: ["main.ts"] });
  write("main.ts", "export const value = 1;");
  // What a pre-checker Bun prints for `bun check` (09bb546, 2026-10-06).
  write("old-bun", "#!/bin/sh\necho 'error: Script not found \"check\"' >&2\nexit 1\n");
  chmodSync(join(root, "old-bun"), 0o755);
  await assert.rejects(checkProgram(root, "tsconfig.json", [], join(root, "old-bun")), /has no `bun check`.*install-bun\.sh/);
});

test("more than 50 identical errors are each counted", async (t) => {
  const { root, write } = fixture(t);
  write("tsconfig.json", { compilerOptions: OPTIONS, files: ["main.ts"] });
  write("main.ts", Array.from({ length: 80 }, (_, i) => `export const v${i}: number = "x";`).join("\n"));
  assert.deepEqual((await checkProgram(root, "tsconfig.json", ["main.ts"], BUN)).counts, { "main.ts": 80 });
});

test("Reader's partial baseline update preserves errors owed by other programs", (t) => {
  const { root, write } = fixture(t);
  for (const file of ["tools/typecheck.ts", "tools/lib/jsonc.ts", "tools/lib/repo-files.ts", "src/worker/lib/parse.ts"]) {
    write(file, readFileSync(new URL(`../../${file}`, import.meta.url), "utf8"));
  }
  write("tsconfig.json", { files: [], references: [{ path: "config/tsconfig.lens-reader.json" }] });
  write("config/tsconfig.lens-reader.json", { compilerOptions: OPTIONS, include: ["../lens-reader/src/*.ts"] });
  write("lens-reader/src/main.ts", 'export const value: number = "wrong";');
  write("config/ts-baseline.json", { files: { "src/worker/old.ts": 3, "tools/old.ts": 2 } });
  const result = spawnSync(BUN, [join(root, "tools/typecheck.ts"), "config/tsconfig.lens-reader.json", "--update"], { cwd: root, encoding: "utf8" });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.deepEqual(JSON.parse(readFileSync(join(root, "config/ts-baseline.json"), "utf8")).files, {
    "lens-reader/src/main.ts": 1,
    "src/worker/old.ts": 3,
    "tools/old.ts": 2,
  });
  const checked = spawnSync(BUN, [join(root, "tools/typecheck.ts"), "config/tsconfig.lens-reader.json"], { cwd: root, encoding: "utf8" });
  assert.equal(checked.status, 0, `${checked.stdout}\n${checked.stderr}`);
});

// noImplicitAny's debt sits beside strictNullChecks' (2026-12-31). One shared
// count would let a typed parameter pay for a new null error. TS7030 is in the
// same TS7xxx range and is a missing return, so the code number can't sort them.
test("implicit any is counted apart from every other error", async (t) => {
  const { root, write } = fixture(t);
  write("tsconfig.json", { compilerOptions: { ...OPTIONS, noImplicitReturns: true }, files: ["main.ts"] });
  write("main.ts", 'export function f(a) { if (a) return 1; }\nexport const n: number = "x";\n');
  const checked = await checkProgram(root, "tsconfig.json", ["main.ts"], BUN);
  assert.deepEqual(checked.implicitAny, { "main.ts": 1 });
  assert.deepEqual(checked.counts, { "main.ts": 2 });
});

test("the errors shown are the ones in the section that went up", () => {
  const any = "a.ts(1,1): error TS7006: Parameter 'x' implicitly has an 'any' type.";
  const nul = "a.ts(2,1): error TS18047: 'y' is possibly 'null'.";
  const actual = { files: { "a.ts": 1 }, implicitAny: { "a.ts": 1 } };
  assert.deepEqual(overBaseline(actual, { files: { "a.ts": 1 }, implicitAny: {} }, [any, nul]), [any]);
  assert.deepEqual(overBaseline(actual, { files: {}, implicitAny: { "a.ts": 1 } }, [any, nul]), [nul]);
  assert.deepEqual(overBaseline(actual, actual, [any, nul]), []);
});

test("every program turns noImplicitAny on", () => {
  const root = new URL("../../", import.meta.url);
  const { references } = parseJsonc(readFileSync(new URL("tsconfig.json", root), "utf8")) as { references: { path: string }[] };
  assert.ok(references.length >= 10, `expected the 10 programs, got ${references.length}`);
  for (const { path } of references) {
    const config = parseJsonc(readFileSync(new URL(path, root), "utf8")) as { compilerOptions: Record<string, unknown> };
    assert.equal(config.compilerOptions.noImplicitAny, true, `${path} must set noImplicitAny`);
  }
});

// The hook half of format-hook.ts, against a small checkout that carries the
// real checker, so a changed flag or exit code breaks here.
test("the edit hook hands back a new type error in the edited file, and nothing else", (t) => {
  const { root, write } = fixture(t);
  for (const file of ["tools/typecheck.ts", "tools/lib/jsonc.ts", "tools/lib/repo-files.ts", "src/worker/lib/parse.ts"]) {
    write(file, readFileSync(new URL(`../../${file}`, import.meta.url), "utf8"));
  }
  write("bunfig.toml", "");
  write("tools/gen-runtime-types.ts", "");
  write("tsconfig.json", { files: [], references: [{ path: "config/tsconfig.json" }] });
  write("config/tsconfig.json", { compilerOptions: { ...OPTIONS, allowImportingTsExtensions: true }, include: ["../cal/*.ts"] });
  write("config/ts-baseline.json", { files: {}, implicitAny: { "cal/old.ts": 1 } });
  write("cal/old.ts", "export const old = (a) => a;\n");
  write("cal/user.ts", 'import { count } from "./fresh.ts";\nexport const n: number = count;\n');
  const edit = (file: string, code: string) => {
    write(file, code);
    const input = JSON.stringify({ cwd: root, tool_input: { file_path: join(root, file) } });
    const hook = new URL("../format-hook.ts", import.meta.url).pathname;
    return spawnSync(BUN, [hook], { input, encoding: "utf8", env: { ...process.env, CLAUDE_PROJECT_DIR: root } });
  };

  const untyped = edit("cal/fresh.ts", "export const count = 1;\nexport const f = (a) => a;\n");
  assert.equal(untyped.status, 2, untyped.stderr);
  assert.match(untyped.stderr, /cal\/fresh\.ts\(2,\d+\): error TS7006: Parameter 'a' implicitly has an 'any' type/);

  assert.equal(edit("cal/fresh.ts", "export const count = 1;\nexport const f = (a: number) => a;\n").status, 0, "typed code passes");
  assert.equal(edit("cal/old.ts", "export const old = (a) => a; // edited\n").status, 0, "recorded debt passes");
  assert.equal(edit("cal/old.ts", "export const old = (a, b) => [a, b];\n").status, 2, "debt that grew doesn't");
  write("cal/old.ts", "export const old = (a) => a;\n");
  assert.equal(edit("cal/fresh.ts", 'export const count = "one";\n').status, 0, "an error in a caller is for the push gate");
  write("config/ts-baseline.json", "not json");
  const broken = edit("cal/fresh.ts", "export const f = (a) => a;\n");
  assert.equal(broken.status, 0, "a checker that can't run says nothing");
  assert.equal(broken.stderr, "");
});
