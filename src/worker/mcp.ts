import { cappedRequestBody, jsonResponse } from "./lib/http.ts";
import { deadline } from "./lib/cache.ts";
import { readResponseCapped } from "./lib/crawl.ts";
import type { Env } from "./lib/env.ts";
import { imageCompare, imageInspect, imageTransform, photoRecipe } from "./image-tools.ts";
import { DATA_TOOLS, DATA_TOOL_NAMES, callDataTool, sharedSchema } from "./lib/tools.ts";
import { arr, bool, int, nullStr, obj, str } from "./lib/public-api.ts";
import { captureRepresentation, compareRepresentation, readRepresentation } from "./representation.ts";
import { terminalToolFrame } from "./terminal.ts";
import { frameText } from "./lib/tui.ts";
import { radarFrame, readSamples } from "./radar.ts";
import { AGENT_SURFACES } from "./lib/site-manifest.ts";
import { CACHE_EMPTY, CACHE_LIVE, CACHE_STATIC, mcpBatchRefusal, mcpCorsHeaders, mcpError, mcpHttpStatus, mcpRequest, mcpServer } from "./lib/mcp-protocol.ts";
import { mcpTool } from "./lib/mcp-tools.ts";
import type { ToolDefinition } from "./lib/mcp-tools.ts";
import { previewToolRefusal } from "./lib/preview.ts";
import { overBudget } from "./lib/ratelimit.ts";
import { asRecord, asText } from "./lib/parse.ts";

// DUAL-ERA. The wire rules (versions, `_meta` keys, resultType, cache hints,
// error codes, the header check) live in lib/mcp-protocol.ts because
// /serendipity/mcp is a second MCP server on this same origin and the two must
// not drift into different dialects. That file carries the full argument; what
// matters here is that a request with modern `_meta` is served statelessly
// under 2026-07-28 and an `initialize` request selects legacy semantics. This
// server was stateless from the start, which is what the new revision assumes.
//
// Exported because the published server card is a PROJECTION of this server,
// not a second hand-maintained description of it. tools/gen-mcp-cards.ts
// imports these two, so the card cannot claim an identity the Worker does not
// report at `initialize`.
export const SITE_MCP_SERVER_INFO = { name: "aadhar.sh", title: "Aadharsh Site", version: "2.1.0" };
export const SITE_MCP_CAPABILITIES = { tools: {}, resources: {} };
const SITE_MCP_INSTRUCTIONS =
  "Bounded public utilities for aadhar.sh: search, music, photos, coffee availability, Change Radar, Lens, ephemeral image inspection/transforms, exact published-photo recipe matching, and an HTTP representation vault. Image inputs are not persisted; the vault stores normalized headers, metadata, and body digests only. resources/list enumerates the site's public pages; resources/read fetches one. No private data is exposed.";

const MCP = mcpServer({
  // Self-reported and explicitly NOT a security signal — the spec says clients
  // should not change behavior on it. Display, logging, debugging.
  serverInfo: SITE_MCP_SERVER_INFO,
  capabilities: SITE_MCP_CAPABILITIES,
  instructions: SITE_MCP_INSTRUCTIONS,
});

// Which cache hint each surface earns. Tools are a static array in this file and
// resources are projected from site-manifest.json, so both change exactly at
// deploy; resources/read fetches a live page; prompts are permanently empty.
const CACHE_TOOLS = CACHE_STATIC;
const CACHE_RESOURCES = CACHE_STATIC;
const CACHE_READ = CACHE_LIVE;
const CACHE_PROMPTS = CACHE_EMPTY;

const terminalFrameSchema = { type: "string", description: "Rendered 80-column terminal frame as plain text" };
const terminalOutputSchema = {
  type: "object",
  properties: {
    frame: terminalFrameSchema,
    url: { type: "string", description: "Site-relative path and query string for reopening the terminal view" },
  },
  required: ["frame", "url"],
};

// The three image tools read their input through one function
// (resolveImageInput in image-tools.ts), so they share one description of it.
const imageInputProperties = {
  image_data: { type: "string", description: "base64 image bytes, optionally as a data URL, up to 8 MiB. Takes precedence over source_url." },
  mime_type: { type: "string", description: "image MIME type of image_data, such as image/png; read from the data URL when omitted" },
  source_url: { type: "string", description: "public HTTP(S) image URL to fetch when image_data is not given, up to 8 MiB" },
};
const imagePresetSchema = {
  type: "string",
  enum: ["web", "thumbnail", "universal", "og"],
  description: "explicit fields override it: web 1600w AVIF q82, thumbnail 600x600 cover AVIF q84, universal 1600w JPEG q84, og 1200x630 cover JPEG q82",
};
const imageFitSchema = {
  type: "string",
  enum: ["cover", "contain", "crop", "scale-down", "pad", "squeeze"],
  description: "how the image fills width x height, with Cloudflare Images' fit semantics",
};

