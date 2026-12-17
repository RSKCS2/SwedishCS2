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

## Visitor API routes

All routes except `POST /session` require a valid `X-Session-Token` and the allowed website Origin.

| Route | Method | Purpose |
|---|---|---|
| `/session` | POST | Verify Turnstile and issue a short-lived signed session |
| `/status` | GET | Read-only cron, cache and provider diagnostics |
| `/csgo/players?page=N` | GET | Cached player page, 100 players per page |
| `/csgo/matches/running` | GET | Cached live match list |
| `/csgo/matches/upcoming` | GET | Cached upcoming match list |
| `/csgo/matches/past?page=N` | GET | Cached history, one calendar week per page |
| `/csgo/player-stats?page=N` | GET | Cached player stats, one calendar week per page |
| `/csgo/teams/{id}` | GET | Cron-refreshed team roster |
| `/news` | GET | Cached Fragbite news |
| `/central` | POST | GRID-compatible cached series list |
| `/live` | POST | GRID-compatible cached series state |

### Pagination rules

- Player pages contain up to 100 players.
- History and player-stat pages contain **one calendar week**, not a fixed number of rows.
- A quiet week can return fewer than 100 matches/stat rows. Continue requesting pages until an empty array is returned.
- Page numbers are bounded to 1–500 by the Worker.

## Scheduled pipeline

The Worker rotates bounded jobs so expensive work does not run on every three-minute tick. Live data is refreshed frequently; history backfill, player stats, roster rotation and Fragbite news have their own schedule slots. KV data is written only when it changes where practical.

The `/status` route reports the last recorded cron job, success/failure, error message, source status, player bootstrap state, history/stat week counts and cache ages. It never makes provider requests.

## Deployment checklist

Before updating the existing Worker:

1. Confirm the existing `MATCH_DATA` KV binding is still attached.
2. Confirm all four secrets above still exist.
3. Keep the existing Worker hostname because `shared.js` calls it directly.
4. Keep the `*/3 * * * *` cron trigger enabled.
5. Deploy `worker/worker.js` to the existing Worker.
6. Open `/status` from the site and confirm the cron timestamp advances and live caches are populated.

Do not delete the existing KV namespace or its sharded keys during deployment. The Worker uses keys such as `players_p*`, `hist_w*`, `stats_w*`, `sstate_w*`, `grid_state_*` and `season_b*`.
