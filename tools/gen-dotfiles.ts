#!/usr/bin/env bun
// gen-dotfiles.ts — project public/dotfiles/macos.sh out of the option data
// the /dotfiles page carries inline, with every option ticked.
//
//   bun run gen:dotfiles
//
// The page is the source: its <script type="application/json" id="dotfiles-data">
// block is what the checklist renders from, and the committed .sh is the same
// data through the same renderer (src/client/dotfiles.ts) so the curl-able copy
// cannot say something the page does not. contract-dotfiles-script-matches-the-
// page.test.ts deep-equals the two, which is what stands in for a derivation
// entry: a test over one artifact is stronger than a digest over its inputs.

import { readFileSync, writeFileSync } from "node:fs";
import type { Data, Option, Write } from "../src/client/dotfiles.ts";
import { renderScript } from "../src/client/dotfiles.ts";

export const PAGE = "src/pages/dotfiles/index.html";
export const SCRIPT = "public/dotfiles/macos.sh";

const BLOCK = /<script\b[^>]*\bid="dotfiles-data"[^>]*>([\s\S]*?)<\/script>/i;

// The data block is hand-written JSON in the page, so each field the renderer
// reads is checked here, at build time, where a mistake costs no visitor bytes:
// pageData() runs on every gen:dotfiles and in contract-dotfiles-script-matches-
// the-page.test.ts. The page itself checks only that there is a list. The
// checks compare a value with its own conversion (`v === String(v)`) because
// this file may not use `typeof`; for JSON values the two agree.
function bad(at: string, value: unknown): never {
  throw new Error(`dotfiles-data: ${at} is ${JSON.stringify(value)}`);
}
const text = (value: unknown, at: string): string => (value === String(value) ? value : bad(at, value));
const record = (value: unknown, at: string): { [k: string]: unknown } =>
  value instanceof Object && !Array.isArray(value) ? Object.fromEntries(Object.entries(value)) : bad(at, value);
const texts = (value: unknown, at: string): string[] => (Array.isArray(value) ? value.map((v, i) => text(v, `${at}[${i}]`)) : bad(at, value));
const WRITE_TYPES = ["int", "float", "bool", "string"] as const;

function parseWrite(value: unknown, at: string): Write {
  const v = record(value, at);
  const type = WRITE_TYPES.find((t) => t === v.type) ?? bad(`${at}.type`, v.type);
  const raw = v.value;
  const val = raw === String(raw) || raw === Number(raw) || raw === true || raw === false ? raw : bad(`${at}.value`, raw);
  const write: Write = { domain: text(v.domain, `${at}.domain`), key: text(v.key, `${at}.key`), type, value: val };
  if (v.host === "current") write.host = "current";
  else if (v.host !== undefined) bad(`${at}.host`, v.host);
  return write;
}

function parseOption(value: unknown, at: string): Option {
  const v = record(value, at);
  const option: Option = {
    id: text(v.id, `${at}.id`),
    group: text(v.group, `${at}.group`),
    label: text(v.label, `${at}.label`),
    restart: texts(v.restart, `${at}.restart`),
  };
  if (v.note !== undefined) option.note = text(v.note, `${at}.note`);
  if (v.was !== undefined) option.was = text(v.was, `${at}.was`);
  if (v.app !== undefined) option.app = text(v.app, `${at}.app`);
  if (v.raw !== undefined) option.raw = texts(v.raw, `${at}.raw`);
  if (v.writes !== undefined) {
    const writes = Array.isArray(v.writes) ? v.writes : bad(`${at}.writes`, v.writes);
    option.writes = writes.map((w, i) => parseWrite(w, `${at}.writes[${i}]`));
  }
  if (v.sudo !== undefined) option.sudo = v.sudo === true ? true : v.sudo === false ? false : bad(`${at}.sudo`, v.sudo);
  if (v.fullDiskAccess !== undefined)
    option.fullDiskAccess = v.fullDiskAccess === true ? true : v.fullDiskAccess === false ? false : bad(`${at}.fullDiskAccess`, v.fullDiskAccess);
  return option;
}

/** Every field of the page's data block, or an Error naming the first bad one. */
export function parsePageData(json: string): Data {
  const options = record(JSON.parse(json), "the block").options;
  if (!Array.isArray(options)) throw new Error("dotfiles-data: no options array");
  return { options: options.map((o, i) => parseOption(o, `options[${i}]`)) };
}

/** The data block out of the page source. Exported so the test reads it the same way. */
export function pageData(html = readFileSync(PAGE, "utf8")) {
  const m = html.match(BLOCK);
  if (!m) throw new Error(`${PAGE}: no dotfiles-data block`);
  return parsePageData(m[1]);
}

export function projectScript(html?: string) {
  return renderScript(pageData(html));
}

if (import.meta.main) {
  const out = projectScript();
  writeFileSync(SCRIPT, out);
  console.log(`${SCRIPT}: ${out.split("\n").length} lines, ${pageData().options.length} options`);
}
