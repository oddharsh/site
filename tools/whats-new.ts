#!/usr/bin/env bun
// bun run whats-new [--from <ref>] [--to <ref>] [--out <report.md>] [--comment <report.md>]
//
// What every version bump between two commits brings: upstream's notes, the
// settings, defaults and types that changed in the shipped package, and where
// this repo uses it. Defaults to this branch against its merge base with
// origin/main; `--to origin/chore/deps-build` reads an open bump, and
// `--from <old sha> --to main` reads a month of them.
//
// --out writes the full report. --comment writes one cut to fit a GitHub
// comment, which .github/workflows/whats-new.yml posts on dependency PRs.
//
// It downloads archives and reads them in memory. It never unpacks one to disk
// or runs what is inside, and imports no dependency, so the workflow that
// holds a comment token installs nothing. Like deps:pin's, its network calls
// name packages and nothing about this repo.

import { execFileSync } from "node:child_process";
import { parseArgs } from "node:util";
import { asList, asRecord, asText } from "../src/worker/lib/parse.ts";
import { COMPAT_CONFIGS, readCompatDate } from "./lib/compat-date.ts";
import { cfCalls } from "./lib/cf.ts";
import { defaultLines, flagNews, isSurface, parseFlags, rowChanges, surfaceOf } from "./lib/upstream-surface.ts";
import type { Row, Surface } from "./lib/upstream-surface.ts";
import {
  count,
  flagText,
  foldRepeats,
  isPinFile,
  parsePins,
  pinMoves,
  releasesBetween,
  render,
  taggedVersion,
  usePattern,
  versionLabel,
} from "./lib/whats-new.ts";
import type { Entry, Move, Pin, Release } from "./lib/whats-new.ts";

// GitHub refuses a comment past 65,536 characters.
const COMMENT_CHARS_MAX = 60_000;
const FETCH_TIMEOUT_MS = 60_000;
const RELEASE_PAGES_MAX = 5;
const USES_SHOWN_MAX = 6;

const { values: args } = parseArgs({
  options: { from: { type: "string" }, to: { type: "string", default: "HEAD" }, out: { type: "string" }, comment: { type: "string" } },
});

