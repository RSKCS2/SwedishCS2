/**
 * shared.js — Hybrid PandaScore + GRID, with localStorage caching
 *
 * Cache keys:
 *   swe_players        Swedish team data (1 hour TTL)
 *   swe_live           Live+upcoming matches (30s / 5min TTL)
 *   swe_history        Accumulated past matches (grows forever, never deleted)
 */
const WORKER_URL         = 'https://floral-moon-0400.epicminecraftboy12.workers.dev';
const TURNSTILE_SITE_KEY = '0x4AAAAAAEau1bQWCYwLDKfv';
const SESSION_TTL_MS     = 30 * 60 * 1000; // must match the Worker's expiry window
const SESSION_STORE_KEY  = 'swe_session';
const CLIENT_FETCH_TIMEOUT_MS = 15_000;

async function fetchWithTimeout(input, init = {}, timeoutMs = CLIENT_FETCH_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(input, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

// ── SESSION TOKEN ───────────────────────────────────────────────────────────
let _sessionToken   = null;
let _sessionExpiry  = 0;
let _sessionInFlight = null;
let _turnstileWidgetId = null;
let _turnstilePendingResolve = null;
let _turnstilePendingReject  = null;

(function _loadStoredSession() {
  try {
    const raw = sessionStorage.getItem(SESSION_STORE_KEY);
    if (!raw) return;
    const { token, expiry } = JSON.parse(raw);
    if (expiry > Date.now()) { _sessionToken = token; _sessionExpiry = expiry; }
  } catch(_) {}
})();

function _storeSession(token, expiry) {
  _sessionToken  = token;
  _sessionExpiry = expiry;
  try { sessionStorage.setItem(SESSION_STORE_KEY, JSON.stringify({ token, expiry })); } catch(_) {}
}

function _initTurnstileWidget() {
  if (_turnstileWidgetId !== null) return;
  _turnstileWidgetId = turnstile.render('#turnstile-container', {
    sitekey: TURNSTILE_SITE_KEY,
    execution: 'execute',
    callback: (token) => { if (_turnstilePendingResolve) _turnstilePendingResolve(token); },
    'error-callback': () => { if (_turnstilePendingReject) _turnstilePendingReject(new Error('Turnstile verification failed')); },
    'timeout-callback': () => { if (_turnstilePendingReject) _turnstilePendingReject(new Error('Turnstile timed out')); },
  });
}

function _waitForTurnstile(timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    if (typeof turnstile !== 'undefined') { resolve(); return; }
    const start = Date.now();
    const iv = setInterval(() => {
      if (typeof turnstile !== 'undefined') {
        clearInterval(iv);
        resolve();
      } else if (Date.now() - start > timeoutMs) {
        clearInterval(iv);
        reject(new Error('Turnstile script failed to load'));
      }
    }, 100);
  });
}

async function _getTurnstileToken() {
  await _waitForTurnstile();
  return new Promise((resolve, reject) => {
    _initTurnstileWidget();
    _turnstilePendingResolve = resolve;
    _turnstilePendingReject  = reject;
    turnstile.reset(_turnstileWidgetId);
    turnstile.execute(_turnstileWidgetId);
  });
}

async function _exchangeSession() {
  const turnstileToken = await _getTurnstileToken();
  const res = await fetchWithTimeout(WORKER_URL + '/session', {
    method:  'POST',
    headers: { 'Content-Type': 'application/json' },
    body:    JSON.stringify({ token: turnstileToken }),
  });
  if (!res.ok) throw Object.assign(new Error('Session exchange failed'), { status: res.status });
  const { session, expiresAt } = await res.json();
  _storeSession(session, expiresAt);
  return session;
}

async function getSessionToken(forceRefresh = false) {
  if (!forceRefresh && _sessionToken && _sessionExpiry - Date.now() > 60 * 1000) {
    return _sessionToken;
  }
  if (!_sessionInFlight) {
    _sessionInFlight = _exchangeSession().finally(() => { _sessionInFlight = null; });
  }
  return _sessionInFlight;
}

// ── LOCAL STORAGE CACHE ───────────────────────────────────────────────────
// swe_history_* has no upper bound (mergeHistoryData never evicts, see
// shared.js's ensureMatchHistory), so on a long-lived browser profile it
// can grow large enough to eat the whole localStorage quota. When that
// happens every OTHER cacheSet call in the same origin — including small,
// important ones like the Swedish roster counts (swe_players_v2) — was
// failing silently, forcing a full re-fetch on every single page load.
// If a write hits quota, clear the one cache that's actually big enough
// to cause that and retry once, so the small caches keep working even on
// a profile where history has piled up.
function cacheSet(key, data) {
  try {
    localStorage.setItem(key, JSON.stringify({ ts: Date.now(), data }));
    return;
  } catch(e) { /* quota hit — handled below */ }

  // swe_history_* only ever grows (mergeHistoryData never evicts), so once
  // the full history JSON outgrows the browser's localStorage quota, this
  // write — and every write after it, forever, since the array never gets
  // smaller — was silently dropped by the `return` below. ensureMatchHistory()
  // still marks the walk as "fresh" whether or not the persist actually
  // landed, so every later page load trusted whatever snapshot happened to
  // be the last one that fit — frozen at that size with no error and no
  // visible sign it had stopped growing (this is what produced the oddly
  // exact-looking match/page counts on the history page).
  // Fix: on quota failure, trim from the tail — matches are stored
  // newest-first — and retry with progressively smaller slices instead of
  // giving up, so the newest matches always keep getting persisted even
  // once the very oldest ones no longer fit.
  if (key.startsWith('swe_history_') && Array.isArray(data)) {
    let trimmed = data;
    for (let i = 0; i < 10 && trimmed.length > 50; i++) {
      trimmed = trimmed.slice(0, Math.floor(trimmed.length * 0.8));
      try {
        localStorage.setItem(key, JSON.stringify({ ts: Date.now(), data: trimmed }));
        return;
      } catch(_) { /* still too big, trim further */ }
    }
    return; // couldn't fit even a small slice — give up quietly
  }

  try {
    Object.keys(localStorage).filter(k => k.startsWith('swe_history_')).forEach(k => localStorage.removeItem(k));
    localStorage.setItem(key, JSON.stringify({ ts: Date.now(), data }));
  } catch(_) {}
}
function cacheGet(key, maxAgeMs) {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    const { ts, data } = JSON.parse(raw);
    if (maxAgeMs && Date.now() - ts > maxAgeMs) return null;
    return data;
  } catch(_) { return null; }
}

// ── GLOBAL FLAG: stop retrying if PandaScore is unreachable ──────────────
// Scope note: only guard calls that hit a Worker route which itself calls
// PandaScore live with no fallback (currently just /csgo/teams/{id}, via
// ensureTeamCountries). Routes that are KV-backed on the Worker side
// (/csgo/matches/past, /csgo/player-stats) already have GRID blended in
// server-side by the scheduled job, so they must not be gated by this flag.
let _pandaScoreUnavailable = false;
let _pandaScoreUnavailableUntil = 0;
const PANDA_BACKEND_COOLDOWN_MS = 60 * 1000;

function isPandaScoreUnavailable() {
  if (_pandaScoreUnavailable && Date.now() >= _pandaScoreUnavailableUntil) {
    _pandaScoreUnavailable = false;
    _pandaScoreUnavailableUntil = 0;
  }
  return _pandaScoreUnavailable;
}

function markPandaScoreUnavailable() {
  _pandaScoreUnavailable = true;
  _pandaScoreUnavailableUntil = Date.now() + PANDA_BACKEND_COOLDOWN_MS;
}

// ── PANDASCORE REST ───────────────────────────────────────────────────────
// bypassGuard: set true for Worker routes that are KV-backed and never call
// PandaScore in the visitor request path (players, teams, running/upcoming,
// history, player stats, news and the bundled live snapshot).
async function pandaFetch(path, { bypassGuard = false } = {}) {
  if (isPandaScoreUnavailable() && !bypassGuard) {
    throw new Error('PandaScore backend is in a short outage cooldown');
  }
  const session = await getSessionToken();
  let res;
  try {
    res = await fetchWithTimeout(WORKER_URL + path, { headers: { 'X-Session-Token': session } });
    if (res.status === 401) {
      const fresh = await getSessionToken(true);
      res = await fetchWithTimeout(WORKER_URL + path, { headers: { 'X-Session-Token': fresh } });
    }
  } catch (e) {
    if (!bypassGuard) markPandaScoreUnavailable();
    throw e;
  }
  // The Worker may transparently fall back to GRID. Only mark PandaScore
  // unavailable when the Worker itself cannot satisfy the request.
  if (res.status === 429 || res.status >= 500) {
    markPandaScoreUnavailable();
    throw new Error(`Data backend unavailable (HTTP ${res.status})`);
  }
  if (res.status === 401 || res.status === 403) {
    markPandaScoreUnavailable();
    throw new Error(`Data backend authorization failed (HTTP ${res.status})`);
  }
  if (!res.ok) throw Object.assign(new Error('PandaScore error'), { status: res.status });
  if (!bypassGuard) {
    _pandaScoreUnavailable = false;
    _pandaScoreUnavailableUntil = 0;
  }
  return res.json();
}

// ── GRID GRAPHQL ──────────────────────────────────────────────────────────
async function gridFetch(endpoint, query, variables = {}) {
  const session = await getSessionToken();
  const doFetch = (token) => fetchWithTimeout(WORKER_URL + endpoint, {
    method:  'POST',
    headers: { 'Content-Type': 'application/json', 'X-Session-Token': token },
    body:    JSON.stringify({ query, variables }),
  });
  let res = await doFetch(session);
  if (res.status === 401) {
    const fresh = await getSessionToken(true);
    res = await doFetch(fresh);
  }
  if (!res.ok) throw Object.assign(new Error('GRID error'), { status: res.status });
  const json = await res.json();
  if (json.errors?.length) {
    console.warn('[GRID] errors:', json.errors.map(e => e.message).join(', '));
    if (!json.data) throw new Error('GRID returned GraphQL errors without usable data');
  }
  return json.data;
}

