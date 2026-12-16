// verify-staged.ts — non-homepage HTML minification (7b), internal link integrity (7b links),
// cited repository path checks (7b paths), and inline-script CSP hashing (7c).
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { minifyInput } from "../lib/client-assets.ts";
import { requireParser, scanDocument } from "../lib/csp-scan.ts";
import { PAGE_MARKERS } from "../lib/html-markers.ts";
import { internalRefs, makeResolver } from "../lib/link-integrity.ts";
import { quizReference } from "../lib/quiz-data.ts";
import { repoPathTokens } from "../lib/repo-path-tokens.ts";
import { runWorkerFirst, siteConfigText } from "./context.ts";
import type { BuildIO } from "./context.ts";

/**
 * Step 7b: minifies every non-homepage staged HTML document. A page with a file in
 * src/pages ships no twin: the Worker redirects its .src.html to that file on GitHub
 * (src/worker/lib/repo-twins.ts), from the list baked into the staged Worker here. A
 * page the build generated ships its pre-minification copy as the twin.
 */
export async function minifyOtherPages(out: string, minifiedPage: (staged: string, rel: string) => string, io: BuildIO): Promise<void> {
  const pages = (await readdir(`${out}/public`, { recursive: true }))
    .filter((rel) => rel.endsWith(".html") && !rel.endsWith(".src.html") && rel !== "index.html")
    .sort();

  let before = 0;
  let after = 0;
  let checked = 0;
  const repoPages: string[] = [];

  await Promise.all(
    pages.map(async (rel) => {
      const staged = await readFile(`${out}/public/${rel}`, "utf8");
      const twinRel = rel.replace(/\.html$/, ".src.html");
      const min = minifiedPage(staged, rel);

      for (const [label, marker] of PAGE_MARKERS) {
        if (marker.test(staged) && !marker.test(min)) {
          throw new Error(`${rel}: HTML minifier lost required marker ${label}`);
        }
      }
      const authored = quizReference(staged);
      if (authored) {
        const shipped = quizReference(min);
        if (!shipped) throw new Error(`${rel}: HTML minifier dropped the understanding-check element`);
        if (authored.inline.trim() || shipped.inline.trim()) {
          throw new Error(`${rel}: the understanding-check payload is still inline (step 5d should have moved it to /a/)`);
        }
        if (!authored.src || shipped.src !== authored.src) {
          throw new Error(`${rel}: HTML minifier altered the understanding-check reference (${authored.src} -> ${shipped.src})`);
        }
        checked++;
      }

      // Unserved, for the test that holds the minifier to each page's meaning.
      await mkdir(dirname(minifyInput(rel)), { recursive: true });
      await io.write(minifyInput(rel), staged);
      if (existsSync(`src/pages/${rel}`)) repoPages.push(rel);
      else await io.write(`${out}/public/${twinRel}`, staged);
      await io.write(`${out}/public/${rel}`, min);
      before += staged.length;
      after += min.length;
    }),
  );
  // A matcher that stopped finding src/pages would ship every twin from staged
  // and redirect none, with nothing else to say so. 45 pages on 2026-12-08.
  if (repoPages.length < 40) throw new Error(`pages(min): only ${repoPages.length} pages have a source file in src/pages (expected 40+)`);
  repoPages.sort();
  const target = `${out}/src/worker/lib/repo-twins.ts`;
  const source = await readFile(target, "utf8");
  const marker = /^export const REPO_PAGES: readonly string\[\] = .*; \/\/ build:repo-pages$/m;
  if (!marker.test(source)) throw new Error("pages(min): build:repo-pages marker missing from lib/repo-twins.ts");
  await io.write(
    target,
    source.replace(marker, () => `export const REPO_PAGES: readonly string[] = ${JSON.stringify(repoPages)}; // build:repo-pages`),
  );
  console.log(
    `pages(min): ${pages.length} documents ${before} -> ${after} bytes (${(((before - after) / before) * 100).toFixed(1)}% off raw), ${pages.length - repoPages.length} .src.html twins from staged, ${repoPages.length} redirected to src/pages, ${checked} understanding-check references verified intact`,
  );
}

/** Step 7b links: verifies every internal href/src across all minified documents resolves. */
export async function verifyInternalLinks(out: string): Promise<void> {
  const served = new Set<string>();
  for (const rel of await readdir(`${out}/public`, { recursive: true })) served.add("/" + rel);

  const [wranglerSrc, routeMod, manifestRaw] = await Promise.all([
    siteConfigText(),
    import(pathToFileURL(resolve("src/worker/routes.ts")).href) as Promise<{ EXACT_PATHS: readonly string[] }>,
    readFile("config/site-manifest.json", "utf8"),
  ]);
  const linkRouteKeys = new Set<string>(routeMod.EXACT_PATHS);
  if (linkRouteKeys.size < 60) throw new Error(`link-integrity read only ${linkRouteKeys.size} exact routes from routes.ts — the list has lost its routes`);
  const surfaceList = (JSON.parse(manifestRaw) as { surfaces: Array<{ path: string }> }).surfaces;

  const resolves = makeResolver({
    files: served,
    routeKeys: linkRouteKeys,
    allow: runWorkerFirst(wranglerSrc).filter((a) => !a.startsWith("!")),
    surfaces: new Set(surfaceList.map((s) => s.path)),
  });

  const docs = [...served].filter((f) => f.endsWith(".html") && !f.endsWith(".src.html"));
  const bodies = await Promise.all(docs.map((doc) => readFile(`${out}/public${doc}`, "utf8")));
  const dangling = new Map<string, Set<string>>();
  let refs = 0;
  for (const [i, doc] of docs.entries()) {
    for (const path of await internalRefs(bodies[i])) {
      refs++;
      if (resolves(path)) continue;
      let set = dangling.get(path);
      if (!set) dangling.set(path, (set = new Set()));
      set.add(doc);
    }
  }

  if (dangling.size) {
    const lines = [...dangling].slice(0, 12).map(([p, from]) => `  ${p}  <- ${[...from].slice(0, 4).join(", ")}${from.size > 4 ? ` +${from.size - 4}` : ""}`);
    throw new Error(
      `link-integrity: ${dangling.size} internal reference(s) point at nothing this site serves:\n` +
        lines.join("\n") +
        (dangling.size > 12 ? `\n  … and ${dangling.size - 12} more` : "") +
        "\n  A moved or renamed page leaves its inbound links behind. Fix the href, or" +
        "\n  register the new path in config/site-manifest.json (bun run gen:manifest).",
    );
  }
  console.log(`links: ${refs} internal refs across ${docs.length} documents all resolve`);
}

