// lens-delta.js — the counterfactual Delta view for /lens, loaded lazily
// by lens.js when the visitor switches to the Delta segment.

import type { LensUiKit } from "./lens-kit.js";

export interface LensDeltaContext {
  data: any;
  counterfactuals: Record<string, boolean>;
  cfObserved: (key: string, checks: Record<string, any>) => boolean;
  cfNotApplicable: (key: string, checks: Record<string, any>) => boolean;
  cfUnknown: (key: string, checks: Record<string, any>) => boolean;
  cfSatisfied: (stage: { key: string; observed: boolean; na?: boolean }) => boolean;
  kit: LensUiKit;
}

export function deltaViewBody(ctx: LensDeltaContext): string {
  const { data, counterfactuals, cfObserved, cfNotApplicable, cfUnknown, cfSatisfied, kit } = ctx;
  const { esc, section, badge, pre } = kit;
  const s = data.structured || {};
  const d = data.discovery || {};
  const ag = data.agent || {};
  const st = ag.strategy || {};
  const checks = (data.readiness && data.readiness.checks) || {};
  const jsonld = s.jsonld && s.jsonld.length > 0;
  const semantic = jsonld || (s.microdata && s.microdata.itemtypes && s.microdata.itemtypes.length) || (s.rdfa && s.rdfa.typeof && s.rdfa.typeof.length);
  const action = st.action && st.action.length > 0;

  const an = data.anatomy || {};
  const words = Number.isFinite(an.wordCount) ? an.wordCount : null;
  const fetchOk = data.status >= 200 && data.status < 400 && !data.bodyUnreadable;
  const canRead = !!(fetchOk && words !== null && words >= 40);

  const cf: Array<{
    key: string;
    label: string;
    stage: string;
    observed: boolean;
    signal?: boolean;
    na?: boolean;
    unknown?: boolean;
    detail: string;
  }> = [
    {
      key: "markdown",
      label: "Clean machine text",
      stage: "Read",
      observed: canRead,
      signal: cfObserved("markdown", checks),
      detail: "Serve a deliberate text/markdown representation from the same URL.",
    },
    {
      key: "semantic",
      label: "Entity schema",
      stage: "Understand",
      observed: !!semantic,
      detail: "Publish stable entities and properties a parser can validate.",
    },
    {
      key: "contract",
      label: "Action contract",
      stage: "Act",
      observed: cfObserved("contract", checks),
      unknown: cfUnknown("contract", checks),
      detail:
        "Describe callable operations, their parameters, and side effects. In 2026 this contract is landing as MCP servers and agent CLIs, not the OpenAPI files that mostly never shipped.",
    },
    {
      key: "authority",
      label: "Delegated authority",
      stage: "Authorize",
      observed: cfObserved("authority", checks),
      na: cfNotApplicable("authority", checks),
      unknown: cfUnknown("authority", checks),
      detail: "Add a consent boundary with scopes and an explicit user approval.",
    },
    {
      key: "receipt",
      label: "A result receipt",
      stage: "Confirm",
      observed: false,
      detail:
        "Return a durable result with origin, time, and provenance. No probe measures this surface yet, so it is always shown as a projection, never as observed.",
    },
  ];

  const controls =
    '<div class="lx-cf-grid">' +
    cf
      .map((x) => {
        const on = !!counterfactuals[x.key];
        return (
          '<div class="lx-cf-card"><h4>' +
          esc(x.label) +
          "</h4><p>" +
          esc(x.detail) +
          "</p>" +
          '<button class="lx-cf-toggle" type="button" data-cf="' +
          esc(x.key) +
          '" aria-pressed="' +
          (on ? "true" : "false") +
          '"><span class="lx-cf-dot" aria-hidden="true"></span>' +
          (on ? "on" : "off") +
          "</button></div>"
        );
      })
      .join("") +
    "</div>";

  let open = true;
  let reached = "";
  let stopStage = "";
  const path = cf
    .map((x) => {
      const signal = x.signal == null ? x.observed : x.signal;
      const satisfied = cfSatisfied(x);
      let state: { text: string; kind: string };
      let copy: string;
      if (!open) {
        state = { text: "unreached", kind: "off" };
        copy = signal ? "This surface is published. Nothing upstream carries a machine to it." : "Nothing upstream carries a machine this far.";
      } else if (x.observed) {
        state = { text: "observed", kind: "ok" };
        copy =
          x.key === "markdown"
            ? words +
              " words reached an identified bot." +
              (signal ? " The same URL also answers text/markdown." : " There is no deliberate machine text; the switch adds one.")
            : "published signal found";
      } else if (x.na) {
        state = { text: "not applicable", kind: "ok" };
        copy = "The site declares every operation keyless, so there is no authority to delegate.";
      } else if (counterfactuals[x.key]) {
        state = { text: "counterfactual", kind: "warn" };
        copy = x.detail;
      } else if (x.unknown) {
        state = { text: "unknown", kind: "warn" };
        copy = "The probe for this surface did not answer, so Lens cannot say whether it is published.";
      } else {
        state = { text: "missing", kind: "off" };
        copy =
          x.key === "markdown"
            ? !fetchOk
              ? "The identified fetch returned no readable response."
              : words === null
                ? "The response body was never parsed."
                : "Only " + words + " words survived the fetch."
            : "no matching surface observed";
      }
      if (open) {
        if (satisfied) reached = x.stage;
        else {
          open = false;
          stopStage = x.stage;
        }
      }
      return (
        '<div class="lx-stage"><div class="lx-stage-name">' +
        esc(x.stage) +
        '</div><div class="lx-stage-copy">' +
        badge(state.text, state.kind) +
        esc(copy) +
        "</div></div>"
      );
    })
    .join("");

  const intro =
    '<div class="lx-delta-intro"><b>Counterfactual lab.</b> Turn on one piece of web infrastructure and watch the route change. The stages compound: a machine that cannot read this page never gets as far as understanding it, so the route stops where the chain breaks. Green means Lens observed a signal. Amber means this page is simulating the addition locally, or that a probe never answered.</div>';
  const proof =
    '<div class="lx-proof"><b>Current evidence:</b> ' +
    esc(
      (d.llmsTxt && d.llmsTxt.ok ? "llms.txt is present. " : d.llmsTxt && d.llmsTxt.error ? "The llms.txt probe did not answer. " : "No llms.txt observed. ") +
        (action ? "An action surface answered. " : "No action surface answered. ") +
        (semantic ? "Structured data exists." : "Structured entity data is absent."),
    ) +
    "</div>";
  const deltaText = cf
    .filter((x) => counterfactuals[x.key])
    .map((x) => "+ " + x.stage.toLowerCase() + " · " + x.label)
    .join("\n");

  const w = data.wire || {};
  const wireDict = w.dictionary || {};
  const wireEch = w.ech || {};
  const wire = [
    {
      key: "dictionary",
      label: "Shared compression dictionary",
      observed: !!wireDict.observed,
      state: wireDict.observed
        ? { text: "advertised", kind: "ok" }
        : counterfactuals.dictionary
          ? { text: "counterfactual", kind: "warn" }
          : { text: "not offered", kind: "off" },
      detail:
        "Advertise a compression dictionary so a returning agent fetches a small delta against the copy it already holds, in place of the whole page. The trade: Available-Dictionary names the exact copy a client holds, so the origin (or a CDN managing dictionaries for it) learns cache state as the price of the byte win.",
    },
    {
      key: "ech",
      label: "Encrypted Client Hello",
      observed: !!wireEch.observed,
      state: wireEch.observed
        ? { text: "configured", kind: "ok" }
        : wireEch.recordPresent && !wireEch.parsed
          ? { text: "record unread", kind: "warn" }
          : counterfactuals.ech
            ? { text: "counterfactual", kind: "warn" }
            : { text: "not configured", kind: "off" },
      detail: "Encrypt the TLS handshake server name so an on-path observer cannot see which site the fetch is for.",
    },
  ];
  const wireControls =
    '<div class="lx-cf-grid">' +
    wire
      .map((x) => {
        const on = !!counterfactuals[x.key];
        return (
          '<div class="lx-cf-card"><h4>' +
          esc(x.label) +
          " " +
          badge(x.state.text, x.state.kind) +
          "</h4><p>" +
          esc(x.detail) +
          "</p>" +
          '<button class="lx-cf-toggle" type="button" data-cf="' +
          esc(x.key) +
          '" aria-pressed="' +
          (on ? "true" : "false") +
          '"><span class="lx-cf-dot" aria-hidden="true"></span>' +
          (on ? "on" : "off") +
          "</button></div>"
        );
      })
      .join("") +
    "</div>";
  const wireProof =
    '<div class="lx-proof"><b>On the wire:</b> ' +
    esc(
      (wireDict.observed
        ? "This site advertises a compression dictionary, so a returning fetch can be a delta against the copy the client already holds. "
        : "This site ships full responses, so a returning fetch re-transfers the whole page. ") +
        (wireEch.observed
          ? "ECH is configured in DNS, so the handshake hides which site the fetch is for."
          : wireEch.recordPresent
            ? "An HTTPS record is published but carries no ECH, so the destination name travels in the clear."
            : "No ECH in DNS, so the destination name travels in the clear."),
    ) +
    "</div>";
  const wireCap =
    "A dictionary was worth 87-97% fewer bytes on the aadhar.sh shell (measured 2026-07); the token win follows for an agent that re-reads only the delta. ECH changes what a network observer learns, leaving the byte count alone.";
  const wireOn = wire
    .filter((x) => !!counterfactuals[x.key])
    .map((x) => "+ wire · " + x.label)
    .join("\n");
  const allDelta = [deltaText, wireOn].filter(Boolean).join("\n");
  const routeLine = "reaches " + (reached ? reached.toLowerCase() : "nothing") + (stopStage ? ", stops at " + stopStage.toLowerCase() : ", complete");

  return (
    intro +
    section(
      "Infrastructure switches",
      null,
      "Each switch adds one piece of infrastructure at one stage. A later stage becomes reachable only once every stage above it holds.",
      controls,
    ) +
    section(
      "The route",
      { text: "no score" },
      "A task path is more useful here than a readiness number. Each stage depends on the one above it, so the route stops at the first stage nothing satisfies.",
      '<div class="lx-path">' + path + "</div>" + proof,
    ) +
    section(
      "The wire",
      { text: "transport" },
      "Two knobs under the same task path: what the wire carries, and what it hides. Folks rarely turn either on.",
      wireControls + wireProof + '<div class="lx-cap">' + esc(wireCap) + "</div>",
    ) +
    section(
      "What this proves",
      { text: "local simulation", kind: "warn" },
      "Counterfactuals clarify a missing contract; they do not create a real endpoint on the scanned site.",
      pre("# route\n" + routeLine + "\n\n# delta\n" + (allDelta || "(no switches on)"), true),
    ) +
    '<div class="lx-cf-credit">Papert&rsquo;s micro-world: flip, predict, check. After <a href="https://www.geoffreylitt.com/2026/07/02/understanding-is-the-new-bottleneck">Geoffrey Litt&rsquo;s &ldquo;Understanding is the new bottleneck&rdquo;</a>.</div>'
  );
}
