// Does /ask return the answer, or only a link to the page that has it?
//
//   bun run build            # the Worker and its assets are build output
//   bun run ask:facts        # lexical ranking, spends nothing
//   bun run ask:facts --clef # Clef's ranking, one Workers AI call a question
//
// tools/ask-rank-eval.ts scores whether the right PAGE ranks first. This asks
// the built Worker each question and checks whether the answer's own words are
// in what came back, twice: in the results alone, which is all /ask returned
// until 2026-12-15, and with the passages (src/worker/lib/passages.ts).
//
// Two sets, because the first flatters a keyword match:
// - READ was written after reading the pages, so it borrows their words. The
//   passage settings were tuned on it.
// - UNREAD was written by a model given the site's navigation and no page, then
//   labelled by a second one that read the pages and never saw a search result.
//   It wrote 45; the 9 the site doesn't answer were dropped. Nothing was tuned
//   on it, so this is the number to quote. Keep it that way: a setting chosen
//   to raise UNREAD turns it into a second READ. One change did follow a look
//   at its misses: /resume.md joined the passages. The score stayed at 28.
//
// A pattern matches the answer as the pages word it on 2026-12-15. When a page
// is rewritten the pattern can go stale, which reads as a miss; the run fails
// if any pattern matches no page at all.
//
// Measured 2026-12-15, lexical ranking (the day's free Workers AI allocation
// was spent, so Clef's column is still unmeasured):
//
//   READ    results only  8/22   with passages  20/22
//   UNREAD  results only  6/36   with passages  28/36
//
// --clef spends the same free daily allocation the live /ask runs on, and
// running out drops production to its lexical fallback until 00:00 UTC.

import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { siteConfig } from "./lib/site-config.ts";
import { apiToken } from "./lib/cf.ts";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

type Fact = readonly [question: string, answer: RegExp];

export const READ: readonly Fact[] = [
  ["where did Aadharsh go to college", /University of Chicago/i],
  ["how do I contact Aadharsh by email", /coffee@aadhar\.sh/i],
  ["what is Aadharsh's GitHub username", /github\.com\/oddharsh/i],
  ["what is Aadharsh's handle on X", /oddhash/i],
  ["what firm does Aadharsh work at", /Archetype/],
  ["what does Aadharsh research", /fully homomorphic|privacy-enhancing|multi-party/i],
  ["what camera does Aadharsh shoot with", /X-T50/i],
  ["how long does the site keep coffee booking data", /90 days/i],
  ["who sends the coffee booking emails", /Resend/],
  ["does the site check webmentions for spam", /Workers AI/i],
  ["how many bytes does UTF-32 use per character", /4 bytes|00 00 00 41/i],
  ["why do my shoelaces keep coming untied", /granny/i],
  ["what is the Ian knot", /loop in each hand|speed method/i],
  ["how do you find the key length of a Vigenere cipher", /Index of Coincidence/i],
  ["why do planar magnetic headphones have low distortion", /evenly|spreading the drive|everywhere at once/i],
  ["how much bigger did htmx make the site", /11\.46/],
  ["how many AV2 tiles beat AVIF", /28 of 38/],
  ["what did the gamma lookup table do to resample time", /42\.9|22\.9/],
  ["which signature algorithm does sig2 use", /ml-dsa-44/i],
  ["what does an iroh ticket contain", /relay URL/i],
  ["what encodes the JPEG thumbnails", /zenc/i],
  ["can attackers downgrade an OnePlus phone with blown fuses", /fuse/i],
];

