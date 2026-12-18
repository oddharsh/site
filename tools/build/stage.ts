// stage.ts — build directory reset, Worker tree staging, WASM head starts,
// SVG comment stripping, and client-edge CSS mirroring (step 1 & 1b).
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { cp, mkdir, readdir, readFile, rename, rm } from "node:fs/promises";
import { resolve, sep } from "node:path";
import { cloneTree } from "../lib/clone-tree.ts";
import { clientEdgeDecl, clientEdgeMirror, GEOMETRY_MIRROR } from "./context.ts";
import type { BuildIO } from "./context.ts";

const BUILD_TRASH = "node_modules/.cache/aadhar-build-trash";

/** Moves any prior .build/ aside for background deletion and prepares a fresh directory. */
export async function cleanBuildDir(out: string): Promise<{ sweep: Promise<void> }> {
  for (const dead of ["public/ad"]) {
    await rm(dead, { recursive: true, force: true });
  }
  let sweep: Promise<void> = Promise.resolve();
  if (existsSync(out)) {
    try {
      await mkdir(BUILD_TRASH, { recursive: true });
      await rename(out, `${BUILD_TRASH}/${process.pid}-${Date.now()}`);
      sweep = new Promise((done) => {
        const child = spawn("rm", ["-rf", BUILD_TRASH], { stdio: ["ignore", "ignore", "inherit"] });
        child.once("error", (e) => {
          console.warn(`clean: could not sweep ${BUILD_TRASH}: ${e.message}`);
          done();
        });
        child.once("exit", (code) => {
          if (code) console.warn(`clean: rm -rf ${BUILD_TRASH} exited ${code}`);
          done();
        });
      });
    } catch {
      await rm(out, { recursive: true, force: true });
    }
  }
  await mkdir(out, { recursive: true });
  return { sweep };
}

/** Stages the Worker, cal, and serendipity module trees into .build/. */
export async function stageWorkerTrees(out: string): Promise<void> {
  await Promise.all([
    cloneTree(resolve("src/worker"), resolve(`${out}/src/worker`)).then(async (cloned) => {
      if (!cloned) await cp("src/worker", `${out}/src/worker`, { recursive: true });
      const staged = await readdir(`${out}/src/worker`, { recursive: true, withFileTypes: true });
      await Promise.all(
        staged.filter((e) => e.isDirectory() && e.name === "tests").map((e) => rm(`${e.parentPath}/${e.name}`, { recursive: true, force: true })),
      );
    }),
    cloneTree(resolve("cal/src"), resolve(`${out}/cal/src`)).then(async (cloned) => {
      if (!cloned) await cp("cal/src", `${out}/cal/src`, { recursive: true });
    }),
    cp("serendipity", `${out}/serendipity`, {
      recursive: true,
      filter: (source) => !source.includes(`${sep}migrations`) && (!/\.\w+$/.test(source) || source.endsWith(".ts")),
    }),
  ]);
}

/** Kicks off brotli q11 compression early for large static WASM binaries. */
export async function warmWasmTwins(out: string, twinHeadStart: (body: string | Buffer) => void): Promise<void> {
  const rels = (await readdir(`${out}/public`, { recursive: true })).filter((r) => /^(?:garage|lwe|pixel-peeper|access|dotfiles|friends)\/.+\.wasm$/.test(r));
  for (const rel of rels) {
    readFile(`${out}/public/${rel}`).then(twinHeadStart, () => {});
  }
}

/** Strips generator banners from icons/section-icons and minifies bimi.svg. */
export async function stripStagedSvgs(out: string, io: BuildIO): Promise<void> {
  const svgs = ["icons.svg", ...(await readdir(`${out}/public/section-icons`)).map((f) => `section-icons/${f}`)].filter((rel) => rel.endsWith(".svg"));
  const results = await Promise.all(
    svgs.map(async (rel) => {
      const path = `${out}/public/${rel}`;
      const src = await readFile(path, "utf8");
      const trimmed = src.replace(/^(<svg\b[^>]*>)<!--[\s\S]*?-->/, "$1");
      if (trimmed !== src) {
        await io.write(path, trimmed);
        return src.length - trimmed.length;
      }
      return 0;
    }),
  );
  const stripped = results.reduce((sum, n) => sum + n, 0);
  console.log(`svg: generator comments stripped from ${svgs.length} files, ${stripped} bytes raw`);

  const bimi = `${out}/public/bimi.svg`;
  const bimiSrc = await readFile(bimi, "utf8");
  let bimiOut = bimiSrc;
  for (let prev = ""; prev !== bimiOut;) {
    prev = bimiOut;
    bimiOut = bimiOut.replace(/<!--[\s\S]*?-->/g, "");
  }
  if (bimiOut.includes("<!--")) throw new Error("bimi.svg: an unterminated <!-- survived the comment strip");
  bimiOut = bimiOut.replace(/>\s+</g, "><").trim();
  if (!bimiOut.includes('baseProfile="tiny-ps"') || !bimiOut.includes("<title>")) {
    throw new Error("bimi.svg: minified copy lost the Tiny-PS profile or its <title>, which BIMI validators require");
  }
  await io.write(bimi, bimiOut);
  console.log(`svg: bimi.svg ${bimiSrc.length} -> ${bimiOut.length} bytes raw`);
}

/** Step 1b: mirrors the luna.css client-edge rule into every staged file carrying a geometry mirror. */
export async function mirrorClientEdge(out: string, io: BuildIO): Promise<void> {
  const decl = clientEdgeDecl(await readFile("src/styles/luna.css", "utf8"));
  if (!decl) throw new Error("client edge: luna.css has no client-edge declaration");

  const targets = (await readdir(`${out}/public`, { recursive: true }))
    .filter((f) => /\.(html|js)$/.test(f) && !/\.src\.|^(i|images|og|cars)\//.test(f))
    .map((f) => `${out}/public/${f}`)
    .concat(
      (await readdir(`${out}/src/worker`, { recursive: true })).filter((f) => f.endsWith(".js") || f.endsWith(".ts")).map((f) => `${out}/src/worker/${f}`),
    )
    .concat([`${out}/cal/src/templates.ts`, `${out}/serendipity/serendipity.ts`]);

  const outcomes = await Promise.all(
    targets.map(async (f) => {
      let src: string;
      try {
        src = await readFile(f, "utf8");
      } catch {
        return null;
      }
      if (!GEOMETRY_MIRROR.test(src)) return false;
      const next = clientEdgeMirror(src, decl);
      if (!next) throw new Error(`client edge: ${f} matched the geometry mirror but the injection did not fire`);
      await io.write(f, next);
      return true;
    }),
  );
  const mirrored = outcomes.filter((outcome) => outcome === true).length;
  const skipped = outcomes.filter((outcome) => outcome === false).length;
  if (outcomes[targets.indexOf(`${out}/public/index.html`)] !== true)
    throw new Error(
      `client edge: the homepage was not mirrored (${mirrored} files were); did the geometry-mirror shape change in src/pages/index.html or luna.css?`,
    );
  console.log(`client edge: mirrored into ${mirrored} staged pages from luna.css (${skipped} files carry no window geometry)`);
}
