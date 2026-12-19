// dotfiles.js — the /dotfiles page: tick the macOS defaults you want, get the
// `defaults write` lines that set them, paste, restart what needs restarting.
//
// ONE renderer, two consumers. The browser calls renderScript() with whatever
// the visitor left ticked; tools/gen-dotfiles.ts imports this same module under
// bun and calls it with every option ticked to write public/dotfiles/macos.sh,
// the curl-able copy. The data lives in the page, in a
// <script type="application/json" id="dotfiles-data"> block, so the page needs
// no fetch and the generator reads the page rather than a second file. A
// contract test holds the committed .sh to the projection.
//
// Nothing here touches the DOM at import time. init() is exported and the page
// calls it from a two-line inline module, which is what lets a node-side tool
// import the renderer without a `typeof document` guard standing in for a
// contract.

type Write = { domain: string; key: string; type: "int" | "float" | "bool" | "string"; value: string | number | boolean; host?: "current" };
type Option = {
  id: string;
  group: string;
  label: string;
  note?: string;
  was?: string;
  restart: string[];
  writes?: Write[];
  raw?: string[];
  app?: string;
  sudo?: boolean;
  fullDiskAccess?: boolean;
};
type Data = { options: Option[] };

// What each `restart` token costs the visitor, and the line that pays it. The
// killall processes are deduped into one line at the end of the script; the
// ones that are not a process get a sentence, because a script cannot log you
// out on your behalf and should not try. `relaunch` names the option's `app`,
// since quitting someone's Terminal from inside it would end the script.
const KILLALL = new Set(["Dock", "Finder", "SystemUIServer", "ControlCenter"]);
const ACTIVATE = "/System/Library/PrivateFrameworks/SystemAdministration.framework/Resources/activateSettings -u";

// A value as `defaults write` spells it. Strings are single-quoted; a literal
// single quote inside one is the POSIX '\'' dance, which nothing in the data
// needs today and the quoting handles anyway.
function shellValue(write) {
  const v = write.value;
  switch (write.type) {
    case "bool":
      return `-bool ${v ? "true" : "false"}`;
    case "int":
      return `-int ${Number(v)}`;
    case "float":
      return `-float ${Number(v)}`;
    default:
      return `-string '${String(v).replace(/'/g, "'\\''")}'`;
  }
}

/** One `defaults write` line. */
export function writeLine(write) {
  const host = write.host === "current" ? "-currentHost " : "";
  return `defaults ${host}write ${write.domain} ${write.key} ${shellValue(write)}`;
}

/**
 * The whole script for a set of ticked option ids. `picked` omitted means all,
 * which is the committed macos.sh.
 *
 * */
export function renderScript(data: Data, picked: Set<string> | null = null) {
  const chosen = data.options.filter((o) => !picked || picked.has(o.id));
  const out = [
    "#!/usr/bin/env bash",
    "# macOS defaults from https://aadhar.sh/dotfiles",
    "# Generated from the checklist on that page. Each line below is one",
    "# `defaults write`; the tail restarts what has to restart to read it.",
    "set -euo pipefail",
    "",
  ];
  if (!chosen.length) {
    out.push("# nothing ticked, nothing to write", "");
    return out.join("\n");
  }
  // sudo rows ask for the password here, once, before anything is written: a
  // prompt cancelled halfway down would leave half a Mac configured.
  if (chosen.some((o) => o.sudo)) out.push("# The System rows run as root. Ask for the password now, before any write.", "sudo -v", "");

  let group: string | null = null;
  for (const o of chosen) {
    if (o.group !== group) {
      group = o.group;
      out.push(`# ── ${o.group} ${"─".repeat(Math.max(0, 60 - o.group.length))}`);
    }
    out.push(`# ${o.label}${o.was ? ` (factory: ${o.was})` : ""}`);
    if (o.note) out.push(`#   ${o.note}`);
    // Without Full Disk Access a write to com.apple.universalaccess fails, and
    // under `set -e` that would end the script at the first one. Each line
    // records the miss instead, and the tail says what to grant.
    const guard = o.fullDiskAccess ? " || no_fda=1" : "";
    for (const w of o.writes || []) out.push(writeLine(w) + guard);
    for (const r of o.raw || []) out.push(r + guard);
    out.push("");
  }
  const restarts = new Set(chosen.flatMap((o) => o.restart));
  const kills = [...KILLALL].filter((p) => restarts.has(p));
  out.push(`# ── apply ${"─".repeat(55)}`);
  if (kills.length) out.push(`killall ${kills.join(" ")} 2>/dev/null || true`);
  if (restarts.has("settings")) out.push(ACTIVATE);
  if (chosen.some((o) => o.fullDiskAccess)) {
    out.push(`[ -z "\${no_fda:-}" ] || echo 'skipped the accessibility rows: give Terminal Full Disk Access in Privacy & Security, then run this again'`);
  }
  if (restarts.has("login")) {
    const who = [...new Set(chosen.filter((o) => o.restart.includes("login")).map((o) => o.group.toLowerCase()))];
    out.push(`echo 'log out and back in for the rest: ${who.join(", ")}'`);
  }
  const apps = [...new Set(chosen.filter((o) => o.restart.includes("relaunch") && o.app).map((o) => o.app))];
  if (apps.length) out.push(`echo 'relaunch ${apps.join(", ")}'`);
  out.push("");
  return out.join("\n");
}

