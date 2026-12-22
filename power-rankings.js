'use strict';

const DAY = 86400000;
const WEEK = 7 * DAY;

function dateMillis(value) {
  const text = String(value || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return null;
  const time = Date.parse(`${text}T00:00:00Z`);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === text ? time : null;
}

function monday(time) {
  return time - ((new Date(time).getUTCDay() + 6) % 7) * DAY;
}

function calculatePowerRankings(games, teams, today = new Date(), scheduledThrough = null) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(today);
  const part = type => parts.find(p => p.type === type).value;
  const todayDate = dateMillis(`${part('year')}-${part('month')}-${part('day')}`);
  const teamMap = new Map(teams.map(team => [Number(team.id), team]));
  const sortedGames = games.map(g => ({ ...g, day: dateMillis(g.date) }))
    .filter(g => g.day !== null && g.day <= todayDate && ['complete', 'forfeit'].includes(g.status)
      && !g.playoff_series_id && Number(g.home_team_id) !== Number(g.away_team_id)
      && teamMap.has(Number(g.home_team_id)) && teamMap.has(Number(g.away_team_id)))
    .sort((a, b) => a.day - b.day || String(a.game_time || '').localeCompare(String(b.game_time || '')) || Number(a.id) - Number(b.id));
  if (!sortedGames.length) return [];

  const start = monday(sortedGames[0].day);
  const scheduledEnd = dateMillis(scheduledThrough);
  const lastGameWeek = monday(sortedGames[sortedGames.length - 1].day);
  const last = scheduledEnd !== null && scheduledEnd >= todayDate
    ? Math.max(lastGameWeek, monday(todayDate)) : lastGameWeek;
  if ((last - start) / WEEK > 2600) throw new Error('Season game dates span more than 50 years');
  const states = new Map();
  const ensure = id => {
    if (!states.has(id)) states.set(id, { ...teamMap.get(id), gp: 0, wins: 0, losses: 0, otl: 0, points: 0, goal_diff: 0, recent: [] });
    return states.get(id);
  };
  let index = 0;
  let previous = new Map();
  const weeks = [];
  for (let weekStart = start; weekStart <= last; weekStart += WEEK) {
    while (index < sortedGames.length && sortedGames[index].day < weekStart + WEEK) {
      const g = sortedGames[index++];
      const home = ensure(Number(g.home_team_id));
      const away = ensure(Number(g.away_team_id));
      const hs = Number(g.home_score), as = Number(g.away_score);
      if (!Number.isFinite(hs) || !Number.isFinite(as)) throw new Error(`Invalid score for game ${g.id}`);
      const winner = (g.status === 'forfeit' || g.is_forfeit) && ['home', 'away'].includes(g.forfeit_winner)
        ? g.forfeit_winner : hs > as ? 'home' : as > hs ? 'away' : null;
      const diff = Math.max(-7, Math.min(7, hs - as));
      for (const [team, side, gd] of [[home, 'home', diff], [away, 'away', -diff]]) {
        const won = winner === side;
        const tied = winner === null;
        const overtimeLoss = !won && !tied && !!g.is_overtime;
        const pts = won ? 2 : tied || overtimeLoss ? 1 : 0;
        team.gp++;
        if (won) team.wins++;
        else if (overtimeLoss) team.otl++;
        else if (!tied) team.losses++;
        team.points += pts;
        team.goal_diff += gd;
        team.recent.push(pts);
        if (team.recent.length > 5) team.recent.shift();
      }
    }
    const rankings = [...states.values()].map(team => {
      const seasonPct = team.points / (2 * team.gp);
      const recentPct = team.recent.reduce((sum, p) => sum + p, 0) / (2 * team.recent.length);
      const goalScore = (Math.max(-3, Math.min(3, team.goal_diff / team.gp)) + 3) / 6;
      return { id: team.id, name: team.name, logo_url: team.logo_url, color1: team.color1, gp: team.gp,
        wins: team.wins, losses: team.losses, otl: team.otl, points: team.points,
        goal_diff: team.goal_diff, score: 100 * (0.6 * seasonPct + 0.3 * recentPct + 0.1 * goalScore) };
    }).sort((a, b) => b.score - a.score || b.points / b.gp - a.points / a.gp ||
      b.goal_diff / b.gp - a.goal_diff / a.gp || a.name.localeCompare(b.name) || a.id - b.id);
    rankings.forEach((team, i) => {
      team.rank = i + 1;
      team.movement = previous.has(team.id) ? previous.get(team.id) - team.rank : null;
      team.score = Math.round(team.score * 10) / 10;
    });
    previous = new Map(rankings.map(team => [team.id, team.rank]));
    weeks.push({
      number: weeks.length + 1,
      start: new Date(weekStart).toISOString().slice(0, 10),
      end: new Date(weekStart + 6 * DAY).toISOString().slice(0, 10),
      rankings,
    });
  }
  return weeks;
}

module.exports = { calculatePowerRankings, dateMillis, monday };
