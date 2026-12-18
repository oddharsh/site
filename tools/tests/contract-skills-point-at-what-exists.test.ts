// ── every pointer in an agent skill names something that exists ─────────────
import { execFileSync } from "node:child_process";
import { ROOT, assert, readFile, test } from "./contract-shared.ts";
import { repoFiles } from "../lib/repo-files.ts";

// A skill is prose an agent acts on literally: it runs the command it names
// and opens the file it points at. Nothing compiled those pointers, so they
// rotted quietly. #2292 fixed five by hand after an audit, among them a quoted
// CLAUDE.md line that no longer existed and a root `index.html` that never
// did. This reads every SKILL.md and fails on four kinds of dead pointer: a
// repo path that resolves to no file, a `bun run` script package.json lacks,
// a link anchor that names no heading in its target, and a line quoted from a
// doc that the doc no longer says.
//
// What it leaves alone: URL routes (`/photos`), git refs (`origin/main`),
// gitignored runtime state (`.wrangler/...`), and words inside
// fenced blocks unless they are a path under a top-level directory.

const SKILL_ROOTS = [".claude/skills/", "public/.well-known/agent-skills/"];

// Filenames the skills name as where something USED to live. Each must stay
// absent from the repo and still be mentioned, or this entry goes.
const RETIRED = new Map([["wrangler.jsonc", "conflict-triage lists it among the files this repo moved away from"]]);

const FILE_EXTENSIONS = /\.(ts|mts|js|mjs|json|jsonc|md|sh|html|css|toml|ya?ml|lock|txt|xml|pkl|sql|rs)$/;

export type Pointers = {
  /** repo-relative paths or patterns, with `<placeholder>`, `*` and `{a,b}` left in */
  paths: string[];
  /** bare filenames, resolved by basename */
  names: string[];
  scripts: string[];
  quotes: { doc: string; quote: string }[];
  /** link fragments, with the repo-relative file they point into */
  anchors: { file: string; anchor: string }[];
};

/** Every pointer in one skill's text. `file` is the skill's repo path, for
 *  relative markdown links; `topLevel` is the repo's first path segments. */
export function pointers(text: string, file: string, topLevel: ReadonlySet<string>): Pointers {
  const dir = file.slice(0, file.lastIndexOf("/"));
  const paths: string[] = [];
  const anchors: Pointers["anchors"] = [];
  const names: string[] = [];
  const scripts = [...text.matchAll(/\bbun run ([a-z][\w:.-]*)/g)].map((m) => m[1]).filter((s) => !FILE_EXTENSIONS.test(s));

  const fences = /^```[^\n]*\n[\s\S]*?^```$/gm;
  const prose = text.replace(fences, "");
  const fenced = [...text.matchAll(fences)].map((m) => m[0]).join("\n");

  /** A word is a repo path when its first segment is a top-level entry. */
  const asPath = (word: string) => {
    const w = word.replace(/^\.\//, "").replace(/[.,;:)]+$/, "");
    if (!w.includes("/")) return false;
    if (!topLevel.has(w.split("/")[0])) return false;
    paths.push(w);
    return true;
  };

  for (const [, span] of prose.matchAll(/`([^`\n]+)`/g)) {
    for (const word of span.split(/\s+/)) {
      if (asPath(word)) continue;
      if (!word.includes("/") && FILE_EXTENSIONS.test(word) && !word.includes("<")) names.push(word);
    }
  }
  for (const word of fenced.split(/[\s"'`(=]+/)) asPath(word);

  for (const [, href] of prose.matchAll(/\]\(([^)\s]+)\)/g)) {
    if (/^[a-z]+:|^\//.test(href)) continue;
    const [target, anchor] = href.split("#");
    if (target === "") {
      anchors.push({ file, anchor });
      continue;
    }
    const parts = `${dir}/${target}`.split("/");
    const out: string[] = [];
    for (const p of parts) {
      if (p === "..") out.pop();
      else if (p && p !== ".") out.push(p);
    }
    paths.push(out.join("/"));
    if (anchor) anchors.push({ file: out.join("/"), anchor });
  }

  const quotes: Pointers["quotes"] = [];
  for (const m of prose.matchAll(/([\w./-]+\.md)`?\]?(?:\([^)]*\))?[^"\n]{0,40}?"([^"\n]{8,})"/g)) quotes.push({ doc: m[1], quote: m[2] });
  for (const m of prose.matchAll(/"([^"\n]{8,})"[^"\n]{0,12}?\(`?([\w./-]+\.md)/g)) quotes.push({ doc: m[2], quote: m[1] });

  return { paths, names, scripts, quotes, anchors };
}

