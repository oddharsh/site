// lens-glossary.ts — protocol glossary definitions for /lens ("The Other Web").
// Shared by the Worker SSR shell and serialized into #lx-glossary for lens.js.

// The glossary. This page's whole subject is protocol names, which is fine for
// the audience that already has them and a wall for the audience that doesn't.
// Every definition here is written for someone who has never read a spec: plain
// sentence first, and a definition may lean only DOWNWARD, on the umbrella terms
// below (structured data, entity, markup, parser). Two schemes must never
// explain each other, because a reader meeting one of them has met neither.
//
// `plain` is the one-liner. `more` is the second sentence the hover adds, and
// is optional — several terms are genuinely one sentence and padding them would
// be worse. Keys are stable ids, so the same definition can be attached from the
// worker's SSR and from the client's rendered checks without a second copy.
export const LENS_GLOSSARY: Record<string, { label: string; plain: string; more?: string; alt?: string[] }> = {
  "llms-txt": {
    label: "llms.txt",
    plain: "A plain-text file a site publishes to tell AI models what it is about and where its real content lives.",
    more: "A welcome sign written for machines instead of people. About 1 in 18 of the top sites has one.",
  },
  mcp: {
    label: "MCP",
    plain: "Model Context Protocol: a common plug shape that lets an AI assistant use an outside tool or data source.",
    more: "It won the tool layer the way USB won cables. One protocol, and everything speaks it.",
  },
  x402: {
    label: "x402",
    plain: "A way for software to pay software, a few cents at a time.",
    more: 'It revives an unused "payment required" code from the early web, so a bot can pay for a page instead of being blocked.',
  },
  "robots-txt": {
    label: "robots.txt",
    plain: "A file at the root of a site listing which automated visitors may fetch what.",
    more: "A posted rule with no lock behind it. Polite crawlers obey it; rude ones ignore it and nothing stops them.",
  },
  sitemap: {
    label: "sitemap.xml",
    plain: "A machine-readable table of contents listing every page a site wants found.",
  },
  "dns-aid": {
    label: "DNS-AID",
    plain: "A proposed way to announce, in the internet's phone book, that a domain offers services built for AI agents.",
    more: "Proposed in 2026 and barely deployed anywhere, so a site failing this check is in almost everyone's company.",
  },
  "link-headers": {
    label: "Link headers",
    alt: ["Link relations"],
    plain: 'Pointers a server attaches to a response saying "the site map is here, the docs are there."',
    more: "A machine reads them without downloading or parsing the page itself.",
  },
  "md-nego": {
    label: "Markdown negotiation",
    alt: ["text/markdown"],
    plain: "Serving the same page as clean, plain text when a machine asks for it, while people still get the normal page.",
    more: "Far cheaper for a model to read, and much harder for it to misread.",
  },
  "content-signals": {
    label: "Content Signals",
    alt: ["Content-Signal"],
    plain: "Lines in a site's robots file saying what a crawler may DO with the content: train on it, answer questions with it, or only index it.",
  },
  dnssec: {
    label: "DNSSEC",
    plain: "Cryptographic signing for the internet's phone book, so the answer you get back cannot be forged along the way.",
  },
  token: {
    label: "tokens",
    plain: "The unit AI models read and bill by, roughly three-quarters of a word.",
    more: "Messy HTML burns far more of them than clean text, which is why the same page can cost wildly different amounts to read.",
  },
  agent: {
    label: "agent",
    plain: "Software that acts on your behalf: it reads, decides, and does.",
  },
  bot: {
    label: "bots",
    alt: ["bot", "crawlers", "crawler"],
    plain: "Automated visitors. They request pages like a browser does, but nobody is watching the screen.",
    more: "They are feeding a search index or an AI model. As of 2026 they make more of the web's requests than people do.",
  },
  "browser-run": {
    label: "Browser Run",
    plain: "This page's own term: fetching the URL with a real headless Chrome, so the site's JavaScript actually runs.",
    more: "A plain fetch sees only the file the server sent. Many sites look empty until the JavaScript fills them in.",
  },

  // ── the umbrella terms ────────────────────────────────────
  // These sit ABOVE the schemes below, and they were the gap: someone meeting
  // "JSON-LD" cold has usually never met "structured data" or "entity" either,
  // so the scheme definitions were leaning on vocabulary the reader was missing.
  // Defining the umbrella once lets each scheme stay one sentence about what
  // makes IT different, which is the shape those definitions already wanted.
  "semantic-web": {
    label: "semantic web",
    alt: ["semantic-web"],
    plain: "The 2000s project to have every site publish its facts in one shared format, so software could answer questions across the whole web.",
    more: "It asked publishers to do the work up front. Most never did, and models now read the human page and pay the difference.",
  },
  "structured-data": {
    label: "structured data",
    plain: "Facts a page states about itself in a fixed format, instead of leaving a reader to work them out from the writing.",
    more: "The price, the author, the date. A person picks those out of the layout; software needs them written down separately.",
  },
  entity: {
    label: "entity",
    alt: ["entities"],
    plain: "A specific thing a page is about: a person, a product, an event, a place.",
    more: "Naming one outright is what lets software tell two people with the same name apart.",
  },
  rdf: {
    label: "RDF",
    alt: ["RDF triples", "triples"],
    plain: "A way of writing every fact as three parts: a thing, one of its properties, and the value.",
    more: '"This page, author, Ada" is one triple. Chain enough of them and the result is something software can query.',
  },
  markup: {
    label: "markup",
    plain: "The tags wrapped around a page's words saying what each part is: a heading, a link, an image, a paragraph.",
    more: "It carries no meaning of its own. A heading is marked as a heading whether it says anything or not.",
  },
  parser: {
    label: "parser",
    plain: "The piece of software that reads a file and works out its structure before anything else can use it.",
  },
  w3c: {
    label: "W3C",
    plain: "The World Wide Web Consortium, the body that has published the web's core standards since 1994.",
    more: "It writes the specification. Whether browsers and sites then implement it is a separate question, and often the answer is no.",
  },
  "meta-tags": {
    label: "meta tags",
    alt: ["meta tag"],
    plain: "Lines in a page's header that describe it to software: a summary, an author, instructions for search engines.",
    more: "Invisible on screen, and still the first thing most automated visitors read.",
  },
  "rich-results": {
    label: "rich results",
    plain: "Search listings that show more than a blue link: star ratings, prices, cooking times, event dates.",
    more: "They are the payoff that got publishers to mark their pages up at all.",
  },
  indieweb: {
    label: "IndieWeb",
    plain: "A loose movement of people who publish on their own domains and wire the pieces together with small agreed conventions.",
    more: "It favors what one person can ship this weekend over what a committee can ratify.",
  },

  // ── the tagging schemes ─────────────────────────────────────────────────
  // Four ways to say the same thing, which is most of why none of them won.
  // Each definition stands alone rather than describing itself against the
  // others, because a reader meeting "RDFa" for the first time has not met
  // JSON-LD either.
  "json-ld": {
    label: "JSON-LD",
    plain: "A block of machine-readable facts a page carries about itself: who wrote it, what it sells, when it was published.",
    more: "A parser reads those facts straight off the page instead of inferring them from the prose around them.",
  },
  "schema-org": {
    label: "Schema.org",
    plain: "The shared vocabulary most structured data uses, so a recipe on one site and a recipe on another describe themselves the same way.",
    more: "Google, Microsoft, Yahoo and Yandex agreed on it in 2011, which is most of why it stuck.",
  },
  microdata: {
    label: "microdata",
    plain: "An older way of tagging facts by adding attributes to the page's existing HTML rather than shipping a separate block.",
    more: "It survives on plenty of older pages, and few new sites add it.",
  },
  rdfa: {
    label: "RDFa",
    plain: "Another in-page tagging scheme, from the era when the web tried to describe itself in one formal language.",
    more: "Rare on new pages and still common across academic and government sites.",
  },
  microformats: {
    label: "microformats",
    plain: "Ordinary CSS class names, agreed by convention, that mark a person, an event, or a link so software can pick it out.",
    more: "The lightest of the schemes here: no extra block, no vocabulary to look up.",
  },
  "open-graph": {
    label: "Open Graph",
    alt: ["Twitter card"],
    plain: "The handful of tags deciding what a link looks like when somebody pastes it into a chat app.",
    more: "The one piece of the semantic web nearly everybody shipped, because the payoff showed up the same afternoon.",
  },

  openapi: {
    label: "OpenAPI",
    plain: "A written description of a web API: every operation it offers, what each one takes, and what it gives back.",
    more: "Built so developers could generate client code from it. Models now read it to work out what they are allowed to call.",
  },
  "agent-card": {
    label: "agent card",
    alt: ["agent-card"],
    plain: "A small file at a known address describing what an automated service can do and how to talk to it.",
    more: "A business card left at the front door, so visiting software has something to read before it starts guessing.",
  },
  a2a: {
    label: "A2A",
    plain: "Agent2Agent: a protocol for two pieces of autonomous software to find each other and split a task between them.",
    more: "Announced in 2025 with 50-odd organizations behind it, and still far smaller in practice than the tool-calling layer.",
  },
  nlweb: {
    label: "NLWeb",
    plain: "A proposal that a site answer questions about itself in plain language, instead of making software read its pages first.",
  },
  webmcp: {
    label: "WebMCP",
    plain: "A way for a page to hand the browser a list of things it can do, so an assistant working in that tab can use them.",
    more: "The tools live inside the page the visitor already has open, rather than on a server somewhere else.",
  },
  "api-catalog": {
    label: "API catalog",
    alt: ["linkset"],
    plain: "A published index of every API a site offers, at a fixed address, so software can find them without being told where to look.",
  },

  oauth: {
    label: "OAuth",
    plain: "The sign-in handoff where you approve one app to do specific things on your behalf, and can withdraw that later.",
    more: 'It is what turns "this software can act as me" into a decision somebody made on purpose.',
  },
  "web-bot-auth": {
    label: "Web Bot Auth",
    plain: "A way for a bot to cryptographically prove it is the bot it claims to be, so a site can trust the name on the request.",
    more: "Without it, anything can call itself Googlebot, and plenty of things do.",
  },
  "user-agent": {
    label: "user agent",
    // The page's own prose spells it hyphenated everywhere ("six representative
    // crawler user-agents"), so the unhyphenated label alone never once matched
    // and this definition had been unreachable since it was written.
    alt: ["user-agents", "user-agent"],
    plain: "The name a visitor's software gives when it asks for a page. A browser, a crawler, or a model can each set its own.",
    more: "Nothing checks it, so an unverified name is a claim rather than evidence.",
  },
  "third-party": {
    label: "third-party",
    plain: "Everything a page loads from somebody other than the site you visited: ad networks, analytics, fonts, trackers.",
    more: "On a typical commercial page that is most of the weight and none of the words.",
  },

  "reader-mode": {
    label: "reader mode",
    alt: ["Readability", "extractor"],
    plain: "Software that guesses which part of a page is the article and throws away everything else.",
    more: "It does well on a news story and badly on anything that is not one, which is what makes the gap worth measuring.",
  },
  cdp: {
    label: "CDP",
    alt: ["Chrome DevTools Protocol"],
    plain: "The control channel Chrome's own developer tools speak, which lets software drive a browser and watch every request it makes.",
  },
  ech: {
    label: "ECH",
    plain: "Encrypted Client Hello: it hides which site you asked for from anyone watching the connection being set up.",
    more: "Without it the site's name travels in the clear even though everything after it is encrypted.",
  },
  "compression-dictionary": {
    label: "compression dictionary",
    plain: "A file the browser already holds that a server can compress against, so the next version arrives as a small patch.",
    more: "A repeat visit downloads the parts that changed rather than the whole page again.",
  },
};

