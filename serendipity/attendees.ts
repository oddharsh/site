// influence/seniority proxy, first match wins. Exported as a table so a
// classifier meant to replace it (the role baseline, `git show e7b9e2fb:tools/serendipity-role-baseline.ts`) is
// measured against exactly the regex the roster sorts by.
//
// The tiers came from the Next app's attendeeScore, which was written for a
// job-title field. A Luma bio is how someone describes themselves, so two rules
// joined on 2026-09-23 for how founders and investors actually write it, each
// counted over all 5,116 bios before it went in:
//   founder   "cofounder" as one word (+66), "building @x" (+21), and a bio that
//             OPENS "Building <Name>" (+59). The capital is the signal there, so
//             that one regex is case-sensitive; "building software" is a hobby.
//   investor  a tier the old table did not have at all, on a pool fed by people
//             at a venture firm: investor/investing/vc/angel, GP and the partner
//             titles, and "Partner @x". Scored as c-level, and placed after it so
//             "CTO & angel investor" still reads as the job.
// "Entrepreneur" was measured and left out: about half of its 39 hits were
// "entrepreneur mentor" or a network OF entrepreneurs, not a founder.
// A tier is a LIST of regexes so one rule can keep its case: a single /i
// regex would let `[A-Z0-9]` match lowercase and read "building software" as
// a founder.
export const ROLE_TIERS: readonly (readonly [tier: string, res: readonly RegExp[], points: number])[] = Object.freeze([
  ["founder", [/\b(founder|cofounder)\b|\bbuilding\s+@\S/i, /^\s*[Bb]uilding\s+[A-Z0-9]/], 100],
  ["c-level", [/\b(ceo|cto|coo|cfo|cpo|cmo|cro|chief)\b/i], 90],
  ["investor", [/\b(investor|investing|vc|angel|gp|general\s+partner|managing\s+partner|venture\s+partner|venture\s+capital)\b|\bpartner\s+(@|at\b)/i], 90],
  ["president", [/\bpresident\b/i], 80],
  ["vp", [/\b(vp|vice\s+president)\b/i], 70],
  ["director", [/\b(director|head)\b/i], 60],
  ["lead", [/\b(manager|lead)\b/i], 40],
  ["senior", [/\b(senior|staff|principal)\b/i], 30],
  ["ic", [/\b(engineer|developer|designer|analyst)\b/i], 20],
  ["junior", [/\b(intern|junior|student)\b/i], 5],
] as const);

/** The tier a role line falls in: `unmatched` for text no tier names, `none`
 *  for no text at all. The two differ by 15 points, since saying anything about
 *  yourself is a weak signal of its own. Tested against the text as written,
 *  since one rule reads its capitals. */
export function roleTier(text: string | null | undefined): { tier: string; points: number } {
  const r = text || "";
  for (const [tier, res, points] of ROLE_TIERS) if (res.some((re) => re.test(r))) return { tier, points };
  return r.trim().length ? { tier: "unmatched", points: 15 } : { tier: "none", points: 0 };
}

// The enriched role when there is one, else the person's own Luma bio. On
// 2026-09-23 the role existed for 15 of 19,733 people and a bio for 5,116, so
// reading the role alone left the tiers dark for nearly everyone; read against a
// 60-bio hand-labelled sample, the tiers were right on 24 of the 25 they matched.
//
// Clef's stored role, where the role pass has read the bio, decides the KIND
// of work: on 2026-10-31 it read it at 96% precision and 92% recall on
// held-out bios, where the tiers managed 83% and 52%. The tiers also rank
// SENIORITY, which Clef does not answer, so for operator and engineer work the
// first title tier in the bio still sets the points (Head of BD 60, CEO 90),
// and the lowest title tier when it names none. Founder, investor and student
// take their tiers' points. Researcher, creator, other and not_stated take
// unmatched's 15, since no tier ever ranked those.
const KIND_TIERS = new Set(["founder", "investor"]);
const TIER_POINTS: Record<string, number> = Object.fromEntries(ROLE_TIERS.map(([tier, , points]) => [tier, points]));
function titlePoints(bio: string): number {
  for (const [tier, res, points] of ROLE_TIERS) if (!KIND_TIERS.has(tier) && res.some((re) => re.test(bio))) return points;
  return TIER_POINTS.ic;
}
export function rolePoints(a): number {
  // An enriched role, or a bio the role pass has not read: the tiers, as before.
  if (a.role || !a.clef_role) return roleTier(a.role || a.bio_short).points;
  switch (a.clef_role) {
    case "founder":
    case "investor":
      return TIER_POINTS[a.clef_role];
    case "student":
      return TIER_POINTS.junior;
    case "operator":
    case "engineer":
      return titlePoints(a.bio_short || "");
    case "researcher":
    case "creator":
    case "other":
    case "not_stated":
      return 15;
    default:
      // A label this build does not know, stored before a ROLE_LABELS change
      // and not yet re-asked: the tiers, as for an unread bio.
      return roleTier(a.bio_short).points;
  }
}

export function attendeeScore(a) {
  let s = rolePoints(a);
  if (a.twitter_handle) s += 15;
  if (a.linkedin_handle || a.linkedin_url) s += 5;
  if (a.website) s += 5;
  if (a.times_seen > 1) s += 20;
  if (a.enriched_at) s += 10;
  return s;
}
