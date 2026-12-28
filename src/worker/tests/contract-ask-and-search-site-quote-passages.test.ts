// ── /ask and the MCP tools quote the passage that answers ────────────────────
// Both doors named the right page and left the answer behind: a 220-character
// snippet held it for 6 of 36 questions (tools/ask-facts-eval.ts). These ask a
// question whose answer sits past the snippet, on a page the ranking puts
// nowhere, through every format a client reads.
import { assert, context, schemaViolations, test } from "../../../tools/tests/contract-shared.ts";
import { buildPassagePack } from "../lib/passages.ts";
import { _resetSearchIndex } from "../search.ts";

const ANSWER = "I studied at the University of Chicago.";
const ABOUT = `# About\n\n${"Filler about nothing much. ".repeat(40)}\n\n${ANSWER}`;
const RECORDS = [
  { url: "/lwe/lean", title: "Where proofs went", description: "Lean", text: "proofs went", kind: "page" },
  { url: "/contact", title: "Contact", description: "Write to me", text: "email", kind: "utility" },
];
const PACK = buildPassagePack([
  { url: "/about", text: ABOUT },
  { url: "/lwe/lean", text: "Propositions are types." },
]);
const QUERY = "which university did he study at";

function env(pack: Uint8Array | null) {
  _resetSearchIndex();
  return {
    ASSETS: {
      fetch: async (url) => {
        if (String(url).endsWith("/passages.pack")) return pack ? new Response(pack.slice()) : new Response(null, { status: 404 });
        return String(url).endsWith("/search-index.json") ? Response.json({ version: 1, records: RECORDS }) : new Response(null, { status: 404 });
      },
    },
  };
}

async function ask(search: string, e = env(PACK), init?: RequestInit) {
  const { handleAsk } = await import("../nlweb.ts");
  return handleAsk(new Request(`https://aadhar.sh/ask${search}`, init), e);
}

async function callTool(name: string, args: Record<string, unknown>, e = env(PACK)) {
  const { handleSiteMcp } = await import("../mcp.ts");
  const response = await handleSiteMcp(
    new Request("https://aadhar.sh/mcp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    }),
    e,
    context(),
  );
  return (await response.json()).result;
}

test("/ask quotes the answer from a page its results left out", async () => {
  const payload = await (await ask(`?query=${encodeURIComponent(QUERY)}&streaming=0`)).json();
  assert.ok(!JSON.stringify(payload.results).includes(ANSWER));
  assert.deepEqual(payload.passages, [{ url: "https://aadhar.sh/about", text: ABOUT }]);
});

test("both streams carry the passages after the results", async () => {
  const legacy = await (await ask(`?query=${encodeURIComponent(QUERY)}`)).text();
  const messages = [...legacy.matchAll(/^data: (.*)$/gm)].map((m) => JSON.parse(m[1]));
  assert.deepEqual(
    messages.filter((m) => m.message_type === "passages").map((m) => m.content),
    [[{ url: "https://aadhar.sh/about", text: ABOUT }]],
  );
  assert.equal(messages.at(-1).message_type, "end-nlweb-response");

  const named = await (
    await ask("", env(PACK), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ query: { text: QUERY } }) })
  ).text();
  const events = [...named.matchAll(/^event: (.*)\ndata: (.*)$/gm)].map((m) => [m[1], JSON.parse(m[2])]);
  assert.deepEqual(events.at(-2), ["passages", { passages: [{ url: "https://aadhar.sh/about", text: ABOUT }] }]);
  assert.equal(events.at(-1)![0], "complete");
});

test("MCP search_site and ask return the passage in the text a model reads", async () => {
  const { DATA_TOOLS } = await import("../lib/tools.ts");
  for (const [name, args, url] of [
    ["search_site", { q: QUERY }, "/about"],
    ["ask", { query: QUERY }, "https://aadhar.sh/about"],
  ] as const) {
    const result = await callTool(name, args);
    assert.deepEqual(result.structuredContent.passages, [{ url, text: ABOUT }], name);
    assert.ok(result.content[0].text.includes(ANSWER), `${name}'s text block has no answer`);
    const schema = DATA_TOOLS.find((t) => t.name === name)!.outputSchema;
    assert.ok(schema.properties.passages, `${name} declares passages`);
    assert.deepEqual(schemaViolations(schema, result.structuredContent), []);
  }
});

test("without a pack, or with a damaged one, the page list still answers", async () => {
  const error = console.error;
  const logged: string[] = [];
  console.error = (line) => logged.push(String(line));
  try {
    for (const pack of [null, PACK.slice(0, -1)]) {
      const payload = await (await ask("?query=proofs&streaming=0", env(pack))).json();
      assert.deepEqual(payload.passages, []);
      assert.equal(payload.results[0].url, "https://aadhar.sh/lwe/lean");
    }
  } finally {
    console.error = error;
  }
  assert.equal(logged.length, 1, "a missing pack is dev and says nothing; a damaged one says so");
  assert.match(logged[0], /passages\.pack is unreadable/);
});
