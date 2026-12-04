/**
 * SWE CS2 Tracker - Cloudflare Worker
 * All provider requests occur only in scheduled(). Every fetch route is KV-only.
 */

const ALLOWED_ORIGINS = ['https://rskcs2.github.io'];
const GRID_CENTRAL = 'https://api-op.grid.gg/central-data/graphql';
const GRID_LIVE = 'https://api-op.grid.gg/live-data-feed/series-state/graphql';
const PANDA_BASE = 'https://api.pandascore.co';
const TURNSTILE_VERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';

const KV_NEWS_DATA = 'fragbite_news';
const KV_NEWS_RETRY_AFTER = 'fragbite_news_retry_after';
const KV_SWEDISH_TEAMS = 'swedish_teams';
const KV_SWEDISH_TEAM_NAMES = 'swedish_team_names';
const KV_TEAM_MAP = 'swedish_team_map';
const KV_PLAYERS_STATE = 'players_state';
const PLAYERS_P = 'players_p';
const KV_LIVE_RUNNING = 'live_running';
const KV_LIVE_UPCOMING = 'live_upcoming';
const KV_LIVE_STATUS = 'live_status';
const KV_GRID_SERIES = 'grid_series';
const GRID_STATE = 'grid_state_';
const KV_HIST_WEEKS = 'hist_weeks';
const KV_HIST_STATE = 'hist_state';
const HIST_W = 'hist_w';
const KV_STATS_WEEKS = 'stats_weeks';
const STATS_W = 'stats_w';
const SSTATE_W = 'sstate_w';
const KV_STATS_COMPLETE = 'stats_complete';
const SEASON_B = 'season_b';
const SEASON_BUCKETS = 8;
const KV_LAST_CRON = 'last_cron';

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const STATS_MAX_AGE_MS = 90 * 24 * 60 * 60 * 1000;
const STATS_BATCH_SIZE = 6;

const SCHEDULE = [
  'live', 'history_recent', 'live', 'stats', 'roster', 'live',
  'live', 'history_back', 'live', 'stats', 'live', 'misc',
];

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
    console.warn(`[KV] get(${key}) failed: ${err.message}; attempting write`);
  }
  return (await safePut(env, key, serialized, opts)) ? true : null;
}

async function readJson(env, key, fallback = null) {
  try {
    const raw = await env.MATCH_DATA.get(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch (_) {
    return fallback;
  }
}

async function step(label, fn, fallback = null) {
  try {
    return await fn();
  } catch (err) {
    console.error(`[CRON] Step "${label}" failed: ${err.message}`);
    return fallback;
  }
}

function corsHeaders(origin) {
  const allowed = ['https://rskcs2.github.io'].includes(origin)
    ? origin
    : 'https://rskcs2.github.io';
  return {
    'Access-Control-Allow-Origin': allowed,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-Session-Token',
  };
}

async function hmacSign(message, secret) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw', enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(message));
  return [...new Uint8Array(sig)].map(b => b.toString(16).padStart(2, '0')).join('');
}

function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function isAuthorized(request, env) {
  const origin = request.headers.get('Origin') || '';
  const token = request.headers.get('X-Session-Token') || '';
  if (!ALLOWED_ORIGINS.includes(origin) || !token || !env.WORKER_SECRET) return false;
  const dot = token.indexOf('.');
  if (dot < 1) return false;
  const expiry = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  if (!expiry || Date.now() > Number(expiry)) return false;
  const expected = await hmacSign(expiry, env.WORKER_SECRET);
  return timingSafeEqual(sig, expected);
}

async function verifyTurnstile(token, env, remoteIp) {
  if (!env.TURNSTILE_SECRET) return false;
  const res = await fetch(TURNSTILE_VERIFY_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      secret: env.TURNSTILE_SECRET,
      response: token,
      remoteip: remoteIp || '',
    }),
  });
  if (!res.ok) return false;
  try { return !!(await res.json()).success; } catch (_) { return false; }
}

function normName(name) {
  return String(name || '')
    .toLowerCase()
    .replace(/esports?|gaming|team\s|\.|\s/g, '')
    .trim();
}

function normPlayerName(name) {
  return String(name || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

async function pandaJson(env, path) {
  if (!env.PANDASCORE_TOKEN) {
    console.warn('[PANDA] PANDASCORE_TOKEN is not configured');
    return null;
  }
  try {
    const res = await fetch(PANDA_BASE + path, {
      headers: { Authorization: `Bearer ${env.PANDASCORE_TOKEN}`, Accept: 'application/json' },
    });
    if (!res.ok) {
      console.error(`[PANDA] ${res.status} ${path.split('?')[0]}`);
      return null;
    }
    return await res.json();
  } catch (err) {
    console.error(`[PANDA] fetch error ${path.split('?')[0]}: ${err.message}`);
    return null;
  }
}

async function queryGrid(env, endpoint, variables, query) {
  if (!env.GRID_TOKEN) return null;
  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': env.GRID_TOKEN },
      body: JSON.stringify({ query, variables }),
    });
    if (!res.ok) {
      console.error(`[GRID] ${res.status} ${endpoint}`);
      return null;
    }
    const json = await res.json();
    if (json.errors?.length) {
      console.error(`[GRID] query errors: ${json.errors.map(e => e.message).join(', ')}`);
    }
    return json;
  } catch (err) {
    console.error(`[GRID] fetch error: ${err.message}`);
    return null;
  }
}

