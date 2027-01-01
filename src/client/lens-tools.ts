// lens-tools.js — the Tools lens pane, loaded on demand by lens.js.
//
// Its formatting helpers and parse layer come from lens-kit.js, the one copy the
// six islands share.
//
// The pane turns a foreign server's `tools/list` into a form per tool, the way a
// block explorer turns an ABI into one. What it will not do is call anything.
// The product is the exact JSON-RPC frame a call would carry, plus a curl the
// visitor can run themselves; the long argument for that lives at the top of
// _worker.js/lens-tools.js.
//
// THREE RULES decide every judgement call in the planner below.
//
//  1. Never lie about the schema. A control is emitted only when it carries the
//     whole constraint. Everything else degrades to a raw JSON box that states
//     WHY. Rendering `oneOf` as its first arm is worse than a textarea, because
//     the reader believes it.
//  2. Types survive the DOM. The DOM speaks only strings, so every control
//     returns the type the schema asked for and enum options carry the JSON
//     encoding of their real value. A form that sends "5" where the server was
//     promised 5 has misdescribed the call it is previewing.
//  3. Bounded and untrusting. Every string here came from a stranger's server,
//     so the form is built with createElement and textContent, never innerHTML,
//     and depth, property count and option count are all capped.

import { asNumber, asRecord, asText, esc, section, trim } from "./lens-kit.js";

type PlannedField = {
  name: string;
  required: boolean;
  description: string;
  constraints: string[];
  kind?: string;
  why?: string;
  value?: unknown;
  format?: string | null;
  options?: { value: unknown; label: string }[];
  truncated?: number;
  integer?: boolean;
  min?: number;
  max?: number;
  step?: number | "any";
  maxItems?: number;
  item?: PlannedField;
  fields?: PlannedField[];
  columns?: PlannedField[];
};

// ── the planner: JSON Schema in, a description of controls out ────────────
// Pure, and kept separate from the DOM on purpose: the same shape is unit
// tested in contract-the-tools-lens-schema-in-form-plan-out.test.ts, where
// there is no document to render into.
var PLAN_LIMITS = { depth: 3, properties: 60, options: 200, desc: 400 };
var SCALARS = new Set(["string", "number", "integer", "boolean"]);
var TOO_DEEP = "nesting deeper than " + PLAN_LIMITS.depth + " levels";

// A schema may declare `type` as an array; ["string","null"] is the common
// nullable idiom. Take the first non-null member and REPORT the rest, because
// a union rendered as its first arm is exactly the silent lie rule 1 bans.
function typeOf(schema) {
  if (!Array.isArray(schema.type)) return { type: schema.type, nullable: false, union: "" };
  var all = schema.type.filter((t) => t !== "null");
  return { type: all[0], nullable: schema.type.includes("null"), union: all.length > 1 ? all.join(" | ") : "" };
}

// Constraints a control cannot enforce by shape alone. These are RENDERED,
// never merely enforced: a hidden rule is a rule the reader cannot check.
var CONSTRAINTS = [
  ["minimum", "min"],
  ["maximum", "max"],
  ["exclusiveMinimum", ">"],
  ["exclusiveMaximum", "<"],
  ["multipleOf", "multiple of"],
  ["minLength", "min length"],
  ["maxLength", "max length"],
  ["minItems", "min items"],
  ["maxItems", "max items"],
  ["pattern", "pattern"],
  ["format", "format"],
  ["default", "default"],
];
function constraintsOf(schema) {
  var out = CONSTRAINTS.filter(([key]) => schema[key] !== undefined).map(([key, label]) => label + " " + JSON.stringify(schema[key]));
  if (schema.uniqueItems) out.push("unique items");
  return out;
}

function optionsOf(values) {
  return values.slice(0, PLAN_LIMITS.options).map((value) => ({ value, label: asText(value) ?? JSON.stringify(value) }));
}

