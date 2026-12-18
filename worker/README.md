# Cloudflare Worker

This folder contains the versioned source for the Worker used by SweCS2.

The Worker is intentionally a **scheduled data collector + KV-backed read API**:

- Website visitors read snapshots from KV; they do not call PandaScore, GRID or Fragbite directly.
- A three-minute cron trigger runs one bounded job per invocation.
- PandaScore is preferred for the data it covers.
- GRID is used as fallback/supplemental data for matches, history and player statistics.
- Fragbite RSS is refreshed on a slow scheduled cadence.
- A failed provider refresh keeps the last-known-good KV snapshot wherever one exists.

## Existing Cloudflare configuration

Keep the existing Worker deployment and configuration. This source is intended to replace the code inside the existing Worker, not create a new Worker with a new KV namespace or hostname.

| Setting | Required value |
|---|---|
| KV binding | `MATCH_DATA` |
| Cron trigger | `*/3 * * * *` |
| Allowed website origin | `https://rskcs2.github.io` |
| Frontend Worker URL | Keep the current value in `shared.js` |

### Required secrets

Configure these through Cloudflare Worker **Settings → Variables and Secrets**. Do not put secret values in GitHub or in frontend JavaScript.

- `PANDASCORE_TOKEN` — PandaScore API token.
- `GRID_TOKEN` — GRID API token.
- `WORKER_SECRET` — high-entropy secret used to sign visitor session tokens.
- `TURNSTILE_SECRET` — Cloudflare Turnstile secret key.

The browser receives only short-lived signed session tokens. Provider credentials remain server-side.

## Player portrait indexing

Player images use PandaScore `image_url` first and a weekly, scheduled GRID CS2 nationality-directory crawl as the fallback. The Worker stores the GRID portrait URL index in KV (`player_portraits`) with an independent pagination cursor (`player_portraits_state`). The visitor-facing `/csgo/players?all=1` route only joins cached image URLs; it never queries GRID or Liquipedia.

The public `/health` response reports `playerPortraits.indexedNames`, `crawlComplete`, and `lastUpdatedAt` so portrait indexing can be monitored after deployment.

## Visitor API routes

All routes except `POST /session` require a valid `X-Session-Token` and the allowed website Origin.

| Route | Method | Purpose |
|---|---|---|
| `/session` | POST | Verify Turnstile and issue a short-lived signed session |
| `/health` | GET | Public read-only scheduled-job heartbeat (no credentials or provider data) |
| `/status` | GET | Read-only cron, cache and provider diagnostics |
| `/csgo/players?page=N` | GET | Cached player page, 100 players per page |
| `/csgo/players?all=1` | GET | All cached player pages in one response |
| `/csgo/live-snapshot` | GET | Running/upcoming matches plus cached GRID states in one response |
| `/csgo/matches/running` | GET | Cached live match list |
| `/csgo/matches/upcoming` | GET | Cached upcoming match list |
| `/csgo/matches/past?page=N` | GET | Cached history, one calendar week per page |
| `/csgo/matches/past?all=1` | GET | All cached history weeks in one response |
| `/csgo/player-stats?page=N` | GET | Cached player stats, one calendar week per page |
| `/csgo/player-stats?all=1` | GET | All cached player-stat weeks in one response |
| `/csgo/teams/{id}` | GET | Cron-refreshed team roster |
| `/csgo/teams?ids=ID,ID,...` | GET | Multiple cron-refreshed team rosters in one response |
| `/news` | GET | Cached Fragbite news |
| `/central` | POST | GRID-compatible cached series list |
| `/live` | POST | GRID-compatible cached series state |

### Player stats recovery

For each completed map, the stats collector requests PandaScore `GET /csgo/games/{game_id}` using that map's game ID (not the parent match ID) and consumes its player stats only when `complete=true` and detailed stats are enabled. It re-checks live game readiness until PandaScore reports `complete=true`, then consumes the `players` array returned directly by PandaScore's documented `GET /csgo/games/{game_id}` endpoint. That response contains `CsgoGamePlayer` records with player/team objects and kills, deaths, assists, headshots and ADR. It parses direct and nested `stats.counts` / `stats.per_game_averages` shapes. GRID's Series State API supplements missing/partial rows; when the live state has no matching map, the collector falls back to GRID's File Download API `state-grid` post-series JSON, then matches maps by normalized map name and sequence number. The collector filters saved rows against the current Swedish player roster, including player ID and nickname/full-name aliases. A map is marked complete only after at least ten usable player rows are returned and at least one Swedish row is matched. Smaller responses are still saved, then retried idempotently on later stats ticks (up to five attempts) so a partial provider response cannot permanently omit a player. The v13 recovery migration reopens stats progress for the last 90 days while retaining existing KV rows.

### Pagination rules

- Player pages contain up to 100 players.
- History and player-stat pages contain **one calendar week**, not a fixed number of rows.
- A quiet week can return fewer than 100 matches/stat rows. Continue requesting pages until an empty array is returned.
- Page numbers are bounded to 1–500 by the Worker.

## Scheduled pipeline

The Worker rotates bounded jobs so expensive work does not run on every three-minute tick. Live data is refreshed frequently; history backfill, player stats, roster rotation and Fragbite news have their own schedule slots. KV data is written only when it changes where practical.

The public `/health` route exposes the last scheduled-job heartbeat, job name/result, cached live-match counts and player-stat coverage (`playerStats.weeksLast90Days`, `weeksWithRowsLast90Days`, `rowsLast90Days`, `playersWithRowsLast90Days`, `trackedPlayers`, `missingStatsPlayers`, `playersBelowRankMinimum` (valid map counts under three), `latestWeekRows` and `migrationVersion`), so Cron and the stats feed can be checked without a browser session. The authenticated `/status` route additionally reports source status, player bootstrap state, history/stat week counts and cache ages. Neither route makes provider requests.

Browser pages use bundled KV read routes for players, history, player stats and team rosters. The homepage polls one `/csgo/live-snapshot` route instead of making a separate Worker request for each match/GRID series. These routes only read cached KV data; provider refreshes remain scheduled.

## Deployment checklist

Before updating the existing Worker:

1. Confirm the existing `MATCH_DATA` KV binding is still attached.
2. Confirm all four secrets above still exist.
3. Keep the existing Worker hostname because `shared.js` calls it directly.
4. Keep the `*/3 * * * *` cron trigger enabled.
5. Deploy `worker/worker.js` to the existing Worker.
6. Open `/status` from the site and confirm the cron timestamp advances and live caches are populated.

Do not delete the existing KV namespace or its sharded keys during deployment. The Worker uses keys such as `players_p*`, `hist_w*`, `stats_w*`, `sstate_w*`, `grid_state_*` and `season_b*`.
