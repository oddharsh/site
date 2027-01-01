import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, readFile, writeFile, rm, chmod } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";

const workflow = await readFile(new URL("../../.github/workflows/photo-pipeline.yml", import.meta.url), "utf8");

// Execute the actual workflow shell, with encoders/network commands replaced by
// deterministic producers. Every named block must exist; no missing-step pass.
function step(name) {
  const marker = `      - name: ${name}\n`;
  assert.equal(workflow.split(marker).length, 2, `one workflow step: ${name}`);
  const block = workflow.split(marker)[1].split("\n      - name:")[0];
  const run = block.match(/^ {8}run: \|\n((?: {10}.*\n|\n)*)/m);
  assert.ok(run, `${name} has a literal shell block`);
  return run[1].replace(/^ {10}/gm, "");
}

async function fixture(run) {
  const root = await mkdtemp(path.join(tmpdir(), "photo-workflow-"));
  const bin = path.join(root, "bin");
  const trace = path.join(root, "calls");
  await mkdir(bin);
  const put = async (file, body) => {
    const target = path.join(root, file);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, body);
  };
  const command = async (file, body) => {
    await put(file, `#!/bin/bash\nset -eu\n${body}\n`);
    await chmod(path.join(root, file), 0o755);
  };
  const env = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH}`,
    RUNNER_TEMP: root,
    TRACE: trace,
    REMOTE_RENDER_ONLY: "1",
    GITHUB_RUN_ID: "fixture",
    GITHUB_REPOSITORY: "fixture/site",
  };
  const shell = (name, extra: Record<string, any> = {}) =>
    spawnSync("bash", ["-e", "-o", "pipefail", "-c", step(name)], { cwd: root, env: { ...env, ...extra }, encoding: "utf8" });
  try {
    await run({ root, put, command, shell, trace });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

for (const routine of ["reencode-thumbnails", "refresh-metadata"])
  test(`remote ${routine} rebuilds metadata, packed histograms and search before verification`, async () => {
    await fixture(async ({ root, put, command, shell, trace }) => {
      await mkdir(path.join(root, "photo-source"));
      await command("tools/photos/reencode-thumbnails.sh", 'echo pixels >> "$TRACE"');
      await command("tools/photos/hash-thumbnails.sh", 'echo hashes >> "$TRACE"');
      await command(
        "tools/photos/extract-photo-metadata.sh",
        'test "$1" = --merge\ntest "$2" = "$RUNNER_TEMP/photo-source"\necho metadata-and-histograms >> "$TRACE"\ntouch rebuilt-metadata rebuilt-histograms',
      );
      // One fake bun answers both spawns the routine makes, in order: the
      // semantics generator (a TS file, under bun since 2026-09-16) and then the
      // verification script.
      await command(
        "bin/bun",
        'if [ "$1" = tools/photos/gen-photo-semantics.ts ]; then test -e rebuilt-metadata; echo semantics >> "$TRACE"; touch rebuilt-semantics; else test "$*" = "run photos:check"; test -e rebuilt-histograms; test -e rebuilt-semantics; echo verified >> "$TRACE"; fi',
      );
      const result = shell("Run the selected photo routine", { ROUTINE: routine });
      assert.equal(result.status, 0, result.stderr);
      const expected = routine === "reencode-thumbnails" ? ["pixels", "hashes"] : [];
      assert.deepEqual((await readFile(trace, "utf8")).trim().split("\n"), [...expected, "metadata-and-histograms", "semantics", "verified"]);
      // A failed producer must prevent both verification and later publication.
      await put("calls", "");
      await command("tools/photos/extract-photo-metadata.sh", "exit 7");
      assert.equal(shell("Run the selected photo routine", { ROUTINE: routine }).status, 7);
      assert.doesNotMatch(await readFile(trace, "utf8"), /semantics|verified/);
    });
  });

test("remote derivation recording vouches only for each routine's regenerated artifacts", async () => {
  await fixture(async ({ put, command, shell, trace }) => {
    await command("bin/bun", 'echo "$*" >> "$TRACE"');
    for (const [routine, ids] of [
      ["add-photo", ["hashes", "histograms", "alt", "semantics"]],
      ["reencode-thumbnails", ["hashes", "histograms", "semantics"]],
      ["refresh-metadata", ["histograms", "semantics"]],
      ["add-car-photo", []],
      ["regenerate-encoding-study", []],
    ] as const) {
      await put("calls", "");
      assert.equal(shell("Record regenerated photo derivations", { ROUTINE: routine }).status, 0);
      assert.equal(await readFile(trace, "utf8"), ids.map((id) => `run derive:check -- --lock --only images/${id}\n`).join(""));
    }
    await command("bin/bun", "exit 9");
    assert.equal(shell("Record regenerated photo derivations", { ROUTINE: "add-photo" }).status, 9);
  });
});

const artifacts = {
  "add-photo": ["public/i/tile.jpg", "public/images/histograms.json", "src/worker/photo-index.json", "config/derivations.json", "config/derivations.lock.json"],
  "reencode-thumbnails": ["public/i/tile.jpg", "public/images/histograms.json", "config/derivations.json", "config/derivations.lock.json"],
  "refresh-metadata": ["public/images/metadata.json", "config/derivations.json", "config/derivations.lock.json"],
  "add-car-photo": ["public/cars/singer.jpg"],
  "regenerate-encoding-study": ["public/garage/enc/c-png.png"],
};

for (const [routine, paths] of Object.entries(artifacts))
  test(`remote ${routine} publishes all its artifacts and refuses unaccounted output`, async () => {
    // Local Git is real; push and PR creation are replaced at the executable boundary.
    const git = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
    await fixture(async ({ root, put, command, shell, trace }) => {
      execFileSync(git, ["init", "-q"], { cwd: root });
      // The commit identity is .github/actions/bot-pr-token's job, in the step
      // before this one, so the fixture stands in for it. Without this the step
      // passes only on a machine with a global git identity, which CI is not.
      execFileSync(git, ["config", "user.name", "Fixture"], { cwd: root });
      execFileSync(git, ["config", "user.email", "fixture@example.com"], { cwd: root });
      await put(".gitignore", "bin/\ncalls\n");
      await put("unrelated.txt", "baseline");
      execFileSync(git, ["add", "."], { cwd: root });
      execFileSync(git, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.com", "commit", "-qm", "base"], { cwd: root });
      await command("bin/git", `if [ "$1" = push ]; then echo push >> "$TRACE"; else exec "${git}" "$@"; fi`);
      await command("bin/gh", 'echo pr >> "$TRACE"');
      for (const file of paths) await put(file, "artifact");
      const result = shell("Open artifact pull request", { ROUTINE: routine });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(await readFile(trace, "utf8"), "push\npr\n");
      assert.deepEqual(
        execFileSync(git, ["diff-tree", "--no-commit-id", "--name-only", "-r", "HEAD"], { cwd: root, encoding: "utf8" }).trim().split("\n").sort(),
        paths.toSorted(),
      );
      for (const stray of ["unrelated.txt", "new-unexpected.txt"]) {
        await put("calls", "");
        await put(stray, "unaccounted output");
        const rejected = shell("Open artifact pull request", { ROUTINE: routine, GITHUB_RUN_ID: stray });
        assert.equal(rejected.status, 1, rejected.stderr);
        assert.match(rejected.stderr, /outside this routine's artifact paths/);
        assert.equal(await readFile(trace, "utf8"), "");
        execFileSync(git, ["add", stray], { cwd: root });
        execFileSync(git, ["commit", "-qm", "fixture reset"], { cwd: root });
      }
    });
  });

test("re-encoding refuses partial tiers and empty selections before downstream hashing", async () => {
  const source = await readFile(new URL("../photos/reencode-thumbnails.sh", import.meta.url), "utf8");
  await fixture(async ({ root, put, command }) => {
    await put("tools/photos/reencode-thumbnails.sh", source);
    await put("tools/photos/require-exif-sooc.sh", await readFile(new URL("../photos/require-exif-sooc.sh", import.meta.url), "utf8"));
    await put("tools/photos/require-zenc.sh", await readFile(new URL("../photos/require-zenc.sh", import.meta.url), "utf8"));
    await put("tools/photos/encode-tiles.sh", await readFile(new URL("../photos/encode-tiles.sh", import.meta.url), "utf8"));
    await command("bin/cargo", "exit 0");
    await command("bin/pkg-config", "exit 0");
    await put("tools/photos/photo-inputs.ts", await readFile(new URL("../photos/photo-inputs.ts", import.meta.url), "utf8"));
    await put("public/i/frame.12345678.jpg", "published fixture");
    await put("source/frame.jpg", "source fixture");
    await mkdir(path.join(root, "public/images"), { recursive: true });
    await command("bin/exif-sooc", 'if [ "$1" = --version ]; then echo "exif-sooc 0.4.0"; else echo 1; fi');
    await command("bin/sips", 'echo "space: RGB"');
    await command(
      "tools/photos/zenc/target/release/zenc",
      `
