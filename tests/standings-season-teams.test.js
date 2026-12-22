const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const source = fs.readFileSync(require.resolve('../server.js'), 'utf8');
const winnerFunctions = source.slice(source.indexOf('function gameWinnerSide('), source.indexOf('/** Validate and normalise a game_time'));
const standingsSource = source.slice(source.indexOf('async function calcStandings('), source.indexOf('// ── Standings ──'));

function setup({ games = [], scheduled = [], membership = [], overrides = [] } = {}) {
  const teams = [
    { id: 1, name: 'Played', conference: 'Default' },
    { id: 2, name: 'Opponent' },
    { id: 3, name: 'Assigned' },
    { id: 4, name: 'Other season' },
    { id: 5, name: 'Scheduled' },
    { id: 6, name: 'Roster' },
    { id: 7, name: 'Stats' },
  ];
  const db = { prepare(sql) {
    return {
      async all(...args) {
        if (sql.includes('UNION SELECT team_id FROM season_rosters')) {
          assert.deepEqual(args, [42, 42, 42, 42, 42]);
          return membership;
        }
        if (sql.includes("status = 'scheduled'")) return scheduled;
        if (sql.includes("status IN ('complete','forfeit')") && sql.includes('SELECT * FROM games')) return games;
        if (sql.includes('FROM season_team_conf')) return overrides;
        if (sql.includes('SELECT * FROM teams')) return teams;
        return [];
      },
      async get() { return undefined; },
    };
  } };
  const ctx = vm.createContext({ db });
  vm.runInContext(winnerFunctions + standingsSource, ctx);
  return ctx;
}

test('season standings include every assigned, scheduled, rostered, and stats team with zero records', async () => {
  const ctx = setup({
    scheduled: [{ home_team_id: 1, away_team_id: 5 }],
    membership: [1, 3, 5, 6, 7].map(team_id => ({ team_id })),
    overrides: [{ team_id: 3, conference: 'East', division: 'Atlantic' }],
  });
  const teams = await ctx.calcStandings(42, { includeSeasonTeams: true });
  assert.deepEqual(Array.from(teams, t => t.id).sort(), [1, 3, 5, 6, 7]);
  const assigned = teams.find(t => t.id === 3);
  assert.deepEqual([assigned.gp, assigned.w, assigned.l, assigned.otl, assigned.pts, assigned.gf, assigned.ga], [0, 0, 0, 0, 0, 0, 0]);
  assert.equal(assigned.conference, 'East');
  assert.equal(assigned.division, 'Atlantic');
  assert.equal(assigned.clinch, undefined);
  assert.equal(teams.find(t => t.id === 5).remaining, 1);
});

test('existing results remain intact and playoff seeding retains its previous scope', async () => {
  const ctx = setup({
    games: [{ home_team_id: 1, away_team_id: 2, home_score: 3, away_score: 1, status: 'complete' }],
    membership: [1, 2, 3].map(team_id => ({ team_id })),
  });
  const display = await ctx.calcStandings(42, { includeSeasonTeams: true });
  assert.equal(display.find(t => t.id === 1).pts, 2);
  assert.equal(display.find(t => t.id === 2).l, 1);
  assert.equal(display.find(t => t.id === 3).gp, 0);
  const seeding = await ctx.calcStandings(42);
  assert.deepEqual(Array.from(seeding, t => t.id).sort(), [1, 2]);
});

test('public standings endpoint requests all season teams', async () => {
  let handler, options;
  const db = { prepare() { return { async get() {}, async all() { return []; } }; } };
  const ctx = vm.createContext({
    db,
    app: { get(_path, fn) { handler = fn; } },
    calcStandings: async (_id, value) => { options = value; return []; },
  });
  const start = source.indexOf("app.get('/api/standings'");
  const end = source.indexOf('// GET /api/seasons/:id/teams', start);
  vm.runInContext(source.slice(start, end), ctx);
  await handler({ query: { season_id: '42' } }, { json() {} });
  assert.equal(options.includeSeasonTeams, true);
});
