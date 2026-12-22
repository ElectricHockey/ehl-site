'use strict';

const { dateMillis, monday } = require('./power-rankings');
const DAY = 86400000;
const WEEK = 7 * DAY;
const MIN_GAMES = 3;
const statFields = ['goals', 'assists', 'blocked_shots', 'takeaways', 'interceptions',
  'saves', 'shots_against', 'goals_against', 'toi', 'goalie_wins', 'goalie_otw', 'goalie_losses', 'goalie_otl'];

const common = {
  shots: 0.15, shot_attempts: -0.05, hits: 0.25, plus_minus: 0.4, pim: -0.3,
  blocked_shots: 0.5, takeaways: 0.5, giveaways: -0.6,
  interceptions: 0.5, pass_completions: 0.05, pass_attempts: -0.05,
  faceoff_wins: 0.15, faceoff_losses: -0.15, penalties_drawn: 0.3,
  deflections: 0.2, pk_clears: 0.3, saucer_passes: 0.05,
  possession_secs: 0.002,
  pp_goals: 0.3, sh_goals: 0.6, gwg: 0.5, hat_tricks: 1,
};
const weights = {
  forward: { ...common, goals: 4, assists: 3 },
  defense: { ...common, goals: 2, assists: 1.5, blocked_shots: 1.5, takeaways: 1.2, interceptions: 1.2 },
  goalie: { goals: 4, assists: 3, saves: 0.4, goals_against: -2, goalie_wins: 2, goalie_otw: 2, goalie_losses: -1,
    goalie_otl: -0.5, shutouts: 3, penalty_shot_attempts: 0.5, penalty_shot_ga: -1.5,
    breakaway_shots: -0.3, breakaway_saves: 0.8, desperation_saves: 0.4, poke_check_saves: 0.4 },
};

function category(position) {
  const p = String(position || '').trim().toUpperCase().replace(/[\s_-]/g, '');
  if (['G', 'GOALIE', 'GOALTENDER'].includes(p)) return 'goalie';
  if (['D', 'LD', 'RD', 'DEFENSE', 'DEFENCE', 'DEFENSEMAN', 'DEFENCEMAN', 'DEFENSEMEN'].includes(p)) return 'defense';
  if (['C', 'LW', 'RW', 'F', 'CENTER', 'CENTRE', 'LEFTWING', 'RIGHTWING', 'FORWARD'].includes(p)) return 'forward';
  return null;
}

function calculatePlayerOfWeek(rows, today = new Date(), scheduledThrough = null) {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(today);
  const part = type => parts.find(p => p.type === type).value;
  const now = dateMillis(`${part('year')}-${part('month')}-${part('day')}`);
  const valid = rows.map(row => ({ ...row, day: dateMillis(row.game_date) }))
    .filter(row => row.day !== null && row.day <= now && ['complete', 'forfeit'].includes(row.game_status) && !row.playoff_series_id);
  if (!valid.length) return [];
  const start = monday(valid.reduce((min, row) => Math.min(min, row.day), Infinity));
  const lastResult = monday(valid.reduce((max, row) => Math.max(max, row.day), -Infinity));
  const scheduledEnd = dateMillis(scheduledThrough);
  const last = scheduledEnd !== null && scheduledEnd >= now ? Math.max(lastResult, monday(now)) : lastResult;
  if ((last - start) / WEEK > 2600) throw new Error('Season game dates span more than 50 years');
  const weeks = [];
  for (let week = start; week <= last; week += WEEK) {
    const groups = { forward: new Map(), defense: new Map(), goalie: new Map() };
    for (const row of valid) {
      if (row.day < week || row.day >= week + WEEK || !row.player_name) continue;
      const type = category(row.position);
      if (!type) continue;
      const key = row.player_name.trim().toLowerCase();
      if (!key) continue;
      let player = groups[type].get(key);
      if (!player) {
        player = { player_name: row.player_name.trim(), score: 0, games: new Set(), team_names: new Set(),
          stats: Object.fromEntries(statFields.map(field => [field, 0])), goalieToiComplete: true, team: null, latestGame: null };
        groups[type].set(key, player);
      }
      if (player.games.has(row.game_id)) continue;
      player.games.add(row.game_id);
      if (row.team_name) player.team_names.add(row.team_name);
      for (const field of statFields) {
        const value = Number(row[field] || 0);
        if (Number.isFinite(value)) player.stats[field] += value;
      }
      if (type === 'goalie' && !(Number(row.toi) > 0)) player.goalieToiComplete = false;
      const currentGame = [row.day, String(row.game_time || ''), Number(row.game_id)];
      const prev = player.latestGame;
      if (row.team_name && (!prev || currentGame[0] > prev[0] ||
        (currentGame[0] === prev[0] && (currentGame[1] > prev[1] ||
          (currentGame[1] === prev[1] && currentGame[2] > prev[2]))))) {
        player.latestGame = currentGame;
        player.team = { id: row.team_id, name: row.team_name, logo_url: row.team_logo_url,
          color1: row.team_color1, color2: row.team_color2 };
      }
      for (const [field, weight] of Object.entries(weights[type])) {
        const value = Number(row[field] || 0);
        if (Number.isFinite(value)) player.score += value * weight;
      }
    }
    const winners = {};
    for (const type of Object.keys(groups)) {
      const best = [...groups[type].values()].filter(player =>
        player.games.size >= MIN_GAMES && (type !== 'goalie' || player.stats.shots_against > 0))
        .sort((a, b) => b.score - a.score ||
        b.games.size - a.games.size || a.player_name.toLowerCase().localeCompare(b.player_name.toLowerCase()))[0];
      if (!best) {
        winners[type] = null;
        continue;
      }
      const stats = best.stats;
      winners[type] = { player_name: best.player_name, games: best.games.size, team: best.team,
        team_names: [...best.team_names], score: Math.round(best.score * 100) / 100,
        stats: type === 'forward' ? { goals: stats.goals, assists: stats.assists, points: stats.goals + stats.assists }
          : type === 'defense' ? { blocked_shots: stats.blocked_shots, takeaways: stats.takeaways, interceptions: stats.interceptions }
            : { save_pct: stats.saves / stats.shots_against,
              gaa: best.goalieToiComplete ? stats.goals_against * 3600 / stats.toi : null,
              wins: stats.goalie_wins + stats.goalie_otw, losses: stats.goalie_losses, otl: stats.goalie_otl } };
    }
    weeks.push({ number: weeks.length + 1, start: new Date(week).toISOString().slice(0, 10),
      end: new Date(week + 6 * DAY).toISOString().slice(0, 10), provisional: week + 6 * DAY >= now, winners });
  }
  return weeks;
}

module.exports = { calculatePlayerOfWeek, category, weights };