function planField(name, schema, required, depth): PlannedField {
  var base: PlannedField = { name, required: !!required, description: "", constraints: [] };
  // Rule 1's way out: a raw box that says why no control fits.
  var json = (why) => ({ ...base, kind: "json", why });
  if (!asRecord(schema)) return json("no schema for this property");
  base.description = trim(schema.description, PLAN_LIMITS.desc);
  base.constraints = constraintsOf(schema);

  // Composition keywords describe a shape no single control has, and $ref is
  // the same problem one step removed: resolving it needs a document this
  // planner deliberately does not hold.
  var composite = ["oneOf", "anyOf", "allOf", "not", "if", "$ref"].find((key) => schema[key] !== undefined);
  if (composite) return json("schema uses " + composite);
  if (schema.const !== undefined) return { ...base, kind: "const", value: schema.const };
  if (Array.isArray(schema.enum)) {
    return { ...base, kind: "select", options: optionsOf(schema.enum), truncated: Math.max(0, schema.enum.length - PLAN_LIMITS.options) };
  }

  var { type, nullable, union } = typeOf(schema);
  if (nullable) base.constraints.push("nullable");
  if (union) return json("type is a union (" + union + ")");

  if (type === "string") return { ...base, kind: Number(schema.maxLength) > 160 ? "textarea" : "text", format: schema.format || null };
  if (type === "integer" || type === "number") {
    var integer = type === "integer";
    return { ...base, kind: "number", integer, min: schema.minimum, max: schema.maximum, step: integer ? 1 : "any" };
  }
  if (type === "boolean") return { ...base, kind: "checkbox" };

  if (type === "array") {
    var items = schema.items;
    if (!asRecord(items)) return json(items ? "tuple-style items" : "array with no item schema");
    var many = { ...base, maxItems: schema.maxItems };
    if (Array.isArray(items.enum)) return { ...many, kind: "multiselect", options: optionsOf(items.enum) };
    var inner = typeOf(items);
    if (SCALARS.has(inner.type) && !inner.union) return { ...many, kind: "list", item: planField("item", items, true, depth + 1) };
    if (inner.type !== "object" || !items.properties) return json("array items are not a shape this can model");
    return depth < PLAN_LIMITS.depth ? { ...many, kind: "table", columns: planObject(items, depth + 1).fields } : json(TOO_DEEP);
  }

  if (type === "object") {
    if (!schema.properties) return json("free-form object");
    return depth < PLAN_LIMITS.depth ? { ...base, kind: "group", fields: planObject(schema, depth + 1).fields } : json(TOO_DEEP);
  }

  return json(type ? 'unsupported type "' + type + '"' : "schema declares no type");
}

function planObject(schema, depth) {
  var notes: string[] = [];
  var names = Object.keys(schema.properties);
  var required = new Set(Array.isArray(schema.required) ? schema.required : []);
  if (names.length > PLAN_LIMITS.properties) notes.push(names.length - PLAN_LIMITS.properties + " more properties not rendered");
  if (schema.additionalProperties === true) notes.push("additionalProperties is true: this tool accepts keys the schema does not name");
  var fields = names.slice(0, PLAN_LIMITS.properties).map((name) => planField(name, schema.properties[name], required.has(name), depth));
  return { fields, notes };
}

function planForm(inputSchema) {
  if (!asRecord(inputSchema)) {
    return { fields: [], notes: ["this tool published no inputSchema, so its arguments are unconstrained"], freeform: true };
  }
  var { type } = typeOf(inputSchema);
  if (type && type !== "object") return { fields: [], notes: ['inputSchema is "' + type + '" rather than an object'], freeform: true };
  if (!inputSchema.properties) {
    var empty = inputSchema.type === "object";
    return { fields: [], notes: [empty ? "this tool takes no arguments" : "inputSchema names no properties"], freeform: !empty };
  }
  return { ...planObject(inputSchema, 0), freeform: false };
}

