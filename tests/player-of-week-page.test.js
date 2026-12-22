const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

class Element {
  constructor() {
    this.children = []; this.events = {}; this.value = ''; this.styles = {};
    this.style = { setProperty: (name, value) => { this.styles[name] = value; } };
  }
  appendChild(child) { this.children.push(child); return child; }
  replaceChildren(...children) { this.children = children; }
  addEventListener(event, fn) { this.events[event] = fn; }
}
const flush = () => new Promise(resolve => setImmediate(resolve));

test('season changes ignore stale results and week picker shows the selected winners', async () => {
  const root = new Element(), select = new Element(), requests = [];
  let season = 1, change;
  const SeasonSelector = {
    init: async (_id, options) => { assert.equal(options.seasonFilter, 'regular'); },
    getSelectedSeasonId: () => season,
    getSelectedLeagueType: () => 'sixes',
    onSeasonChange: fn => { change = fn; },
  };
  vm.runInNewContext(fs.readFileSync(require.resolve('../public/player-of-week.js'), 'utf8'), {
    document: { getElementById: id => id === 'potw-root' ? root : select, createElement: () => new Element() },
    SeasonSelector, URLSearchParams, console,
    Option: function (text, value) { this.textContent = text; this.value = value; },
    fetch: url => new Promise(resolve => requests.push({ url, resolve })),
  });
  await flush();
  season = 2;
  change();
  assert.equal(requests[1].url, '/api/player-of-week?season_id=2');
  const winner = (name, stats) => ({ player_name: name, games: 3, team_names: ['Team'], score: 4,
    team: { name: 'Team', logo_url: '/logo.png', color1: '#123', color2: '#456789' }, stats });
  const forward = name => winner(name, { goals: 2, assists: 3, points: 5 });
  const reply = weeks => ({ ok: true, json: async () => ({ weeks }) });
  requests[1].resolve(reply([
    { number: 1, start: '2025-01-06', end: '2025-01-12', winners: { forward: forward('First') } },
    { number: 2, start: '2025-01-13', end: '2025-01-19', winners: {
      forward: forward('Latest'),
      defense: winner('Defense', { blocked_shots: 4, takeaways: 5, interceptions: 6 }),
      goalie: winner('Goalie', { save_pct: .923, gaa: 2.45, wins: 2, losses: 1, otl: 0 }),
    } },
  ]));
  await flush();
  const card = index => root.children[0].children[index];
  const link = () => card(0).children[1].children[0];
  assert.equal(link().textContent, 'Latest');
  assert.equal(link().href, 'player.html?name=Latest&league=sixes');
  assert.equal(card(0).children[1].children[1].src, '/logo.png');
  assert.equal(card(0).styles['--team-color1'], '17,34,51');
  assert.equal(card(0).styles['--team-color2'], '69,103,137');
  assert.equal(card(0).children[2].textContent, 'Team · 3 GP');
  assert.equal(card(0).children[3].textContent, '2 Goals · 3 Assists · 5 Points');
  assert.equal(card(1).children[3].textContent, '4 Blocks · 5 Takeaways · 6 Interceptions');
  assert.equal(card(2).children[3].textContent, '.923 SV% · 2.45 GAA · 2-1-0 W-L-OTL');
  requests[0].resolve(reply([]));
  await flush();
  assert.equal(link().textContent, 'Latest');
  select.value = '0';
  select.events.change();
  assert.equal(link().textContent, 'First');
});