// ── SWEDISH PLAYER DATA ───────────────────────────────────────────────────
let _sweTeamData = {};
let _swePlayers  = [];
let _sweLoaded   = false;

async function ensureSwedishData() {
  if (_sweLoaded) return;

  const CACHE_KEY = 'swe_players_v4';
  const cached = cacheGet(CACHE_KEY, 6 * 60 * 60 * 1000);
  const stale = cacheGet(CACHE_KEY) || cacheGet('swe_players_v3') || cacheGet('swe_players_v2');
  if (cached?.players?.length) {
    _sweTeamData = cached.teams || {};
    _swePlayers = cached.players || [];
    _sweLoaded = true;
    return;
  }

  let refreshedCompletely = false;
  const freshTeams = {};
  const freshPlayers = [];
  try {
    const snapshot = await pandaFetch('/csgo/players?all=1', { bypassGuard: true });
    if (!snapshot || !Array.isArray(snapshot.players)) {
      throw new Error('Bundled player endpoint returned an invalid response');
    }
    freshPlayers.push(...snapshot.players);
    freshPlayers.forEach(p => {
      const tid = p.current_team?.id;
      if (!tid) return;
      if (!freshTeams[tid]) freshTeams[tid] = { count: 0, isFull: false, isMajority: false, name: p.current_team?.name, players: [] };
      freshTeams[tid].count++;
      freshTeams[tid].players.push(p.name);
    });
    Object.values(freshTeams).forEach(d => { d.isFull = d.count >= 5; d.isMajority = d.count >= 3; });
    refreshedCompletely = snapshot.complete === true;

    if (freshPlayers.length && refreshedCompletely) {
      _sweTeamData = freshTeams;
      _swePlayers = freshPlayers;
      cacheSet(CACHE_KEY, { teams: _sweTeamData, players: _swePlayers });
    } else if (freshPlayers.length && !stale?.players?.length) {
      // Allow the current page to render during the initial scheduled bootstrap,
      // but don't mark incomplete data as a six-hour browser cache.
      _sweTeamData = freshTeams;
      _swePlayers = freshPlayers;
    }
  } catch(e) {
    console.warn('[SWE] Failed to load the bundled Swedish player snapshot:', e);
  }

  if ((!refreshedCompletely || !_swePlayers.length) && stale?.players?.length) {
    _sweTeamData = stale.teams || {};
    _swePlayers = stale.players || [];
    console.warn('[SWE] Using the last-known-good Swedish roster snapshot');
  }
  _sweLoaded = true;
}

function sweInfo(team) {
  return (team && _sweTeamData[team.id]) ? _sweTeamData[team.id] : null;
}

function hasSweTeam(match) {
  return !!(sweInfo(match.opponents?.[0]?.opponent) || sweInfo(match.opponents?.[1]?.opponent));
}

function getSwedishPlayers() {
  return _swePlayers;
}

function getSwedishTeamIds() {
  return Object.keys(_sweTeamData);
}

// ── TEAM NATIONALITY with failure cache ────────────────────────────────────
const _teamCountryCacheKey = 'swe_team_country_v2';
let _teamCountryCache = null;
const TEAM_COUNTRY_FAILURE_TTL_MS = 5 * 60 * 1000;
let _teamCountryFailures = new Map();

function _getTeamCountryCache() {
  if (_teamCountryCache) return _teamCountryCache;
  _teamCountryCache = cacheGet(_teamCountryCacheKey, 24 * 60 * 60 * 1000) || cacheGet('swe_team_country_v1', 24 * 60 * 60 * 1000) || {};
  return _teamCountryCache;
}
function _saveTeamCountryCache() {
  cacheSet(_teamCountryCacheKey, _teamCountryCache);
}

const EUROPE_CODES = new Set([
  'SE','NO','DK','FI','IS','DE','FR','GB','IE','NL','BE','LU','ES','PT','IT',
  'CH','AT','PL','CZ','SK','HU','SI','HR','BA','RS','ME','MK','AL','GR','RO',
  'BG','UA','BY','LT','LV','EE','MD','MT','CY','AD','MC','SM','VA','LI','KZ',
]);

function classifyTeamCountry(players) {
  const counts = {};
  let total = 0;
  (players || []).forEach(p => {
    const nat = p?.nationality;
    if (!nat) return;
    counts[nat] = (counts[nat] || 0) + 1;
    total++;
  });
  if (!total) return { type: 'international' };

  let best = null, bestCount = 0;
  Object.entries(counts).forEach(([code, n]) => {
    if (n > bestCount) { best = code; bestCount = n; }
  });
  if (bestCount >= 3 || bestCount / total > 0.6) {
    return { type: 'majority', code: best };
  }

  const europeCount = Object.entries(counts)
    .filter(([code]) => EUROPE_CODES.has(code))
    .reduce((sum, [, n]) => sum + n, 0);
  if (europeCount / total > 0.5) return { type: 'europe' };

  return { type: 'international' };
}

// Valve publishes separate Regional Standings for Europe, Americas, and
// Asia (Oceania rolls into Asia). A team's *home* region for rank display
// should follow the nationality of its roster — not just default to
// Europe because this site's focus is Swedish teams — so a team like
// LNZ (Brazilian) gets checked against Americas standings, not Europe's.
const AMERICAS_CODES = new Set([
  'US','CA','BR','AR','CL','PE','UY','PY','BO','EC','CO','VE',
  'MX','CR','PA','GT','HN','SV','NI','DO','PR','CU','JM','TT',
]);
const ASIA_CODES = new Set([
  'CN','JP','KR','TW','HK','MO','TH','VN','PH','ID','MY','SG',
  'IN','PK','BD','MN','AU','NZ',
]);

function regionForCountryCode(code) {
  if (!code) return null;
  if (AMERICAS_CODES.has(code)) return 'americas';
  if (ASIA_CODES.has(code)) return 'asia';
  if (EUROPE_CODES.has(code)) return 'europe';
  return null;
}

const VALVE_REGION_LABELS = { europe: 'Europe', americas: 'Americas', asia: 'Asia' };

// Resolves which Valve regional-standings list a team should be looked up
// in. Majority-Swedish rosters (the site's focus) and mixed-European
// rosters default to Europe, as before; a roster with a clear non-European
// majority nationality (e.g. Brazilian) switches to that nationality's
// region instead.
function teamValveRegion(teamId) {
  if (sweInfo({ id: teamId })?.isMajority) return 'europe';
  const info = teamCountryInfo(teamId);
  if (info?.type === 'majority' && info.code) {
    return regionForCountryCode(info.code) || 'europe';
  }
  return 'europe';
}

async function ensureTeamCountries(teamIds) {
  // This route only reads pre-fetched KV rosters; it is safe during a
  // PandaScore upstream outage and must not be gated by the upstream circuit.
  const cache = _getTeamCountryCache();
  const now = Date.now();
  const missing = [...new Set(teamIds)]
    .filter(id => id && !(id in cache) && (!_teamCountryFailures.has(id) || now >= _teamCountryFailures.get(id)));
  if (!missing.length) return cache;

  // Fetch missing rosters in one KV-backed Worker call instead of one
  // invocation per team. Visitor requests never call PandaScore/GRID.
  const MAX_BATCH = 100;
  for (let i = 0; i < missing.length; i += MAX_BATCH) {
    const batch = missing.slice(i, i + MAX_BATCH);
    try {
      const rosters = await pandaFetch(`/csgo/teams?ids=${batch.join(',')}`, { bypassGuard: true });
      if (!rosters || typeof rosters !== 'object') throw new Error('Bundled team endpoint returned an invalid response');
      batch.forEach(id => {
        const team = rosters[id];
        if (team?.players && Array.isArray(team.players)) {
          cache[id] = classifyTeamCountry(team.players);
          _teamCountryFailures.delete(id);
        } else {
          _teamCountryFailures.set(id, Date.now() + TEAM_COUNTRY_FAILURE_TTL_MS);
        }
      });
    } catch(e) {
      batch.forEach(id => _teamCountryFailures.set(id, Date.now() + TEAM_COUNTRY_FAILURE_TTL_MS));
      if (!isPandaScoreUnavailable()) console.warn('[SWE] Could not fetch bundled team rosters:', e);
    }
  }
  _saveTeamCountryCache();
  return cache;
}

function teamCountryInfo(teamId) {
  return _getTeamCountryCache()[teamId] || null;
}

function teamCountryLine(teamId) {
  const info = teamCountryInfo(teamId);
  if (!info) return '🌐 International';
  if (info.type === 'majority' && info.code) return `${countryFlag(info.code)} ${info.code.toUpperCase()}`;
  if (info.type === 'europe') return '🇪🇺 Europe';
  return '🌐 International';
}

// The trim-on-quota-failure fix (see cacheSet above) stopped history
// growth from silently freezing, but it only treats the symptom — it
// didn't explain why "All Time" kept landing on such a suspiciously round
// match/page count (1600, then 1300). The real cause: every match was
// being persisted as PandaScore's full raw payload — streams, detailed
// per-round stats, raw videogame metadata, full nested serie/league
// objects, none of which any page here actually reads — so the
// localStorage quota was being spent almost entirely on bytes nothing
// uses, and the exact match count that fit kept drifting down as new,
// slightly heavier matches got merged in. This keeps only the fields
// actually read anywhere in the site (grep for every `m.<field>` /
// `match.<field>` access if you add a new field to a page and it goes
// missing from history — it needs to be added here too), so several
// times more real match history fits in the same quota.
function compactMatchForCache(m) {
  const shrinkOpponent = (o) => o?.opponent ? {
    opponent: {
      id: o.opponent.id,
      name: o.opponent.name,
      image_url: o.opponent.image_url || null,
      location: o.opponent.location || null,
    },
  } : o;
  return {
    id: m.id,
    begin_at: m.begin_at,
    name: m.name || null,
    winner: m.winner ? { id: m.winner.id } : null,
    opponents: (m.opponents || []).map(shrinkOpponent),
    results: (m.results || []).map(r => ({ team_id: r.team_id, score: r.score })),
    games: (m.games || []).map(g => ({ winner: g.winner ? { id: g.winner.id } : null })),
    tournament: m.tournament ? { name: m.tournament.name, tier: m.tournament.tier || null, prizepool: m.tournament.prizepool || null } : null,
    league: m.league ? { name: m.league.name } : null,
    serie: m.serie ? { name: m.serie.name, full_name: m.serie.full_name } : null,
  };
}

