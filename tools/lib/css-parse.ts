// The ONE CSS parser this repo checks against, and the one place the tolerated
// warning family is written down.
//
// Two callers with the same question ("does this stylesheet parse, and did the
// parser damage it") used to use two different engines: build.ts ran Lightning
// CSS over every served document, and check-page-contracts.ts ran esbuild's CSS
// loader over the Garage scaffold. That cost a 20MB Go binary for a single call,
// and it was worse than the size: THE TWO PARSERS DISAGREE IN BOTH DIRECTIONS.
// Measured 2026-08-14 on the same four inputs —
//
//   input                     esbuild        Lightning CSS
//   ".a{color:red}}"          warn=1         THROWS
//   ".a{color:red;"           warn=1         warn=0   (the spec allows recovery)
//   "@nonsense (x) {...}"     warn=0         warn=1
//   "::scroll-marker-group"   warn=0         warn=1   (the family below)
//
// esbuild is stricter about lexical sloppiness, Lightning is stricter about
// structure, and only Lightning knows the selectors this site deliberately
// ships. A page that passed the contract check could therefore fail the build,
// which is the wrong way round: the build is what decides whether bytes reach a
// visitor, so the build's parser is the one a pre-build check should agree with.
//
// Lightning CSS 1.33 does not know the CSS Overflow 5 carousel selectors
// (::scroll-marker, ::scroll-marker-group, ::scroll-button(), :target-current).
// /garage/horizon demos them on purpose, because being new is the page's subject,
// and minifying that page's inline CSS turned 13 advisory warnings into a hard
// deploy failure the first time step 7b ran over it.
//
// Verified against lightningcss 1.33.0: it warns and then emits the selector
// VERBATIM, so the output is correct and the warning is advice about a parser gap
// rather than a report of damage. Tolerating the family is therefore safe, and
// tolerating it blindly is not, so the pass-through is re-proven on every call:
// each warned selector must still appear in the output. A future Lightning that
// starts DROPPING what it cannot parse fails here instead of silently shipping a
// page with its demo stripped out.

import { readFileSync } from "node:fs";
import { Features, transform as transformCss } from "lightningcss";
import { minifyCss as shaveCss } from "spokeshave/shave";

// `@custom-media` (src/styles/custom-media.css) is resolved HERE, for every
// stylesheet, by the one engine that already parses them all. Two flags do it:
// `drafts.customMedia` lets the parser accept the at-rule, and `include`
// forces the transform, because with no `targets` Lightning preserves modern
// syntax rather than downleveling it, and a query no engine implements is
// exactly the one it would otherwise preserve verbatim. Nothing else is
// included, so oklch(), nesting and the rest still ship as authored.
//
// The definitions are APPENDED rather than prepended, which the spec allows
// (a definition applies stylesheet-wide, last one wins), so a parse error in
// the caller's CSS still reports the caller's line number. An unused
// definition emits nothing (measured on lightningcss 1.33.0), which is what
// lets this ride on every stylesheet for free; an undefined name throws
// `Custom media query --x is not defined`, and that is the failure wanted.
const CUSTOM_MEDIA = readFileSync(new URL("../../src/styles/custom-media.css", import.meta.url), "utf8");

export const UNKNOWN_SELECTOR = /'([^']+)' is not recognized as a valid pseudo-(?:element|class)/;