// The hosted tools' results, read from image-tools.ts (imageReceipt, photoRecipe)
// and representation.ts (rowForOutput and the three vault functions). No REST
// operation returns them, so the shapes live beside the tools.
// contract-mcp-schemas-are-complete runs each tool once and checks its
// structuredContent against these.
const intOrNull = (description: string) => ({ ...int(description), type: ["integer", "null"] });
const IMAGE_FORMATS = ["avif", "webp", "jpeg"];
const imageReceiptSchema = (operation: string, extra: Record<string, unknown>, required: string[] = []) =>
  obj(
    {
      input: obj(
        {
          source: str("Which input was used.", { enum: ["image_data", "source_url"] }),
          url: nullStr("The final URL after redirects, for source_url; null for image_data."),
          bytes: int("Input size in bytes."),
          mimeType: str("The input's MIME type."),
          sha256: str("Hex SHA-256 of the input bytes."),
        },
        ["source", "bytes", "mimeType", "sha256"],
      ),
      output: {
        type: ["object", "null"],
        description: "The single encoded output, for image_transform; null otherwise.",
        properties: {
          bytes: int("Output size in bytes."),
          mimeType: str("The output's MIME type."),
          sha256: str("Hex SHA-256 of the output bytes, the same bytes as the image content block."),
          quality: int("The encoder quality used, 1 to 100."),
        },
      },
      engine: str("The encoder: always cloudflare-images.", { const: "cloudflare-images" }),
      persistence: str("Always ephemeral: nothing is stored.", { const: "ephemeral" }),
      info: {
        type: ["object", "null"],
        description: "What the Images binding read from the input.",
        properties: {
          format: str("The detected format."),
          width: int("Width in pixels."),
          height: int("Height in pixels."),
          fileSize: int("Size in bytes."),
          animated: bool("True for an animated image."),
        },
      },
      operation: str("Which tool produced the receipt.", { const: operation }),
      ...extra,
    },
    ["input", "output", "engine", "persistence", "info", "operation", ...required],
  );
const snapshotSchema = (description: string) =>
  obj(
    {
      id: str("The snapshot id, for representation_read and representation_compare."),
      url: str("The URL requested."),
      profile: str("The request profile used: browser, bot, markdown or identity."),
      observedAt: str("When it was fetched.", { format: "date-time" }),
      finalUrl: str("The URL after redirects."),
      status: int("HTTP status."),
      contentType: nullStr("Content-Type without parameters."),
      contentEncoding: nullStr("Content-Encoding header."),
      contentLength: intOrNull("Content-Length header, as a number."),
      cacheControl: nullStr("Cache-Control header."),
      vary: nullStr("Vary header."),
      etag: nullStr("ETag header."),
      lastModified: nullStr("Last-Modified header."),
      server: nullStr("Server header."),
      age: nullStr("Age header."),
      cfCacheStatus: nullStr("CF-Cache-Status header."),
      bodyBytes: int("Body bytes read, up to the cap."),
      bodyHash: nullStr("Hex SHA-256 of the body bytes read."),
      truncated: bool("True when the body passed the read cap."),
      title: nullStr("The HTML title, for an HTML body."),
      wordCount: intOrNull("Words in a text body; null for a binary one."),
    },
    ["id", "url", "profile", "observedAt", "status"],
    description,
  );
const PERSISTENCE = str("What the vault keeps: normalized headers, metadata, and body digests only.");

