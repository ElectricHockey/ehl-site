(function () {
  const root = document.getElementById('mgr-root');
  const token = localStorage.getItem('ehl_player_token');
  const headers = { 'Content-Type': 'application/json', 'X-Player-Token': token || '', 'X-Admin-Token': localStorage.getItem('ehl_admin_token') || '' };
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const f1 = v => (v == null ? '–' : Number(v).toFixed(2));
  const pm = v => (v > 0 ? `+${v}` : String(v));

  let data = { ballots: [] };
  let selectedLeague = null;
  const candidates = {};
  const leagueKey = b => b.league_type === 'threes' || b.league_type === 'sixes' ? b.league_type : 'other';
  const leagueName = key => key === 'threes' ? "3's" : key === 'sixes' ? "6's" : 'Other';

  const colsByKey = {};
  function fmt(v, f) {
    if (v == null) return '-';
    if (f === 'pm') return pm(v);
    if (f === 'dec2') return Number(v).toFixed(2);
    if (f === 'pct1') return Number(v).toFixed(1) + '%';
    if (f === 'pct3') return Number(v).toFixed(3).replace(/^0/, '');
    if (f === 'rank') return '#' + v;
    return esc(v);
  }
  function render() {
    if (!token && !headers['X-Admin-Token']) { root.innerHTML = '<p class="mgr-empty">Log in through the Player Portal to use the Manager panel.</p>'; return; }
    if (!data.eligible) { root.innerHTML = '<p class="mgr-empty">Award voting is available to season owners and GMs, game admins, and moderators.</p>'; return; }
    const leagues = ['threes', 'sixes', 'other'].filter(key => data.ballots.some(b => leagueKey(b) === key));
    if (!leagues.includes(selectedLeague)) {
      const preferred = localStorage.getItem('ehl_league_type');
      selectedLeague = leagues.includes(preferred) ? preferred : leagues[0];
    }
    const visible = data.ballots.filter(b => leagueKey(b) === selectedLeague);
    const selector = leagues.length > 1 ? `<div class="mgr-leagues" role="group" aria-label="Voting league"><span>Voting league</span>${leagues.map(key =>
      `<button type="button" data-league="${key}" aria-pressed="${key === selectedLeague}">${leagueName(key)}</button>`).join('')}</div>` : '';
    root.innerHTML = selector + '<button data-refresh-votes>Refresh voting status</button>' + (visible.length ? visible.map(b => `
      <h2>${esc(b.season_name)} <small style="color:#8b949e;font-weight:400;">— ${esc(({ owner: 'Owner', gm: 'GM', admin: 'Admin', game_admin: 'Game Admin', moderator: 'Moderator' })[b.role] || b.role)}${b.team_name ? ` · ${esc(b.team_name)}` : ''}</small></h2>
      ${b.awards.map(a => card(b, a)).join('') || '<p class="mgr-empty">No votes set up for this season.</p>'}
    `).join('') : '<p class="mgr-empty">There are no award votes open yet. Check back after the admin sets them up.</p>');
  }

  function card(b, a) {
    const id = `${b.season_id}:${a.key}`;
    const list = candidates[id];
    const duplicate = name => list && list.filter(c => c.player_name.toLowerCase() === name.toLowerCase()).length > 1;
    const roleLabel = type => type === 'goalie' ? 'Goalie' : 'Skater';
    let body = '';
    if (list === undefined) body = `<button data-load="${id}">${a.is_open ? 'Show candidates &amp; vote' : 'Show candidates'}</button>`;
    else if (!list) body = '<p class="mgr-empty">Loading…</p>';
    else if (!list.length) body = a.key === 'conn_smythe'
      ? '<p class="mgr-empty">No eligible candidates. Both playoff finalists must be known, and players must meet the minimum games requirement.</p>'
      : '<p class="mgr-empty">No eligible candidates.</p>';
    else {
      const cols = colsByKey[id] || [];
      body = `<p class="mgr-scroll-hint">Swipe sideways to see all stats.</p><div class="mgr-scroll" role="region" aria-label="${esc(a.name)} candidates" tabindex="0"><table class="mgr-table"><thead><tr><th>Player</th><th>Team</th><th>Pos</th>${cols.map(k => `<th>${esc(k.label)}</th>`).join('')}<th></th></tr></thead><tbody>${
        list.map(c => {
          const picked = a.my_vote && a.my_vote.toLowerCase() === c.player_name.toLowerCase()
            && (a.my_vote_type ? a.my_vote_type === c.candidate_type : !duplicate(c.player_name));
          const label = c.player_name + (duplicate(c.player_name) ? ` (${roleLabel(c.candidate_type)})` : '');
          return `<tr class="${picked ? 'picked' : ''}"><td>${esc(label)}</td><td>${esc(c.team_name)}</td><td>${esc(c.position)}</td>${cols.map(k => `<td>${fmt(c.stats && c.stats[k.key], k.fmt)}</td>`).join('')}<td>${
            a.my_vote ? (picked ? 'Voted' : '') : c.can_vote === false ? 'Your team' : `<button data-vote="${id}" data-player="${esc(c.player_name)}" data-candidate-type="${esc(c.candidate_type)}" ${!a.is_open ? 'disabled' : ''} title="${a.is_open ? '' : 'Voting is closed'}">Vote</button>`}</td></tr>`;
        }).join('')}</tbody></table></div>`;
    }
    return `<div class="mgr-card">
      <h3>${esc(a.name)}</h3>
      <p class="mgr-criteria">${esc(a.criteria)}</p>
      ${a.is_open ? '' : '<div class="mgr-closed">Voting is closed.</div>'}
      <p class="mgr-criteria">${a.min_gp ? `Minimum ${a.min_gp} games played. ` : ''}${a.is_open && a.closes_at ? `Voting closes ${esc(new Date(a.closes_at).toLocaleString())}.` : ''}</p>
      <div class="mgr-vote">${a.my_vote ? `Your vote: <strong>${esc(a.my_vote)}${duplicate(a.my_vote) && a.my_vote_type ? ` (${roleLabel(a.my_vote_type)})` : ''}</strong>${duplicate(a.my_vote) && !a.my_vote_type ? ' (position not recorded)' : ''}` : (a.is_open ? 'You have not voted yet.' : '')}</div>
      ${body}</div>`;
  }

  async function load(id) {
    const [sid, key] = id.split(':');
    candidates[id] = null;
    render();
    try {
      const res = await fetch(`/api/manager/voting/${sid}/${key}/candidates`, { headers });
      const j = await res.json();
      candidates[id] = res.ok ? j.candidates : [];
      colsByKey[id] = j.columns || [];
      if (!res.ok) alert(j.error || 'Failed to load candidates');
    } catch { candidates[id] = []; }
    render();
  }

  async function vote(id, player, candidateType) {
    const [sid, key] = id.split(':');
    const res = await fetch(`/api/manager/voting/${sid}/${key}`, { method: 'POST', headers, body: JSON.stringify({ player_name: player, candidate_type: candidateType }) });
    const j = await res.json().catch(() => ({}));
    if (!res.ok) { alert(j.error || 'Vote failed'); return; }
    const b = data.ballots.find(x => String(x.season_id) === sid);
    const a = b && b.awards.find(x => x.key === key);
    if (a) { a.my_vote = j.player_name; a.my_vote_type = j.candidate_type || null; }
    render();
  }

  root.addEventListener('click', e => {
    const t = e.target.closest('button');
    if (!t) return;
    if (t.hasAttribute('data-refresh-votes')) refresh();
    else if (t.dataset.league && data.ballots.some(b => leagueKey(b) === t.dataset.league)) { selectedLeague = t.dataset.league; render(); }
    else if (t.dataset.load) load(t.dataset.load);
    else if (t.dataset.vote) vote(t.dataset.vote, t.dataset.player, t.dataset.candidateType);
  });

  async function refresh() {
    if (!token && !headers['X-Admin-Token']) return render();
    try {
      const res = await fetch('/api/manager/voting', { headers });
      if (!res.ok) throw new Error('Failed to refresh voting status');
      data = await res.json();
      Object.keys(candidates).forEach(id => delete candidates[id]);
    } catch { alert('Failed to refresh voting status'); }
    render();
  }
  refresh();
}());
