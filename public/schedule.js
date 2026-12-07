const API = '/api';

// Save percentage: display as hockey-standard decimal, e.g. .922
function pct3(v) {
  if (v === null || v === undefined) return '–';
  const num = Number(v);
  const frac = num > 1 ? num / 100 : num;
  return frac.toFixed(3).replace(/^0(?=\.)/, '');
}

let isAdmin = false;
let activeGameId = null;       // game detail
let activePickerGameId = null; // picker
let allGames = [];
let currentPickerMatches = [];
let currentPickerSelected = new Set();
let scheduleTeamFilter = '';   // team id (as string) or '' for all
let scheduleTimeFilter = 'all'; // 'all' | 'upcoming' | '15days'
let scheduleStatusFilter = 'all';
let _filterSeasonId = null;
try {
  const _sf = JSON.parse(sessionStorage.getItem('scheduleFilters') || 'null');
  if (_sf && _sf.time) scheduleTimeFilter = _sf.time;
  if (_sf && ['all', 'complete', 'incomplete', 'rescheduled', 'forfeit'].includes(_sf.status)) scheduleStatusFilter = _sf.status;
} catch {}
function saveScheduleFilters() {
  try {
    sessionStorage.setItem('scheduleFilters', JSON.stringify({
      season: _filterSeasonId, team: scheduleTeamFilter, time: scheduleTimeFilter, status: scheduleStatusFilter,
    }));
  } catch {}
}

// ── Schedule filter helpers ────────────────────────────────────────────────

function applyScheduleFilters(games) {
  let out = games;
  if (scheduleTeamFilter) {
    const tid = Number(scheduleTeamFilter);
    out = out.filter(g => g.home_team_id === tid || g.away_team_id === tid);
  }
  if (scheduleStatusFilter !== 'all') {
    out = out.filter(g => {
      const forfeited = g.status === 'forfeit' || (g.status === 'complete' && g.is_forfeit);
      if (scheduleStatusFilter === 'forfeit') return !!forfeited;
      if (scheduleStatusFilter === 'complete') return g.status === 'complete' && !forfeited;
      if (scheduleStatusFilter === 'incomplete') return g.status === 'scheduled' || g.status === 'incomplete';
      return g.status === 'rescheduled';
    });
  }
  if (scheduleTimeFilter === 'upcoming') {
    out = out.filter(g => g.status === 'scheduled');
  } else if (scheduleTimeFilter === '15days') {
    const today = new Date(); today.setHours(0, 0, 0, 0);
    const lo = new Date(today); lo.setDate(lo.getDate() - 15);
    const hi = new Date(today); hi.setDate(hi.getDate() + 15);
    const loStr = lo.toISOString().split('T')[0];
    const hiStr = hi.toISOString().split('T')[0];
    out = out.filter(g => displayGameDate(g) >= loStr && displayGameDate(g) <= hiStr);
  }
  return out;
}

function populateTeamFilter(games) {
  const sel = document.getElementById('schedule-team-filter');
  if (!sel) return;
  const seen = new Set();
  const teams = [];
  for (const g of games) {
    if (!seen.has(g.home_team_id)) { seen.add(g.home_team_id); teams.push({ id: g.home_team_id, name: g.home_team_name }); }
    if (!seen.has(g.away_team_id)) { seen.add(g.away_team_id); teams.push({ id: g.away_team_id, name: g.away_team_name }); }
  }
  teams.sort((a, b) => (a.name || '').localeCompare(b.name || ''));
  sel.innerHTML = '<option value="">All Teams</option>' +
    teams.map(t => `<option value="${t.id}">${t.name}</option>`).join('');
  sel.value = scheduleTeamFilter;
  if (sel.value !== scheduleTeamFilter) { sel.value = ''; scheduleTeamFilter = ''; }
}

function renderSchedule() {
  // Compute total playoff rounds from the FULL (unfiltered) game list so that
  // round labels (Quarterfinals / Semifinals / Final) remain correct even when
  // the view is filtered down to a single team's games.
  const allPlayoffNums = allGames
    .filter(g => g.playoff_round_number != null && g.playoff_round_number > 0)
    .map(g => g.playoff_round_number);
  const totalRoundsHint = allPlayoffNums.length ? Math.max(...allPlayoffNums) : undefined;
  const filtered = applyScheduleFilters(allGames);
  if (allGames.length && !filtered.length) {
    document.getElementById('schedule-root').innerHTML = '<p style="color:#8b949e;">No games match the current filters. <button type="button" class="btn-secondary" onclick="clearScheduleFilters()">Show all games</button></p>';
    return;
  }
  renderScheduleSection('schedule-root', filtered, totalRoundsHint);
}

function clearScheduleFilters() {
  scheduleTeamFilter = '';
  scheduleTimeFilter = 'all';
  scheduleStatusFilter = 'all';
  document.getElementById('schedule-team-filter').value = '';
  document.getElementById('schedule-time-filter').value = 'all';
  document.getElementById('schedule-status-filter').value = 'all';
  saveScheduleFilters();
  renderSchedule();
}

// ── Admin helpers ──────────────────────────────────────────────────────────

function getAdminToken() {
  return localStorage.getItem('ehl_admin_token') || '';
}

function adminHeaders() {
  return { 'Content-Type': 'application/json', 'X-Admin-Token': getAdminToken() };
}

async function checkAdmin() {
  try {
    const res = await fetch(`${API}/auth/status`, {
      headers: { 'X-Admin-Token': getAdminToken() },
    });
    const data = await res.json();
    // data.loggedIn is only true for active admin sessions (owner / game_admin)
    isAdmin = (data.loggedIn && !!data.role) || false;
  } catch { isAdmin = false; }
  document.getElementById('admin-bar').style.display = isAdmin ? '' : 'none';
}

async function adminLogout() {
  await fetch(`${API}/auth/logout`, {
    method: 'POST',
    headers: { 'X-Admin-Token': getAdminToken() },
  }).catch(() => {});
  localStorage.removeItem('ehl_admin_token');
  window.location.reload();
}

// ── Badge helpers ──────────────────────────────────────────────────────────

function resultBadge(r) {
  if (r === 'W' || r === 'OTW') return `<span class="badge badge-win">${r}</span>`;
  if (r === 'L' || r === 'OTL') return `<span class="badge badge-loss">${r}</span>`;
  return `<span class="badge badge-tie">${r}</span>`;
}

function capScoreDifferential(homeScore, awayScore, maxDiff = 7) {
  let h = parseInt(homeScore, 10);
  let a = parseInt(awayScore, 10);
  if (isNaN(h)) h = 0;
  if (isNaN(a)) a = 0;
  if (h - a > maxDiff) return { home_score: a + maxDiff, away_score: a };
  if (a - h > maxDiff) return { home_score: h, away_score: h + maxDiff };
  return { home_score: h, away_score: a };
}

function formatGameScore(g) {
  if (g.status !== 'complete' && g.status !== 'forfeit') return '–';
  const capped = g.status === 'forfeit' || g.is_forfeit ? { home_score: g.home_score, away_score: g.away_score } : capScoreDifferential(g.home_score, g.away_score);
  const otBadge = g.is_overtime ? ' <span style="color:#e3b341;font-size:0.75rem;font-weight:700;letter-spacing:0.04em;">OT</span>' : '';
  const h = capped.home_score, a = capped.away_score;
  const winner = gameWinnerSide(g);
  const hs = winner === 'home' ? `<strong>${h}</strong>` : h;
  const as = winner === 'away' ? `<strong>${a}</strong>` : a;
  return `${hs} – ${as}${otBadge}`;
}

function statusBadge(s, isForfeit) {
  if (s === 'forfeit' || (s === 'complete' && isForfeit)) return '<span class="status-badge status-forfeit">🏳 Forfeit</span>';
  if (s === 'complete') return '<span class="status-badge status-complete">✓ Final</span>';
  if (s === 'rescheduled') return '<span class="status-badge status-scheduled">Rescheduled</span>';
  return '<span class="status-badge status-scheduled">Scheduled</span>';
}

function formatToi(s) {
  if (!s) return '0:00';
  const m = Math.floor(s / 60), sec = Math.round(s % 60);
  return m + ':' + String(sec).padStart(2, '0');
}

// game-stats.js (loaded before this file) provides GameStats.renderTeamPanel