const HOSTED_TOOLS = [
  {
    name: "image_inspect",
    annotations: { readOnlyHint: true },
    description:
      "Inspect an image's format, dimensions, byte size and whether it is animated, from bytes you send or a public URL. Returns a receipt with the input's size and SHA-256 and what Cloudflare Images read. Use it before image_transform to see what you have. Image bytes are processed ephemerally and are not stored.",
    inputSchema: {
      type: "object",
      properties: imageInputProperties,
    },
    outputSchema: imageReceiptSchema("inspect", {}),
  },
  {
    name: "image_transform",
    annotations: { readOnlyHint: true },
    description:
      "Resize, re-encode or rotate one image through Cloudflare Images, from a preset or explicit width, height, fit, format and quality. Returns the transformed image inline plus a receipt of exact input and output bytes and hashes. Use it to make a web-ready copy. The output is ephemeral.",
    inputSchema: {
      type: "object",
      properties: {
        ...imageInputProperties,
        preset: imagePresetSchema,
        width: { type: "integer", minimum: 1, maximum: 2400, description: "output width in pixels" },
        height: { type: "integer", minimum: 1, maximum: 2400, description: "output height in pixels" },
        fit: imageFitSchema,
        format: { type: "string", enum: ["avif", "webp", "jpeg"], description: "output format; defaults to the preset's, else avif" },
        quality: { type: "integer", minimum: 1, maximum: 100, description: "encoder quality; defaults to the preset's, else 84" },
        rotate: { type: "integer", enum: [0, 90, 180, 270], description: "clockwise rotation in degrees" },
      },
    },
    outputSchema: imageReceiptSchema(
      "transform",
      {
        preset: nullStr("The preset applied, or null."),
        transform: obj(
          {
            width: int("Width requested."),
            height: int("Height requested."),
            fit: str("Fit requested."),
            rotate: int("Rotation requested."),
          },
          undefined,
          "The resize options sent to Images; a key is absent when neither the call nor the preset set it.",
        ),
      },
      ["preset", "transform"],
    ),
  },
  {
    name: "image_compare",
    annotations: { readOnlyHint: true },
    description:
      "Encode one image into up to three format variants (AVIF, WebP, JPEG) at the same size and quality, and return each variant inline plus a receipt of exact byte sizes, hashes and the smallest format. Use it to pick a delivery format by bytes. It does not score visual quality.",
    inputSchema: {
      type: "object",
      properties: {
        ...imageInputProperties,
        formats: {
          type: "array",
          maxItems: 3,
          items: { type: "string", enum: ["avif", "webp", "jpeg"] },
          description: "output formats to encode, one variant each; defaults to all three",
        },
        preset: {
          ...imagePresetSchema,
          description:
            "sets size, fit, and quality; each variant keeps its format: web 1600w q82, thumbnail 600x600 cover q84, universal 1600w q84, og 1200x630 cover q82",
        },
        width: { type: "integer", minimum: 1, maximum: 2400, description: "output width in pixels, applied to every variant" },
        height: { type: "integer", minimum: 1, maximum: 2400, description: "output height in pixels, applied to every variant" },
        fit: imageFitSchema,
        quality: { type: "integer", minimum: 1, maximum: 100, description: "encoder quality for every variant; defaults to the preset's, else 84" },
      },
    },
    outputSchema: imageReceiptSchema(
      "compare",
      {
        preset: nullStr("The preset requested, or null."),
        variants: arr(
          obj(
            {
              format: str("The variant's format.", { enum: IMAGE_FORMATS }),
              mime: str("The variant's MIME type."),
              quality: int("The encoder quality used."),
              sha256: str("Hex SHA-256 of the variant, the same bytes as its image content block."),
            },
            ["format", "mime", "quality", "sha256"],
          ),
          "One entry per encoded format, in request order.",
        ),
        recommendation: nullStr("The format of the smallest variant."),
        note: str("What the comparison does not measure."),
      },
      ["variants", "recommendation"],
    ),
  },
  {
    name: "photo_recipe",
    annotations: { readOnlyHint: true },
    description:
      "Return the exact public EXIF and Fuji recipe for a named archive photo, an archive URL, or the exact bytes of a published thumbnail. Use it to learn how a photo on aadhar.sh was shot. Returns matched false with a reason for anything else, since visual lookalikes are not treated as matches.",
    inputSchema: {
      type: "object",
      properties: {
        stem: { type: "string", description: "published photo stem, the archive's id for a photo, as photo_query returns it" },
        source_url: {
          type: "string",
          description: "an aadhar.sh archive URL: /images/full/<file>, /i/<stem>.<hash>.avif or .jpg, or /i/<stem>-400.<hash>.avif",
        },
        image_data: { type: "string", description: "base64 bytes from a published thumbnail" },
      },
    },
    outputSchema: obj(
      {
        matched: bool("True when the input named a published photo exactly."),
        inputSha256: str("On a miss by bytes, the SHA-256 that matched nothing."),
        reason: str("On a miss, why nothing was returned."),
        input: {
          type: ["object", "null"],
          description: "The SHA-256 of image_data on a byte match; null otherwise.",
          properties: { sha256: str("Hex SHA-256.") },
        },
        photo: obj(
          {
            stem: str("The photo's stem."),
            matchKind: str("How it matched: stem, archive-url or published-thumbnail."),
            matchedTier: nullStr("The thumbnail tier that matched (a AVIF, j JPEG, s small), or null."),
            full: nullStr("Site path of the full-size original."),
            thumb: obj(
              {
                avif: nullStr("Path of the AVIF thumbnail."),
                jpg: nullStr("Path of the JPEG thumbnail."),
                small: nullStr("Path of the 400 px AVIF."),
                xs: nullStr("Path of the 200 px AVIF."),
              },
              undefined,
              "Content-addressed thumbnail paths.",
            ),
            alt: str("The photo's alt text."),
            // An empty schema until the generator writes the component, which
            // contract-mcp-schemas-are-complete reports as a node with no type.
            metadata: sharedSchema("PhotoMetadata") ?? {},
          },
          ["stem", "matchKind", "thumb", "alt", "metadata"],
        ),
        note: str("What a match requires."),
      },
      ["matched"],
    ),
  },
  {
    // The two vault WRITERS, and the only tools on this server that are not
    // read-only. Each call persists a fresh snapshot row keyed by a new id, so
    // neither is idempotent either: calling twice leaves two observations, which
    // is the point of a vault. Nothing is destroyed, hence destructiveHint stays
    // false. Saying so here rather than in lib/mcp-tools.ts keeps the claim
    // beside the INSERT that decides it.
    //
    // The write is ALSO stated in the description, which reads as redundant and
    // is not. Cloudflare's WebMCP bridge builds its registerTool() call from
    // exactly {name, description, inputSchema, execute}, so `annotations` is
    // dropped on the way to the browser and these two arrive looking like every
    // read-only tool (measured 2026-08-07 against the shipped bridge.js, by
    // shimming document.modelContext and capturing all 24 registrations). The
    // field is not the API's limit — developers.cloudflare.com hand-rolls its
    // own registration on the same API and passes both `title` and
    // `annotations` — it is this bridge not forwarding them. Description is the
    // one field that survives, so the claim rides there too. Delete the prose
    // only once a bridge is observed forwarding annotations.
    name: "representation_capture",
    description:
      "Capture bounded public HTTP representations under browser, bot, Markdown, or identity request profiles and store only normalized headers, metadata, and body digests. Writes: each call persists a new snapshot row, so this tool is not read-only and not idempotent.",
    annotations: { readOnlyHint: false, idempotentHint: false },
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", description: "public HTTP(S) URL to capture" },
        profiles: {
          type: "array",
          maxItems: 4,
          items: { type: "string", enum: ["browser", "bot", "markdown", "identity"] },
          description: "request profiles to capture, one snapshot each; defaults to browser, markdown, and identity",
        },
      },
      required: ["url"],
    },
    outputSchema: obj(
      {
        url: str("The URL fetched."),
        profiles: arr(str(), "The profiles fetched, in order."),
        persistence: PERSISTENCE,
        snapshots: arr(
          {
            anyOf: [
              snapshotSchema("A stored snapshot."),
              obj(
                { url: str("The URL requested."), profile: str("The profile that failed."), error: str("Why the fetch failed.") },
                ["url", "profile", "error"],
                "A profile that failed; nothing was stored for it.",
              ),
            ],
          },
          "One entry per profile, in order.",
        ),
      },
      ["url", "profiles", "persistence", "snapshots"],
    ),
  },
  {
    name: "representation_read",
    annotations: { readOnlyHint: true },
    description:
      "Read one stored HTTP representation snapshot from the vault by id, as representation_capture or representation_compare returned it. Returns its status, normalized headers, body size and digest, title and word count. Raw response bodies are never returned because they are never stored.",
    inputSchema: {
      type: "object",
      properties: { snapshot_id: { type: "string", description: "snapshot id that representation_capture returned" } },
      required: ["snapshot_id"],
    },
    outputSchema: obj({ snapshot: snapshotSchema("The stored snapshot."), persistence: PERSISTENCE }, ["snapshot", "persistence"]),
  },
  {
    name: "representation_compare",
    description:
      "Refetch the same HTTP representation profile, compare it with a stored snapshot, and persist the new normalized observation. Writes: each call persists a new snapshot row, so this tool is not read-only and not idempotent.",
    annotations: { readOnlyHint: false, idempotentHint: false },
    inputSchema: {
      type: "object",
      properties: {
        snapshot_id: { type: "string", description: "stored snapshot id to compare against" },
        url: { type: "string", description: "optional replacement URL, otherwise the snapshot URL" },
      },
      required: ["snapshot_id"],
    },
    outputSchema: obj(
      {
        url: str("The URL refetched."),
        profile: str("The stored snapshot's profile, reused for the refetch."),
        previousSnapshotId: str("The snapshot compared against."),
        snapshotId: str("The new snapshot's id."),
        changed: bool("True when any compared field differs."),
        changes: {
          type: "object",
          description: "Each field that differs, keyed by its stored column name, with its before and after values.",
          additionalProperties: obj(
            {
              before: { type: ["string", "integer", "null"], description: "The stored value." },
              after: { type: ["string", "integer", "null"], description: "The refetched value." },
            },
            ["before", "after"],
          ),
        },
        before: snapshotSchema("The stored snapshot."),
        after: snapshotSchema("The new snapshot."),
        persistence: PERSISTENCE,
      },
      ["url", "profile", "previousSnapshotId", "snapshotId", "changed", "changes", "before", "after", "persistence"],
    ),
  },
] satisfies ToolDefinition[];