const git = (...argv: string[]) => execFileSync("git", argv, { encoding: "utf8", maxBuffer: 1 << 28 }).trimEnd();
const showAt = (ref: string, path: string) => {
  try {
    return execFileSync("git", ["show", `${ref}:${path}`], { encoding: "utf8", maxBuffer: 1 << 26, stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    return null; // the path doesn't exist at that ref
  }
};

const githubToken = (() => {
  if (process.env.GITHUB_TOKEN) return process.env.GITHUB_TOKEN;
  try {
    return execFileSync("gh", ["auth", "token"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return null; // unauthenticated works, at 60 requests an hour
  }
})();

async function get(url: string, headers: Record<string, string> = {}): Promise<Response> {
  const response = await fetch(url, { headers: { "user-agent": "whats-new", ...headers }, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (!response.ok) throw new Error(`${url} answered ${response.status}`);
  return response;
}

function github(path: string, accept = "application/vnd.github+json"): Promise<Response> {
  const headers: Record<string, string> = { accept };
  if (githubToken) headers.authorization = `Bearer ${githubToken}`;
  return get(`https://api.github.com/${path}`, headers);
}

/** One version of a package: its declared surface and the commit it came from. */
type Snapshot = { files: Map<string, Surface>; commit: string | null; repo: string | null };

async function readArchive(url: string, headers?: Record<string, string>): Promise<Omit<Snapshot, "repo">> {
  const archive = await new Bun.Archive(await (await get(url, headers)).arrayBuffer()).files();
  const files = new Map<string, Surface>();
  let commit: string | null = null;
  for (const [path, file] of archive) {
    if (path.endsWith("/.cargo_vcs_info.json")) commit = asText(asRecord(asRecord(await file.json())?.git)?.sha1);
    if (!isSurface(path)) continue;
    const text = await file.text();
    const surface = surfaceOf(path, () => text);
    if (surface) files.set(surface.path, surface);
  }
  return { files, commit };
}

const repoOf = (value: unknown) =>
  /github\.com[/:]([\w.-]+\/[\w.-]+?)(?:\.git)?(?:[/#]|$)/.exec(asText(asRecord(value)?.url) ?? asText(value, ""))?.[1] ?? null;

async function snapshot(pin: Pin): Promise<Snapshot> {
  switch (pin.kind) {
    case "npm":
    case "bun": {
      // @types/bun re-exports bun-types, which carries the declarations.
      const name = pin.kind === "bun" || pin.name === "@types/bun" ? "bun-types" : pin.name;
      const meta = asRecord(await (await get(`https://registry.npmjs.org/${name}/${pin.version.replace(/\+.*$/, "")}`)).json());
      const tarball = asText(asRecord(meta?.dist)?.tarball);
      if (!tarball) throw new Error(`${name}@${pin.version} has no tarball in the registry`);
      return { ...(await readArchive(tarball)), commit: asText(meta?.gitHead), repo: name === "bun-types" ? "oven-sh/bun" : repoOf(meta?.repository) };
    }
    case "preview":
      return {
        ...(await readArchive(`https://pkg.pr.new/cloudflare/workers-sdk/${pin.name}@${pin.version}`)),
        commit: pin.version,
        repo: "cloudflare/workers-sdk",
      };
    case "crate": {
      const meta = asRecord(asRecord(await (await get(`https://crates.io/api/v1/crates/${pin.name}`)).json())?.crate);
      return { ...(await readArchive(`https://static.crates.io/crates/${pin.name}/${pin.name}-${pin.version}.crate`)), repo: repoOf(meta?.repository) };
    }
    case "action":
    case "git":
      return { ...(await readArchive(`https://codeload.github.com/${pin.name}/tar.gz/${pin.version}`)), commit: pin.version, repo: pin.name };
    case "compat":
      return { files: new Map(), commit: null, repo: null };
    default: {
      const never: never = pin.kind;
      throw new Error(`unknown pin kind ${String(never)}`);
    }
  }
}

/** Releases back to the version we're on, newest first. */
async function releasesOf(repo: string, name: string, from: Pin): Promise<Release[]> {
  const out: Release[] = [];
  for (let page = 1; page <= RELEASE_PAGES_MAX; page++) {
    const batch = asList(await (await github(`repos/${repo}/releases?per_page=100&page=${page}`)).json()).flatMap((entry) => {
      const release = asRecord(entry);
      const tag = asText(release?.tag_name);
      return release && tag ? [{ tag, body: asText(release.body, "").trim(), url: asText(release.html_url, "") }] : [];
    });
    out.push(...batch);
    const start = versionLabel(from).replace(/^v/, "");
    if (batch.length < 100 || batch.some((release) => taggedVersion(release.tag, name) === start)) break;
  }
  return out;
}

/** Commit subjects, and the changesets a workers-sdk range adds. */
async function commitsBetween(repo: string, from: string, to: string) {
  const compare = asRecord(await (await github(`repos/${repo}/compare/${encodeURIComponent(from)}...${encodeURIComponent(to)}`)).json());
  const subjects = asList(compare?.commits).map((entry) => asText(asRecord(asRecord(entry)?.commit)?.message, "").split("\n")[0]);
  const changesets = asList(compare?.files).flatMap((entry) => {
    const file = asRecord(entry);
    if (file?.status !== "added" || !/^\.changeset\/.*\.md$/.test(asText(file.filename, ""))) return [];
    return [
      asText(file.patch, "")
        .split("\n")
        .filter((line) => line.startsWith("+"))
        .map((line) => line.slice(1))
        .join("\n"),
    ];
  });
  return { total: Number(compare?.total_commits ?? subjects.length), subjects, changesets };
}

const flagTable = async (version: string) =>
  parseFlags(
    await (await github(`repos/cloudflare/workerd/contents/src/workerd/io/compatibility-date.capnp?ref=v${version}`, "application/vnd.github.raw")).text(),
  );

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

const base = args.from ?? git("merge-base", "origin/main", args.to);
const paths = git("diff", "--name-only", base, args.to).split("\n").filter(isPinFile);
const pinsAt = (ref: string) => paths.flatMap((path) => parsePins(path, showAt(ref, path) ?? "{}"));
const moves = pinMoves(pinsAt(base), pinsAt(args.to));

// The runtime and the date this repo runs at the newer commit: a workerd bump
// is read against the date in use, a date bump against the workerd in use.
const runtimeAt = (ref: string) => ({
  workerd: asText(asRecord(asRecord(JSON.parse(showAt(ref, "package.json") ?? "{}"))?.devDependencies)?.workerd),
  date: readCompatDate(showAt(ref, COMPAT_CONFIGS[0].path) ?? "", COMPAT_CONFIGS[0].format, COMPAT_CONFIGS[0].path),
});

/** cf commands this repo's tools call, so a bump's effect on them leads. */
const ownCommands = [
  ...new Set(
    git("grep", "-lE", "(cf|cfOrDie|installedCfCommand)\\(\\[", args.to, "--", "tools/*.ts", ":!tools/tests")
      .split("\n")
      .flatMap((hit) => cfCalls(showAt(args.to, hit.slice(args.to.length + 1)) ?? ""))
      .map((call) => `cf ${call.path}`),
  ),
];

function usesOf(move: Move): string | null {
  const pattern = usePattern(move);
  if (!pattern) return null;
  let hits: string[] = [];
  try {
    hits = git("grep", "-lE", pattern, args.to, "--", ":!*.lock", ":!*.md").split("\n");
  } catch {
    // git grep exits 1 when nothing matches
  }
  const files = hits.map((hit) => `\`${hit.slice(args.to.length + 1)}\``);
  if (!files.length) return "No file here imports it by name; it runs as a command or under another package.";
  const rest = files.length - USES_SHOWN_MAX;
  return `Used in ${files.slice(0, USES_SHOWN_MAX).join(", ")}${rest > 0 ? ` and ${rest} more` : ""}.`;
}

const rowsIn = (files: Map<string, Surface>) =>
  new Map<string, Row>([...files.values()].flatMap((surface) => (surface.kind === "settings" ? [...surface.rows] : [])));

const ownRows = (rows: Map<string, Row>) =>
  new Map([...rows].filter(([key]) => ownCommands.some((command) => key === command || key.startsWith(`${command} `))));

function surfaceBlocks(old: Snapshot, next: Snapshot, entry: Entry) {
  const [before, after] = [rowsIn(old.files), rowsIn(next.files)];
  const settings = rowChanges(before, after);
  if (settings.length) {
    // Filtered before grouping, or an option of ours could sit unnamed inside
    // somebody else's "174 places".
    const own = rowChanges(ownRows(before), ownRows(after));
    if (own.length) entry.blocks.push({ title: `Settings on commands this repo runs: ${own.length}`, lang: "diff", text: own.join("\n") });
    entry.blocks.push({ title: `Settings added, removed or changed: ${settings.length}`, lang: "diff", text: settings.join("\n") });
  }
  const textAt = (files: Map<string, Surface>, path: string) => {
    const surface = files.get(path);
    return surface && surface.kind !== "settings" ? surface.text : "";
  };
  const patches = [...new Set([...old.files.keys(), ...next.files.keys()])].sort().flatMap((path) => {
    if ((next.files.get(path) ?? old.files.get(path))?.kind !== "api") return [];
    const patch = Bun.diff.createPatch(textAt(old.files, path), textAt(next.files, path), { newFileName: path, context: 1 });
    return patch ? [patch] : [];
  });
  const defaults = patches.flatMap(defaultLines);
  if (defaults.length) entry.blocks.push({ title: `Changed lines that mention a default: ${defaults.length}`, lang: "diff", text: defaults.join("\n") });
  if (patches.length)
    entry.blocks.push({ title: `Types, exports and options: ${count(patches.length, "file")} changed`, lang: "diff", text: patches.join("\n") });
  if (!settings.length && !patches.length) entry.facts.push("The package declares the same settings, types and exports as before.");
}

async function noteBlocks(move: Move, repo: string, old: Snapshot, next: Snapshot, entry: Entry) {
  const releases = move.kind === "preview" || move.kind === "git" ? [] : await releasesOf(repo, move.name, move.from);
  const crossed = releasesBetween(releases, move.name, versionLabel(move.from), versionLabel(move.to));
  const said = crossed.filter((release) => release.body);
  const changelog = Bun.diff
    .createPatch(
      [...old.files.values()].flatMap((s) => (s.kind === "notes" ? [s.text] : [])).join("\n"),
      [...next.files.values()].flatMap((s) => (s.kind === "notes" ? [s.text] : [])).join("\n"),
      { context: 0 },
    )
    .split("\n")
    .filter((line) => line.startsWith("+"))
    .map((line) => line.slice(1))
    .join("\n");
  if (said.length)
    entry.blocks.unshift({
      title: `Release notes: ${count(said.length, "release")}, ${count(
        said.reduce((sum, r) => sum + r.body.length, 0),
        "character",
      )}`,
      lang: "markdown",
      text: said.map((r) => `${r.tag}\n${r.url}\n\n${r.body}`).join("\n\n"),
    });
  else if (changelog) entry.blocks.unshift({ title: "New in the shipped CHANGELOG.md", lang: "markdown", text: changelog });

  // A package records the commit it was built from, which isn't always one
  // upstream pushed (butteraugli 0.10.0's answers 404), so its tags come next.
  const tagOf = (pin: Pin) => releases.find((release) => taggedVersion(release.tag, move.name) === versionLabel(pin).replace(/^v/, ""))?.tag ?? null;
  const silence = `Upstream wrote no notes for this range: no release body among ${count(releases.length, "release")} in ${repo}, and no CHANGELOG.md in the package.`;
  let missed = "it publishes no commit or tag for these versions";
  for (const [from, to] of [
    [old.commit, next.commit],
    [tagOf(move.from), tagOf(move.to)],
  ]) {
    if (!from || !to) continue;
    try {
      const { total, subjects, changesets } = await commitsBetween(repo, from, to);
      entry.facts.push(`[${count(total, "commit")}](https://github.com/${repo}/compare/${from}...${to}) upstream.`);
      if (changesets.length) entry.blocks.unshift({ title: `Changesets: ${changesets.length}`, lang: "markdown", text: changesets.join("\n\n") });
      if (subjects.length) entry.blocks.push({ title: `Commit subjects: ${subjects.length} of ${total}`, lang: "text", text: subjects.join("\n") });
      if (!said.length && !changelog && !changesets.length) entry.facts.push(silence);
      return;
    } catch (error) {
      missed = messageOf(error);
    }
  }
  if (!said.length && !changelog) entry.facts.push(silence);
  entry.facts.push(`Couldn't list upstream's commits: ${missed}`);
}

async function flagBlocks(move: Move, entry: Entry) {
  const [was, now] = [runtimeAt(base), runtimeAt(args.to)];
  if (!was.workerd || !now.workerd) throw new Error("package.json pins no workerd, so there is no flag table to read");
  const [old, next] = await Promise.all([flagTable(was.workerd), flagTable(now.workerd)]);
  const news = flagNews(old, next, { from: was.date, to: now.date });
  const add = (title: string, flags: typeof old) =>
    flags.length && entry.blocks.unshift({ title: `${title}: ${flags.length}`, lang: "text", text: flagText(flags) });
  add(`Flags that turn on after ${now.date}, soonest first`, news.onDeck);
  if (move.kind === "npm") {
    add(
      "Flags whose date or experimental gate moved",
      news.changed.map(({ after }) => after),
    );
    add("New compatibility flags", news.added);
  }
  if (move.kind === "compat") add("Flags this date turns on", news.turnedOn);
  const turnedOn = move.kind === "compat" ? `; this bump turns on ${count(news.turnedOn.length, "flag")}` : "";
  entry.facts.push(`The compatibility date here is ${now.date}${turnedOn}, and ${count(news.onDeck.length, "flag")} will turn on after it.`);
}

async function describe(move: Move): Promise<Entry> {
  const entry: Entry = { move, repo: null, facts: [], blocks: [] };
  // One source failing leaves the others worth reading, and the report says so.
  const attempt = async (what: string, step: () => Promise<void> | void) => {
    try {
      await step();
    } catch (error) {
      entry.facts.push(`Couldn't read ${what}: ${messageOf(error)}`);
    }
  };
  await attempt("the two packages", async () => {
    if (move.kind === "compat") return;
    const [old, next] = await Promise.all([snapshot(move.from), snapshot(move.to)]);
    entry.repo = next.repo ?? old.repo;
    surfaceBlocks(old, next, entry);
    const { repo } = entry;
    if (repo) await attempt("the release notes", () => noteBlocks(move, repo, old, next, entry));
    else entry.facts.push("The registry names no GitHub repository for it, so there were no notes to look for.");
  });
  if (move.kind === "compat" || move.name === "workerd") await attempt("workerd's flag table", () => flagBlocks(move, entry));
  const uses = usesOf(move);
  if (uses) entry.facts.push(uses);
  return entry;
}

const entries = foldRepeats(await Promise.all(moves.map(describe)));
const command = `bun run whats-new --from ${git("rev-parse", "--short=9", base)} --to ${git("rev-parse", "--short=9", args.to)}`;
const full = render(entries, { command });
if (args.out) await Bun.write(args.out, full);
if (args.comment) await Bun.write(args.comment, render(entries, { command, charsMax: COMMENT_CHARS_MAX }));
if (!args.out && !args.comment) console.log(full);
console.error(`whats-new: ${count(entries.length, "bump")}, ${full.length} characters${args.out ? ` in ${args.out}` : ""}`);