// Compact version for inside the EA picker (kept separate – small, no need for full shared module)
function renderPickerPlayerStats(players) {
  if (!players || players.length === 0) return '<p style="color:#8b949e;font-size:0.8rem;">No player data.</p>';
  const posOrder = { G: 0, C: 1, LW: 2, RW: 3, LD: 4, RD: 5 };
  const sorted = [...players].sort((a, b) => (posOrder[a.position] ?? 9) - (posOrder[b.position] ?? 9));
  const skaters = sorted.filter(p => p.position !== 'G');
  const goalies  = sorted.filter(p => p.position === 'G');
  let html = '';
  if (skaters.length > 0) {
    html += `<table><thead><tr>
      <th>Pos</th><th>Player</th><th>G</th><th>A</th><th>PTS</th>
      <th>+/-</th><th>SOG</th><th>HIT</th><th>BS</th><th>PIM</th><th>TOI</th>
    </tr></thead><tbody>${skaters.map(p => `<tr>
      <td>${p.position||'–'}</td><td>${p.name}</td>
      <td>${p.goals}</td><td>${p.assists}</td><td><strong>${p.points}</strong></td>
      <td>${p.plusMinus >= 0 ? '+' : ''}${p.plusMinus}</td>
      <td>${p.shots}</td><td>${p.hits}</td><td>${p.blockedShots}</td>
      <td>${p.pim}</td><td>${formatToi(p.toi)}</td>
    </tr>`).join('')}</tbody></table>`;
  }
  if (goalies.length > 0) {
    html += `<table style="margin-top:0.4rem;"><thead><tr>
      <th>Player</th><th>G</th><th>A</th><th>SA</th><th>GA</th><th>SV%</th>
    </tr></thead><tbody>${goalies.map(p => `<tr>
      <td>${p.name}</td><td>${p.goals||0}</td><td>${p.assists||0}</td>
      <td>${p.shotsAgainst}</td><td>${p.goalsAgainst}</td>
      <td>${p.savesPct !== null && p.savesPct !== undefined ? pct3(p.savesPct) : (p.shotsAgainst > 0 ? pct3(p.saves / p.shotsAgainst) : '–')}</td>
    </tr>`).join('')}</tbody></table>`;
  }
  return html;
}

// ── Schedule table ─────────────────────────────────────────────────────────

async function loadSchedule() {
  const sid = SeasonSelector.getSelectedSeasonId();

  const root = document.getElementById('schedule-root');
  if (!root) return;

  if (!sid) {
    root.innerHTML = '<p style="color:#8b949e">Select a league and season above to view the schedule.</p>';
    allGames = [];
    scheduleTeamFilter = '';
    populateTeamFilter([]);
    return;
  }

  try {
    const res = await fetch(`${API}/games?season_id=${sid}`);
    allGames = res.ok ? await res.json() : [];
  } catch { allGames = []; }

  // Keep the team filter for the same season; reset it when the season changes
  if (String(sid) !== String(_filterSeasonId)) {
    scheduleTeamFilter = '';
    _filterSeasonId = sid;
    try {
      const saved = JSON.parse(sessionStorage.getItem('scheduleFilters') || 'null');
      if (saved && String(saved.season) === String(sid)) scheduleTeamFilter = saved.team || '';
    } catch {}
  }

  populateTeamFilter(allGames);
  saveScheduleFilters();
  renderSchedule();

  // Check for ?g= URL param to auto-open a game
  const params = new URLSearchParams(window.location.search);
  const gParam = params.get('g');
  if (gParam) {
    const gId = parseInt(gParam, 10);
    if (allGames.find(g => g.id === gId)) await openGameDetail(gId);
  }
}

// Format "YYYY-MM-DD" → "Monday, March 1"
function formatDateHeader(dateStr) {
  const [year, month, day] = dateStr.split('-').map(Number);
  return new Date(year, month - 1, day).toLocaleDateString('en-US', {
    weekday: 'long', month: 'long', day: 'numeric',
  });
}

// Round label (mirrors the playoffs.js roundName helper)
function playoffRoundLabel(roundNum, totalRounds) {
  if (roundNum === totalRounds) return '🏆 Final';
  if (roundNum === totalRounds - 1) return 'Semifinals';
  if (roundNum === totalRounds - 2) return 'Quarterfinals';
  return `Round ${roundNum}`;
}

function formatGameTime(dateStr, timeStr) {
  if (!timeStr) return '';
  try {
    const local = GameTime.toLocal(dateStr, timeStr);
    return new Date(`${local.date}T${local.time}:00`).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  } catch { return timeStr; }
}

function currentLocalTimeHHMM() {
  return GameTime.localParts(new Date()).time;
}

function displayGameDate(game) {
  if (!game.game_time) return game.date;
  try { return GameTime.toLocal(game.date, game.game_time).date; }
  catch { return game.date; }
}

function buildGameRow(g) {
  return `
    <tr class="game-row" id="game-row-${g.id}" data-game-id="${g.id}"
      onclick="if(!event.target.closest('button')){window.location.href='game.html?id=${g.id}'}"
      style="cursor:pointer;">
      <td>${displayGameDate(g)}${g.game_time ? `<br><span style="color:#8b949e;font-size:0.78rem;">${formatGameTime(g.date, g.game_time)}</span>` : ''}</td>
      <td>${g.home_logo ? `<img src="${g.home_logo}" style="width:22px;height:22px;object-fit:contain;vertical-align:middle;margin-right:0.3rem;border-radius:3px;" />` : ''}${g.home_team_name}</td>
      <td>${formatGameScore(g)}</td>
      <td>${g.away_logo ? `<img src="${g.away_logo}" style="width:22px;height:22px;object-fit:contain;vertical-align:middle;margin-right:0.3rem;border-radius:3px;" />` : ''}${g.away_team_name}</td>
      <td id="status-cell-${g.id}">${statusBadge(g.status, g.is_forfeit)}</td>
      ${isAdmin ? `
      <td id="ea-status-${g.id}">
        ${g.ea_match_id
          ? `<span class="ea-badge ea-badge-linked">🔗 Linked</span>`
          : `<span class="ea-badge ea-badge-unlinked">Not linked</span>`}
      </td>
      <td>
        <button class="btn-secondary" style="font-size:0.82rem;padding:0.3rem 0.7rem;"
          onclick="togglePicker(${g.id}, event)">
          Pick EA Match
        </button>
        <button class="btn-danger" style="font-size:0.82rem;padding:0.3rem 0.7rem;margin-left:0.25rem;"
          onclick="deleteGame(${g.id}, event)">
          Delete
        </button>
      </td>` : ''}
    </tr>`;
}

function buildGameTable(games) {
  if (!games || games.length === 0) return '';
  // Group by date (API already returns in ASC order, but sort locally as a safety guard)
  const byDate = {};
  for (const g of games) {
    const date = displayGameDate(g);
    if (!byDate[date]) byDate[date] = [];
    byDate[date].push(g);
  }
  const thead = `<thead><tr>
    <th>Date</th><th>Home Team</th><th>Score</th><th>Away Team</th><th>Status</th>
    ${isAdmin ? '<th>EA Match</th><th>Actions</th>' : ''}
  </tr></thead>`;
  let html = '';
  for (const date of Object.keys(byDate).sort()) {
    html += `<div class="schedule-date-header">${formatDateHeader(date)}</div>`;
    html += `<div class="table-scroll-wrap schedule-table-wrap" style="margin-bottom:0.25rem;"><table class="schedule-section-table">${thead}<tbody>`;
    html += byDate[date].slice().sort((a, b) => String(a.date).localeCompare(String(b.date)) || String(a.game_time || '').localeCompare(String(b.game_time || ''))).map(buildGameRow).join('');
    html += '</tbody></table></div>';
  }
  return html;
}

function renderScheduleSection(containerId, games, totalRoundsHint) {
  const root = document.getElementById(containerId);
  if (!root) return;
  if (!games || games.length === 0) {
    root.innerHTML = '<p style="color:#8b949e;">No games scheduled yet.</p>';
    return;
  }

  // Detect if any games belong to a numbered playoff round
  const hasPlayoffRounds = games.some(g => g.playoff_round_number != null && g.playoff_round_number > 0);

  if (!hasPlayoffRounds) {
    // Regular season: just group by date
    root.innerHTML = buildGameTable(games);
    return;
  }

  // Playoff season: group by round first, then by date within each round
  const byRound = {};
  for (const g of games) {
    const r = g.playoff_round_number ?? 0;
    if (!byRound[r]) byRound[r] = [];
    byRound[r].push(g);
  }
  const roundNumbers = Object.keys(byRound).map(Number).sort((a, b) => a - b);
  const playoffRounds = roundNumbers.filter(r => r > 0);
  // Use the hint (derived from the full season game list) so round labels remain
  // correct even when the view is filtered down to a single team's games.
  const totalRounds = totalRoundsHint || (playoffRounds.length > 0 ? Math.max(...playoffRounds) : 1);

  let html = '';
  for (const r of roundNumbers) {
    const label = r === 0 ? 'Other Games' : playoffRoundLabel(r, totalRounds);
    html += `<div class="schedule-round-header">${label}</div>`;
    html += buildGameTable(byRound[r]);
  }
  root.innerHTML = html;
}