// Its own array so `satisfies` checks each one: spread beside DATA_TOOLS,
// which is typed any, these would be checked as nothing.
const TERMINAL_TOOLS = [
  // ── the terminal programs ───────────────────────────────────────────────
  // These return a rendered 80-column FRAME as text, not a record. That is the
  // point rather than a limitation: the frame names its own controls, so a
  // caller learns the program by reading one instead of by being handed a
  // schema. Every frame also returns the `url` that produced it, which is the
  // whole state — resume, fork, or hand it to somebody else by passing it back.
  //
  // The structured twins already exist beside these (search_site, photo_query,
  // lens_inspect). A caller that wants fields should use those; these are for
  // the caller that wants to EXPLORE, and for the human reading over its
  // shoulder. Frames are never coloured here: an ANSI escape in a context
  // window is noise the model then has to be robust to.
  {
    name: "finger",
    annotations: { readOnlyHint: true },
    outputSchema: terminalOutputSchema,
    description:
      "Look up who runs aadhar.sh, as a drivable terminal program. Panes: overview, writing, reading, listening, photos, around, coffee, deploys, search. Send `keys` to move (1-9 pane, j/k cursor, <cr> open, h back, ? help) and pass the returned `url`'s params back to continue. Returns a rendered 80-column frame.",
    inputSchema: {
      type: "object",
      properties: {
        keys: { type: "string", description: 'a key sequence, up to 32 keys, e.g. "2jj<cr>"' },
        pane: {
          type: "string",
          enum: ["overview", "writing", "reading", "listening", "photos", "around", "coffee", "deploys", "search"],
          description: "Pane to show before applying keys",
        },
        cursor: { type: "integer", minimum: 0, maximum: 4999, description: "Zero-based row to select before applying keys" },
        open: { type: "string", description: "id of the row to open (slug, index, or version number)" },
        q: { type: "string", description: "query for the search pane" },
      },
    },
  },
  {
    name: "photos",
    annotations: { readOnlyHint: true },
    outputSchema: terminalOutputSchema,
    description:
      "Browse the published photo archive as a terminal frame, filterable by caption, film simulation, body, and lens. Opening a frame shows its exposure and the in-camera recipe it was shot with. Send `keys` (j/k cursor, <cr> open, n/p page).",
    inputSchema: {
      type: "object",
      properties: {
        keys: { type: "string", description: "Key sequence, such as j<cr> to move down and open a photo" },
        q: { type: "string", description: "Text to find in the archive" },
        film: { type: "string", description: "Filter by Fuji film simulation, such as Classic Chrome" },
        camera: { type: "string", description: "Filter by camera body" },
        lens: { type: "string", description: "Filter by lens model" },
        page: { type: "integer", minimum: 0, maximum: 200, description: "Zero-based results page" },
        cursor: { type: "integer", minimum: 0, maximum: 4999, description: "Zero-based row to select before applying keys" },
        open: { type: "string", description: "photo stem to open" },
      },
    },
  },
  {
    // The one tool here whose INPUT this server cannot produce. An agent with a
    // shell has an antenna; this origin does not. So the agent samples and this
    // draws. radar.ts's header says why a hosted radar is otherwise dishonest.
    name: "radar",
    annotations: { readOnlyHint: true },
    outputSchema: {
      type: "object",
      properties: {
        frame: terminalFrameSchema,
        sources: { type: "integer", minimum: 0, description: "Number of signal samples accepted for rendering" },
      },
      required: ["frame", "sources"],
    },
    description:
      "Render signal readings you have already measured (wifi/Bluetooth RSSI) as a terminal instrument: concentric strength bands, a meter and trend per source, and findphone's field calibration (-45 arm's reach, -60 same table, -72 same room). This origin has no antenna and does not sense anything; you supply the samples. Nothing is stored. Angles in the plot are decorative because RSSI carries no bearing.",
    inputSchema: {
      type: "object",
      properties: {
        samples: {
          type: "array",
          maxItems: 40,
          description: "signal readings you measured, one per source",
          items: {
            type: "object",
            properties: {
              name: { type: "string", description: "Label for the signal source" },
              rssi: { type: "number", description: "dBm, negative; e.g. -58" },
              kind: { type: "string", description: "optional tag, e.g. wifi or ble" },
              history: { type: "array", items: { type: "number" }, description: "optional trailing readings for the trend" },
            },
            required: ["name", "rssi"],
          },
        },
        source: { type: "string", description: "optional label for what did the sampling" },
      },
      required: ["samples"],
    },
  },
  {
    name: "encode",
    annotations: { readOnlyHint: true },
    outputSchema: terminalOutputSchema,
    description:
      "Read a JPEG or AVIF at a URL and report what its encoder actually did: chroma subsampling, baseline vs progressive and the scan count, an estimated quality with the deviation from the IJG Annex K table shown, AVIF bit depth, and whether ICC/EXIF/XMP is riding along. NO PIXELS ARE DECODED — every fact comes from the container — so this works on files a Worker could never decode.",
    inputSchema: { type: "object", properties: { url: { type: "string", description: "public URL of a JPEG or AVIF to read; omit it for the intro frame" } } },
  },
  {
    name: "agent_ready",
    annotations: { readOnlyHint: true },
    outputSchema: terminalOutputSchema,
    description:
      "Grade how much of an origin a machine can actually use: llms.txt, a markdown twin, an agent card, an API catalog, and a real tools/list against its MCP server. Doors are COUNTED, never scored — a check that could not run is reported as unreadable rather than as a failure. Called with no url it audits aadhar.sh itself and prints what building that cost in files and lines.",
    inputSchema: { type: "object", properties: { url: { type: "string", description: "origin or page URL to grade; omit it to audit aadhar.sh" } } },
  },
  {
    name: "dict",
    annotations: { readOnlyHint: true },
    outputSchema: terminalOutputSchema,
    description:
      "Will a browser ever actually use the compression dictionary a URL is serving? Compression dictionaries fail in total silence — Chromium declines to register a perfectly good one because of a cache directive, with no warning anywhere. Returns a rendered frame grading every registration rule, plus whether a delta-serving response varies on available-dictionary. Same route as /dict.",
    inputSchema: {
      type: "object",
      properties: { url: { type: "string", description: "URL serving the compression dictionary to grade; omit it for the intro frame" } },
    },
  },
  {
    name: "cache",
    annotations: { readOnlyHint: true },
    outputSchema: terminalOutputSchema,
    description:
      "Does a URL's ETag ever actually 304? A BEHAVIORAL probe rather than a header read: fetches twice to see whether the validator survives two identical requests, then replays it with If-None-Match and reports what the origin did. Also checks Accept negotiation against Vary. Returns a rendered frame. Same route as /cache.",
    inputSchema: {
      type: "object",
      properties: { url: { type: "string", description: "public URL to probe for ETag and 304 behavior; omit it for the intro frame" } },
    },
  },
  {
    name: "lens",
    annotations: { readOnlyHint: true },
    outputSchema: terminalOutputSchema,
    description:
      "Inspect one public HTTP(S) URL and render the observation as a terminal frame: readability, agent doors, and what a single scan costs to read. Same rate limit and same refusals as lens_inspect; use lens_inspect instead if you want the fields rather than the frame.",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", description: "public HTTP(S) URL to inspect" },
        doors: {
          type: "boolean",
          description:
            "also READ behind the agent doors: llms.txt, the markdown twin, the agent card, and a real tools/list on their MCP server (listed, never called)",
        },
      },
      required: ["url"],
    },
  },
] satisfies ToolDefinition[];
const MCP_TOOL_DEFINITIONS = [...DATA_TOOLS, ...HOSTED_TOOLS, ...TERMINAL_TOOLS];

