/**
 * SWE CS2 Tracker - Cloudflare Worker
 *
 * GET  /csgo/*   -> KV cache only; no esports API calls from visitors
 * GET  /news     -> KV cache only; refreshed by the scheduled handler
 * POST /central  -> KV cache (grid_series, the cached GRID series list)
 * POST /live     -> KV cache (grid_state_{id}, the cached GRID series state)
 *
 * Scheduled handler (cron): Fetches from PandaScore + GRID + Fragbite, stores in KV
 *
 * Built for the Workers FREE plan (10 ms CPU per invocation). Every cron tick
 * runs ONE job from SCHEDULE, data is stored in small KV pieces (players per
 * page, matches and player stats per week) and visitor routes only return
 * stored text. All providers and fallbacks from the earlier version are kept.
 *   GET  /csgo/players?page=N        page N of the Swedish players (100 per page)
 *   GET  /csgo/matches/past?page=N   PAGE N = ONE WEEK of finished matches, newest week first
 *   GET  /csgo/player-stats?page=N   PAGE N = ONE WEEK of player rows, newest week first
 *
 * Secrets: PANDASCORE_TOKEN, GRID_TOKEN, WORKER_SECRET, TURNSTILE_SECRET
 * KV Namespaces: MATCH_DATA
 */

const ALLOWED_ORIGINS = ['https://rskcs2.github.io'];
const GRID_CENTRAL    = 'https://api-op.grid.gg/central-data/graphql';
const GRID_LIVE       = 'https://api-op.grid.gg/live-data-feed/series-state/graphql';
const GRID_FILE_DOWNLOAD = 'https://api.grid.gg/file-download';
const PANDA_BASE      = 'https://api.pandascore.co';
const TURNSTILE_VERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
const SESSION_TTL_MS  = 30 * 60 * 1000;
const UPSTREAM_TIMEOUT_MS = 10_000;

async function fetchUpstream(input, init = {}, timeoutMs = UPSTREAM_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(input, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

const KV_LIVE_DATA       = 'live_data';
const KV_HISTORY_DATA    = 'history_data';
const KV_HISTORY_CURSOR  = 'history_cursor';
const KV_SWEDISH_TEAMS   = 'swedish_teams';
const KV_SWEDISH_TEAM_NAMES = 'swedish_team_names';
const KV_PLAYER_STATS    = 'player_game_stats';
const KV_STATS_QUEUE     = 'player_stats_queue';
const KV_STATS_DONE      = 'player_stats_done';
const KV_GRID_CS2_TITLE_ID = 'grid_cs2_title_id';
const KV_STATS_MIGRATION = 'player_stats_migration_version';
const KV_NEWS_DATA       = 'fragbite_news';
const KV_NEWS_RETRY_AFTER = 'fragbite_news_retry_after'; // throttle retry attempts after a failed initial fetch
// Discovered (not guessed) GRID <-> PandaScore identity mappings - see the
// "GRID PROVIDER / TEAM ID DISCOVERY" section below for how these get
// populated. Both are single blobs (one KV key each, holding every team)
// rather than one key per team, to keep this at effectively zero ongoing
// write cost once populated.
const KV_GRID_PANDASCORE_PROVIDER = 'grid_pandascore_provider_name';
const KV_GRID_TEAM_ID_MAP = 'grid_team_id_map'; // { [pandaTeamId]: gridTeamId }
const KV_SEASON_TOTALS   = 'grid_season_totals'; // { [playerKey]: {...} } - GRID series-aggregated totals
const KV_ROSTER_REFRESH_CURSOR = 'team_roster_refresh_cursor'; // round-robin cursor for low-volume scheduled roster refreshes

// ── SHARDED STORAGE (Workers FREE plan: 10 ms CPU per invocation) ─────────
// KV_LIVE_DATA, KV_HISTORY_DATA, KV_PLAYER_STATS, KV_STATS_QUEUE and
// KV_STATS_DONE above are the old single-blob keys. They are no longer read
// or written (parsing them is what exceeded the CPU cap). They can be deleted
// from the KV namespace in the Cloudflare dashboard.
const KV_TEAM_MAP        = 'swedish_team_map';   // { pandaTeamId: name }
const KV_PLAYERS_STATE   = 'players_state';      // paging state of the player refresh
const KV_PLAYER_PORTRAITS = 'player_portraits'; // GRID portrait URLs indexed by normalized player name
const KV_PLAYER_PORTRAITS_STATE = 'player_portraits_state'; // independent GRID portrait crawl cursor
const PLAYER_PORTRAIT_REFRESH_MS = 7 * 24 * 60 * 60 * 1000;
const PLAYERS_P          = 'players_p';          // players_p1, players_p2, ...
const KV_LIVE_RUNNING    = 'live_running';
const KV_LIVE_UPCOMING   = 'live_upcoming';
const KV_LIVE_STATUS     = 'live_status';        // { players, running_matches, upcoming_matches } sources
const KV_GRID_SERIES     = 'grid_series';        // cached GRID series list (Swedish teams), served on POST /central
const GRID_STATE         = 'grid_state_';        // grid_state_{seriesId}, served on POST /live
const KV_HIST_WEEKS      = 'hist_weeks';         // JSON array of week numbers, newest first
const KV_HIST_STATE      = 'hist_state';         // backfill progress
const HIST_W             = 'hist_w';             // hist_w{weekNumber}
const KV_STATS_WEEKS     = 'stats_weeks';
const STATS_W            = 'stats_w';            // stats_w{weekNumber}
const SSTATE_W           = 'sstate_w';           // sstate_w{weekNumber}: which games had their stats handled
const KV_STATS_COMPLETE  = 'stats_complete';     // week numbers whose stats are fully handled
const SEASON_B           = 'season_b';           // season_b0 .. season_b7
const SEASON_BUCKETS     = 8;
const KV_LAST_CRON       = 'last_cron';

const WEEK_MS              = 7 * 24 * 60 * 60 * 1000;
const PLAYERS_PER_PAGE     = 100;
const HIST_PER_PAGE        = 50;   // matches per PandaScore page, keeps parsing small
const HIST_MAX_PAGES       = 80;   // backfill depth: 80 x 50 = 4000 matches
const STATS_WEEKS_SCANNED  = 6;    // incomplete weeks examined per stats tick
const STATS_MAX_AGE_MS     = 90 * 24 * 60 * 60 * 1000; // how far back player stats are collected
const GRID_STATE_CAP       = 6;    // GRID series-state requests per history/overlay job
const ROSTER_BATCH_SIZE_TICK = 5;  // missing rosters filled per roster tick
const ROSTER_ROTATION_EVERY_N_CYCLES = 20; // regular roster round robin, about every 12 hours

// One tick = one job. 12 ticks = 36 minutes. Live data runs on 6 of 12 ticks,
// and while a match is running the quiet slots (history_back, news, players)
// become live ticks as well, so a live score is about 3 to 6 minutes old.
const SCHEDULE = [
  'live', 'history_recent', 'live', 'stats', 'roster', 'live',
  'live', 'history_back',   'live', 'stats', 'live', 'misc',
];
// Each non-GRID-native game in a batch costs up to 2 fetch() subrequests
// (1 PandaScore + 1 GRID series-state), not 3 - the GRID central
// series-discovery query used to be a 3rd per-game fetch, but it's now
// shared across the whole batch via makeGridSeriesCache (at most one
// fetch per distinct day in the batch, occasionally two if a day's tight
// window comes up empty and needs a wider retry). Cloudflare's free tier
// caps a single invocation at 50 subrequests total, and player-stats runs
// on its own tick (see STATS_TICK_OFFSET below), so 15 games × up to 2
// fetches + a handful of shared central-query fetches fits with headroom
// to spare.
// Lowered from 15 to 6 for the 10 ms CPU cap; stats run on 2 of every 12
// ticks, so this still handles about 12 games per 36 minutes.
const STATS_BATCH_SIZE   = 6;

// ── KV WRITE SAFETY / BUDGET ─────────────────────────────────────────────
// Cloudflare's free KV tier hard-caps writes at 1,000/day per namespace,
// resetting at 00:00 UTC. The planned daily budget is roughly:
//   live snapshots: 480 writes (one every three-minute cron tick)
//   history cursor/data: up to ~120 writes
//   player stats queue/done/data: up to ~180 writes
//   scheduled roster batch: up to ~40 writes in an extreme all-changed case
//   news: 6 writes for four-hour refreshes, plus rare failure-throttle writes
// Team metadata keys are write-on-change. Roster/news requests from visitors
// are forbidden. This leaves headroom, but the limit is still finite; logs
// below distinguish writes that succeeded, were skipped, or failed.
//
//  1. safePut() - every .put() goes through this. A quota rejection (or any
//     other KV error) is logged and returned instead of aborting the tick.
//  2. putIfChanged() - skips the write entirely when the serialized value
//     is byte-identical to what's already stored. It costs a read, but the
//     free tier's read budget is 100k/day and this namespace is far below it.
async function safePut(env, key, value, opts) {
  try {
    await env.MATCH_DATA.put(key, value, opts);
    return true;
  } catch (err) {
    console.error(`[KV] put(${key}) failed: ${err.message}`);
    return false;
  }
}

async function putIfChanged(env, key, valueObj, opts) {
  const serialized = typeof valueObj === 'string' ? valueObj : JSON.stringify(valueObj);
  try {
    const existing = await env.MATCH_DATA.get(key);
    if (existing === serialized) return false;
  } catch (err) {
    // A KV read failure should not silently masquerade as an unchanged key.
    // Try the write anyway, but make the degraded check visible in the logs.
    console.warn(`[KV] get(${key}) failed during putIfChanged: ${err.message}; attempting write`);
  }
  return (await safePut(env, key, serialized, opts)) ? true : null;
}

// Runs one step of the cron. A failure is logged and returns the fallback,
// so one broken step can never stop the steps after it (this is what keeps
// the live_data write alive every single tick).
async function step(label, fn, fallback = null) {
  try {
    return await fn();
  } catch (err) {
    console.error(`[CRON] Step "${label}" failed: ${err.message}`);
    return fallback;
  }
}

// Background tasks (team metadata, history rotation, player-stats queue)
// don't need to run every tick - only the live scoreboard does. Gating them
// to a fraction of ticks keeps total daily writes under the 1,000 cap even
// during a full slate of live matches. With the cron at */3 (480 ticks/day),
// running heavy tasks 1 tick in 8 (~every 24 min) budgets worst-case to:
//   live:     480 ticks × 1 write (only-if-changed)        =  480/day
//   team:      60 ticks × 2 writes (only-if-changed)       =  120/day
//   history:   60 ticks × up to 2 writes                   =  120/day
//   stats:     60 ticks × 3 writes                         =  180/day
//                                                    total  ≈  900/day
// ~100 writes of headroom under the cap, and putIfChanged trims the live
// number further in practice (no write when nothing actually changed).
//
// Team-metadata/history and player-stats used to share the same "heavy"
// tick. They're now split onto two different tick offsets (see
// isMetadataTick / isStatsTick, near handleScheduled) so their fetch()
// subrequests don't stack up in the same invocation - see the comment
// above handleScheduled for why that matters.
const HEAVY_TASK_EVERY_N_TICKS = 8;
const CRON_INTERVAL_MINUTES = 3; // must match the cron trigger (*/3 * * * *)

function corsHeaders(origin) {
  const headers = {
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-Session-Token',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin',
  };
  if (ALLOWED_ORIGINS.includes(origin)) headers['Access-Control-Allow-Origin'] = origin;
  return headers;
}

// ── SESSION TOKEN ──────────────────────────────────────────────────────────
async function _hmacSign(message, secret) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']
  );
  const sigBuf = await crypto.subtle.sign('HMAC', key, enc.encode(message));
  return [...new Uint8Array(sigBuf)].map(b => b.toString(16).padStart(2, '0')).join('');
}

function _timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function createSessionToken(secret) {
  const expiresAt = Date.now() + SESSION_TTL_MS;
  const sig = await _hmacSign(String(expiresAt), secret);
  return { session: `${expiresAt}.${sig}`, expiresAt };
}

async function verifySessionToken(token, secret) {
  if (!secret || typeof token !== 'string' || token.length > 160) return false;
  const match = token.match(/^(\d{13})\.([a-f0-9]{64})$/);
  if (!match) return false;
  const expiry = Number(match[1]);
  if (!Number.isSafeInteger(expiry) || Date.now() > expiry) return false;
  const expected = await _hmacSign(match[1], secret);
  return _timingSafeEqual(match[2], expected);
}

async function verifyTurnstileToken(token, secret, remoteIp) {
  try {
    const res = await fetchUpstream(TURNSTILE_VERIFY_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ secret, response: token, remoteip: remoteIp || '' }),
    }, 8_000);
    const raw = await res.text();
    if (!res.ok) return { success: false, 'error-codes': [`siteverify-http-${res.status}`] };
    try {
      return JSON.parse(raw);
    } catch (_) {
      return { success: false, 'error-codes': ['siteverify-non-json-response'] };
    }
  } catch (err) {
    console.warn(`[TURNSTILE] Siteverify failed: ${err.message}`);
    return { success: false, 'error-codes': ['siteverify-request-failed'] };
  }
}

async function isAuthorized(request, env) {
  const origin = request.headers.get('Origin') || '';
  const session = request.headers.get('X-Session-Token') || '';
  if (!env.WORKER_SECRET || !ALLOWED_ORIGINS.includes(origin)) return false;
  return verifySessionToken(session, env.WORKER_SECRET);
}

// ── HELPER: fetch from PandaScore with pagination ──────────────────────
// Returns an array of results, OR `null` if the very first page could not
// be fetched at all (network error, 429, 5xx, etc.). This distinction is
// load-bearing: every caller in this file that has a GRID fallback checks
// `=== null` to decide whether to use it. Previously this always returned
// an array (possibly empty) no matter how the request failed, so a 429 on
// page 1 looked identical to "PandaScore says there are 0 results" and
// every GRID fallback that depended on `=== null` silently never fired.
// A failure on page 2+ (after page 1 already returned real data) still
// returns the partial results as an array - that's a genuine partial
// dataset, not a total failure, and is better than discarding it.
async function fetchPandascoreWithPagination(url, token, maxPages = 999) {
  // Never send malformed requests with a missing token. Scheduled callers can
  // preserve their last-known-good KV data until credentials are configured.
  if (!token) {
    console.warn('[PANDA] Request skipped because PANDASCORE_TOKEN is not configured');
    return null;
  }
  const results = [];
  let page = 1;
  let hasMore = true;
  let failedFirstPage = false;
  while (hasMore && page <= maxPages) {
    const paginatedUrl = `${url}${url.includes('?') ? '&' : '?'}page=${page}`;
    try {
      const res = await fetchUpstream(paginatedUrl, {
        headers: { 'Authorization': `Bearer ${token}`, 'Accept': 'application/json' },
      });
      if (!res.ok) {
        if (res.status === 429) {
          const retryAfter = res.headers.get('Retry-After');
          console.warn(`PandaScore rate limit reached on page ${page}; Retry-After=${retryAfter || 'not provided'}. No immediate retry will be attempted.`);
        } else {
          console.error(`PandaScore request failed: ${res.status} (page ${page})`);
        }
        if (page === 1) failedFirstPage = true;
        hasMore = false;
        break;
      }
      const data = await res.json();
      results.push(...(data || []));
      hasMore = data && data.length > 0;
      page++;
    } catch (err) {
      console.error(`PandaScore fetch error: ${err.message} (page ${page})`);
      if (page === 1) failedFirstPage = true;
      hasMore = false;
    }
  }
  if (failedFirstPage && results.length === 0) return null;
  return results;
}

// ── SINGLE TEAM ROSTER (KV-only visitor path + scheduled refresh) ─────────
// `team_roster_{id}`       -> latest cron-refreshed copy; no TTL
// `team_roster_stale_{id}` -> durable last-known-good copy, never expires
// Visitor requests only read these keys. Missing/invalidated keys are refreshed
// by cron, never by a page view. The legacy GRID roster fallback helpers below
// are retained for reference but are not called from the visitor path; the
// scheduled refresh intentionally uses one PandaScore request per team to keep
// free-provider usage low.
const GRID_ROSTER_CACHE_TTL_S = 6 * 60 * 60; // used only by the legacy GRID fallback helpers below

async function tryGridRosterFallback(teamId, env, nameHint = null) {
  if (!env.GRID_TOKEN) return null;

  const titleId = await resolveGridCs2TitleId(env.GRID_TOKEN, env);

  // 1) Cheapest and most reliable path: a mapping already *confirmed* via
  // GRID's own externalLinks field on a previous run (see
  // maybeCachePandaGridTeamMapping). No guessing, no fuzzy name matching -
  // just a direct ID lookup. This is what most calls should hit once the
  // map has warmed up for a team.
  if (titleId) {
    const teamIdMap = await getGridTeamIdMap(env);
    const mappedGridId = teamIdMap[String(teamId)];
    if (mappedGridId) {
      const roster = await fetchGridTeamRosterById(mappedGridId, titleId, env.GRID_TOKEN);
      if (roster && roster.players.length) {
        console.log(`[GRID] Roster fallback served for team ${teamId} via confirmed map -> ${mappedGridId}: ${roster.players.length} players`);
        await safePut(env, `team_roster_${teamId}`, JSON.stringify(roster), { expirationTtl: GRID_ROSTER_CACHE_TTL_S });
        await safePut(env, `team_roster_stale_${teamId}`, JSON.stringify(roster));
        return roster;
      }
    }
  }

  // 2) GRID's own externalId resolution - only attempted once we've
  // confirmed (via dataProviders(), not a guess) that PandaScore is
  // actually registered as a linked data provider on this account, and
  // under what exact name. A null result here (provider not linked, or a
  // linked provider that doesn't cover this team) just falls through to
  // the name-based path below rather than being treated as fatal.
  if (titleId) {
    const providerName = await resolvePandascoreProviderName(env.GRID_TOKEN, env);
    if (providerName) {
      const gridTeamId = await resolveGridTeamIdFromExternalId(teamId, titleId, env.GRID_TOKEN, providerName);
      if (gridTeamId) {
        const roster = await fetchGridTeamRosterById(gridTeamId, titleId, env.GRID_TOKEN);
        if (roster && roster.players.length) {
          console.log(`[GRID] Roster fallback served for team ${teamId} via externalId(${providerName})->${gridTeamId}: ${roster.players.length} players`);
          await safePut(env, `team_roster_${teamId}`, JSON.stringify(roster), { expirationTtl: GRID_ROSTER_CACHE_TTL_S });
          await safePut(env, `team_roster_stale_${teamId}`, JSON.stringify(roster));
          // Confirmed by GRID itself - worth caching in the same map so
          // future calls skip straight to step 1.
          const teamIdMap = await getGridTeamIdMap(env);
          if (teamIdMap[String(teamId)] !== gridTeamId) {
            teamIdMap[String(teamId)] = gridTeamId;
            await putIfChanged(env, KV_GRID_TEAM_ID_MAP, teamIdMap);
          }
          return roster;
        }
      }
    }
  }

  // 3) Name-based fallback (last resort). This also opportunistically
  // discovers and caches the ID mapping for this team via externalLinks
  // (see fetchGridTeamRosterByName), so a team that can only be found this
  // way today may not need to be next time.
  const teamName = nameHint || await resolveTeamNameFromId(teamId, env);
  if (!teamName) {
    console.warn(`[GRID] No team name available for team ${teamId} (no hint, none cached), cannot query GRID by name`);
    return null;
  }
  const roster = await fetchGridTeamRosterByName(teamName, env.GRID_TOKEN, env, teamId);
  if (!roster) {
    console.warn(`[GRID] No roster found for "${teamName}" (team ${teamId}) in the last ${GRID_ROSTER_LOOKBACK_DAYS} days`);
    return null;
  }
  console.log(`[GRID] Roster fallback served for "${teamName}" (team ${teamId}): ${roster.players.length} players`);
  await safePut(env, `team_roster_${teamId}`, JSON.stringify(roster), { expirationTtl: GRID_ROSTER_CACHE_TTL_S });
  await safePut(env, `team_roster_stale_${teamId}`, JSON.stringify(roster));
  return roster;
}

// Visitor-facing roster reads are deliberately KV-only. This function must
// never call PandaScore or GRID: cache misses are handled by the scheduler.
// The durable stale copy lets team pages remain usable during provider outages.
async function fetchTeamRoster(teamId, _token, env, _nameHint = null) {
  const kvKey = `team_roster_${teamId}`;
  const staleKey = `team_roster_stale_${teamId}`;

  const cached = await env.MATCH_DATA.get(kvKey);
  if (cached) return JSON.parse(cached);

  const stale = await env.MATCH_DATA.get(staleKey);
  if (stale) return JSON.parse(stale);

  throw new Error(`No cached roster exists for team ${teamId}; the next scheduled roster refresh will populate it`);
}

