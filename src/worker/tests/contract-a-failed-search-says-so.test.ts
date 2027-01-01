// ── a search that couldn't read its corpus says so ──────────────────────────
// Until 2027-01-01 a failed read of the search index answered "0 results" with
// a 200, cacheable, at every door: the page, both JSON APIs and the MCP tools.
import { spyOn } from "bun:test";
import { assert, test } from "../../../tools/tests/contract-shared.ts";
import { answerNoted } from "../lib/failure-note.ts";
import { callDataTool } from "../lib/tools.ts";
import { handleAsk } from "../nlweb.ts";
import { SEARCH_FAILED, _resetSearchIndex, handleSearch, handleSearchJson } from "../search.ts";
import { terminalToolFrame } from "../terminal.ts";

const DOWN = { ASSETS: { fetch: async () => new Response("down", { status: 503 }) } };
const UP = {
  ASSETS: {
    fetch: async (url: string) =>
      String(url).endsWith("/search-index.json")
        ? Response.json({ records: [{ url: "/a", title: "Needle", description: "", text: "", kind: "page" }] })
        : new Response(null, { status: 404 }),
  },
};
const ctx = { waitUntil() {} };
const ask = (path: string) => new Request(`https://aadhar.sh${path}`);

test("every HTTP door answers 503, cached a minute at most, notes why, and recovers on the next request", async () => {
  for (const [path, handler] of [
    ["/search.json?q=needle", handleSearchJson],
    ["/search?q=needle", handleSearch],
    ["/ask?query=needle&streaming=0", handleAsk],
    ["/ask?query=needle", handleAsk],
  ] as const) {
    _resetSearchIndex();
    const request = ask(path);
    const failed = await handler(request, DOWN, ctx);
    assert.equal(failed.status, 503, path);
    assert.doesNotMatch(failed.headers.get("cache-control") ?? "", /max-age=([1-9]\d{2,}|[7-9]\d)/, path);
    assert.match(await failed.text(), /couldn(&#39;|')t be read/, path);
    assert.equal(answerNoted(request)?.reason, "search_index_unreadable", path);

    const recovered = await handler(ask(path), UP, ctx);
    assert.equal(recovered.status, 200, path);
    assert.match(await recovered.text(), /Needle/, path);
  }
  _resetSearchIndex();
});

test("the MCP tools and the terminal say the search failed, and log it", async () => {
  _resetSearchIndex();
  const logged = spyOn(console, "error").mockImplementation(() => {});
  try {
    const mcp = new Request("https://aadhar.sh/mcp", { method: "POST" });
    assert.deepEqual(await callDataTool("search_site", { q: "needle" }, mcp, DOWN, ctx), { _error: SEARCH_FAILED });
    assert.deepEqual(await callDataTool("ask", { query: "needle" }, mcp, DOWN, ctx), { _error: SEARCH_FAILED });
    const { frame = "" } = await terminalToolFrame("finger", { pane: "search", q: "needle" }, mcp, DOWN, ctx);
    assert.match(frame, /search index couldn't be read/);
    assert.doesNotMatch(frame, /0 matches/);
    assert.equal(logged.mock.calls.length, 3);
  } finally {
    logged.mockRestore();
    _resetSearchIndex();
  }
});