const SERIES_QUERY = `
query Series($gte:String!, $lte:String!) {
  allSeries(filter:{startTimeScheduled:{gte:$gte,lte:$lte}}, orderBy:StartTimeScheduled, first:50) {
    edges { node {
      id startTimeScheduled title { nameShortened } tournament { name } format { nameShortened }
      teams { baseInfo { id name logoUrl } scoreAdvantage }
    } }
  }
}`;

const STATE_QUERY = `
query State($id:ID!) {
  seriesState(id:$id) {
    id started finished
    teams { name won }
    games { sequenceNumber started finished map { name } teams { name score } }
  }
}`;

const STATE_PLAYERS_QUERY = `
query StatePlayers($id:ID!) {
  seriesState(id:$id) {
    id
    teams { ... on SeriesTeamStateCs2 { name players { ... on SeriesPlayerStateCs2 {
      name kills deaths headshots multikills { numberOfKills count }
    } } } }
    games { sequenceNumber finished map { name } teams { name score players {
      name kills deaths killAssistsGiven
      ... on GamePlayerStateCs2 {
        headshots damageDealt firstKill weaponKills { weaponName count }
        multikills { numberOfKills count }
      }
    } } }
  }
}`;

async function gridSeriesWindow(env, gte, lte, names = []) {
  const json = await queryGrid(env, GRID_CENTRAL, { gte, lte }, SERIES_QUERY);
  let series = json?.data?.allSeries?.edges?.map(e => e.node) || [];
  if (names.length) {
    const wanted = new Set(names.map(normName));
    series = series.filter(s => (s.teams || []).some(t => wanted.has(normName(t.baseInfo?.name))));
  }
  return series;
}

async function gridState(env, id) {
  const json = await queryGrid(env, GRID_LIVE, { id }, STATE_QUERY);
  return json?.data?.seriesState || null;
}

async function gridStatePlayers(env, id) {
  const json = await queryGrid(env, GRID_LIVE, { id }, STATE_PLAYERS_QUERY);
  return json?.data?.seriesState || null;
}

async function getTeamIds(env) {
  const ids = await readJson(env, KV_SWEDISH_TEAMS, []);
  return (Array.isArray(ids) ? ids : []).map(String).filter(Boolean);
}

async function getTeamNames(env) {
  const names = await readJson(env, KV_SWEDISH_TEAM_NAMES, []);
  return Array.isArray(names) ? names : [];
}

async function saveTeamMetadata(env, players) {
  const ids = new Set();
  const names = new Set();
  const map = {};
  for (const p of players || []) {
    const team = p.current_team;
    if (!team) continue;
    if (team.id != null) {
      ids.add(String(team.id));
      map[String(team.id)] = team.name || '';
    }
    if (team.name) names.add(team.name);
  }
  await putIfChanged(env, KV_SWEDISH_TEAMS, [...ids]);
  await putIfChanged(env, KV_SWEDISH_TEAM_NAMES, [...names]);
  if (Object.keys(map).length) await putIfChanged(env, KV_TEAM_MAP, map);
}

function compactPlayer(p) {
  return {
    id: p.id,
    name: p.name,
    role: p.role || null,
    image_url: p.image_url || null,
    nationality: p.nationality || null,
    current_team: p.current_team ? {
      id: p.current_team.id,
      name: p.current_team.name,
      image_url: p.current_team.image_url || null,
    } : null,
  };
}

async function refreshPlayersPage(env) {
  const st = await readJson(env, KV_PLAYERS_STATE, {
    page: 1, complete: false, pages: 0, building: {}, src: 'pandascore',
  });
  const page = st.page || 1;
  let players = await pandaJson(env,
    `/csgo/players?filter[nationality]=SE&per_page=100&page=${page}`);
  let src = 'pandascore';

  if (!Array.isArray(players) && env.GRID_TOKEN) {
    src = 'grid';
    players = await gridPlayersPage(env, st.gridAfter || null);
  }

  if (!Array.isArray(players) || !players.length) return;

  let compact;
  if (src === 'grid') {
    compact = players.players;
  } else {
    compact = players.map(compactPlayer);
  }

  await putIfChanged(env, `${PLAYERS_P}${page}`, compact);

  const building = { ...(st.building || {}) };
  for (const p of compact) {
    if (p.current_team?.id) building[String(p.current_team.id)] = p.current_team.name || '';
  }

  const last = src === 'pandascore'
    ? compact.length < 100
    : !players.hasNext;

  if (last) {
    for (let i = page + 1; i <= (st.pages || 0); i++) {
      await putIfChanged(env, `${PLAYERS_P}${i}`, []);
    }
    await saveTeamMetadata(env, compact);
    await safePut(env, KV_PLAYERS_STATE, JSON.stringify({
      page: 1, complete: true, pages: page, building: {}, src: 'pandascore', gridAfter: null,
    }));
  } else {
    await safePut(env, KV_PLAYERS_STATE, JSON.stringify({
      page: src === 'grid' ? page : page + 1,
      complete: false,
      pages: page,
      building,
      src,
      gridAfter: src === 'grid' ? players.cursor : null,
    }));
  }
}