// Cron-only roster refresh. Unlike the visitor-facing function above, this
// deliberately bypasses KV first so that the scheduler can update a roster.
// No TTL is used for the fresh key: freshness is maintained by these scheduled
// pulls, and an unchanged roster should not generate needless KV writes.
async function refreshTeamRosterFromPandaScore(teamId, env) {
  if (!env.PANDASCORE_TOKEN) {
    console.warn(`[PANDA] Skipping scheduled roster refresh for team ${teamId}: PANDASCORE_TOKEN is not configured`);
    return false;
  }

  const url = `${PANDA_BASE}/teams/${encodeURIComponent(teamId)}`;
  let res;
  try {
    res = await fetchUpstream(url, {
      headers: { 'Authorization': `Bearer ${env.PANDASCORE_TOKEN}`, 'Accept': 'application/json' },
    });
  } catch (err) {
    console.error(`[PANDA] Scheduled GET /teams/${teamId} network error: ${err.message}`);
    return false;
  }

  if (!res.ok) {
    const retryAfter = res.status === 429 ? res.headers.get('Retry-After') : null;
    console.error(`[PANDA] Scheduled GET /teams/${teamId} failed: HTTP ${res.status}${retryAfter ? ` (Retry-After ${retryAfter}s)` : ''}; cached roster retained`);
    return false;
  }

  let data;
  try {
    data = await res.json();
  } catch (err) {
    console.error(`[PANDA] Scheduled GET /teams/${teamId} returned invalid JSON: ${err.message}`);
    return false;
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    console.error(`[PANDA] Scheduled GET /teams/${teamId} returned an unexpected payload; cached roster retained`);
    return false;
  }

  const serialized = JSON.stringify(data);
  const freshResult = await putIfChanged(env, `team_roster_${teamId}`, serialized);
  const staleResult = await putIfChanged(env, `team_roster_stale_${teamId}`, serialized);
  if (freshResult === null || staleResult === null) {
    console.error(`[PANDA] Roster data fetched for team ${teamId}, but one or more KV writes failed`);
    return false;
  }

  console.log(`[PANDA] Scheduled roster refresh for team ${teamId}: ${freshResult || staleResult ? 'data changed/saved' : 'unchanged'}`);
  return true;
}

// ── GRID QUERIES (from shared.js) ───────────────────────────────────────
const QUERY_CS2_SERIES = `
  query CS2Series($gte: String!, $lte: String!) {
    allSeries(
      filter: { startTimeScheduled: { gte: $gte, lte: $lte } }
      orderBy: StartTimeScheduled
      first: 50
    ) {
      edges {
        node {
          id
          startTimeScheduled
          title { nameShortened }
          tournament { name }
          format { nameShortened }
          teams {
            baseInfo { id name logoUrl }
            scoreAdvantage
          }
        }
      }
    }
  }
`;

const QUERY_SERIES_STATE = `
  query SeriesState($id: ID!) {
    seriesState(id: $id) {
      id
      started
      finished
      teams { name won }
      games {
        sequenceNumber
        started
        finished
        map { name }
        teams { name score }
      }
    }
  }
`;

// NOTE: `players` here resolves to the `GamePlayerState` interface, not the
// concrete `GamePlayerStateCs2` type directly - kills/deaths/killAssistsGiven
// live on the interface so they're selectable bare, but headshots and
// damageDealt only exist on GamePlayerStateCs2 and MUST be behind an inline
// fragment. Selecting them bare (as a prior version of this query did) is a
// validation error ("Field 'X' in type 'GamePlayerState' is undefined"),
// which GRID rejects for the whole query, not just those two fields -
// seriesState comes back null and every game in the batch silently produces
// zero rows, which is exactly what "teams { score }" is also needed to
// derive ADR from since GRID has no direct per-round-damage field.
// Extended to also pull weaponKills/multikills/firstKill on the per-game
// players (GamePlayerStateCs2 - zero extra GRID calls, same query, we were
// already paying for this request) and a top-level `teams` selection giving
// GRID's own series-aggregated totals per player (SeriesTeamStateCs2 /
// SeriesPlayerStateCs2) for a season-totals rollup - see updateSeasonTotals().
const QUERY_SERIES_STATE_PLAYERS = `
  query SeriesStatePlayers($id: ID!) {
    seriesState(id: $id) {
      id
      teams {
        ... on SeriesTeamStateCs2 {
          name
          players {
            ... on SeriesPlayerStateCs2 {
              name
              kills
              deaths
              headshots
              multikills { numberOfKills count }
            }
          }
        }
      }
      games {
        sequenceNumber
        finished
        map { name }
        teams {
          name
          score
          players {
            name
            kills
            deaths
            killAssistsGiven
            ... on GamePlayerStateCs2 {
              headshots
              damageDealt
              firstKill
              weaponKills { weaponName count }
              multikills { numberOfKills count }
            }
          }
        }
      }
    }
  }
`;

// GRID's `players` query supports filtering directly by nationality (ISO
// 3166-1 Alpha-3 code) and by title. Unlike the series-scanning roster
// fallback above, this doesn't need a team name or a recent series to
// exist - it can discover "every Swedish CS2 player GRID knows about" the
// same way PandaScore's filter[nationality]=SE does. See
// fetchGridSwedishPlayers() / resolveGridCs2TitleId().
const QUERY_TITLES = `
  query Titles {
    titles {
      id
      name
      nameShortened
    }
  }
`;

const QUERY_PLAYERS_BY_NATIONALITY = `
  query PlayersByNationality($nationalityCode: String!, $titleId: ID!, $after: String) {
    players(
      filter: { nationality: { code: { equals: $nationalityCode } }, titleId: $titleId }
      first: 50
      after: $after
    ) {
      edges {
        node {
          id
          nickname
          fullName
          imageUrl
          nationality { code name }
          roles { name }
          team { id name logoUrl }
        }
      }
      pageInfo { hasNextPage endCursor }
      totalCount
    }
  }
`;

// Direct roster-by-GRID-team-ID lookup. Far more reliable than scanning
// recent series for player names (fetchGridTeamRosterByName below) because
// it reads GRID's own current roster assignment instead of reconstructing
// one from whoever happened to play in the last few series. Requires a
// resolved GRID team ID (see resolveGridTeamIdFromExternalId).
const QUERY_PLAYERS_BY_TEAM = `
  query PlayersByTeam($teamId: ID!, $titleId: ID!, $after: String) {
    players(
      filter: { teamIdFilter: { id: { equals: $teamId } }, titleId: $titleId }
      first: 50
      after: $after
    ) {
      edges {
        node {
          id
          nickname
          fullName
          nationality { code name }
          roles { name }
        }
      }
      pageInfo { hasNextPage endCursor }
    }
  }
`;

// Resolves GRID's own team ID from another data provider's team ID (e.g.
// PandaScore's numeric team ID), via GRID's externalId mapping. Requires
// knowing the exact provider name string GRID uses internally - see
// resolvePandascoreProviderName() below, which discovers this instead of
// guessing it.
const QUERY_TEAM_ID_BY_EXTERNAL_ID = `
  query TeamIdByExternal($dataProviderName: String!, $externalTeamId: ID!, $titleId: ID!) {
    teamIdByExternalId(
      dataProviderName: $dataProviderName
      externalTeamId: $externalTeamId
      titleId: $titleId
    )
  }
`;

async function resolveGridTeamIdFromExternalId(pandaTeamId, titleId, gridToken, providerName) {
  try {
    const result = await queryGridCentral(
      { dataProviderName: providerName, externalTeamId: String(pandaTeamId), titleId },
      gridToken,
      QUERY_TEAM_ID_BY_EXTERNAL_ID
    );
    return result?.data?.teamIdByExternalId || null;
  } catch (err) {
    console.warn(`[GRID] teamIdByExternalId lookup failed for PandaScore team ${pandaTeamId}: ${err.message}`);
    return null;
  }
}

// ── GRID PROVIDER / TEAM ID DISCOVERY (replaces the old hardcoded guess) ──
// dataProviders() is a documented Central Data query that lists every data
// provider GRID actually recognizes by name. Resolving it once (cached
// indefinitely, same TTL as the CS2 title ID) tells us definitively whether
// PandaScore is linked at all on this account and under what exact string -
// instead of hardcoding "PANDASCORE" and silently falling through to the
// name-based fallback on every single miss.
const QUERY_DATA_PROVIDERS = `
  query DataProviders {
    dataProviders { name description }
  }
`;

async function resolvePandascoreProviderName(token, env) {
  const cached = await env.MATCH_DATA.get(KV_GRID_PANDASCORE_PROVIDER);
  if (cached) return cached === '__none__' ? null : cached;

  const result = await queryGridCentral({}, token, QUERY_DATA_PROVIDERS);
  const providers = result?.data?.dataProviders || [];
  const match = providers.find(p => /pandascore/i.test(p.name || ''));

  // Cache the negative result too, or a genuine "not linked" answer gets
  // re-queried on every single roster-fallback call.
  await safePut(env, KV_GRID_PANDASCORE_PROVIDER, match ? match.name : '__none__',
    { expirationTtl: GRID_TITLE_ID_CACHE_TTL_S });

  if (!match) {
    console.warn(`[GRID] No PandaScore-named data provider found. Available providers: ${providers.map(p => p.name).join(', ') || '(none returned)'}`);
  } else {
    console.log(`[GRID] Confirmed PandaScore data provider name: "${match.name}"`);
  }
  return match?.name || null;
}

// A team's externalLinks field is the ground truth for "is this GRID team
// actually linked to PandaScore, and under what ID" - more reliable than
// teamIdByExternalId, which requires already knowing the provider name AND
// depends on that specific team having been linked. Used opportunistically
// whenever we've already found a GRID team by name match, to upgrade that
// one-off match into a permanent, guess-free mapping for next time.
const QUERY_TEAM_EXTERNAL_LINKS = `
  query TeamExternalLinks($id: ID!) {
    team(id: $id) {
      id
      externalLinks { dataProvider { name } externalEntity { id } }
    }
  }
`;

async function getGridTeamIdMap(env) {
  try {
    return JSON.parse(await env.MATCH_DATA.get(KV_GRID_TEAM_ID_MAP) || '{}');
  } catch (_) {
    return {};
  }
}

// Confirms (via GRID's own externalLinks data, not a guess) that a
// name-matched GRID team really does correspond to a given PandaScore team
// ID, and if so, caches that mapping permanently in one shared KV blob.
// Every subsequent roster-fallback call for this team then skips both the
// externalId guess AND the fuzzy name-matching path entirely.
async function maybeCachePandaGridTeamMapping(pandaTeamId, gridTeamId, gridToken, env) {
  try {
    const teamIdMap = await getGridTeamIdMap(env);
    if (teamIdMap[String(pandaTeamId)] === gridTeamId) return; // already confirmed

    const result = await queryGridCentral({ id: gridTeamId }, gridToken, QUERY_TEAM_EXTERNAL_LINKS);
    const links = result?.data?.team?.externalLinks || [];
    const pandaLink = links.find(l => /pandascore/i.test(l.dataProvider?.name || ''));

    if (pandaLink && String(pandaLink.externalEntity?.id) === String(pandaTeamId)) {
      teamIdMap[String(pandaTeamId)] = gridTeamId;
      await putIfChanged(env, KV_GRID_TEAM_ID_MAP, teamIdMap);
      console.log(`[GRID] Confirmed & cached team mapping via externalLinks: Panda ${pandaTeamId} -> GRID ${gridTeamId}`);
    } else {
      console.log(`[GRID] Team ${gridTeamId} has no confirmed PandaScore externalLink matching ${pandaTeamId} (providers seen: ${links.map(l => l.dataProvider?.name).join(', ') || 'none'})`);
    }
  } catch (err) {
    console.warn(`[GRID] externalLinks check failed for team ${gridTeamId}: ${err.message}`);
  }
}

async function fetchGridTeamRosterById(gridTeamId, titleId, gridToken) {
  const players = [];
  let after = null;
  let hasNextPage = true;
  let pages = 0;
  const MAX_PAGES = 4; // 50/page - a roster is never more than a handful of players

  while (hasNextPage && pages < MAX_PAGES) {
    const result = await queryGridCentral(
      { teamId: gridTeamId, titleId, after },
      gridToken,
      QUERY_PLAYERS_BY_TEAM
    );
    const conn = result?.data?.players;
    if (!conn) {
      console.error(`[GRID] players(teamIdFilter=${gridTeamId}) query failed on page ${pages + 1}`);
      break;
    }
    for (const edge of (conn.edges || [])) {
      const n = edge.node;
      players.push({ id: n.id, name: n.nickname || n.fullName || '?', nationality: n.nationality?.code || null, source: 'grid' });
    }
    hasNextPage = !!conn.pageInfo?.hasNextPage;
    after = conn.pageInfo?.endCursor || null;
    pages++;
  }

  return players.length ? { players, source: 'grid', fetched_at: new Date().toISOString() } : null;
}

// ── TEAM NAME MATCHING ────────────────────────────────────────────────────
function normName(name) {
  return (name || '').toLowerCase().replace(/esports?|gaming|team\s|\.|\s/g, '').trim();
}

function normMapName(name) {
  return String(name || '').toLowerCase()
    .replace(/^de[_ -]?/, '')
    .replace(/[^a-z0-9]/g, '');
}

function findGridGameForMeta(seriesGames, meta) {
  const games = Array.isArray(seriesGames) ? seriesGames : [];
  if (!games.length) return null;

  const mapKey = normMapName(meta?.mapName);
  if (mapKey) {
    const byMap = games.find(game => normMapName(game?.map?.name) === mapKey);
    if (byMap) return byMap;
  }

  const sequence = Number(meta?.sequenceNumber);
  if (Number.isFinite(sequence)) {
    const bySequence = games.find(game => Number(game?.sequenceNumber) === sequence);
    if (bySequence) return bySequence;

    // PandaScore's stored map position can be 1-based while GRID's sequence
    // can be 0-based (or vice versa). Try both only after map-name matching.
    const byZeroBased = games.find(game => Number(game?.sequenceNumber) === sequence - 1);
    if (byZeroBased) return byZeroBased;
    const byOneBased = games.find(game => Number(game?.sequenceNumber) === sequence + 1);
    if (byOneBased) return byOneBased;

    const position = sequence - 1;
    if (Number.isInteger(position) && position >= 0 && position < games.length) return games[position];
  }

  return games.length === 1 ? games[0] : null;
}

// Resolve a GRID side only when it uniquely matches one of the match's
// stored teams. Never silently label an unknown GRID team as meta.t2.
function matchGridTeamToMeta(gridName, meta) {
  const target = normName(gridName);
  if (!target) return null;
  const candidates = [meta?.t1, meta?.t2].filter(team => team?.id != null && team?.name);
  const exact = candidates.filter(team => normName(team.name) === target);
  if (exact.length === 1) return exact[0];
  if (exact.length > 1) return null;

  const partial = candidates.filter(team => {
    const name = normName(team.name);
    return name.length >= 4 && target.length >= 4 &&
      (name.includes(target) || target.includes(name));
  });
  return partial.length === 1 ? partial[0] : null;
}

function findGridSeries(t1Name, t2Name, gridSeriesList) {
  const n1 = normName(t1Name), n2 = normName(t2Name);
  return gridSeriesList.find(s => {
    const gn = s.teams?.map(t => normName(t.baseInfo?.name)) || [];
    return gn.some(n => n === n1 || n.includes(n1) || n1.includes(n)) &&
           gn.some(n => n === n2 || n.includes(n2) || n2.includes(n));
  }) || null;
}

async function queryGridCentral(variables, token, query = QUERY_CS2_SERIES) {
  try {
    const res = await fetchUpstream(GRID_CENTRAL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': token },
      body: JSON.stringify({ query, variables }),
    });
    if (!res.ok) {
      console.error(`GRID central query failed: ${res.status}`);
      return null;
    }
    const json = await res.json();
    if (json.errors?.length) {
      console.error(`GRID central query errors: ${json.errors.map(e => e.message).join(', ')}`);
    }
    return json;
  } catch (err) {
    console.error(`GRID central fetch error: ${err.message}`);
    return null;
  }
}

// ── GRID NATIONALITY-BASED PLAYER DISCOVERY ────────────────────────────────
// Resolves and caches (long TTL - this practically never changes) the GRID
// title ID for CS2, so QUERY_PLAYERS_BY_NATIONALITY can filter to CS2 only
// instead of returning a Swedish Dota/Valorant/LoL player by mistake.
const GRID_TITLE_ID_CACHE_TTL_S = 30 * 24 * 60 * 60;

async function resolveGridCs2TitleId(token, env) {
  const cached = await env.MATCH_DATA.get(KV_GRID_CS2_TITLE_ID);
  if (cached) return cached;

  const result = await queryGridCentral({}, token, QUERY_TITLES);
  const titles = result?.data?.titles || [];
  const cs2 = titles.find(t =>
    /counter-?strike\s*2|^cs2$/i.test(t.name || '') || /^cs2$/i.test(t.nameShortened || '')
  );
  if (!cs2) {
    console.error(`[GRID] Could not find a CS2 title in GRID's titles list (${titles.length} titles returned)`);
    return null;
  }
  await safePut(env, KV_GRID_CS2_TITLE_ID, cs2.id, { expirationTtl: GRID_TITLE_ID_CACHE_TTL_S });
  return cs2.id;
}

// GRID's nationality codes are ISO 3166-1 Alpha-3 ("SWE"), while
// PandaScore's is ISO 3166-1 Alpha-2 ("SE") - this is the one static
// mapping needed since we only ever query for Sweden here.
const NATIONALITY_ALPHA2_TO_ALPHA3 = { SE: 'SWE' };

// Direct 1:1-ish replacement for fetchSwedishPlayers() when PandaScore is
// unavailable. Returns players shaped close enough to PandaScore's format
// that the rest of the app (shared.js / players.html) doesn't need to know
// the difference: current_team.{id,name,image_url}, name, role, image_url.
// GRID ids are prefixed 'grid-' (same convention already used for
// GRID-derived match/opponent ids elsewhere in this file) so they can never
// collide with a real PandaScore numeric id.
async function fetchGridSwedishPlayers(nationalityAlpha2, token, env) {
  const nationalityCode = NATIONALITY_ALPHA2_TO_ALPHA3[nationalityAlpha2];
  if (!nationalityCode) {
    console.warn(`[GRID] No alpha-3 mapping for nationality "${nationalityAlpha2}", cannot query GRID players by nationality`);
    return null;
  }
  const titleId = await resolveGridCs2TitleId(token, env);
  if (!titleId) return null;

  const players = [];
  let after = null;
  let hasNextPage = true;
  let pages = 0;
  const MAX_PAGES = 20; // 50/page → up to 1000 players, generous headroom

  while (hasNextPage && pages < MAX_PAGES) {
    const result = await queryGridCentral(
      { nationalityCode, titleId, after },
      token,
      QUERY_PLAYERS_BY_NATIONALITY
    );
    const conn = result?.data?.players;
    if (!conn) {
      console.error(`[GRID] players(nationality=${nationalityCode}) query failed on page ${pages + 1}`);
      return players.length ? players : null;
    }
    for (const edge of (conn.edges || [])) {
      const n = edge.node;
      players.push({
        id: `grid-p-${n.id}`,
        name: n.nickname || n.fullName || '?',
        role: n.roles?.[0]?.name || null,
        image_url: n.imageUrl || null,
        nationality: nationalityAlpha2,
        current_team: n.team ? {
          id: `grid-${n.team.id}`,
          name: n.team.name,
          image_url: n.team.logoUrl || null,
        } : null,
        source: 'grid',
      });
    }
    hasNextPage = !!conn.pageInfo?.hasNextPage;
    after = conn.pageInfo?.endCursor || null;
    pages++;
  }

  console.log(`[GRID] Nationality fallback served ${players.length} "${nationalityCode}" players across ${pages} page(s)`);
  return players;
}

async function queryGridLive(seriesId, token) {
  try {
    const res = await fetchUpstream(GRID_LIVE, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': token },
      body: JSON.stringify({ query: QUERY_SERIES_STATE, variables: { id: seriesId } }),
    });
    if (!res.ok) {
      console.error(`GRID live query failed: ${res.status}`);
      return null;
    }
    return await res.json();
  } catch (err) {
    console.error(`GRID live fetch error: ${err.message}`);
    return null;
  }
}

// Same request shape fetchGridPlayerRows already uses successfully for
// per-game stats. Reused here to build a team roster from player names
// that showed up in recent series, since GRID has no documented direct
// "roster by team ID" query and does not share PandaScore's team IDs.
async function queryGridSeriesPlayers(seriesId, token) {
  try {
    const res = await fetchUpstream(GRID_LIVE, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': token },
      body: JSON.stringify({ query: QUERY_SERIES_STATE_PLAYERS, variables: { id: seriesId } }),
    });
    if (!res.ok) {
      console.error(`GRID series players query failed: ${res.status}`);
      return null;
    }
    const json = await res.json();
    if (json.errors?.length) {
      console.error(`GRID series players query errors: ${json.errors.map(e => e.message).join(', ')}`);
    }
    return json?.data?.seriesState || null;
  } catch (err) {
    console.error(`GRID series players fetch error: ${err.message}`);
    return null;
  }
}

async function fetchSwedishPlayers(token) {
  const url = `${PANDA_BASE}/csgo/players?filter[nationality]=SE&per_page=100`;
  return fetchPandascoreWithPagination(url, token);
}