// ── Game Detail Panel ──────────────────────────────────────────────────────

async function toggleGameDetail(gameId, event) {
  if (event && event.target.closest('button')) return; // let buttons handle themselves
  if (activeGameId === gameId) {
    closeGameDetail();
    return;
  }
  await openGameDetail(gameId);
}

function closeGameDetail() {
  document.getElementById('game-detail').classList.add('hidden');
  if (activeGameId) {
    const row = document.getElementById(`game-row-${activeGameId}`);
    if (row) row.classList.remove('selected');
  }
  activeGameId = null;
}

async function openGameDetail(gameId) {
  closePicker();
  if (activeGameId) {
    const prev = document.getElementById(`game-row-${activeGameId}`);
    if (prev) prev.classList.remove('selected');
  }
  activeGameId = gameId;

  const row = document.getElementById(`game-row-${gameId}`);
  if (row) row.classList.add('selected');

  const game = allGames.find(g => g.id === gameId);
  const panel = document.getElementById('game-detail');
  const body = document.getElementById('detail-body');
  const title = document.getElementById('detail-title');
  const subtitle = document.getElementById('detail-subtitle');

  title.textContent = game ? `${game.home_team_name} vs ${game.away_team_name}` : 'Game Details';
  subtitle.textContent = game ? game.date : '';
  body.innerHTML = '<p class="picker-loading">Loading game stats…</p>';

  // Move the panel to appear right after the table-wrapper div of the clicked row
  if (row) {
    const tableWrapper = row.closest('div[style*="overflow"]') || row.closest('div');
    if (tableWrapper) tableWrapper.after(panel);
  }

  panel.classList.remove('hidden');
  panel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });

  // Admin buttons
  const pickBtn = document.getElementById('detail-pick-btn');
  const completeBtn = document.getElementById('detail-complete-btn');
  const forfeitBtn = document.getElementById('detail-forfeit-btn');
  if (pickBtn) pickBtn.style.display = isAdmin ? '' : 'none';
  if (completeBtn) completeBtn.style.display = (isAdmin && game && game.status !== 'complete') ? '' : 'none';
  if (forfeitBtn) forfeitBtn.style.display = (isAdmin && game) ? '' : 'none';
  if (pickBtn) pickBtn.dataset.gameId = gameId;
  if (completeBtn) completeBtn.dataset.gameId = gameId;
  if (forfeitBtn) forfeitBtn.dataset.gameId = gameId;

  try {
    const res = await fetch(`${API}/games/${gameId}/stats?_t=${Date.now()}`, {
      headers: adminHeaders(),
      cache: 'no-store',
    });
    if (!res.ok) { body.innerHTML = '<p class="picker-error">Failed to load game stats.</p>'; return; }
    const data = await res.json();
    renderGameDetail(data);
  } catch (err) {
    body.innerHTML = `<p class="picker-error">Error: ${err.message}</p>`;
  }
}

function renderGameDetail(data) {
  const body = document.getElementById('detail-body');
  const { game, home_players, away_players, has_stats } = data;

  const isComplete = game.status === 'complete' || game.status === 'forfeit';
  const finalLabel = isComplete
    ? `<div style="text-align:center;font-size:0.72rem;font-weight:700;letter-spacing:0.1em;color:#8b949e;text-transform:uppercase;padding-bottom:0.2rem;">${game.is_forfeit || game.status === 'forfeit' ? 'FORFEIT' : game.is_overtime ? 'FINAL · OT' : 'FINAL'}</div>`
    : '';

  const capped = game.status === 'forfeit' || game.is_forfeit ? { home_score: game.home_score, away_score: game.away_score } : capScoreDifferential(game.home_score, game.away_score);
  const homeScore = isComplete ? capped.home_score : '–';
  const awayScore = isComplete ? capped.away_score : '–';
  const homeWin = isComplete && gameWinnerSide(game) === 'home';
  const awayWin = isComplete && gameWinnerSide(game) === 'away';

  const logoImg = (team) => team.logo_url
    ? `<img src="${team.logo_url}" style="width:36px;height:36px;object-fit:contain;border-radius:6px;background:#21262d;padding:3px;" alt="${team.name}" />`
    : '';

  // Power play summary from player stats (PP goals / PP opportunities)
  let ppHtml = '';
  if (isComplete && has_stats) {
    const sum = (arr, key) => (arr || []).reduce((t, p) => t + (p[key] || 0), 0);
    const homePPG  = sum(home_players, 'pp_goals');
    const homePPO  = sum(home_players, 'penalties_drawn');
    const awayPPG  = sum(away_players, 'pp_goals');
    const awayPPO  = sum(away_players, 'penalties_drawn');
    ppHtml = `<div style="text-align:center;font-size:0.82rem;color:#8b949e;padding:0.15rem 0 0.5rem;">
      <span style="color:#c9d1d9;font-weight:600;">PP:</span>
      ${game.home_team.name} <strong style="color:#e6edf3;">${homePPG}/${homePPO}</strong>
      &nbsp;·&nbsp;
      ${game.away_team.name} <strong style="color:#e6edf3;">${awayPPG}/${awayPPO}</strong>
    </div>`;
  }

  const hasEaLink = !!(game.ea_match_id);
  const editBtn = isAdmin
    ? `<p style="text-align:center;margin:0.4rem 0 0.2rem;">
         <button aria-label="Edit Stats or Score" onclick="editGameStats(${game.id})" style="padding:0.3rem 0.85rem;background:#21262d;border:1px solid #30363d;border-radius:6px;color:#58a6ff;font-size:0.82rem;cursor:pointer;">
           ✏️ Edit Stats / Score
         </button>
       </p>`
    : '';

  const scoreHtml = `
    ${finalLabel}
    <div class="detail-scoreboard">
      <div style="display:flex;flex-direction:column;align-items:center;gap:0.3rem;">
        ${logoImg(game.home_team)}
        <span class="detail-team-name">${game.home_team.name}</span>
      </div>
      <span class="detail-score-num${homeWin ? ' detail-score-winner' : ''}">${homeScore}</span>
      <span class="detail-vs">–</span>
      <span class="detail-score-num${awayWin ? ' detail-score-winner' : ''}">${awayScore}</span>
      <div style="display:flex;flex-direction:column;align-items:center;gap:0.3rem;">
        ${logoImg(game.away_team)}
        <span class="detail-team-name">${game.away_team.name}</span>
      </div>
    </div>
    ${ppHtml}
    <p style="text-align:center;color:#8b949e;font-size:0.85rem;padding:0.25rem 0 0.25rem;">${game.date} · ${statusBadge(game.status, game.is_forfeit)}</p>
    ${editBtn}`;

  if (!has_stats) {
    body.innerHTML = scoreHtml + `<div class="picker-empty">
      <p>No player stats saved yet${isAdmin ? ' — assign an EA match above to import stats.' : '.'}</p>
    </div>`;
    return;
  }

  body.innerHTML = scoreHtml + GameStats.renderTeamPanel(game.home_team, home_players || [])
                             + GameStats.renderTeamPanel(game.away_team, away_players || []);
}

// Detail panel button delegation
document.getElementById('game-detail').addEventListener('click', e => {
  const btn = e.target.closest('button[data-action]');
  if (!btn) return;
  const gameId = parseInt(btn.dataset.gameId, 10);
  if (btn.dataset.action === 'open-picker') { openPicker(gameId); }
  else if (btn.dataset.action === 'mark-complete') { markComplete(gameId); }
  else if (btn.dataset.action === 'mark-forfeit') { markForfeit(gameId); }
});

async function markComplete(gameId) {
  if (!confirm('Mark this game as complete? It will count in standings and stats.')) return;
  const isOT = confirm('Was this game decided in overtime?');
  try {
    const res = await fetch(`${API}/games/${gameId}`, {
      method: 'PATCH',
      headers: adminHeaders(),
      body: JSON.stringify({ status: 'complete', is_overtime: isOT ? 1 : 0 }),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.error || `HTTP ${res.status}`);
    }
    await refreshGame(gameId);
    await openGameDetail(gameId);
  } catch (err) {
    alert(`Failed to mark game complete: ${err.message}`);
  }
}