// ── TEAM MATCH HISTORY ──────────────────────────────────────────────────────
async function ensureMatchHistory() {
  const CACHE_VERSION = 'v5';
  const HISTORY_KEY = 'swe_history_' + CACHE_VERSION;
  const HISTORY_FETCH_KEY = 'swe_history_fetched_' + CACHE_VERSION;
  const HISTORY_STALE_MS = 2 * 60 * 60 * 1000;

  await ensureSwedishData();
  const currentCache = cacheGet(HISTORY_KEY);
  const legacyCache = cacheGet('swe_history_v4') || cacheGet('swe_history_v3');
  const savedMatches = Array.isArray(currentCache) && currentCache.length
    ? currentCache
    : (Array.isArray(legacyCache) && legacyCache.length ? legacyCache : (currentCache || []));
  let matches = savedMatches.filter(m => m.begin_at && m.opponents?.length === 2);

  const lastFetch = parseInt(localStorage.getItem(HISTORY_FETCH_KEY) || '0', 10);
  const isStale = Date.now() - lastFetch > HISTORY_STALE_MS;
  if (isStale || !matches.length) {
    try {
      const snapshot = await pandaFetch('/csgo/matches/past?all=1', { bypassGuard: true });
      if (!Array.isArray(snapshot)) throw new Error('Bundled history endpoint returned a non-array response');
      const relevant = snapshot.filter(m => m.opponents?.length === 2 &&
        (sweInfo(m.opponents[0]?.opponent) || sweInfo(m.opponents[1]?.opponent)));
      if (relevant.length) {
        const byId = new Map(matches.map(m => [String(m.id), m]));
        relevant.forEach(m => byId.set(String(m.id), compactMatchForCache(m)));
        matches = [...byId.values()].sort((a, b) => new Date(b.begin_at) - new Date(a.begin_at));
        cacheSet(HISTORY_KEY, matches);
      }
      localStorage.setItem(HISTORY_FETCH_KEY, Date.now().toString());
    } catch(e) {
      console.warn('[SWE] Failed to load bundled match history; retaining the last-known-good cache:', e);
    }
  }
  return matches;
}

function buildTeamProfiles(matches, cutoff = monthsAgo(3), end = null) {
  const profiles = {};

  matches.forEach(m => {
    const t1 = m.opponents?.[0]?.opponent;
    const t2 = m.opponents?.[1]?.opponent;
    [[t1, t2], [t2, t1]].forEach(([self, opp]) => {
      if (!self?.id || !sweInfo(self)) return;
      if (!profiles[self.id]) {
        profiles[self.id] = { id: self.id, name: self.name, logo: self.image_url || null, location: self.location || null, matches: [], wins3m: 0, losses3m: 0 };
      }
      const p = profiles[self.id];
      if (self.image_url) p.logo = self.image_url;
      if (self.location && !p.location) p.location = self.location;
      const { t1Maps, t2Maps } = extractMapScore(m);
      const selfMaps = self.id === t1?.id ? t1Maps : t2Maps;
      const oppMaps  = self.id === t1?.id ? t2Maps : t1Maps;
      const won = m.winner?.id === self.id;
      p.matches.push({ oppName: opp?.name || 'TBD', selfMaps, oppMaps, won, date: m.begin_at });
      const d = new Date(m.begin_at);
      // Only count a match toward the 3-month record once it actually has
      // a recorded winner. Previously any match without one (still being
      // scored, a walkover with no `winner` object, etc.) fell into the
      // `else` branch here and was silently counted as a LOSS — that's
      // what made a team's "Past 3 Months" total not match what its own
      // "Recent Matches" list showed just above it.
      if (m.winner && d >= cutoff && (!end || d <= end)) {
        if (won) p.wins3m++; else p.losses3m++;
      }
    });
  });

  Object.values(profiles).forEach(p => p.matches.sort((a, b) => new Date(b.date) - new Date(a.date)));
  return profiles;
}

function monthsAgo(n) {
  const d = new Date();
  d.setMonth(d.getMonth() - n);
  return d;
}

// Shared period-range logic — used by any page that needs to turn a period
// key (plus optional custom bounds) into a concrete date range. Keys match
// what history.html's period tabs already used, so behavior stays consistent
// across pages.
function computePeriodRange(key, customStart, customEnd) {
  const now = new Date();
  let start;
  switch (key) {
    case 'year':  start = new Date(now.getFullYear(), 0, 1); break;
    case '9m':    start = new Date(now); start.setMonth(now.getMonth() - 9); break;
    case '6m':    start = new Date(now); start.setMonth(now.getMonth() - 6); break;
    case '3m':    start = new Date(now.getTime() - 90 * 24 * 60 * 60 * 1000); break;
    case 'month': start = new Date(now.getFullYear(), now.getMonth(), 1); break;
    case 'week':  start = new Date(now); start.setDate(now.getDate() - now.getDay()); break;
    case 'day':   start = new Date(now); start.setHours(0, 0, 0, 0); break;
    case 'custom': {
      const s = customStart ? new Date(customStart) : null;
      const e = customEnd ? new Date(customEnd) : null;
      if (e) e.setHours(23, 59, 59, 999);
      return { start: s || new Date(0), end: e };
    }
    case 'all':
    default: start = new Date(0);
  }
  return { start, end: null };
}

// Prevents a single trailing word (e.g. "Season", "C") from being stranded
// alone on the last line of wrapped metadata text — ties the final two
// words together with a non-breaking space.
//
// Context strings are usually several " · "-joined segments (league,
// stage, BO format, etc.), e.g. "ESL Pro League Season 20 · Regular Season
// · BO3". Only fixing the very end of the whole string used to leave
// "Regular Season" and "Group C" free to wrap apart from each other since
// neither sits at the true end — each segment needs its own last-two-words
// tie so a short trailing word never wraps onto a line by itself.
function noOrphan(text) {
  if (!text) return text;
  return text.split(' · ').map(segment => {
    const idx = segment.lastIndexOf(' ');
    if (idx === -1) return segment;
    return segment.slice(0, idx) + '&nbsp;' + segment.slice(idx + 1);
  }).join(' · ');
}

function rankTeamProfiles(profiles) {
  const list = Object.values(profiles);
  list.sort((a, b) => {
    const diffA = a.wins3m - a.losses3m, diffB = b.wins3m - b.losses3m;
    if (diffB !== diffA) return diffB - diffA;
    if (b.wins3m !== a.wins3m) return b.wins3m - a.wins3m;
    const infoA = sweInfo({ id: a.id }), infoB = sweInfo({ id: b.id });
    const fullA = infoA?.isFull ? 1 : 0, fullB = infoB?.isFull ? 1 : 0;
    if (fullB !== fullA) return fullB - fullA;
    return (a.name || '').localeCompare(b.name || '');
  });
  list.forEach((p, i) => { p.rank = i + 1; });
  return list;
}

// ── PLAYER GAME STATS ──────────────────────────────────────────────────────
function playerStatCacheIdentity(row) {
  const player = row?.player_id != null
    ? `id:${row.player_id}`
    : (row?.player_name ? `name:${normPlayerNameFE(row.player_name)}` : '');
  if (!player) return null;
  const game = row?.game_id ?? row?.match_id ?? null;
  if (game != null) return `${game}|${player}`;
  return [player, row?.date || '', row?.map || '', row?.team_id ?? ''].join('|');
}

function mergePlayerStatRows(existing, incoming) {
  const keyed = new Map();
  const unkeyed = [];
  for (const row of [...(existing || []), ...(incoming || [])]) {
    const key = playerStatCacheIdentity(row);
    if (key) keyed.set(key, row);
    else unkeyed.push(row);
  }
  return [...unkeyed, ...keyed.values()];
}

async function ensurePlayerGameStats() {
  const CACHE_VERSION = 'v14';
  const STATS_KEY = 'swe_player_stats_' + CACHE_VERSION;
  const STATS_FETCH_KEY = 'swe_player_stats_fetched_' + CACHE_VERSION;
  const STATS_STALE_MS = 2 * 60 * 60 * 1000;
  const EMPTY_RETRY_MS = 60 * 1000;

  const currentRows = cacheGet(STATS_KEY);
  let rows = Array.isArray(currentRows) ? currentRows : [];

  // An empty array is truthy in JavaScript. Do not let an empty newer cache
  // hide an older, populated snapshot: use the first valid non-empty cache.
  const staleRows = rows.length ? rows : [
    cacheGet('swe_player_stats_v13'),
    cacheGet('swe_player_stats_v12'),
    cacheGet('swe_player_stats_v11'),
    cacheGet('swe_player_stats_v10'),
    cacheGet('swe_player_stats_v9'),
    cacheGet('swe_player_stats_v8'),
    cacheGet('swe_player_stats_v7'),
    cacheGet('swe_player_stats_v6'),
    cacheGet('swe_player_stats_v5'),
    cacheGet('swe_player_stats_v4'),
    cacheGet('swe_player_stats_v3'),
    cacheGet('swe_player_stats_v2'),
    cacheGet('swe_player_stats_v1'),
  ].find(candidate => Array.isArray(candidate) && candidate.length > 0) || [];

  if (!rows.length && staleRows.length) rows = staleRows;

  const lastFetch = parseInt(localStorage.getItem(STATS_FETCH_KEY) || '0', 10);
  const retryWindow = rows.length ? STATS_STALE_MS : EMPTY_RETRY_MS;
  const isStale = !lastFetch || Date.now() - lastFetch > retryWindow;
  if (isStale) {
    try {
      const fetched = await pandaFetch('/csgo/player-stats?all=1', { bypassGuard: true });
      if (!Array.isArray(fetched)) throw new Error('Bundled player-stat endpoint returned a non-array response');
      if (fetched.length) {
        // Merge with the last-known-good data instead of replacing it with a
        // partial newly published window. Fresh rows win on identical game/player keys.
        rows = mergePlayerStatRows(staleRows, fetched);
        cacheSet(STATS_KEY, rows);
      } else {
        rows = staleRows;
        console.warn('[SWE] Player-stat endpoint returned an empty snapshot; retaining cached rows');
      }
      localStorage.setItem(STATS_FETCH_KEY, Date.now().toString());
    } catch(e) {
      console.warn('[SWE] Failed to load bundled player stats; retaining last-known-good data:', e);
      rows = staleRows;
      // Back off briefly when the source is empty/unavailable instead of
      // issuing a new request on every page render.
      localStorage.setItem(STATS_FETCH_KEY, Date.now().toString());
    }
  }
  return Array.isArray(rows) ? rows : [];
}

