// invariants.ts — deploy-time invariant tripwires run before staging begins.
// Deterministic failures hard-block the build; taste calls warn only.
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { transform as transformCss } from "lightningcss";
import { asList, asRecord, asText } from "../../src/worker/lib/parse.ts";
import { navFenceBody, readFenceBody, readManifest, runProfilesBody, workerModule } from "../gen-manifest.ts";
import { planServedTree, ServedTreeCollision } from "../lib/served-tree.ts";
import type { ServedTreePlan } from "../lib/served-tree.ts";
import { inTestsDir } from "../lib/test-roots.ts";
import { patchStaticShell, renderDesktopArtifacts, staticShellPages } from "../photos/gen-desktop-partial.ts";
import { clientEdgeDecl, runWorkerFirst, servedFiles, shellFiles, siteConfigText } from "./context.ts";

/** Checks host-shaped CSP/URL tokens for cloudflareinsights.com by DNS label. */
export function containsRetiredRumHost(source: string): boolean {
  if (!/cloudflareinsights/i.test(source)) return false;
  const candidates = source.match(/\b(?:https?:\/\/)?(?:\*\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)+(?::\d+)?/gi) || [];
  for (const candidate of candidates) {
    const withoutWildcard = candidate.replace(/^\*\./, "");
    let hostname: string;
    try {
      hostname = new URL(/^[a-z]+:\/\//i.test(withoutWildcard) ? withoutWildcard : `https://${withoutWildcard}`).hostname.toLowerCase();
    } catch {
      continue;
    }
    const labels = hostname.split(".");
    if (labels.at(-2) === "cloudflareinsights" && labels.at(-1) === "com") return true;
  }
  return false;
}

export type TaskbarFloorCheck = (read: (path: string) => Promise<string>, hard: string[]) => Promise<number>;

/** Runs every deploy-time invariant and returns the collision-free served-tree plan. */
export async function checkInvariants(checkTaskbarFloors: TaskbarFloorCheck): Promise<ServedTreePlan> {
  const reads = new Map<string, Promise<string>>();
  const read = (p: string): Promise<string> => {
    let text = reads.get(p);
    if (!text) reads.set(p, (text = readFile(p, "utf8")));
    return text;
  };
  const readAll = (files: string[]): Promise<(string | null)[]> => Promise.all(files.map((f) => read(f).catch(() => null)));

  const hard: string[] = [];
  const warn: string[] = [];

  // 0 (hard) — collision-free served-tree plan across the five authored roots.
  let servedPlan: ServedTreePlan | null = null;
  try {
    servedPlan = await planServedTree();
  } catch (error) {
    if (!(error instanceof ServedTreeCollision)) throw error;
    hard.push(error.message);
  }

  // 1 (hard) — every Worker route is covered by run_worker_first.
  const wrangler = await siteConfigText();
  const routeModule = (await import("../../src/worker/routes.ts")) as {
    EXACT_PATHS: readonly string[];
    PREFIX_ROUTES: readonly { probe: string }[];
    uncoveredRoutes: (allow: string[]) => string[];
  };
  const routeKeys = routeModule.EXACT_PATHS;
  const prefixProbes = routeModule.PREFIX_ROUTES.map((r) => r.probe);
  if (routeKeys.length < 60) hard.push(`route invariant read only ${routeKeys.length} exact routes from routes.ts — the list has lost its routes`);
  const allow = runWorkerFirst(wrangler);
  if (allow.length < 60)
    hard.push(`route invariant scanned only ${allow.length} run_worker_first entries — the scanner has lost the allowlist, not the config its rules`);
  for (const p of routeModule.uncoveredRoutes(allow)) hard.push(`route ${p} is not in wrangler run_worker_first (route would silently serve static)`);

  // 2 (hard) — every CSP style-src includes 'self'.
  for (const f of ["public/_headers", "src/worker/lib/security.ts", "serendipity/serendipity.ts", "cal/src/templates.ts", "cal/src/index.ts"]) {
    let s: string;
    try {
      s = await read(f);
    } catch {
      continue;
    }
    for (const m of s.matchAll(/style-src([^;'"]*(?:'[^']*')?[^;'"]*)*/g)) {
      const dir = m[0];
      if (!dir.includes("'self'")) hard.push(`${f}: a CSP style-src omits 'self' (would block /luna.css): ${dir.slice(0, 60)}`);
    }
  }

  // 3 (hard) — nothing re-opts into View Transitions by accident.
  const VT_DIAGNOSTIC = /^garage\/vt-(check|b)\.html$/;
  const vtSources = [
    ...(await servedFiles((r) => /\.(html|css|js)$/.test(r) && !VT_DIAGNOSTIC.test(r))),
    ...(await shellFiles()),
    "cal/src/templates.ts",
    "serendipity/serendipity.ts",
    "pipelines/lwe/generate.ts",
  ];
  const vtTexts = await readAll(vtSources);
  for (const [i, f] of vtSources.entries()) {
    const s = vtTexts[i];
    if (s === null) continue;
    if (!s.includes("@view-transition")) continue;
    const css = f.endsWith(".html")
      ? [...s.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/gi)].map((m) => m[1]).join("\n")
      : s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
    if (/@view-transition\s*\{/.test(css)) hard.push(`${f}: re-opts into View Transitions (@view-transition), removed site-wide 2026-07-30`);
  }
  const luna = await read("src/styles/luna.css");

  // 3b (hard) — luna.css parses cleanly with zero warnings.
  try {
    const res = transformCss({ filename: "src/styles/luna.css", code: Buffer.from(luna), minify: false });
    for (const w of res.warnings) hard.push(`luna.css CSS parse warning: ${w.message}${w.loc ? ` (line ${w.loc.line})` : ""}`);
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e);
    hard.push(`luna.css failed to parse as CSS: ${msg.split("\n")[0]}`);
  }

  // 4 (hard) — checked-in desktop shell matches shell-data.ts + site-manifest.json.
  try {
    const artifacts = renderDesktopArtifacts();
    if ((await read("src/worker/lib/desktop.ts")) !== artifacts.moduleSource) {
      hard.push("lib/desktop.js drifted from shell-data.ts/site-manifest.json — run bun run gen:shell");
    }
    if ((await read("public/icons.svg")) !== artifacts.sprite) {
      hard.push("icons.svg drifted from shell-data.ts — run bun run gen:shell");
    }
    for (const [name, svg] of Object.entries(artifacts.favicons)) {
      if ((await read(`public/section-icons/${name}.svg`)) !== svg) {
        hard.push(`section-icons/${name}.svg drifted from shell-data.ts — run bun run gen:shell`);
      }
    }
    for (const file of staticShellPages()) {
      const source = await read(file);
      if (patchStaticShell(source, artifacts) !== source) {
        hard.push(`${file}: static desktop partial drifted — run bun run gen:shell`);
      }
    }
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e);
    hard.push(`desktop generator freshness check could not run: ${msg}`);
  }

  // 5 (hard) — taskbar floor agrees across critical-geometry copies (injected from build.ts).
  const floorCount = await checkTaskbarFloors(read, hard);

  // 5b (hard) — client-edge declaration exists in luna.css.
  if (!clientEdgeDecl(luna))
    hard.push(
      'luna.css: the client-edge declaration went missing (search "THE CLIENT EDGE") — build.ts injects it into every windowed page and has nothing to inject',
    );

  // 7 (hard) — every agent-skills digest matches the file it points at.
  let skillsChecked = 0;
  try {
    const skillsFile = "public/.well-known/agent-skills/index.json";
    const skills = asList(asRecord(JSON.parse(await read(skillsFile)))?.skills).map((item, i) => {
      const skill = asRecord(item);
      const field = (key: string): string => {
        const value = asText(skill?.[key]);
        if (value === null) throw new Error(`${skillsFile}: skills[${i}].${key} must be a non-empty string, got ${JSON.stringify(skill?.[key])}`);
        return value;
      };
      return { name: field("name"), url: field("url"), digest: field("digest") };
    });
    for (const s of skills) {
      const path = "public" + new URL(s.url).pathname;
      const actual =
        "sha256:" +
        createHash("sha256")
          .update(await readFile(path))
          .digest("hex");
      if (s.digest !== actual)
        hard.push(
          `agent-skills: ${s.name} digest is stale — index.json says ${s.digest.slice(0, 20)}…, ${path} hashes to ${actual.slice(0, 20)}… (regenerate index.json)`,
        );
      skillsChecked++;
    }
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e);
    warn.push(`agent-skills digest check could not run: ${msg}`);
  }

  // 7b (hard) — browser RUM stays retired across all runtime surfaces.
  try {
    const runtimeFiles = ["src/pages/index.html", "src/worker/index.ts", "cloudflare.config.ts", "config/dev/cloudflare.config.ts"];
    const forbidden = ["/ledger/rum", "data-cf-beacon", "cloudflareinsights.com"];
    for (const name of runtimeFiles) {
      const source = await read(name);
      for (const marker of forbidden) {
        if (source.includes(marker)) hard.push(`${name}: browser RUM is retired; remove ${marker}`);
      }
    }
    if ((await readdir("src/worker")).some((f) => f === "rum.js" || f === "rum.ts")) {
      hard.push("src/worker/rum.js: browser RUM is retired; remove the proxy module");
    }
    for (const [name, text] of [
      ["public/_headers", await read("public/_headers")],
      ["src/worker/lib/security.ts", await read("src/worker/lib/security.ts")],
    ] as const) {
      if (containsRetiredRumHost(text)) {
        hard.push(`${name}: browser RUM is retired; remove the Cloudflare Insights CSP allowance`);
      }
    }
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e);
    warn.push(`no-RUM check could not run: ${msg}`);
  }

  // 8 (hard) — site-manifest.json projections and bidirectional surface sync.
  let manifestChecked = 0;
  let pagesWalked = 0;
  try {
    const { surfaces } = readManifest();
    const nav = await read("src/client/nav-run.ts");
    const desktop = await read("src/worker/lib/desktop.ts");

    const modActual = (await read("src/worker/lib/site-manifest.ts")).trim();
    if (modActual !== workerModule(surfaces).trim()) hard.push("lib/site-manifest.js drifted from site-manifest.json — run bun run gen:manifest");
    for (const [section, marker] of [
      ["garage", "garage-pages"],
      ["lwe", "lwe-pages"],
    ] as const) {
      if (readFenceBody(nav, marker) !== navFenceBody(surfaces, section))
        hard.push(`nav-run.js generated:${marker} drifted from site-manifest.json — run bun run gen:manifest`);
    }
    if (readFenceBody(nav, "run-profiles") !== runProfilesBody()) hard.push("nav-run.js profiles drifted from shell-data.ts — run bun run gen:manifest");

    const navPagesBlock = (nav.match(/var PAGES(?:\s*:\s*RunItem\[\])? = \[([\s\S]*?)\n {2}\];/) || [, ""])[1];
    const navRun = new Set([...navPagesBlock.matchAll(/path:\s*"(\/[^"]*)"/g)].map((m) => m[1]));
    const navTaskbar = new Set([...desktop.matchAll(/class=\\"axp-pin\\"[^>]*href=\\"([^"]+)\\"/g)].map((m) => m[1]));
    const sitemap = await read("public/sitemap.xml");
    const smLocs = new Set([...sitemap.matchAll(/<loc>https:\/\/aadhar\.sh([^<]*)<\/loc>/g)].map((m) => m[1] || "/"));
    const gallery = (await read("src/pages/garage/index.html")).replace(/<!-- axp:shell -->[\s\S]*?<!-- \/axp:shell -->/g, "");
    const galLinks = new Set([...gallery.matchAll(/href="(\/(?:garage\/[a-z0-9][a-z0-9-]*|pixel-peeper))"/g)].map((m) => m[1]));

    const want = (f: string) => surfaces.filter((s) => s.flags[f]).map((s) => s.path);
    const bidi = (label: string, wantPaths: string[], have: Set<string>, opts: { subsetOnly?: boolean } = {}) => {
      const w = new Set<string>(wantPaths);
      for (const p of w) if (!have.has(p)) hard.push(`${label}: ${p} is flagged in site-manifest.json but missing from the surface`);
      if (!opts.subsetOnly) for (const p of have) if (!w.has(p)) hard.push(`${label}: ${p} is in the surface but not flagged in site-manifest.json`);
    };
    bidi("run/nav-run.js PAGES", want("run"), navRun);
    bidi("taskbar/compiled desktop", want("taskbar"), navTaskbar);
    bidi("gallery/garage index", want("gallery"), galLinks);
    for (const p of want("sitemap")) if (!smLocs.has(p)) hard.push(`sitemap: ${p} is flagged sitemap in site-manifest.json but has no <loc>`);
    for (const p of smLocs)
      if (/^\/(garage|lwe)\//.test(p) && !surfaces.some((s) => s.path === p))
        hard.push(`sitemap: ${p} has a <loc> but is not registered in site-manifest.json`);
    const slugs = asList(JSON.parse(await read("src/content/writing/posts.json"))).map((item, i) => {
      const slug = asText(asRecord(item)?.slug);
      if (slug === null) throw new Error(`src/content/writing/posts.json: [${i}].slug must be a non-empty string`);
      return slug;
    });
    for (const slug of slugs) if (!smLocs.has(`/writing/${slug}`)) hard.push(`sitemap: /writing/${slug} is in posts.json but has no <loc>`);

    const BARE = new Set(["index.html", "vt-b.html", "vt-check.html"]);
    const known = new Set(surfaces.map((s) => s.path));
    for (const dir of ["garage", "lwe"]) {
      for (const f of await readdir(`src/pages/${dir}`)) {
        if (!f.endsWith(".html") || BARE.has(f)) continue;
        pagesWalked++;
        const p = `/${dir}/${f.slice(0, -5)}`;
        if (!known.has(p)) hard.push(`${p} exists on disk but is not registered in site-manifest.json`);
      }
    }
    if (pagesWalked < 30)
      hard.push(
        `registry invariant 8c walked only ${pagesWalked} garage/lwe pages (39 in src/pages on 2026-10-17); point the walk at the tree the pages live in`,
      );
    manifestChecked = surfaces.length;
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e);
    hard.push(`site-manifest check could not run: ${msg}`);
  }

  // 9 — zero font bytes (hard), no overshoot curves (hard), Luna taste tripwires (warn).
  let tasteScanned = 0;
  const tasteOk: string[] = [];
  try {
    const activeText = (rel: string): boolean => rel === "_headers" || /\.(?:[cm]?[jt]sx?|css|html?|xhtml|xml|svg)$/i.test(rel);
    const programFiles = async (root: string): Promise<string[]> =>
      (await readdir(root, { recursive: true })).filter((rel) => /\.(?:[cm]?[jt]sx?)$/i.test(rel) && !inTestsDir(rel)).map((rel) => `${root}/${rel}`);
    const served = [
      ...(await servedFiles(activeText)),
      ...(await shellFiles()),
      ...(await programFiles("src/worker")),
      ...(await programFiles("cal/src")),
      ...(await programFiles("serendipity")),
    ];
    const isDemo = (p: string) => /^(?:public|src\/pages|src\/client)\/(?:garage|lwe)\//.test(p);
    const blank = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "));

    const servedTexts = await readAll(served);
    for (const [i, f] of served.entries()) {
      const raw = servedTexts[i];
      if (raw === null) continue;
      const src = blank(raw);
      let lines: string[] | null = null;
      const lineAt = (off: number) => (lines ??= raw.split("\n"))[src.slice(0, off).split("\n").length - 1] || "";
      const okOn = (off: number) => {
        const m = /taste-ok:\s*([^*/]+)/.exec(lineAt(off));
        if (!m) return false;
        tasteOk.push(`${f}: ${m[1].trim()}`);
        return true;
      };
      tasteScanned++;

      if (/@font-face\s*\{[^}]*url\(/i.test(src))
        hard.push(
          `${f}: @font-face with url() — the site ships 0 font bytes (local() reference rules belong in design/tokens/fonts.css, never in a served file)`,
        );
      if (/@import[^;]*(font|typekit)/i.test(src)) hard.push(`${f}: @import of a font stylesheet — the site ships 0 font bytes`);
      if (/as\s*=\s*"?font"?/i.test(src)) hard.push(`${f}: rel=preload as=font — the site ships 0 font bytes`);
      for (const host of ["fonts.googleapis.com", "fonts.gstatic.com", "use.typekit.net", "fonts.bunny.net"]) {
        if (src.includes(host)) hard.push(`${f}: references ${host} — the site ships 0 font bytes`);
      }

      for (const m of src.matchAll(/cubic-bezier\(\s*([-\d.]+)\s*,\s*([-\d.]+)\s*,\s*([-\d.]+)\s*,\s*([-\d.]+)\s*\)/g)) {
        const [y1, y2] = [Number(m[2]), Number(m[4])];
        if (y1 < 0 || y1 > 1 || y2 < 0 || y2 > 1) hard.push(`${f}: ${m[0]} overshoots — springy easing reads as a different era`);
      }
      if (isDemo(f)) continue;

      for (const m of src.matchAll(/cubic-bezier\([^)]*\)/g)) {
        const v = m[0].replace(/\s+/g, "");
        if (!["cubic-bezier(.4,0,1,1)", "cubic-bezier(0,0,.2,1)"].includes(v) && !okOn(m.index))
          warn.push(`${f}: ${m[0]} is not one of the two window-morph curves — taste review`);
      }
      for (const m of src.matchAll(/border-radius:\s*([^;}"']+)/g)) {
        if (m[1].includes("/")) continue;
        for (const px of m[1].matchAll(/([\d.]+)px/g)) {
          if (Number(px[1]) > 8 && !okOn(m.index)) warn.push(`${f}: border-radius ${m[1].trim()} exceeds --radius-window (8px) — taste review`);
        }
      }
      for (const m of src.matchAll(/box-shadow:\s*([^;}"']+)/g)) {
        if (/\binset\b/.test(m[1])) continue;
        for (const px of m[1].matchAll(/-?[\d.]+(?:px)?\s+-?[\d.]+(?:px)?\s+([\d.]+)px/g)) {
          if (Number(px[1]) > 12 && !okOn(m.index)) warn.push(`${f}: box-shadow blur ${px[1]}px reads as a modern elevation shadow — taste review`);
        }
      }
      const sb = /scroll-behavior:\s*smooth/.exec(src);
      if (sb && !okOn(sb.index)) warn.push(`${f}: scroll-behavior: smooth — XP scrolled instantly`);
    }
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e);
    warn.push(`taste tripwire could not run: ${msg}`);
  }

  // 10 (hard) — no git conflict markers in anything the site serves.
  let conflictScanned = 0;
  try {
    const collect = async (dir: string, match: RegExp, skip = /^$/, out: string[] = []): Promise<string[]> => {
      for (const e of await readdir(dir, { withFileTypes: true })) {
        const p = `${dir}/${e.name}`;
        if (e.isDirectory()) {
          if (!skip.test(e.name)) await collect(p, match, skip, out);
        } else if (match.test(e.name)) out.push(p);
      }
      return out;
    };
    const flat = async (dir: string, match: RegExp): Promise<string[]> =>
      (await readdir(dir, { withFileTypes: true })).filter((e) => e.isFile() && match.test(e.name)).map((e) => `${dir}/${e.name}`);
    const files = [
      ...(await collect("src/pages", /\.html$/, /^(i|images|og|cars|node_modules)$/)),
      ...(await shellFiles()),
      ...(await collect("src/worker", /\.ts$/, /^tests$/)),
      ...(await flat("cal/src", /\.ts$/)),
      ...(await flat("serendipity", /\.ts$/)),
    ];
    for (const root of ["src/pages/", "src/worker/", "cal/src/", "serendipity/"]) {
      if (!files.some((f) => f.startsWith(root)))
        hard.push(`conflict-marker check found no files under ${root}: its walk no longer matches what that root holds`);
    }
    const MARKER = /^(<{7} |={7}$|>{7} )/;
    const conflictTexts = await readAll(files);
    for (const [i0, f] of files.entries()) {
      const src = conflictTexts[i0];
      if (src === null) continue;
      conflictScanned++;
      if (!src.includes("<<<<<<< ") && !src.includes("=======") && !src.includes(">>>>>>> ")) continue;
      const lines = src.split("\n");
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i].replace(/\r$/, "");
        if (MARKER.test(line)) hard.push(`${f}:${i + 1}: git conflict marker in a served file — ${line.slice(0, 60)}`);
      }
    }
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e);
    hard.push(`conflict-marker check could not run: ${msg}`);
  }

  if (warn.length) console.warn("build: invariant WARNINGS (deploy continues):\n  - " + warn.join("\n  - "));
  if (hard.length) throw new Error("build: invariant tripwires FAILED, deploy blocked:\n  - " + hard.join("\n  - "));
  if (!servedPlan) throw new Error("build: the served tree was never planned");
  console.log(
    `invariants ok: ${servedPlan.files.size} staged paths collision-free, ${routeKeys.length + prefixProbes.length} routes mirrored (${prefixProbes.length} prefix), CSP style-src, blink-fix, generator, geometry (${floorCount} taskbar floors agree), ${skillsChecked} skill digest${skillsChecked === 1 ? "" : "s"}, ${manifestChecked} surfaces registered (${pagesWalked} pages walked), ${tasteScanned} files taste-scanned${tasteOk.length ? ` (${tasteOk.length} taste-ok: ${tasteOk.join("; ")})` : ""}, ${conflictScanned} files conflict-free${warn.length ? " (with warnings above)" : ""}`,
  );
  return servedPlan;
}