async function markForfeit(gameId) {
  const game = allGames.find(g => g.id === gameId);
  if (!game) return;
  const homeWins = confirm(
    `Forfeit: does ${game.home_team_name} win?\n\nOK = ${game.home_team_name} wins\nCancel = ${game.away_team_name} wins`
  );
  if (!confirm(`Confirm: mark this game as a forfeit win for ${homeWins ? game.home_team_name : game.away_team_name}?`)) return;
  try {
    const res = await fetch(`${API}/games/${gameId}`, {
      method: 'PATCH',
      headers: adminHeaders(),
      body: JSON.stringify({ status: 'forfeit', is_forfeit: 1, forfeit_winner: homeWins ? 'home' : 'away' }),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.error || `HTTP ${res.status}`);
    }
    await refreshGame(gameId);
    await openGameDetail(gameId);
  } catch (err) {
    alert(`Failed to record forfeit: ${err.message}`);
  }
}

// ── EA Match Picker ────────────────────────────────────────────────────────

async function togglePicker(gameId, event) {
  event.stopPropagation();
  if (activePickerGameId === gameId) { closePicker(); return; }
  await openPicker(gameId);
}

function closePicker() {
  document.getElementById('ea-picker').classList.add('hidden');
  activePickerGameId = null;
  currentPickerMatches = [];
  currentPickerSelected = new Set();
}

function closePickerAndEditManually(gameId) {
  closePicker();
  editGameStats(gameId);
}

// ── Paste EA JSON fallback ─────────────────────────────────────────────────
// Generates the "Paste EA JSON" UI block used when the EA API is unreachable.
function eaClubMatchesUrl(clubId) {
  return `https://proclubs.ea.com/api/nhl/clubs/matches?matchType=club_private&platform=common-gen5&clubIds=${encodeURIComponent(clubId)}`;
}

function pasteEAJsonUI(gameId) {
  const game = allGames.find(g => g.id === gameId);
  const clubId = game && (pickerSide === 'away' ? game.away_ea_club_id : game.home_ea_club_id);
  const eaLink = eaClubMatchesUrl(clubId).replace(/&/g, '&amp;');
  return `
    <details open style="margin-top:1rem;padding:0.75rem 1rem;background:#0d1117;border:1px solid #30363d;border-radius:8px;">
      <summary style="cursor:pointer;color:#58a6ff;font-size:0.85rem;font-weight:600;">📋 Paste EA JSON manually</summary>
      <p style="color:#8b949e;font-size:0.8rem;margin:0.5rem 0 0.4rem;">
        Open <a href="${eaLink}" target="_blank" rel="noopener noreferrer" style="color:#58a6ff;">this EA API link</a> in your browser, copy the entire JSON response, and paste it below. If EA blocks that link too, enter the stats manually instead.
      </p>
      <textarea id="paste-ea-json" rows="5" placeholder="Paste the EA API JSON response here…" style="width:100%;background:#161b22;border:1px solid #30363d;color:#e6edf3;border-radius:6px;padding:0.5rem;font-size:0.8rem;font-family:monospace;resize:vertical;"></textarea>
      <div style="margin-top:0.5rem;display:flex;gap:0.5rem;align-items:center;">
        <button onclick="submitPastedEAJson(${gameId})" style="padding:0.35rem 0.9rem;background:#1f6feb;border:none;border-radius:6px;color:#fff;cursor:pointer;font-size:0.85rem;">🔄 Process JSON</button>
        <span id="paste-ea-error" style="color:#f85149;font-size:0.8rem;display:none;"></span>
      </div>
    </details>`;
}

function mapEAResultToBadge(result) {
  if (result === '1' || result === 1) return 'W';
  if (result === '2' || result === 2) return 'L';
  if (result === '5' || result === 5) return 'OTL';
  if (result === '6' || result === 6) return 'OTW';
  return String(result ?? '');
}

function readEAField(player, keys) {
  if (!player || typeof player !== 'object' || !Array.isArray(keys)) return undefined;
  for (const k of keys) {
    if (player[k] !== undefined && player[k] !== null && player[k] !== '') return player[k];
    const key = Object.keys(player).find(name => name.toLowerCase() === k.toLowerCase() && player[name] !== undefined && player[name] !== null && player[name] !== '');
    if (key !== undefined) return player[key];
  }
  return undefined;
}

function mapEAPlayerFromRaw(player) {
  const penaltyShots = eaPenaltyShotStats(player);
  const posRaw = String(readEAField(player, ['position', 'pos']) || '');
  const posSorted = String(player?.posSorted ?? '');
  let position = posRaw;
  if (posRaw === 'goalie' || posRaw === '0') position = 'G';
  else if (posRaw === 'center' || posRaw === '1') position = 'C';
  else if (posRaw === 'leftWing' || posRaw === '2') position = 'LW';
  else if (posRaw === 'rightWing' || posRaw === '3') position = 'RW';
  else if (posRaw === 'defenseMen' || posRaw === '4' || posRaw === '5') {
    if (posSorted === '2' || posRaw === '4') position = 'LD';
    else if (posSorted === '1' || posRaw === '5') position = 'RD';
    else position = 'D';
  }

  const goals = Number(readEAField(player, ['goals', 'skgoals'])) || 0;
  const assists = Number(readEAField(player, ['assists', 'skassists'])) || 0;

  const passAttempts = Number(readEAField(player, ['passAttempts', 'skpassattempts'])) || 0;
  const passPct = readEAField(player, ['passPct', 'skpasspct']) != null ? parseFloat(readEAField(player, ['passPct', 'skpasspct'])) : null;
  const passCompletions = passPct !== null ? Math.round(passAttempts * passPct / 100) : 0;

  const offensiveRating = Number(readEAField(player, ['offensiveRating', 'skoffense', 'ratingOffense'])) || 0;
  const defensiveRating = Number(readEAField(player, ['defensiveRating', 'skdefense', 'ratingDefense'])) || 0;
  const teamPlayRating = Number(readEAField(player, ['teamPlayRating', 'skteamplay', 'ratingTeamplay'])) || 0;
  let overallRating = Number(readEAField(player, ['overallRating', 'rating', 'skoverall', 'skrating'])) || 0;
  if (!overallRating && (offensiveRating > 0 || defensiveRating > 0 || teamPlayRating > 0)) {
    overallRating = Math.round((offensiveRating + defensiveRating + teamPlayRating) / 3);
  }

  return {
    name: readEAField(player, ['playerName', 'name']) || 'Unknown',
    position,
    overallRating,
    offensiveRating,
    defensiveRating,
    teamPlayRating,
    goals,
    assists,
    points: goals + assists,
    shots: Number(readEAField(player, ['shots', 'skshots'])) || 0,
    shotAttempts: Number(readEAField(player, ['shotAttempts', 'skshotattempts'])) || 0,
    hits: Number(readEAField(player, ['hits', 'skhits'])) || 0,
    plusMinus: Number(readEAField(player, ['plusMinus', 'skplusmin'])) || 0,
    pim: Number(readEAField(player, ['pim', 'skpim'])) || 0,
    blockedShots: Number(readEAField(player, ['blockedShots', 'skbs', 'skblockedshots'])) || 0,
    ppGoals: Number(readEAField(player, ['ppGoals', 'skppg'])) || 0,
    shGoals: Number(readEAField(player, ['shGoals', 'skshg'])) || 0,
    gwg: Number(readEAField(player, ['gwg', 'skgwg'])) || 0,
    penaltiesDrawn: Number(readEAField(player, ['penaltiesDrawn', 'skpenaltiesdrawn', 'skpd'])) || 0,
    deflections: Number(readEAField(player, ['deflections', 'skdeflections', 'skdfl'])) || 0,
    interceptions: Number(readEAField(player, ['interceptions', 'skinterceptions', 'skint'])) || 0,
    hatTricks: Number(readEAField(player, ['hatTricks', 'skhattricks', 'skht'])) || 0,
    saucerPasses: Number(readEAField(player, ['saucerPasses', 'sksaucerpasses'])) || 0,
    pkClears: Number(readEAField(player, ['pkClears', 'skpkclearzone'])) || 0,
    penaltyShotAttempts: penaltyShots.attempts,
    penaltyShotGa: penaltyShots.goalsAgainst,
    breakawayShots: Number(readEAField(player, ['breakawayShots', 'glbrkshots'])) || 0,
    breakawaySaves: Number(readEAField(player, ['breakawaySaves', 'glbrksaves'])) || 0,
    desperationSaves: Number(readEAField(player, ['desperationSaves', 'gldsaves'])) || 0,
    pokeCheckSaves: Number(readEAField(player, ['pokeCheckSaves', 'glpokechecks'])) || 0,
    takeaways: Number(readEAField(player, ['takeaways', 'sktakeaways'])) || 0,
    giveaways: Number(readEAField(player, ['giveaways', 'skgiveaways'])) || 0,
    possessionSecs: Number(readEAField(player, ['possessionSecs', 'skpossession'])) || 0,
    passAttempts,
    passPct,
    passCompletions,
    faceoffWins: Number(readEAField(player, ['faceoffWins', 'skfow'])) || 0,
    faceoffLosses: Number(readEAField(player, ['faceoffLosses', 'skfol'])) || 0,
    toi: Number(readEAField(player, ['toiseconds', 'sktoi', 'toi'])) || 0,
    saves: Number(readEAField(player, ['saves', 'glsaves'])) || 0,
    savesPct: readEAField(player, ['savesPct', 'glsavepct']) != null ? parseFloat(readEAField(player, ['savesPct', 'glsavepct'])) : null,
    goalsAgainst: Number(readEAField(player, ['goalsAgainst', 'glga'])) || 0,
    shotsAgainst: Number(readEAField(player, ['shotsAgainst', 'glshots'])) || 0,
  };
}