[ "$1" != --avif-version ] || { echo "libavif 1.4.2"; exit 0; }
[ "$1" = square ] || exit 9
[ "\${FAIL_AT:-}" != square ] || exit 6
while [ "$#" -gt 0 ]; do
  case "$1" in
    --avif-out|--jpeg-out)
      shift
      case "$1" in *-400.avif) tier=sm ;; *-200.avif) tier=xs ;; *.avif) tier=sq ;; *.jpg) tier=jpeg ;; esac
      [ "\${FAIL_AT:-}" != "$tier" ] || exit 6
      printf encoded > "$1" ;;
  esac
  shift
done`,
    );
    const tiers = ["frame.jpg", "frame.avif", "frame-400.avif", "frame-200.avif"];
    for (const failure of ["", "square", "jpeg", "sq", "sm", "xs"]) {
      for (const tier of tiers) await put(`public/images/${tier}`, `previous ${tier}`);
      const result = spawnSync("bash", ["tools/photos/reencode-thumbnails.sh", "source"], {
        cwd: root,
        encoding: "utf8",
        env: { ...process.env, PATH: `${root}/bin:${process.env.PATH}`, FAIL_AT: failure },
      });
      assert.equal(result.status, failure ? 1 : 0, `${failure || "complete"}: ${result.stderr}`);
      if (failure) assert.match(result.stderr, /do not hash or publish/);
      for (const tier of tiers)
        assert.equal(
          await readFile(path.join(root, "public/images", tier), "utf8"),
          failure ? `previous ${tier}` : "encoded",
          `${failure || "complete"}: ${tier}`,
        );
    }
    for (const tier of tiers) await put(`public/images/${tier}`, `previous ${tier}`);
    const subset = spawnSync("bash", ["tools/photos/reencode-thumbnails.sh", "source"], {
      cwd: root,
      encoding: "utf8",
      env: { ...process.env, PATH: `${root}/bin:${process.env.PATH}`, TIERS: "xs" },
    });
    assert.equal(subset.status, 0, subset.stderr);
    for (const tier of tiers)
      assert.equal(
        await readFile(path.join(root, "public/images", tier), "utf8"),
        tier === "frame-200.avif" ? "encoded" : `previous ${tier}`,
        `xs selection: ${tier}`,
      );
    await rm(path.join(root, "source/frame.jpg"));
    const empty = spawnSync("bash", ["tools/photos/reencode-thumbnails.sh", "source"], {
      cwd: root,
      encoding: "utf8",
      env: { ...process.env, PATH: `${root}/bin:${process.env.PATH}` },
    });
    assert.equal(empty.status, 1, empty.stderr);
    assert.match(empty.stderr, /do not hash or publish/);
  });
});

test("the cold runner installs no JSON CLI, because the downloader runs its JSON under node", async () => {
  await fixture(async ({ root, command, shell }) => {
    await command(
      "bin/brew",
      'test "$1" = install\nshift\nfor formula in "$@"; do touch "$RUNNER_TEMP/bin/$formula"; chmod +x "$RUNNER_TEMP/bin/$formula"; done',
    );
    await command("bin/cargo", 'test "$1" = install');
    await command("bin/python", 'test "$1" = -m\ntest "$2" = venv\nmkdir -p "$3/bin"');
    const result = shell("Install image toolchain", { GITHUB_PATH: `${root}/runner-path` });
    assert.equal(result.status, 0, result.stderr);
    // Inverted on 2026-09-15: download-remote-photos.sh reads the manifest and
    // @uri-encodes keys through pipeline-json.ts, under bun, so a brew line
    // that still asks for jaq is a dependency the ledger retired coming back
    // through the workflow.
    const installed = spawnSync("bash", ["-c", 'test -e "$RUNNER_TEMP/bin/jaq"'], { env: { ...process.env, RUNNER_TEMP: root } });
    assert.equal(installed.status, 1, "the workflow must not brew-install jaq any more");
    const brewed = spawnSync("bash", ["-c", 'ls "$RUNNER_TEMP/bin"'], { env: { ...process.env, RUNNER_TEMP: root }, encoding: "utf8" });
    assert.match(brewed.stdout, /libavif/, "control: the brew line still installs the encoders");
  });
});

test("photo scripts resolve encoder executables from the active installation", async () => {
  await fixture(async ({ root, command }) => {
    await command("bin/brew", 'test "$*" = "--prefix mozjpeg"\necho "$RUNNER_TEMP/alternate brew/mozjpeg"');
    await command("bin/avifenc", "exit 0");
    for (const [file, variable, expected] of [
      ["gen-encoding-grids.sh", "MOZ_CJPEG", `${root}/alternate brew/mozjpeg/bin/cjpeg`],
      ["add-car-photo.sh", "AVIFENC", `${root}/bin/avifenc`],
    ]) {
      const source = await readFile(new URL(`.././photos/${file}`, import.meta.url), "utf8");
      const assignment = source.split("\n").find((line) => line.startsWith(`${variable}=`));
      assert.ok(assignment);
      const result = spawnSync("bash", ["-eu", "-c", `${assignment}\nprintf '%s' "$${variable}"`], {
        env: { ...process.env, PATH: `${root}/bin:${process.env.PATH}`, RUNNER_TEMP: root },
        encoding: "utf8",
      });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout, expected);
    }
  });
});
