const test = require('node:test');
const assert = require('node:assert/strict');
const { calculatePlayerOfWeek, category } = require('../player-of-week');

const today = new Date('2025-01-21T18:00:00Z');
const row = (game_id, game_date, player_name, position, stats = {}) => ({
  game_id, game_date, player_name, position, game_status: 'complete', team_name: 'Team', ...stats,
});

test('uses only games at each position and rewards the correct strengths', () => {
  const rows = [
    ...[1, 2, 3].map(id => row(id, '2025-01-06', 'Alex', 'C', { goals: 2, assists: 1 })),
    ...[4, 5, 6].map(id => row(id, '2025-01-07', 'Alex', 'LD', { blocked_shots: 4, takeaways: 2, interceptions: 1 })),
    ...[7, 8, 9].map(id => row(id, '2025-01-07', 'Blair', 'RW', { goals: 1, assists: 1 })),
    ...[10, 11, 12].map(id => row(id, '2025-01-08', 'Blair', 'RD', { goals: 2 })),
    ...[13, 14, 15].map(id => row(id, '2025-01-08', 'Casey', 'G', { shots_against: 20, saves: 19, goals_against: 1, toi: 1200, goalie_otw: 1 })),
    ...[16, 17, 18].map(id => row(id, '2025-01-09', 'Other', 'G', { shots_against: 10, saves: 7, goals_against: 3, toi: 1200 })),
    row(19, '2025-01-09', 'False', 'LW', { goals: 50, playoff_series_id: 1 }),
  ];
  const week = calculatePlayerOfWeek(rows, today)[0];
  assert.equal(week.start, '2025-01-06');
  assert.equal(week.winners.forward.player_name, 'Alex');
  assert.equal(week.winners.forward.games, 3);
  assert.deepEqual(week.winners.forward.stats, { goals: 6, assists: 3, points: 9 });
  assert.equal(week.winners.defense.player_name, 'Alex');
  assert.equal(week.winners.defense.games, 3);
  assert.deepEqual(week.winners.defense.stats, { blocked_shots: 12, takeaways: 6, interceptions: 3 });
  assert.equal(week.winners.goalie.player_name, 'Casey');
  assert.deepEqual(week.winners.goalie.stats, { save_pct: .95, gaa: 3, wins: 3, losses: 0, otl: 0 });
  assert.equal(week.provisional, false);
});

test('bad stats reduce scores, ties are deterministic, and missing goalie data is ineligible', () => {
  const weeks = calculatePlayerOfWeek([
    ...[1, 2, 3].map(id => row(id, '2025-01-06', 'Zed', 'F', { goals: 1, giveaways: 2 })),
    ...[4, 5, 6].map(id => row(id, '2025-01-06', 'Amy', 'LW', { goals: 1 })),
    ...[7, 8, 9].map(id => row(id, '2025-01-06', 'Beth', 'C', { goals: 1 })),
    ...[10, 11, 12].map(id => row(id, '2025-01-06', 'Nobody', 'G', { shots_against: 0 })),
  ], today);
  assert.equal(weeks[0].winners.forward.player_name, 'Amy');
  assert.equal(weeks[0].winners.goalie, null);
});

test('week boundaries, gaps, provisional weeks and scheduled empty current week', () => {
  const rows = [
    row(1, '2025-01-05', 'Alex', 'C', { goals: 1 }),
    ...[2, 4, 5].map(id => row(id, '2025-01-20', 'Beth', 'C', { goals: 1 })),
    row(3, '2025-01-22', 'Future', 'C', { goals: 100 }),
  ];
  const weeks = calculatePlayerOfWeek(rows, today);
  assert.deepEqual(weeks.map(w => w.start), ['2024-12-30', '2025-01-06', '2025-01-13', '2025-01-20']);
  assert.equal(weeks[1].winners.forward, null);
  assert.equal(weeks[3].winners.forward.player_name, 'Beth');
  assert.equal(weeks[3].provisional, true);
  assert.equal(calculatePlayerOfWeek(rows.slice(0, 1), today, '2025-01-25').length, 4);
  assert.deepEqual(calculatePlayerOfWeek([], today), []);
});

test('requires three distinct games in the same position, including goalie games without shots', () => {
  const rows = [
    row(1, '2025-01-06', 'Alex', 'C', { goals: 99 }),
    row(1, '2025-01-06', 'Alex', 'C', { goals: 99 }),
    row(2, '2025-01-06', 'Alex', 'C', { goals: 99 }),
    row(3, '2025-01-06', 'Alex', 'D', { goals: 99 }),
    ...[4, 5, 6].map(id => row(id, '2025-01-06', 'Beth', 'RW', { goals: 1 })),
    row(7, '2025-01-06', 'Goalie', 'G', { shots_against: 10, saves: 9, goals_against: 1, toi: 1200, goalie_wins: 1 }),
    row(8, '2025-01-06', 'Goalie', 'G', { shots_against: 5, saves: 4, goals_against: 1, toi: 1200, goalie_losses: 1 }),
    row(9, '2025-01-06', 'Goalie', 'G', { shots_against: 0, saves: 0, toi: 0, goalie_otl: 1 }),
  ];
  const week = calculatePlayerOfWeek(rows, today)[0];
  assert.equal(week.winners.forward.player_name, 'Beth');
  assert.equal(week.winners.defense, null);
  assert.equal(week.winners.goalie.games, 3);
  assert.equal(week.winners.goalie.stats.gaa, null);
  assert.deepEqual([week.winners.goalie.stats.wins, week.winners.goalie.stats.losses, week.winners.goalie.stats.otl], [1, 1, 1]);
});

test('uses the team from the latest qualifying game, even when input is out of order', () => {
  const week = calculatePlayerOfWeek([
    row(3, '2025-01-08', 'Alex', 'C', { team_id: 2, team_name: 'New', team_logo_url: '/new.png', team_color1: '#abc', team_color2: '#123456' }),
    row(1, '2025-01-06', 'Alex', 'C', { team_id: 1, team_name: 'Old' }),
    row(2, '2025-01-07', 'Alex', 'C', { team_id: 1, team_name: 'Old' }),
  ], today)[0];
  assert.deepEqual(week.winners.forward.team, { id: 2, name: 'New', logo_url: '/new.png', color1: '#abc', color2: '#123456' });
});

test('classifies known positions and refuses unspecified positions', () => {
  assert.equal(category('defenseMen'), 'defense');
  assert.equal(category('leftWing'), 'forward');
  assert.equal(category('goalie'), 'goalie');
  assert.equal(category(''), null);
});