// ── PANDASCORE INCIDENTS (roster/score-correction change feed) ────────────
// Roster caches are now refreshed by cron, not by team-page visits. This
// Incidents feed lets us invalidate the fresh cache after roster/score changes;
// the same metadata tick can then refresh one missing roster. Polling is gated
// to the ~24-minute metadata cadence rather than every live-data tick.
//
// NOTE: verify the exact filter/param names below against PandaScore's
// current Incidents API reference for your account/plan - this is built
// from their documented shape (type/created_after/sort), not a response
// confirmed against a live token.
async function fetchRecentPandaIncidents(token, sinceIso) {
  const url = `${PANDA_BASE}/csgo/incidents?filter[created_after]=${encodeURIComponent(sinceIso)}&sort=-created_at&per_page=100`;
  return fetchPandascoreWithPagination(url, token, 1);
}

// Cloudflare KV deletes have their own 1,000/day free-tier quota. Check that
// a fresh cache key exists before deleting it, so one incident repeated in
// the overlap window cannot consume delete quota over and over.
async function invalidateRostersForIncidents(incidents, env) {
  const rosterIncidents = (incidents || []).filter(i =>
    i.type === 'roster' || i.resource_type === 'team' || i.resource_type === 'roster'
  );
  let invalidated = 0;
  for (const inc of rosterIncidents) {
    const teamId = inc.team_id ?? inc.resource_id ?? inc.object_id;
    if (!teamId) continue;
    try {
      const freshKey = `team_roster_${teamId}`;
      const freshRoster = await env.MATCH_DATA.get(freshKey);
      if (!freshRoster) continue;
      await env.MATCH_DATA.delete(freshKey);
      invalidated++;
    } catch (err) {
      console.warn(`[INCIDENTS] Failed to invalidate roster cache for team ${teamId}: ${err.message}`);
    }
  }
  if (invalidated) {
    console.log(`[INCIDENTS] Invalidated ${invalidated} team roster cache(s) from ${rosterIncidents.length} roster-related incident(s)`);
  }
  return invalidated;
}

async function tryPanda(fetcher, fallback = null) {
  try {
    return await fetcher();
  } catch (err) {
    console.error(`PandaScore failed: ${err.message}`);
    return fallback;
  }
}

function saveSwedishTeamMetadata(players, env) {
  const ids = new Set();
  const names = new Set();

  for (const player of (players || [])) {
    const team = player.current_team;
    if (!team) continue;
    if (team.id) ids.add(String(team.id));
    if (team.name) names.add(team.name);
  }

  return Promise.all([
    putIfChanged(env, KV_SWEDISH_TEAMS, [...ids]),
    putIfChanged(env, KV_SWEDISH_TEAM_NAMES, [...names]),
  ]);
}

async function getCachedSwedishTeamNames(env) {
  try {
    return JSON.parse(await env.MATCH_DATA.get(KV_SWEDISH_TEAM_NAMES) || '[]');
  } catch (_) {
    return [];
  }
}

function isGridSwedishSeries(series, swedishTeamNames) {
  const targetNames = new Set((swedishTeamNames || []).map(normName));
  if (!targetNames.size) return false;

  return (series.teams || []).some(team =>
    targetNames.has(normName(team.baseInfo?.name))
  );
}

function gridSeriesToPandaMatch(series, state = null) {
  const teams = (series.teams || []).map(t => ({
    opponent: {
      id: `grid-${t.baseInfo?.id ?? ''}`,
      name: t.baseInfo?.name || 'TBD',
      image_url: t.baseInfo?.logoUrl || null,
    },
    scoreAdvantage: t.scoreAdvantage ?? 0,
  }));

  // GRID's per-game team objects (QUERY_SERIES_STATE's games[].teams) only
  // carry `name` and `score`, never an id - so per-game team ids have to be
  // resolved back to the series-level opponent by normalized name match,
  // the same strategy findGridSeries already uses. The previous version
  // read `t.id` directly, which GRID never returns, so every game-level
  // team ended up with `id: undefined`.
  function resolveOpponentByName(name) {
    return teams.find(t => normName(t.opponent.name) === normName(name)) || null;
  }

  const games = (state?.games || []).map(g => {
    const gTeams = (g.teams || []).map(t => {
      const matched = resolveOpponentByName(t.name);
      return {
        id: matched?.opponent?.id ?? null,
        team: { id: matched?.opponent?.id ?? null, name: t.name },
        score: t.score ?? 0,
      };
    });
    // GRID has no per-game winner field, only each team's map score - so
    // the winner has to be derived by comparing the two scores directly.
    // Without this, extractMapScore()'s fallback in shared.js (which reads
    // `game.winner.id`) always failed silently and every GRID match showed
    // a 0-0 map score.
    let winner = null;
    if (g.finished && gTeams.length === 2) {
      if (gTeams[0].score > gTeams[1].score) winner = gTeams[0].team;
      else if (gTeams[1].score > gTeams[0].score) winner = gTeams[1].team;
    }
    return {
      id: `grid-${series.id}-g${g.sequenceNumber}`,
      sequence_number: g.sequenceNumber,
      status: g.finished ? 'finished' : g.started ? 'running' : 'not_started',
      finished: !!g.finished,
      map: g.map ? { name: g.map.name } : null,
      teams: gTeams,
      winner,
    };
  });

  // Maps won per opponent, counted straight off each game's derived winner
  // above. This is what PandaScore's `results[].score` means (maps won,
  // not rounds) - GRID's series-level `teams` field only carries
  // `name`/`won`, never a score, so the old code was reading `st.score`,
  // a field that plain does not exist on GRID's response, and always got
  // `undefined ?? 0`. Every GRID-sourced match showed 0-0 as a result.
  const mapsWonByOpponentId = {};
  games.forEach(g => {
    if (g.winner?.id) mapsWonByOpponentId[g.winner.id] = (mapsWonByOpponentId[g.winner.id] || 0) + 1;
  });

  const results = teams.map(t => ({
    team_id: t.opponent.id,
    score: mapsWonByOpponentId[t.opponent.id] || 0,
  }));

  // Series winner: GRID's `teams { name won }` gives this directly and
  // handles BO1s/walkovers correctly, so it's used as-is rather than
  // re-derived from map counts. This was hardcoded to `null` before, which
  // is why GRID-sourced matches never got a win/loss badge and never
  // counted toward the SWE win/loss stats on the history page.
  let winner = null;
  if (state?.teams?.length) {
    const winningStateTeam = state.teams.find(st => st.won);
    if (winningStateTeam) {
      const matched = resolveOpponentByName(winningStateTeam.name);
      if (matched) winner = { id: matched.opponent.id };
    }
  }

  const finished = !!state?.finished;
  const started = !!state?.started;

  return {
    id: `grid-${series.id}`,
    begin_at: series.startTimeScheduled,
    end_at: finished ? series.startTimeScheduled : null,
    status: finished ? 'finished' : started ? 'running' : 'not_started',
    name: series.title?.nameShortened || `${teams[0]?.opponent?.name || 'TBD'} vs ${teams[1]?.opponent?.name || 'TBD'}`,
    opponents: teams.slice(0, 2),
    results,
    games,
    winner,
    league: null,
    serie: null,
    tournament: { name: series.tournament?.name || 'CS2' },
    grid_series_id: series.id,
    grid_state: state,
    source: 'grid',
  };
}

async function fetchGridSeriesWindow(gridToken, gte, lte, swedishTeamNames = []) {
  const result = await queryGridCentral({ gte, lte }, gridToken);
  const series = result?.data?.allSeries?.edges?.map(e => e.node) || [];
  return swedishTeamNames.length
    ? series.filter(s => isGridSwedishSeries(s, swedishTeamNames))
    : series;
}

async function fetchGridMatches(gridToken, swedishTeamNames, gte, lte, includeState = false) {
  const series = await fetchGridSeriesWindow(gridToken, gte, lte, swedishTeamNames);
  const out = [];

  // Capped so one busy day cannot exceed the 50 subrequest limit of a single run.
  for (const s of series.slice(0, 12)) {
    let state = null;
    if (includeState || new Date(s.startTimeScheduled) <= new Date()) {
      const live = await queryGridLive(s.id, gridToken);
      state = live?.data?.seriesState || null;
    }
    out.push(gridSeriesToPandaMatch(s, state));
  }

  return out;
}

async function fetchRunningMatches(token) {
  const url = `${PANDA_BASE}/csgo/matches/running?per_page=50&include=opponents,results,games,pick_bans`;
  return fetchPandascoreWithPagination(url, token, 1);
}

async function fetchUpcomingMatches(token) {
  const url = `${PANDA_BASE}/csgo/matches/upcoming?per_page=30&sort=begin_at&include=opponents`;
  return fetchPandascoreWithPagination(url, token, 1);
}

async function fetchSwedishTeamMatches(teamId, token) {
  const url = `${PANDA_BASE}/csgo/matches/past?filter[opponent_id]=${teamId}&per_page=100&include=opponents,results,games,winner&sort=-end_at`;
  return fetchPandascoreWithPagination(url, token);
}

function isSwedishTeam(match, swedishTeamIds) {
  if (!match.opponents || match.opponents.length < 2) return false;
  const team1Id = match.opponents[0]?.opponent?.id;
  const team2Id = match.opponents[1]?.opponent?.id;
  return swedishTeamIds.includes(team1Id) || swedishTeamIds.includes(team2Id);
}

// ── GRID TEAM ROSTER FALLBACK (name-based) ────────────────────────────────
// GRID doesn't share PandaScore's numeric team IDs, and its Central Data
// schema has no documented "roster by team ID" query in what's available
// to us, so a team ID alone can't be resolved on the GRID side directly.
// What DOES work, because fetchGridPlayerRows already proves it in
// production, is querying player names out of recent series states for a
// team NAME match. This builds a roster the same way: pull the team's
// recent series from Central Data, pull player names per game from
// Series State, and de-duplicate by name.
//
// This is now the SECOND choice, tried only after
// resolveGridTeamIdFromExternalId()/fetchGridTeamRosterById() (exact ID
// match via GRID's externalId mapping) comes up empty - see
// tryGridRosterFallback(). Kept as-is for when that mapping isn't
// available.
//
// Caveat: GRID's series-state player data has no nationality field, so a
// GRID-sourced roster will always classify as 'international' in
// classifyTeamCountry(). That badge only works correctly against a
// PandaScore-sourced roster. Everything else that reads team_roster_{id}
// (player names for stat matching, headshot counts, etc.) works fine
// against a GRID-sourced roster.
const GRID_ROSTER_LOOKBACK_DAYS = 90;
const GRID_ROSTER_MAX_SERIES = 5;

async function resolveTeamNameFromId(teamId, env) {
  // The id to name map is written when the player list pass finishes
  // (refreshPlayersPage). The old live_data blob is no longer read.
  const map = await readJson(env, KV_TEAM_MAP, null);
  return map?.[String(teamId)] || null;
}

async function fetchGridTeamRosterByName(teamName, gridToken, env = null, pandaTeamId = null) {
  const gte = new Date(Date.now() - GRID_ROSTER_LOOKBACK_DAYS * 24 * 60 * 60 * 1000).toISOString();
  const lte = new Date().toISOString();

  const central = await queryGridCentral({ gte, lte }, gridToken);
  const seriesList = central?.data?.allSeries?.edges?.map(e => e.node) || [];
  const target = normName(teamName);
  if (!target) return null;

  const matchingSeries = seriesList
    .filter(s => (s.teams || []).some(t => normName(t.baseInfo?.name) === target))
    .sort((a, b) => new Date(b.startTimeScheduled) - new Date(a.startTimeScheduled))
    .slice(0, GRID_ROSTER_MAX_SERIES);

  if (!matchingSeries.length) return null;

  // Opportunistic discovery: the GRID team ID for this name match is
  // already sitting in the series data we just fetched (QUERY_CS2_SERIES
  // selects teams { baseInfo { id name } }), so this costs nothing extra
  // to read. Checking its externalLinks against the PandaScore team ID
  // costs one GRID call, but only ever runs once per team - after that,
  // tryGridRosterFallback's step 1 (cached map) makes this whole
  // name-matching function unnecessary for this team.
  if (env && pandaTeamId) {
    const gridTeam = matchingSeries[0].teams?.find(t => normName(t.baseInfo?.name) === target);
    if (gridTeam?.baseInfo?.id) {
      await maybeCachePandaGridTeamMapping(pandaTeamId, gridTeam.baseInfo.id, gridToken, env);
    }
  }

  const seenNames = new Set();
  const players = [];

  for (const series of matchingSeries) {
    const state = await queryGridSeriesPlayers(series.id, gridToken);
    for (const game of (state?.games || [])) {
      for (const t of (game.teams || [])) {
        if (normName(t.name) !== target) continue;
        for (const p of (t.players || [])) {
          const key = normPlayerName(p.name);
          if (!key || seenNames.has(key)) continue;
          seenNames.add(key);
          players.push({ id: null, name: p.name, nationality: null, source: 'grid' });
        }
      }
    }
    // A single finished series is usually a full 5-man roster already.
    if (players.length >= 5) break;
  }

  return players.length ? { players, source: 'grid', fetched_at: new Date().toISOString() } : null;
}


// Each match is enriched independently, so one failing lookup can never
// stop the rest of the matches (or the live_data write after this).
async function attachGridStateToRunningMatches(runningMatches, swedishTeamIds, gridToken) {
  for (const match of runningMatches) {
    try {
      if (!isSwedishTeam(match, swedishTeamIds)) continue;
      const team1 = match.opponents?.[0]?.opponent?.name || '';
      const team2 = match.opponents?.[1]?.opponent?.name || '';
      const matchTime = new Date(match.begin_at);
      const startTime = new Date(matchTime.getTime() - 5 * 60 * 1000).toISOString();
      const endTime = new Date(matchTime.getTime() + 5 * 60 * 1000).toISOString();
      const centralResult = await queryGridCentral({ gte: startTime, lte: endTime }, gridToken);
      if (!centralResult?.data?.allSeries?.edges) continue;
      const gridSeriesList = centralResult.data.allSeries.edges.map(e => e.node);
      const matchedSeries = findGridSeries(team1, team2, gridSeriesList);
      if (matchedSeries) {
        const liveResult = await queryGridLive(matchedSeries.id, gridToken);
        match.grid_state = liveResult?.data?.seriesState || null;
        match.grid_series_id = matchedSeries.id;
      }
    } catch (err) {
      console.warn(`[GRID] State enrichment failed for match ${match?.id}: ${err.message}`);
    }
  }
  return runningMatches;
}

async function rotateHistoryTeam(env) {
  let teams = [];
  try {
    teams = JSON.parse(await env.MATCH_DATA.get(KV_SWEDISH_TEAMS) || '[]');
  } catch (_) {}

  if (!teams.length && env.PANDASCORE_TOKEN) {
    const players = await tryPanda(
      () => fetchSwedishPlayers(env.PANDASCORE_TOKEN),
      []
    );
    if (players && players.length) {
      const teamSet = new Set(
        players.map(p => p.current_team?.id).filter(Boolean).map(String)
      );
      teams = Array.from(teamSet);
      await saveSwedishTeamMetadata(players, env);
    }
  }

  if (teams.length === 0) return null;
  let cursor = parseInt(await env.MATCH_DATA.get(KV_HISTORY_CURSOR) || '0');
  cursor = cursor % teams.length;
  const teamId = teams[cursor];
  const nextCursor = (cursor + 1) % teams.length;
  await safePut(env, KV_HISTORY_CURSOR, String(nextCursor));
  return { teamId, cursor, nextCursor };
}

// Merges freshly fetched matches into the existing history, keyed by match
// id so re-fetches update rather than duplicate. Always returns the result
// sorted newest-first by begin_at: KV_HISTORY_DATA otherwise grows in
// whatever order teams happened to rotate through the scheduled job, not by
// match date, and every GET on /csgo/matches/past just slices the first
// per_page entries off the front without sorting. A freshly finished match
// that lands past that slice boundary in an unsorted array is invisible to
// the client forever (the frontend only ever requests page=1), which is
// exactly what made history look like it stopped updating. Sorting once
// here, at every write path, keeps the newest matches at the front no
// matter which team's rotation turn produced them.
async function mergeHistoryData(existing, newMatches) {
  const existingMap = new Map(existing.map(m => [m.id, m]));
  for (const match of newMatches) {
    existingMap.set(match.id, match);
  }
  return Array.from(existingMap.values())
    .sort((a, b) => new Date(b.begin_at) - new Date(a.begin_at));
}

// Loads the stored history, merges the new matches in, and writes it back
// (only if it changed). This replaces the same three-line block that used
// to be copied into three places in handleScheduled.
async function storeMergedHistory(env, newMatches) {
  const existingHistoryJson = await env.MATCH_DATA.get(KV_HISTORY_DATA);
  const existingHistory = existingHistoryJson ? JSON.parse(existingHistoryJson) : [];
  const mergedHistory = await mergeHistoryData(existingHistory, newMatches);
  await putIfChanged(env, KV_HISTORY_DATA, JSON.stringify(mergedHistory));
}

// ── FRAGBITE NEWS ─────────────────────────────────────────────────────────
// rss.fragbite.se has no CORS headers, so the browser can never fetch it
// directly - this is a plain server-side pull with a small regex parser
// (Workers have no DOMParser/XML library available, and the feed's shape
// is fixed and simple enough that a full XML parser would be overkill).
const FRAGBITE_RSS_URL = 'https://rss.fragbite.se/';

function parseFragbiteRss(xml) {
  const items = [];
  const itemRe = /<item>([\s\S]*?)<\/item>/g;
  let m;
  while ((m = itemRe.exec(xml))) {
    const block = m[1];
    const link    = (block.match(/<link>([\s\S]*?)<\/link>/) || [])[1]?.trim();
    const title   = (block.match(/<title><!\[CDATA\[([\s\S]*?)\]\]><\/title>/) || [])[1]?.trim();
    const descCdata = (block.match(/<description><!\[CDATA\[([\s\S]*?)\]\]><\/description>/) || [])[1] || '';
    const image   = (descCdata.match(/<img src="([^"]+)"/) || [])[1] || null;
    // The description CDATA is "<img .../><br />Actual summary text", so
    // strip the leading image tag and <br/> to get just the summary.
    const summary = descCdata.replace(/^<img[^>]*>\s*<br\s*\/?>/i, '').trim() || null;
    const pubDate = (block.match(/<pubDate>([\s\S]*?)<\/pubDate>/) || [])[1]?.trim() || null;
    if (!link || !title) continue;
    items.push({ title, link, image, summary, pubDate });
  }
  return items;
}

async function fetchFragbiteNews() {
  const res = await fetchUpstream(FRAGBITE_RSS_URL, { headers: { 'Accept': 'application/rss+xml, application/xml, text/xml' } });
  if (!res.ok) throw new Error(`Fragbite RSS request failed: ${res.status}`);
  const xml = await res.text();
  const items = parseFragbiteRss(xml);
  // Fragbite's feed mixes in non-CS content (e.g. general esports/Twitch
  // news filed under /all/news/) alongside /cs/news/ items. This tracker
  // is CS2-only, so keep just the CS items.
  return items.filter(i => i.link.includes('/cs/news/')).slice(0, 12);
}

// Fragbite is not a live scoreboard. Fetch it from cron only, every four hours
// (or once on the first scheduled run if no cached feed exists). A site visit
// never refreshes this feed, and a failed pull leaves the previous copy intact.
async function refreshFragbiteNews(env) {
  try {
    const items = await fetchFragbiteNews();
    const record = { fetchedAt: Date.now(), items };
    const result = await putIfChanged(env, KV_NEWS_DATA, record);
    if (result === null) throw new Error('Fragbite data was fetched but the KV write failed');
    console.log(`[NEWS] Scheduled Fragbite refresh completed: ${items.length} CS news items (${result ? 'saved' : 'unchanged'})`);
    return items.length;
  } catch (err) {
    // If the initial fetch OR its KV write fails before a cache exists, don't
    // retry every three minutes. A four-hour TTL throttles attempts without a
    // persistent counter or repeated successful-path KV writes.
    await safePut(env, KV_NEWS_RETRY_AFTER, String(Date.now()), { expirationTtl: 4 * 60 * 60 });
    throw err;
  }
}


