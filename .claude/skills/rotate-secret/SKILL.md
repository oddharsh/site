---
name: rotate-secret
description: Prepare a secret change on the aadhar.sh Worker for the owner to run. Covers Cal's availability feed (ICAL_URL), the unlisted calendar redirects (WORK_CALENDAR_URL/SLUG, CALENDAR_LINK_URL/SLUG), Cal's approval signing secret (SIGNING_SECRET) and AadharshBot's signing keys (RN_SIGNING_KEY_JWK, RN_SIGNING_KEY_MLDSA_JWK). Use on "rotate the secret", "change the calendar feed", "new calendar link", "the signing keys expire", "contract-web-bot-auth-keys-expire-60-days-out failed".
---

# Rotate a secret

Setting a secret and moving production traffic are the owner's calls. `.claude/settings.json` denies `secret:version`, every `versions secret` command and `deploy:promote` past `--status` and `--dry-run`. Run the read-only half below, then hand the owner each command with the full version id it targets. Secret values never go in Git, a PR, a page or this conversation.

## Before you set a secret

Run these from the repository root. `bun run secret:version put` creates a
new Worker version with the updated secret; production keeps its current version
until you deploy the new one. See [Cloudflare's secrets documentation](https://developers.cloudflare.com/workers/configuration/secrets/).

The command copies the code of the newest uploaded version, and every branch
push uploads one, so the newest is often an unmerged PR. Before setting a
secret, compare what serves with what is newest (both list newest first):

```bash
bun run cf workers deployments list --worker aadhar-sh
bun run cf workers versions list --worker aadhar-sh --per-page 5
```

If the newest version is the one serving 100%, the version the last
`secret put` returns is production's code plus the new secrets. Promote that
exact version:

```bash
bun run deploy:promote --version <version-id> --steps 100 --dry-run
bun run deploy:promote --version <version-id> --steps 100
```

The 100% step avoids serving two signing secrets during the transition.
Review the dry-run target before moving traffic.

If a branch preview is newest, don't promote: that ships its unmerged code.
Leave the returned version unserved. Each new version copies the newest one's
secrets, so they go live with the next production deploy. On 2026-11-28 the
newest version was PR 1933's branch preview while production served
`ab7189f9`; the version a `secret put` built from that preview still listed
`WORK_CALENDAR_SLUG`, set long before the preview existed. Secret values stay
out of Git.

## Change the availability calendar (`ICAL_URL`)

Create a new Google Calendar **secret address in iCal format** (or the
equivalent read-only iCloud feed), then replace the secret:

```bash
bun run secret:version put ICAL_URL
```

Paste the new feed URL when prompted, then deploy the returned version as above.
To refresh availability after the new version serves all traffic, delete only
the derived snapshot and ask the live slots endpoint to refresh:

```bash
BOOKINGS_NS="37acb65118fe485583a90a94cb89365e"
bun run wrangler:site kv key delete --namespace-id="$BOOKINGS_NS" "cal:busy" --remote
curl -fsS https://aadhar.sh/coffee/slots | jaq .
```

The feed is cached for up to five minutes at the edge; a changed URL normally
gets a new cache key. The booking path fails closed if the new feed cannot be
read, so verify that `/coffee/slots` returns JSON before relying on it.

## Change the unlisted Google Calendar redirect

This is separate from `ICAL_URL`. `WORK_CALENDAR_URL` is the destination that
the exact secret path on https://cal.aadhar.sh redirects to, and the Worker accepts
only an `https://calendar.app.google/...` destination. Set the destination
first, then the new random-looking path segment:

```bash
bun run secret:version put WORK_CALENDAR_URL
bun run secret:version put WORK_CALENDAR_SLUG
```

The second command returns a version that carries both changes. Promote it
only if the check [above](#before-you-set-a-secret) found the
serving version newest; otherwise both go live with the next release. Verify
the new path without following the redirect and confirm that the old
path no longer matches:

```bash
curl -fsSI "https://cal.aadhar.sh/<new-slug>"
curl -sSI "https://cal.aadhar.sh/<old-slug>" | head
```

The response should be `302` with the expected Google Calendar `Location` for
the new path, and the old path should be `404`. Do not put either value in
GitHub or in a public page.

A second unlisted link lives beside it in `CALENDAR_LINK_SLUG` and
`CALENDAR_LINK_URL`. Its destination is the full
`https://calendar.google.com/calendar/.../appointments/schedules/...` URL,
since there is no short link to resolve. Both are optional: while either is
unset the path 404s and the work-calendar slug keeps working. Set them the
same way, URL first:

```bash
bun run secret:version put CALENDAR_LINK_URL
bun run secret:version put CALENDAR_LINK_SLUG
```

## Rotate the Cal approval/decline signing secret (`SIGNING_SECRET`)

Generate a new value and replace the Worker secret:

```bash
openssl rand -hex 32 | bun run secret:version put SIGNING_SECRET
```

Deploy the returned version to 100% as above, or let the next release carry it
when a branch preview was newest. Once it serves all traffic,
outstanding approve, decline, and location links signed with the previous secret
are invalid. Bookings remain; handle pending requests manually or let them expire
after `PENDING_TTL_DAYS`.

For a routine rotation, send one throwaway booking after the change and verify
that the new approval link works. For an emergency rotation, prioritize the
rotation and treat all previously emailed links as compromised.

## Rotate or extend AadharshBot's signing keys

Each key in `public/.well-known/http-message-signatures-directory` carries `nbf`
and `exp` in seconds, with `exp` at most a year out.
`contract-web-bot-auth-keys-expire-60-days-out` fails every PR from 60 days
before the soonest `exp`. Either answer clears it:

- **Extend.** Move that key's `exp` forward, under a year out, and deploy.
- **Rotate.** Put the new secret in with
  `bun run secret:version put RN_SIGNING_KEY_JWK` (or
  `RN_SIGNING_KEY_MLDSA_JWK` for sig2), and in the same change replace the
  public key in the directory, with `kid` set to its RFC 7638 thumbprint, `nbf`
  set to the deploy time and a new `exp`. The handler 503s whenever a secret
  and its published key disagree, so both land in one version: set the secret
  while that PR waits, then merge it next, so its release is the next
  production deploy. Promoting the `secret put` version instead would pair the
  new secret with whatever code was newest, and any other release in between
  pairs it with the old public key.
  The handler also allows exactly one Ed25519 key, so this is a hard cut rather
  than the draft's overlap of old and new keys.
