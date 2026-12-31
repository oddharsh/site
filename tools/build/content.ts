// content.ts — Markdown twins (1g), Explorer chrome (1g2), llms-full.txt (1g3),
// RSS feeds (1h), and schema.org Article JSON-LD injection (1g4).
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile } from "node:fs/promises";
import { renderLlmsFull, WRITING_HEADING } from "../../src/worker/lib/llms-full.ts";
import { PLACES, addressBar, taskPane } from "../../src/worker/lib/explorer.ts";
import { buildFeeds, FEEDS, sitemapDates } from "../gen-feeds.ts";
import { INDEXED_SECTIONS, readManifest as readTwinManifest, twinPath } from "../gen-md-twins.ts";
import { asList, asRecord, asText } from "../../src/worker/lib/parse.ts";
import { articleLd, articleLdScript, injectArticleLd } from "../lib/article-ld.ts";
import { NON_BLOCKING_PAGES } from "../lib/critical-css.ts";
import { objectNameOf } from "../lib/object-name.ts";
import { pauseBelowFirstScreen } from "../lib/parser-pause.ts";
import { parseSurfaces, SITE_MANIFEST } from "../lib/site-surfaces.ts";
import { foldLongProse } from "../lib/prose-fold.ts";
import { paneOffersTwin } from "../lib/twin-links.ts";
import type { BuildIO } from "./context.ts";

type DressPage = (html: string, rel: string) => { html: string; addedLink: boolean; addedChrome: boolean };

/** Writes the generated Markdown twins and section llms.txt files into .build/public/. */
export async function stageMarkdownTwins(
  out: string,
  files: Map<string, string>,
  skipped: readonly string[],
  generated: readonly string[],
  io: BuildIO,
): Promise<void> {
  await Promise.all(
    [...files].map(async ([rel, body]) => {
      const dest = `${out}/public${rel}`;
      await mkdir(dest.slice(0, dest.lastIndexOf("/")), { recursive: true });
      await io.write(dest, body);
    }),
  );
  const twins = [...files.keys()].filter((k) => k.endsWith(".md")).length;
  const indexes = [...files.keys()].filter((k) => k.endsWith("llms.txt")).length;
  if (twins < 30) throw new Error(`md twins: generated only ${twins} twins (expected 30+) — did site-manifest.json or the page shape change?`);
  if (!generated.length) throw new Error("md twins: no twin came from the generated tier — did the twin step move back above the deploy-time page renders?");
  console.log(
    `md twins: ${twins} pages + ${indexes} section indexes staged (${generated.length} from generated HTML: ${generated.join(", ")}; ${skipped.length} Worker-rendered surfaces carry no prose source)`,
  );
}

