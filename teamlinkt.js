'use strict';
// One-off TeamLinkt (leagues.teamlinkt.com) importer. Converts the league's
// schedule and per-game stats into the JSON shape used by /api/admin/import-mso-json.

const ASSOCIATION_ID = '21011';
const BASE = 'https://leagues.teamlinkt.com';
const SEASONS = [
  { number: 1, id: '25858', name: 'Season 1' },
  { number: 2, id: '34751', name: 'Season 2' },
  { number: 3, id: '36287', name: 'Season 3' },
  { number: 4, id: '38039', name: 'Season 4' },
];

function decode(s) {
  return String(s || '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'").replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').trim();
}

function parseTeamCell(html) {
  const name = String(html || '').match(/<a\b[^>]*>\s*<span\b[^>]*>([\s\S]*?)<\/span>/i);
  const score = String(html || '').match(/\((\d+)\)\s*<\/span>/);
  return { name: name ? decode(name[1]) : '', score: score ? parseInt(score[1], 10) : null };
}

function parseScheduleRow(row) {
  const ev = String(row['2'] || '').match(/\/event\/\d+\/(\d+)/);
  if (!ev) return null;
  const home = parseTeamCell(row['3']);
  const away = parseTeamCell(row['4']);
  if (!home.name || !away.name) return null;
  return {
    eventId: ev[1],
    isPlayoff: /^\s*playoff/i.test(String(row['2']).replace(/<[^>]*>/g, '')),
    date: decode(row['0']),
    home, away,
    homeTeamId: String(row.home_association_team_id || ''),
    awayTeamId: String(row.away_assocation_team_id || ''),
  };
}

function statMap(payload, teamId) {
  const map = {};
  const groups = (((payload.stat_types || {})[teamId] || {}).group) || {};
  for (const g of Object.values(groups)) {
    const info = g.info || {};
    const list = Array.isArray(g.list) ? g.list : Object.values(g.list || {});
    for (const s of list) map[s.id] = { abbr: s.abbreviation, goalie: info.type === 'goalie' || /goalie/i.test(info.name || '') };
  }
  return map;
}

const SKATER_FIELDS = ['PLAYER', 'POS', 'G', 'A', 'S', 'PIM', '+/-', 'HITS', 'FOW', 'FO', 'INT', 'GVA', 'TKA', 'PA', 'PC'];
const GOALIE_FIELDS = ['PLAYER', 'POS', 'G', 'A', 'SA', 'GA', 'SV', 'SV%', 'GAA', 'SO', 'W', 'L', 'OTW', 'OTL'];

/** Returns { skaters: [rows], goalies: [rows] } for a team, rows are arrays [name, ...fields]. */
function teamRows(payload, teamId, won, omitted = new Set(), omitSkaters = false, omittedGoalies = new Set()) {
  const team = (payload.stats || {})[teamId] || {};
  const map = statMap(payload, teamId);
  const skaters = [], goalies = [];
  for (const [pid, player] of Object.entries(team.players || {})) {
    const name = decode(player.name);
    if (!name) continue;
    const sk = {}, gk = {};
    for (const [sid, st] of Object.entries((team.statistic || {})[pid] || {})) {
      const m = map[sid];
      if (!m || !m.abbr) continue;
      const v = parseFloat(st && st.value);
      (m.goalie ? gk : sk)[m.abbr] = isNaN(v) ? 0 : v;
    }
    if ((gk.GGP || 0) > 0 && !omittedGoalies.has(pid)) {
      const sa = gk.SA || 0, ga = gk.GA || 0;
      const saves = gk.SV != null ? gk.SV : Math.max(0, sa - ga);
      goalies.push([name, 'G', 0, 0, sa, ga, saves, sa ? (saves / sa).toFixed(3) : '', '', ga === 0 && sa > 0 ? 'X' : '', won === true ? 'X' : '', won === false ? 'X' : '', '', '']);
    }
    if (!omitSkaters && !omitted.has(pid) && ((sk.SGP || 0) > 0 || Object.keys(sk).some(k => k !== 'SGP' && sk[k]))) {
      const fw = sk.FW || 0, fl = sk.FL || 0;
      skaters.push([name, 'F', sk.G || 0, sk.A || 0, sk.S || 0, sk.PEN || 0, sk['+/-'] || 0, sk.HIT || 0, fw, fw + fl, sk.INT || 0, sk.GVWS || 0, sk.TKSW || 0, sk.PA || 0, sk.PS || 0]);
    }
  }
  return { skaters, goalies };
}

function buildStats(payload, game, checks = {}) {
  const homeWon = game.home.score === game.away.score ? null : game.home.score > game.away.score;
  const rows = (id, won) => teamRows(payload, id, won, checks[id]?.omitted, checks[id]?.omitSkaters, checks[id]?.omittedGoalies);
  const home = rows(game.homeTeamId, homeWon);
  const away = rows(game.awayTeamId, homeWon === null ? null : !homeWon);
  const obj = (fields, h, a) => {
    // The MSO JSON importer reads the first ("away" label) section as the home team.
    const build = rows => { const o = {}; rows.forEach((r, i) => { o[`p${i}`] = r; }); return o; };
    return { _fields: fields, away: build(h), home: build(a) };
  };
  return {
    skaters: obj(SKATER_FIELDS, home.skaters, away.skaters),
    goalies: obj(GOALIE_FIELDS, home.goalies, away.goalies),
  };
}

function inspectGameStats(payload, game) {
  const issues = [];
  const checks = {};
  for (const [teamId, teamInfo, opponent] of [[game.homeTeamId, game.home, game.away], [game.awayTeamId, game.away, game.home]]) {
    const team = (payload.stats || {})[teamId];
    const check = { omitted: new Set(), omitSkaters: false, omittedGoalies: new Set() };
    checks[teamId] = check;
    if (!team) {
      issues.push(`${teamInfo.name}: no player statistics supplied`);
      continue;
    }
    if (!Object.keys(team.players || {}).length) {
      issues.push(`${teamInfo.name}: no player statistics supplied`);
    }
    const map = statMap(payload, teamId);
    const names = new Map(), goalieNames = new Map(), skaters = [];
    for (const [pid, player] of Object.entries(team.players || {})) {
      const sk = {}, gk = {};
      for (const [sid, stat] of Object.entries((team.statistic || {})[pid] || {})) {
        const type = map[sid];
        if (type) (type.goalie ? gk : sk)[type.abbr] = Number(stat.value) || 0;
      }
      const name = decode(player.name);
      if (gk.GGP > 0) {
        const key = name.toLowerCase();
        if (!goalieNames.has(key)) goalieNames.set(key, []);
        goalieNames.get(key).push({ pid, name });
        if (!name || gk.GGP > 1 || (gk.GA || 0) > opponent.score ||
            (gk.SV != null && gk.SA != null && gk.SV > gk.SA)) {
          check.omittedGoalies.add(pid);
          issues.push(`${teamInfo.name}: ${name || 'unnamed goalie'} has inconsistent goalie stats; goalie record omitted`);
        }
      }
      const isSkater = (sk.SGP || 0) > 0 || Object.keys(sk).some(k => k !== 'SGP' && sk[k]);
      if (!isSkater) continue;
      const key = name.toLowerCase();
      if (!name) { check.omitted.add(pid); issues.push(`${teamInfo.name}: unnamed skater omitted`); continue; }
      if (!names.has(key)) names.set(key, []);
      names.get(key).push({ pid, name });
      if (sk.SGP > 1) {
        check.omitted.add(pid);
        issues.push(`${teamInfo.name}: ${name} has ${sk.SGP} games in one game's stats; skater record omitted`);
      }
      skaters.push({ pid, goals: sk.G || 0 });
    }
    for (const entries of names.values()) {
      if (entries.length < 2) continue;
      entries.forEach(entry => check.omitted.add(entry.pid));
      issues.push(`${teamInfo.name}: duplicate skater ${entries[0].name}; ambiguous records omitted`);
    }
    for (const entries of goalieNames.values()) {
      if (entries.length < 2) continue;
      entries.forEach(entry => check.omittedGoalies.add(entry.pid));
      issues.push(`${teamInfo.name}: duplicate goalie ${entries[0].name}; ambiguous records omitted`);
    }
    const goals = skaters.reduce((sum, sk) => sum + (check.omitted.has(sk.pid) ? 0 : sk.goals), 0);
    if (goals > teamInfo.score) {
      check.omitSkaters = true;
      issues.push(`${teamInfo.name}: ${goals} player goals exceed the ${teamInfo.score} team goals; team skater stats omitted`);
    }
  }
  return { issues, checks };
}

function validateGameStats(payload, game) {
  return inspectGameStats(payload, game).issues;
}

/** Assign playoff round numbers: a series starts a new round once either team has finished an earlier series. */
function assignRounds(games) {
  const playoffs = games.filter(g => g.game_type === 'playoff').sort((a, b) => a._ts - b._ts);
  const rounds = new Map(); // team -> round of the last series it played
  const series = new Map(); // pair key -> round
  for (const g of playoffs) {
    const key = [g.home_team, g.away_team].sort().join('\0');
    if (!series.has(key)) {
      const prev = Math.max(rounds.get(g.home_team) || 0, rounds.get(g.away_team) || 0);
      series.set(key, prev + 1);
    }
    const r = series.get(key);
    rounds.set(g.home_team, r);
    rounds.set(g.away_team, r);
    g.playoff_round = `ROUND ${r}`;
  }
}

async function post(path, body, headers) {
  const res = await fetch(BASE + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Requested-With': 'XMLHttpRequest', ...headers },
    body: new URLSearchParams(body).toString(),
  });
  if (!res.ok) throw new Error(`TeamLinkt returned HTTP ${res.status}`);
  return res.json();
}