// The data block is hand-written JSON in the page, so each field the renderer
// reads is checked here, once, for the browser and the generator alike. The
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

/** Read the page's data block. Exported so the generator parses it the same way. */
export function parseData(json: string): Data {
  const options = record(JSON.parse(json), "the block").options;
  if (!Array.isArray(options)) throw new Error("dotfiles-data: no options array");
  return { options: options.map((o, i) => parseOption(o, `options[${i}]`)) };
}

// ── the page ────────────────────────────────────────────────────────────────

/** Build the checklist and wire the buttons. The page calls this once. */
export function init() {
  const block = document.getElementById("dotfiles-data");
  const list = document.getElementById("df-list");
  const out = document.getElementById("df-out");
  const count = document.getElementById("df-count");
  if (!block || !list || !(out instanceof HTMLTextAreaElement) || !count) return;
  const data = parseData(block.textContent || "");

  // Build the tree: a bold group row, then one checkbox row per option. The
  // whole thing is createElement + textContent, though every string is ours;
  // the habit is cheaper than the exception.

  let group: string | null = null;
  for (const o of data.options) {
    if (o.group !== group) {
      group = o.group;
      const g = document.createElement("div");
      g.className = "df-group";
      g.textContent = group;
      list.append(g);
    }
    const row = document.createElement("label");
    row.className = "df-row";
    const box = document.createElement("input");
    box.type = "checkbox";
    box.checked = true;
    box.dataset.id = o.id;
    const text = document.createElement("span");
    text.className = "df-label";
    text.textContent = o.label;
    row.append(box, text);
    if (o.was) {
      const was = document.createElement("span");
      was.className = "df-was";
      was.textContent = `factory: ${o.was}`;
      row.append(was);
    }
    if (o.note) row.title = o.note;
    list.append(row);
  }

  const boxes = () => [...list.querySelectorAll<HTMLInputElement>("input[type=checkbox]")];
  const picked = () =>
    new Set(
      boxes()
        .filter((b) => b.checked)
        .map((b) => b.dataset.id || ""),
    );
  const render = () => {
    const set = picked();
    out.value = renderScript(data, set);
    count.textContent = `${set.size} of ${data.options.length} ticked`;
  };
  list.addEventListener("change", render);
  document.getElementById("df-all")?.addEventListener("click", () => {
    boxes().forEach((b) => {
      b.checked = true;
    });
    render();
  });
  document.getElementById("df-none")?.addEventListener("click", () => {
    boxes().forEach((b) => {
      b.checked = false;
    });
    render();
  });
  const copy = document.getElementById("df-copy");
  const copyOut = async () => {
    if (!copy) return;
    try {
      await navigator.clipboard.writeText(out.value);
      copy.textContent = "Copied";
    } catch {
      out.select();
      copy.textContent = "Select + copy";
    }
    setTimeout(() => {
      copy.textContent = "Copy";
    }, 1600);
  };
  copy?.addEventListener("click", () => {
    void copyOut();
  });
  render();
}
