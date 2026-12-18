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

The player leaderboard uses the last 90 days of available stats:

- Within the same team tier, player rating is 60% K/D and 40% ADR.
- A five-map neutral prior pulls very small samples toward average instead of multiplying the entire score by map count.
- The scored K/D input is capped at 1.7 so zero-death/outlier rows cannot overwhelm the leaderboard; the displayed K/D remains the actual value.
- At least three maps are required for an official player rank.
- **Team tier is based on the team's rank in its OWN regional Valve Regional Standings list**, not its global rank. Each tier is one full block the size of that region's allocation for the next Major.

### Current Major tier configuration

The active configuration is **FiReMAJOR Buenos Aires 2027**:

| Region | Major places per tier | Tier 1 | Tier 2 | Tier 3 |
|---|---:|---|---|---|
| Europe | 20 | #1–20 | #21–40 | #41–60 |
| Americas | 8 | #1–8 | #9–16 | #17–24 |
| Asia | 4 | #1–4 | #5–8 | #9–12 |

Formula: `tier = floor((regional VRS rank - 1) / regional Major slots) + 1`.

For example, Alliance was #36 in the December 7, 2026 European VRS list. With 20 European Major places, that makes Alliance **Tier 2**. A Tier 2 player ranks above every qualified Tier 3 or lower player, regardless of raw rating. Within each tier, the player rating decides order.

**When the next Major's regional allocation is confirmed, update `PLAYER_TIER_MAJOR_CONFIG` in `shared.js`** (the `major` label and `regionSlots` values). Team ranks themselves refresh from Valve's latest regional `live/` standings files; the slot counts are the part that changes from Major to Major.

The homepage's Top Players list uses the same regional tier-first ordering and player rating.

## Player portraits

Player portraits are sourced from the existing provider feeds:

- PandaScore `image_url` is used as the primary portrait where available.
- GRID's CS2 nationality directory is crawled gradually by the scheduled Worker and used as a fallback for missing or broken PandaScore portraits.
- The Worker stores the GRID portrait index in KV and joins it onto cached player data. Website visits never scrape Liquipedia or contact GRID for portraits.
- When neither provider has an image, the player card shows the player's full in-game name instead of initials or a blank portrait.

The GRID portrait crawl refreshes weekly. Its cursor is independent from the player roster cursor, so a failed page is retried without losing already collected portraits.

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