// An `animation` shorthand carrying a timeline (gotcha 82). CSS Animations 2
// allows `animation: x linear both scroll()`, and with no `targets` Lightning
// 1.33 folds `animation` + `animation-timeline` into exactly that. No engine
// parses it: Chrome 152 answers CSS.supports false, and Lightning's own compat
// table gives Safari 26 and Firefox 150 the longhand. The browser drops the
// whole declaration, so the demo sits on its keyframes' from-state with nothing
// in the console. Matched on the OUTPUT, because that is what ships, and on
// scroll()/view() or a bare dashed ident (a named timeline); var(--x) is not one.
const ANIMATION_DECL = /(?:^|[{;\s])animation\s*:\s*([^;{}]*)/g;
const carriesTimeline = (value: string) => value.split(/[\s,]+/).some((t) => /^(?:scroll|view)\(/.test(t) || /^--[\w-]+$/.test(t));

// Parse `sourceText`, throwing on anything Lightning reports that is not the
// tolerated family, and throwing again if a tolerated selector failed to survive.
// `minify` is the caller's business: the build wants minified bytes, a contract
// check only wants the verdict. Both want the same definition of "damaged".
export const parseCss = (filename: string, sourceText: string, { minify = false } = {}) => {
  const result = transformCss({
    filename,
    code: Buffer.from(sourceText + "\n" + CUSTOM_MEDIA),
    minify,
    drafts: { customMedia: true },
    include: Features.CustomMediaQueries,
  });
  const out = minify ? tightenCss(Buffer.from(result.code).toString()) : Buffer.from(result.code).toString();

  const fatal: string[] = [],
    tolerated: string[] = [];
  for (const w of result.warnings) {
    const m = UNKNOWN_SELECTOR.exec(w.message);
    if (m) tolerated.push(m[1]);
    else fatal.push(w.message);
  }
  // A block the caller never closed runs to end-of-input, which is now the
  // appended definitions, so they parse as at-rules NESTED in that block and
  // Lightning reports each one as unknown. Before the append that stylesheet
  // parsed clean (an implicit close at EOF is legal recovery), so the append
  // is what surfaces the bug; the message it surfaces it with is not, hence
  // the translation. Measured on 1.33.0 with `.c { d: 1 ` at EOF.
  if (fatal.some((f) => f === "Unknown at rule: @custom-media")) {
    throw new Error(
      `${filename}: a block is never closed (the stylesheet runs to end-of-input inside a rule), so the @custom-media definitions appended after it were read as nested at-rules; add the missing \`}\``,
    );
  }
  if (fatal.length) {
    throw new Error(`${filename}: Lightning CSS emitted warnings: ${fatal.join("; ")}`);
  }
  for (const [, value] of out.matchAll(ANIMATION_DECL)) {
    if (carriesTimeline(value)) {
      throw new Error(
        `${filename}: \`animation: ${value.trim()}\` puts a timeline in the shorthand, which no engine parses, so the browser drops the declaration (gotcha 82). Write animation-name/-timing-function/-fill-mode as longhands beside animation-timeline; Lightning CSS only folds a full shorthand`,
      );
    }
  }
  for (const selector of new Set(tolerated)) {
    if (!out.includes(selector)) {
      throw new Error(`${filename}: Lightning CSS dropped the selector it could not parse (${selector}); it must be preserved verbatim`);
    }
  }
  return out;
};

/** Minifies CSS with `shave` (WASM) using `src/styles/custom-media.css` and checks gotcha 82. */
export const minifyCss = (filename: string, sourceText: string): string => {
  let out: string;
  try {
    out = shaveCss(sourceText, { customMedia: CUSTOM_MEDIA });
  } catch (error) {
    throw new Error(`${filename}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
  for (const [, value] of out.matchAll(ANIMATION_DECL)) {
    if (carriesTimeline(value)) {
      throw new Error(
        `${filename}: \`animation: ${value.trim()}\` puts a timeline in the shorthand, which no engine parses, so the browser drops the declaration (gotcha 82). Write animation-name/-timing-function/-fill-mode as longhands beside animation-timeline; Lightning CSS only folds a full shorthand`,
      );
    }
  }
  return out;
};

// Spaces Lightning CSS prints inside declaration values that the CSS tokenizer
// does not need: beside `,` and `/` (delimiters), and after `)` or `%` (the next
// token starts fresh either way). Measured 2026-12-07 over the 141 inputs one
// uncached build minifies: -506 B of Brotli q11 (-0.17%), -8,698 B raw, and the
// same (at-rule, selector, property) census on every input; -801 B over the
// shipped .br twins, and no rendering change in Chromium, Firefox or WebKit
// (docs/experiments/dependency-doctor.md). Kept out:
//   - a space before `+` or `-`, which calc() requires;
//   - at-rule preludes, where `and`/`or` need their spaces;
//   - custom properties, whose raw text script can read back;
//   - strings and url().
// The pass only ever deletes spaces, and tightenCss checks that on every call.
const splitTopLevel = (text: string, separator: string): string[] => {
  const parts: string[] = [];
  let depth = 0;
  let quote = "";
  let start = 0;
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (quote) {
      if (char === "\\") index++;
      else if (char === quote) quote = "";
    } else if (char === '"' || char === "'") quote = char;
    else if (char === "(") depth++;
    else if (char === ")") depth--;
    else if (char === separator && depth === 0) {
      parts.push(text.slice(start, index));
      start = index + 1;
    }
  }
  parts.push(text.slice(start));
  return parts;
};

const tightenValue = (value: string): string => {
  let out = "";
  let quote = "";
  let url = false;
  for (let index = 0; index < value.length; index++) {
    const char = value[index];
    if (quote) {
      out += char;
      if (char === "\\") out += value[++index] ?? "";
      else if (char === quote) quote = "";
      continue;
    }
    if (url) {
      out += char;
      if (char === ")") url = false;
      continue;
    }
    if (char === '"' || char === "'") quote = char;
    else if (value.startsWith("url(", index)) url = true;
    if (char === " ") {
      const before = out.at(-1) ?? "";
      const after = value[index + 1] ?? "";
      if (before === "," || before === "/" || after === "," || after === "/") continue;
      if ((before === ")" || before === "%") && after !== "+" && after !== "-") continue;
    }
    out += char;
  }
  return out;
};

const tightenDeclarations = (block: string): string =>
  splitTopLevel(block, ";")
    .map((declaration) => {
      const colon = declaration.indexOf(":");
      if (colon === -1 || declaration.trimStart().startsWith("--")) return declaration;
      return declaration.slice(0, colon + 1) + tightenValue(declaration.slice(colon + 1));
    })
    .join(";");

// Rewrites every innermost `{...}` (a declaration block or a keyframe step) of
// minified CSS, skipping braces inside strings.
export const tightenCss = (css: string): string => {
  let out = "";
  let cursor = 0;
  let blockStart = -1;
  let quote = "";
  for (let index = 0; index < css.length; index++) {
    const char = css[index];
    if (quote) {
      if (char === "\\") index++;
      else if (char === quote) quote = "";
    } else if (char === '"' || char === "'") quote = char;
    else if (char === "{") blockStart = index + 1;
    else if (char === "}") {
      if (blockStart !== -1) {
        out += css.slice(cursor, blockStart) + tightenDeclarations(css.slice(blockStart, index));
        cursor = index;
      }
      blockStart = -1;
    }
  }
  out += css.slice(cursor);
  if (out.replaceAll(" ", "") !== css.replaceAll(" ", "")) throw new Error("tightenCss changed something other than spaces");
  return out;
};
