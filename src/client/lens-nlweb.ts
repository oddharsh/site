// lens-nlweb.js — the NLWeb lens pane, loaded on demand by lens.js.
//
// Its formatting helpers come from lens-kit.js, the one copy the six islands share.
//
// The pane answers a question the doors tier structurally cannot. Discovery
// KNOCKS on /ask and reads a status code; this asks a real question and grades
// the answer against NLWeb's own result contract, field by field. The finding
// that matters is `schema_object`: an origin can return perfectly good prose and
// no structured data at all, and an agent pointed at it then has a paragraph
// where it was promised a machine-readable object.
//
// So the COVERAGE TABLE leads and the results follow. Reversing that would make
// this a search box pointed at somebody else's site, which is not a lens.
//
// Every string below came from a stranger's server. The rows are built as nodes
// with mk() for the same reason lens-tools.js builds its controls that way, and
// the raw schema.org object is rendered into a <pre> as text rather than as markup.

import { esc, mk, section, trim } from "./lens-kit.js";

var FIELDS = ["url", "name", "site", "score", "description", "schema_object"];
// What each field is FOR, in the reader's terms. A coverage table of six bare
// names tells somebody who has not read the spec nothing at all.
var FIELD_NOTE = {
  url: "where the answer lives",
  name: "what to call it",
  site: "which corpus answered",
  score: "how relevant the server thinks it is",
  description: "the passage itself",
  schema_object: "the machine-readable object: the field that makes this more than a link",
};

// The question box, in every state that can ask again.
function askForm(question, label) {
  return (
    `<form class="lx-nlweb-ask" id="lx-nlweb-form"><input type="text" id="lx-nlweb-q" maxlength="200" value="${esc(question)}" placeholder="what is this site about"` +
    ` aria-label="the question to ask this origin"><button class="lx-browser-run" type="submit" id="lx-nlweb-run">${label}</button></form>`
  );
}

function shutPane(s) {
  // SHUT and UNREADABLE are different findings and are drawn differently, the
  // same distinction classifyDoor keeps: "there is no endpoint here" and "we
  // never got to look" must never read as the same sentence. The route says
  // which. A refusal of our own (the rate limit) says neither: nobody looked.
  const isUnread = s.unreadable !== false;
  const badge = s.gated ? { text: "locked", kind: "warn" } : isUnread ? { text: "unreadable", kind: "warn" } : { text: "no answer", kind: "no" };
  const why = s.gated
    ? "The door is there and we did not get to look through it, so this is not evidence that the endpoint is missing."
    : isUnread
      ? "We never got an answer to read, so this is not evidence that the endpoint is missing."
      : "Nothing at this origin answered as an NLWeb endpoint.";
  const caption = [s.endpoint, s.error].filter(Boolean).join(" · ");
  return section("What it answers", badge, caption, `<div class="lx-nlweb-shut">${esc(why)}</div>${askForm(s.query, "Ask again")}`);
}

function coverageTable(s) {
  var rows = FIELDS.map((field) => {
    var got = s.coverage[field] || 0;
    var kind = got === s.total ? "ok" : got ? "warn" : "no";
    var pct = s.total ? Math.round((got / s.total) * 100) : 0;
    return (
      `<tr><td><code>${esc(field)}</code></td><td class="lx-nlweb-n"><span class="lx-badge ${kind}">${got} / ${s.total}</span></td>` +
      `<td class="lx-nlweb-bar"><i style="width:${pct}%"></i></td><td>${esc(FIELD_NOTE[field])}</td></tr>`
    );
  }).join("");
  return (
    '<table class="lx-nlweb-cov"><thead><tr><th>field</th><th>present</th><th></th><th>what it is for</th></tr></thead><tbody>' + rows + "</tbody></table>"
  );
}

