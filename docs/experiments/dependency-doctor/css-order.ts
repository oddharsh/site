// Bespoke CSS passes that reorder text a minifier leaves in authored order, so
// Brotli finds longer repeats. They read minified CSS (Lightning's output).
//
// Selector lists: `.b,.a{}` and `.a,.b{}` match the same elements with the same
// specificity, so sorting a list never changes the cascade.
//
// Declarations: order matters only between declarations that set a common
// longhand (`margin` then `margin-top`, `font` then `line-height`). A block is
// sorted only when no two of its declarations share a family below; otherwise
// it keeps its order. The family table is the claim a browser check has to back.

type Pass = { selectors: boolean; declarations: boolean };

// Shorthands whose longhands sit outside their own first name segment.
const EXTRA_FAMILIES: Record<string, readonly string[]> = {
  font: ["line-height"],
  inset: ["top", "right", "bottom", "left"],
  top: ["inset"],
  right: ["inset"],
  bottom: ["inset"],
  left: ["inset"],
  "line-height": ["font"],
  "place-content": ["align", "justify"],
  "place-items": ["align", "justify"],
  "place-self": ["align", "justify"],
  gap: ["row", "column", "grid"],
  "row-gap": ["gap"],
  "column-gap": ["gap"],
  columns: ["column"],
  "white-space": ["text"],
  "text-wrap": ["white"],
  all: ["*"],
};

const familiesOf = (property: string): Set<string> => {
  if (property.startsWith("--")) return new Set([property]);
  const bare = property.replace(/^-(webkit|moz|ms|o)-/, "");
  const head = bare.split("-")[0];
  return new Set([head, bare, ...(EXTRA_FAMILIES[bare] ?? []), ...(EXTRA_FAMILIES[head] ?? [])]);
};

const interact = (a: string, b: string): boolean => {
  const fa = familiesOf(a);
  const fb = familiesOf(b);
  if (fa.has("*") || fb.has("*")) return true;
  for (const family of fa) if (fb.has(family)) return true;
  return false;
};

// Split at depth-0 occurrences of `separator`, outside strings and parentheses.
const splitTop = (text: string, separator: string): string[] => {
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
    else if (char === "(" || char === "[") depth++;
    else if (char === ")" || char === "]") depth--;
    else if (char === separator && depth === 0) {
      parts.push(text.slice(start, index));
      start = index + 1;
    }
  }
  parts.push(text.slice(start));
  return parts;
};

const sortDeclarations = (body: string): string => {
  const declarations = splitTop(body, ";").filter((part) => part !== "");
  const names = declarations.map((declaration) => declaration.slice(0, declaration.indexOf(":")).trim().toLowerCase());
  for (let i = 0; i < names.length; i++) for (let j = i + 1; j < names.length; j++) if (interact(names[i], names[j])) return body;
  return declarations.toSorted().join(";");
};

// Walk the stylesheet; at each `prelude{` decide whether the block holds
// declarations (a style rule) or more rules (an at-rule like @media).
export const reorder = (css: string, pass: Pass): string => {
  let out = "";
  let index = 0;
  const readBlock = (from: number): number => {
    // Returns the index of the matching `}` for the `{` at `from - 1`.
    let depth = 1;
    let quote = "";
    for (let cursor = from; cursor < css.length; cursor++) {
      const char = css[cursor];
      if (quote) {
        if (char === "\\") cursor++;
        else if (char === quote) quote = "";
      } else if (char === '"' || char === "'") quote = char;
      else if (char === "{") depth++;
      else if (char === "}" && --depth === 0) return cursor;
    }
    throw new Error("unbalanced braces");
  };
  const walk = (end: number) => {
    while (index < end) {
      const open = css.indexOf("{", index);
      if (open === -1 || open >= end) {
        out += css.slice(index, end);
        index = end;
        return;
      }
      const prelude = css.slice(index, open);
      const close = readBlock(open + 1);
      const statementEnd = prelude.lastIndexOf(";");
      // `@import x;` style statements before the prelude pass through.
      const head = statementEnd === -1 ? "" : prelude.slice(0, statementEnd + 1);
      const selector = prelude.slice(statementEnd + 1);
      out += head;
      const inner = css.slice(open + 1, close);
      if (selector.trimStart().startsWith("@") && /[{]/.test(inner)) {
        out += `${selector}{`;
        index = open + 1;
        walk(close);
        out += "}";
      } else if (selector.trimStart().startsWith("@") || /[{]/.test(inner)) {
        // keyframes, font-face, nested rules: leave as written
        out += css.slice(index + head.length, close + 1);
      } else {
        const list = pass.selectors ? splitTop(selector, ",").toSorted().join(",") : selector;
        out += `${list}{${pass.declarations ? sortDeclarations(inner) : inner}}`;
      }
      index = close + 1;
    }
  };
  walk(css.length);
  return out;
};