async function gridPlayersPage(env, after) {
  const titleIdKey = 'grid_cs2_title_id';
  let titleId = await env.MATCH_DATA.get(titleIdKey);
  if (!titleId) {
    const titleJson = await queryGrid(env, GRID_CENTRAL, {}, `query Titles{titles{id name nameShortened}}`);
    titleId = (titleJson?.data?.titles || []).find(t =>
      /counter-?strike\s*2|^cs2$/i.test(t.name || '') || /^cs2$/i.test(t.nameShortened || '')
    )?.id || null;
    if (titleId) await safePut(env, titleIdKey, titleId);
  }
  if (!titleId) return null;

  const query = `query Players($after:String){players(filter:{nationality:{code:{equals:"SWE"}},titleId:"${titleId}"},first:100,after:$after){edges{node{id nickname fullName imageUrl nationality{code} roles{name} team{id name logoUrl}}}pageInfo{hasNextPage endCursor}}}`;
  const json = await queryGrid(env, GRID_CENTRAL, { after }, query);
  const conn = json?.data?.players;
  if (!conn) return null;

  const players = (conn.edges || []).map(e => {
    const n = e.node;
    return {
      id: `grid-p-${n.id}`,
      name: n.nickname || n.fullName || '?',
      role: n.roles?.[0]?.name || null,
      image_url: n.imageUrl || null,
      nationality: 'SE',
      current_team: n.team ? {
        id: `grid-${n.team.id}`,
        name: n.team.name,
        image_url: n.team.logoUrl || null,
      } : null,
    };
  });

  return {
    players,
    hasNext: !!conn.pageInfo?.hasNextPage,
    cursor: conn.pageInfo?.endCursor || null,
  };
}

function compactMatch(m) {
  if (m.source === 'grid') {
    const { grid_state, ...rest } = m;
    return rest;
  }
  const opponent = o => o?.opponent ? {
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
    end_at: m.end_at || null,
    name: m.name || null,
    status: m.status || null,
    number_of_games: m.number_of_games || null,
    draw: !!m.draw,
    forfeit: !!m.forfeit,
    winner: m.winner ? { id: m.winner.id } : null,
    opponents: (m.opponents || []).map(opponent),
    results: (m.results || []).map(r => ({ team_id: r.team_id, score: r.score })),
    games: (m.games || []).map(g => ({
      id: g.id,
      status: g.status || null,
      finished: !!g.finished,
      position: g.position ?? null,
      map: g.map ? { name: g.map.name } : null,
      winner: g.winner ? { id: g.winner.id } : null,
    })),
    tournament: m.tournament ? {
      name: m.tournament.name,
      tier: m.tournament.tier || null,
      prizepool: m.tournament.prizepool || null,
    } : null,
    league: m.league ? { name: m.league.name } : null,
    serie: m.serie ? { name: m.serie.name, full_name: m.serie.full_name } : null,
  };
}