export const MCP_TOOLS = MCP_TOOL_DEFINITIONS.map((tool) => mcpTool(tool));

// Public surfaces projected from the generated agent catalog. Names are stable
// paths; absolute URIs let clients dereference them directly. Listing describes
// the surface registry, while resources/read can refuse an unavailable page.
const MCP_RESOURCE_TYPES = new Map(AGENT_SURFACES.map((s) => [s.path, s.mimeType]));
function mcpResources(origin) {
  return AGENT_SURFACES.map((s) => ({
    uri: origin + s.path,
    name: s.path,
    title: s.title,
    description: s.description,
    mimeType: s.mimeType,
  }));
}

// Read the public page through the local dispatcher, with no caller credentials
// or query-driven work. A resource is complete or unreadable, never a silently
// clipped prefix. 512 KiB accommodates the listed pages, including Horizon.
async function readResource(uri: unknown, request: Request, env: Env) {
  const resourceUri = asText(uri);
  const selfFetch = env.SELF_FETCH;
  if (!resourceUri || !selfFetch) return null;
  let target;
  try {
    target = new URL(resourceUri);
  } catch {
    return null;
  }
  const origin = new URL(request.url).origin;
  const resourceType = MCP_RESOURCE_TYPES.get(target.pathname);
  if (target.origin !== origin || !resourceType) return null;
  const ctrl = new AbortController();
  const read = async () => {
    const res = await selfFetch(
      new Request(origin + target.pathname, {
        headers: { "user-agent": "AadharshBot/1.0 (+https://aadhar.sh/bot)", accept: resourceType },
        redirect: "manual",
        signal: ctrl.signal,
      }),
    );
    if (!res.ok || ctrl.signal.aborted) {
      void res.body?.cancel().catch(() => {});
      return null;
    }
    const mimeType = (res.headers.get("content-type") || resourceType).split(";")[0].trim();
    const { text, truncated } = await readResponseCapped(res, 512 * 1024, ctrl.signal);
    return truncated ? null : { uri: resourceUri, mimeType, text };
  };
  try {
    return await deadline(read(), 8000, null, () => ctrl.abort());
  } catch {
    return null;
  }
}