async function fetchSchedule(seasonId) {
  const rows = [];
  for (let start = 0; ; start += 25) {
    const json = await post(`/leagues/getAllEvents/${ASSOCIATION_ID}`, {
      draw: '1', start: String(start), length: '25', status: 'past', season_id: seasonId, type: 'scores',
      is_league_site: '1', show_team_links: '1', show_games_only: '1', schedule_type: 'regular_season',
    });
    const data = json.data || [];
    rows.push(...data);
    if (!data.length || rows.length >= (json.recordsTotal || 0)) break;
  }
  const seen = new Set();
  return rows.map(parseScheduleRow).filter(g => g && !seen.has(g.eventId) && seen.add(g.eventId));
}

async function fetchGames(seasonId, onProgress) {
  const apiKey = process.env.TEAMLINKT_API_KEY;
  if (!apiKey) throw new Error('TEAMLINKT_API_KEY is not configured');
  const schedule = await fetchSchedule(seasonId);
  const games = new Array(schedule.length);
  const problems = new Array(schedule.length);
  let next = 0;
  await Promise.all(Array.from({ length: 5 }, async () => {
    while (next < schedule.length) {
      const i = next++;
      const g = schedule[i];
      const issues = [];
      if ((g.home.score === null) !== (g.away.score === null)) {
        issues.push('incomplete score; game imported as scheduled without stats');
      }
      const scheduled = g.home.score === null || g.away.score === null;
      let payload = {};
      if (!scheduled) {
        try {
          const json = await post(`/leagues/getPlayerStatsForEvent/${ASSOCIATION_ID}`, { association_event_id: g.eventId }, { 'X-Api-Key': apiKey });
          if (json.code !== 200 || !json.payload || !json.payload.stats) throw new Error('TeamLinkt did not return stats');
          payload = json.payload;
        } catch (err) {
          issues.push(`player stats unavailable: ${err.message}`);
        }
      }
      const inspection = !scheduled && payload.stats ? inspectGameStats(payload, g) : { issues: [], checks: {} };
      problems[i] = issues.concat(inspection.issues);
      const d = new Date(g.date.replace(/^[A-Za-z]+\s+/, '') + ' 12:00:00');
      games[i] = {
        id: `tl${g.eventId}`,
        date: g.date,
        home_team: g.home.name,
        away_team: g.away.name,
        home_score: scheduled ? null : g.home.score,
        away_score: scheduled ? null : g.away.score,
        status: scheduled ? 'scheduled' : 'complete',
        game_type: g.isPlayoff ? 'playoff' : 'regular',
        stats: buildStats(payload, g, inspection.checks),
        _ts: d.getTime(),
      };
      if (onProgress) onProgress(i + 1, schedule.length);
    }
  }));
  const issues = problems.flatMap((entries, i) => (entries || []).map(issue => `Event ${schedule[i].eventId}: ${issue}`));
  assignRounds(games);
  return { games: games.sort((a, b) => a._ts - b._ts).map(g => { delete g._ts; return g; }), warnings: issues };
}

module.exports = { SEASONS, parseScheduleRow, buildStats, inspectGameStats, validateGameStats, assignRounds, fetchGames };