function gridMatch(series, state) {
  const teams = (series.teams || []).slice(0, 2).map(t => ({
    opponent: {
      id: `grid-${t.baseInfo?.id || ''}`,
      name: t.baseInfo?.name || 'TBD',
      image_url: t.baseInfo?.logoUrl || null,
    },
  }));

  const resolveTeam = name => teams.find(t =>
    normName(t.opponent.name) === normName(name)
  );

  const games = (state?.games || []).map(g => {
    const gTeams = (g.teams || []).map(t => {
      const team = resolveTeam(t.name);
      return {
        id: team?.opponent.id || null,
        team: { id: team?.opponent.id || null, name: t.name },
        score: t.score ?? 0,
      };
    });
    let winner = null;
    if (g.finished && gTeams.length === 2) {
      if (gTeams[0].score > gTeams[1].score) winner = gTeams[0].team;
      if (gTeams[1].score > gTeams[0].score) winner = gTeams[1].team;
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

  const mapWins = {};
  for (const g of games) {
    if (g.winner?.id) mapWins[g.winner.id] = (mapWins[g.winner.id] || 0) + 1;
  }

  let winner = null;
  const winningStateTeam = (state?.teams || []).find(t => t.won);
  if (winningStateTeam) winner = resolveTeam(winningStateTeam.name)?.opponent || null;

  return {
    id: `grid-${series.id}`,
    begin_at: series.startTimeScheduled,
    end_at: state?.finished ? series.startTimeScheduled : null,
    status: state?.finished ? 'finished' : state?.started ? 'running' : 'not_started',
    name: series.title?.nameShortened || `${teams[0]?.opponent.name || 'TBD'} vs ${teams[1]?.opponent.name || 'TBD'}`,
    opponents: teams,
    results: teams.map(t => ({ team_id: t.opponent.id, score: mapWins[t.opponent.id] || 0 })),
    games,
    winner: winner ? { id: winner.id } : null,
    league: null,
    serie: null,
    tournament: { name: series.tournament?.name || 'CS2' },
    grid_series_id: series.id,
    grid_state: state,
    source: 'grid',
  };
}

function weekKey(iso) {
  const time = Date.parse(iso);
  return Number.isFinite(time) ? Math.floor(time / WEEK_MS) : null;
}

async function storeHistoryMatches(env, matches) {
  const groups = new Map();
  for (const match of matches) {
    const wk = weekKey(match.begin_at);
    if (wk === null) continue;
    if (!groups.has(wk)) groups.set(wk, []);
    groups.get(wk).push(compactMatch(match));
  }

  for (const [wk, incoming] of groups) {
    const key = HIST_W + wk;
    const existingRaw = await env.MATCH_DATA.get(key);
    const byId = new Map();
    if (existingRaw) {
      try { for (const m of JSON.parse(existingRaw)) byId.set(String(m.id), m); } catch (_) {}
    }

    for (const m of incoming) {
      byId.set(String(m.id), m);
    }

    const merged = [...byId.values()].sort((a, b) =>
      (a.begin_at < b.begin_at ? 1 : a.begin_at > b.begin_at ? -1 : 0)
    );
    await putIfChanged(env, key, merged);
  }

  const oldWeeks = await readJson(env, KV_HIST_WEEKS, []);
  const set = new Set(Array.isArray(oldWeeks) ? oldWeeks : []);
  for (const wk of groups.keys()) set.add(wk);
  await safePut(env, KV_HIST_WEEKS, JSON.stringify([...set].sort((a, b) => b - a)));
}

async function refreshHistory(env, mode) {
  const names = await getTeamNames(env);
  const ids = await getTeamIds(env);
  const now = Date.now();
  const histState = await readJson(env, KV_HIST_STATE, { p: 1, full: false, gridBack: 1 });

  if (ids.length) {
    const page = mode === 'back' && !histState.full ? (histState.p || 1) : 1;
    const panda = await pandaJson(env,
      `/csgo/matches/past?filter[opponent_id]=${ids.join(',')}&per_page=50&page=${page}&sort=-end_at&include=opponents,results,games,winner`);

    if (Array.isArray(panda)) {
      const wanted = new Set(ids);
      const relevant = panda.filter(m =>
        m.opponents?.length === 2 && m.opponents.some(o => wanted.has(String(o.opponent?.id)))
      );
      await storeHistoryMatches(env, relevant.map(compactMatch));

      if (mode === 'back' && !histState.full) {
        histState.p = page + 1;
        if (panda.length < 50 || histState.p > 80) histState.full = true;
        await safePut(env, KV_HIST_STATE, JSON.stringify(histState));
      }
      // PandaScore success is also followed by the recent GRID reconciliation below.
    }
  }

  const DAY3 = 3 * 24 * 60 * 60 * 1000;
  let gte;
  let lte = now + 60 * 60 * 1000;
  if (mode === 'back') {
    const k = histState.gridBack || 1;
    gte = now - (k + 1) * DAY3;
    lte = now - k * DAY3;
    histState.gridBack = k >= 30 ? 1 : k + 1;
  } else {
    gte = now - DAY3;
  }

  if (!env.GRID_TOKEN || !names.length) return;
  const series = await gridSeriesWindow(env, new Date(gte).toISOString(), new Date(lte).toISOString(), names);
  const seen = new Set((histState.seen || []).map(String));
  const finished = [];
  const handled = [];

  // Six state calls is the same as the deployed free-tier GRID_STATE_CAP.
  let calls = 0;
  for (const s of series) {
    if (seen.has(String(s.id)) || Date.parse(s.startTimeScheduled) > now) continue;
    if (calls >= 6) break;
    calls++;

    const state = await gridState(env, s.id);
    if (!state?.finished) continue;

    await safePut(env, GRID_STATE + s.id, JSON.stringify(state));
    finished.push(gridMatch(s, state));
    handled.push(String(s.id));
  }

  if (finished.length) await storeHistoryMatches(env, finished);
  histState.seen = [...(histState.seen || []), ...handled].slice(-400);
  await safePut(env, KV_HIST_STATE, JSON.stringify(histState));
}

async function refreshLiveData(env) {
  const names = await getTeamNames(env);
  const ids = await getTeamIds(env);

  let running = [];
  let upcoming = [];
  let runningSource = 'pandascore';
  let upcomingSource = 'pandascore';

  if (ids.length) {
    const r = await pandaJson(env,
      `/csgo/matches/running?filter[opponent_id]=${ids.join(',')}&per_page=50&include=opponents,results,games,pick_bans`);
    const u = await pandaJson(env,
      `/csgo/matches/upcoming?filter[opponent_id]=${ids.join(',')}&per_page=50&sort=begin_at&include=opponents`);
    if (Array.isArray(r)) running = r.filter(m => m.status === 'running' || m.status === 'not_started');
    if (Array.isArray(u)) upcoming = u.filter(m => m.status === 'not_started');
  }

  if ((!running.length || !Array.isArray(running)) && env.GRID_TOKEN && names.length) {
    const now = new Date();
    const gte = new Date(now.getTime() - 2 * 60 * 60 * 1000).toISOString();
    const lte = new Date(now.getTime() + 2 * 60 * 60 * 1000).toISOString();
    const series = await gridSeriesWindow(env, gte, lte, names);
    running = [];
    for (const s of series.slice(0, 12)) {
      const state = await gridState(env, s.id);
      if (!state?.finished) {
        const match = gridMatch(s, state);
        if (match.status === 'running') {
          await safePut(env, GRID_STATE + s.id, JSON.stringify(state));
          running.push(match);
        }
      }
    }
    runningSource = 'grid';
  }

  if ((!upcoming.length || !Array.isArray(upcoming)) && env.GRID_TOKEN && names.length) {
    const now = new Date();
    const gte = now.toISOString();
    const lte = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000).toISOString();
    const series = await gridSeriesWindow(env, gte, lte, names);
    upcoming = series.filter(s => Date.parse(s.startTimeScheduled) >= now.getTime()).map(s => gridMatch(s, null));
    upcomingSource = 'grid';
  }

  await putIfChanged(env, KV_LIVE_RUNNING, running);
  await putIfChanged(env, KV_LIVE_UPCOMING, upcoming);
  await putIfChanged(env, KV_LIVE_STATUS, {
    players: 'cached',
    running_matches: runningSource,
    upcoming_matches: upcomingSource,
  });

  if (env.GRID_TOKEN && names.length) {
    const now = new Date();
    const lte = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000).toISOString();
    const series = await gridSeriesWindow(env,
      new Date(now.getTime() - 3 * 60 * 60 * 1000).toISOString(), lte, names);
    await safePut(env, KV_GRID_SERIES, JSON.stringify(series));
  }
}

function extractFinishedGames(matches) {
  const out = [];
  for (const m of matches) {
    if (m.status !== 'finished') continue;
    for (let i = 0; i < (m.games || []).length; i++) {
      const g = m.games[i];
      if (!g.finished && g.status !== 'finished') continue;
      out.push({
        gameId: g.id,
        matchId: m.id,
        mapName: g.map?.name || null,
        sequenceNumber: g.position ?? i + 1,
        t1: m.opponents?.[0]?.opponent || null,
        t2: m.opponents?.[1]?.opponent || null,
        date: m.begin_at || m.end_at || null,
      });
    }
  }
  return out;
}

async function collectPendingStats(env, limit) {
  const weeks = await readJson(env, KV_HIST_WEEKS, []);
  const complete = new Set(await readJson(env, KV_STATS_COMPLETE, []));
  const now = Date.now();
  const nowWk = Math.floor(now / WEEK_MS);
  const batch = [];
  const states = new Map();

  for (const wk of weeks) {
    if ((wk + 1) * WEEK_MS < now - STATS_MAX_AGE_MS) break;
    if (complete.has(wk)) continue;
    if (batch.length >= limit) break;

    const matches = await readJson(env, HIST_W + wk, []);
    const st = await readJson(env, SSTATE_W + wk, { done: [], fail: {} });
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

    if (!pending && wk < nowWk - 1) {
      complete.add(wk);
      await safePut(env, KV_STATS_COMPLETE, JSON.stringify([...complete].slice(-60)));
    }
  }

  return { batch, states };
}

async function appendStatsRows(env, wk, rows) {
  if (!rows.length) return;
  const key = STATS_W + wk;
  const existingRaw = await env.MATCH_DATA.get(key);
  let existing = [];
  if (existingRaw) {
    try { existing = JSON.parse(existingRaw); } catch (_) { existing = []; }
  }

  const keys = new Set(existing.map(r => `${r.game_id}_${r.player_id || r.player_name || ''}`));
  for (const r of rows) {
    const k = `${r.game_id}_${r.player_id || r.player_name || ''}`;
    if (!keys.has(k)) {
      existing.push(r);
      keys.add(k);
    }
  }

  await safePut(env, key, JSON.stringify(existing));
  const weeks = await readJson(env, KV_STATS_WEEKS, []);
  const set = new Set(Array.isArray(weeks) ? weeks : []);
  set.add(wk);
  await safePut(env, KV_STATS_WEEKS, JSON.stringify([...set].sort((a, b) => b - a)));
}

async function processStatsQueue(env) {
  const { batch, states } = await collectPendingStats(env, STATS_BATCH_SIZE);
  if (!batch.length) return { processed: 0, newRows: 0, gaveUp: 0 };

  const teamIds = new Set(await getTeamIds(env));
  const teamNames = new Set((await getTeamNames(env)).map(normName));
  const seriesCache = new Map();
  const stateCache = new Map();
  const rowsByWeek = new Map();
  let newRows = 0;
  let gaveUp = 0;

  for (const meta of batch) {
    const st = states.get(meta.wk);
    let rows = [];

    if (!String(meta.matchId).startsWith('grid-') && env.PANDASCORE_TOKEN) {
      const game = await pandaJson(env, `/csgo/matches/${meta.matchId}/players/stats`);
      if (Array.isArray(game)) {
        rows = game.map(g => {
          const s = g.player_stats || g;
          return {
            game_id: meta.gameId,
            match_id: meta.matchId,
            player_id: g.player?.id || g.id || null,
            team_id: g.team_id || g.team?.id || null,
            kills: s.kills ?? 0,
            deaths: s.deaths ?? 0,
            assists: s.assists ?? 0,
            headshots: s.headshots ?? null,
            adr: s.adr ?? s.damage_per_round ?? null,
            map: meta.mapName,
            date: meta.date,
            source: 'pandascore',
          };
        });
      }
    }

    if (!rows.length && env.GRID_TOKEN) {
      let seriesId = null;
      if (String(meta.matchId).startsWith('grid-')) {
        seriesId = String(meta.matchId).slice('grid-'.length);
      } else {
        const bucket = new Date(meta.date).toISOString().slice(0, 10);
        if (!seriesCache.has(bucket)) {
          const d = new Date(meta.date);
          seriesCache.set(bucket, await gridSeriesWindow(env,
            new Date(d.getTime() - 24 * 60 * 60 * 1000).toISOString(),
            new Date(d.getTime() + 24 * 60 * 60 * 1000).toISOString(),
            await getTeamNames(env)
          );
        }
        const candidates = seriesCache.get(bucket);
        const series = candidates.find(s => {
          const teams = s.teams || [];
          const names = teams.map(t => normName(t.baseInfo?.name));
          return names.includes(normName(meta.t1?.name)) && names.includes(normName(meta.t2?.name));
        });
        seriesId = series?.id || null;
      }

      if (seriesId) {
        let state = stateCache.get(seriesId);
        if (!state) {
          state = await gridStatePlayers(env, seriesId);
          stateCache.set(seriesId, state);
        }

        const mapGame = (state?.games || []).find(g =>
          g.map?.name === meta.mapName
        ) || (state?.games || []).find(g => g.sequenceNumber === meta.sequenceNumber);

        if (mapGame) {
          const rounds = (mapGame.teams || []).reduce((sum, t) => sum + (t.score || 0), 0);
          rows = [];
          for (const gt of mapGame.teams || []) {
            const team = normName(gt.name) === normName(meta.t1?.name) ? meta.t1 : meta.t2;
            for (const p of gt.players || []) {
              rows.push({
                game_id: meta.gameId,
                match_id: meta.matchId,
                player_id: null,
                player_name: p.name,
                team_id: team?.id || null,
                kills: p.kills || 0,
                deaths: p.deaths || 0,
                assists: p.killAssistsGiven || 0,
                headshots: p.headshots ?? null,
                adr: rounds > 0 && p.damageDealt != null
                  ? +(p.damageDealt / rounds).toFixed(1)
                  : null,
                multikills: p.multikills?.length ? p.multikills : null,
                map: meta.mapName,
                date: meta.date,
                source: 'grid',
              });
            }
          }
        }
      }
    }

    if (rows.length) {
      st.done.push(meta.gameId);
      delete st.fail[meta.gameId];

      const isSwedishTeam = teamId =>
        teamIds.has(String(teamId));

      const kept = rows.filter(r =>
        r.team_id == null || isSwedishTeam(r.team_id) ||
        teamNames.has(normName(r.team_name))
      );

      if (kept.length) {
        if (!rowsByWeek.has(meta.wk)) rowsByWeek.set(meta.wk, []);
        rowsByWeek.get(meta.wk).push(...kept);
        newRows += kept.length;
      }
    } else {
      const attempts = (st.fail[meta.gameId] || 0) + 1;
      if (attempts >= 5) {
        st.done.push(meta.gameId);
        delete st.fail[meta.gameId];
        gaveUp++;
      } else {
        st.fail[meta.gameId] = attempts;
      }
    }
  }

  for (const [wk, rows] of rowsByWeek) await appendStatsRows(env, wk, rows);
  for (const [wk, st] of states) {
    await safePut(env, SSTATE_W + wk, JSON.stringify(st));
  }

  return { processed: batch.length, newRows, gaveUp };
}

async function refreshRoster(env) {
  const teams = (await readJson(env, KV_SWEDISH_TEAMS, [])).map(String);
  if (!teams.length) return;

  for (const teamId of teams.slice(0, 5)) {
    if (!env.PANDASCORE_TOKEN) break;
    const res = await fetch(PANDA_BASE + `/csgo/teams/${encodeURIComponent(teamId)}`, {
      headers: { Authorization: `Bearer ${env.PANDASCORE_TOKEN}`, Accept: 'application/json' },
    });
    if (!res.ok) continue;
    const roster = await res.json();
    await putIfChanged(env, `team_roster_${teamId}`, JSON.stringify(roster));
    await putIfChanged(env, `team_roster_stale_${teamId}`, JSON.stringify(roster));
  }
}

async function refreshNews(env) {
  try {
    const res = await fetch('https://rss.fragbite.se/', {
      headers: { Accept: 'application/rss+xml, application/xml, text/xml' },
    });
    if (!res.ok) throw new Error(`Fragbite RSS ${res.status}`);
    const xml = await res.text();
    const items = [];
    const itemRe = /<item>([\s\S]*?)<\/item>/g;
    let match;
    while ((match = itemRe.exec(xml))) {
      const block = match[1];
      const link = (block.match(/<link>([\s\S]*?)<\/link>/) || [])[1]?.trim();
      const title = (block.match(/<title><!\[CDATA\[([\s\S]*?)\]\]><\/title>/) || [])[1]?.trim();
      const desc = (block.match(/<description><!\[CDATA\[([\s\S]*?)\]\]><\/description>/) || [])[1] || '';
      const image = (desc.match(/<img src="([^"]+)"/) || [])[1] || null;
      const summary = desc.replace(/^<img[^>]*>\s*<br\s*\/?>/i, '').trim() || null;
      const pubDate = (block.match(/<pubDate>([\s\S]*?)<\/pubDate>/) || [])[1]?.trim() || null;
      if (link?.includes('/cs/news/') && title) items.push({ title, link, image, summary, pubDate });
    }
    const record = { fetchedAt: Date.now(), items: items.slice(0, 12) };
    await putIfChanged(env, KV_NEWS_DATA, record);
  } catch (err) {
    await safePut(env, KV_NEWS_RETRY_AFTER, String(Date.now()), { expirationTtl: 4 * 60 * 60 });
    console.error(`[NEWS] ${err.message}`);
  }
}

async function handleScheduled(env, scheduledTime) {
  const ms = !scheduledTime
    ? Date.now()
    : scheduledTime < 1e12 ? scheduledTime * 1000 : scheduledTime;
  const interval = 3 * 60 * 1000;
  const idx = Math.floor(ms / interval);
  const cycle = Math.floor(idx / SCHEDULE.length);
  let job = SCHEDULE[idx % SCHEDULE.length];

  const pst = await readJson(env, KV_PLAYERS_STATE, null);
  if (!pst || !pst.complete) job = 'players';

  console.log(`Scheduled handler triggered: job=${job}`);

  await step(`job ${job}`, async () => {
    if (job === 'players') return refreshPlayersPage(env);
    if (job === 'live') return refreshLiveData(env);
    if (job === 'history_recent') return refreshHistory(env, 'recent');
    if (job === 'history_back') return refreshHistory(env, 'back');
    if (job === 'stats') return processStatsQueue(env);
    if (job === 'roster') return refreshRoster(env);
    if (job === 'misc') {
      const news = await env.MATCH_DATA.get(KV_NEWS_DATA);
      return news ? refreshPlayersPage(env) : refreshNews(env);
    }
  });

  if (idx % 5 === 0) {
    await safePut(env, KV_LAST_CRON, JSON.stringify({ at: new Date().toISOString(), job }));
  }
  console.log('Scheduled handler completed');
}

async function handleFetch(request, env) {
  const origin = request.headers.get('Origin') || '';
  const url = new URL(request.url);
  const path = url.pathname;

  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders(origin) });
  }

  if (request.method === 'POST' && path === '/session') {
    if (!ALLOWED_ORIGINS.includes(origin)) return new Response('Unauthorized', { status: 401 });
    const body = await request.json().catch(() => ({}));
    if (!await verifyTurnstile(body.token || '', env, request.headers.get('CF-Connecting-IP') || '')) {
      return new Response(JSON.stringify({ error: 'Turnstile verification failed' }), {
        status: 403,
        headers: { 'Content-Type': 'application/json', ...corsHeaders(origin) },
      });
    }
    const expiry = Date.now() + 30 * 60 * 1000;
    const sig = await hmacSign(String(expiry), env.WORKER_SECRET);
    return new Response(JSON.stringify({ session: `${expiry}.${sig}`, expiresAt: expiry }), {
      headers: { 'Content-Type': 'application/json', ...corsHeaders(origin) },
    });
  }

  if (!await isAuthorized(request, env)) {
    return new Response('Unauthorized', { status: 401, headers: corsHeaders(origin) });
  }

  if (request.method === 'GET' && path === '/status') {
    const last = await readJson(env, KV_LAST_CRON, null);
    const liveStatus = await readJson(env, KV_LIVE_STATUS, null);
    const running = await readJson(env, KV_LIVE_RUNNING, []);
    const upcoming = await readJson(env, KV_LIVE_UPCOMING, []);
    const pst = await readJson(env, KV_PLAYERS_STATE, null);
    const histWeeks = await readJson(env, KV_HIST_WEEKS, []);
    const statsWeeks = await readJson(env, KV_STATS_WEEKS, []);
    const news = await readJson(env, KV_NEWS_DATA, null);

    const lastMs = last?.at ? Date.parse(last.at) : NaN;
    const age = Number.isFinite(lastMs) ? Math.max(0, Math.floor((Date.now() - lastMs) / 1000)) : null;

    return new Response(JSON.stringify({
      expectedCron: '*/3 * * * *',
      lastCronSnapshotAt: last?.at || null,
      lastCronJob: last?.job || null,
      liveDataAgeSeconds: age,
      liveDataStale: age === null || age > 25 * 60,
      refreshStatus: liveStatus || { players: 'unknown', running_matches: 'unknown', upcoming_matches: 'unknown' },
      playersBootstrapComplete: !!pst?.complete,
      playerPagesCached: pst?.pages || 0,
      runningMatchesCached: Array.isArray(running) ? running.length : 0,
      upcomingMatchesCached: Array.isArray(upcoming) ? upcoming.length : 0,
      historyWeeks: histWeeks.length,
      statsWeeks: statsWeeks.length,
      pandaTokenSet: !!env.PANDASCORE_TOKEN,
      gridTokenSet: !!env.GRID_TOKEN,
      newsCached: !!news,
      visitorDataRefreshes: false,
    }, null, 2), {
      headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...corsHeaders(origin) },
    });
  }

  if (request.method === 'POST' && (path === '/central' || path === '/live')) {
    if (path === '/central') {
      const series = await env.MATCH_DATA.get(KV_GRID_SERIES) || '[]';
      return new Response(`{"data":{"allSeries":{"edges":${series}}}}`, {
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...corsHeaders(origin) },
      });
    }

    let id = '';
    try { id = String((await request.json())?.variables?.id || ''); } catch (_) {}
    let state = 'null';
    if (/^[\w-]{1,64}$/.test(id)) {
      state = await env.MATCH_DATA.get(GRID_STATE + id) || 'null';
    }
    return new Response(`{"data":{"seriesState":${state}}}`, {
      headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...corsHeaders(origin) },
    });
  }

  if (request.method === 'GET' && path.startsWith('/csgo/')) {
    const page = Math.max(1, parseInt(url.searchParams.get('page') || '1', 10) || 1);

    if (path.startsWith('/csgo/teams/')) {
      const teamId = path.split('/')[3];
      const fresh = await env.MATCH_DATA.get(`team_roster_${teamId}`);
      const stale = fresh ? null : await env.MATCH_DATA.get(`team_roster_stale_${teamId}`);
      if (!fresh && !stale) {
        return new Response(JSON.stringify({ error: 'No cached roster exists' }), {
          status: 404,
          headers: { 'Content-Type': 'application/json', ...corsHeaders(origin) },
        });
      }
      return new Response(fresh || stale, {
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=60', ...corsHeaders(origin) },
      });
    }

    if (path.includes('/players')) {
      const raw = await env.MATCH_DATA.get(`${PLAYERS_P}${page}`);
      return new Response(raw || '[]', {
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=60', ...corsHeaders(origin) },
      });
    }

    if (path.includes('/matches/running')) {
      const raw = await env.MATCH_DATA.get(KV_LIVE_RUNNING);
      return new Response(raw || '[]', {
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...corsHeaders(origin) },
      });
    }

    if (path.includes('/matches/upcoming')) {
      const raw = await env.MATCH_DATA.get(KV_LIVE_UPCOMING);
      return new Response(raw || '[]', {
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...corsHeaders(origin) },
      });
    }

    if (path.includes('/matches/past')) {
      const weeks = await readJson(env, KV_HIST_WEEKS, []);
      const wk = weeks[page - 1];
      const raw = wk === undefined ? null : await env.MATCH_DATA.get(HIST_W + wk);
      return new Response(raw || '[]', {
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=60', ...corsHeaders(origin) },
      });
    }

    if (path.includes('/player-stats')) {
      const weeks = await readJson(env, KV_STATS_WEEKS, []);
      const wk = weeks[page - 1];
      const raw = wk === undefined ? null : await env.MATCH_DATA.get(STATS_W + wk);
      return new Response(raw || '[]', {
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=60', ...corsHeaders(origin) },
      });
    }

    if (path.includes('/season-totals')) {
      const parts = [];
      for (let i = 0; i < SEASON_BUCKETS; i++) {
        const raw = await env.MATCH_DATA.get(SEASON_B + i);
        if (raw && raw.length > 2) parts.push(raw.slice(1, -1));
      }
      return new Response(`[${parts.join(',')}]`, {
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...corsHeaders(origin) },
      });
    }

    return new Response('Not found', { status: 404, headers: corsHeaders(origin) });
  }

  if (request.method === 'GET' && path === '/news') {
    const news = await readJson(env, KV_NEWS_DATA, { items: [] });
    return new Response(JSON.stringify(news.items || []), {
      headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=300', ...corsHeaders(origin) },
    });
  }

  return new Response('Method not allowed', { status: 405, headers: corsHeaders(origin) });
}

export default {
  async fetch(request, env) {
    return handleFetch(request, env);
  },
  async scheduled(event, env, ctx) {
    ctx.waitUntil(handleScheduled(env, event.scheduledTime));
  },
};