function validate(plan, values) {
  var problems: any[] = [];
  function walk(fields, scope, path) {
    for (var f of fields) {
      var value = scope && Object.hasOwn(scope, f.name) ? scope[f.name] : undefined;
      var at = path ? path + "." + f.name : f.name;
      if (value === undefined || value === "") {
        if (f.required) problems.push({ at: at, why: "required" });
        continue;
      }
      if (f.kind === "number") {
        if (asNumber(value) === null) problems.push({ at: at, why: "not a number" });
        else {
          if (f.integer && Math.floor(value) !== value) problems.push({ at: at, why: "must be an integer" });
          if (f.min !== undefined && value < f.min) problems.push({ at: at, why: "below minimum " + f.min });
          if (f.max !== undefined && value > f.max) problems.push({ at: at, why: "above maximum " + f.max });
        }
      }
      if (f.maxItems !== undefined && value && value.length > f.maxItems) problems.push({ at: at, why: "more than " + f.maxItems + " items" });
      if (f.kind === "group" && asRecord(value)) walk(f.fields, value, at);
      if (f.kind === "table") value.forEach((row, j) => walk(f.columns, row, at + "[" + j + "]"));
      if (f.kind === "json" && value && value.__parseError) problems.push({ at: at, why: "invalid JSON: " + value.__parseError });
    }
  }
  walk(plan.fields, values, "");
  return problems;
}

function strip(value) {
  // A field whose JSON did not parse contributes NOTHING to the frame. The
  // problem list says why the key is absent; inventing a placeholder would put
  // a byte on the wire the real call would never carry.
  if (asRecord(value)?.__parseError) return undefined;
  if (Array.isArray(value)) return value.map(strip).filter((v) => v !== undefined);
  if (!asRecord(value)) return value;
  var kept = Object.entries(value).map(([key, v]) => [key, strip(v)]);
  return Object.fromEntries(kept.filter(([, v]) => v !== undefined && v !== ""));
}

// The stateless 2026-07-28 shape, matching what lib/doors.js sends for
// tools/list: no initialize handshake, both required _meta keys, and
// clientCapabilities empty because a form offers a server nothing.
function buildFrame(toolName, values) {
  return {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: {
      name: toolName,
      arguments: strip(values || {}),
      _meta: {
        "io.modelcontextprotocol/protocolVersion": "2026-07-28",
        "io.modelcontextprotocol/clientCapabilities": {},
      },
    },
  };
}