function errorResult(message) {
  return { _error: String(message).slice(0, 400) };
}

// The five tools that spend something the caller does not own: a fetch of a URL
// they named, an Images transform, or a row in the vault. FIVE buckets rather
// than one shared one, because the ceilings differ by 5x and they differ for a
// reason: image_inspect on inlined base64 is one binding call and no subrequest,
// while representation_capture is up to four third-party fetches and four D1
// writes. A single bucket has to pick one number, and either choice is wrong at
// one end of that range.
//
// `what` lives here so the 429 quotes a ceiling it cannot disagree with; `max`
// is mirrored in cloudflare.config.ts's rate-limit bindings, and
// contract-lens-per-ip-crawl-budgets pins the pair.
export const MCP_BUDGETS = {
  imageInspect: { binding: "MCP_RL_IMAGE_INSPECT", max: 20, what: "Image inspections" },
  imageTransform: { binding: "MCP_RL_IMAGE_TRANSFORM", max: 8, what: "Image transforms" },
  imageCompare: { binding: "MCP_RL_IMAGE_COMPARE", max: 4, what: "Image comparisons" },
  reprCapture: { binding: "MCP_RL_REPR_CAPTURE", max: 4, what: "Representation captures" },
  reprCompare: { binding: "MCP_RL_REPR_COMPARE", max: 8, what: "Representation comparisons" },
};