/** Step 7b paths: verifies every repository file path cited in staged text still exists. */
export async function verifyCitedRepoPaths(out: string): Promise<void> {
  const NAMES_A_FILE = /\.[A-Za-z0-9]{1,5}$/;
  const BINARY = /\.(br|dcz|dict|png|jpe?g|avif|webp|gif|pdf|woff2?|ico|mp4|zip|wasm)$/i;
  const ELSEWHERE = [/^src\/buttcrack\//];

  const cited = new Map<string, Set<string>>();
  let scanned = 0;
  const listed: string[] = [];
  for (const root of ["public", "src"]) {
    for (const rel of await readdir(`${out}/${root}`, { recursive: true })) {
      if (!BINARY.test(rel)) listed.push(`${root}/${rel}`);
    }
  }
  const bodies = await Promise.all(listed.map((file) => readFile(`${out}/${file}`, "utf8").catch(() => null)));
  for (const [i, file] of listed.entries()) {
    const body = bodies[i];
    if (body === null) continue;
    scanned++;
    for (const token of new Set(repoPathTokens(body))) {
      const path = token.replace(/[,;:)\]]+$/, "").replace(/\.$/, "");
      if (!NAMES_A_FILE.test(path)) continue;
      if (ELSEWHERE.some((r) => r.test(path))) continue;
      if (existsSync(path)) continue;
      let set = cited.get(path);
      if (!set) cited.set(path, (set = new Set()));
      set.add(file);
    }
  }

  if (scanned < 300) throw new Error(`repo-paths: scanned only ${scanned} staged files, expected 300+ — did a walk stop reaching the staged tree?`);

  if (cited.size) {
    const lines = [...cited]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([p, from]) => `  ${p}  <- ${[...from].sort().slice(0, 4).join(", ")}${from.size > 4 ? ` +${from.size - 4}` : ""}`);
    throw new Error(
      `repo-paths: ${cited.size} repository path(s) named in served bytes do not exist:\n` +
        lines.join("\n") +
        "\n  A move is finished when the prose still says where things are, not when" +
        "\n  the build matches. Update the citation, or cite the new location.",
    );
  }
  console.log(`repo-paths: every repository path cited across ${scanned} staged files resolves`);
}

/** Step 7c: hashes every inline <script> in final staged HTML and updates lib/csp-hashes.ts. */
export async function hashInlineScriptsForCsp(out: string, io: BuildIO): Promise<void> {
  const pages = (await readdir(`${out}/public`, { recursive: true })).filter((rel) => rel.endsWith(".html") && !rel.endsWith(".src.html")).sort();

  const pathOf = (asset: string): string => {
    const p = "/" + asset.replace(/\.html$/, "");
    return p === "/index" ? "/" : p.endsWith("/index") ? p.slice(0, -6) : p;
  };

  requireParser();

  const sources = await Promise.all(pages.map((page) => readFile(`${out}/public/${page}`, "utf8")));
  const map: Record<string, string[]> = {};
  const handlers: string[] = [];
  let blocks = 0;
  for (const [i, page] of pages.entries()) {
    const found = await scanDocument(sources[i], page);
    handlers.push(...found.handlers);
    map[pathOf(page)] = [...new Set(found.hashes)];
    blocks += found.hashes.length;
  }

  if (handlers.length) {
    console.error("csp-hash: inline event-handler attributes cannot be hashed. Refactor to addEventListener:");
    for (const h of handlers) console.error(`  ${h}`);
    throw new Error(`csp-hash: ${handlers.length} inline event-handler attribute(s) block the hashed policy`);
  }

  const covered = Object.keys(map).length;
  if (covered < 40) {
    throw new Error(`csp-hash: only ${covered} of ${pages.length} documents got hashes (floor is 40) — did an earlier HTML pass change shape?`);
  }

  const target = `${out}/src/worker/lib/csp-hashes.ts`;
  const source = await readFile(target, "utf8");
  const marker = /^export const PAGE_SCRIPT_HASHES = .*; \/\/ build:csp-hashes$/m;
  if (!marker.test(source)) throw new Error("csp-hash: build:csp-hashes marker missing from lib/csp-hashes.js");
  await io.write(target, source.replace(marker, `export const PAGE_SCRIPT_HASHES = ${JSON.stringify(map)}; // build:csp-hashes`));

  const bytes = Object.values(map).reduce((n, h) => n + h.length * 72, 0);
  console.log(
    `csp-hash: ${blocks} inline blocks across ${covered} documents, ${Object.values(map).flat().length} hashes (~${Math.round(bytes / covered)} B/page of header)`,
  );
}