/** The fragments GitHub gives a markdown file's headings: lowercased, links
 *  reduced to their text, punctuation dropped, spaces turned to hyphens, and a
 *  repeat suffixed -1, -2. Headings inside fenced blocks are code, not headings. */
export function headingSlugs(markdown: string): Set<string> {
  const slugs = new Set<string>();
  const seen = new Map<string, number>();
  const prose = markdown.replace(/^```[^\n]*\n[\s\S]*?^```$/gm, "");
  for (const [, heading] of prose.matchAll(/^#{1,6}[ \t]+(.+?)[ \t#]*$/gm)) {
    const base = heading
      .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s_-]/gu, "")
      .trim()
      .replace(/\s/g, "-");
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    slugs.add(n === 0 ? base : `${base}-${n}`);
  }
  return slugs;
}

/** A path pattern as a regex over repo-relative paths. */
export function patternRegex(pattern: string): RegExp {
  const body = pattern
    .replace(/\/$/, "/**")
    .split(/(<[^>]+>|\*\*|\*|\{[^}]*\})/)
    .map((part) => {
      if (part === "**") return ".*";
      if (part === "*" || part.startsWith("<")) return "[^/]+";
      if (part.startsWith("{")) return `(?:${part.slice(1, -1).split(",").map(escape).join("|")})`;
      return escape(part);
    })
    .join("");
  return new RegExp(`^${body}$`);
}

/** True when git ignores the path: runtime state or a directory a command
 *  creates, like `.claude/worktrees/resolve-<PR#>`, never a committed pointer. */
function ignored(path: string): boolean {
  const concrete = path.replace(/<[^>]+>|\*|\{[^}]*\}/g, "x");
  try {
    execFileSync("git", ["check-ignore", "-q", "--no-index", concrete], { cwd: new URL(".", ROOT) });
    return true;
  } catch (error) {
    // check-ignore exits 1 for a path it would not ignore; anything else is git failing
    if ((error as { status?: number }).status === 1) return false;
    throw error;
  }
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const squash = (s: string) => s.replace(/\s+/g, " ").trim();

const TOP = new Set(["tools", "src", "docs", "config", ".claude", "public"]);

test("CONTROL: the pointer reader finds each kind and skips what is not a repo path", () => {
  const text = [
    "Run `bun run conflicts -- --all` or `bun tools/conflict-triage.ts <args>`.",
    "Read `bun.lock`, `public/i/<stem>.<hash8>.jpg` and `public/cars/<stem>.{avif,jpg}`.",
    "Skip `/photos`, `origin/main`, `.wrangler/workerd-dev/data`, `hunk.sides.main` and https://aadhar.sh/x.",
    "See [the release path](../../../docs/MAINTENANCE.md#cicd-release-path) and [top](#release).",
    '(CLAUDE.md, "Several agents share this tree")',
    "```bash",
    "./tools/photos/hash-thumbnails.sh",
    "bun run derive:check -- --lock",
    "```",
  ].join("\n");
  assert.deepEqual(pointers(text, ".claude/skills/release/SKILL.md", TOP), {
    paths: [
      "tools/conflict-triage.ts",
      "public/i/<stem>.<hash8>.jpg",
      "public/cars/<stem>.{avif,jpg}",
      "tools/photos/hash-thumbnails.sh",
      "docs/MAINTENANCE.md",
    ],
    names: ["bun.lock"],
    scripts: ["conflicts", "derive:check"],
    quotes: [{ doc: "CLAUDE.md", quote: "Several agents share this tree" }],
    anchors: [
      { file: "docs/MAINTENANCE.md", anchor: "cicd-release-path" },
      { file: ".claude/skills/release/SKILL.md", anchor: "release" },
    ],
  });
  // Presence above, absence here: prose with no pointers yields none.
  assert.deepEqual(pointers("Merging to main is the release.", ".", TOP), { paths: [], names: [], scripts: [], quotes: [], anchors: [] });

  // Slugs as GitHub renders them, from headings the skills link to today.
  const doc = [
    "# Maintenance runbook",
    "## CI/CD release path",
    "### Ramp a release by hand (`bun run deploy:promote`)",
    "## Rotate Cal's calendar or approval secret",
    "## See [the guide](https://x.dev) first",
    "## Notes",
    "## Notes",
    "```bash",
    "# Inspect the canary",
    "```",
    "#1229): a wrapped line, not a heading",
  ].join("\n");
  assert.deepEqual(
    [...headingSlugs(doc)],
    [
      "maintenance-runbook",
      "cicd-release-path",
      "ramp-a-release-by-hand-bun-run-deploypromote",
      "rotate-cals-calendar-or-approval-secret",
      "see-the-guide-first",
      "notes",
      "notes-1",
    ],
  );

  assert.ok(patternRegex("public/cars/<stem>.{avif,jpg}").test("public/cars/singer.avif"));
  assert.ok(!patternRegex("public/cars/<stem>.{avif,jpg}").test("public/cars/singer.png"));
  assert.ok(patternRegex("tools/photos/").test("tools/photos/add-photos.sh"));
  assert.ok(!patternRegex("tools/photo/").test("tools/photos/add-photos.sh"));
});