const budgetRefusal = (budget) => errorResult(`${budget.what} are rate-limited to ${budget.max}/min.`);

// The three underscore fields are the CONTRACT between callTool and the
// dispatcher in handleSiteMcp: _unknown means no such tool, _error means the tool ran and
// failed (a result with isError, never a JSON-RPC error), and _mcp means the
// tool already shaped its own MCP content. Declared here because a tool that
// returns a plain payload returns none of them, so inference sees only the
// happy shape and the dispatcher's reads look like typos.
type ToolOutcome = Record<string, any> & {
  _unknown?: boolean;
  _error?: string;
  _mcp?: { content: unknown; structured?: unknown };
};

async function callTool(name, args, request, env, ctx): Promise<ToolOutcome> {
  args = asRecord(args) || {};
  if (DATA_TOOL_NAMES.has(name)) return callDataTool(name, args, request, env, ctx);

  // The frame tools share one implementation (terminalToolFrame), because the
  // HTTP route and the tool are the same program read through different doors.
  // `lens` does NOT get its own rate-limit check here: its frame runs the same
  // LENS_INSPECT spec lens_inspect does, so the ceiling is shared whichever
  // door you knock on (the crawl-tool note in lib/tools.ts states the rule).
  if (name === "finger") return terminalToolFrame("finger", args, request, env, ctx);
  if (name === "photos") return terminalToolFrame("photos", args, request, env, ctx);
  if (name === "lens") return terminalToolFrame("lens", args, request, env, ctx);
  if (name === "encode") return terminalToolFrame("encode", args, request, env, ctx);
  if (name === "agent_ready") return terminalToolFrame("agent-ready", args, request, env, ctx);
  if (name === "dict") return terminalToolFrame("dict", args, request, env, ctx);
  if (name === "cache") return terminalToolFrame("cache", args, request, env, ctx);
  if (name === "radar") {
    const samples = readSamples(args);
    return { frame: frameText(radarFrame(samples, { source: String(args?.source || "").slice(0, 60) })), sources: samples.length };
  }
  if (name === "image_inspect") {
    if (await overBudget(MCP_BUDGETS.imageInspect, request, env)) return budgetRefusal(MCP_BUDGETS.imageInspect);
    return imageInspect(args, env);
  }
  if (name === "image_transform") {
    if (await overBudget(MCP_BUDGETS.imageTransform, request, env)) return budgetRefusal(MCP_BUDGETS.imageTransform);
    return imageTransform(args, env);
  }
  if (name === "image_compare") {
    if (await overBudget(MCP_BUDGETS.imageCompare, request, env)) return budgetRefusal(MCP_BUDGETS.imageCompare);
    return imageCompare(args, env);
  }
  if (name === "photo_recipe") return photoRecipe(args, env);
  if (name === "representation_capture") {
    if (await overBudget(MCP_BUDGETS.reprCapture, request, env)) return budgetRefusal(MCP_BUDGETS.reprCapture);
    return captureRepresentation(args, env);
  }
  if (name === "representation_read") return readRepresentation(args, env);
  if (name === "representation_compare") {
    if (await overBudget(MCP_BUDGETS.reprCompare, request, env)) return budgetRefusal(MCP_BUDGETS.reprCompare);
    return compareRepresentation(args, env);
  }
  return { _unknown: true };
}