function shellQuote(text) {
  return "'" + String(text).replace(/'/g, "'\\''") + "'";
}
function toCurl(endpoint, frame) {
  return (
    "curl -sS " +
    shellQuote(endpoint) +
    " \\\n" +
    "  -H 'content-type: application/json' \\\n" +
    "  -H 'accept: application/json, text/event-stream' \\\n" +
    "  -H 'mcp-method: tools/call' -H " +
    shellQuote("mcp-name: " + frame.params.name) +
    " \\\n" +
    "  -d " +
    shellQuote(JSON.stringify(frame))
  );
}

// ── the renderer: a plan in, DOM plus a read() closure out ────────────────
var uid = 0;
function mk(tag, className?: any, text?: any) {
  var node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}
function readNumber(raw, integer) {
  var text = raw.trim();
  if (text === "") return undefined;
  var value = Number(text);
  if (!isFinite(value)) return { __parseError: "not a number" };
  return integer ? Math.trunc(value) : value;
}

// A box for raw JSON. Text that doesn't parse reads back as the reason why.
function jsonBox(rows, placeholder) {
  var el = mk("textarea", "lx-tf-input lx-tf-json");
  el.rows = rows;
  el.placeholder = placeholder;
  return {
    el,
    read: () => {
      var text = el.value.trim();
      if (!text) return undefined;
      try {
        return JSON.parse(text);
      } catch (e) {
        return { __parseError: String(e.message).slice(0, 80) };
      }
    },
  };
}

function buildField(field, onChange) {
  var wrap = mk("div", "lx-tf");
  var row = mk("div", "lx-tf-head");
  var label = mk("label", "lx-tf-label");
  label.id = "lxt" + ++uid;
  label.appendChild(mk("span", "lx-tf-name", field.name));
  if (field.required) label.appendChild(mk("span", "lx-tf-req", "required"));
  // The kind badge is a SIBLING of the label. Inside it, the accessible name
  // of every control came out as "q required text".
  row.appendChild(label);
  row.appendChild(mk("span", "lx-tf-kind", field.kind));
  wrap.appendChild(row);
  if (field.description) wrap.appendChild(mk("div", "lx-tf-desc", field.description));
  if (field.constraints && field.constraints.length) wrap.appendChild(mk("div", "lx-tf-cons", field.constraints.join(" · ")));

  // A <label> with no `for` names nothing. Single-control fields get a real
  // association; composite ones get role=group plus aria-labelledby, since
  // there is no one control for `for` to point at.
  function name(control) {
    if (control) {
      control.id = "lxt" + ++uid;
      label.htmlFor = control.id;
      return control;
    }
    wrap.setAttribute("role", "group");
    wrap.setAttribute("aria-labelledby", label.id);
    return null;
  }
  function bind(node, event?: any) {
    node.addEventListener(event || "input", onChange);
    return node;
  }

  if (field.kind === "text" || field.kind === "textarea") {
    var input = mk(field.kind === "textarea" ? "textarea" : "input", "lx-tf-input");
    if (field.kind === "textarea") input.rows = 3;
    else input.type = field.format === "uri" ? "url" : field.format === "email" ? "email" : "text";
    wrap.appendChild(bind(name(input)));
    return { el: wrap, read: () => (input.value.trim() === "" ? undefined : input.value) };
  }
  if (field.kind === "number") {
    var num = mk("input", "lx-tf-input");
    num.type = "number";
    num.step = String(field.step);
    if (field.min !== undefined) num.min = String(field.min);
    if (field.max !== undefined) num.max = String(field.max);
    wrap.appendChild(bind(name(num)));
    return { el: wrap, read: () => readNumber(num.value, field.integer) };
  }
  if (field.kind === "checkbox") {
    var cb = mk("input");
    cb.type = "checkbox";
    name(cb);
    var cbRow = mk("div", "lx-tf-check");
    var cbLabel = mk("label", null, "true");
    cbLabel.htmlFor = cb.id;
    cbRow.appendChild(bind(cb, "change"));
    cbRow.appendChild(cbLabel);
    wrap.appendChild(cbRow);
    // An UNCHECKED optional boolean is ABSENT, not false. Sending false claims
    // the caller made a choice they never made.
    return { el: wrap, read: () => (cb.checked ? true : field.required ? false : undefined) };
  }
  if (field.kind === "select") {
    var sel = mk("select", "lx-tf-input");
    var blank = mk("option", null, field.required ? "(choose)" : "(omit)");
    blank.value = "";
    sel.appendChild(blank);
    // Option values are the JSON ENCODING of the real value, so a numeric enum
    // survives the round trip as a number. An index would work and makes the
    // DOM opaque, which is the wrong trade on a pane whose claim is showing
    // exactly what would be sent.
    field.options.forEach((option) => {
      var node = mk("option", null, option.label);
      var encoded = JSON.stringify(option.value);
      node.value = encoded === undefined ? "null" : encoded;
      sel.appendChild(node);
    });
    wrap.appendChild(bind(name(sel), "change"));
    if (field.truncated) wrap.appendChild(mk("div", "lx-tf-warn", field.truncated + " more options not shown"));
    return { el: wrap, read: () => (sel.value === "" ? undefined : JSON.parse(sel.value)) };
  }
  if (field.kind === "multiselect") {
    name(null);
    var box = mk("div", "lx-tf-multi");
    var boxes = field.options.map((option) => {
      var r = mk("label", "lx-tf-multi-row");
      var i = mk("input");
      i.type = "checkbox";
      r.appendChild(bind(i, "change"));
      r.appendChild(mk("span", null, option.label));
      box.appendChild(r);
      return { input: i, value: option.value };
    });
    wrap.appendChild(box);
    return {
      el: wrap,
      read: () => {
        var picked = boxes.filter((b) => b.input.checked).map((b) => b.value);
        return picked.length ? picked : undefined;
      },
    };
  }
  if (field.kind === "list" || field.kind === "table") {
    name(null);
    var rows: any[] = [];
    var body = mk("div", "lx-tf-rows");
    var addRow = () => {
      var rowEl = mk("div", "lx-tf-row");
      var inner =
        field.kind === "list"
          ? buildField({ ...field.item, name: field.name, constraints: [], description: "" }, onChange)
          : buildGroup(field.columns, onChange);
      var kill = mk("button", "lx-tf-kill", "×");
      kill.type = "button";
      kill.title = "remove this row";
      kill.setAttribute("aria-label", "remove this " + field.name + " row");
      kill.addEventListener("click", () => {
        rows = rows.filter((r) => r.el !== rowEl);
        rowEl.remove();
        onChange();
      });
      rowEl.appendChild(inner.el);
      rowEl.appendChild(kill);
      body.appendChild(rowEl);
      rows.push({ el: rowEl, read: inner.read });
      onChange();
    };
    var add = mk("button", "lx-tf-add", "Add " + field.name.replace(/s$/, ""));
    add.type = "button";
    add.addEventListener("click", addRow);
    wrap.appendChild(body);
    wrap.appendChild(add);
    return {
      el: wrap,
      read: () => {
        var values = rows.map((r) => r.read()).filter((v) => v !== undefined);
        return values.length ? values : undefined;
      },
    };
  }
  if (field.kind === "group") {
    name(null);
    var group = buildGroup(field.fields, onChange);
    var groupBox = mk("div", "lx-tf-group");
    groupBox.appendChild(group.el);
    wrap.appendChild(groupBox);
    return { el: wrap, read: group.read };
  }
  if (field.kind === "const") {
    name(null);
    wrap.appendChild(mk("div", "lx-tf-const", JSON.stringify(field.value)));
    return { el: wrap, read: () => field.value };
  }

  // json: the escape hatch, and it always states WHY it is one. This is the
  // honest failure of a schema-driven form, so it is styled to be noticed.
  name(null);
  wrap.appendChild(mk("div", "lx-tf-warn", "no control can carry this: " + field.why));
  var raw = jsonBox(2, "raw JSON");
  wrap.appendChild(bind(name(raw.el)));
  return { el: wrap, read: raw.read };
}

function buildGroup(fields, onChange) {
  var box = mk("div", "lx-tf-fields");
  var built = fields.map((field) => {
    var node = buildField(field, onChange);
    box.appendChild(node.el);
    return { name: field.name, read: node.read };
  });
  return {
    el: box,
    read: () => {
      var filled = built.map((field) => [field.name, field.read()]).filter(([, value]) => value !== undefined);
      return filled.length ? Object.fromEntries(filled) : undefined;
    },
  };
}

function renderForm(plan, onChange) {
  var root = mk("form", "lx-tf-form");
  root.addEventListener("submit", (e) => e.preventDefault());
  plan.notes.forEach((note) => root.appendChild(mk("div", "lx-tf-note", note)));
  if (plan.freeform) {
    var raw = jsonBox(3, "raw JSON arguments");
    raw.el.addEventListener("input", onChange);
    root.appendChild(raw.el);
    return { el: root, read: raw.read };
  }
  var group = buildGroup(plan.fields, onChange);
  if (plan.fields.length) root.appendChild(group.el);
  return { el: root, read: group.read };
}

// ── the pane ──────────────────────────────────────────────────────────────
var selected: any = null;

function badges(tool) {
  var a = tool.annotations;
  if (!a) return '<span class="lx-badge">no annotations</span>';
  var out = "";
  if (a.readOnlyHint === true) out += '<span class="lx-badge ok">read-only</span>';
  if (a.readOnlyHint === false) out += '<span class="lx-badge bad">writes</span>';
  if (a.destructiveHint === true) out += '<span class="lx-badge bad">destructive</span>';
  if (a.idempotentHint === true) out += '<span class="lx-badge">idempotent</span>';
  if (a.openWorldHint === true) out += '<span class="lx-badge">open world</span>';
  return out || '<span class="lx-badge">no hints set</span>';
}

function intro(state) {
  if (!state) {
    return section(
      "What it accepts",
      { text: "not run" },
      "Reads this origin's MCP catalogue and draws a form for every tool, from the argument schema the server publishes.",
      '<div class="lx-tools-intro"><b>An MCP tool list is an ABI.</b> A block explorer turns one into a form you can fill in, ' +
        "and <code>inputSchema</code> is the same artefact under another name. What a block explorer can also do, and this cannot, " +
        "is simulate the call: a chain is a public state machine anyone can fork, while an MCP server is a private database behind " +
        "an RPC. There is no dry run in the protocol. So this builds the frame and stops.</div>" +
        '<button class="lx-run-btn" id="lx-tools-run" type="button">Read the catalogue</button>',
    );
  }
  if (state.pending)
    return section("What it accepts", { text: "reading" }, "Asking the origin for its tool list.", '<div class="lx-cap">Reading tools/list…</div>');
  if (!state.ok) {
    // Locked, unreadable and shut are three findings, kept apart the way the
    // NLWeb pane keeps them (lens-nlweb.ts, shutPane).
    var why = state.gated
      ? "The origin answered and asked for credentials, so an MCP door is there and its tool list is behind sign-in."
      : state.unreadable
        ? "The probe never reached a server, so this says nothing about whether one is there."
        : "The origin answered, and the answer was not a tool list.";
    return section(
      "What it accepts",
      { text: state.gated ? "locked" : state.unreadable ? "unreadable" : "no catalogue", kind: "warn" },
      why,
      '<div class="lx-tools-fail">' +
        esc(state.error || "no detail") +
        "</div>" +
        '<button class="lx-run-btn" id="lx-tools-run" type="button">Try again</button>',
    );
  }
  return null;
}

function paneHtml(state) {
  var head = intro(state);
  if (head) return head;

  var rows = state.tools
    .map((tool) => {
      var isOpen = tool.name === selected;
      var schemaNote = tool.schemaOversize
        ? '<span class="lx-badge warn">schema too large to carry</span>'
        : !tool.inputSchema
          ? '<span class="lx-badge">no schema</span>'
          : "";
      return (
        '<details class="lx-tool" name="lx-mcp-tools" data-tool="' +
        esc(tool.name) +
        '"' +
        (isOpen ? " open" : "") +
        ">" +
        '<summary class="lx-tool-head">' +
        '<span class="lx-tool-name">' +
        esc(tool.name) +
        "</span>" +
        badges(tool) +
        schemaNote +
        "</summary>" +
        '<div class="lx-tool-body">' +
        (tool.description ? '<p class="lx-tool-desc">' + esc(tool.description) + "</p>" : "") +
        '<p class="lx-cap">Those badges are what the server says about itself. Nothing here verifies them.</p>' +
        '<div class="lx-tool-form" data-mount="' +
        esc(tool.name) +
        '"></div>' +
        '<div class="lx-tool-problems"></div>' +
        '<div class="lx-sec-h">What would be sent</div>' +
        '<pre class="lx-tool-frame"></pre>' +
        '<div class="lx-sec-h">curl</div>' +
        '<pre class="lx-tool-curl"></pre>' +
        '<button class="lx-tf-add lx-tool-copy" type="button">Copy curl</button>' +
        '<p class="lx-cap">Nothing is sent from this page. Run the curl yourself, against your own credentials.</p>' +
        "</div>" +
        "</details>"
      );
    })
    .join("");

  var caption =
    state.count +
    (state.count === 1 ? " tool" : " tools") +
    (state.shown < state.count ? ", " + state.shown + " shown" : "") +
    " · " +
    state.withSchema +
    " with an argument schema · " +
    esc(state.endpoint);
  return section("What it accepts", { text: state.count + " tools", kind: "ok" }, caption, '<div class="lx-tools-list">' + rows + "</div>");
}

export const LensTools = {
  run: (targetUrl) =>
    fetch("/lens/tools?url=" + encodeURIComponent(targetUrl), { headers: { accept: "application/json" } })
      .then((r) => r.json())
      .then((json) => {
        selected = json && json.ok && json.tools.length ? json.tools[0].name : null;
        return json;
      })
      .catch(() => ({ ok: false, unreadable: true, error: "the catalogue request did not complete" })),
  render: paneHtml,
  // Called after the pane's HTML lands, exactly like bindCounterfactuals. The
  // form itself is built here rather than in the string above, because these
  // controls carry foreign strings and must be created as nodes.
  bind: (root, state) => {
    if (!state?.ok) return;
    function mountTool(details) {
      if (details.dataset.mounted) return;
      details.dataset.mounted = "1";
      var tool = state.tools.findLast((t) => t.name === details.dataset.tool);
      var mount = details.querySelector(".lx-tool-form");
      var body = mount.parentNode;
      var problems = body.querySelector(".lx-tool-problems");
      var framePre = body.querySelector(".lx-tool-frame");
      var curlPre = body.querySelector(".lx-tool-curl");
      var plan = planForm(tool.inputSchema);

      function update() {
        var values = form.read();
        var found = validate(plan, values);
        problems.replaceChildren();
        if (found.length) {
          var note = mk("div", "lx-tools-fail");
          note.appendChild(mk("b", null, found.length + (found.length === 1 ? " problem" : " problems")));
          var ul = mk("ul");
          found.forEach((p) => ul.appendChild(mk("li", null, p.at + ": " + p.why)));
          note.appendChild(ul);
          problems.appendChild(note);
        }
        var frame = buildFrame(tool.name, values);
        framePre.textContent = JSON.stringify(frame, null, 2);
        curlPre.textContent = toCurl(state.endpoint, frame);
      }
      var form = renderForm(plan, update);
      mount.replaceChildren(form.el);
      update();

      var copy = body.querySelector(".lx-tool-copy");
      if (copy)
        copy.addEventListener("click", function () {
          // oxlint-disable-next-line typescript/no-this-alias -- the promise callbacks retain the clicked button after the listener returns
          var btn = this;
          // lens.js owns the live region; it exists before this module loads
          var live = document.getElementById("lx-copy-status");
          var announce = (msg) => {
            if (live) live.textContent = live.textContent === msg ? msg + "\u00A0" : msg;
          };
          navigator.clipboard.writeText(curlPre.textContent).then(
            () => {
              announce("Copied");
              btn.textContent = "Copied";
              setTimeout(() => {
                btn.textContent = "Copy curl";
              }, 1200);
            },
            () => {
              announce("Copy failed");
              btn.textContent = "Copy failed";
              setTimeout(() => {
                btn.textContent = "Copy curl";
              }, 1200);
            },
          );
        });
    }

    root.querySelectorAll("details.lx-tool").forEach((details) => {
      details.addEventListener("toggle", () => {
        var name = details.dataset.tool;
        if (details.open) {
          selected = name;
          mountTool(details);
        } else if (selected === name) selected = null;
      });
      if (details.open) mountTool(details);
    });
  },
  // Exported for the contract tests, which exercise the planner with no DOM.
  _plan: planForm,
  _intro: intro,
  _validate: validate,
  _frame: buildFrame,
};