function buildPickerGameData(game) {
  return {
    id: game.id,
    date: game.date,
    status: game.status,
    ea_match_id: game.ea_match_id || null,
    home_team: {
      id: game.home_team_id,
      name: game.home_team_name,
      ea_club_id: game.home_ea_club_id,
    },
    away_team: {
      id: game.away_team_id,
      name: game.away_team_name,
      ea_club_id: game.away_ea_club_id,
    },
  };
}

function eaMatchLocalDate(match) {
  if (!match.timestamp) return match.date || null;
  const date = new Date(Number(match.timestamp) * 1000);
  return Number.isFinite(date.getTime()) ? GameTime.localParts(date).date : null;
}

function processEAMatchesInBrowser(raw, game, side = 'home') {
  if (!Array.isArray(raw) && !Array.isArray(raw?.raw)) throw new Error('EA response must contain a list of matches');
  if (side === 'away') {
    const swapped = { ...game, home_team: game.away_team, away_team: game.home_team };
    return processEAMatchesInBrowser(raw, swapped).map(m => ({
      ...m,
      homeScore: m.awayScore, awayScore: m.homeScore,
      homeShots: m.awayShots, awayShots: m.homeShots,
      players: m.awayPlayers, awayPlayers: m.players,
      result: ({ W: 'L', L: 'W', OTW: 'OTL', OTL: 'OTW' })[m.result] || m.result,
    }));
  }
  const rows = Array.isArray(raw) ? raw : raw.raw;
  const homeClubId = String(game.home_team.ea_club_id || '');
  return rows.map(m => {
    const myClub = m?.clubs?.[homeClubId];
    if (!myClub) return null;
    const oppId = String(myClub.opponentClubId || '');
    if (!oppId) return null;
    const oppClub = m?.clubs?.[oppId];
    const players = Object.values(m?.players?.[homeClubId] || {}).map(mapEAPlayerFromRaw);
    const awayPlayers = Object.values(m?.players?.[oppId] || {}).map(mapEAPlayerFromRaw);
    const isOvertime = String(myClub.result) === '5' || String(myClub.result) === '6'
      || (oppClub && (String(oppClub.result) === '5' || String(oppClub.result) === '6'));
    return {
      matchId: m.matchId,
      timestamp: m.timestamp || 0,
      date: eaMatchLocalDate(m),
      result: mapEAResultToBadge(myClub.result),
      isOvertime,
      homeScore: Number(myClub.score) || 0,
      awayScore: Number(myClub.opponentScore) || 0,
      homeShots: myClub.shots != null ? Number(myClub.shots) : null,
      awayShots: oppClub?.shots != null ? Number(oppClub.shots) : null,
      opponentClubId: oppId,
      opponentClubName: oppClub?.details?.name || `Club ${oppId}`,
      isScheduledOpponent: !!game.away_team.ea_club_id && String(game.away_team.ea_club_id) === oppId,
      players,
      awayPlayers,
    };
  })
    .filter(Boolean)
    .sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));
}