export async function handleSiteMcp(request, env, ctx) {
  const cors = mcpCorsHeaders();
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
  // Compact here and in the text blocks below, because a program or a model reads
  // them. Indenting takes tools/list from 66,110 bytes to 145,696 and makes the text
  // of 21 tool calls 30% longer (2026-12-26).
  const respond = (body, status = 200) =>
    body === null ? new Response(null, { status, headers: cors }) : jsonResponse(body, status, { ...cors, "cache-control": "no-store" }, { pretty: false });
  if (request.method !== "POST") return respond({ error: "Use POST with JSON-RPC 2.0." }, 405);

  const capped = await cappedRequestBody(request);
  if (!capped) return respond(mcpError(null, -32600, "Request body too large"), 413);
  let payload;
  try {
    payload = await capped.json();
  } catch {
    return respond(mcpError(null, -32700, "Parse error"));
  }
  const dispatch = async (msg) => {
    const id = msg.id;
    try {
      // MUST be implemented as of 2026-07-28. Identity, capabilities and
      // supported versions in one round trip, so a client can render what this
      // server is without probing tools/list + resources/list + prompts/list.
      if (msg.method === "server/discover") return MCP.discover(id);

      // LEGACY ERA. Removed in 2026-07-28 and kept because deleting it strands
      // every pre-2026 client with no way forward.
      if (msg.method === "initialize") return MCP.initialize(id, msg.params?.protocolVersion);
      // Also removed in 2026-07-28, also kept for legacy callers. Cheap.
      if (msg.method === "ping") return { jsonrpc: "2.0", id, result: {} };

      // tools/list order is deterministic because MCP_TOOLS is a literal array
      // and nothing sorts or filters it. 2026-07-28 asks for that so clients can
      // cache the list and so an LLM's prompt cache keeps hitting.
      if (msg.method === "tools/list") return MCP.result(id, { tools: MCP_TOOLS }, CACHE_TOOLS);
      if (msg.method === "resources/list") return MCP.result(id, { resources: mcpResources(new URL(request.url).origin) }, CACHE_RESOURCES);
      if (msg.method === "resources/templates/list") return MCP.result(id, { resourceTemplates: [] }, CACHE_RESOURCES);
      if (msg.method === "resources/read") {
        const uri = msg.params?.uri;
        const content = await readResource(uri, request, env);
        // -32602 rather than -32002: 2026-07-28 aligned resource-not-found with
        // JSON-RPC's Invalid Params, and this file already used the new code.
        if (!content) return mcpError(id, -32602, `Unknown or unreadable resource: ${uri}`);
        return MCP.result(id, { contents: [content] }, CACHE_READ);
      }
      if (msg.method === "prompts/list") return MCP.result(id, { prompts: [] }, CACHE_PROMPTS);
      if (msg.method === "tools/call") {
        const name = msg.params?.name;
        // A preview runs production bindings, and two tools here write D1. The
        // transport guard admits /mcp as a whole (lib/preview.ts says why), so
        // the refusal has to happen where the tool is known.
        const refusedOnPreview = previewToolRefusal(request, MCP_TOOLS, name);
        if (refusedOnPreview) return MCP.result(id, { content: [{ type: "text", text: refusedOnPreview }], isError: true });
        const out = await callTool(name, msg.params?.arguments, request, env, ctx);
        if (out?._unknown) return mcpError(id, -32602, `Unknown tool: ${name}`);
        // A tool that failed is a RESULT with isError, never a JSON-RPC error:
        // the call itself succeeded, and the model is supposed to read the text.
        if (out?._error) return MCP.result(id, { content: [{ type: "text", text: out._error }], isError: true });
        if (out?._mcp) return MCP.result(id, { content: out._mcp.content, structuredContent: out._mcp.structured });
        return MCP.result(id, { content: [{ type: "text", text: JSON.stringify(out) }], structuredContent: out });
      }
      return mcpError(id, -32601, `Method not found: ${msg.method}`);
    } catch (error) {
      return mcpError(id, -32603, `Internal error: ${String(error?.message || error).slice(0, 240)}`);
    }
  };
  const handleOne = (msg) => mcpRequest(msg, request, dispatch);
  if (Array.isArray(payload)) {
    if (payload.length === 0) return respond(mcpError(null, -32600, "Invalid Request"));
    // Cap the batch. The crawl budgets are not atomic under concurrency: a batch
    // runs through Promise.all, so N simultaneous tool calls can all observe an
    // under-budget counter and all proceed. Unbounded, one POST carrying N
    // lens_inspect calls turns a 30/min ceiling into N outbound crawls.
    //
    // This survived the move off KV counters onto the Rate Limiting binding
    // (2026-08-04) and the reason is worth keeping straight. The old note blamed
    // KV's read-then-write and concluded "KV can't be made atomic without a
    // Durable Object". The binding is not read-then-write, and it is STILL not
    // atomic here: its own docs say counters are locally cached and updated
    // asynchronously, and that it is "intentionally designed to not be used as
    // an accurate accounting system". So the cap is what makes the ceiling mean
    // anything, exactly as before, for a different underlying reason.
    const refused = mcpBatchRefusal(payload);
    if (refused) return respond(refused, 413);
    const output = (await Promise.all(payload.map(handleOne))).filter(Boolean);
    return output.length ? respond(output) : respond(null, 202);
  }
  const output = await handleOne(payload);
  // 200 unless the request was malformed under the required-`_meta` rule, which
  // 2026-07-28 pins to 400 on HTTP. Batches stay 200 (see mcpHttpStatus).
  return output === null ? respond(null, 202) : respond(output, mcpHttpStatus(payload));
}