/** Step 1g2: injects Explorer chrome + Markdown alternate links and updates lib/twins.ts. */
export async function installExplorerChrome(out: string, twinFiles: Map<string, string>, io: BuildIO, renderTwinRow: (twin: string) => string): Promise<void> {
  const surfaces = parseSurfaces(JSON.parse(await readFile(SITE_MANIFEST, "utf8")));
  const pinned = surfaces
    .filter((s) => s.flags.taskbar)
    .map((s) => s.path)
    .sort();
  const declared = PLACES.map((p) => p.path).sort();
  if (pinned.join(",") !== declared.join(",")) {
    throw new Error(
      `explorer: lib/explorer.js PLACES disagrees with site-manifest.json taskbar surfaces\n  manifest: ${pinned.join(" ")}\n  explorer: ${declared.join(" ")}`,
    );
  }

  const twinPaths = [...twinFiles.keys()]
    .filter((rel) => rel.endsWith(".md"))
    .map((rel) => (rel === "/index.md" ? "/" : rel.slice(0, -3)))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  {
    const target = `${out}/src/worker/lib/twins.ts`;
    const source = await readFile(target, "utf8");
    const marker = /^export const TWIN_PATHS = .*; \/\/ build:twins$/m;
    if (!marker.test(source)) throw new Error("explorer: build:twins marker missing from lib/twins.js");
    await io.write(target, source.replace(marker, `export const TWIN_PATHS = ${JSON.stringify(twinPaths)}; // build:twins`));
  }

  const pages = (await readdir(`${out}/public`, { recursive: true }))
    .filter((f) => f.endsWith(".html") && !f.endsWith(".src.html") && !/^(i|images|og|cars|a)\//.test(f))
    .filter((f) => f !== "index.html");

  const dressPage: DressPage = (html, rel) => {
    const route = "/" + rel.replace(/(?:^|\/)index\.html$/, "").replace(/\.html$/, "");
    const normalized = route === "/" ? "/" : route.replace(/\/+$/, "");
    const twin = twinPaths.includes(normalized) ? (normalized === "/" ? "/index.md" : `${normalized}.md`) : null;

    const details: Array<{ term: string; value: string }> = [];
    if (rel.endsWith("/index.html") || !rel.includes("/")) {
      const shelf = /<ul\b[^>]*class="[^"]*\bshelf\b[^"]*"[\s\S]*?<\/ul>/.exec(html);
      const items = shelf ? (shelf[0].match(/<li\b/g) || []).length : 0;
      if (items) details.push({ term: "Contains", value: `${items} experiments` });
    }

    const options = {
      path: normalized,
      name: objectNameOf(html),
      tasks: twin ? [{ href: twin, label: "Read this as Markdown" }] : [],
      details,
    };

    let resultHtml = html;
    let addedLink = false;
    if (twin && !/rel="alternate"[^>]*text\/markdown/.test(resultHtml)) {
      const tag = `<link rel="alternate" type="text/markdown" title="markdown source" href="${twin}">`;
      const before = resultHtml;
      resultHtml = /<link rel="canonical"[^>]*>/i.test(resultHtml)
        ? resultHtml.replace(/(<link rel="canonical"[^>]*>)/i, `$1\n${tag}`)
        : resultHtml.replace(/<\/head>/i, `${tag}\n</head>`);
      if (resultHtml === before) throw new Error(`explorer: ${rel} has a twin but no <link rel=canonical> and no </head> to anchor the alternate link to`);
      addedLink = true;
    }

    let addedChrome = false;
    if (!resultHtml.includes('class="axp-tasks"')) {
      const contentOpen = /<(?:main|div)\b[^>]*? class="content(?: [^"]*)?"[^>]*>/.exec(resultHtml);
      if (contentOpen) {
        resultHtml = resultHtml.slice(0, contentOpen.index) + String(addressBar(options)) + String(taskPane(options)) + resultHtml.slice(contentOpen.index);
        addedChrome = true;
      }
    } else if (twin && paneOffersTwin(resultHtml, twin) === false) {
      const group = /<section class="axp-group"><h2>Object tasks<\/h2><ul>/.exec(resultHtml);
      if (!group) throw new Error(`explorer: ${rel} has a pane with no "Object tasks" group to add its Markdown twin to`);
      const at = group.index + group[0].length;
      resultHtml = resultHtml.slice(0, at) + renderTwinRow(twin) + resultHtml.slice(at);
    }
    resultHtml = foldLongProse(resultHtml);
    resultHtml = pauseBelowFirstScreen(resultHtml, { afterFirstFold: NON_BLOCKING_PAGES.includes(rel) });
    return { html: resultHtml, addedLink, addedChrome };
  };

  const outcomes = await Promise.all(
    pages.map(async (rel) => {
      const file = `${out}/public/${rel}`;
      const html = await readFile(file, "utf8");
      const hasChrome = html.includes('class="axp-tasks"');
      const windowed = /<(?:main|div)\b[^>]*? class="content(?: [^"]*)?"[^>]*>/.test(html) && /<div class="window"/.test(html);
      if (!hasChrome && !windowed) return null;
      const result = dressPage(html, rel);
      await io.write(file, result.html);
      return result;
    }),
  );
  const dressed = outcomes.filter((result) => result?.addedChrome).length;
  const linked = outcomes.filter((result) => result?.addedLink).length;

  if (dressed < 30) throw new Error(`explorer: dressed only ${dressed} staged pages (expected 30+) — did the .window/.content shape change?`);
  if (linked < 30) throw new Error(`explorer: linked only ${linked} pages to a Markdown twin (expected 30+) — is the canonical link still in <head>?`);
  console.log(
    `explorer chrome: address bar + task pane on ${dressed} staged pages; ${linked} advertise a Markdown twin; ${twinPaths.length} twin paths handed to the Worker`,
  );
}

