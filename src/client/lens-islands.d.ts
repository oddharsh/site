// lens-islands.d.ts — the /lens machine tabs and lazy view modules, as the shell sees them.
//
// All ten lazy /lens islands are ES modules loaded on demand with import():
// six feature tabs (lens-browser.js, lens-reader.js, lens-wire.js,
// lens-tools.js, lens-nlweb.js, lens-markdown.js) that import their helpers
// from lens-kit.js, and four view modules (lens-panels.js, lens-readiness.js,
// lens-delta.js, lens-vs.js) that share the shell's formatting and glossary
// helpers through LensUiKit.

interface LensUiKit {
  esc: (s: unknown) => string;
  bytes: (n: number | null | undefined) => string;
  fmtTok: (n: number) => string;
  fmtUsd: (x: number) => string;
  has: (o: unknown) => boolean;
  httpText: (s: number) => string;
  section: (title: string, badge: { text: string; kind?: string } | null, caption: string, inner: string) => string;
  kvTable: (obj: Record<string, any>, order?: string[]) => string;
  tags: (arr: string[] | null | undefined) => string;
  pre: (text: string, light?: boolean) => string;
  badge: (text: string, kind?: string, title?: string) => string;
  briefTable: (rows: Array<[string, string, string, string]>) => string;
  glossify: (escaped: string, only?: string[]) => string;
  term: (key: string, text: string) => string;
}

interface LensPanelsMod {
  lensFocus: (ctx: any) => string;
  agentTrace: (ctx: any) => string;
  machineBrief: (ctx: any) => string;
  webmcpSection: (ctx: any) => string;
  lensStructured: (ctx: any) => string;
  lensAI: (ctx: any) => string;
  lensTerms: (ctx: any) => string;
  lensDiscovery: (ctx: any) => string;
}

interface LensReadinessMod {
  lensReadinessBody: (ctx: any) => string;
  bindReadinessActions: (machineBody: HTMLElement, data: any) => void;
  readinessCopy: (itemOrKey: any) => { label: string; fix: string };
}

interface LensDeltaMod {
  deltaViewBody: (ctx: any) => string;
}

interface LensVsMod {
  renderVsHtml: (payload: any, ctx: any) => string;
}

interface LensIsland {
  /** Draw the tab's chrome into its pane. */
  mount?: (...args: any[]) => any;
  /** Fetch and render for one target URL. */
  run?: (...args: any[]) => any;
  /** lens-tools only: draw a parsed tool catalogue. */
  render?: (...args: any[]) => any;
  /** lens-tools only: wire the rendered form's controls. */
  bind?: (...args: any[]) => any;
  // TEST HANDLES. Each island exports its internals under a leading underscore
  // for the contract tests (_question, _plan, _validate, _frame). Naming them one
  // by one would mean editing this file every time an island grows a test seam,
  // which is the allowlist problem this file replaced, so the CONVENTION is
  // declared rather than its current members.
  [testHandle: `_${string}`]: any;
}

interface LensWebMcpBridge {
  installHandlers(handlers: Record<string, (args: any) => unknown>): void;
  readonly views: readonly string[];
  readonly optIn: readonly string[];
  readonly switches: readonly string[];
}

type LensIslandName = "LensBrowser" | "LensReader" | "LensWire" | "LensTools" | "LensNlweb" | "LensMarkdown";

interface Window {
  LensWebMcp?: LensWebMcpBridge;
}