function paneHtml(s) {
  if (!s)
    return section(
      "What it answers",
      { text: "not run" },
      "Asks this origin's /ask endpoint one real question and grades the answer against NLWeb's result contract.",
      '<div class="lx-tools-intro"><b>Agent doors knocks. This walks through.</b> ' +
        "A door that answers 200 can still answer with nothing an agent can use, and the field that decides it is " +
        "<code>schema_object</code>." +
        askForm("", "Ask it") +
        '<div class="lx-cap">One request, cached for an hour. Asking somebody else’s retrieval endpoint a question ' +
        "costs them a lookup, so this sends <code>mode=list</code> and never fires on its own.</div></div>",
    );
  if (s.pending)
    return section(
      "What it answers",
      { text: "asking…" },
      "One request to this origin's /ask endpoint.",
      '<div class="lx-nlweb-shut">Waiting for the answer.</div>',
    );
  if (!s.ok) return shutPane(s);

  var badge = s.conformant ? { text: "conformant", kind: "ok" } : { text: s.total ? "partial" : "empty", kind: s.total ? "warn" : "no" };

  // The dialect is worth surfacing rather than normalising away: the reference
  // server speaks two, and which one an origin answers in is a real fact about
  // how current its implementation is.
  var how = s.framing === "sse" ? "streamed" + (s.dialect === "v0.55" ? " as named v0.55 events" : " as legacy message_type frames") : "one JSON body";
  const results = s.total + (s.total === 1 ? " result" : " results") + (s.shown < s.total ? ` (${s.shown} shown)` : "");
  const caption = `${s.endpoint} · asked “${s.query}” · ${results} · ${how}${s.fromCache ? " · cached" : ""}`;

  const named = (s.schemaTypes || []).map((t) => `<code>${esc(t.name)}</code>&nbsp;${t.count}`).join(", ");
  const types = named
    ? `<div class="lx-cap">schema.org types returned: ${named} · ${s.schemaBytes} bytes of structured data</div>`
    : // Stated as an absence rather than omitted. A missing row reads as a
      // question nobody asked; this one was asked and the answer was none.
      '<div class="lx-cap">No <code>schema_object</code> came back, so nothing here is structured data.</div>';

  var verdict =
    s.total === 0
      ? "The endpoint answered and found nothing. That is a working door onto an empty room for this query."
      : s.conformant
        ? "Every result carries all six fields the protocol names."
        : "Some results are missing fields the protocol names, so an agent has to handle both shapes.";

  return section(
    "What it answers",
    badge,
    caption,
    `<div class="lx-nlweb-verdict">${esc(verdict)}</div>${coverageTable(s)}${types}<div class="lx-nlweb-results" id="lx-nlweb-results"></div>` +
      askForm(s.query, "Ask again"),
  );
}

/** One result row, built as nodes because every string in it is foreign. */
function resultNode(item, index) {
  const schema = item.schema_object
    ? mk("div", "lx-nlweb-schema", mk("pre", null, JSON.stringify(item.schema_object, null, 1)))
    : mk(
        "div",
        "lx-nlweb-schema lx-nlweb-missing",
        item.schemaOversize
          ? `schema_object was ${item.schemaOversize} bytes and was dropped whole rather than truncated: half a schema describes something that does not exist.`
          : "no schema_object: this result is a link with prose on it.",
      );
  return mk(
    "div",
    "lx-nlweb-row",
    mk(
      "div",
      "lx-nlweb-head",
      mk("span", "lx-nlweb-idx", String(index + 1)),
      mk("span", "lx-nlweb-name", item.name || "(no name)"),
      // The route already parsed this: it sets `score` only when the foreign value
      // was a finite number, so a finite check here reads the domain value rather
      // than re-narrowing the representation.
      Number.isFinite(item.score) ? mk("span", "lx-badge", "score " + item.score) : null,
    ),
    item.url ? mk("div", "lx-nlweb-url", item.url) : null,
    item.description ? mk("div", "lx-nlweb-desc", trim(item.description, 300)) : null,
    schema,
  );
}

export const LensNlweb = {
  run: (targetUrl, query) =>
    fetch("/lens/nlweb?url=" + encodeURIComponent(targetUrl) + (query ? "&q=" + encodeURIComponent(query) : ""), { headers: { accept: "application/json" } })
      .then((r) => r.json())
      .catch(() => ({ ok: false, unreadable: true, error: "the /ask request did not complete" }))
      // A refusal of our own names no question, and the form still has to show the one asked.
      .then((answer) => ({ query, ...answer })),
  render: paneHtml,
  // Called after the pane's HTML lands, exactly like LensTools.bind. The rows
  // are built here rather than in the string above because they carry foreign
  // strings and must be created as nodes.
  bind: (root, state) => {
    var mount = root.querySelector("#lx-nlweb-results");
    if (mount && state && state.ok && state.results) {
      mount.replaceChildren.apply(mount, state.results.map(resultNode));
    }
  },
};
