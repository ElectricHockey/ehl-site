const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

class Element {
  constructor(tag = '') { this.tag = tag; this.children = []; this.events = {}; this.value = ''; this.style = { setProperty() {} }; }
  appendChild(child) { this.children.push(child); return child; }
  replaceChildren(...children) { this.children = children; }
  addEventListener(event, handler) { this.events[event] = handler; }
  setAttribute(name, value) { this[name] = value; }
}
const flush = () => new Promise(resolve => setImmediate(resolve));

test('season changes ignore stale responses and the week selector renders historical movement', async () => {
  const root = new Element();
  const select = new Element();
  let season = 1;
  let onSeasonChange;
  const requests = [];
  const selector = {
    init: async (_id, options) => {
      assert.equal(options.seasonFilter, 'regular');
      assert.equal(options.noAllTime, true);
    },
    getSelectedSeasonId: () => season,
    getSelectedLeagueType: () => 'sixes',
    onSeasonChange: fn => { onSeasonChange = fn; },
  };
  const context = {
    document: {
      getElementById: id => id === 'rankings-root' ? root : select,
      createElement: tag => new Element(tag),
    },
    Option: function (text, value) { this.textContent = text; this.value = value; },
    SeasonSelector: selector,
    fetch: url => new Promise(resolve => requests.push({ url, resolve })),
    console,
  };
  vm.runInNewContext(fs.readFileSync(require.resolve('../public/power-rankings.js'), 'utf8'), context);
  await flush();
  assert.equal(requests[0].url, '/api/power-rankings?season_id=1');
  season = 2;
  onSeasonChange();
  assert.equal(requests[1].url, '/api/power-rankings?season_id=2');
  const result = (weeks) => ({ ok: true, json: async () => ({ weeks }) });
  const team = (name, movement) => ({ id: 2, name, rank: 1, movement, gp: 1, points: 2, score: 90 });
  requests[1].resolve(result([
    { number: 1, start: '2025-01-06', end: '2025-01-12', rankings: [team('First week', null)] },
    { number: 2, start: '2025-01-13', end: '2025-01-19', rankings: [team('Second week', 2)] },
  ]));
  await flush();
  assert.equal(select.value, '1');
  const row = () => root.children[0].children[0].children[1].children[0];
  assert.equal(row().children[1].children[0].children[0].textContent, 'Second week');
  assert.equal(row().children[2]['aria-label'], 'Up 2 places');
  assert.equal(row().children[1].children[0].href, 'team.html?id=2&league=sixes');
  requests[0].resolve(result([{ number: 1, rankings: [team('Stale', null)] }]));
  await flush();
  assert.equal(row().children[1].children[0].children[0].textContent, 'Second week');
  select.value = '0';
  select.events.change();
  assert.equal(row().children[1].children[0].children[0].textContent, 'First week');
  assert.equal(row().children[2]['aria-label'], 'New this week');
});