export const UNREAD: readonly Fact[] = [
  [
    "Where does Aadharsh work right now?",
    /(?:researcher\s+and\s+investor|research\s+and\s+invest|investor\s+and\s+researcher)\s+at\s+\[?Archetype|\*\*Archetype\*\* · Principal/i,
  ],
  ["what's his job title", /\*\*Archetype\*\* · Principal|researcher\s+and\s+investor\s+at|investor\s+and\s+researcher\s+at/i],
  ["Where did he go to college and what did he study?", /A\.B\. Economics, minor in Data Science/i],
  ["What kinds of startups does he put money into?", /venture\s+firm\s+focused\s+on\s+all\s+things\s+programmable|investments in Turnkey, TACEO, and Hume AI/i],
  ["what is his email address", /(?:coffee|resume)@aadhar\.sh/i],
  ["How long is a coffee chat with him?", /(?:on|wants) the same half hour|double books a half hour/i],
  ["Can I meet him in person or is it only video calls?", /coffee(?: or a bagel)? in NYC|If you're in New York and want to talk/i],
  [
    "What camera does he shoot with?",
    /Fujifilm X-T50(?: \+|,| and a) Leica|112 Fuji X-T50 \+ 46 Leica|from a Fuji X-T50, and 3 camera JPGs from a Leica M Monochrom/i,
  ],
  [
    "Does this site use cookies or Google Analytics to track me?",
    /no analytics scripts and no third-party trackers|The site sets one cookie, |Analytics: none\./i,
  ],
  [
    "How long do you keep visitor logs or IP addresses?",
    /Logs keep 3 days of history|does not write your IP address|used, without being stored, to apply|None of it is logged, none of it is stored|nothing writes it to storage/i,
  ],
  [
    "if i sign the guestbook, does my message show up right away or does someone approve it first?",
    /Entries\s+appear\s+without\s+moderation|shown\s+unmoderated/i,
  ],
  [
    "Is an API key required to pull data from the site?",
    /need no key or signup|keyless JSON endpoints|a credential would unlock nothing|\*\*Authentication\*\*\s+none/i,
  ],
  [
    "Which image format ended up smallest for the photos on this site?",
    /AVIF beats both|The tiles: AVIF wins every one|AVIF wins at these sizes|AVIF holds a steady|AVIF already beats by|AVIF comes out smallest|avif is smaller still|usually wins on bytes-per-pixel outright/i,
  ],
  [
    "What quality setting does he use when compressing his pictures?",
    /AVIF primary\*\* \(.q63|zenc JPG q84|scan search\) at q84|q84 · 4:2:0 · \*\*shipped|ship at the same .q63|site ships \(.avifenc -q 63/i,
  ],
  [
    "How much smaller do pages get when using a shared compression dictionary?",
    /21\.9% off|spread from 9% to 39%|sheds between 1,178 and 1,672 bytes|sheds a near constant 1\.3 KB/i,
  ],
  ["which browsers support compression dictionaries", /Chrome 130 · Firefox 153|\(Chrome\/Edge 130\+\)|Firefox 153\*\* \(July 2026\) enabled it/i],
  [
    "Is zstd or brotli better for his pages?",
    /On this site it lost to \[brotli\]|Brotli compresses smaller|Brotli's edge held at 7\.9%|The size table favours brotli|dcb would edge it on most connections/i,
  ],
  [
    "How much does AV2 save compared with AVIF?",
    /18 to 24% ahead|about 148 of (?:the )?162|17\.82% on PSNR-Y|came out about even with AVIF|only ties the AVIF this site ships/i,
  ],
  [
    "Can any browser actually display AV2 images yet?",
    /No browser can decode an AV2 image yet|no browser decodes it yet|AV2 waits on a browser that decodes it/i,
  ],
  [
    "Why did he move the site to Cloudflare Workers?",
    /An outage forced it|silently dropped the Function|until a partial deploy broke our worker routes|a deploy is \*\*atomic\*\*|but an \*atomic\* deploy/i,
  ],
  [
    "What was the site hosted on before Cloudflare?",
    /ran on \*\*\[Cloudflare Pages\]\[cloudflare-pages\]\*\* its whole life|lived on Cloudflare Pages its whole life/i,
  ],
  [
    "What does he use htmx for on this site?",
    /that is where the experiment went|loaded on the booking page alone|lost by a factor of three|built it onto the one page whose shape it was designed for/i,
  ],
  [
    "Which post-quantum signature algorithm did he pick?",
    /post-quantum\s+\[ML-DSA-44\]|ML-DSA-44 is the only candidate that survives|ml-dsa-44.,? is this site's spelling|Ships ML-DSA as a second/i,
  ],
  [
    "how big is a post quantum signature compared to a normal one like ed25519",
    /signatures are far larger than classical ones|3\.2KB more header|the extra 3\.2KB pushes/i,
  ],
  ["Does the Lens tool run a page's JavaScript or just look at the raw HTML?", /renders the page after JavaScript|opens a real browser/i],
  [
    "why do my shoelaces keep coming undone",
    /probably tying a granny bow without knowing it|you have built a granny bow|a granny that capsizes and slips|Match the handedness and it slips/i,
  ],
  [
    "What's the difference between a granny knot and a reef knot when tying shoes?",
    /If the second crossing mirrors the first|The second crossing mirrors the first|only difference between a square knot and a granny is the handedness|two identical half-knots|two opposite half-knots/i,
  ],
  [
    "How does a planar magnetic headphone differ from a regular dynamic one?",
    /etches the conductor across a thin flat film|one pushes at a point, the other pushes everywhere|a dynamic cone driven at one point|The flat film, driven everywhere at once|planar trades weight and power|point drive versus spread-out drive/i,
  ],
  ["What does a DAC actually do to a digital music file?", /turns? a stream of numbers into a (?:changing )?voltage/i],
  [
    "Will I hear any difference between 16 bit and 24 bit audio?",
    /by 16-bit (?:both basically vanish|it's gone)|On good 24-bit gear both sit below audibility|toward 16 and both shrink below hearing|it's gone by 16\b/i,
  ],
  ["How many bytes does an emoji take up in UTF-8?", /4 for emoji and rare scripts/i],
  [
    "How do you break a Vigenère cipher if you don't know the key length?",
    /Friedman test recover the key length|find the \*\*period\*\*|The period pops out of the chart|find a repeating key's length by measuring the gaps/i,
  ],
  ["Why is computing on encrypted data so slow?", /bootstrapping came at the cost of speed|computational overhead in bootstrapping/i],
  [
    "How many people have to cheat before multi-party computation stops being private?",
    /more than two-thirds of the participants are honest|over half of the N parties|over half have to stay honest|even with only one honest actor|needs \\?> 2\/3 honest|BGW needs 2\/3 honest/i,
  ],
  [
    "what is Lean used for, is it a programming language or a math thing?",
    /Propositions are types, proofs are terms of those types|What you have been doing is \*\*interactive theorem proving\*\*/i,
  ],
  [
    "Why do phones have fuses that get permanently blown, and what does that prevent?",
    /flash a real, properly signed, older build|keep it in silicon, as fuses|which writes the new minimum down for good|a fuse says how far this phone has already gone|Rollback protection adds the missing state/i,
  ],
];

/** The staged tree as the ASSETS binding. */
const assets = {
  fetch: async (input: string | Request) => {
    const path = new URL(new Request(input).url).pathname;
    const body = await readFile(join(ROOT, ".build/public", path)).catch(() => null);
    return body ? new Response(body) : new Response(null, { status: 404 });
  },
};

/** Workers AI over REST, in the shape of the binding runClef calls. */
async function restAi() {
  const token = await apiToken();
  const account = String((await siteConfig()).account_id);
  return {
    run: async (model: string, input: unknown) => {
      const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}/ai/run/${model}`, {
        method: "POST",
        redirect: "error",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify(input),
      });
      const body: any = await res.json();
      if (!body.success) throw new Error(`Workers AI ${body.errors?.[0]?.code}: ${body.errors?.[0]?.message}`);
      return body.result;
    },
  };
}

if (import.meta.main) {
  const { nlwebAsk, parseAskRequest } = await import(join(ROOT, ".build/src/worker/nlweb.ts")).catch(() => {
    console.error("ask:facts: no built Worker under .build/; run `bun run build` first");
    process.exit(2);
  });
  const env: { ASSETS: typeof assets; AI?: Awaited<ReturnType<typeof restAi>> } = { ASSETS: assets };
  if (process.argv.includes("--clef")) env.AI = await restAi();
  const pages: string[] = [];
  for await (const file of new Bun.Glob("**/*.{md,txt}").scan(join(ROOT, ".build/public")))
    pages.push(await readFile(join(ROOT, ".build/public", file), "utf8"));

  let stale = 0;
  for (const [name, set] of [
    ["READ", READ],
    ["UNREAD", UNREAD],
  ] as const) {
    let before = 0;
    let after = 0;
    let clef = 0;
    const sizes: number[] = [];
    console.log(`\n${name}: results only, with passages`);
    for (const [question, answer] of set) {
      if (!pages.some((page) => answer.test(page))) {
        console.error(`STALE  no page matches ${answer} (${question})`);
        stale++;
      }
      const parsed = parseAskRequest(new URL("https://aadhar.sh/ask"), { query: question });
      const payload = await nlwebAsk(env, parsed.params);
      const inResults = payload.results.some((r) => answer.test(r.description) || answer.test(r.schema_object.description));
      const inPassages = payload.passages.some((p) => answer.test(p.text));
      before += Number(inResults);
      after += Number(inResults || inPassages);
      clef += Number(payload._meta.ranking === "clef");
      sizes.push(payload.passages.reduce((sum, p) => sum + p.text.length, 0));
      console.log(`  ${inResults ? "Y" : "."} ${inResults || inPassages ? "Y" : "."}  ${question}`);
    }
    sizes.sort((a, b) => a - b);
    console.log(
      `${name.padEnd(7)} results only ${before}/${set.length}   with passages ${after}/${set.length}   passages median ${sizes[sizes.length >> 1]} characters   Clef ranked ${clef}/${set.length}`,
    );
  }
  if (stale) process.exit(1);
}