// Wrap known glossary terms in the hover markup. Input MUST already be escaped:
// this inserts real tags, and it is only safe because esc() has already
// removed every < and > the source string could have carried.
//
// First occurrence per term per string, longest spelling first so "llms.txt" is
// never eaten by a shorter overlapping match. A term may carry `alt` spellings,
// because the checks say "Link relations" where the glossary says "Link headers"
// and one definition should serve both.
//
// Boundaries are hand-rolled: \b is useless against labels carrying dots, digits
// and slashes (llms.txt, x402, text/markdown). Leading guard is "not a word char,
// dot or dash". Trailing is TWO lookaheads, both load-bearing and both learned
// from a failing case:
//   (?!\w)    refuses llms.txtfoo, but must NOT include "-", or "DNSSEC-signed"
//             stops matching DNSSEC. A term used as a compound modifier is still
//             the term.
//   (?!\.\w)  refuses sitemap.xml.gz while still letting "robots.txt." at the end
//             of a sentence through, which the naive version got wrong.
export const LENS_SPELLINGS: Array<[string, string]> = Object.keys(LENS_GLOSSARY)
  .flatMap((key) => [LENS_GLOSSARY[key].label, ...(LENS_GLOSSARY[key].alt || [])].map((s): [string, string] => [key, s]))
  .sort((a, b) => b[1].length - a[1].length);
