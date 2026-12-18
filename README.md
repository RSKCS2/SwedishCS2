# 🇸🇪 SweCS2

**Live site:** https://rskcs2.github.io/SwedishCS2

A try at an all in one place for following Swedish Counter-Strike 2 in Esports.

---

## Features

- Live scores and upcoming matches for Swedish teams or Swedish players in international teams.
- Match history with Win/Loss record
- Team rankings, regional and world
- Player stats
- Latest Swedish CS2 Esport news by Fragbite
- API usage is PandaScore and GRID Esports

## Player leaderboard

The player leaderboard uses the last 90 days of available stats. Its score is intentionally simple:

- 60% K/D and 40% ADR.
- A five-map neutral prior pulls very small samples toward average instead of multiplying the entire score by map count.
- The scored K/D input is capped at 1.7 so zero-death/outlier rows cannot overwhelm the leaderboard; the displayed K/D remains the actual value.
- At least three maps are required for an official player rank.
- Team tier is the primary ranking group. SweCS2 derives five bands from Valve's latest published GLOBAL standings (these are SweCS2 groupings, not official Valve tier labels): ranks 1–5 = Tier 1, 6–10 = Tier 2, 11–20 = Tier 3, 21–30 = Tier 4, and teams outside the top 30 (or free agents) = Tier 5.
- A player in a higher team tier is always listed ahead of a player in a lower team tier once both meet the 3-map qualification rule. Individual rating decides the order within each tier.
- The displayed regional/world rank is still shown separately as team context.

The method is centralized in `shared.js` under `PLAYER_RATING_*` and `PLAYER_TEAM_TIER_BANDS` so the thresholds and weights are easy to review and adjust. The homepage's Top Players list uses the same tier-first ordering.

## Project structure

```
├── index.html          # Live Scores
├── history.html         # Results / match history
├── teams.html            # Team rankings
├── players.html          # Player stats
├── shared.js             # shared data access, browser cache + rendering helpers
├── theme.css              # shared visual system
├── tailwind-config.js     # design tokens (colors, spacing, type scale)
├── tailwind-built.css     # purged Tailwind build used by some pages
└── worker/
    ├── worker.js          # Cloudflare Worker API + scheduled data pipeline
    └── README.md          # bindings, secrets, cron and API page contracts
```

## Data sources

- [PandaScore](https://pandascore.co/) — primary source for matches, rosters, and stats
- [GRID](https://grid.gg/) — fallback source and supplemental per-map stats
- [Valve's Regional Standings](https://github.com/ValveSoftware/counter-strike_regional_standings) — official regional/world rank data
- [Fragbite](https://fragbite.se/) — CS news via RSS


## Data pipeline

The browser talks only to the Cloudflare Worker. Visitor requests read cached KV data; provider calls happen in scheduled Worker jobs so one page view does not create a burst of PandaScore or GRID requests.

- **PandaScore** is the preferred source for match schedules, finished matches and player/team metadata.
- **GRID** is the fallback for supported match/history/player data and enriches live match state and per-map stats.
- **Valve Regional Standings** remain the official ranking source.
- **Fragbite RSS** is fetched by the scheduled Worker and served from KV.

The Worker source is versioned in `worker/worker.js`. It is designed to work with the existing Cloudflare Worker binding/secrets; see [worker setup and API contracts](worker/README.md) before deploying a replacement. Keep the existing Worker name, KV namespace, secrets and `WORKER_URL` in `shared.js` aligned.

### Important paging contract

The Worker uses small storage shards to stay within the Cloudflare Workers free-tier CPU and KV limits:

- `/csgo/players?page=N`: 100 players per page.
- `/csgo/matches/past?page=N`: one calendar week per page.
- `/csgo/player-stats?page=N`: one calendar week per page.

For history and stats, a week can contain fewer than 100 rows. Clients must continue until an **empty** page is returned; page length is not an end-of-data signal.

## Contributing

This is a small, one-person hobby project so far, and I'd genuinely like help — with the frontend, new stat views, data-source reliability, whatever. A few ways to get involved:

- **Open an Issue** for bugs, ideas, or anything that looks broken — this is the easiest way to flag something even if you don't want to write code
- **Pull requests are welcome** — fork the repo, branch off, and open a PR describing the change. For anything bigger than a small fix, opening an Issue or Discussion first is a good way to make sure the approach makes sense before investing time in it

If you'd rather reach out directly first, the contact address already listed on the site (`contact@rskcs2.github.io`) works too.

## License

PolyForm Noncommercial 1.0.0 — you're free to use, fork, modify, and contribute to this code for any noncommercial purpose. Using it (or a derivative of it) to make money isn't permitted without the licensor's separate agreement.

## Disclaimer

Match data may occasionally be delayed or incomplete — nothing on this site should be used for betting or wagering decisions.

This site is provided for informational purposes only and is not affiliated with Valve, PandaScore, GRID, or any team, player, league, or organizer referenced on it. All team names, player names, and logos belong to their respective owners. See [Terms of Service](https://rskcs2.github.io/SwedishCS2/terms) and [Privacy Policy](https://rskcs2.github.io/SwedishCS2/privacy) for details.