/** Step 1g3: builds /llms-full.txt from the map, writing posts, and staged twins. */
export async function generateLlmsFull(
  out: string,
  twinFiles: Map<string, string>,
  twinHeadStart: (body: string | Buffer) => void,
  io: BuildIO,
): Promise<void> {
  const map = await readFile(`${out}/public/llms.txt`, "utf8");
  const postsFile = `${out}/public/writing/posts.json`;
  const posts = asList(JSON.parse(await readFile(postsFile, "utf8"))).map((item, i) => {
    const post = asRecord(item);
    const field = (key: string): string => {
      const value = asText(post?.[key]);
      if (value === null) throw new Error(`${postsFile}: [${i}].${key} must be a non-empty string, got ${JSON.stringify(post?.[key])}`);
      return value;
    };
    return { title: field("title"), date: field("date"), slug: field("slug") };
  });
  const writing = await Promise.all(
    posts.map(async (p) => ({
      title: p.title,
      date: p.date,
      path: `/writing/${p.slug}.txt`,
      body: await readFile(`${out}/public/writing/${p.slug}.txt`, "utf8"),
    })),
  );
  if (!writing.length) throw new Error("llms-full: posts.json staged no writing posts");

  const manifest = readTwinManifest(".");
  const sections: Array<{ heading: string; docs: Array<{ title: string; date?: string; path: string; body: string }> }> = [
    { heading: WRITING_HEADING, docs: writing },
  ];
  const counts: string[] = [];
  for (const section of INDEXED_SECTIONS) {
    const own = manifest.surfaces.filter((s) => s.section === section);
    const head = own.find((s) => s.kind === "section") || own[0];
    const docs = [head, ...own.filter((s) => s !== head)].flatMap((s) => {
      const body = twinFiles.get(twinPath(s.path));
      return body ? [{ title: s.title, path: twinPath(s.path), body }] : [];
    });
    if (docs.length < 10) throw new Error(`llms-full: only ${docs.length} ${section} twins to inline (expected 10+) — did step 1g stop writing them?`);
    sections.push({ heading: `${head.title}: full text`, docs });
    counts.push(`${docs.length} ${section}`);
  }

  const body = renderLlmsFull(map, sections);
  await io.write(`${out}/public/llms-full.txt`, body);
  twinHeadStart(body);
  console.log(`llms-full: ${writing.length} writing posts + ${counts.join(" + ")} explainers, ${Buffer.byteLength(body)} bytes`);
}

/** Step 1h: builds and stages the RSS feeds. */
export async function generateFeeds(out: string, io: BuildIO): Promise<void> {
  const feeds = buildFeeds(".");
  if (feeds.size !== FEEDS.length) {
    throw new Error(`feeds: generated ${feeds.size} of ${FEEDS.length} declared feeds`);
  }
  let items = 0;
  for (const [route, body] of feeds) {
    const count = (body.match(/<item>/g) || []).length;
    if (!count) throw new Error(`feeds: ${route} has no items — did the manifest sections or sitemap lastmod dates change shape?`);
    items += count;
    const dest = `${out}/public${route}`;
    await mkdir(dest.slice(0, dest.lastIndexOf("/")), { recursive: true });
    await io.write(dest, body);
  }
  console.log(`feeds: ${feeds.size} RSS feeds, ${items} items total`);
}

/** Step 1g4: injects schema.org Article JSON-LD on every staged Garage and LWE page. */
export async function injectArticleLdAll(out: string, io: BuildIO): Promise<void> {
  const [sitemapXml, manifestRaw] = await Promise.all([readFile("public/sitemap.xml", "utf8"), readFile(SITE_MANIFEST, "utf8")]);
  const dates = sitemapDates(sitemapXml);
  const surfaces = parseSurfaces(JSON.parse(manifestRaw));
  const articles = surfaces.filter((s) => s.kind === "content" && /^\/(garage|lwe)\//.test(s.path));
  const results = await Promise.all(
    articles.map(async (surface) => {
      const file = `${out}/public${surface.path}.html`;
      if (!existsSync(file)) return false;
      const html = await readFile(file, "utf8");
      const ld = articleLd({ path: surface.path, section: surface.section, html, date: dates.get(surface.path) });
      const next = injectArticleLd(html, articleLdScript(ld));
      if (next !== html) {
        await io.write(file, next);
        return true;
      }
      return false;
    }),
  );
  const written = results.filter(Boolean).length;
  if (written < 30) throw new Error(`article-ld: only ${written} of ${articles.length} Garage/LWE pages got an Article; expected 30 or more`);
  console.log(`article-ld: ${written} of ${articles.length} Garage/LWE pages carry a schema.org Article`);
}
