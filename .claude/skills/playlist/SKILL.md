---
name: playlist
description: Swap the Spotify playlist behind the now-playing tracklist on the aadhar.sh homepage (the playlist-id key in RN_KV), clear the old playlist's cached tracks and confirm the new list serves. Use on "change the playlist", "new now-playing playlist", "the homepage shows old tracks", "swap the Spotify playlist", "/rn/tracks is stale".
---

# Now-playing playlist

These commands write production KV with `--remote`, and nothing stages them: a write serves on the next request. Show the owner the exact commands and get a yes before running any `put`, `delete` or `r2 object put`. Reads (`kv key get`, `curl`) are fine to run.

## Swap the playlist


The homepage scrapes a Spotify playlist; `playlist-id` in KV points at it. To swap it
(this is the sequence that actually works, the `/rn/set` endpoint needs `RN_BUST_SECRET`):

```bash
NS="3cb8a107c58e47dc9244e75b33401f36"
OLD=$(bun run wrangler:site kv key get --namespace-id="$NS" playlist-id --remote)   # save the current id
bun run wrangler:site kv key put --namespace-id="$NS" playlist-id "<NEW_22_CHAR_ID>" --remote
# clear the old playlist's SWR entry (the freshness stamp is its KV metadata,
# so the value key is the only one to drop):
bun run wrangler:site kv key delete --namespace-id="$NS" "tracks:${OLD}" --remote
curl -s "https://aadhar.sh/rn/tracks" >/dev/null                       # warms tracks:<new> by scraping
```
- The id is the 22 chars after `/playlist/` in the share URL (drop `?si=...`).
- **No redeploy, and this bullet used to call for one.** It read: the worker caches
  `playlist-id` in a module variable (`_playlistId`) per warm isolate, so a redeploy
  recycles isolates and the homepage *prerenders* the new list immediately. Both halves
  have expired. `_playlistId` is gone and every reader now fetches the id from KV per
  request (`playlistUrl`, `handleRnTracks`, `cronEnrichTracks` in `src/worker/rn.ts`), so
  there is nothing warm holding a stale one. And `/` stopped prerendering the playlist
  when `serveHomepageWithPrerenderedTracks` and `SSR_DEADLINE_MS` were deleted: the
  document is deterministic and static, and the tracklist hydrates client-side from
  `/rn/tracks.html`.
- **What is left is a ten-minute stale window on one fragment, and it clears itself.**
  `/rn/tracks.html` is in `CACHEABLE_PATHS` (`routes.ts`) under `s-maxage=600`, so a copy
  rendered just before the swap keeps serving the old list until it ages out. A deploy
  WOULD flush it at once, since `edgeKey` folds the worker version into the cache key,
  but that is a full production release to save under ten minutes. Confirm the origin is
  right rather than waiting on the cache: a query string bails `shouldUseWorkersCache`,
  so `curl -s "https://aadhar.sh/rn/tracks.html?cb=1"` renders fresh.
- **zsh gotcha:** brace the parameter. This used to delete a second `tracks:${OLD}:fresh` key, and bare `tracks:$OLD:fresh` triggers a zsh history modifier (`:r` etc.) that silently mangles it. The sentinel is gone; the habit is worth keeping for any key that carries a colon after a parameter.
- One-shot alternative once you have the secret: `curl "https://aadhar.sh/rn/set?secret=$RN_BUST_SECRET&url=<playlist-url>"`.