test("every SKILL.md points at paths, scripts, headings and quoted lines that exist", async () => {
  const files = repoFiles();
  const owned = new Set(files);
  const topLevel = new Set(files.map((f) => f.split("/")[0]));
  const byName = new Map<string, string[]>();
  for (const f of files) {
    const name = f.slice(f.lastIndexOf("/") + 1);
    byName.set(name, [...(byName.get(name) ?? []), f]);
  }
  const scripts = new Set(Object.keys(JSON.parse(await readFile(new URL("package.json", ROOT), "utf8")).scripts));

  const skills = files.filter((f) => f.endsWith("/SKILL.md") && SKILL_ROOTS.some((r) => f.startsWith(r)));
  // Floors: a reader that stopped matching passes over nothing. On 2026-12-18
  // there were 5 skills, 46 paths, 9 bare filenames, 41 scripts, 11 anchors and 1 quote.
  assert.ok(skills.length >= 4, `only ${skills.length} skills read`);

  const problems: string[] = [];
  const counts = { paths: 0, names: 0, scripts: 0, quotes: 0, anchors: 0 };
  const mentioned = new Set<string>();
  let checkedAnchors = 0;
  for (const skill of skills) {
    const text = await readFile(new URL(skill, ROOT), "utf8");
    const found = pointers(text, skill, topLevel);
    counts.paths += found.paths.length;
    counts.names += found.names.length;
    counts.scripts += found.scripts.length;
    counts.quotes += found.quotes.length;
    counts.anchors += found.anchors.length;

    for (const path of found.paths) {
      const re = patternRegex(path);
      const exists = /[<*{]|\/$/.test(path) ? files.some((f) => re.test(f)) : owned.has(path);
      if (!exists && !ignored(path)) problems.push(`${skill}: \`${path}\` matches no file in the repo`);
    }
    for (const name of found.names) {
      if (RETIRED.has(name)) mentioned.add(name);
      else if (!byName.has(name)) problems.push(`${skill}: \`${name}\` names no file in the repo`);
    }
    for (const script of found.scripts) {
      if (!scripts.has(script)) problems.push(`${skill}: \`bun run ${script}\` names no script in package.json`);
    }
    for (const { doc, quote } of found.quotes) {
      const candidates = owned.has(doc) ? [doc] : (byName.get(doc.slice(doc.lastIndexOf("/") + 1)) ?? []);
      if (candidates.length !== 1) {
        problems.push(`${skill}: quotes ${doc}, which resolves to ${candidates.length} files`);
        continue;
      }
      const body = squash(await readFile(new URL(candidates[0], ROOT), "utf8"));
      if (!body.includes(squash(quote))) problems.push(`${skill}: quotes "${quote}" from ${candidates[0]}, which no longer says it`);
    }
    for (const { file, anchor } of found.anchors) {
      // A missing file is already reported above; only markdown has headings to check.
      if (!owned.has(file) || !file.endsWith(".md")) continue;
      checkedAnchors += 1;
      if (!headingSlugs(await readFile(new URL(file, ROOT), "utf8")).has(anchor))
        problems.push(`${skill}: links to #${anchor} in ${file}, which has no heading by that name`);
    }
  }

  assert.ok(counts.paths >= 40, `only ${counts.paths} paths checked`);
  assert.ok(counts.names >= 6, `only ${counts.names} bare filenames checked`);
  assert.ok(counts.scripts >= 30, `only ${counts.scripts} bun run scripts checked`);
  assert.ok(checkedAnchors >= 8, `only ${checkedAnchors} of ${counts.anchors} link anchors checked against headings`);
  assert.ok(counts.quotes >= 1, `only ${counts.quotes} quoted lines checked`);

  for (const [name, why] of RETIRED) {
    if (byName.has(name)) problems.push(`RETIRED lists ${name} (${why}), but the repo holds ${byName.get(name)?.join(", ")}`);
    if (!mentioned.has(name)) problems.push(`RETIRED lists ${name}, which no skill mentions any more`);
  }
  assert.deepEqual(problems, []);
});