function normPlayerName(name) {
  return (name || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

function extractFinishedGames(matches) {
  const out = [];
  matches.forEach(m => {
    (m.games || []).forEach((g, idx) => {
      if (g.status !== 'finished' && !g.finished) return;
      if (!g.id) return;
      out.push({
        gameId:  g.id,
        matchId: m.id,
        complete: g.complete ?? null,
        detailedStats: g.detailed_stats ?? m.detailed_stats ?? null,
        mapName: g.map?.name || null,
        // Fallback correlation key for the GRID lookup when mapName is
        // missing (see fetchGridPlayerRows): PandaScore's games array and
        // GRID's games array are both ordered by play order within the
        // series, so a 1-based position match is a reasonable substitute
        // for an exact map-name match, and is what GRID's own
        // `sequenceNumber` field represents.
        sequenceNumber: g.sequence_number ?? g.position ?? (idx + 1),
        t1: m.opponents?.[0]?.opponent || null,
        t2: m.opponents?.[1]?.opponent || null,
        date: m.begin_at || m.end_at || null,
      });
    });
  });
  return out;
}

async function getStatsQueue(env) {
  return JSON.parse(await env.MATCH_DATA.get(KV_STATS_QUEUE) || '[]');
}

async function getStatsDone(env) {
  return new Set(JSON.parse(await env.MATCH_DATA.get(KV_STATS_DONE) || '[]'));
}

async function enqueueFinishedGames(matches, env) {
  const done = await getStatsDone(env);
  const queue = await getStatsQueue(env);
  const queuedIds = new Set(queue.map(q => q.gameId));
  let added = 0;
  extractFinishedGames(matches).forEach(g => {
    if (done.has(g.gameId) || queuedIds.has(g.gameId)) return;
    queue.push(g);
    queuedIds.add(g.gameId);
    added++;
  });
  // Process newest games first. With PandaScore currently unavailable and
  // GRID's live-feed only retaining recent series state, the games actually
  // worth spending a fetch on are the recent ones - a straight FIFO queue
  // buries this week's matches behind a 14k-deep backlog of old games that
  // neither provider can serve data for anymore anyway. Sorting by date
  // descending means whatever data GRID/Panda *can* still provide surfaces
  // on the page as soon as possible instead of after weeks of churning
  // through history that's permanently out of reach.
  if (added) {
    queue.sort((a, b) => new Date(b.date || 0) - new Date(a.date || 0));
    await safePut(env, KV_STATS_QUEUE, JSON.stringify(queue));
  }
  return added;
}

function normalizePandaStatsObject(value) {
  if (Array.isArray(value)) {
    const out = {};
    for (const item of value) {
      const key = item?.name || item?.stat_name || item?.type;
      const val = item?.value ?? item?.stat?.value ?? item?.count ?? null;
      if (key && val != null) out[String(key).toLowerCase().replace(/[^a-z0-9]/g, '_')] = val;
    }
    return out;
  }
  return value && typeof value === 'object' ? value : {};
}

function extractPandaPlayerRows(game, meta) {
  const rows = [];
  if (!game) return rows;

  // The game-level endpoint can expose players directly or grouped under
  // teams. The match-level endpoint and newer Stats API can also wrap stat
  // values in player_stats / stats.counts / stats.per_game_averages.
  const entries = [];
  const addEntries = (list, team) => {
    if (!Array.isArray(list)) return;
    for (const entry of list) entries.push({ entry, team });
  };

  if (Array.isArray(game)) {
    addEntries(game, null);
  } else {
    addEntries(game.players, null);
    addEntries(game.player_stats, null);
    addEntries(game.stats?.players, null);
    for (const team of (game.teams || [])) addEntries(team.players, team);
  }

  const seen = new Set();
  for (const { entry: gp, team } of entries) {
    const player = gp?.player || gp?.participant || {};
    const playerId = player.id ?? gp?.player_id ?? (gp?.player ? null : gp?.id ?? null);
    const playerName = player.nickname || player.name || player.slug ||
      gp?.nickname || gp?.player_name || gp?.name || null;
    if (playerId == null && !playerName) continue;

    const dedupeKey = playerId != null ? `id:${playerId}` : `name:${normPlayerName(playerName)}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    const playerStats = normalizePandaStatsObject(gp?.player_stats);
    const statsRoot = normalizePandaStatsObject(gp?.stats || gp?.statistics);
    const directStats = normalizePandaStatsObject(gp);
    const countSource = statsRoot.counts ?? statsRoot.total ?? playerStats.counts ??
      (Object.keys(statsRoot).length ? statsRoot : playerStats);
    const averageSource = statsRoot.per_game_averages ?? statsRoot.averages ??
      playerStats.per_game_averages ?? playerStats.averages;
    const counts = normalizePandaStatsObject(countSource);
    const averages = normalizePandaStatsObject(averageSource);

    const pick = (...values) => values.find(value => value != null);
    const kills = pick(counts.kills, counts.total_kills, playerStats.kills, directStats.kills);
    const deaths = pick(counts.deaths, counts.total_deaths, playerStats.deaths, directStats.deaths);
    const assists = pick(counts.assists, counts.total_assists, playerStats.assists, directStats.assists);
    const headshots = pick(counts.headshots, counts.total_headshots, playerStats.headshots, directStats.headshots);
    const adr = pick(
      averages.adr, averages.damage_per_round, averages.average_damage_per_round,
      counts.adr, counts.damage_per_round, playerStats.adr,
      playerStats.damage_per_round, directStats.adr, directStats.damage_per_round
    );

    rows.push({
      game_id: meta.gameId,
      match_id: meta.matchId,
      player_id: playerId,
      player_name: playerName,
      team_id: gp?.team_id ?? gp?.team?.id ?? team?.id ?? null,
      kills: kills ?? null,
      deaths: deaths ?? null,
      assists: assists ?? null,
      headshots: headshots ?? null,
      adr: adr ?? null,
      map: meta.mapName,
      date: meta.date,
      source: 'pandascore',
    });
  }
  return rows;
}
// Merge partial PandaScore map rows with GRID rows by normalized nickname.
// PandaScore remains preferred when both sources have a usable line; GRID fills
// players/fields that PandaScore omitted instead of being skipped on partial data.
function mergeProviderPlayerRows(primaryRows, supplementRows) {
  const merged = new Map();
  const unkeyed = [];
  const add = row => {
    const nameKey = row?.player_name ? normPlayerName(row.player_name) : '';
    const key = nameKey
      ? `name:${nameKey}`
      : (row?.player_id != null ? `id:${row.player_id}` : null);
    if (!key) {
      unkeyed.push(row);
      return;
    }
    const current = merged.get(key);
    if (!current) {
      merged.set(key, row);
      return;
    }

    const currentUsable = hasUsablePlayerStatRow(current);
    const incomingUsable = hasUsablePlayerStatRow(row);
    const preferred = !currentUsable && incomingUsable ? row : current;
    const fallback = preferred === current ? row : current;
    const combined = { ...fallback, ...preferred };
    for (const field of ['player_id', 'player_name', 'team_id', 'kills', 'deaths', 'assists', 'headshots', 'adr', 'map', 'date']) {
      if (combined[field] == null && fallback[field] != null) combined[field] = fallback[field];
    }
    merged.set(key, combined);
  };

  (primaryRows || []).forEach(add);
  (supplementRows || []).forEach(add);
  return [...unkeyed, ...merged.values()];
}

async function fetchPandaGameStats(meta, token) {
  const headers = { 'Authorization': `Bearer ${token}`, 'Accept': 'application/json' };

  // PandaScore's documented CsgoGame response already includes:
  // complete, detailed_stats, and players: CsgoGamePlayer[]. Each player row
  // contains player/team objects plus kills, deaths, assists, headshots, ADR.
  // There is no separate /games/{id}/players REST endpoint.
  const response = await fetchUpstream(
    `${PANDA_BASE}/csgo/games/${meta.gameId}`,
    { headers }
  );
  if (!response.ok) {
    console.warn(`PandaScore game ${meta.gameId} fetch failed: ${response.status}`);
    return null;
  }

  const game = await response.json();
  if (game?.complete !== true) {
    console.warn(`PandaScore game ${meta.gameId} is not complete yet; using GRID fallback`);
    return null;
  }
  if (game?.detailed_stats === false) {
    console.warn(`PandaScore game ${meta.gameId} has no detailed stats; using GRID fallback`);
    return null;
  }
  if (!Array.isArray(game?.players)) {
    console.warn(`PandaScore game ${meta.gameId} response has no players array; using GRID fallback`);
    return null;
  }
  return game;
}

async function resolveGridPlayerId(name, teamId, env) {
  if (!teamId) return null;
  try {
    // Parsed once per team per stats run (cache is cleared in processStatsQueue).
    let players = _rosterIdCache.get(String(teamId));
    if (players === undefined) {
      const cached = await env.MATCH_DATA.get(`team_roster_${teamId}`);
      players = cached ? (JSON.parse(cached)?.players || []) : [];
      _rosterIdCache.set(String(teamId), players);
    }
    const target = normPlayerName(name);
    const match = players.find(p => normPlayerName(p.name) === target);
    return match?.id ?? null;
  } catch(_) { return null; }
}

// ── SHARED GRID SERIES-DISCOVERY CACHE (per stats-tick invocation) ────────
// fetchGridPlayerRows used to call queryGridCentral separately for every
// non-GRID-native game in a batch, each with its own +/-24h window. Games
// from the same match (multiple maps) share an identical meta.date, and
// even games from different matches on the same day mostly overlap in
// window - so that was up to STATS_BATCH_SIZE redundant central queries
// per tick, which is what was tipping some batches over Cloudflare's
// 50-subrequest cap ("Too many subrequests by single Worker invocation").
// This cache fetches the series list once per distinct day and reuses it
// for every game whose date falls on that day, cutting a 15-game batch's
// worst case from up to 15 central queries down to as few as 1.
function gridDayBucket(dateStr) {
  const d = new Date(dateStr);
  return isNaN(d) ? null : d.toISOString().slice(0, 10); // YYYY-MM-DD
}

function makeGridSeriesCache(token) {
  const cache = new Map(); // dayBucket -> Promise<series[]>
  return async function getSeriesListForDate(dateStr) {
    const bucket = gridDayBucket(dateStr);
    const key = bucket || dateStr; // fall back to the raw date if unparseable
    if (cache.has(key)) return cache.get(key);
    const fetchPromise = (async () => {
      const gte = new Date(new Date(dateStr).getTime() - 24 * 60 * 60 * 1000).toISOString();
      const lte = new Date(new Date(dateStr).getTime() + 24 * 60 * 60 * 1000).toISOString();
      const centralResult = await queryGridCentral({ gte, lte }, token);
      let list = centralResult?.data?.allSeries?.edges?.map(e => e.node) || [];
      // Only when the tight window comes back completely empty (not just
      // "no name match" - see findGridSeries call site), retry once with a
      // much wider window. This is what a rescheduled/delayed series needs
      // to still be found, without paying that wider cost for every game.
      if (!list.length) {
        const wideGte = new Date(new Date(dateStr).getTime() - 72 * 60 * 60 * 1000).toISOString();
        const wideLte = new Date(new Date(dateStr).getTime() + 72 * 60 * 60 * 1000).toISOString();
        const wideResult = await queryGridCentral({ gte: wideGte, lte: wideLte }, token);
        list = wideResult?.data?.allSeries?.edges?.map(e => e.node) || [];
      }
      return list;
    })();
    cache.set(key, fetchPromise);
    return fetchPromise;
  };
}

function normalizeGridSeriesStatePayload(payload) {
  const candidates = [
    payload?.data?.seriesState,
    payload?.seriesState,
    payload,
  ];
  const state = candidates.find(value => value && Array.isArray(value.games));
  return state ? { data: { seriesState: state } } : null;
}

// GRID's File Download API exposes the completed post-series state as an
// uncompressed JSON file. Use it when the live GraphQL state has no matching
// map (for example during a delayed 90-day backfill).
async function fetchGridArchivedSeriesState(seriesId, token) {
  try {
    const listResponse = await fetchUpstream(
      `${GRID_FILE_DOWNLOAD}/list/${encodeURIComponent(seriesId)}`,
      { headers: { 'Accept': 'application/json', 'x-api-key': token } }
    );
    if (!listResponse.ok) {
      console.warn(`[GRID] File list for series ${seriesId} failed: ${listResponse.status}`);
      return null;
    }

    const listing = await listResponse.json();
    const stateFile = (listing?.files || []).find(file =>
      file?.id === 'state-grid' && file?.status === 'ready' && typeof file.fullURL === 'string'
    );
    if (!stateFile) {
      console.warn(`[GRID] No ready state-grid archive for series ${seriesId}`);
      return null;
    }

    const downloadUrl = new URL(stateFile.fullURL);
    if (downloadUrl.protocol !== 'https:' || downloadUrl.hostname !== 'api.grid.gg') {
      console.warn(`[GRID] Refusing unexpected archive URL for series ${seriesId}`);
      return null;
    }

    const stateResponse = await fetchUpstream(downloadUrl.href, {
      headers: { 'Accept': 'application/json', 'x-api-key': token }
    });
    if (!stateResponse.ok) {
      console.warn(`[GRID] State archive for series ${seriesId} failed: ${stateResponse.status}`);
      return null;
    }

    const payload = await stateResponse.json();
    const normalized = normalizeGridSeriesStatePayload(payload);
    if (!normalized) {
      console.warn(`[GRID] State archive for series ${seriesId} did not contain a games array`);
      return null;
    }
    console.log(`[GRID] Loaded archived post-series state for ${seriesId}`);
    return normalized;
  } catch (err) {
    console.warn(`[GRID] Archived state fallback failed for series ${seriesId}: ${err.message}`);
    return null;
  }
}

async function fetchGridPlayerRows(meta, token, env, getSeriesListForDate) {
  try {
    // GRID-native games already carry their own series ID, embedded by
    // gridSeriesToPandaMatch() as `grid-<seriesId>` (matchId) /
    // `grid-<seriesId>-g<sequenceNumber>` (gameId). For those, query
    // seriesState directly instead of re-deriving the series by searching
    // a +/-24h date window and fuzzy-matching team names - that search was
    // only ever needed for PandaScore-origin games, where GRID's own
    // series ID isn't known yet.
    let seriesId = null;
    if (typeof meta.matchId === 'string' && meta.matchId.startsWith('grid-')) {
      seriesId = meta.matchId.slice('grid-'.length);
    } else {
      const gridSeriesList = await getSeriesListForDate(meta.date);
      const series = findGridSeries(meta.t1?.name || '', meta.t2?.name || '', gridSeriesList);
      if (!series) {
        // Log the actual GRID team names seen in this window so a real
        // mismatch (different org name, abbreviation, etc.) is diagnosable
        // from the logs instead of just "no match" with no context.
        const sample = gridSeriesList.slice(0, 8)
          .map(s => (s.teams || []).map(t => t.baseInfo?.name || '?').join(' vs '))
          .join(' | ');
        console.warn(`[GRID] No series found for "${meta.t1?.name}" vs "${meta.t2?.name}" near ${meta.date} (game ${meta.gameId}) - ${gridSeriesList.length} candidates in window${sample ? `: ${sample}` : ''}`);
        return [];
      }
      seriesId = series.id;
    }

    // All maps of one series share the same seriesState response, so it is
    // fetched and parsed once per run (cache is cleared in processStatsQueue).
    let json = _gridStateCache.get(seriesId);
    if (!json) {
      const res = await fetchUpstream(GRID_LIVE, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': token },
        body: JSON.stringify({ query: QUERY_SERIES_STATE_PLAYERS, variables: { id: seriesId } }),
      });
      if (!res.ok) {
        console.warn(`[GRID] Live stats query for series ${seriesId} failed: ${res.status}; trying the archived state file`);
        json = await fetchGridArchivedSeriesState(seriesId, token) ||
          { __archiveAttempted: true, data: { seriesState: { games: [] } } };
      } else {
        json = await res.json();
        if (json.errors?.length) {
          console.error(`GRID stats query errors for series ${seriesId} (game ${meta.gameId}): ${json.errors.map(e => e.message).join(', ')}`);
        }
      }
      _gridStateCache.set(seriesId, json);
    }
    let seriesGames = json?.data?.seriesState?.games || [];
    let game = findGridGameForMeta(seriesGames, meta);

    // The live Series State API may not contain the completed map for older
    // backfills. Fetch GRID's post-series state archive before giving up.
    if (!game && !json?.__archiveAttempted) {
      const archived = await fetchGridArchivedSeriesState(seriesId, token);
      if (archived) {
        json = archived;
        _gridStateCache.set(seriesId, json);
        seriesGames = json?.data?.seriesState?.games || [];
        game = findGridGameForMeta(seriesGames, meta);
      } else {
        json = { ...(json || {}), __archiveAttempted: true, data: { ...(json?.data || {}), seriesState: { ...(json?.data?.seriesState || {}), games: seriesGames } } };
        _gridStateCache.set(seriesId, json);
      }
    }

    if (!game) {
      console.warn(`[GRID] Series ${seriesId} found for game ${meta.gameId}, but no series-state map match for "${meta.mapName}" / sequence ${meta.sequenceNumber}; available maps: ${seriesGames.map(g => `${g.sequenceNumber}:${g.map?.name || '?'}`).join(', ') || 'none'}`);
      return [];
    }
    // GRID has no single ADR field - PandaScore's is damage dealt divided
    // by rounds played. Rounds played for a finished CS2 map is just the
    // sum of both teams' final round scores (score is "rounds won", so the
    // total is rounds played, overtime included).
    const roundsPlayed = (game.teams || []).reduce((sum, t) => sum + (t.score || 0), 0);
    const rows = [];
    for (const t of (game.teams || [])) {
      const teamObj = matchGridTeamToMeta(t.name, meta);
      if (!teamObj) {
        console.warn(`[GRID] Could not uniquely map stats team "${t.name}" for ${meta.t1?.name} vs ${meta.t2?.name}; keeping player names for safe frontend matching`);
      }
      for (const p of (t.players || [])) {
        const playerId = await resolveGridPlayerId(p.name, teamObj?.id, env);
        rows.push({
          game_id:      meta.gameId,
          match_id:     meta.matchId,
          player_id:    playerId,
          player_name:  p.name,
          team_id:      teamObj?.id ?? null,
          kills:        p.kills ?? null,
          deaths:       p.deaths ?? null,
          assists:      p.killAssistsGiven ?? null,
          headshots:    p.headshots ?? null,
          adr:          roundsPlayed > 0 && p.damageDealt != null ? +(p.damageDealt / roundsPlayed).toFixed(1) : null,
          // These three are only ever populated on GRID-sourced rows - the
          // same seriesState request already made above, no extra GRID
          // call. PandaScore rows (extractPandaPlayerRows) leave them
          // undefined/null, which the frontend already treats as "no data".
          first_kill:   p.firstKill ?? null,
          weapon_kills: (p.weaponKills || []).length
            ? p.weaponKills.map(w => ({ weapon: w.weaponName, count: w.count }))
            : null,
          multikills:   (p.multikills || []).length
            ? p.multikills.map(m => ({ kills: m.numberOfKills, count: m.count }))
            : null,
          map:          meta.mapName,
          date:         meta.date,
          source:       'grid',
        });
      }
    }

    // Series-aggregated totals (GRID computes these itself - no per-map
    // summing needed) came back on the very same response. Folding this in
    // here means it happens "for free" on the stats tick's existing GRID
    // calls, once per game processed in a series - redundant across a
    // series' maps, but putIfChanged() means only the first one per series
    // actually costs a KV write.
    if (json?.data?.seriesState?.teams) {
      await updateSeasonTotals(json.data.seriesState, meta, env);
    }

    return rows;
  } catch(err) {
    console.error(`GRID stats fetch error: ${err.message}`);
    return [];
  }
}

// ── SEASON TOTALS (GRID series-aggregated stats) ───────────────────────────
// SeriesTeamStateCs2/SeriesPlayerStateCs2 give GRID's own running totals for
// an entire series in one field selection - already included in the
// QUERY_SERIES_STATE_PLAYERS response fetchGridPlayerRows makes anyway, so
// this adds no new GRID calls. Kept as a single merged KV blob (one key for
// every player) rather than one key per player, written via putIfChanged so
// re-processing the same series (each of its maps hits this) costs nothing
// once the totals stop changing.
async function updateSeasonTotals(seriesState, meta, env) {
  const teams = seriesState?.teams || [];
  if (!teams.length) return;

  // Collected in memory during the run and written once by
  // flushSeasonTotals() into 8 small buckets (season_b0..season_b7) instead of
  // one growing blob.
  const totals = {};

  for (const t of teams) {
    const teamObj = normName(t.name) === normName(meta.t1?.name) ? meta.t1 : meta.t2;
    for (const p of (t.players || [])) {
      const playerId = await resolveGridPlayerId(p.name, teamObj?.id, env);
      const key = playerId ? String(playerId) : `name:${normPlayerName(p.name)}`;
      totals[key] = {
        player_id:  playerId,
        name:       p.name,
        team_id:    teamObj?.id ?? null,
        kills:      p.kills ?? 0,
        deaths:     p.deaths ?? 0,
        headshots:  p.headshots ?? 0,
        multikills: (p.multikills || []).reduce((sum, m) => sum + (m.count || 0), 0),
        updated_at: new Date().toISOString(),
      };
    }
  }

  for (const [k, v] of Object.entries(totals)) _seasonAcc.set(k, v);
}

// ── ONE-TIME SHARDED STATS PROGRESS REQUEUE ─────────────────────────────
// Older GRID query failures could mark recent games as handled even though
// no player rows were written. The old repair helper targeted the retired
// single-blob queue and was never called by the current scheduled pipeline.
// The live pipeline uses hist_w{week}, sstate_w{week}, stats_complete and
// stats_w{week}; reopen those current per-week progress records exactly once.
const STATS_MIGRATION_VERSION = 'sharded-player-stats-requeue-2026-12-18-v13-retry-partial-player-maps';

async function maybeRequeueStatsAfterFix(env) {
  const current = await env.MATCH_DATA.get(KV_STATS_MIGRATION);
  if (current === STATS_MIGRATION_VERSION) return { ran: false };

  const historyRaw = await env.MATCH_DATA.get(KV_HIST_WEEKS);
  let historyWeeks = [];
  if (historyRaw) {
    historyWeeks = JSON.parse(historyRaw);
    if (!Array.isArray(historyWeeks)) throw new Error('History week index is not an array; refusing stats migration');
  }

  const now = Date.now();
  const recentWeeks = [...new Set(historyWeeks
    .map(Number)
    .filter(Number.isInteger)
    .filter(wk => (wk + 1) * WEEK_MS >= now - STATS_MAX_AGE_MS && wk * WEEK_MS <= now + WEEK_MS))]
    .sort((a, b) => b - a);
  const recentSet = new Set(recentWeeks.map(String));

  let reopenedStates = 0;
  for (const wk of recentWeeks) {
    const key = SSTATE_W + wk;
    let previous;
    try {
      previous = await env.MATCH_DATA.get(key);
    } catch (err) {
      throw new Error(`Could not read stats progress for week ${wk}: ${err.message}`);
    }
    if (!previous) continue;

    let needsReset = true;
    try {
      const state = JSON.parse(previous);
      const done = Array.isArray(state?.done) ? state.done : [];
      const fail = state?.fail && typeof state.fail === 'object' ? state.fail : {};
      needsReset = done.length > 0 || Object.keys(fail).length > 0;
    } catch (_) {
      // A malformed progress shard must not permanently block its week.
      needsReset = true;
    }

    if (needsReset) {
      if (!(await safePut(env, key, JSON.stringify({ done: [], fail: {} })))) {
        throw new Error(`Could not reopen stats progress for week ${wk}`);
      }
      reopenedStates++;
    }
  }

  const completeRaw = await env.MATCH_DATA.get(KV_STATS_COMPLETE);
  let completeWeeks = [];
  if (completeRaw) {
    completeWeeks = JSON.parse(completeRaw);
    if (!Array.isArray(completeWeeks)) throw new Error('Stats complete index is not an array; refusing stats migration');
  }
  const remainingComplete = completeWeeks.filter(wk => !recentSet.has(String(wk)));
  if (remainingComplete.length !== completeWeeks.length) {
    if (!(await safePut(env, KV_STATS_COMPLETE, JSON.stringify(remainingComplete)))) {
      throw new Error('Could not reopen completed recent stats weeks');
    }
  }

  if (!(await safePut(env, KV_STATS_MIGRATION, STATS_MIGRATION_VERSION))) {
    throw new Error('Could not persist stats migration version');
  }

  console.log(`[STATS] Reopened ${recentWeeks.length} recent history weeks (${reopenedStates} progress shards reset); existing stats rows retained and will be safely merged`);
  return { ran: true, weeks: recentWeeks.length, reopenedStates };
}

const STATS_MAX_ATTEMPTS = 5; // after this many incomplete stats ticks, stop retrying and mark the game done
const STATS_EXPECTED_MAP_PLAYERS = 10; // a standard CS2 map has two five-player lineups

// A map is complete only when we have the full ten-player line-up and at
// least one row that belongs to our Swedish roster/team. Partial rows are
// still saved, but the game stays pending so missing player lines can arrive
// on a later stats tick.
function statsMapProgress(usablePlayerRows, trackedPlayerRows, previousAttempts) {
  const previous = Number(previousAttempts);
  const attempts = (Number.isFinite(previous) ? Math.max(0, previous) : 0) + 1;
  const complete = usablePlayerRows >= STATS_EXPECTED_MAP_PLAYERS && trackedPlayerRows > 0;
  const gaveUp = !complete && attempts >= STATS_MAX_ATTEMPTS;
  return { attempts, complete, gaveUp, done: complete || gaveUp };
}

// Player stats. Games that still need stats are picked from the per-week
// history buckets (newest weeks first), each game is tried on PandaScore and
// then GRID exactly as before, and the rows are appended to that week's stats
// bucket. Per-game progress lives in sstate_w{week}. The old single queue
// and single stats blob (getStatsQueue, enqueueFinishedGames, ...) are kept
// above but are no longer used.
function hasUsablePlayerStatRow(row) {
  // A usable CS2 map row must report both core counters. A missing field is
  // not a zero: partial/empty provider payloads must not qualify a player.
  if (row?.kills == null || row?.deaths == null) return false;
  const kills = Number(row.kills);
  const deaths = Number(row.deaths);
  return Number.isFinite(kills) && Number.isFinite(deaths) &&
    kills >= 0 && deaths >= 0 && (kills > 0 || deaths > 0);
}

function compactStatsRow(r) {
  const out = {
    game_id: r.game_id ?? null,
    match_id: r.match_id ?? null,
    player_id: r.player_id ?? null,
    team_id: r.team_id ?? null,
    map: r.map ?? null,
    date: r.date,
    source: r.source,
  };
  if (r.player_name) out.player_name = r.player_name;
  for (const field of ['kills', 'deaths', 'assists', 'headshots', 'adr']) {
    if (r[field] != null && Number.isFinite(Number(r[field]))) out[field] = Number(r[field]);
  }
  if (r.first_kill) out.first_kill = true;
  if (r.multikills?.length) out.multikills = r.multikills;
  return out;
}

async function processStatsQueue(env) {
  // Repair any recent weeks previously marked done without player-stat rows.
  // The migration is versioned and runs only once before normal processing.
  await maybeRequeueStatsAfterFix(env);

  _rosterIdCache.clear();
  _gridStateCache.clear();
  _seasonAcc.clear();

  const { batch, states } = await collectPendingStatsGames(env, STATS_BATCH_SIZE);
  if (!batch.length) return { processed: 0, newRows: 0, remaining: 0, gaveUp: 0 };

  const sweIds = new Set(await getTeamIds(env));
  const sweNames = new Set((await getCachedSwedishTeamNames(env)).map(normName));
  const trackedPlayers = await getTrackedSwedishPlayerIdentities(env);
  const isSwe = t => !!t && (sweIds.has(String(t.id)) || sweNames.has(normName(t.name)));
  const isTrackedSwedishPlayer = row =>
    (row?.player_id != null && trackedPlayers.ids.has(String(row.player_id))) ||
    (row?.player_name && trackedPlayers.names.has(normPlayerName(row.player_name)));
  const getSeriesListForDate = env.GRID_TOKEN ? makeGridSeriesCache(env.GRID_TOKEN) : null;
  const rowsByWeek = new Map();
  const gamesPendingPersist = new Map();
  const touched = new Set();
  let newRowCount = 0;
  let gaveUpCount = 0;

  for (const meta of batch) {
    const st = states.get(meta.wk) || { done: [], fail: {} };
    st.done = Array.isArray(st.done) ? st.done : [];
    st.fail = st.fail && typeof st.fail === 'object' ? st.fail : {};
    states.set(meta.wk, st);
    touched.add(meta.wk);
    let rows = [];
    const isGridNativeGame = typeof meta.matchId === 'string' && meta.matchId.startsWith('grid-');
    if (!isGridNativeGame && env.PANDASCORE_TOKEN) {
      try {
        const game = await fetchPandaGameStats(meta, env.PANDASCORE_TOKEN);
        rows = extractPandaPlayerRows(game, meta);
      } catch (e) {
        console.error(`Panda stats fetch error for game ${meta.gameId}: ${e.message}`);
      }
    }

    // A non-empty PandaScore response is not necessarily complete. CS2 map
    // stats normally have ten player lines; call GRID as a supplement when
    // fewer than ten usable rows were returned, then merge by nickname to
    // avoid double-counting players represented by both providers.
    const usablePrimaryRows = rows.filter(hasUsablePlayerStatRow);
    if (env.GRID_TOKEN && (isGridNativeGame || usablePrimaryRows.length < 10)) {
      const gridRows = await fetchGridPlayerRows(meta, env.GRID_TOKEN, env, getSeriesListForDate);
      rows = isGridNativeGame ? gridRows : mergeProviderPlayerRows(rows, gridRows);
    }

    const usableRows = rows.filter(hasUsablePlayerStatRow);
    const teamIsSwe = tid =>
      String(tid) === String(meta.t1?.id) ? isSwe(meta.t1)
      : String(tid) === String(meta.t2?.id) ? isSwe(meta.t2)
      : sweIds.has(String(tid));
    // Match against the current Swedish player roster as well as team IDs.
    // Provider team IDs are not always stable across GRID/PandaScore matches.
    const keep = usableRows
      .filter(r => isTrackedSwedishPlayer(r) || (r.team_id != null && teamIsSwe(r.team_id)))
      .map(r => compactStatsRow({ ...r, game_id: r.game_id ?? meta.gameId, match_id: r.match_id ?? meta.matchId }));
    const progress = statsMapProgress(usableRows.length, keep.length, st.fail[meta.gameId] || 0);

    if (keep.length) {
      if (!rowsByWeek.has(meta.wk)) rowsByWeek.set(meta.wk, []);
      rowsByWeek.get(meta.wk).push(...keep);
      if (!gamesPendingPersist.has(meta.wk)) gamesPendingPersist.set(meta.wk, []);
      // Do not advance progress until the partial/full rows have been saved.
      // appendStatsRows deduplicates by game + player, so retries are safe.
      gamesPendingPersist.get(meta.wk).push({
        gameId: meta.gameId,
        done: progress.done,
        attempts: progress.attempts,
        complete: progress.complete,
        gaveUp: progress.gaveUp,
        usableRows: usableRows.length,
        keptRows: keep.length,
      });
      newRowCount += keep.length;
      continue;
    }

    if (rows.length > usableRows.length) {
      console.warn(`[STATS] Ignoring ${rows.length - usableRows.length} placeholder rows with no measurable stats for game ${meta.gameId}`);
    }
    if (usableRows.length) {
      console.warn(`[STATS] Game ${meta.gameId} returned ${usableRows.length} usable rows but none matched the Swedish roster/team; retrying identity matching`);
    }

    if (progress.done) {
      st.done.push(meta.gameId);
      delete st.fail[meta.gameId];
      if (progress.gaveUp) {
        gaveUpCount++;
        console.warn(`Player stats: giving up on game ${meta.gameId} after ${progress.attempts} attempts; no Swedish player rows could be saved`);
      }
    } else {
      st.fail[meta.gameId] = progress.attempts;
    }
  }

  // Persist rows before marking games done. appendStatsRows is idempotent on
  // game/player identity (including the old row format), so a failed progress
  // write can safely retry without doubling the week's stats.
  let persistenceFailed = false;
  for (const [wk, rows] of rowsByWeek) {
    const saved = await appendStatsRows(env, wk, rows);
    if (saved) {
      const st = states.get(wk);
      for (const pending of (gamesPendingPersist.get(wk) || [])) {
        if (pending.done) {
          st.done.push(String(pending.gameId));
          delete st.fail[pending.gameId];
          if (pending.gaveUp) {
            gaveUpCount++;
            console.warn(`Player stats: saved ${pending.keptRows} partial Swedish rows for game ${pending.gameId}, then stopped after ${STATS_MAX_ATTEMPTS} incomplete attempts (only ${pending.usableRows}/${STATS_EXPECTED_MAP_PLAYERS} usable map rows)`);
          }
        } else {
          st.fail[pending.gameId] = pending.attempts;
          console.warn(`[STATS] Saved ${pending.keptRows} Swedish rows for game ${pending.gameId}, but only ${pending.usableRows}/${STATS_EXPECTED_MAP_PLAYERS} usable map rows were available; retry ${pending.attempts}/${STATS_MAX_ATTEMPTS}`);
        }
      }
    } else {
      persistenceFailed = true;
      console.error(`[STATS] Week ${wk} rows were not fully committed; games remain pending for retry`);
    }
  }

  for (const wk of touched) {
    const st = states.get(wk);
    st.done = [...new Set((st.done || []).map(String))];
    if (!(await safePut(env, SSTATE_W + wk, JSON.stringify(st)))) {
      throw new Error(`Could not persist player-stat progress for week ${wk}; idempotent rows will be retried`);
    }
  }
  await flushSeasonTotals(env);
  if (persistenceFailed) {
    throw new Error('One or more player-stat week buckets could not be committed; games remain pending for retry');
  }
  return { processed: batch.length, newRows: newRowCount, remaining: -1, gaveUp: gaveUpCount };
}

// ══════════════════════════════════════════════════════════════════════════
// SHARDED STORAGE AND ONE-JOB-PER-TICK HELPERS (Workers FREE plan, 10 ms CPU)
// ══════════════════════════════════════════════════════════════════════════
// The previous layout kept live data, history, stats and the stats queue in
// a few big KV blobs and did everything in one cron tick. Parsing those blobs
// is what pushed every invocation past the 10 ms CPU cap. Everything below
// keeps the same data and the same providers, but stores it in small pieces
// (players per page, matches and stats per week) and reads or writes only
// the piece that is needed. Visitor routes return stored text untouched.

async function putIfDifferent(env, key, serialized, existing) {
  if (existing === serialized) return false;
  return (await safePut(env, key, serialized)) ? true : null;
}

async function readJson(env, key, fallback = null) {
  try {
    const raw = await env.MATCH_DATA.get(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch (_) {
    return fallback;
  }
}

function weekKey(iso) {
  const t = Date.parse(iso);
  return Number.isFinite(t) ? Math.floor(t / WEEK_MS) : null;
}

function jsonResponse(body, origin, cache = 'no-store', status = 200) {
  return new Response(body, {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': cache, ...corsHeaders(origin) },
  });
}

async function getTeamIds(env) {
  const ids = await readJson(env, KV_SWEDISH_TEAMS, []);
  return (Array.isArray(ids) ? ids : []).map(String).filter(id => /^\d+$/.test(id));
}

async function getTrackedSwedishPlayerIdentities(env) {
  const state = await readJson(env, KV_PLAYERS_STATE, null);
  const pageCount = Math.max(1, Math.min(20, Number(state?.pages || state?.page || 1)));
  const pages = await mapWithConcurrency(
    Array.from({ length: pageCount }, (_, index) => PLAYERS_P + (index + 1)),
    6,
    key => env.MATCH_DATA.get(key).catch(() => null)
  );
  let players = [];
  try {
    players = JSON.parse(combineArrayJsonChunks(pages, 'tracked player'));
  } catch (err) {
    console.warn(`[STATS] Could not build tracked Swedish player lookup: ${err.message}`);
  }

  const ids = new Set();
  const names = new Set();
  for (const player of (Array.isArray(players) ? players : [])) {
    if (player?.id != null) ids.add(String(player.id));
    const aliases = [
      player?.name, player?.nickname, player?.slug, player?.full_name,
      ...(Array.isArray(player?.aliases) ? player.aliases : []),
    ];
    for (const alias of aliases) {
      const key = normPlayerName(alias);
      if (key) names.add(key);
    }
  }
  return { ids, names, players: Array.isArray(players) ? players : [] };
}

// PandaScore call that reports failure instead of throwing.
async function pandaJson(env, pathAndQuery) {
  if (!env.PANDASCORE_TOKEN) {
    console.warn('[PANDA] PANDASCORE_TOKEN is not configured');
    return { ok: false, status: 0 };
  }
  try {
    const res = await fetchUpstream(PANDA_BASE + pathAndQuery, {
      headers: { 'Authorization': `Bearer ${env.PANDASCORE_TOKEN}`, 'Accept': 'application/json' },
    });
    if (!res.ok) {
      console.error(`[PANDA] ${res.status} for ${pathAndQuery.split('?')[0]}`);
      return { ok: false, status: res.status };
    }
    return { ok: true, data: await res.json() };
  } catch (err) {
    console.error(`[PANDA] fetch error: ${err.message}`);
    return { ok: false, status: 0 };
  }
}

// One page of a matches endpoint filtered to the Swedish teams. PandaScore's
// own filter is tried first (small response). If it is rejected, an unfiltered
// page is used. Either way the result is filtered locally again, so a filter
// that is silently ignored cannot leak unrelated matches into storage.
// Returns { matches, rawCount } or null when the request failed.
async function pandaMatchesForTeams(env, basePath, params, ids) {
  const idSet = new Set(ids);
  let r = await pandaJson(env, `${basePath}?${params}&filter[opponent_id]=${ids.join(',')}`);
  if (!r.ok && (r.status === 400 || r.status === 414 || r.status === 422)) {
    r = await pandaJson(env, `${basePath}?${params}`);
  }
  if (!r.ok || !Array.isArray(r.data)) return null;
  const matches = r.data.filter(m =>
    m.opponents?.length === 2 && m.opponents.some(o => idSet.has(String(o.opponent?.id)))
  );
  return { matches, rawCount: r.data.length };
}

// Keeps only the fields the frontend reads. Full PandaScore match objects are
// several KB each, which is what made the old blobs so expensive to parse.
function compactMatch(m) {
  if (m.source === 'grid') return m; // GRID built matches are already compact
  const opp = o => (o?.opponent ? {
    opponent: {
      id: o.opponent.id,
      name: o.opponent.name,
      image_url: o.opponent.image_url || null,
      location: o.opponent.location || null,
    },
  } : o);
  const out = {
    id: m.id,
    begin_at: m.begin_at,
    end_at: m.end_at || null,
    name: m.name || null,
    status: m.status || null,
    number_of_games: m.number_of_games || null,
    draw: !!m.draw,
    forfeit: !!m.forfeit,
    winner: m.winner ? { id: m.winner.id } : null,
    opponents: (m.opponents || []).map(opp),
    results: (m.results || []).map(r => ({ team_id: r.team_id, score: r.score })),
    detailed_stats: m.detailed_stats ?? null,
    games: (m.games || []).map(g => ({
      id: g.id,
      status: g.status || null,
      finished: !!g.finished,
      complete: g.complete ?? null,
      detailed_stats: g.detailed_stats ?? null,
      position: g.position ?? null,
      map: g.map ? { name: g.map.name } : null,
      winner: g.winner ? { id: g.winner.id } : null,
    })),
    tournament: m.tournament
      ? { name: m.tournament.name, tier: m.tournament.tier || null, prizepool: m.tournament.prizepool || null }
      : null,
    league: m.league ? { name: m.league.name } : null,
    serie: m.serie ? { name: m.serie.name, full_name: m.serie.full_name } : null,
  };
  if (Array.isArray(m.pick_bans) && m.pick_bans.length) {
    out.pick_bans = m.pick_bans.map(pb => ({
      is_pick: !!pb.is_pick,
      sequence_number: pb.sequence_number ?? null,
      team: pb.team ? { id: pb.team.id, name: pb.team.name } : null,
    }));
  }
  return out;
}

// GRID built matches carry the whole series state. It is stored separately
// (grid_state_{id}) for POST /live, so it is removed from the match itself.
function stripGridState(m) {
  if (!m || !m.grid_state) return m;
  const { grid_state, ...rest } = m;
  return rest;
}

function compactPlayer(p) {
  const fullName = p.full_name ||
    [p.first_name, p.last_name].filter(Boolean).join(' ') || null;
  const aliases = [...new Set([
    p.name, p.nickname, p.slug, fullName,
  ].filter(Boolean))];
  return {
    id: p.id,
    name: p.name || p.nickname || p.slug || fullName || '?',
    nickname: p.nickname || p.slug || p.name || null,
    slug: p.slug || null,
    full_name: fullName,
    aliases,
    role: p.role || null,
    image_url: p.image_url || null,
    nationality: p.nationality || null,
    current_team: p.current_team
      ? { id: p.current_team.id, name: p.current_team.name, image_url: p.current_team.image_url || null }
      : null,
  };
}

// ── JOB: PLAYERS (one page per tick) ───────────────────────────────────────
// Order of preference, same as before:
//   a) PandaScore (source of truth, real nationality data)
//   b) GRID, queried directly by nationality (fetchGridSwedishPlayers logic,
//      but two GRID pages per tick so a stored page still holds 100 players)
//   c) Last stored pages stay in place if both fail ("freeze the roster")
// When a full pass finishes it publishes the team id list, team name list and
// an id to name map that every other job depends on.
async function gridPlayersChunk(env, after) {
  const titleId = await resolveGridCs2TitleId(env.GRID_TOKEN, env);
  if (!titleId) return null;
  const players = [];
  let cursor = after;
  let hasNext = true;
  for (let i = 0; i < 2 && hasNext; i++) {
    const result = await queryGridCentral(
      { nationalityCode: 'SWE', titleId, after: cursor }, env.GRID_TOKEN, QUERY_PLAYERS_BY_NATIONALITY
    );
    const conn = result?.data?.players;
    // Preserve the last successful cursor when a later page fails so the
    // next scheduled job retries that page instead of marking the index done.
    if (!conn) return players.length ? { players, hasNext: true, cursor, partial: true } : null;
    for (const edge of (conn.edges || [])) {
      const n = edge.node;
      players.push({
        id: `grid-p-${n.id}`,
        name: n.nickname || n.fullName || '?',
        full_name: n.fullName || null,
        aliases: [n.nickname, n.fullName].filter(Boolean),
        role: n.roles?.[0]?.name || null,
        image_url: n.imageUrl || null,
        nationality: 'SE',
        current_team: n.team ? { id: `grid-${n.team.id}`, name: n.team.name, image_url: n.team.logoUrl || null } : null,
        source: 'grid',
      });
    }
    hasNext = !!conn.pageInfo?.hasNextPage;
    cursor = conn.pageInfo?.endCursor || null;
  }
  return { players, hasNext, cursor };
}

function safePortraitUrl(value) {
  if (typeof value !== 'string' || !value) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' ? url.href : null;
  } catch (_) {
    return null;
  }
}

// GRID is already part of SweCS2's licensed data stack and exposes imageUrl
// on its nationality-filtered CS2 players query. Crawl it gradually in Cron
// and cache only URL metadata; visitor requests never contact GRID.
async function refreshPlayerPortraitIndex(env) {
  if (!env.GRID_TOKEN) return { refreshed: false, reason: 'GRID_TOKEN missing' };

  const now = Date.now();
  const state = await readJson(env, KV_PLAYER_PORTRAITS_STATE, {
    after: null, complete: false, completedAt: 0,
  });
  if (state.complete && now - (Number(state.completedAt) || 0) < PLAYER_PORTRAIT_REFRESH_MS) {
    return { refreshed: false, reason: 'index fresh' };
  }

  const after = state.complete ? null : (state.after || null);
  const chunk = await gridPlayersChunk(env, after);
  if (!chunk) throw new Error('GRID player portrait query returned no page; keeping portrait cursor for retry');

  const index = await readJson(env, KV_PLAYER_PORTRAITS, { version: 1, byName: {} });
  const byName = index?.byName && typeof index.byName === 'object' ? index.byName : {};
  let added = 0;
  for (const player of chunk.players || []) {
    const imageUrl = safePortraitUrl(player.image_url);
    if (!imageUrl) continue;
    const aliases = [...new Set([player.name, player.full_name, ...(player.aliases || [])].filter(Boolean))];
    for (const alias of aliases) {
      const key = normPlayerName(alias);
      if (!key || byName[key] === imageUrl) continue;
      byName[key] = imageUrl;
      added++;
    }
  }

  if (await putIfChanged(env, KV_PLAYER_PORTRAITS, {
    version: 1, byName, updatedAt: new Date().toISOString(),
  }) === null) {
    throw new Error('Could not persist GRID player portrait index');
  }

  const nextState = chunk.hasNext
    ? { after: chunk.cursor, complete: false, completedAt: 0, updatedAt: new Date().toISOString() }
    : { after: null, complete: true, completedAt: now, updatedAt: new Date().toISOString() };
  if (await putIfChanged(env, KV_PLAYER_PORTRAITS_STATE, nextState) === null) {
    throw new Error('Could not persist GRID player portrait cursor');
  }

  console.log(`[GRID] Player portrait index refreshed: ${added} names updated; complete=${!chunk.hasNext}`);
  return { refreshed: true, added, complete: !chunk.hasNext };
}

async function attachPlayerPortraits(players, env) {
  if (!Array.isArray(players) || !players.length) return players || [];
  const index = await readJson(env, KV_PLAYER_PORTRAITS, { byName: {} });
  const byName = index?.byName || {};
  return players.map(player => {
    const aliases = [player?.name, player?.full_name, ...(player?.aliases || [])].filter(Boolean);
    let fallback = null;
    for (const alias of aliases) {
      const key = normPlayerName(alias);
      const candidate = safePortraitUrl(byName[key]);
      if (candidate) { fallback = candidate; break; }
    }
    const primary = safePortraitUrl(player?.image_url);
    return {
      ...player,
      image_url: primary || fallback || null,
      fallback_image_url: primary && fallback && primary !== fallback ? fallback : null,
      portrait_source: primary ? 'PandaScore' : (fallback ? 'GRID' : null),
    };
  });
}

async function refreshPlayersPage(env) {
  const st = (await readJson(env, KV_PLAYERS_STATE, null)) ||
    { page: 1, building: {}, complete: false, pages: 0, src: 'pandascore', gridAfter: null };
  const page = st.page || 1;
  const building = st.building || {};
  let src = st.src || 'pandascore';
  let gridAfter = st.gridAfter || null;
  let compact = null;
  let last = false;

  if (src === 'pandascore') {
    const r = await pandaJson(env, `/csgo/players?filter[nationality]=SE&per_page=${PLAYERS_PER_PAGE}&page=${page}`);
    if (r.ok && Array.isArray(r.data)) {
      compact = r.data.map(compactPlayer);
      last = r.data.length < PLAYERS_PER_PAGE;
    } else if (page === 1 && env.GRID_TOKEN) {
      src = 'grid';
      gridAfter = null;
    } else {
      throw new Error(`PandaScore player page ${page} failed; preserving cached player data for retry`);
    }
  }
  if (src === 'grid') {
    if (!env.GRID_TOKEN) throw new Error('GRID_TOKEN is missing; Swedish player bootstrap cannot continue');
    const g = await gridPlayersChunk(env, gridAfter);
    if (!g) throw new Error('GRID player bootstrap returned no page; keeping the current cursor for retry');
    compact = g.players;
    gridAfter = g.cursor;
    last = !g.hasNext;
  }

  if (await putIfChanged(env, PLAYERS_P + page, JSON.stringify(compact)) === null) {
    throw new Error(`Could not persist Swedish player page ${page}; page cursor was not advanced`);
  }

  // Supplement PandaScore's nullable image_url values with GRID portraits.
  // This is a scheduled-only background lookup; the visitor API stays KV-only.
  if (src === 'pandascore' && env.GRID_TOKEN) {
    try {
      await refreshPlayerPortraitIndex(env);
    } catch (err) {
      console.warn(`[GRID] Player portrait enrichment deferred: ${err.message}`);
    }
  }

  for (const p of compact) {
    if (p.current_team?.id) building[String(p.current_team.id)] = p.current_team.name || '';
  }

  const teamPlayers = Object.entries(building).map(([id, name]) => ({ current_team: { id, name } }));
  const publishTeamMetadata = async () => {
    const numeric = teamPlayers.filter(p => /^\d+$/.test(String(p.current_team.id)));
    if (numeric.length) {
      const metadataWrites = await saveSwedishTeamMetadata(numeric, env);
      if (metadataWrites.some(result => result === null)) throw new Error('Could not persist Swedish team metadata');
      const map = {};
      for (const p of numeric) map[p.current_team.id] = p.current_team.name;
      if (Object.keys(map).length && await putIfChanged(env, KV_TEAM_MAP, map) === null) {
        throw new Error('Could not persist Swedish team map');
      }
    } else {
      const names = [...new Set(teamPlayers.map(p => p.current_team.name).filter(Boolean))];
      if (names.length && await putIfChanged(env, KV_SWEDISH_TEAM_NAMES, names) === null) {
        throw new Error('Could not persist Swedish team names');
      }
    }
  };

  if (last) {
    // Blank pages left over from a longer previous list.
    for (let i = page + 1; i <= (st.pages || 0); i++) {
      if (await putIfChanged(env, PLAYERS_P + i, '[]') === null) {
        throw new Error(`Could not clear obsolete Swedish player page ${i}`);
      }
    }
    await publishTeamMetadata();
    if (!(await safePut(env, KV_PLAYERS_STATE, JSON.stringify({
      page: 1, building: {}, complete: true, pages: page, src: 'pandascore', gridAfter: null,
    })))) {
      throw new Error('Could not publish completed Swedish player refresh');
    }
  } else {
    // Publish the IDs/names discovered so far only during initial bootstrap.
    // Once a complete roster exists, keep that last-known-good metadata until
    // the replacement pass finishes, rather than temporarily shrinking it.
    if (!st.complete) await publishTeamMetadata();
    if (!(await safePut(env, KV_PLAYERS_STATE, JSON.stringify({
      page: page + 1, building, complete: !!st.complete, pages: st.pages || 0, src, gridAfter,
    })))) {
      throw new Error('Could not persist Swedish player pagination cursor');
    }
  }
}

// ── HISTORY STORAGE (one small bucket per week) ────────────────────────────
function pairKey(m) {
  const a = (m.opponents || []).map(o => normName(o?.opponent?.name)).sort();
  return a.length === 2 ? a.join('|') : '';
}

async function storeHistoryMatches(env, compacted) {
  const groups = new Map();
  for (const m of compacted || []) {
    const wk = weekKey(m.begin_at);
    if (wk === null) continue;
    if (!groups.has(wk)) groups.set(wk, []);
    groups.get(wk).push(m);
  }
  if (!groups.size) return true;

  for (const [wk, list] of groups) {
    const key = HIST_W + wk;
    let existing = null;
    try {
      existing = await env.MATCH_DATA.get(key);
    } catch (err) {
      console.error(`[HISTORY] Could not read week ${wk}; preserving source cursor for retry: ${err.message}`);
      return false;
    }

    const byId = new Map();
    if (existing) {
      try {
        const parsed = JSON.parse(existing);
        if (!Array.isArray(parsed)) throw new Error('stored week is not an array');
        for (const m of parsed) byId.set(String(m.id), m);
      } catch (err) {
        console.error(`[HISTORY] Refusing to overwrite malformed week ${wk}: ${err.message}`);
        return false;
      }
    }

    for (const m of list) {
      // A PandaScore copy replaces a GRID copy of the same match.
      if (m.source !== 'grid') {
        const pk = pairKey(m);
        const t = Date.parse(m.begin_at);
        if (pk) {
          for (const [id, old] of byId) {
            if (old.source === 'grid' && pairKey(old) === pk && Math.abs(Date.parse(old.begin_at) - t) < 12 * 3600e3) byId.delete(id);
          }
        }
      }
      byId.set(String(m.id), m);
    }

    const merged = [...byId.values()].sort((a, b) => (a.begin_at < b.begin_at ? 1 : a.begin_at > b.begin_at ? -1 : 0));
    if (await putIfDifferent(env, key, JSON.stringify(merged), existing) === null) {
      console.error(`[HISTORY] KV write failed for week ${wk}; source cursor was not advanced`);
      return false;
    }
  }

  let weeksRaw = null;
  try {
    weeksRaw = await env.MATCH_DATA.get(KV_HIST_WEEKS);
  } catch (err) {
    console.error(`[HISTORY] Could not read week index: ${err.message}`);
    return false;
  }

  let weeks = [];
  if (weeksRaw) {
    try {
      weeks = JSON.parse(weeksRaw);
      if (!Array.isArray(weeks)) throw new Error('week index is not an array');
    } catch (err) {
      console.error(`[HISTORY] Refusing to overwrite malformed week index: ${err.message}`);
      return false;
    }
  }

  const set = new Set(weeks);
  for (const wk of groups.keys()) set.add(wk);
  const nextWeeks = [...set].sort((a, b) => b - a);
  if (await putIfDifferent(env, KV_HIST_WEEKS, JSON.stringify(nextWeeks), weeksRaw) === null) {
    console.error('[HISTORY] Week index write failed; source cursor was not advanced');
    return false;
  }
  return true;
}

// ── PLAYER STATS STORAGE (rows appended as text, one bucket per week) ──────
// Weeks with nothing left to do are remembered in stats_complete so later
// ticks skip them with a single small read.
function statsRowAliases(row) {
  const player = row?.player_id != null
    ? `id:${row.player_id}`
    : (row?.player_name ? `name:${normPlayerName(row.player_name)}` : '');
  if (!player) return [];

  const aliases = [];
  if (row.game_id != null) aliases.push(`game:${row.game_id}|${player}`);

  // Previous Worker versions did not persist game_id/map. This secondary
  // fingerprint lets a retry replace those legacy rows instead of doubling
  // them when their game is reprocessed after a progress-write failure.
  if (row.date && row.team_id != null) {
    aliases.push([
      'legacy', player, row.date, row.team_id, row.kills ?? 0, row.deaths ?? 0,
      row.assists ?? 0, row.headshots ?? '', row.adr ?? '',
    ].join('|'));
  }
  return aliases;
}

async function appendStatsRows(env, wk, rows) {
  const key = STATS_W + wk;
  let existing = null;
  try { existing = await env.MATCH_DATA.get(key); } catch (err) {
    console.warn(`[STATS] Could not read existing week ${wk}: ${err.message}`);
    return false;
  }

  let existingRows = [];
  if (existing) {
    try {
      existingRows = JSON.parse(existing);
      if (!Array.isArray(existingRows)) throw new Error('stored stats value is not an array');
    } catch (err) {
      console.error(`[STATS] Refusing to overwrite malformed week ${wk}: ${err.message}`);
      return false;
    }
  }

  const legacyRows = [];
  const keyedRows = new Map();
  const aliasOwners = new Map();
  const mergeRow = row => {
    const aliases = statsRowAliases(row);
    if (!aliases.length) {
      legacyRows.push(row);
      return;
    }
    const existingKey = aliases.map(alias => aliasOwners.get(alias)).find(Boolean);
    const key = existingKey || aliases[0];
    keyedRows.set(key, row);
    for (const alias of aliases) aliasOwners.set(alias, key);
  };
  existingRows.forEach(mergeRow);
  (rows || []).forEach(mergeRow);

  const serialized = JSON.stringify([...legacyRows, ...keyedRows.values()]);
  if (serialized !== existing && !(await safePut(env, key, serialized))) return false;

  let weeksRaw = null;
  try {
    weeksRaw = await env.MATCH_DATA.get(KV_STATS_WEEKS);
  } catch (err) {
    console.warn(`[STATS] Could not read week index: ${err.message}`);
    return false;
  }
  let weeks = [];
  if (weeksRaw) {
    try {
      weeks = JSON.parse(weeksRaw);
      if (!Array.isArray(weeks)) throw new Error('stats week index is not an array');
    } catch (err) {
      console.error(`[STATS] Refusing to overwrite malformed week index: ${err.message}`);
      return false;
    }
  }
  if (!weeks.includes(wk)) {
    weeks.push(wk);
    weeks.sort((a, b) => b - a);
    if (!(await safePut(env, KV_STATS_WEEKS, JSON.stringify(weeks)))) return false;
  }
  return true;
}

// Finished games that still need stats, newest weeks first, in the same
// per-game metadata shape extractFinishedGames() always produced.
async function collectPendingStatsGames(env, limit) {
  const weeks = await readJson(env, KV_HIST_WEEKS, []);
  const complete = new Set(await readJson(env, KV_STATS_COMPLETE, []));
  const now = Date.now();
  const nowWk = Math.floor(now / WEEK_MS);
  const batch = [];
  const states = new Map();
  const newlyComplete = [];
  let scanned = 0;

  for (const wk of weeks) {
    if ((wk + 1) * WEEK_MS < now - STATS_MAX_AGE_MS) break;
    if (complete.has(wk)) continue;
    if (scanned >= STATS_WEEKS_SCANNED || batch.length >= limit) break;
    scanned++;
    const matches = await readJson(env, HIST_W + wk, []);
    const st = (await readJson(env, SSTATE_W + wk, null)) || { done: [], fail: {} };
    states.set(wk, st);
    const done = new Set(st.done.map(String));
    let pending = false;
    for (const m of matches) {
      if (m.status !== 'finished') continue;
      for (const g of extractFinishedGames([m])) {
        if (done.has(String(g.gameId))) continue;
        pending = true;
        if (batch.length < limit) batch.push({ ...g, wk });
      }
    }
    // The current and previous week still receive new matches.
    if (!pending && wk < nowWk - 1) newlyComplete.push(wk);
  }

  if (newlyComplete.length) {
    for (const wk of newlyComplete) complete.add(wk);
    await safePut(env, KV_STATS_COMPLETE, JSON.stringify([...complete].slice(-60)));
  }
  return { batch, states };
}

// Per-invocation caches. Workers may reuse an isolate between invocations, so
// processStatsQueue clears all three at the start of every run.
const _rosterIdCache = new Map();  // teamId -> roster players
const _gridStateCache = new Map(); // series id -> GRID series-state response
const _seasonAcc = new Map();      // player key -> season totals row

function seasonBucket(key) {
  let h = 0;
  for (let i = 0; i < key.length; i++) h = (h * 31 + key.charCodeAt(i)) >>> 0;
  return h % SEASON_BUCKETS;
}

async function flushSeasonTotals(env) {
  if (!_seasonAcc.size) return;
  const groups = new Map();
  for (const [key, val] of _seasonAcc) {
    const b = seasonBucket(key);
    if (!groups.has(b)) groups.set(b, []);
    groups.get(b).push([key, val]);
  }
  for (const [b, entries] of groups) {
    const k = SEASON_B + b;
    let raw = null;
    try { raw = await env.MATCH_DATA.get(k); } catch (_) {}
    let arr = [];
    try { arr = raw ? JSON.parse(raw) : []; } catch (_) {}
    const idx = new Map(arr.map((e, i) => [e._k, i]));
    for (const [key, val] of entries) {
      const entry = { _k: key, ...val };
      if (idx.has(key)) {
        const old = arr[idx.get(key)];
        const same = ['kills', 'deaths', 'headshots', 'multikills', 'team_id', 'player_id']
          .every(f => String(old[f]) === String(val[f]));
        if (!same) arr[idx.get(key)] = entry;
      } else {
        idx.set(key, arr.length);
        arr.push(entry);
      }
    }
    await putIfDifferent(env, k, JSON.stringify(arr), raw);
  }
}

// ── JOB: ROSTERS ───────────────────────────────────────────────────────────
// Fills missing or incident-invalidated rosters from PandaScore, a few per
// tick. If PandaScore fails for a team and nothing is stored, GRID builds a
// roster instead (tryGridRosterFallback), at most one team per tick.
async function refreshMissingRosters(env, maxAttempts, cycle) {
  let teams = [];
  try {
    teams = JSON.parse(await env.MATCH_DATA.get(KV_SWEDISH_TEAMS) || '[]').map(String);
  } catch (err) {
    console.warn(`[ROSTER] Could not read the Swedish team list: ${err.message}`);
    return 0;
  }
  teams = [...new Set(teams.filter(id => /^\d+$/.test(id)))];
  if (!teams.length) return 0;

  const start = (cycle * maxAttempts) % teams.length;
  let attempts = 0;
  let gridLeft = 1;
  for (let offset = 0; offset < teams.length && attempts < maxAttempts; offset++) {
    const teamId = teams[(start + offset) % teams.length];
    const cached = await env.MATCH_DATA.get(`team_roster_${teamId}`);
    if (cached) continue;
    attempts++;
    const ok = await refreshTeamRosterFromPandaScore(teamId, env);
    if (!ok && env.GRID_TOKEN && gridLeft > 0) {
      gridLeft--;
      await step(`grid roster fallback ${teamId}`, () => tryGridRosterFallback(teamId, env));
    }
  }
  return attempts;
}

async function runRosterJob(env, cycle) {
  // Incidents feed: catches roster changes. A confirmed roster incident
  // deletes the fresh key, and the missing roster pass below refills it.
  if (env.PANDASCORE_TOKEN) {
    await step('incidents', async () => {
      const sinceIso = new Date(Date.now() - (SCHEDULE.length * CRON_INTERVAL_MINUTES + 5) * 60 * 1000).toISOString();
      const incidents = await fetchRecentPandaIncidents(env.PANDASCORE_TOKEN, sinceIso);
      if (incidents) await invalidateRostersForIncidents(incidents, env);
    });
  }
  await step('missing team rosters', () => refreshMissingRosters(env, ROSTER_BATCH_SIZE_TICK, cycle));
  // Regular round robin refresh, about every 12 hours.
  if (cycle % ROSTER_ROTATION_EVERY_N_CYCLES === 0) {
    await step('scheduled roster batch', () => refreshTeamRosterBatch(env));
  }
}

// Fragbite: refreshed by cron only. Initial fill when the cache is empty,
// throttled after a failure (see refreshFragbiteNews).
async function runNewsJob(env) {
  const cachedNews = await step('check Fragbite cache', () => env.MATCH_DATA.get(KV_NEWS_DATA), null);
  if (!cachedNews) {
    const retryAfter = await step('check Fragbite retry throttle', () => env.MATCH_DATA.get(KV_NEWS_RETRY_AFTER), null);
    if (retryAfter) {
      console.log('[NEWS] Initial fetch is temporarily throttled after a previous failure; will retry after the four-hour backoff');
      return;
    }
  }
  await refreshFragbiteNews(env);
}

// ─── SCHEDULED HANDLER ───────────────────────────────────────────────────
// Cloudflare's free-tier Workers cap a single invocation at 50 subrequests
// (fetch() calls). Bundling team-metadata refresh + history rotation +
// player-stats-queue processing onto the SAME heavy tick could blow that
// budget in one shot once GRID fallbacks are involved: Swedish-player
// pagination (up to ~6 calls) + per-team GRID roster fallback (up to 2
// calls × 5 teams) + history rotation's own GRID fallback (1-2 calls) +
// stats queue (up to 3 calls × STATS_BATCH_SIZE games) can all land in one
// invocation and trip "Too many subrequests", silently truncating whatever
// ran last (player stats, in practice). Splitting these across two
// different tick offsets keeps each invocation's subrequest count well
// under the cap while preserving the same overall cadence.
const METADATA_TICK_OFFSET = 0;
const STATS_TICK_OFFSET    = 4; // half a HEAVY_TASK_EVERY_N_TICKS cycle away from METADATA_TICK_OFFSET

function tickIndexFor(scheduledTime) {
  if (!scheduledTime) return null; // manual/test invocation
  return Math.floor(scheduledTime / (CRON_INTERVAL_MINUTES * 60 * 1000));
}

function isMetadataTick(scheduledTime) {
  const idx = tickIndexFor(scheduledTime);
  if (idx === null) return true;
  return idx % HEAVY_TASK_EVERY_N_TICKS === METADATA_TICK_OFFSET;
}

function isStatsTick(scheduledTime) {
  const idx = tickIndexFor(scheduledTime);
  if (idx === null) return true;
  return idx % HEAVY_TASK_EVERY_N_TICKS === STATS_TICK_OFFSET;
}

// Less time-sensitive data gets its own offsets so it doesn't collide with
// history/stats work or spam providers. Cron cadence is three minutes:
//  - missing/invalidated rosters: at most one team on each metadata tick
//    (~24 min), only when the fresh key is missing;
//  - regular roster rotation: at most five teams every 12 hours;
//  - Fragbite news: every four hours, plus one initial fill if the key is absent.
const ROSTER_REFRESH_EVERY_N_TICKS = 240; // 12 hours
const ROSTER_REFRESH_TICK_OFFSET = 2;      // separate from metadata/stats ticks
const ROSTER_REFRESH_BATCH_SIZE = 5;       // caps API calls per roster batch
const NEWS_REFRESH_EVERY_N_TICKS = 80;     // 4 hours
const NEWS_REFRESH_TICK_OFFSET = 1;        // separate from metadata/stats/roster ticks

function isRosterRefreshTick(scheduledTime) {
  const idx = tickIndexFor(scheduledTime);
  return idx !== null && idx % ROSTER_REFRESH_EVERY_N_TICKS === ROSTER_REFRESH_TICK_OFFSET;
}

function isNewsRefreshTick(scheduledTime) {
  const idx = tickIndexFor(scheduledTime);
  return idx !== null && idx % NEWS_REFRESH_EVERY_N_TICKS === NEWS_REFRESH_TICK_OFFSET;
}

// On metadata ticks, fill at most one missing/invalidated roster. Rotating the
// starting index using the tick index avoids storing a cursor on every tick,
// and therefore avoids adding 60 KV writes/day just for the cursor.
async function refreshOneMissingTeamRoster(env, scheduledTime) {
  let teams = [];
  try {
    teams = JSON.parse(await env.MATCH_DATA.get(KV_SWEDISH_TEAMS) || '[]').map(String);
  } catch (err) {
    console.warn(`[ROSTER] Could not read the Swedish team list: ${err.message}`);
    return false;
  }
  // These IDs feed PandaScore's /teams/{id} endpoint, so ignore GRID-only
  // synthetic IDs rather than spending requests on IDs PandaScore cannot know.
  teams = [...new Set(teams.map(String).filter(id => /^\d+$/.test(id)))];
  if (!teams.length) return false;

  const idx = tickIndexFor(scheduledTime) ?? 0;
  const start = Math.floor(idx / HEAVY_TASK_EVERY_N_TICKS) % teams.length;
  for (let offset = 0; offset < teams.length; offset++) {
    const teamId = teams[(start + offset) % teams.length];
    const cached = await env.MATCH_DATA.get(`team_roster_${teamId}`);
    if (cached) continue;
    console.log(`[ROSTER] Found missing/invalidated roster cache for team ${teamId}; refreshing one roster on this metadata tick`);
    return refreshTeamRosterFromPandaScore(teamId, env);
  }
  return false;
}

// A small round-robin refresh catches changes even if the incidents endpoint
// is unavailable. Each run spends no more than five PandaScore requests; the
// cursor is updated once per batch, not once per team or on visitor requests.
async function refreshTeamRosterBatch(env) {
  let teams = [];
  try {
    teams = JSON.parse(await env.MATCH_DATA.get(KV_SWEDISH_TEAMS) || '[]').map(String);
  } catch (err) {
    console.warn(`[ROSTER] Could not read the Swedish team list: ${err.message}`);
    return { attempted: 0, succeeded: 0 };
  }
  // Skip synthetic GRID IDs; this batch intentionally makes only valid
  // PandaScore /teams/{id} requests.
  teams = [...new Set(teams.map(String).filter(id => /^\d+$/.test(id)))];
  if (!teams.length) return { attempted: 0, succeeded: 0 };

  let cursor = 0;
  try { cursor = parseInt(await env.MATCH_DATA.get(KV_ROSTER_REFRESH_CURSOR) || '0', 10) || 0; } catch (_) {}
  cursor = ((cursor % teams.length) + teams.length) % teams.length;
  const batchSize = Math.min(ROSTER_REFRESH_BATCH_SIZE, teams.length);
  let succeeded = 0;
  for (let i = 0; i < batchSize; i++) {
    const teamId = teams[(cursor + i) % teams.length];
    if (await refreshTeamRosterFromPandaScore(teamId, env)) succeeded++;
  }

  const nextCursor = (cursor + batchSize) % teams.length;
  if (nextCursor !== cursor) {
    const cursorWrite = await putIfChanged(env, KV_ROSTER_REFRESH_CURSOR, String(nextCursor));
    if (cursorWrite === null) console.error('[ROSTER] Failed to save roster refresh cursor; the next batch may repeat teams');
  }
  console.log(`[ROSTER] Scheduled batch completed: ${succeeded}/${batchSize} roster refreshes succeeded`);
  return { attempted: batchSize, succeeded };
}

// Step 1 of every live tick: build and store the running and upcoming
// match lists. This has its own error isolation, so nothing else can block it.
// Returns swedishTeamNames for the history step.
async function refreshLiveData(env, metadataTick) {
  // Last known lists (small keys), used when both providers fail.
  const oldLive = {
    running_matches: await readJson(env, KV_LIVE_RUNNING, null),
    upcoming_matches: await readJson(env, KV_LIVE_UPCOMING, null),
  };

  // 1) Swedish player/team discovery now happens one page per tick in
  //    refreshPlayersPage (PandaScore first, then GRID by nationality, then
  //    the last stored pages stay in place). Here only the result is read.
  const swedishTeamIds = await getTeamIds(env);
  const swedishTeamNames = await getCachedSwedishTeamNames(env);
  const playersState = await readJson(env, KV_PLAYERS_STATE, null);
  if (!swedishTeamIds.length && !swedishTeamNames.length) {
    console.log('[CRON] Live refresh deferred until the first Swedish player page publishes team metadata');
    return;
  }
  const playersSource = playersState?.complete ? 'cached' : 'building';

  // 2) Running/upcoming matches:
  // PandaScore first (filtered to the Swedish teams); GRID becomes the
  // fallback for the same time windows.
  let runningMatches = null;
  let upcomingMatches = null;
  if (swedishTeamIds.length) {
    const r = await tryPanda(() => pandaMatchesForTeams(
      env, '/csgo/matches/running', 'per_page=50&include=opponents,results,games,pick_bans', swedishTeamIds
    ), null);
    const u = await tryPanda(() => pandaMatchesForTeams(
      env, '/csgo/matches/upcoming', 'per_page=50&sort=begin_at&include=opponents', swedishTeamIds
    ), null);
    runningMatches = r ? r.matches : null;
    upcomingMatches = u ? u.matches : null;
  } else {
    runningMatches = await tryPanda(
      () => fetchRunningMatches(env.PANDASCORE_TOKEN),
      null
    );
    upcomingMatches = await tryPanda(
      () => fetchUpcomingMatches(env.PANDASCORE_TOKEN),
      null
    );
  }
  let runningSource = runningMatches !== null ? 'pandascore' : 'unavailable';
  let upcomingSource = upcomingMatches !== null ? 'pandascore' : 'unavailable';

  const now = new Date();
  const runningGte = new Date(now.getTime() - 2 * 60 * 60 * 1000).toISOString();
  const runningLte = new Date(now.getTime() + 2 * 60 * 60 * 1000).toISOString();
  const upcomingGte = now.toISOString();
  const upcomingLte = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000).toISOString();

  if (runningMatches === null && env.GRID_TOKEN && swedishTeamNames.length) {
    const gridRunning = await step('grid running matches', () => fetchGridMatches(
      env.GRID_TOKEN, swedishTeamNames, runningGte, runningLte, true
    ));
    if (gridRunning !== null) {
      // GRID's window also contains finished series; only live ones belong here.
      runningMatches = gridRunning.filter(m => m.status === 'running');
      runningSource = 'grid';
    }
  }

  if (upcomingMatches === null && env.GRID_TOKEN && swedishTeamNames.length) {
    const gridUpcoming = await step('grid upcoming matches', () => fetchGridMatches(
      env.GRID_TOKEN, swedishTeamNames, upcomingGte, upcomingLte, false
    ));
    if (gridUpcoming !== null) {
      upcomingMatches = gridUpcoming.filter(m => m.status === 'not_started');
      upcomingSource = 'grid';
    }
  }

  // If both providers failed completely, keep the previous matches instead of
  // overwriting the stored lists with empty ones.
  if (runningMatches === null && oldLive?.running_matches) {
    runningMatches = oldLive.running_matches;
    runningSource = 'stale-cache';
  }
  if (upcomingMatches === null && oldLive?.upcoming_matches) {
    upcomingMatches = oldLive.upcoming_matches;
    upcomingSource = 'stale-cache';
  }

  const isSwedishMatch = m =>
    m.opponents?.length === 2 &&
    (swedishTeamNames.length
      ? m.opponents.some(o => swedishTeamNames.some(n => normName(n) === normName(o.opponent?.name)))
      : true);

  runningMatches = (runningMatches || []).filter(isSwedishMatch);
  upcomingMatches = (upcomingMatches || []).filter(isSwedishMatch);

  // Enrich Panda-sourced running matches with GRID live state when possible.
  if (env.GRID_TOKEN && runningMatches.length) {
    runningMatches = await step('grid state enrichment', () => attachGridStateToRunningMatches(
      runningMatches,
      swedishTeamIds.map(Number),
      env.GRID_TOKEN
    ), runningMatches);
  }

  // The series state of each running match is stored on its own key for
  // POST /live; the match lists themselves stay small.
  for (const m of runningMatches) {
    if (m.grid_state && m.grid_series_id) {
      await step('store grid state', () => putIfChanged(env, GRID_STATE + m.grid_series_id, m.grid_state));
    }
  }

  // The series list the front page asks for through POST /central.
  if (env.GRID_TOKEN && swedishTeamNames.length) {
    await step('grid series list', async () => {
      const list = await fetchGridSeriesWindow(
        env.GRID_TOKEN,
        new Date(now.getTime() - 3 * 60 * 60 * 1000).toISOString(),
        upcomingLte,
        swedishTeamNames
      );
      await putIfChanged(env, KV_GRID_SERIES, list.map(node => ({ node })));
    });
  }

  const finalize = list => list.map(m => stripGridState(compactMatch(m)));
  const liveStatus = {
    // This is a source report, not a timestamp: the cron marker (last_cron)
    // carries the time, so this key is only written when a source changes.
    players: playersSource,
    running_matches: runningSource,
    upcoming_matches: upcomingSource,
  };

  const runWritten = await putIfChanged(env, KV_LIVE_RUNNING, finalize(runningMatches));
  const upWritten = await putIfChanged(env, KV_LIVE_UPCOMING, finalize(upcomingMatches));
  const statusWritten = await putIfChanged(env, KV_LIVE_STATUS, liveStatus);
  if (runWritten === null || upWritten === null || statusWritten === null) {
    console.error('[CRON] LIVE DATA KV WRITE FAILED. The site will keep serving the last successfully saved snapshot.');
    throw new Error('Live snapshot KV write failed');
  }
  console.log(`Live data ${runWritten || upWritten || statusWritten ? 'saved' : 'unchanged'} - ${runningMatches.length} running + ${upcomingMatches.length} upcoming matches (players=${playersSource}, running=${runningSource}, upcoming=${upcomingSource})`);

  return swedishTeamNames;
}

// 3) History. PandaScore first: one page of the newest Swedish matches
// ('recent') or one deeper backfill page ('back'), merged into the per-week
// buckets. If PandaScore is unavailable, GRID series state over a 3 day window
// is converted and merged instead ('recent' covers the last 3 days, 'back'
// steps through older 3 day windows up to 90 days).
// The old one-team-at-a-time rotation (rotateHistoryTeam, fetchSwedishTeamMatches,
// storeMergedHistory) is kept further up in this file but is no longer used,
// because it paged through up to 999 pages per team and re-parsed one huge blob.
function recentRange() {
  const iso = ms => new Date(ms).toISOString().slice(0, 19) + 'Z';
  const now = Date.now();
  return `&range[begin_at]=${iso(now - 14 * 24 * 60 * 60 * 1000)},${iso(now + 60 * 60 * 1000)}`;
}

async function refreshHistory(env, swedishTeamNames, mode = 'recent') {
  const st = (await readJson(env, KV_HIST_STATE, null)) || { p: 2, full: false, gridBack: 1, seen: [] };
  const back = mode === 'back' && !st.full;
  // After the backfill, the 'back' slot rechecks page 2 so a gap can close.
  const page = back ? st.p : (mode === 'back' ? 2 : 1);

  const gridHistoryFallback = async () => {
    if (!env.GRID_TOKEN || !swedishTeamNames.length) return;
    const DAY3 = 3 * 24 * 60 * 60 * 1000;
    const nowMs = Date.now();
    let gte, lte;
    if (mode === 'back') {
      const k = st.gridBack || 1;
      gte = nowMs - (k + 1) * DAY3;
      lte = nowMs - k * DAY3;
      st.gridBack = k >= 30 ? 1 : k + 1;
    } else {
      gte = nowMs - DAY3;
      lte = nowMs + 60 * 60 * 1000;
    }
    const series = await fetchGridSeriesWindow(
      env.GRID_TOKEN, new Date(gte).toISOString(), new Date(lte).toISOString(), swedishTeamNames
    );
    const seen = new Set((st.seen || []).map(String));
    const out = [];
    const handled = [];
    let used = 0;
    for (const s of series) {
      if (seen.has(String(s.id)) || Date.parse(s.startTimeScheduled) > nowMs) continue;
      if (used >= GRID_STATE_CAP) break;
      used++;
      const live = await queryGridLive(s.id, env.GRID_TOKEN);
      const state = live?.data?.seriesState || null;
      if (!state?.finished) continue;
      out.push(stripGridState(gridSeriesToPandaMatch(s, state)));
      handled.push(String(s.id));
    }
    if (out.length && !(await storeHistoryMatches(env, out))) {
      throw new Error('GRID history buckets were not committed; keeping the backfill window for retry');
    }
    st.seen = [...(st.seen || []), ...handled].slice(-400);
    if (await putIfChanged(env, KV_HIST_STATE, st) === null) {
      throw new Error('Could not persist GRID history cursor');
    }
  };

  const ids = await getTeamIds(env);
  if (ids.length) {
    const r = await tryPanda(() => pandaMatchesForTeams(
      env, '/csgo/matches/past',
      `per_page=${HIST_PER_PAGE}&page=${page}&sort=-begin_at&include=opponents,results,games,winner${back ? '' : recentRange()}`,
      ids
    ), null);
    if (r) {
      if (!(await storeHistoryMatches(env, r.matches.map(compactMatch)))) {
        throw new Error('PandaScore history buckets were not committed; keeping the page cursor for retry');
      }
      if (back) {
        st.p = page + 1;
        if (r.rawCount < HIST_PER_PAGE || st.p > HIST_MAX_PAGES) st.full = true;
        if (await putIfChanged(env, KV_HIST_STATE, st) === null) {
          throw new Error('Could not persist PandaScore history cursor');
        }
      }
      return;
    }
  }
  return gridHistoryFallback();
}

async function handleScheduled(env, scheduledTime) {
  // Cloudflare passes milliseconds. Tolerate seconds, and manual invocations.
  const ms = !scheduledTime ? Date.now() : (scheduledTime < 1e12 ? scheduledTime * 1000 : scheduledTime);
  const idx = Math.floor(ms / (CRON_INTERVAL_MINUTES * 60 * 1000));
  const cycle = Math.floor(idx / SCHEDULE.length);
  let job = SCHEDULE[idx % SCHEDULE.length];

  // The 'misc' slot is Fragbite news every sixth cycle (about every 3.6 hours,
  // and whenever the cache is empty), otherwise one more page of the player list.
  if (job === 'misc') {
    let hasNews = true;
    try { hasNews = !!(await env.MATCH_DATA.get(KV_NEWS_DATA)); } catch (_) {}
    job = (cycle % 6 === 0 || !hasNews) ? 'news' : 'players';
  }

  // Bootstrap players in non-live slots, but never let bootstrap replace a
  // scheduled live tick. Team metadata is published incrementally on each
  // bootstrap page, so live refreshes can filter Swedish matches immediately.
  const pst = await readJson(env, KV_PLAYERS_STATE, null);
  if (!pst || !pst.complete) {
    if (job !== 'news' && job !== 'live') job = 'players';
  } else if (job === 'history_back' || job === 'players') {
    // While a match is running, quiet slots become live ticks.
    let running = '[]';
    try { running = (await env.MATCH_DATA.get(KV_LIVE_RUNNING)) || '[]'; } catch (_) {}
    if (running.length > 2) job = 'live';
  }
  console.log(`Scheduled handler triggered: job=${job}`);

  let jobOk = true;
  let jobError = null;
  try {
    if (job === 'players') {
      await refreshPlayersPage(env);
    } else if (job === 'live') {
      await refreshLiveData(env, false);
    } else if (job === 'history_recent' || job === 'history_back') {
      const names = await getCachedSwedishTeamNames(env);
      await refreshHistory(env, names, job === 'history_back' ? 'back' : 'recent');
    } else if (job === 'stats') {
      const { processed, newRows, gaveUp } = await processStatsQueue(env);
      if (processed) console.log(`Player stats: processed ${processed} games, ${newRows} new rows, ${gaveUp} gave up`);
    } else if (job === 'roster') {
      await runRosterJob(env, cycle);
    } else if (job === 'news') {
      await runNewsJob(env);
    }
  } catch (err) {
    jobOk = false;
    jobError = String(err?.message || err).slice(0, 240);
    console.error(`[CRON] Job "${job}" failed: ${jobError}`);
  }

  // Cron marker for /status, written every fifth tick (about 96 writes/day).
  if (idx % 5 === 0) {
    await safePut(env, KV_LAST_CRON, JSON.stringify({
      at: new Date().toISOString(),
      job,
      ok: jobOk,
      error: jobError,
    }));
  }
  console.log('Scheduled handler completed');
}

// Keep KV reads below the six simultaneously-open connection limit.
// The overall bundle routes stay under the 1,000 internal subrequest ceiling.
async function mapWithConcurrency(items, concurrency, mapper) {
  const output = new Array(items.length);
  for (let offset = 0; offset < items.length; offset += concurrency) {
    const batch = items.slice(offset, offset + concurrency);
    const values = await Promise.all(batch.map(mapper));
    for (let i = 0; i < values.length; i++) output[offset + i] = values[i];
  }
  return output;
}

// Join already-serialized KV array buckets into one JSON array. This keeps
// browser page loads to one Worker invocation for large cached datasets.
function combineArrayJsonChunks(chunks, label) {
  const parts = [];
  for (const raw of chunks) {
    if (raw == null || raw === '') continue;
    const value = String(raw).trim();
    if (value === '[]') continue;
    if (value.charAt(0) !== '[' || value.charAt(value.length - 1) !== ']') {
      throw new Error(`Invalid cached ${label} array bucket`);
    }
    const inner = value.slice(1, -1).trim();
    if (inner) parts.push(inner);
  }
  return '[' + parts.join(',') + ']';
}

// ─── FETCH HANDLER (improved with fallback) ─────────────────────────────
async function handleFetch(request, env) {
  const origin = request.headers.get('Origin') || '';
  const url    = new URL(request.url);
  const path   = url.pathname;

  if (request.method === 'OPTIONS') {
    if (!ALLOWED_ORIGINS.includes(origin)) return new Response(null, { status: 403 });
    return new Response(null, { status: 204, headers: corsHeaders(origin) });
  }

  // Session exchange
  if (request.method === 'POST' && path === '/session') {
    if (!ALLOWED_ORIGINS.includes(origin))
      return new Response('Unauthorized', { status: 401, headers: corsHeaders(origin) });

    let body;
    try {
      const raw = await request.text();
      if (raw.length > 4_096) {
        return new Response(JSON.stringify({ error: 'Request body too large' }), {
          status: 413, headers: { 'Content-Type': 'application/json', ...corsHeaders(origin) },
        });
      }
      body = raw ? JSON.parse(raw) : {};
    } catch (_) {
      return new Response(JSON.stringify({ error: 'Invalid JSON body' }), {
        status: 400, headers: { 'Content-Type': 'application/json', ...corsHeaders(origin) },
      });
    }
    const turnstileToken = typeof body?.token === 'string' ? body.token.trim() : '';
    if (!turnstileToken) {
      return new Response(JSON.stringify({ error: 'Missing token' }), {
        status: 400, headers: { 'Content-Type': 'application/json', ...corsHeaders(origin) },
      });
    }
    const remoteIp = request.headers.get('CF-Connecting-IP') || '';
    if (!env.TURNSTILE_SECRET || !env.WORKER_SECRET) {
      return new Response(JSON.stringify({ error: 'Worker authentication secrets are not configured' }), {
        status: 500, headers: { 'Content-Type': 'application/json', ...corsHeaders(origin) },
      });
    }
    const verifyData = await verifyTurnstileToken(turnstileToken, env.TURNSTILE_SECRET, remoteIp);
    if (!verifyData.success) {
      return new Response(JSON.stringify({
        error: 'Turnstile verification failed',
        errorCodes: verifyData['error-codes'] || [],
      }), {
        status: 403, headers: { 'Content-Type': 'application/json', ...corsHeaders(origin) },
      });
    }
    const { session, expiresAt } = await createSessionToken(env.WORKER_SECRET);
    return new Response(JSON.stringify({ session, expiresAt }), {
      status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders(origin) },
    });
  }

  // Public, read-only heartbeat: this endpoint exposes no tokens or provider
  // data, and lets the owner verify that Cron runs even when nobody visits.
  if (request.method === 'GET' && path === '/health') {
    const lastCron = await readJson(env, KV_LAST_CRON, null);
    const liveStatus = await readJson(env, KV_LIVE_STATUS, null);
    const running = await readJson(env, KV_LIVE_RUNNING, null);
    const upcoming = await readJson(env, KV_LIVE_UPCOMING, null);
    const portraitIndex = await readJson(env, KV_PLAYER_PORTRAITS, { byName: {} });
    const portraitState = await readJson(env, KV_PLAYER_PORTRAITS_STATE, null);
    const statsWeeksRaw = await readJson(env, KV_STATS_WEEKS, []);
    const statsWeeks = Array.isArray(statsWeeksRaw) ? statsWeeksRaw : [];
    const latestStatsWeek = statsWeeks.length ? statsWeeks[0] : null;
    const latestStatsRowsRaw = latestStatsWeek == null
      ? []
      : await readJson(env, STATS_W + latestStatsWeek, []);
    const latestStatsRows = Array.isArray(latestStatsRowsRaw) ? latestStatsRowsRaw : [];

    // Aggregate lightweight 90-day coverage counts so missing leaderboard
    // data can be diagnosed without exposing individual player records.
    const statsCutoffWeek = Math.floor((Date.now() - STATS_MAX_AGE_MS) / WEEK_MS);
    const statsWeeksLast90Days = statsWeeks
      .map(Number)
      .filter(wk => Number.isInteger(wk) && wk >= statsCutoffWeek && wk * WEEK_MS <= Date.now());
    const statsChunks = await mapWithConcurrency(
      statsWeeksLast90Days,
      6,
      wk => env.MATCH_DATA.get(STATS_W + wk).catch(() => null)
    );
    const statsRowsLast90Days = [];
    let statsWeeksWithRowsLast90Days = 0;
    for (const raw of statsChunks) {
      try {
        const bucket = raw ? JSON.parse(raw) : [];
        if (!Array.isArray(bucket)) continue;
        if (bucket.length) statsWeeksWithRowsLast90Days++;
        statsRowsLast90Days.push(...bucket);
      } catch (_) {}
    }
    const statsPlayerKeys = new Set(
      statsRowsLast90Days.map(row => {
        const name = row?.player_name ? normPlayerName(row.player_name) : '';
        return name ? `name:${name}` : (row?.player_id != null ? `id:${row.player_id}` : null);
      }).filter(Boolean)
    );
    const trackedRoster = await getTrackedSwedishPlayerIdentities(env);
    const validMapsByIdentity = new Map();
    for (const row of statsRowsLast90Days) {
      if (!hasUsablePlayerStatRow(row)) continue;
      const mapIdentity = row?.game_id != null
        ? String(row.game_id)
        : [row?.match_id || '', row?.map || '', row?.date || ''].join('|');
      if (!mapIdentity.replace(/\|/g, '')) continue;
      const identities = [];
      if (row?.player_id != null) identities.push(`id:${row.player_id}`);
      if (row?.player_name) identities.push(`name:${normPlayerName(row.player_name)}`);
      for (const identity of identities) {
        if (!validMapsByIdentity.has(identity)) validMapsByIdentity.set(identity, new Set());
        validMapsByIdentity.get(identity).add(mapIdentity);
      }
    }

    const playerMapCoverage = trackedRoster.players.map(player => {
      const aliases = [
        player?.name, player?.nickname, player?.slug, player?.full_name,
        ...(Array.isArray(player?.aliases) ? player.aliases : []),
      ].map(normPlayerName).filter(Boolean);
      const maps = new Set();
      if (player?.id != null) {
        for (const mapId of validMapsByIdentity.get(`id:${player.id}`) || []) maps.add(mapId);
      }
      for (const alias of aliases) {
        for (const mapId of validMapsByIdentity.get(`name:${alias}`) || []) maps.add(mapId);
      }
      return {
        name: player?.name || player?.nickname || player?.slug || String(player?.id || '?'),
        validMaps: maps.size,
      };
    });
    const missingStatsPlayers = playerMapCoverage
      .filter(player => player.validMaps === 0)
      .map(player => player.name)
      .slice(0, 40);
    const playersBelowRankMinimum = playerMapCoverage
      .filter(player => player.validMaps > 0 && player.validMaps < 3)
      .slice(0, 40);

    let statsMigrationVersion = null;
    try { statsMigrationVersion = await env.MATCH_DATA.get(KV_STATS_MIGRATION); } catch (_) {}
    const lastCronAt = lastCron?.at || null;
    const lastCronMs = lastCronAt ? Date.parse(lastCronAt) : NaN;
    const ageSeconds = Number.isFinite(lastCronMs)
      ? Math.max(0, Math.floor((Date.now() - lastCronMs) / 1000))
      : null;
    return jsonResponse(JSON.stringify({
      expectedCron: '*/3 * * * *',
      lastScheduledAt: lastCronAt,
      lastScheduledJob: lastCron?.job || null,
      lastScheduledOk: lastCron?.ok ?? null,
      lastScheduledError: lastCron?.error || null,
      heartbeatAgeSeconds: ageSeconds,
      heartbeatStale: ageSeconds === null || ageSeconds > 20 * 60,
      runningMatchesCached: Array.isArray(running) ? running.length : 0,
      upcomingMatchesCached: Array.isArray(upcoming) ? upcoming.length : 0,
      playerPortraits: {
        indexedNames: Object.keys(portraitIndex?.byName || {}).length,
        crawlComplete: portraitState?.complete === true,
        lastUpdatedAt: portraitState?.updatedAt || null,
      },
      playerStats: {
        weeks: statsWeeks.length,
        weeksLast90Days: statsWeeksLast90Days.length,
        weeksWithRowsLast90Days: statsWeeksWithRowsLast90Days,
        rowsLast90Days: statsRowsLast90Days.length,
        playersWithRowsLast90Days: statsPlayerKeys.size,
        trackedPlayers: trackedRoster.players.length,
        missingStatsPlayers,
        playersBelowRankMinimum,
        latestWeek: latestStatsWeek,
        latestWeekRows: latestStatsRows.length,
        migrationVersion: statsMigrationVersion,
      },
      refreshStatus: liveStatus || null,
    }), origin, 'no-store');
  }

  // Reject unauthorized requests early
  if (!(await isAuthorized(request, env))) {
    return new Response('Unauthorized', { status: 401, headers: corsHeaders(origin) });
  }

  // GET /status -> read-only cron/cache diagnostics. This route never calls
  // PandaScore, GRID, Fragbite, or any other external data provider.
  if (request.method === 'GET' && path === '/status') {
    const lastCron = await readJson(env, KV_LAST_CRON, null);
    const liveStatus = await readJson(env, KV_LIVE_STATUS, null);
    const running = await readJson(env, KV_LIVE_RUNNING, null);
    const upcoming = await readJson(env, KV_LIVE_UPCOMING, null);
    const pst = await readJson(env, KV_PLAYERS_STATE, null);
    const histWeeks = await readJson(env, KV_HIST_WEEKS, []);
    const statsWeeks = await readJson(env, KV_STATS_WEEKS, []);
    const hist = await readJson(env, KV_HIST_STATE, null);
    let cachedNews = null;
    let knownTeams = [];
    try {
      const newsJson = await env.MATCH_DATA.get(KV_NEWS_DATA);
      cachedNews = newsJson ? JSON.parse(newsJson) : null;
    } catch (err) {
      console.warn(`[STATUS] Could not read news cache: ${err.message}`);
    }
    try {
      knownTeams = JSON.parse(await env.MATCH_DATA.get(KV_SWEDISH_TEAMS) || '[]');
    } catch (_) {}

    const lastCronAt = lastCron?.at || null;
    const lastCronMs = lastCronAt ? Date.parse(lastCronAt) : NaN;
    const ageSeconds = Number.isFinite(lastCronMs)
      ? Math.max(0, Math.floor((Date.now() - lastCronMs) / 1000))
      : null;
    const sourceUnavailable = ['stale-cache', 'unavailable'].includes(liveStatus?.running_matches) ||
      ['stale-cache', 'unavailable'].includes(liveStatus?.upcoming_matches);
    const status = {
      expectedCron: '*/3 * * * *',
      liveDataAvailable: Array.isArray(running) || Array.isArray(upcoming),
      lastCronSnapshotAt: lastCronAt,
      lastCronJob: lastCron?.job || null,
      lastCronOk: lastCron?.ok ?? null,
      lastCronError: lastCron?.error || null,
      liveDataAgeSeconds: ageSeconds,
      liveDataStale: sourceUnavailable || ageSeconds === null || ageSeconds > 25 * 60,
      refreshStatus: liveStatus || { players: 'unknown', running_matches: 'unknown', upcoming_matches: 'unknown' },
      playersBootstrapComplete: !!pst?.complete,
      playerPagesCached: pst?.pages || 0,
      runningMatchesCached: Array.isArray(running) ? running.length : 0,
      upcomingMatchesCached: Array.isArray(upcoming) ? upcoming.length : 0,
      historyWeeks: histWeeks.length,
      historyBackfillComplete: !!hist?.full,
      statsWeeks: statsWeeks.length,
      knownSwedishTeams: Array.isArray(knownTeams) ? knownTeams.length : 0,
      pandaTokenSet: !!env.PANDASCORE_TOKEN,
      gridTokenSet: !!env.GRID_TOKEN,
      newsCached: Boolean(cachedNews),
      newsLastFetchedAt: cachedNews?.fetchedAt ? new Date(cachedNews.fetchedAt).toISOString() : null,
      newsAgeSeconds: cachedNews?.fetchedAt ? Math.max(0, Math.floor((Date.now() - cachedNews.fetchedAt) / 1000)) : null,
      visitorDataRefreshes: false,
    };
    return new Response(JSON.stringify(status, null, 2), {
      status: 200,
      headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...corsHeaders(origin) },
    });
  }

  // POST /central or /live: the front page asks GRID for the series list and
  // for the live state of a series. Both answers come from KV, written by cron.
  if (request.method === 'POST') {
    if (path === '/central') {
      const edges = await readJson(env, KV_GRID_SERIES, []);
      return jsonResponse(JSON.stringify({ data: { allSeries: { edges: Array.isArray(edges) ? edges : [] } } }), origin);
    }
    if (path === '/live') {
      let body = {};
      try {
        const raw = await request.text();
        if (raw.length > 8_192) return jsonResponse(JSON.stringify({ error: 'Request body too large' }), origin, 'no-store', 413);
        body = raw ? JSON.parse(raw) : {};
      } catch (_) {
        return jsonResponse(JSON.stringify({ error: 'Invalid JSON body' }), origin, 'no-store', 400);
      }
      const id = String(body?.variables?.id || '');
      if (!/^[\w-]{1,64}$/.test(id)) {
        return jsonResponse(JSON.stringify({ data: { seriesState: null } }), origin);
      }
      const state = await readJson(env, GRID_STATE + id, null);
      return jsonResponse(JSON.stringify({ data: { seriesState: state } }), origin);
    }
    return new Response('Not found', { status: 404, headers: corsHeaders(origin) });
  }

  // GET /csgo/*  (every answer is stored text from KV, nothing is parsed)
  if (request.method === 'GET' && path.startsWith('/csgo/')) {
    const rawPage = url.searchParams.get('page') || '1';
    if (!/^[1-9]\d*$/.test(rawPage)) {
      return jsonResponse(JSON.stringify({ error: 'Invalid page number' }), origin, 'no-store', 400);
    }
    const requestedPage = Number(rawPage);
    if (!Number.isSafeInteger(requestedPage)) {
      return jsonResponse(JSON.stringify({ error: 'Invalid page number' }), origin, 'no-store', 400);
    }
    const pageParam = Math.min(requestedPage, 500);

    const serveRaw = async (key, cache = 'no-store', fallback = '[]') => {
      let body = null;
      try { body = await env.MATCH_DATA.get(key); } catch (_) {}
      return jsonResponse(body ?? fallback, origin, cache);
    };
    // PAGE N = ONE WEEK, newest week first (history and player stats).
    const serveWeekPage = async (indexKey, prefix) => {
      const weeks = await readJson(env, indexKey, []);
      const wk = weeks[pageParam - 1];
      if (wk === undefined) return jsonResponse('[]', origin);
      return serveRaw(prefix + wk, 'public, max-age=60');
    };

    // Live dashboard bundle: running/upcoming matches, GRID series and all
    // cached states are read from KV in one HTTP invocation. No provider fetch.
    if (path === '/csgo/live-snapshot') {
      const [running, upcoming, gridSeries] = await Promise.all([
        readJson(env, KV_LIVE_RUNNING, []),
        readJson(env, KV_LIVE_UPCOMING, []),
        readJson(env, KV_GRID_SERIES, []),
      ]);
      const seriesIds = [...new Set((Array.isArray(gridSeries) ? gridSeries : [])
        .map(edge => String(edge?.node?.id || ''))
        .filter(id => /^[\w-]{1,64}$/.test(id)))];
      const gridStates = {};
      const stateEntries = await mapWithConcurrency(seriesIds, 6, async id => {
        try {
          const raw = await env.MATCH_DATA.get(GRID_STATE + id);
          return raw ? [id, JSON.parse(raw)] : null;
        } catch (_) {
          return null;
        }
      });
      for (const entry of stateEntries) if (entry) gridStates[entry[0]] = entry[1];
      return jsonResponse(JSON.stringify({
        running: Array.isArray(running) ? running : [],
        upcoming: Array.isArray(upcoming) ? upcoming : [],
        gridSeries: Array.isArray(gridSeries) ? gridSeries : [],
        gridStates,
      }), origin, 'public, max-age=30, stale-while-revalidate=60');
    }

    // Batch team rosters so the Players/Teams pages do one KV-backed request,
    // not one Worker invocation for each team.
    if (path === '/csgo/teams') {
      const ids = [...new Set((url.searchParams.get('ids') || '').split(',')
        .map(id => id.trim()).filter(id => /^\d{1,20}$/.test(id)))].slice(0, 100);
      const rosters = {};
      await mapWithConcurrency(ids, 6, async id => {
        let raw = null;
        try { raw = await env.MATCH_DATA.get(`team_roster_${id}`); } catch (_) {}
        if (!raw) {
          try { raw = await env.MATCH_DATA.get(`team_roster_stale_${id}`); } catch (_) {}
        }
        if (raw) {
          try { rosters[id] = JSON.parse(raw); } catch (_) {}
        }
      });
      return jsonResponse(JSON.stringify(rosters), origin, 'public, max-age=60');
    }

    // Bundle all cached Swedish player pages into one response.
    if (path === '/csgo/players' && url.searchParams.get('all') === '1') {
      const state = await readJson(env, KV_PLAYERS_STATE, null);
      const pageCount = Math.max(1, Math.min(20,
        state?.complete ? Number(state.pages || 1) : Number(state?.page || 2) - 1));
      const rawPages = await mapWithConcurrency(Array.from({ length: pageCount }, (_, i) => PLAYERS_P + (i + 1)), 6,
        key => env.MATCH_DATA.get(key).catch(() => null));
      const rawPlayers = JSON.parse(combineArrayJsonChunks(rawPages, 'player'));
      const players = await attachPlayerPortraits(rawPlayers, env);
      return jsonResponse(JSON.stringify({
        complete: !!state?.complete,
        pages: pageCount,
        players,
      }), origin, 'public, max-age=60');
    }

    // /csgo/teams/{id} -> KV-only; roster refresh is cron-owned
    if (path.startsWith('/csgo/teams/')) {
      const teamId = path.split('/')[3] || '';
      if (!/^\d{1,20}$/.test(teamId)) return jsonResponse(JSON.stringify({ error: 'Invalid team id' }), origin, 'no-store', 400);
      const nameHint = url.searchParams.get('name') || null;
      try {
        const data = await fetchTeamRoster(teamId, env.PANDASCORE_TOKEN, env, nameHint);
        return new Response(JSON.stringify(data), {
          status: 200,
          headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=60', ...corsHeaders(origin) },
        });
      } catch (err) {
        console.error(`Team roster fetch error for team ${teamId}: ${err.message}`);
        // fetchTeamRoster checked the fresh and durable stale KV copies.
        // Both are missing, so return an error instead of making an API call
        // from the visitor path. Cron fills KV_SWEDISH_TEAMS rosters in the background.
        // 404 (not 5xx) so the frontend does not read a missing roster as a backend outage.
        return new Response(JSON.stringify({ error: 'Could not fetch team roster and no cached roster exists', detail: err.message }), {
          status: 404, headers: { 'Content-Type': 'application/json', ...corsHeaders(origin) },
        });
      }
    }

    // /csgo/players -> page N of the stored player list; portraits are joined
    // from the scheduled GRID portrait index. No provider calls on visitors.
    if (path.includes('/players')) {
      const raw = await env.MATCH_DATA.get(PLAYERS_P + pageParam);
      let pagePlayers = [];
      try { pagePlayers = raw ? JSON.parse(raw) : []; } catch (_) {}
      return jsonResponse(JSON.stringify(await attachPlayerPortraits(pagePlayers, env)), origin, 'public, max-age=60');
    }

    // /csgo/matches/running and /csgo/matches/upcoming
    if (path.includes('/matches/running')) return serveRaw(KV_LIVE_RUNNING);
    if (path.includes('/matches/upcoming')) return serveRaw(KV_LIVE_UPCOMING);

    // Bundle all cached weeks into one response for browser cache hydration.
    if (path.includes('/matches/past') && url.searchParams.get('all') === '1') {
      const weeks = await readJson(env, KV_HIST_WEEKS, []);
      const keys = (Array.isArray(weeks) ? weeks : []).slice(0, 500).map(wk => HIST_W + wk);
      const chunks = await mapWithConcurrency(keys, 6, key => env.MATCH_DATA.get(key).catch(() => null));
      return jsonResponse(combineArrayJsonChunks(chunks, 'history'), origin, 'public, max-age=60');
    }
    // /csgo/matches/past -> one week per page (legacy-compatible)
    if (path.includes('/matches/past')) return serveWeekPage(KV_HIST_WEEKS, HIST_W);

    if (path.includes('/player-stats') && url.searchParams.get('all') === '1') {
      const weeks = await readJson(env, KV_STATS_WEEKS, []);
      const keys = (Array.isArray(weeks) ? weeks : []).slice(0, 32).map(wk => STATS_W + wk);
      const chunks = await mapWithConcurrency(keys, 6, key => env.MATCH_DATA.get(key).catch(() => null));
      return jsonResponse(combineArrayJsonChunks(chunks, 'player stats'), origin, 'public, max-age=60');
    }
    // /csgo/player-stats -> one week per page (legacy-compatible)
    if (path.includes('/player-stats')) return serveWeekPage(KV_STATS_WEEKS, STATS_W);

    // /csgo/season-totals - GRID series-aggregated per-player totals (see
    // updateSeasonTotals). Eight small buckets joined as text, no paging.
    if (path.includes('/season-totals')) {
      const parts = [];
      for (let i = 0; i < SEASON_BUCKETS; i++) {
        try {
          const raw = await env.MATCH_DATA.get(SEASON_B + i);
          if (raw && raw.length > 2) parts.push(raw.slice(1, -1));
        } catch (_) {}
      }
      return jsonResponse('[' + parts.join(',') + ']', origin);
    }

    return new Response('Not found', { status: 404 });
  }

  // GET /news - cache-only by design. Fragbite RSS is fetched by cron every
  // four hours (and once on first initialization), never by a website visit.
  // When the cache is absent, return an empty list until the scheduler fills it.
  if (request.method === 'GET' && path === '/news') {
    let cached = null;
    try {
      const cachedJson = await env.MATCH_DATA.get(KV_NEWS_DATA);
      cached = cachedJson ? JSON.parse(cachedJson) : null;
    } catch (err) {
      console.error(`[NEWS] Could not read cached Fragbite data: ${err.message}`);
    }
    return new Response(JSON.stringify(Array.isArray(cached?.items) ? cached.items : []), {
      status: 200,
      headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=300', ...corsHeaders(origin) },
    });
  }

  return new Response('Method not allowed', { status: 405 });
}

// ─── EXPORT ──────────────────────────────────────────────────────────────
export default {
  async fetch(request, env) {
    return handleFetch(request, env);
  },
  // ctx.waitUntil keeps the invocation alive until the whole refresh is done.
  async scheduled(event, env, ctx) {
    ctx.waitUntil(handleScheduled(env, event.scheduledTime));
  },
};