// ── FRAGBITE NEWS ─────────────────────────────────────────────────────────
async function ensureFragbiteNews() {
  // Not gated on _pandaScoreUnavailable: the Worker's /news route only
  // talks to Fragbite's RSS feed, it has nothing to do with PandaScore.
  const NEWS_KEY       = 'swe_fragbite_news_v1';
  const NEWS_FETCH_KEY = 'swe_fragbite_news_fetched_v1';
  const NEWS_STALE_MS  = 15 * 60 * 1000; // matches the Worker's own KV TTL

  let items = cacheGet(NEWS_KEY) || [];
  const lastFetch = parseInt(localStorage.getItem(NEWS_FETCH_KEY) || '0', 10);
  const isStale = Date.now() - lastFetch > NEWS_STALE_MS;

  if (isStale || !items.length) {
    try {
      const fetched = await pandaFetch('/news', { bypassGuard: true });
      if (Array.isArray(fetched) && fetched.length) {
        items = fetched;
        cacheSet(NEWS_KEY, items);
      }
      localStorage.setItem(NEWS_FETCH_KEY, Date.now().toString());
    } catch(e) {
      console.warn('[SWE] Failed to load Fragbite news:', e);
    }
  }
  return items;
}

function timeAgo(dateStr) {
  const diffMs = Date.now() - new Date(dateStr).getTime();
  if (isNaN(diffMs)) return '';
  const mins = Math.floor(diffMs / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

function hasUsablePlayerStatRow(row) {
  // A usable CS2 map row must report both core counters. A missing field is
  // not a zero: partial/empty provider payloads must not qualify a player.
  if (row?.kills == null || row?.deaths == null) return false;
  const kills = Number(row.kills);
  const deaths = Number(row.deaths);
  return Number.isFinite(kills) && Number.isFinite(deaths) &&
    kills >= 0 && deaths >= 0 && (kills > 0 || deaths > 0);
}

function buildPlayerStatProfiles(rows, cutoff, players = [], end = null) {
  // IDs from PandaScore and GRID are not guaranteed to be the same. Keep a
  // strict current-roster ID map, then fall back to an unambiguous player
  // nickname/full-name match when the stats-provider ID is unknown.
  const currentIds = new Map();
  const nameToId = new Map();
  const ambiguousNames = new Set();
  const addPlayerAlias = (alias, id) => {
    const key = normPlayerNameFE(alias);
    if (!key || id == null || ambiguousNames.has(key)) return;
    if (nameToId.has(key) && String(nameToId.get(key)) !== String(id)) {
      nameToId.delete(key);
      ambiguousNames.add(key);
      return;
    }
    nameToId.set(key, id);
  };

  (players || []).forEach(p => {
    if (p?.id == null) return;
    currentIds.set(String(p.id), p.id);
    [p.name, p.nickname, p.slug, p.full_name, ...(Array.isArray(p.aliases) ? p.aliases : [])]
      .forEach(alias => addPlayerAlias(alias, p.id));
  });

  const agg = {};
  (rows || []).forEach(r => {
    if (!hasUsablePlayerStatRow(r)) return;

    // When a period is selected, undated or invalid rows cannot be assigned
    // safely to that period, so exclude them instead of leaking old stats in.
    if (cutoff) {
      const rowTime = r.date ? Date.parse(r.date) : NaN;
      if (!Number.isFinite(rowTime) || rowTime < cutoff.getTime()) return;
      if (end && rowTime > end.getTime()) return;
    }

    const providerId = r.player_id == null ? null : currentIds.get(String(r.player_id));
    const nameId = r.player_name ? nameToId.get(normPlayerNameFE(r.player_name)) : null;
    // GRID and PandaScore IDs can differ, and a foreign provider ID can
    // numerically collide with a current Swedish roster ID. A unique current
    // roster nickname/full-name match is therefore more trustworthy.
    const pid = nameId ?? providerId;
    if (pid == null) return;

    if (!agg[pid]) agg[pid] = {
      kills: 0, deaths: 0, adrSum: 0, adrCount: 0, maps: 0,
      headshots: 0, multikills: 0, firstKills: 0,
    };
    const a = agg[pid];
    a.kills += Number(r.kills) || 0;
    a.deaths += Number(r.deaths) || 0;
    if (r.adr != null && Number.isFinite(Number(r.adr)) && Number(r.adr) > 0) {
      a.adrSum += Number(r.adr);
      a.adrCount++;
    }
    a.maps++;
    a.headshots += Number(r.headshots) || 0;
    if (r.multikills?.length) a.multikills += r.multikills.reduce((sum, m) => sum + (Number(m.count) || 0), 0);
    if (r.first_kill) a.firstKills++;
  });

  const profiles = {};
  Object.entries(agg).forEach(([pid, a]) => {
    profiles[pid] = {
      kd_ratio: a.kills / Math.max(a.deaths, 1),
      adr: a.adrCount ? Math.round(a.adrSum / a.adrCount) : null,
      adr_exact: a.adrCount ? a.adrSum / a.adrCount : null,
      adr_maps: a.adrCount,
      maps_played: a.maps,
      kills: a.kills,
      deaths: a.deaths,
      hs_pct: a.kills ? Math.round((a.headshots / a.kills) * 100) : null,
      multikills: a.multikills || null,
      first_kills: a.firstKills || null,
    };
  });
  return profiles;
}

function normPlayerNameFE(name) {
  return String(name || '').normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().replace(/[^a-z0-9]/g, '');
}

// ── PLAYER LEADERBOARD RATING ────────────────────────────────────────────
// Team tier is the primary ranking group (derived from Valve global ranks).
// Within each tier, individual performance is scored 60% K/D + 40% ADR.
// Scores are pulled toward a neutral baseline for small samples rather than
// multiplying the entire score by map count. Three maps are required to rank.
const PLAYER_RATING_MIN_MAPS = 3;
const PLAYER_RATING_PRIOR_MAPS = 5;
const PLAYER_RATING_BASELINE_KD = 1.0;
const PLAYER_RATING_BASELINE_ADR = 80;
const PLAYER_RATING_KD_WEIGHT = 0.6;
const PLAYER_RATING_ADR_WEIGHT = 0.4;
const PLAYER_RATING_KD_CAP = 1.7;

// ── MAJOR-BASED PLAYER TIERS ────────────────────────────────────────────
// Each tier contains as many regional VRS teams as that region currently
// receives invites to the next Major. Update ONLY regionSlots when the next
// Major's allocation is confirmed. Valve's regional standings/ranks continue
// to refresh from the live/ files independently.
//
// FiReMAJOR Buenos Aires 2027: Europe 20, Americas 8, Asia 4 (32 total).
// These are SweCS2 groupings based on Major invites, not official Valve tiers.
const PLAYER_TIER_MAJOR_CONFIG = Object.freeze({
  major: 'FiReMAJOR Buenos Aires 2027',
  regionSlots: Object.freeze({
    europe: 20,
    americas: 8,
    asia: 4,
  }),
});

// Returns 1 for the current Major's invite positions, 2 for the next equal
// block of teams, etc. Example: EU rank 36 / 20 slots = Tier 2.
function playerTeamTierFromRank(rank, region, majorConfig = PLAYER_TIER_MAJOR_CONFIG) {
  const numericRank = Number(rank);
  const slots = Number(majorConfig?.regionSlots?.[region]);
  if (!Number.isInteger(numericRank) || numericRank < 1) return null;
  if (!Number.isInteger(slots) || slots < 1) return null;
  return Math.floor((numericRank - 1) / slots) + 1;
}

// Build team-id -> { tier, rank, region, majorSlots } using each team's
// OWN regional VRS list. Global rank is deliberately not used for tiering:
// Major invites are allocated by region, so the region-specific rank is the
// rank that determines the team's competition group.
function buildPlayerTeamTierMap(teamList, regionalStandings, majorConfig = PLAYER_TIER_MAJOR_CONFIG) {
  const map = {};
  (teamList || []).forEach(team => {
    if (!team?.id || map[team.id] !== undefined) return;
    const region = teamValveRegion(team.id);
    const list = Array.isArray(regionalStandings?.[region]) ? regionalStandings[region] : [];
    const rank = findValveRank(list, team.name)?.rank ?? null;
    const slots = Number(majorConfig?.regionSlots?.[region]) || null;
    const tier = playerTeamTierFromRank(rank, region, majorConfig);
    map[team.id] = { tier, rank, region, majorSlots: slots };
  });
  return map;
}

function playerRating(stat) {
  const maps = Math.max(0, Number(stat?.maps_played) || 0);
  if (!stat || maps < PLAYER_RATING_MIN_MAPS) return null;

  // Cap extreme ratios so a tiny/zero-death sample or bad source row cannot
  // dominate the leaderboard. This cap affects rating only, not displayed K/D. The five-map prior stabilizes both metrics.
  const rawKd = Math.max(0, Number(stat.kd_ratio) || 0);
  const kd = Math.min(rawKd, PLAYER_RATING_KD_CAP);
  const adjustedKd = (
    kd * maps + PLAYER_RATING_BASELINE_KD * PLAYER_RATING_PRIOR_MAPS
  ) / (maps + PLAYER_RATING_PRIOR_MAPS);

  const adrMaps = Math.max(0, Number(stat.adr_maps) || 0);
  const rawAdr = stat.adr_exact != null
    ? Number(stat.adr_exact)
    : (stat.adr != null ? Number(stat.adr) : PLAYER_RATING_BASELINE_ADR);
  const safeAdr = Number.isFinite(rawAdr) ? Math.max(0, rawAdr) : PLAYER_RATING_BASELINE_ADR;
  const adjustedAdr = (
    safeAdr * adrMaps + PLAYER_RATING_BASELINE_ADR * PLAYER_RATING_PRIOR_MAPS
  ) / (adrMaps + PLAYER_RATING_PRIOR_MAPS);

  // 100 is a neutral baseline (1.0 K/D and 80 ADR). Higher is better.
  return 100 * (
    PLAYER_RATING_KD_WEIGHT * adjustedKd +
    PLAYER_RATING_ADR_WEIGHT * (adjustedAdr / PLAYER_RATING_BASELINE_ADR)
  );
}

function rankPlayersByRating(players, statMap, teamTierMap = {}) {
  const teamTier = player => {
    if (!player?.current_team) return Number.MAX_SAFE_INTEGER;
    const mapped = teamTierMap?.[player.current_team.id];
    const tier = typeof mapped === 'number' ? mapped : mapped?.tier;
    return Number.isInteger(tier) && tier >= 1 ? tier : Number.MAX_SAFE_INTEGER;
  };

  return (players || []).slice().sort((a, b) => {
    const sa = statMap?.[a.id];
    const sb = statMap?.[b.id];
    const ra = playerRating(sa);
    const rb = playerRating(sb);

    // Only qualified players receive official ranks. Team tier is the
    // primary grouping: Tier 1 always precedes Tier 2, and so on. Within
    // each regional Major-sized tier, current-period player performance
    // decides the order. Teams without a current regional VRS rank sort last.
    if (ra == null && rb != null) return 1;
    if (rb == null && ra != null) return -1;

    const tierA = teamTier(a), tierB = teamTier(b);
    if (tierA !== tierB) return tierA - tierB;
    if (ra != null && rb != null && Math.abs(rb - ra) > 0.0001) return rb - ra;

    const mapsA = Number(sa?.maps_played) || 0;
    const mapsB = Number(sb?.maps_played) || 0;
    if (mapsA !== mapsB) return mapsB - mapsA;

    const kdA = Number(sa?.kd_ratio) || 0;
    const kdB = Number(sb?.kd_ratio) || 0;
    if (kdA !== kdB) return kdB - kdA;

    const adrA = Number(sa?.adr) || 0;
    const adrB = Number(sb?.adr) || 0;
    if (adrA !== adrB) return adrB - adrA;
    return (a.name || '').localeCompare(b.name || '');
  });
}

// ── GRID QUERIES ──────────────────────────────────────────────────────────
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

// ── TEAM NAME MATCHING ────────────────────────────────────────────────────
function normName(name) {
  return (name || '').toLowerCase().replace(/esports?|gaming|team\s|\.|\s/g, '').trim();
}

function findGridSeries(t1Name, t2Name, gridSeriesList) {
  const n1 = normName(t1Name), n2 = normName(t2Name);
  return gridSeriesList.find(s => {
    const gn = s.teams?.map(t => normName(t.baseInfo?.name)) || [];
    return gn.some(n => n === n1 || n.includes(n1) || n1.includes(n)) &&
           gn.some(n => n === n2 || n.includes(n2) || n2.includes(n));
  }) || null;
}

// ── SCORE HELPERS ─────────────────────────────────────────────────────────
function extractMapScore(match) {
  const t1 = match.opponents?.[0]?.opponent;
  const t2 = match.opponents?.[1]?.opponent;
  let t1Maps = 0, t2Maps = 0;
  if (match.results?.length) {
    match.results.forEach(r => {
      if (r.team_id === t1?.id)      t1Maps = r.score;
      else if (r.team_id === t2?.id) t2Maps = r.score;
    });
  }
  if (t1Maps === 0 && t2Maps === 0 && match.games?.length) {
    match.games.forEach(g => {
      if (!g.winner) return;
      if (g.winner.id === t1?.id) t1Maps++;
      else if (g.winner.id === t2?.id) t2Maps++;
    });
  }
  return { t1Maps, t2Maps };
}

function extractRoundScore(game, t1Id, t2Id) {
  let r1 = 0, r2 = 0;
  if (game.teams?.length) {
    game.teams.forEach(t => {
      const tid   = t.team?.id ?? t.team_id ?? t.id;
      const score = t.score ?? t.team_score ?? 0;
      if (tid === t1Id)      r1 = Math.max(r1, score);
      else if (tid === t2Id) r2 = Math.max(r2, score);
    });
  }
  if (game.results?.length) {
    game.results.forEach(r => {
      const tid   = r.team_id ?? r.team?.id;
      const score = r.score ?? 0;
      if (tid === t1Id)      r1 = Math.max(r1, score);
      else if (tid === t2Id) r2 = Math.max(r2, score);
    });
  }
  return { r1, r2 };
}

function extractPicksInOrder(match) {
  const picks = (match.pick_bans || [])
    .filter(pb => pb.is_pick)
    .sort((a, b) => (a.sequence_number ?? 0) - (b.sequence_number ?? 0));
  return picks.map(pb => ({
    teamId:   pb.team?.id   ?? null,
    teamName: pb.team?.name ?? null,
  }));
}

// ── UI HELPERS ────────────────────────────────────────────────────────────
// Curated HLTV playerbodyshots for prominent Swedish CS2 players.
// Match by normalized nickname or full name. PandaScore and GRID remain fallbacks.
const PLAYER_PORTRAIT_OVERRIDES = Object.freeze({
  // Current Johnny Speeds players — profile portraits checked against HLTV on 18 Dec 2026.
  draken: 'https://img-cdn.hltv.org/playerbodyshot/_S-72igMqDV-6H3j_dfPzS.png?ixlib=java-2.1.0&s=e5c297a51d7fb60dd1aa4b1cb2ee427a&w=400',
  williamsundin: 'https://img-cdn.hltv.org/playerbodyshot/_S-72igMqDV-6H3j_dfPzS.png?ixlib=java-2.1.0&s=e5c297a51d7fb60dd1aa4b1cb2ee427a&w=400',
  hampus: 'https://img-cdn.hltv.org/playerbodyshot/_nuQxcg0WwiZ0cEw1yiNaJ.png?ixlib=java-2.1.0&s=e8d6c0bf29f1a901f90d109da0729f08&w=400',
  hampusposer: 'https://img-cdn.hltv.org/playerbodyshot/_nuQxcg0WwiZ0cEw1yiNaJ.png?ixlib=java-2.1.0&s=e8d6c0bf29f1a901f90d109da0729f08&w=400',
  svedjehed: 'https://img-cdn.hltv.org/playerbodyshot/D2Biig9V8kePsO1ht3xXMM.png?ixlib=java-2.1.0&s=0b0bca439ab3563acbfe6c0c50d096f8&w=400',
  leosvedjehed: 'https://img-cdn.hltv.org/playerbodyshot/D2Biig9V8kePsO1ht3xXMM.png?ixlib=java-2.1.0&s=0b0bca439ab3563acbfe6c0c50d096f8&w=400',
  bsover: 'https://img-cdn.hltv.org/playerbodyshot/_uveHDiMMPAtsKrFEKHc-B.png?ixlib=java-2.1.0&s=bdcb31405a65dc4098f0979fe9f84d64&w=400',
  oliwerekback: 'https://img-cdn.hltv.org/playerbodyshot/_uveHDiMMPAtsKrFEKHc-B.png?ixlib=java-2.1.0&s=bdcb31405a65dc4098f0979fe9f84d64&w=400',

  // Linus "nilo" Bergman — https://www.hltv.org/player/20119/nilo
  nilo: 'https://img-cdn.hltv.org/playerbodyshot/IGWheqS79gX17ME_wXcJQ9.png?ixlib=java-2.1.0&s=04f42493d6ed3f763818041063904c8d&w=400',
  linusbergman: 'https://img-cdn.hltv.org/playerbodyshot/IGWheqS79gX17ME_wXcJQ9.png?ixlib=java-2.1.0&s=04f42493d6ed3f763818041063904c8d&w=400',

  // Ludvig "Brollan" Brolin — https://www.hltv.org/player/13666/brollan
  brollan: 'https://img-cdn.hltv.org/playerbodyshot/WIDGe91cOgns-TZk1NbVPj.png?ixlib=java-2.1.0&s=3681a54df9b8a9121e92c2db9e66dde8&w=400',
  ludvigbrolin: 'https://img-cdn.hltv.org/playerbodyshot/WIDGe91cOgns-TZk1NbVPj.png?ixlib=java-2.1.0&s=3681a54df9b8a9121e92c2db9e66dde8&w=400',

  // Linus "LNZ" Holtäng — https://www.hltv.org/player/19310/lnz
  lnz: 'https://img-cdn.hltv.org/playerbodyshot/TCLjLd7ECpqwXpRMSXgn0Y.png?ixlib=java-2.1.0&s=fb61e86abbb773b8734ccf13cfbac31e&w=400',
  linusholtang: 'https://img-cdn.hltv.org/playerbodyshot/TCLjLd7ECpqwXpRMSXgn0Y.png?ixlib=java-2.1.0&s=fb61e86abbb773b8734ccf13cfbac31e&w=400',

  // Fredrik "REZ" Sterner — https://www.hltv.org/player/9278/rez
  rez: 'https://img-cdn.hltv.org/playerbodyshot/ZtKT_itHAZh67CQ_7H9BQa.png?ixlib=java-2.1.0&s=c18492948d9a6fe0b62a2f25af6b36c8&w=400',
  fredriksterner: 'https://img-cdn.hltv.org/playerbodyshot/ZtKT_itHAZh67CQ_7H9BQa.png?ixlib=java-2.1.0&s=c18492948d9a6fe0b62a2f25af6b36c8&w=400',

  // Love "phzy" Smidebrant — https://www.hltv.org/player/16726/phzy
  phzy: 'https://img-cdn.hltv.org/playerbodyshot/5nOzaTt-TUzlshK2dSlRb6.png?ixlib=java-2.1.0&s=a13dc4060c581443c915ac52476767e4&w=400',
  lovesmidebrant: 'https://img-cdn.hltv.org/playerbodyshot/5nOzaTt-TUzlshK2dSlRb6.png?ixlib=java-2.1.0&s=a13dc4060c581443c915ac52476767e4&w=400',

  // Adam "adamb" Ångström — https://www.hltv.org/player/20878/adamb
  adamb: 'https://img-cdn.hltv.org/playerbodyshot/apYHuinLGJPCmFFR-dszjj.png?ixlib=java-2.1.0&s=5be5ab5950ed3ffc143064385110c2e9&w=400',
  adamangstrom: 'https://img-cdn.hltv.org/playerbodyshot/apYHuinLGJPCmFFR-dszjj.png?ixlib=java-2.1.0&s=5be5ab5950ed3ffc143064385110c2e9&w=400',

  // Simon "yxngstxr" Boije — https://www.hltv.org/player/22047/yxngstxr
  yxngstxr: 'https://img-cdn.hltv.org/playerbodyshot/a7t_p3tlEAmX9CYjbv4i0N.png?ixlib=java-2.1.0&s=9f6dd52dcdb6489d07ea3e6a89be56c5&w=400',
  simonboije: 'https://img-cdn.hltv.org/playerbodyshot/a7t_p3tlEAmX9CYjbv4i0N.png?ixlib=java-2.1.0&s=9f6dd52dcdb6489d07ea3e6a89be56c5&w=400',

  // Tim "susp" Ångström — https://www.hltv.org/player/21163/susp
  susp: 'https://img-cdn.hltv.org/playerbodyshot/2hF2YRfPBjvq0ozn1Y_hM8.png?ixlib=java-2.1.0&s=37a712e098c0a07ae269343823e6b4a9&w=400',
  timangstrom: 'https://img-cdn.hltv.org/playerbodyshot/2hF2YRfPBjvq0ozn1Y_hM8.png?ixlib=java-2.1.0&s=37a712e098c0a07ae269343823e6b4a9&w=400',

  // Alex "poiii" Nyholm Sundgren — https://www.hltv.org/player/23397/poiii
  poiii: 'https://img-cdn.hltv.org/playerbodyshot/XPEN_4R2umWEMRPqJoIlCY.png?ixlib=java-2.1.0&s=723848b52f46055a428adc53e40f3a8a&w=400',
  alexnyholmsundgren: 'https://img-cdn.hltv.org/playerbodyshot/XPEN_4R2umWEMRPqJoIlCY.png?ixlib=java-2.1.0&s=723848b52f46055a428adc53e40f3a8a&w=400',

  // Freddy "KRIMZ" Johansson — https://www.hltv.org/player/7528/KRIMZ
  krimz: 'https://img-cdn.hltv.org/playerbodyshot/jWDjmCaNmW5nB_c_roM620.png?ixlib=java-2.1.0&s=1cd92987ba6b3f6ecf423f02693e5d27&w=400',
  freddyjohansson: 'https://img-cdn.hltv.org/playerbodyshot/jWDjmCaNmW5nB_c_roM620.png?ixlib=java-2.1.0&s=1cd92987ba6b3f6ecf423f02693e5d27&w=400',

  // Jesper "JW" Wecksell — https://www.hltv.org/player/3849/JW
  jw: 'https://img-cdn.hltv.org/playerbodyshot/Y73OGg_2QYo95pJ35Bz6Np.png?ixlib=java-2.1.0&s=d17d321a4426dd7847f2283f6a9b8bef&w=400',
  jesperwecksell: 'https://img-cdn.hltv.org/playerbodyshot/Y73OGg_2QYo95pJ35Bz6Np.png?ixlib=java-2.1.0&s=d17d321a4426dd7847f2283f6a9b8bef&w=400',

  // Kalle "Ro1f" Johansson — https://www.hltv.org/player/21012/ro1f
  ro1f: 'https://img-cdn.hltv.org/playerbodyshot/of7tDOeeasysmzuXyHu2h5.png?ixlib=java-2.1.0&s=8a79cd2a2f81cac4bfd196dcc69506af&w=400',
  kallejohansson: 'https://img-cdn.hltv.org/playerbodyshot/of7tDOeeasysmzuXyHu2h5.png?ixlib=java-2.1.0&s=8a79cd2a2f81cac4bfd196dcc69506af&w=400',

  // Max "maxster" Jansson — https://www.hltv.org/player/20879/maxster
  maxster: 'https://img-cdn.hltv.org/playerbodyshot/0pYNC4tmfsnk_C6pcmNYqe.png?ixlib=java-2.1.0&s=84dbe3b955507a59972fc74d0370c95a&w=400',
  maxjansson: 'https://img-cdn.hltv.org/playerbodyshot/0pYNC4tmfsnk_C6pcmNYqe.png?ixlib=java-2.1.0&s=84dbe3b955507a59972fc74d0370c95a&w=400',

  // Sebastian "dex" Samuelsson — https://www.hltv.org/player/22914/dex
  dex: 'https://img-cdn.hltv.org/playerbodyshot/McoXIxd73nIaNt2b3eZ7IP.png?ixlib=java-2.1.0&s=026aa2061d389a4302dace16df144f91&w=400',
  sebastiansamuelsson: 'https://img-cdn.hltv.org/playerbodyshot/McoXIxd73nIaNt2b3eZ7IP.png?ixlib=java-2.1.0&s=026aa2061d389a4302dace16df144f91&w=400',

  // Simon "twist" Eliasson — https://www.hltv.org/player/7443/twist
  twist: 'https://img-cdn.hltv.org/playerbodyshot/Gmi3WpY8Prtjr0VwHPX38j.png?ixlib=java-2.1.0&s=e935d6ad8e6935a69cd2b4481abd5766&w=400',
  simoneliasson: 'https://img-cdn.hltv.org/playerbodyshot/Gmi3WpY8Prtjr0VwHPX38j.png?ixlib=java-2.1.0&s=e935d6ad8e6935a69cd2b4481abd5766&w=400',

  // Jacob "jocab" Nerheden — https://www.hltv.org/player/22759/jocab
  jocab: 'https://img-cdn.hltv.org/playerbodyshot/hxeNF5dapqds2QQP4Pc29I.png?ixlib=java-2.1.0&s=fe09b1baf2a0d42203711c6bae5fd56b&w=400',
  jacobnerheden: 'https://img-cdn.hltv.org/playerbodyshot/hxeNF5dapqds2QQP4Pc29I.png?ixlib=java-2.1.0&s=fe09b1baf2a0d42203711c6bae5fd56b&w=400',

  // Arvid "avid" Åberg — https://www.hltv.org/player/22860/avid
  avid: 'https://img-cdn.hltv.org/playerbodyshot/smBKSvEyZEjd37_THj9y3u.png?ixlib=java-2.1.0&s=aa4f957e17f271883af4abc2d1731d22&w=400',
  arvidaberg: 'https://img-cdn.hltv.org/playerbodyshot/smBKSvEyZEjd37_THj9y3u.png?ixlib=java-2.1.0&s=aa4f957e17f271883af4abc2d1731d22&w=400',

  // Markus "upE" Johansson — https://www.hltv.org/player/22760/upe
  upe: 'https://img-cdn.hltv.org/playerbodyshot/ZAScn5Mg-5ogbBCvS1YTHo.png?ixlib=java-2.1.0&s=1f43ea509e822f132bc9db3d53366283&w=400',
  markusjohansson: 'https://img-cdn.hltv.org/playerbodyshot/ZAScn5Mg-5ogbBCvS1YTHo.png?ixlib=java-2.1.0&s=1f43ea509e822f132bc9db3d53366283&w=400',

  // Sean "eraa" Knutsson — https://www.hltv.org/player/16487/eraa
  eraa: 'https://img-cdn.hltv.org/playerbodyshot/2_BMo6Ncl8e6nTglGm1mrv.png?ixlib=java-2.1.0&s=f7d693f759f16a40316c6dc802887ac6&w=400',
  seanknutsson: 'https://img-cdn.hltv.org/playerbodyshot/2_BMo6Ncl8e6nTglGm1mrv.png?ixlib=java-2.1.0&s=f7d693f759f16a40316c6dc802887ac6&w=400',

  // Jonatan "bobeksde" Persson — https://www.hltv.org/player/21159/bobeksde
  bobeksde: 'https://img-cdn.hltv.org/playerbodyshot/TmNjQZbNw2OM-xSJZf-anL.png?ixlib=java-2.1.0&s=f969915e19328bae8a688c48991e3bd3&w=400',
  jonatanpersson: 'https://img-cdn.hltv.org/playerbodyshot/TmNjQZbNw2OM-xSJZf-anL.png?ixlib=java-2.1.0&s=f969915e19328bae8a688c48991e3bd3&w=400',

  // Liam "MaiL09" Tügel — https://www.hltv.org/player/24083/mail09
  mail09: 'https://img-cdn.hltv.org/playerbodyshot/sg5RDMQoGuO9Ssrea2JZ5h.png?ixlib=java-2.1.0&s=84e5538db12edaa5cb19f8a66ae054d2&w=400',
  liamtugel: 'https://img-cdn.hltv.org/playerbodyshot/sg5RDMQoGuO9Ssrea2JZ5h.png?ixlib=java-2.1.0&s=84e5538db12edaa5cb19f8a66ae054d2&w=400',

  // Olle "spooke" Grundström — https://www.hltv.org/player/19064/spooke
  spooke: 'https://img-cdn.hltv.org/playerbodyshot/bLUw6UFUfVdVHr4tkkpEI0.png?ixlib=java-2.1.0&s=0061241e99aae7b647f79a8f8e50bb37&w=400',
  ollegrundstrom: 'https://img-cdn.hltv.org/playerbodyshot/bLUw6UFUfVdVHr4tkkpEI0.png?ixlib=java-2.1.0&s=0061241e99aae7b647f79a8f8e50bb37&w=400',

  // Ludvig "HEAP" Alonso — https://www.hltv.org/player/16029/HEAP
  heap: 'https://img-cdn.hltv.org/playerbodyshot/JYObqTkz7QLGo_N6Xhb4lk.png?ixlib=java-2.1.0&s=95d776802dcd46b8ddb695d320940fff&w=400',
  ludvigalonso: 'https://img-cdn.hltv.org/playerbodyshot/JYObqTkz7QLGo_N6Xhb4lk.png?ixlib=java-2.1.0&s=95d776802dcd46b8ddb695d320940fff&w=400',

  // Tim "nawwk" Jonasson — https://www.hltv.org/player/13670/nawwk
  nawwk: 'https://img-cdn.hltv.org/playerbodyshot/JljVqs66G46cnn9ZaYoQ32.png?ixlib=java-2.1.0&s=6871573cfa4d6419faa470da311fb77a&w=400',
  timjonasson: 'https://img-cdn.hltv.org/playerbodyshot/JljVqs66G46cnn9ZaYoQ32.png?ixlib=java-2.1.0&s=6871573cfa4d6419faa470da311fb77a&w=400',

  // Erik "ztr" Gustafsson — https://www.hltv.org/player/16486/ztr
  ztr: 'https://img-cdn.hltv.org/playerbodyshot/60VoKugbXkfivdf1E2evhb.png?ixlib=java-2.1.0&s=f923d05431ba9445a9563db149ac02df&w=400',
  erikgustafsson: 'https://img-cdn.hltv.org/playerbodyshot/60VoKugbXkfivdf1E2evhb.png?ixlib=java-2.1.0&s=f923d05431ba9445a9563db149ac02df&w=400',

  // Casper "SHiNE" Wennerberg — https://www.hltv.org/player/19065/shine
  shine: 'https://img-cdn.hltv.org/playerbodyshot/z79UW3_FuH0wn3ap7Uc0JC.png?ixlib=java-2.1.0&s=31859d4b5d53c1eef2d0bd8251caa24c&w=400',
  casperwennerberg: 'https://img-cdn.hltv.org/playerbodyshot/z79UW3_FuH0wn3ap7Uc0JC.png?ixlib=java-2.1.0&s=31859d4b5d53c1eef2d0bd8251caa24c&w=400',

  // Leo "Wonder" Wänlund — https://www.hltv.org/player/23696/wonder
  wonder: 'https://img-cdn.hltv.org/playerbodyshot/0yP_iSmoJ_Er87yH9CW35y.png?ixlib=java-2.1.0&s=6bd79c234e9a496932a5a0b991966207&w=400',
  leowanlund: 'https://img-cdn.hltv.org/playerbodyshot/0yP_iSmoJ_Er87yH9CW35y.png?ixlib=java-2.1.0&s=6bd79c234e9a496932a5a0b991966207&w=400',
});

// Player portraits use PandaScore first and a scheduled GRID fallback.
// If neither source has a photo (or both image URLs fail), show the player's
// full in-game name rather than reducing it to initials.
function playerPortrait(player, imageClass = 'w-full h-full object-contain') {
  const name = String(player?.name || player?.nickname || player?.full_name || '?').trim() || '?';
  const escapeAttr = value => String(value || '').replace(/[&<>"']/g, ch => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[ch]);
  const safeUrl = value => {
    if (typeof value !== 'string' || !value) return '';
    try {
      const url = new URL(value);
      return url.protocol === 'https:' ? url.href : '';
    } catch (_) { return ''; }
  };
  const portraitKey = value => String(value || '').normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const aliases = [player?.name, player?.nickname, player?.slug, player?.full_name]
    .map(portraitKey).filter(Boolean);
  const curated = safeUrl(aliases.map(key => PLAYER_PORTRAIT_OVERRIDES[key]).find(Boolean));
  // Try curated photo first, then the provider photo, then the scheduled GRID photo.
  const candidates = [...new Set([curated, player?.image_url, player?.fallback_image_url]
    .map(safeUrl).filter(Boolean))];
  const image = candidates.shift() || '';
  const wrapperClass = imageClass.replace(/\bobject-(contain|cover)\b/g, '').trim();
  // Tiny circular list avatars already have the full player name beside them;
  // keep their fallback clean instead of squeezing a word into a 32px circle.
  const compactAvatar = /\bw-8\b/.test(imageClass) && /\bh-8\b/.test(imageClass);
  const nameSizeClass = name.length > 28
    ? 'player-photo-name--very-long'
    : name.length > 19
      ? 'player-photo-name--long'
      : name.length > 12
        ? 'player-photo-name--medium'
        : 'player-photo-name--short';
  const img = image
    ? `<img class="${escapeAttr(imageClass)} absolute inset-0" src="${escapeAttr(image)}" alt="${escapeAttr(name)}" loading="lazy" decoding="async" data-fallbacks="${escapeAttr(candidates.join('|'))}" onerror="const f=(this.dataset.fallbacks||'').split('|').filter(Boolean);if(f.length){this.dataset.fallbacks=f.slice(1).join('|');this.src=f[0];}else{this.style.display='none';this.nextElementSibling.classList.remove('hidden');}" />`
    : '';
  const fallbackName = compactAvatar ? '' : `<span class="${nameSizeClass}">${escapeAttr(name)}</span>`;
  return `<div class="player-portrait-frame relative overflow-hidden ${escapeAttr(wrapperClass)}" aria-label="${escapeAttr(name)}">${img}<div class="player-photo-placeholder absolute inset-0 flex items-center justify-center ${image ? 'hidden' : ''}" aria-hidden="true">${fallbackName}</div></div>`;
}

function swePill(info, align = 'left') {
  if (!info) return '';
  const cls  = info.isFull ? 'full' : info.count >= 3 ? 'majority' : 'partial';
  const text = info.isFull ? '🇸🇪 Full Squad' : '🇸🇪 ' + info.count + '/5 Swedish';
  return `<span class="swe-pill ${cls}" style="${align==='right'?'align-self:flex-end':''}">${text}</span>`;
}

function sweCountBadge(team, cls = '') {
  const info = team ? sweInfo(team) : null;
  if (!info || !info.count) return '';
  return `<span class="font-label-caps text-label-caps text-swedish-gold/90 bg-swedish-gold/10 px-1.5 py-0.5 rounded shrink-0 ${cls}">${info.count}/5 SWE</span>`;
}

// ── LOGO CACHE ────────────────────────────────────────────────────────────
const _logoCacheKey = 'swe_logos';
let _logoCache = null;
function _getLogoCache() {
  if (_logoCache) return _logoCache;
  try { _logoCache = JSON.parse(localStorage.getItem(_logoCacheKey) || '{}'); }
  catch(_) { _logoCache = {}; }
  return _logoCache;
}
function _saveLogoCache() {
  try { localStorage.setItem(_logoCacheKey, JSON.stringify(_logoCache)); } catch(_) {}
}
function cacheLogoFromTeam(t) {
  if (!t?.id) return;
  const url = t.image_url || t.logoUrl;
  if (!url) return;
  const cache = _getLogoCache();
  if (cache[t.id] !== url) { cache[t.id] = url; _saveLogoCache(); }
}

// Long team names (e.g. "GamerLegion") get a smaller font instead of
// wrapping mid-word. `variant` picks which set of CSS classes to use:
// 'card' for the small match-card team names (index/history, which are
// already text-xs on mobile and only need shrinking at sm+), 'heading'
// for the larger, non-responsive Teams page heading. Returns '' for
// names short enough to just fit at the normal size.
function teamNameSizeClass(name, variant = 'card') {
  const len = (name || '').length;
  const tiers = variant === 'heading'
    ? ['', 'team-heading-shrink-1', 'team-heading-shrink-2']
    : ['', 'team-name-shrink-1', 'team-name-shrink-2'];
  if (len > 15) return tiers[2];
  if (len > 9)  return tiers[1];
  return tiers[0];
}

function teamLogo(t, cls = 'team-logo') {
  const cache = _getLogoCache();
  const url   = t?.image_url || t?.logoUrl || (t?.id && cache[t.id]) || null;
  const name  = t?.name || '?';
  if (t?.id && (t.image_url || t.logoUrl)) cacheLogoFromTeam(t);
  if (url)
    return `<img class="${cls}" src="${url}" alt="${name}" loading="lazy" onerror="this.style.display='none'" />`;
  // No image: a plain fill box using the same classes the <img> would
  // have gotten, so sizing/rounding still line up. (Previously this
  // appended "-ph" to the end of the whole class string, which mangled
  // multi-class Tailwind lists into one bogus class and rendered an
  // unstyled letter floating in the corner instead of a placeholder.)
  return `<div class="${cls} bg-surface-container-highest" aria-label="${name}"></div>`;
}

function formatMapName(raw) {
  if (!raw) return null;
  return raw.replace(/^de_|^cs_/i, '').toUpperCase();
}

function countryFlag(code) {
  if (!code || code.length !== 2) return '';
  return [...code.toUpperCase()].map(c => String.fromCodePoint(0x1F1E6 - 65 + c.charCodeAt(0))).join('');
}

// ── SHARE BUTTON ──────────────────────────────────────────────────────────
function toggleMobileMenu() {
  const menu = document.getElementById('mobile-menu');
  const btn  = document.getElementById('mobile-menu-btn');
  if (!menu) return;
  const isOpen = !menu.classList.contains('hidden');
  menu.classList.toggle('hidden');
  if (btn) {
    btn.setAttribute('aria-expanded', String(!isOpen));
    const icon = btn.querySelector('.material-symbols-outlined');
    if (icon) icon.textContent = isOpen ? 'menu' : 'close';
  }
}

async function sharePage(title) {
  const url = window.location.href;
  if (navigator.share) {
    try { await navigator.share({ title: title || document.title, url }); return; } catch(_) { /* user cancelled, ignore */ }
    return;
  }
  try {
    await navigator.clipboard.writeText(url);
    _flashShareToast();
  } catch(_) {}
}

function _flashShareToast() {
  let el = document.getElementById('share-toast');
  if (!el) {
    el = document.createElement('div');
    el.id = 'share-toast';
    el.className = 'fixed bottom-6 left-1/2 -translate-x-1/2 bg-deep-navy border border-swedish-gold text-on-surface font-metadata text-metadata px-4 py-2 rounded-full z-[100] shadow-lg transition-opacity duration-300';
    document.body.appendChild(el);
  }
  el.textContent = 'Link copied to clipboard';
  el.style.opacity = '1';
  clearTimeout(el._hideTimer);
  el._hideTimer = setTimeout(() => { el.style.opacity = '0'; }, 2000);
}

function orderBySwedish(t1, t2) {
  const t1swe = !!sweInfo(t1);
  const t2swe = !!sweInfo(t2);
  if (t2swe && !t1swe) return [t2, t1];
  return [t1, t2];
}

// ── VALVE REGIONAL STANDINGS ─────────────────────────────────────────────
const VALVE_REPO_API   = 'https://api.github.com/repos/ValveSoftware/counter-strike_regional_standings/contents';
const VALVE_CACHE_TTL  = 24 * 60 * 60 * 1000;

function _valveCacheKey(region, dateStr) {
  return `valve_standings_${region}_${dateStr || 'latest'}`;
}

async function listValveStandingsDates(region = 'global', years = null) {
  const cacheKey = `valve_dates_${region}`;
  const cached = cacheGet(cacheKey, VALVE_CACHE_TTL);
  if (cached) return cached;

  const yearList = years || [new Date().getFullYear(), new Date().getFullYear() - 1];
  const all = [];
  for (const year of yearList) {
    try {
      const res = await fetchWithTimeout(`${VALVE_REPO_API}/live/${year}`, { headers: { Accept: 'application/vnd.github+json' } });
      if (!res.ok) continue;
      const files = await res.json();
      if (!Array.isArray(files)) continue;
      files.forEach(f => {
        const m = f.name.match(new RegExp(`^standings_${region}_(\\d{4}_\\d{2}_\\d{2})\\.md$`));
        if (m) all.push({ date: m[1], name: f.name, download_url: f.download_url });
      });
    } catch(_) { /* ignore a missing/unreachable year directory */ }
  }
  all.sort((a, b) => b.date.localeCompare(a.date));
  if (all.length) cacheSet(cacheKey, all);
  return all;
}

function _parseValveStandingsMarkdown(md) {
  const rows = [];
  md.split('\n').forEach(line => {
    const m = line.match(/^\|\s*(\d+)\s*\|\s*(-?\d+)\s*\|\s*(.+?)\s*\|\s*(.+?)\s*\|/);
    if (!m) return;
    rows.push({
      rank:   parseInt(m[1], 10),
      points: parseInt(m[2], 10),
      name:   m[3].trim(),
      roster: m[4].split(',').map(s => s.trim()).filter(Boolean),
    });
  });
  return rows;
}

async function fetchValveStandings(region = 'global', dateStr = null) {
  const key = _valveCacheKey(region, dateStr);
  const cached = cacheGet(key, VALVE_CACHE_TTL);
  if (cached) return cached;

  try {
    const dates = await listValveStandingsDates(region);
    if (!dates.length) return [];
    const entry = dateStr ? dates.find(d => d.date === dateStr) : dates[0];
    if (!entry) return [];
    const res = await fetchWithTimeout(entry.download_url);
    if (!res.ok) return [];
    const md = await res.text();
    const parsed = _parseValveStandingsMarkdown(md);
    cacheSet(key, parsed);
    return parsed;
  } catch(e) {
    console.warn('[VALVE] Failed to fetch standings:', e);
    return [];
  }
}

function findValveRank(list, teamName) {
  const target = normName(teamName);
  if (!target || !list.length) return null;
  return list.find(t => normName(t.name) === target) || null;
}

function teamLocationBadge(team) {
  if (!team?.location) return '';
  const code = team.location.toUpperCase();
  const flag = countryFlag(code);
  return `<span class="location-badge">${flag} ${code}</span>`;
}

function computeSwedishValveRanks(teams, valveGlobal) {
  const withRank = teams.map(t => ({ t, rank: findValveRank(valveGlobal, t.name)?.rank ?? null }));
  withRank.sort((a, b) => {
    if (a.rank === null && b.rank === null) return 0;
    if (a.rank === null) return 1;
    if (b.rank === null) return -1;
    return a.rank - b.rank;
  });
  const map = {};
  let counter = 0;
  withRank.forEach(({ t, rank }) => { if (rank !== null) { counter++; map[t.id] = counter; } });
  return map;
}

function _looksLikeMatchupLabel(name, match) {
  if (/\bvs\.?\b/i.test(name)) return true;
  const t1 = match.opponents?.[0]?.opponent?.name;
  const t2 = match.opponents?.[1]?.opponent?.name;
  return (t1 && name.includes(t1)) || (t2 && name.includes(t2));
}

function matchContext(match) {
  const league = match.league?.name || null;
  const serie  = match.serie?.full_name || match.serie?.name || null;
  const tourn  = match.tournament?.name || null;
  const stage  = (match.name && match.name !== tourn && !_looksLikeMatchupLabel(match.name, match)) ? match.name : null;

  const parts = [];
  if (league) parts.push(league);
  if (serie && serie !== league) parts.push(serie);
  if (tourn && tourn !== serie && tourn !== league) parts.push(tourn);
  const label = parts.join(' – ') || 'CS2';
  return stage ? `${label} · ${stage}` : label;
}

// Turns whatever PandaScore hands back for a prizepool (a raw number, or
// a string like "$400,000") into a short, readable line — no emoji, no
// currency-formatting library. Falls back to the raw value if it can't be
// parsed as a number, so an unexpected format still shows something
// instead of an empty tooltip.
function formatPrizepool(value) {
  if (value == null || value === '') return '';
  const n = typeof value === 'number' ? value : parseFloat(String(value).replace(/[^0-9.]/g, ''));
  if (!Number.isFinite(n) || n <= 0) return String(value);
  if (n >= 1000000) {
    const millions = n / 1000000;
    return '$' + (Number.isInteger(millions) ? millions : millions.toFixed(1)) + ' million';
  }
  if (n >= 1000) return '$' + Math.round(n / 1000) + ',000';
  return '$' + n;
}

// PandaScore's match objects already carry a full nested `tournament`
// object (tier, prizepool, etc.) by default — no extra `include=` needed —
// so this is a zero-extra-request, zero-extra-KV-write addition. Verify
// `tier`/`prizepool` are actually populated on your account's response
// shape before relying on this (pull one cached match and check), since
// field presence in nested includes can vary by plan.
//
// The prize pool never gets its own line on the card — it only shows up
// as a hover tooltip on the tier badge. A card with no tier shows no
// prize figure either, since there's nothing to hang the tooltip on.
function tournamentBadge(match) {
  const t = match?.tournament;
  if (!t || !t.tier) return '';
  const tierClass = {
    s: 'bg-swedish-gold text-deep-navy',
    a: 'bg-blue-500/20 text-blue-300',
  }[String(t.tier || '').toLowerCase()] || 'bg-outline-variant/20 text-on-surface-variant';

  const prizeText  = formatPrizepool(t.prizepool);
  const tooltipAttrs = prizeText ? ` title="${prizeText} prize pool" class="font-label-caps text-label-caps px-1.5 py-0.5 rounded uppercase cursor-help ${tierClass}"` : ` class="font-label-caps text-label-caps px-1.5 py-0.5 rounded uppercase ${tierClass}"`;

  const tierBadge = `<span${tooltipAttrs}>${t.tier}-Tier</span>`;
  return `<span class="flex items-center gap-2 justify-center flex-wrap">${tierBadge}</span>`;
}

// Head-to-head record between two specific teams, computed entirely from
// match history already cached client-side (ensureMatchHistory()) — no
// extra network request, no worker/KV involvement at all.
function headToHead(matches, teamAId, teamBId) {
  if (!teamAId || !teamBId) return null;
  let winsA = 0, winsB = 0;
  const relevant = (matches || []).filter(m => {
    const ids = [m.opponents?.[0]?.opponent?.id, m.opponents?.[1]?.opponent?.id];
    return ids.includes(teamAId) && ids.includes(teamBId);
  });
  relevant.forEach(m => {
    if (m.winner?.id === teamAId) winsA++;
    else if (m.winner?.id === teamBId) winsB++;
  });
  if (!relevant.length) return null;
  return { played: relevant.length, winsA, winsB };
}

function headToHeadLine(matches, teamA, teamB) {
  const h2h = headToHead(matches, teamA?.id, teamB?.id);
  if (!h2h) return '';
  return `<span class="font-metadata text-metadata text-on-surface-variant">H2H: ${teamA?.name || 'A'} ${h2h.winsA}-${h2h.winsB} ${teamB?.name || 'B'}</span>`;
}