function normalizePlayerKey(player) {
  return String(player?.name || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

function mergePlayerStats(players, useCustomOverall) {
  const merged = new Map();
  const numericKeys = [
    'goals', 'assists', 'points', 'shots', 'hits', 'plusMinus', 'pim', 'blockedShots',
    'shotAttempts', 'takeaways', 'giveaways', 'possessionSecs',
    'passAttempts', 'passCompletions', 'faceoffWins', 'faceoffLosses',
    'ppGoals', 'shGoals', 'gwg', 'penaltiesDrawn', 'deflections', 'interceptions',
    'hatTricks', 'saucerPasses', 'pkClears',
    'toi', 'saves', 'goalsAgainst', 'shotsAgainst',
    'penaltyShotAttempts', 'penaltyShotGa', 'breakawayShots', 'breakawaySaves',
    'desperationSaves', 'pokeCheckSaves',
  ];

  for (const p of players || []) {
    const key = normalizePlayerKey(p);
    if (!key) continue;
    if (!merged.has(key)) {
      merged.set(key, {
        name: p.name || 'Unknown',
        position: p.position || '',
        _matchCount: 0,
        _totalOverall: 0,
        _totalOffensive: 0,
        _totalDefensive: 0,
        _totalTeamPlay: 0,
        overallRating: 0,
        offensiveRating: 0,
        defensiveRating: 0,
        teamPlayRating: 0,
        goals: 0,
        assists: 0,
        points: 0,
        shots: 0,
        shotAttempts: 0,
        hits: 0,
        plusMinus: 0,
        pim: 0,
        blockedShots: 0,
        takeaways: 0,
        giveaways: 0,
        possessionSecs: 0,
        passAttempts: 0,
        passCompletions: 0,
        passPct: null,
        faceoffWins: 0,
        faceoffLosses: 0,
        ppGoals: 0,
        shGoals: 0,
        gwg: 0,
        penaltiesDrawn: 0,
        deflections: 0,
        interceptions: 0,
        hatTricks: 0,
        saucerPasses: 0,
        pkClears: 0,
        toi: 0,
        saves: 0,
        savesPct: null,
        goalsAgainst: 0,
        shotsAgainst: 0,
        penaltyShotAttempts: 0,
        penaltyShotGa: 0,
        breakawayShots: 0,
        breakawaySaves: 0,
        desperationSaves: 0,
        pokeCheckSaves: 0,
      });
    }
    const row = merged.get(key);
    if (!row.position && p.position) row.position = p.position;
    const off = Number(p.offensiveRating) || 0;
    const def = Number(p.defensiveRating) || 0;
    const tpl = Number(p.teamPlayRating) || 0;
    let ovr = Number(p.overallRating) || 0;
    if (!ovr && (off > 0 || def > 0 || tpl > 0)) {
      ovr = (off + def + tpl) / 3;
    }
    if (ovr > 0 || off > 0 || def > 0 || tpl > 0) {
      row._matchCount += 1;
      row._totalOverall += ovr;
      row._totalOffensive += off;
      row._totalDefensive += def;
      row._totalTeamPlay += tpl;
    }
    for (const k of numericKeys) row[k] += Number(p[k]) || 0;
  }

  const out = [...merged.values()];
  for (const p of out) {
    if (useCustomOverall) {
      // Zeroed so the site's own stat-based overall is computed from the merged totals
      p.overallRating = 0;
      p.offensiveRating = 0;
      p.defensiveRating = 0;
      p.teamPlayRating = 0;
    } else if (p._matchCount > 0) {
      p.overallRating = Math.round(p._totalOverall / p._matchCount);
      p.offensiveRating = Math.round(p._totalOffensive / p._matchCount);
      p.defensiveRating = Math.round(p._totalDefensive / p._matchCount);
      p.teamPlayRating = Math.round(p._totalTeamPlay / p._matchCount);
    }
    delete p._matchCount;
    delete p._totalOverall;
    delete p._totalOffensive;
    delete p._totalDefensive;
    delete p._totalTeamPlay;
    p.points = (Number(p.goals) || 0) + (Number(p.assists) || 0);
    p.savesPct = p.shotsAgainst > 0 ? (p.saves / p.shotsAgainst) : null;
    p.passPct = p.passAttempts > 0 ? (p.passCompletions * 100 / p.passAttempts) : null;
  }
  return out;
}

function getSelectedPickerMatches() {
  const indices = [...currentPickerSelected]
    .map(v => Number(v))
    .filter(v => Number.isInteger(v) && v >= 0 && v < currentPickerMatches.length);
  return indices.map(idx => currentPickerMatches[idx]).filter(Boolean);
}

function mergeSelectedMatches() {
  const selected = getSelectedPickerMatches();
  if (selected.length === 0) return null;
  const sumOrNull = (rows, key) => {
    const vals = rows.map(r => r[key]).filter(v => v !== null && v !== undefined);
    if (vals.length === 0) return null;
    return vals.reduce((t, v) => t + (Number(v) || 0), 0);
  };
  return {
    matchIds: selected.map(m => String(m.matchId)),
    isOvertime: selected.some(m => m.isOvertime),
    homeScore: selected.reduce((t, m) => t + (Number(m.homeScore) || 0), 0),
    awayScore: selected.reduce((t, m) => t + (Number(m.awayScore) || 0), 0),
    homeShots: sumOrNull(selected, 'homeShots'),
    awayShots: sumOrNull(selected, 'awayShots'),
    homePlayers: mergePlayerStats(selected.flatMap(m => m.players || []), selected.length > 1),
    awayPlayers: mergePlayerStats(selected.flatMap(m => m.awayPlayers || []), selected.length > 1),
  };
}

async function submitPastedEAJson(gameId) {
  const textarea = document.getElementById('paste-ea-json');
  const errSpan = document.getElementById('paste-ea-error');
  if (!textarea || !textarea.value.trim()) {
    if (errSpan) { errSpan.textContent = 'Please paste the EA JSON first.'; errSpan.style.display = ''; }
    return;
  }
  let rawEa;
  try {
    rawEa = JSON.parse(textarea.value.trim());
  } catch (e) {
    if (errSpan) { errSpan.textContent = 'Invalid JSON — please paste the full response.'; errSpan.style.display = ''; }
    return;
  }
  if (errSpan) errSpan.style.display = 'none';
  try {
    const game = allGames.find(g => g.id === gameId);
    if (!game) throw new Error('Game not found');
    const gameData = buildPickerGameData(game);
    const matches = processEAMatchesInBrowser(rawEa, gameData, pickerSide);
    const data = { game: gameData, matches };
    renderPickerMatches(data, gameId);
  } catch (err) {
    if (errSpan) { errSpan.textContent = `Error: ${err.message}`; errSpan.style.display = ''; }
  }
}

async function importEAFromClipboard(gameId) {
  const errSpan = document.getElementById('paste-ea-error');
  try {
    if (!navigator.clipboard || typeof navigator.clipboard.readText !== 'function') {
      throw new Error('Clipboard access is not available in this browser');
    }
    const txt = (await navigator.clipboard.readText() || '').trim();
    if (!txt) throw new Error('Clipboard is empty');
    const rawEa = JSON.parse(txt);
    const game = allGames.find(g => g.id === gameId);
    if (!game) throw new Error('Game not found');
    const gameData = buildPickerGameData(game);
    const matches = processEAMatchesInBrowser(rawEa, gameData, pickerSide);
    renderPickerMatches({ game: gameData, matches }, gameId);
    if (errSpan) errSpan.style.display = 'none';
  } catch (err) {
    if (errSpan) {
      errSpan.textContent = `Clipboard import failed: ${err.message}`;
      errSpan.style.display = '';
    }
  }
}

async function tryBrowserFetchEA(eaUrl) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const res = await fetch(eaUrl, {
      method: 'GET',
      credentials: 'omit',
      cache: 'no-store',
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`EA request failed (${res.status})`);
    const text = await res.text();
    if (!text || !text.trim()) throw new Error('EA response was empty');
    try {
      return JSON.parse(text);
    } catch {
      throw new Error('EA response was not valid JSON');
    }
  } finally {
    clearTimeout(timer);
  }
}

let pickerSide = 'home';
let pickerRequestId = 0;

function pickerSideBar(game) {
  if (!game || !game.id) return '';
  const showing = pickerSide === 'away' ? game.away_team_name : game.home_team_name;
  const other = pickerSide === 'away' ? game.home_team_name : game.away_team_name;
  return `<div style="padding:0.5rem 1rem 0;display:flex;align-items:center;gap:0.6rem;flex-wrap:wrap;"><span style="font-size:0.82rem;color:#8b949e;">Showing ${showing} matches</span><button class="btn-secondary" data-action="switch-side" data-game-id="${game.id}" style="padding:0.25rem 0.7rem;font-size:0.8rem;">Switch to ${other}</button></div>`;
}

async function openPicker(gameId, side) {
  if (side) pickerSide = side;
  else if (activePickerGameId !== gameId) pickerSide = 'home';
  activePickerGameId = gameId;
  const requestId = ++pickerRequestId;
  const requestedSide = pickerSide;
  const game = allGames.find(g => g.id === gameId);
  const picker = document.getElementById('ea-picker');
  const body = document.getElementById('picker-body');
  const title = document.getElementById('picker-title');
  const subtitle = document.getElementById('picker-subtitle');

  title.textContent = game ? `${game.home_team_name} vs ${game.away_team_name}` : 'EA Matches';
  subtitle.textContent = game ? `Scheduled: ${game.date} · Pick the EA match that corresponds to this game` : '';
  body.innerHTML = '<p class="picker-loading">Loading EA matches…</p>';

  // Place picker after the detail panel (if open) or right after the row's table wrapper
  const detail = document.getElementById('game-detail');
  if (!detail.classList.contains('hidden')) {
    detail.after(picker);
  } else {
    const row = document.getElementById(`game-row-${gameId}`);
    if (row) {
      const tableWrapper = row.closest('div[style*="overflow"]') || row.closest('div');
      if (tableWrapper) tableWrapper.after(picker);
    }
  }

  picker.classList.remove('hidden');
  picker.scrollIntoView({ behavior: 'smooth', block: 'nearest' });

  const sideClubId = game && (pickerSide === 'away' ? game.away_ea_club_id : game.home_ea_club_id);
  if (!sideClubId) {
    body.innerHTML = pickerSideBar(game) + `<p class="picker-error">⚠️ ${pickerSide === 'away' ? 'Away' : 'Home'} team has no EA club ID configured</p>
      <p class="picker-empty">Set the team's EA Club ID in the <a href="admin.html">Admin Panel</a>.</p>`;
    return;
  }

  try {
    const res = await fetch(`${API}/games/${gameId}/ea-matches?side=${requestedSide}`, { cache: 'no-store' });
    const data = await res.json().catch(() => ({}));
    if (requestId !== pickerRequestId || activePickerGameId !== gameId) return;
    if (!res.ok) {
      const error = new Error(data.error || `Failed to load EA matches (HTTP ${res.status})`);
      error.status = res.status;
      throw error;
    }
    renderPickerMatches(data, gameId);
  } catch (err) {
    if (requestId !== pickerRequestId || activePickerGameId !== gameId) return;
    console.error('[EA picker] Failed to load matches:', err);
    if (!err.status || err.status >= 500) {
      body.innerHTML = '<p class="picker-loading">Trying EA directly from your browser…</p>';
      try {
        const raw = await tryBrowserFetchEA(eaClubMatchesUrl(sideClubId));
        if (requestId !== pickerRequestId || activePickerGameId !== gameId) return;
        const gameData = buildPickerGameData(game);
        const matches = processEAMatchesInBrowser(raw, gameData, requestedSide);
        renderPickerMatches({ game: gameData, matches }, gameId);
        return;
      } catch (browserError) {
        if (requestId !== pickerRequestId || activePickerGameId !== gameId) return;
        console.error('[EA picker] Browser fetch failed:', browserError);
      }
    }
    body.innerHTML = pickerSideBar(game) + '<p class="picker-error"></p>' + pasteEAJsonUI(gameId) +
      `<button class="btn-secondary" onclick="closePickerAndEditManually(${gameId})">Enter stats manually</button>`;
    body.querySelector('.picker-error').textContent = err.message || 'Failed to load EA matches.';
  }
}

function renderPickerMatches(data, gameId) {
  const body = document.getElementById('picker-body');
  const { game, matches } = data;
  const currentEaMatchId = game.ea_match_id;
  const linkedIds = new Set(String(currentEaMatchId || '').split(',').map(s => s.trim()).filter(Boolean));
  currentPickerMatches = matches;
  currentPickerSelected = new Set();

  if (matches.length === 0) {
    const sideName = pickerSide === 'away' ? game.away_team.name : game.home_team.name;
    body.innerHTML = pickerSideBar(allGames.find(x => x.id === gameId)) + `<p class="picker-empty">No recent EA private matches found for <strong>${sideName}</strong>. Check that the EA Club ID is correct in the Admin Panel, or enter stats manually.</p>`;
    return;
  }

  const opponent = pickerSide === 'away' ? game.home_team : game.away_team;
  const hint = opponent.ea_club_id
    ? `<p style="color:#8b949e;font-size:0.82rem;padding:0.5rem 1rem 0;">⭐ Highlighted = against ${opponent.name} (scheduled opponent).</p>`
    : `<p style="color:#8b949e;font-size:0.82rem;padding:0.5rem 1rem 0;">Tip: set ${opponent.name}'s EA Club ID to auto-highlight.</p>`;

  const items = matches.map((m, idx) => {
    const isAssigned = linkedIds.has(String(m.matchId));
    const cls = ['ea-match-item', m.isScheduledOpponent ? 'highlight' : '', isAssigned ? 'assigned' : ''].filter(Boolean).join(' ');
    const statsId = `stats-${gameId}-${idx}`;
    const awayStatsId = `away-stats-${gameId}-${idx}`;
    return `
      <div class="${cls}">
        <div class="ea-match-info">
          <label style="display:flex;align-items:center;gap:0.4rem;margin-bottom:0.35rem;font-size:0.8rem;color:#8b949e;">
            <input type="checkbox" data-action="select-match" data-match-idx="${idx}" ${isAssigned ? 'checked' : ''} />
            Select for merged assign
          </label>
          <div class="ea-match-score">
            ${resultBadge(m.result)}
            <span style="margin-left:0.4rem;">${capScoreDifferential(m.homeScore, m.awayScore).home_score} – ${capScoreDifferential(m.homeScore, m.awayScore).away_score}</span>
          </div>
          <div class="ea-match-opponent">vs ${m.opponentClubName}
            ${m.isScheduledOpponent ? '<span class="scheduled-tag">⭐ scheduled opponent</span>' : ''}
          </div>
          <div class="ea-match-meta">${eaMatchLocalDate(m) || 'Unknown date'}
            ${isAssigned ? ' · <strong style="color:#58a6ff;">Currently assigned</strong>' : ''}
          </div>
          ${m.players && m.players.length > 0 ? `
            <button class="ea-match-stats-toggle" data-action="toggle-stats" data-stats-id="${statsId}">
              View home stats (${m.players.length})
            </button>
            <div id="${statsId}" class="ea-player-stats hidden">${renderPickerPlayerStats(m.players)}</div>` : ''}
          ${m.awayPlayers && m.awayPlayers.length > 0 ? `
            <button class="ea-match-stats-toggle" data-action="toggle-stats" data-stats-id="${awayStatsId}" style="margin-left:0.5rem;">
              View away stats (${m.awayPlayers.length})
            </button>
            <div id="${awayStatsId}" class="ea-player-stats hidden">${renderPickerPlayerStats(m.awayPlayers)}</div>` : ''}
        </div>
        <div class="ea-match-actions">
          ${isAssigned
            ? `<button class="btn-clear" data-action="clear" data-game-id="${gameId}">Clear</button>`
            : `<button class="btn-assign" data-action="assign" data-match-idx="${idx}" data-game-id="${gameId}">Assign</button>`}
        </div>
      </div>`;
  }).join('');

  body.innerHTML = pickerSideBar(allGames.find(x => x.id === gameId)) + hint + `
    <div style="padding:0.45rem 1rem 0;display:flex;align-items:center;gap:0.5rem;flex-wrap:wrap;">
      <button class="btn-assign" data-action="assign-selected" data-game-id="${gameId}" style="padding:0.35rem 0.85rem;">Assign selected (merged)</button>
      <button class="btn-secondary" data-action="clear-selected" style="padding:0.35rem 0.85rem;">Clear selection</button>
      <span id="picker-selected-count" style="font-size:0.8rem;color:#8b949e;">0 selected</span>
    </div>
    <div class="ea-match-list">${items}</div>`;

  for (let i = 0; i < matches.length; i++) {
    if (linkedIds.has(String(matches[i].matchId))) currentPickerSelected.add(i);
  }
  updatePickerSelectedCount();
}

function updatePickerSelectedCount() {
  const el = document.getElementById('picker-selected-count');
  if (!el) return;
  el.textContent = `${currentPickerSelected.size} selected`;
}

function toggleStats(statsId, btn) {
  const el = document.getElementById(statsId);
  if (!el) return;
  el.classList.toggle('hidden');
  if (btn) {
    const count = btn.textContent.match(/\d+/)?.[0] || '';
    const isHome = btn.textContent.includes('home');
    const which = isHome ? 'home' : 'away';
    btn.textContent = el.classList.contains('hidden')
      ? `View ${which} stats (${count})`
      : `Hide ${which} stats (${count})`;
  }
}

document.getElementById('ea-picker').addEventListener('click', e => {
  const btn = e.target.closest('button[data-action]');
  if (!btn) return;
  const action = btn.dataset.action;
  if (action === 'assign') {
    const idx = parseInt(btn.dataset.matchIdx, 10);
    const gameId = parseInt(btn.dataset.gameId, 10);
    const m = currentPickerMatches[idx];
    if (m) assignMatch(gameId, m.matchId, m.homeScore, m.awayScore, m.players, m.awayPlayers, m.homeShots, m.awayShots, m.isOvertime ? 1 : 0);
  } else if (action === 'switch-side') {
    openPicker(parseInt(btn.dataset.gameId, 10), pickerSide === 'away' ? 'home' : 'away');
  } else if (action === 'clear') {
    clearAssignment(parseInt(btn.dataset.gameId, 10));
  } else if (action === 'toggle-stats') {
    toggleStats(btn.dataset.statsId, btn);
  } else if (action === 'assign-selected') {
    const gameId = parseInt(btn.dataset.gameId, 10);
    const merged = mergeSelectedMatches();
    if (!merged) {
      alert('Select one or more EA matches first.');
      return;
    }
    assignMatch(
      gameId,
      merged.matchIds.join(','),
      merged.homeScore,
      merged.awayScore,
      merged.homePlayers,
      merged.awayPlayers,
      merged.homeShots,
      merged.awayShots,
      merged.isOvertime ? 1 : 0,
    );
  } else if (action === 'clear-selected') {
    currentPickerSelected.clear();
    document.querySelectorAll('#ea-picker input[data-action="select-match"]').forEach(cb => { cb.checked = false; });
    updatePickerSelectedCount();
  }
});

document.getElementById('ea-picker').addEventListener('change', e => {
  const cb = e.target.closest('input[data-action="select-match"]');
  if (!cb) return;
  const idx = parseInt(cb.dataset.matchIdx, 10);
  if (Number.isNaN(idx)) return;
  if (cb.checked) currentPickerSelected.add(idx);
  else currentPickerSelected.delete(idx);
  updatePickerSelectedCount();
});

// ── Assign / Clear ─────────────────────────────────────────────────────────

async function assignMatch(gameId, matchId, homeScore, awayScore, homePlayers, awayPlayers, homeShots, awayShots, isOvertime) {
  try {
    const capped = capScoreDifferential(homeScore, awayScore);
    const res = await fetch(`${API}/games/${gameId}`, {
      method: 'PATCH',
      headers: adminHeaders(),
      body: JSON.stringify({
        ea_match_id: matchId,
        home_score: capped.home_score,
        away_score: capped.away_score,
        status: 'complete',
        is_forfeit: 0,
        is_overtime: isOvertime !== undefined ? (isOvertime ? 1 : 0) : undefined,
        home_shots: homeShots != null ? homeShots : undefined,
        away_shots: awayShots != null ? awayShots : undefined,
        player_stats: { home_players: homePlayers, away_players: awayPlayers },
      }),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.error || `HTTP ${res.status}`);
    }
    await refreshGame(gameId);
    closePicker(); // close picker so detail is the focus
    await openGameDetail(gameId);
  } catch (err) {
    alert(`Failed to assign EA match: ${err.message}`);
  }
}

async function clearAssignment(gameId) {
  try {
    const res = await fetch(`${API}/games/${gameId}`, {
      method: 'PATCH',
      headers: adminHeaders(),
      body: JSON.stringify({ ea_match_id: null }),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.error || `HTTP ${res.status}`);
    }
    await refreshGame(gameId);
    await openPicker(gameId);
    if (activeGameId === gameId) await openGameDetail(gameId);
  } catch (err) {
    alert(`Failed to clear assignment: ${err.message}`);
  }
}

async function refreshGame(gameId) {
  try {
    const sid = SeasonSelector.getSelectedSeasonId();
    if (!sid) return;
    const res = await fetch(`${API}/games?season_id=${sid}&_t=${Date.now()}`, {
      headers: adminHeaders(),
      cache: 'no-store',
    });
    if (!res.ok) return;
    allGames = await res.json();
    const g = allGames.find(x => x.id === gameId);
    if (!g) return;
    const row = document.getElementById(`game-row-${gameId}`);
    if (row) {
      row.cells[2].innerHTML = formatGameScore(g);
      document.getElementById(`status-cell-${gameId}`).innerHTML = statusBadge(g.status, g.is_forfeit);
      const eaCell = document.getElementById(`ea-status-${gameId}`);
      if (eaCell) eaCell.innerHTML = g.ea_match_id
        ? `<span class="ea-badge ea-badge-linked">🔗 Linked</span>`
        : `<span class="ea-badge ea-badge-unlinked">Not linked</span>`;
    }
  } catch { /* ignore */ }
}

// ── Admin: Add / Delete games ──────────────────────────────────────────────

function showAddGameStatus(msg, ok) {
  const el = document.getElementById('sg-status-msg');
  if (!el) return;
  el.style.display = 'block';
  el.textContent = msg;
  el.style.color = ok ? '#3fb950' : '#f85149';
}

async function populateAddGameTeams() {
  const homeSel = document.getElementById('sg-home');
  const awaySel = document.getElementById('sg-away');
  if (!homeSel || !awaySel) return;
  let teams = [];
  const sid = SeasonSelector.getSelectedSeasonId();
  const isPlayoffSeason = SeasonSelector.getSelectedSeasonIsPlayoff();
  try {
    if (sid && isPlayoffSeason) {
      const r = await fetch(`${API}/playoffs/by-playoff-season/${sid}`);
      if (r.ok) teams = ((await r.json()).teams || []).map(t => ({ id: t.team_id, name: t.name || t.team_name }));
    } else if (sid) {
      const r = await fetch(`${API}/seasons/${sid}/teams`, { headers: adminHeaders() });
      if (r.ok) teams = await r.json();
    }
  } catch { teams = []; }
  if (!teams.length || teams.some(t => !t.name)) {
    try {
      const res = await fetch(`${API}/teams`);
      if (res.ok) {
        const all = await res.json();
        teams = teams.length ? all.filter(t => teams.some(x => x.id === t.id)) : all;
      }
    } catch { /* keep what we have */ }
  }
  const league = SeasonSelector.getSelectedLeagueType();
  const filtered = teams
    .filter(t => !t.league_type || t.league_type === league)
    .sort((a, b) => (a.name || '').localeCompare(b.name || ''));
  const opts = '<option value="">Select team</option>' +
    filtered.map(t => `<option value="${t.id}">${t.name}</option>`).join('');
  homeSel.innerHTML = opts;
  awaySel.innerHTML = opts;
}

function updateAddGameVisibility() {
  const box = document.getElementById('admin-add-game');
  if (!box) return;
  const sid = SeasonSelector.getSelectedSeasonId();
  box.style.display = (isAdmin && sid) ? '' : 'none';
}

async function deleteGame(gameId, event) {
  if (event) event.stopPropagation();
  const game = allGames.find(g => g.id === gameId);
  const matchDesc = game
    ? `${game.home_team_name} vs ${game.away_team_name} (${game.date})`
    : `Game #${gameId}`;
  if (!confirm(`Are you sure you want to delete this match?\n\n${matchDesc}\n\nThis cannot be undone.`)) return;
  try {
    const res = await fetch(`${API}/games/${gameId}`, {
      method: 'DELETE',
      headers: adminHeaders(),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.error || `HTTP ${res.status}`);
    }
    if (activeGameId === gameId) closeGameDetail();
    await loadSchedule();
  } catch (err) {
    alert(`Failed to delete game: ${err.message}`);
  }
}

// ── Init ───────────────────────────────────────────────────────────────────

(async () => {
  await checkAdmin();

  // Wire up schedule filters
  document.getElementById('schedule-team-filter')?.addEventListener('change', e => {
    scheduleTeamFilter = e.target.value;
    saveScheduleFilters();
    renderSchedule();
  });
  const timeSel = document.getElementById('schedule-time-filter');
  if (timeSel) timeSel.value = scheduleTimeFilter;
  timeSel?.addEventListener('change', e => {
    scheduleTimeFilter = e.target.value;
    saveScheduleFilters();
    renderSchedule();
  });
  const statusSel = document.getElementById('schedule-status-filter');
  if (statusSel) statusSel.value = scheduleStatusFilter;
  statusSel?.addEventListener('change', e => {
    scheduleStatusFilter = e.target.value;
    saveScheduleFilters();
    renderSchedule();
  });

  // Wire up the shared game-stats-editor so that after saving it refreshes
  // the inline game detail panel on this page instead of navigating away.
  window._gseOnSave = async (gameId) => {
    await refreshGame(gameId);
    await openGameDetail(gameId);
  };

  const addGameStatus = document.getElementById('sg-status');
  const addGameWinner = document.getElementById('sg-forfeit-winner');
  const updateForfeitWinner = () => {
    const isForfeit = addGameStatus.value === 'forfeit';
    document.getElementById('sg-forfeit-wrap').style.display = isForfeit ? 'flex' : 'none';
    addGameWinner.required = isForfeit;
  };
  addGameStatus.addEventListener('change', updateForfeitWinner);
  updateForfeitWinner();

  // Wire up admin "Add Game" form
  document.getElementById('schedule-game-form')?.addEventListener('submit', async e => {
    e.preventDefault();
    const season_id = SeasonSelector.getSelectedSeasonId();
    if (!season_id) { showAddGameStatus('Select a season first.', false); return; }
    const date = document.getElementById('sg-date').value;
    const home_team_id = document.getElementById('sg-home').value;
    const away_team_id = document.getElementById('sg-away').value;
    if (!date || !home_team_id || !away_team_id) { showAddGameStatus('Date, home and away teams are required.', false); return; }
    if (home_team_id === away_team_id) { showAddGameStatus('Home and away teams must differ.', false); return; }
    const home_score = parseInt(document.getElementById('sg-home-score').value, 10) || 0;
    const away_score = parseInt(document.getElementById('sg-away-score').value, 10) || 0;
    const status = document.getElementById('sg-status').value;
    const forfeit_winner = status === 'forfeit' ? addGameWinner.value : null;
    if (status === 'forfeit' && !['home', 'away'].includes(forfeit_winner)) { showAddGameStatus('Select the forfeit winner.', false); return; }
    const is_overtime = document.getElementById('sg-overtime').checked ? 1 : 0;
    const timeInput = document.getElementById('sg-time');
    const localTime = (timeInput && timeInput.value) ? timeInput.value : currentLocalTimeHHMM();
    try {
      const eastern = GameTime.toEastern(date, localTime);
      const res = await fetch(`${API}/games`, {
        method: 'POST',
        headers: adminHeaders(),
        body: JSON.stringify({ date: eastern.date, home_team_id, away_team_id, home_score, away_score, season_id, status, is_overtime, game_time: eastern.time, forfeit_winner }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || `HTTP ${res.status}`);
      }
      e.target.reset();
      updateForfeitWinner();
      if (timeInput) timeInput.value = currentLocalTimeHHMM();
      showAddGameStatus('✅ Game added.', true);
      await loadSchedule();
    } catch (err) {
      showAddGameStatus(`Failed to add game: ${err.message}`, false);
    }
  });

  try {
    await SeasonSelector.init('season-selector-container', { noAllTime: true, preferPlayoffActive: true });
    SeasonSelector.onSeasonChange(async () => {
      closePicker();
      closeGameDetail();
      await loadSchedule();
      updateAddGameVisibility();
      if (isAdmin) await populateAddGameTeams();
    });
    await loadSchedule();
    updateAddGameVisibility();
    if (isAdmin) await populateAddGameTeams();
    const timeInput = document.getElementById('sg-time');
    if (timeInput && !timeInput.value) timeInput.value = currentLocalTimeHHMM();
  } catch (err) {
    console.error('[schedule] init error:', err);
    const root = document.getElementById('schedule-root');
    if (root) root.innerHTML = '<p style="color:#f85149;">Failed to load schedule. Please refresh the page.</p>';
  }
})();
