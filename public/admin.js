const API = '/api';

// ── Shared helpers ──────────────────────────────────────────────────────────
const typeLabel = lt => lt === 'threes' ? "3's" : lt === 'sixes' ? "6's" : lt || '?';
const VALID_LEAGUES = ['threes', 'sixes'];

function getWorkingLeagueType() {
  const qp = new URLSearchParams(window.location.search).get('league');
  if (VALID_LEAGUES.includes(qp)) {
    localStorage.setItem('ehl_league_type', qp);
    return qp;
  }
  const shared = localStorage.getItem('ehl_league_type');
  return VALID_LEAGUES.includes(shared) ? shared : 'threes';
}

function updateNewTeamGradient() {
  const c1 = document.getElementById('team-color1')?.value || '#1e3a5f';
  const c2 = document.getElementById('team-color2')?.value || '#0d1117';
  const preview = document.getElementById('new-team-gradient-preview');
  if (preview) preview.style.background = `linear-gradient(135deg,${c1},${c2})`;
}

// ── Admin league filter (follows global/top-nav league) ────────────────────
let adminLeagueFilter = getWorkingLeagueType();

// ── Admin season filter (null = all seasons) ───────────────────────────────
let adminSeasonFilter = null;
let adminSearchDebounce = null;
let adminSearchRunId = 0;
let adminGamesSearchCache = null;
const ADMIN_SEARCH_MIN = 2;
const ADMIN_SEARCH_RESULTS_LIMIT = 8;

function setAdminSeason(id) {
  adminSeasonFilter = id ? Number(id) : null;
  adminGamesSearchCache = null;
  // Pre-select in game form season dropdown
  const gameSeason = document.getElementById('game-season');
  if (gameSeason && adminSeasonFilter) gameSeason.value = adminSeasonFilter;
  loadTeams().then(() => loadRoster());
  loadGames();
  loadRegPlayers();
  const rosterTab = document.getElementById('admin-tab-roster');
  if (rosterTab && rosterTab.classList.contains('active')) loadRosterLimits();
  // Reload awards tab if it's currently visible
  const awardsTab = document.getElementById('admin-tab-awards');
  if (awardsTab && awardsTab.classList.contains('active')) loadAwardsTab();
}

function _syncLeagueFormDefaults(league) {
  // Auto-set the season form league type selector
  const seasonType = document.getElementById('season-type');
  if (seasonType) seasonType.value = league;
  // Auto-set the team form league type selector
  const teamLt = document.getElementById('team-league-type');
  if (teamLt) teamLt.value = league;

  const label = document.getElementById('admin-league-current-text');
  if (label) label.textContent = league === 'sixes' ? "6's" : "3's";
  const logo = document.getElementById('admin-league-current-logo');
  if (logo) logo.src = `/api/site-logo?type=${league}`;
}

function getPlayerToken() { return localStorage.getItem('ehl_player_token') || ''; }
function getAdminToken() { return localStorage.getItem('ehl_admin_token') || ''; }
function getAdminRole() { return localStorage.getItem('ehl_admin_role') || ''; }
function adminHeaders() { return { 'X-Admin-Token': getAdminToken() }; }
function adminJsonHeaders() { return { 'Content-Type': 'application/json', 'X-Admin-Token': getAdminToken() }; }

/** Escape a value for safe use inside an HTML attribute (e.g. data-foo="..."). */
function escAttr(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/'/g, '&#39;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function showStatus(msg, isError = false) {
  const el = document.getElementById('status-msg');
  if (!el) return;
  el.textContent = msg;
  el.className = isError ? 'error' : 'success';
}

function previewLogo(input, previewId) {
  const img = document.getElementById(previewId);
  if (!img) return;
  if (input.files && input.files[0]) {
    if (img._objectUrl) URL.revokeObjectURL(img._objectUrl);
    img._objectUrl = URL.createObjectURL(input.files[0]);
    img.src = img._objectUrl;
    img.style.display = 'block';
  } else {
    if (img._objectUrl) { URL.revokeObjectURL(img._objectUrl); img._objectUrl = null; }
    img.style.display = 'none';
  }
}

// ── Auth ──────────────────────────────────────────────────────────────────

// Try the cached admin token first; if stale, exchange the player session for
// an admin token. If the player has no admin access, show the denied message.
async function checkAuth() {
  // 1. Validate existing admin token
  const adminToken = getAdminToken();
  if (adminToken) {
    try {
      const res = await fetch(`${API}/auth/status`, { headers: { 'X-Admin-Token': adminToken } });
      const data = await res.json();
      if (data.loggedIn) {
        localStorage.setItem('ehl_admin_role', data.role);
        localStorage.setItem('ehl_admin_username', data.username);
        showAdminPanel(data.role, data.username);
        return;
      }
    } catch { /* fall through */ }
    // Token is invalid – clear it and try player session below
    localStorage.removeItem('ehl_admin_token');
    localStorage.removeItem('ehl_admin_role');
    localStorage.removeItem('ehl_admin_username');
  }

  // 2. Try to obtain an admin token from the player session
  const playerToken = getPlayerToken();
  if (playerToken) {
    try {
      const res = await fetch(`${API}/auth/login`, {
        method: 'POST',
        headers: { 'X-Player-Token': playerToken },
      });
      if (res.ok) {
        const data = await res.json();
        localStorage.setItem('ehl_admin_token', data.token);
        localStorage.setItem('ehl_admin_role', data.role);
        localStorage.setItem('ehl_admin_username', data.username);
        showAdminPanel(data.role, data.username);
        return;
      }
    } catch { /* fall through */ }
  }

  // 3. Local dev fallback (server returns owner when LOCAL_DEV_AUTO_ADMIN is on)
  try {
    const res = await fetch(`${API}/auth/status`);
    if (res.ok) {
      const data = await res.json();
      if (data.loggedIn) {
        if (data.token) localStorage.setItem('ehl_admin_token', data.token);
        localStorage.setItem('ehl_admin_role', data.role);
        localStorage.setItem('ehl_admin_username', data.username);
        showAdminPanel(data.role, data.username);
        return;
      }
    }
  } catch { /* fall through */ }

  // 4. No valid session found – show access-denied message
  showLoginForm();
}

function showLoginForm() {
  document.getElementById('login-section').style.display = '';
  document.getElementById('admin-panel').style.display = 'none';
  const checking = document.getElementById('access-checking');
  const denied   = document.getElementById('access-denied');
  if (checking) checking.style.display = 'none';
  if (denied)   denied.style.display   = '';
}

function showAdminPanel(role, username) {
  role = role || getAdminRole() || '';
  username = username || localStorage.getItem('ehl_admin_username') || '';
  if (!role) { showLoginForm(); return; } // no role = not an admin
  document.getElementById('login-section').style.display = 'none';
  document.getElementById('admin-panel').style.display = '';

  // Reveal the admin nav link now that access is confirmed
  const navLink = document.getElementById('nav-admin-link');
  if (navLink) navLink.style.display = '';

  // Update logged-in bar
  const roleLabel = role === 'owner' ? '👑 Owner' : '🎮 Game Admin';
  document.getElementById('logged-in-name').textContent = `${roleLabel}: ${username}`;

  // Sync form dropdowns and league badge to the shared top-nav league
  adminLeagueFilter = getWorkingLeagueType();
  _syncLeagueFormDefaults(adminLeagueFilter);

  // Show/hide owner-only tabs
  document.querySelectorAll('.admin-tab-btn[data-owner-only]').forEach(btn => {
    btn.style.display = role === 'owner' ? '' : 'none';
  });

  // Load data and navigate to the appropriate starting tab
  adminGamesSearchCache = null;
  loadTeams();
  loadSeasons();
  loadGames();

  if (role === 'owner') {
    loadPlayers();
    loadRegPlayers();
    loadAdminPlayoffs();
    loadGameAdmins();
    loadModerators();
    loadPendingStaffRoles();
    loadNameChangeRequests();
    showAdminTab('seasons');
    _refreshAdminGlobalSearchIfActive();
  } else {
    // game_admin: games are managed from the Schedule page now
    window.location.href = 'schedule.html';
  }
}

function showAdminTab(name) {
  document.querySelectorAll('.admin-section').forEach(el => el.classList.remove('active'));
  document.querySelectorAll('.admin-tab-btn').forEach(btn =>
    btn.classList.toggle('active', btn.dataset.tab === name)
  );
  const sec = document.getElementById(`admin-tab-${name}`);
  if (sec) sec.classList.add('active');
  if (name === 'roster') loadRosterLimits();
  if (name === 'records-settings') loadRecordsSettings();
  if (name === 'awards') loadAwardsTab();
  if (name === 'game-admins') loadPendingStaffRoles();
  _refreshAdminGlobalSearchIfActive();
}

function _adminSearchQuery() {
  return (document.getElementById('admin-global-search')?.value || '').trim();
}

function _matchAndToggle(nodes, query) {
  let count = 0;
  const samples = [];
  nodes.forEach(node => {
    const text = (node.textContent || '').replace(/\s+/g, ' ').trim();
    const match = !query || text.toLowerCase().includes(query);
    node.style.display = match ? '' : 'none';
    if (match) {
      count++;
      if (samples.length < 2 && text) samples.push(text.slice(0, 90));
    }
  });
  return { count, samples };
}

function _applyAdminGlobalSearchFilter(query) {
  const sections = [
    { label: 'Seasons', tab: 'seasons', nodes: [...document.querySelectorAll('#seasons-list .season-item')] },
    { label: 'Teams', tab: 'teams', nodes: [...document.querySelectorAll('#teams-table tbody tr')] },
    { label: 'Registered Players', tab: 'reg-players', nodes: [...document.querySelectorAll('#reg-players-table tbody tr')] },
    { label: 'Game Admins', tab: 'game-admins', nodes: [...document.querySelectorAll('#game-admins-list tbody tr')] },
  ];
  const found = sections.map(section => {
    const { count, samples } = _matchAndToggle(section.nodes, query);
    return { ...section, count, samples };
  });
  if (adminPlayerGlobalQuery !== query) adminPlayerPage = 0;
  adminPlayerGlobalQuery = query;
  renderAdminPlayers();
  const matches = adminPlayers.filter(p => adminPlayerMatches(p, query));
  found.push({ label: 'Players', tab: 'players', count: matches.length, samples: matches.slice(0, 2).map(p => p.name) });
  return found;
}

async function _searchAdminGames(query) {
  if (!query) return [];
  if (!adminGamesSearchCache) {
    try {
      const res = await fetch(`${API}/games`);
      adminGamesSearchCache = res.ok ? await res.json() : [];
    } catch {
      adminGamesSearchCache = [];
    }
  }
  const seasonNameById = Object.fromEntries((allSeasons || []).map(s => [s.id, s.name]));
  return (adminGamesSearchCache || [])
    .filter(g => {
      const haystack = [
        g.date,
        g.home_team_name,
        g.away_team_name,
        g.status,
        g.season_id ? seasonNameById[g.season_id] : '',
      ].join(' ').toLowerCase();
      return haystack.includes(query);
    })
    .slice(0, 3)
    .map(g => ({
      id: g.id,
      title: `${g.home_team_name} vs ${g.away_team_name}`,
      subtitle: `${g.date} • ${seasonNameById[g.season_id] || `Season #${g.season_id || 'N/A'}`}`,
    }));
}

async function runAdminGlobalSearch(rawQuery, { preserveInput = false } = {}) {
  const input = document.getElementById('admin-global-search');
  const meta = document.getElementById('admin-global-search-meta');
  const results = document.getElementById('admin-global-search-results');
  if (!input || !meta || !results) return;
  if (!preserveInput) input.value = rawQuery ?? '';
  const query = String(rawQuery || '').trim().toLowerCase();
  const runId = ++adminSearchRunId;

  if (query.length < ADMIN_SEARCH_MIN) {
    _applyAdminGlobalSearchFilter('');
    results.style.display = 'none';
    results.className = '';
    results.innerHTML = '';
    meta.textContent = 'Type at least 2 characters to search across admin data.';
    return;
  }

  const localSections = _applyAdminGlobalSearchFilter(query);
  const totalLocal = localSections.reduce((sum, s) => sum + s.count, 0);
  const localHits = localSections
    .filter(s => s.count > 0)
    .slice(0, ADMIN_SEARCH_RESULTS_LIMIT)
    .map(s => `<div class="admin-search-result-row">
      <div class="admin-search-result-copy"><strong>${s.label}</strong> • ${s.count} match${s.count === 1 ? '' : 'es'}</div>
      <button class="btn-secondary" style="padding:0.2rem 0.55rem;font-size:0.76rem;" onclick="adminSearchJump('${s.tab}')">Open</button>
    </div>`);

  const gameHits = await _searchAdminGames(query);
  if (runId !== adminSearchRunId) return;
  const gameHtml = gameHits.map(g => `<div class="admin-search-result-row">
    <div class="admin-search-result-copy"><strong>Game</strong> • ${escAttr(g.title)}<br><span style="color:#8b949e;font-size:0.75rem;">${escAttr(g.subtitle)}</span></div>
    <a class="btn-secondary" href="schedule.html?g=${g.id}" style="padding:0.2rem 0.55rem;font-size:0.76rem;">Open</a>
  </div>`);

  const total = totalLocal + gameHits.length;
  meta.textContent = `${total} result${total === 1 ? '' : 's'} for "${rawQuery.trim()}"`;
  const body = [...localHits, ...gameHtml].slice(0, ADMIN_SEARCH_RESULTS_LIMIT).join('');
  if (body) {
    results.style.display = 'block';
    results.className = 'admin-global-search-results';
    results.innerHTML = body;
  } else {
    results.style.display = 'none';
    results.className = '';
    results.innerHTML = '';
  }
}

function handleAdminGlobalSearchInput(rawQuery) {
  clearTimeout(adminSearchDebounce);
  adminSearchDebounce = setTimeout(() => {
    runAdminGlobalSearch(rawQuery);
  }, 140);
}

function adminSearchJump(tab) {
  showAdminTab(tab);
  const q = _adminSearchQuery();
  if (q.length >= ADMIN_SEARCH_MIN) runAdminGlobalSearch(q, { preserveInput: true });
}

function _refreshAdminGlobalSearchIfActive() {
  const q = _adminSearchQuery();
  if (q.length >= ADMIN_SEARCH_MIN) runAdminGlobalSearch(q, { preserveInput: true });
}

async function adminLogout() {
  await fetch(`${API}/auth/logout`, { method: 'POST', headers: adminHeaders() }).catch(() => {});
  localStorage.removeItem('ehl_admin_token');
  localStorage.removeItem('ehl_admin_role');
  localStorage.removeItem('ehl_admin_username');
  // Hide the admin nav link immediately so it disappears without a page reload
  const navLink = document.getElementById('nav-admin-link');
  if (navLink) navLink.style.display = 'none';
  showLoginForm();
}

// ── Game Admin Management ─────────────────────────────────────────────────

async function loadGameAdmins() {
  const container = document.getElementById('game-admins-list');
  if (!container) return;
  try {
    const res = await fetch(`${API}/admin/game-admins`, { headers: adminHeaders() });
    const admins = await res.json();
    if (!admins.length) {
      container.innerHTML = '<p style="color:#8b949e;font-size:0.88rem;">No game admins yet. Search for a user above to add one.</p>';
      return;
    }
    container.innerHTML = `<div class="admin-table-wrap"><table style="width:100%;max-width:500px;border-collapse:collapse;">
      <thead><tr style="color:#8b949e;font-size:0.82rem;">
        <th style="text-align:left;padding:0.35rem 0.5rem;">Gamertag</th>
        <th style="text-align:left;padding:0.35rem 0.5rem;">Discord</th>
        <th style="padding:0.35rem 0.5rem;"></th>
      </tr></thead>
      <tbody>${admins.map(a => `
        <tr style="border-top:1px solid #21262d;">
          <td style="padding:0.4rem 0.5rem;">${escAttr(a.username)}</td>
          <td style="padding:0.4rem 0.5rem;color:#8b949e;">${escAttr(a.discord || '—')}</td>
          <td style="padding:0.4rem 0.5rem;text-align:right;">
            <button onclick="demoteGameAdmin(${a.id},'${escAttr(a.username)}')"
              style="background:#4b1f1f;color:#f85149;border:1px solid #f85149;border-radius:4px;padding:0.2rem 0.6rem;font-size:0.8rem;cursor:pointer;">
              Remove
            </button>
          </td>
        </tr>`).join('')}
      </tbody>
    </table></div>`;
    _refreshAdminGlobalSearchIfActive();
  } catch { container.innerHTML = '<p style="color:#f85149;font-size:0.88rem;">Failed to load game admins.</p>'; }
}

let _searchTimeout = null;
let _adminSearchId = 0;
async function searchUsersForAdmin() {
  clearTimeout(_searchTimeout);
  const requestId = ++_adminSearchId;
  _searchTimeout = setTimeout(async () => {
    const q = document.getElementById('game-admin-search').value.trim();
    const resultsEl = document.getElementById('game-admin-search-results');
    if (!q) { resultsEl.innerHTML = ''; return; }
    try {
      const [users, players] = await searchStaffCandidates(q);
      if (requestId !== _adminSearchId) return;
      resultsEl.innerHTML = users.map(u => {
        const isAdmin = u.role === 'game_admin';
        const btnLabel = isAdmin ? 'Already admin' : 'Add as game admin';
        const btnStyle = isAdmin
          ? 'background:#21262d;color:#8b949e;border:1px solid #30363d;cursor:default;'
          : 'background:#1f4b2f;color:#3fb950;border:1px solid #3fb950;cursor:pointer;';
        return `<div style="display:flex;align-items:center;gap:0.5rem;padding:0.3rem 0;border-bottom:1px solid #21262d;">
          <span style="flex:1;font-size:0.9rem;">${escAttr(u.username)}</span>
          <span style="color:#8b949e;font-size:0.82rem;">${escAttr(u.discord || '')}</span>
          <button style="${btnStyle}border-radius:4px;padding:0.2rem 0.6rem;font-size:0.8rem;"
            ${isAdmin ? 'disabled' : `onclick="promoteGameAdmin(${u.id},'${escAttr(u.username)}')"`}>
            ${btnLabel}
          </button>
        </div>`;
      }).join('');
      appendPendingCandidates(resultsEl, players, 'game_admin');
      if (!users.length && !players.length) resultsEl.textContent = 'No players or users found.';
    } catch { if (requestId === _adminSearchId) resultsEl.innerHTML = '<p style="color:#f85149;font-size:0.85rem;">Search failed.</p>'; }
  }, 300);
}

async function promoteGameAdmin(userId, username) {
  if (!confirm(`Make "${username}" a game admin? They will be able to log in and enter game results.`)) return;
  const res = await fetch(`${API}/admin/game-admins/${userId}`, { method: 'POST', headers: adminHeaders() });
  if (res.ok) {
    document.getElementById('game-admin-search').value = '';
    document.getElementById('game-admin-search-results').innerHTML = '';
    await loadGameAdmins();
    await loadModerators();
  } else {
    const err = await res.json().catch(() => ({}));
    alert(err.error || 'Failed to promote user');
  }
}

async function demoteGameAdmin(userId, username) {
  if (!confirm(`Remove "${username}" as game admin?`)) return;
  const res = await fetch(`${API}/admin/game-admins/${userId}`, { method: 'DELETE', headers: adminHeaders() });
  if (res.ok) { await loadGameAdmins(); }
  else { const err = await res.json().catch(() => ({})); alert(err.error || 'Failed to remove game admin'); }
}

async function loadModerators() {
  const container = document.getElementById('moderators-list');
  if (!container) return;
  try {
    const res = await fetch(`${API}/admin/moderators`, { headers: adminHeaders() });
    if (!res.ok) throw new Error('Failed to load moderators');
    const users = await res.json();
    container.replaceChildren();
    if (!users.length) { container.textContent = 'No moderators yet.'; return; }
    users.forEach(user => {
      const row = document.createElement('div');
      row.style.cssText = 'display:flex;align-items:center;gap:0.5rem;padding:0.4rem 0;max-width:500px;';
      const name = document.createElement('span');
      name.style.flex = '1';
      name.textContent = user.username;
      const button = document.createElement('button');
      button.textContent = 'Remove';
      button.addEventListener('click', () => changeModerator(user, false));
      row.append(name, button);
      container.appendChild(row);
    });
  } catch {
    container.textContent = 'Failed to load moderators.';
  }
}

let moderatorSearchTimeout;
let moderatorSearchId = 0;
function searchUsersForModerator() {
  clearTimeout(moderatorSearchTimeout);
  const requestId = ++moderatorSearchId;
  const input = document.getElementById('moderator-search');
  const results = document.getElementById('moderator-search-results');
  const q = input.value.trim();
  if (!q) { results.replaceChildren(); return; }
  moderatorSearchTimeout = setTimeout(async () => {
    try {
      const [users, players] = await searchStaffCandidates(q);
      if (requestId !== moderatorSearchId) return;
      results.replaceChildren();
      users.forEach(user => {
        const row = document.createElement('div');
        row.style.cssText = 'display:flex;align-items:center;gap:0.5rem;padding:0.3rem 0;';
        const name = document.createElement('span');
        name.style.flex = '1';
        name.textContent = user.username;
        const button = document.createElement('button');
        button.disabled = user.role === 'moderator' || user.role === 'game_admin';
        button.textContent = user.role === 'moderator' ? 'Already moderator' : user.role === 'game_admin' ? 'Already game admin' : 'Add as moderator';
        button.addEventListener('click', () => changeModerator(user, true));
        row.append(name, button);
        results.appendChild(row);
      });
      appendPendingCandidates(results, players, 'moderator');
      if (!users.length && !players.length) results.textContent = 'No players or users found.';
    } catch {
      if (requestId === moderatorSearchId) results.textContent = 'Search failed.';
    }
  }, 300);
}

async function changeModerator(user, add) {
  if (!confirm(`${add ? 'Make' : 'Remove'} "${user.username}" ${add ? 'a moderator' : 'as moderator'}?`)) return;
  try {
    const res = await fetch(`${API}/admin/moderators/${user.id}`, { method: add ? 'POST' : 'DELETE', headers: adminHeaders() });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Failed to update moderator');
    ++moderatorSearchId;
    document.getElementById('moderator-search').value = '';
    document.getElementById('moderator-search-results').replaceChildren();
    await loadModerators();
  } catch (err) {
    alert(err.message || 'Failed to update moderator');
  }
}

async function searchStaffCandidates(q) {
  const query = encodeURIComponent(q);
  const responses = await Promise.all([
    fetch(`${API}/admin/users/search?q=${query}`, { headers: adminHeaders() }),
    fetch(`${API}/admin/staff-players/search?q=${query}`, { headers: adminHeaders() }),
  ]);
  if (responses.some(res => !res.ok)) throw new Error('Search failed');
  return Promise.all(responses.map(res => res.json()));
}

function appendPendingCandidates(container, players, role) {
  players.forEach(player => {
    const row = document.createElement('div');
    row.style.cssText = 'display:flex;align-items:center;gap:0.5rem;padding:0.3rem 0;';
    const name = document.createElement('span');
    name.style.flex = '1';
    const details = [player.team_name, player.discord, 'unregistered'];
    if (player.role) details.push(`pending ${player.role === 'game_admin' ? 'game admin' : 'moderator'}`);
    name.textContent = `${player.name} (${details.filter(Boolean).join(' · ')})`;
    const button = document.createElement('button');
    button.disabled = player.role === role;
    button.textContent = player.role === role ? 'Already pending' : 'Add pending';
    button.addEventListener('click', () => addPendingStaffRole(player, role));
    row.append(name, button);
    container.appendChild(row);
  });
}

async function addPendingStaffRole(player, role) {
  const label = role === 'game_admin' ? 'game admin' : 'moderator';
  if (!confirm(`Add "${player.name}" as a pending ${label}? Their role activates when they connect the Discord ID set on their player profile.`)) return;
  try {
    const res = await fetch(`${API}/admin/pending-staff-roles/${player.id}`, {
      method: 'POST', headers: adminJsonHeaders(), body: JSON.stringify({ role }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Failed to add pending assignment');
    document.getElementById('game-admin-search').value = '';
    document.getElementById('moderator-search').value = '';
    document.getElementById('game-admin-search-results').replaceChildren();
    document.getElementById('moderator-search-results').replaceChildren();
    ++_adminSearchId;
    ++moderatorSearchId;
    await loadPendingStaffRoles();
  } catch (err) { alert(err.message || 'Failed to add pending assignment'); }
}

async function loadPendingStaffRoles() {
  const container = document.getElementById('pending-staff-list');
  if (!container) return;
  try {
    const res = await fetch(`${API}/admin/pending-staff-roles`, { headers: adminHeaders() });
    if (!res.ok) throw new Error('Failed to load pending assignments');
    const pending = await res.json();
    container.replaceChildren();
    if (!pending.length) { container.textContent = 'No pending assignments.'; return; }
    pending.forEach(player => {
      const row = document.createElement('div');
      row.style.cssText = 'display:flex;align-items:center;gap:0.5rem;padding:0.4rem 0;flex-wrap:wrap;';
      const name = document.createElement('span');
      name.style.flex = '1';
      const state = player.username ? `linked to ${player.username}` : player.discord_id ? 'awaiting Discord connection' : 'add Discord ID in Players';
      name.textContent = `${player.name} — ${player.role === 'game_admin' ? 'Game admin' : 'Moderator'} — ${state}`;
      const activate = document.createElement('button');
      activate.textContent = 'Activate';
      activate.disabled = !player.username;
      activate.addEventListener('click', () => changePendingStaffRole(player, true));
      const remove = document.createElement('button');
      remove.textContent = 'Remove';
      remove.addEventListener('click', () => changePendingStaffRole(player, false));
      row.append(name, activate, remove);
      container.appendChild(row);
    });
  } catch { container.textContent = 'Failed to load pending assignments.'; }
}

async function changePendingStaffRole(player, activate) {
  const question = activate
    ? `Activate the ${player.role === 'game_admin' ? 'game admin' : 'moderator'} role for "${player.username}"?`
    : `Remove the pending assignment for "${player.name}"?`;
  if (!confirm(question)) return;
  try {
    const url = `${API}/admin/pending-staff-roles/${player.id}${activate ? '/activate' : ''}`;
    const res = await fetch(url, { method: activate ? 'POST' : 'DELETE', headers: adminHeaders() });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Failed to update pending assignment');
    await Promise.all([loadPendingStaffRoles(), loadGameAdmins(), loadModerators()]);
  } catch (err) { alert(err.message || 'Failed to update pending assignment'); }
}

// ── Seasons ───────────────────────────────────────────────────────────────

let allSeasons = [];

function orderSeasonsWithPlayoffs(seasons) {
  const playoffs = seasons.filter(s => s.is_playoff);
  const ordered = [], used = new Set();
  for (const season of seasons.filter(s => !s.is_playoff)) {
    for (const playoff of playoffs) {
      if (playoff.parent_season_id === season.id ||
          (playoff.parent_season_id == null && playoff.name === `${season.name} Playoffs`)) {
        ordered.push(playoff);
        used.add(playoff.id);
      }
    }
    ordered.push(season);
  }
  ordered.push(...playoffs.filter(s => !used.has(s.id)));
  return ordered;
}

function populateMsoRosterSeasonSelect(seasons, league) {
  const select = document.getElementById('mso-roster-season');
  if (!select) return;
  const previous = select.value;
  const ordered = orderSeasonsWithPlayoffs(seasons.filter(s => s.league_type === league));
  select.innerHTML = '<option value="">– Select a season –</option>' +
    ordered.map(s => `<option value="${s.id}">${escAttr(s.name)} (${typeLabel(s.league_type)})</option>`).join('');
  if (ordered.some(s => String(s.id) === previous)) select.value = previous;
}

async function loadSeasons() {
  const res = await fetch(`${API}/seasons`, { headers: adminHeaders() });
  allSeasons = await res.json();
  _wireGseAdmin(); // keep GSE season list in sync

  // Filter for display list by selected league
  const filtered = allSeasons.filter(s => !s.league_type || s.league_type === adminLeagueFilter);
  // Group playoff seasons directly above their parent regular season
  const nonPlayoff = filtered.filter(s => !s.is_playoff);
  const playoffSeasons = filtered.filter(s => s.is_playoff);
  const parentMap = new Map();
  for (const ps of playoffSeasons) {
    if (ps.parent_season_id) parentMap.set(ps.parent_season_id, ps);
  }
  const filteredSeasons = [];
  for (const s of nonPlayoff) {
    const ps = parentMap.get(s.id);
    if (ps) { filteredSeasons.push(ps); parentMap.delete(s.id); }
    filteredSeasons.push(s);
  }
  // Append any orphan playoff seasons not matched to a parent
  for (const ps of parentMap.values()) filteredSeasons.push(ps);
  const list = document.getElementById('seasons-list');

  if (filteredSeasons.length === 0) {
    list.innerHTML = `<p style="color:#8b949e;font-size:0.85rem;">No ${adminLeagueFilter === 'threes' ? "3's" : "6's"} seasons yet. Create one above.</p>`;
  } else {
    // Pre-compute the positions of non-playoff seasons so we can correctly
    // disable ▲ / ▼ at the boundaries without counting playoff-only rows.
    const regularIdxs = filteredSeasons.reduce((acc, s, i) => { if (!s.is_playoff) acc.push(i); return acc; }, []);
    list.innerHTML = filteredSeasons.map((s, idx) => {
      const riPos      = regularIdxs.indexOf(idx);
      const upDisabled = (!s.is_playoff && riPos <= 0) ? ' disabled' : '';
      const downDisabled = (!s.is_playoff && riPos >= regularIdxs.length - 1) ? ' disabled' : '';
      const disabledBadge = s.is_disabled
        ? '<span style="background:#3d2020;color:#f85149;border:1px solid #f85149;border-radius:10px;padding:0.1rem 0.45rem;font-size:0.72rem;margin-right:0.25rem;" aria-label="Hidden from public"><span aria-hidden="true">🔒</span> Hidden</span>'
        : '';
      return `
      <div class="season-item" ${!s.is_playoff ? `data-drop-season-id="${s.id}"` : s.parent_season_id && filteredSeasons.some(parent => !parent.is_playoff && parent.id === s.parent_season_id) ? `data-drop-season-id="${s.parent_season_id}" data-playoff="true"` : ''}>
        ${!s.is_playoff ? `<span class="season-drag-handle" data-season-id="${s.id}" aria-hidden="true" title="Drag to reorder">⋮⋮</span>` : ''}
        ${s.is_active ? '<span class="season-active-badge">★ Active</span>' : ''}
        ${s.is_playoff ? '<span style="background:#2d1b00;color:#e3b341;border:1px solid #9e6a03;border-radius:10px;padding:0.1rem 0.45rem;font-size:0.72rem;margin-right:0.25rem;">🏆 Playoffs</span>' : ''}
        ${disabledBadge}
        <strong style="flex:1;">${s.name}</strong>
        <span style="color:#8b949e;font-size:0.8rem;">${typeLabel(s.league_type)}</span>
        ${!s.is_playoff ? `
        <button style="font-size:0.75rem;padding:0.15rem 0.4rem;background:#21262d;border:1px solid #30363d;color:#8b949e;border-radius:4px;cursor:pointer;" onclick="moveSeasonUp(${s.id})"${upDisabled} title="Move up" aria-label="Move ${escAttr(s.name)} up">▲</button>
        <button style="font-size:0.75rem;padding:0.15rem 0.4rem;background:#21262d;border:1px solid #30363d;color:#8b949e;border-radius:4px;cursor:pointer;" onclick="moveSeasonDown(${s.id})"${downDisabled} title="Move down" aria-label="Move ${escAttr(s.name)} down">▼</button>
        ` : ''}
        ${!s.is_active && !s.is_playoff ? `<button class="btn-secondary" style="font-size:0.8rem;padding:0.25rem 0.6rem;" onclick="setActiveSeason(${s.id})">Set Active</button>` : ''}
        ${!s.is_playoff ? `<button class="btn-secondary" style="font-size:0.8rem;padding:0.25rem 0.6rem;" data-manage-conf="${s.id}">Conf/Div</button>` : ''}
        ${!s.is_playoff ? `<button class="btn-secondary" style="font-size:0.8rem;padding:0.25rem 0.6rem;" onclick="managePlayoffLines(${s.id},'${escAttr(s.name)}')">Playoff Lines</button>` : ''}
        <button class="btn-secondary" style="font-size:0.8rem;padding:0.25rem 0.6rem;${s.is_disabled ? 'border-color:#3fb950;color:#3fb950;' : 'border-color:#e3b341;color:#e3b341;'}" onclick="toggleSeasonDisabled(${s.id},${s.is_disabled ? 1 : 0})">${s.is_disabled ? 'Enable' : 'Disable'}</button>
        <button class="btn-danger" style="font-size:0.8rem;padding:0.25rem 0.6rem;" onclick="deleteSeason(${s.id}, ${s.is_playoff ? 'true' : 'false'})">Delete</button>
      </div>`;
    }).join('');
  }

  // Populate season dropdowns in game form – filtered by current league, exclude auto-created playoff seasons
  const regularSeasons = allSeasons.filter(s => !s.is_playoff && (!s.league_type || s.league_type === adminLeagueFilter));
  const seasonOpts = '<option value="">— No Season —</option>' +
    regularSeasons.map(s => `<option value="${s.id}"${s.is_active ? ' selected' : ''}>${s.name} (${typeLabel(s.league_type)})</option>`).join('');
  const gameSeasonSel = document.getElementById('game-season');
  if (gameSeasonSel) gameSeasonSel.innerHTML = seasonOpts;
  // If a season filter is active, keep it selected in the game form
  if (adminSeasonFilter) {
    const gameSeason = document.getElementById('game-season');
    if (gameSeason) gameSeason.value = adminSeasonFilter;
  }

  // Populate the Working Season dropdown in the league bar
  const adminSeasonSel = document.getElementById('admin-season-filter');
  if (adminSeasonSel) {
    const prevVal = adminSeasonSel.value;
    const workingSeasons = orderSeasonsWithPlayoffs(filtered);
    adminSeasonSel.innerHTML = '<option value="">— All Seasons —</option>' +
      workingSeasons.map(s => `<option value="${s.id}">${escAttr(s.name)}</option>`).join('');
    // Restore selection if the season still exists
    if (prevVal && workingSeasons.find(s => String(s.id) === prevVal)) {
      adminSeasonSel.value = prevVal;
    } else if (adminSeasonFilter && workingSeasons.find(s => s.id === adminSeasonFilter)) {
      adminSeasonSel.value = adminSeasonFilter;
    }
  }

  // Populate MSO import season dropdown (all regular seasons, not filtered by league)
  const msoSeasonSelect = document.getElementById('mso-season-select');
  if (msoSeasonSelect) {
    const allRegular = allSeasons.filter(s => !s.is_playoff);
    msoSeasonSelect.innerHTML = '<option value="">– Create new season –</option>' +
      allRegular.map(s => `<option value="${s.id}">${s.name} (${typeLabel(s.league_type)})${s.is_active ? ' ★' : ''}</option>`).join('');
  }

  const tlDest = document.getElementById('tl-dest-season');
  if (tlDest) {
    tlDest.innerHTML = '<option value="">– Create new season –</option>' +
      allSeasons.filter(s => !s.is_playoff).map(s => `<option value="${s.id}">${s.name} (${typeLabel(s.league_type)})${s.is_active ? ' ★' : ''}</option>`).join('');
  }

  const scheduleSeasonSelect = document.getElementById('mso-schedule-season');
  if (scheduleSeasonSelect) {
    const previous = scheduleSeasonSelect.value;
    scheduleSeasonSelect.innerHTML = '<option value="">– Select a season –</option>' +
      allSeasons.map(s => `<option value="${s.id}">${escAttr(s.name)} (${typeLabel(s.league_type)})${s.is_playoff ? ' – Playoffs' : ''}</option>`).join('');
    if (allSeasons.some(s => String(s.id) === previous)) scheduleSeasonSelect.value = previous;
  }

  populateMsoRosterSeasonSelect(allSeasons, adminLeagueFilter);

  // Populate Schedule (Excel/CSV) import season dropdown
  const xlSeasonSelect = document.getElementById('xl-season-select');
  if (xlSeasonSelect) {
    const prev = xlSeasonSelect.value;
    const allRegular = allSeasons.filter(s => !s.is_playoff);
    xlSeasonSelect.innerHTML = '<option value="">– Create new season –</option>' +
      allRegular.map(s => `<option value="${s.id}">${s.name} (${typeLabel(s.league_type)})${s.is_active ? ' ★' : ''}</option>`).join('');
    if (prev && allRegular.some(s => String(s.id) === String(prev))) {
      xlSeasonSelect.value = prev;
    } else {
      const active = allRegular.find(s => s.is_active);
      if (active) xlSeasonSelect.value = String(active.id);
    }
    toggleXlNewSeasonFields();
  }

  // Populate the "Copy from season" dropdown in the create form
  const copyFromSel = document.getElementById('season-copy-from');
  if (copyFromSel) {
    const allRegular = allSeasons.filter(s => !s.is_playoff);
    copyFromSel.innerHTML = '<option value="">— None —</option>' +
      allRegular.map(s => `<option value="${s.id}">${s.name} (${typeLabel(s.league_type)})</option>`).join('');
  }
  _refreshAdminGlobalSearchIfActive();
}

document.getElementById('season-form').addEventListener('submit', async e => {
  e.preventDefault();
  const name = document.getElementById('season-name').value.trim();
  const make_active = document.getElementById('season-active').checked;
  const league_type = document.getElementById('season-type').value;
  const copyFromSel = document.getElementById('season-copy-from');
  const copy_from_season_id = copyFromSel && copyFromSel.value ? Number(copyFromSel.value) : null;
  const copy_teams = copy_from_season_id ? document.getElementById('season-copy-teams').checked : false;
  const copy_rosters = copy_from_season_id ? document.getElementById('season-copy-rosters').checked : false;
  const res = await fetch(`${API}/seasons`, {
    method: 'POST', headers: adminJsonHeaders(),
    body: JSON.stringify({ name, make_active, league_type, copy_from_season_id, copy_teams, copy_rosters }),
  });
  if (res.ok) { e.target.reset(); _updateCopyOptions(); await loadSeasons(); await loadGames(); }
});

// Show/hide copy checkboxes when a source season is selected
function _updateCopyOptions() {
  const copyFromSel = document.getElementById('season-copy-from');
  const copyOpts = document.getElementById('season-copy-options');
  if (copyOpts) {
    const show = !!(copyFromSel && copyFromSel.value);
    copyOpts.style.display = show ? 'flex' : 'none';
  }
}
document.addEventListener('DOMContentLoaded', () => {
  const copyFromSel = document.getElementById('season-copy-from');
  if (copyFromSel) copyFromSel.addEventListener('change', _updateCopyOptions);
});

async function setActiveSeason(id) {
  await fetch(`${API}/seasons/${id}`, { method: 'PATCH', headers: adminJsonHeaders(), body: JSON.stringify({ is_active: true }) });
  await loadSeasons();
}

async function toggleSeasonDisabled(id, currentlyDisabled) {
  const newState = currentlyDisabled ? 0 : 1;
  const label = newState ? 'hide this season from public view' : 're-enable this season for public view';
  if (!confirm(`Are you sure you want to ${label}?`)) return;
  await fetch(`${API}/seasons/${id}`, { method: 'PATCH', headers: adminJsonHeaders(), body: JSON.stringify({ is_disabled: newState }) });
  await loadSeasons();
}

async function deleteSeason(id, isPlayoff) {
  const msg = isPlayoff
    ? 'Delete this playoff season? All games, stats, playoff brackets, and series will be permanently deleted.'
    : 'Delete this season? Its games, stats, and linked playoff bracket and season will be permanently deleted.';
  if (!confirm(msg)) return;
  try {
    const res = await fetch(`${API}/seasons/${id}`, { method: 'DELETE', headers: adminHeaders() });
    if (!res.ok) { const err = await res.json().catch(() => ({})); throw new Error(err.error || 'Failed to delete season'); }
    await loadSeasons(); await loadGames();
  } catch (err) { alert(err.message || 'Failed to delete season'); }
}

async function managePlayoffLines(seasonId, seasonName) {
  const overlay = document.createElement('div');
  overlay.style.cssText = 'position:fixed;top:0;left:0;right:0;bottom:0;background:rgba(0,0,0,0.75);z-index:999;display:flex;align-items:flex-start;justify-content:center;overflow-y:auto;padding:2rem 1rem;';
  overlay.innerHTML = `
    <div style="background:#161b22;border:1px solid #30363d;border-radius:10px;padding:1.5rem 2rem;min-width:480px;max-width:680px;width:100%;margin:auto;">
      <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:1rem;">
        <h3 style="margin:0;color:#e6edf3;">Playoff Lines &amp; Wildcard Format — ${seasonName}</h3>
        <button id="_pl-close" style="background:none;border:none;color:#8b949e;font-size:1.2rem;cursor:pointer;">✕</button>
      </div>
      <p style="color:#8b949e;font-size:0.82rem;margin-bottom:1rem;">
        Configure playoff qualification and cutoff lines for the standings. Clinching works automatically during the season.
      </p>
      <div id="_pl-body"><p style="color:#8b949e;">Loading…</p></div>
      <div style="display:flex;gap:0.5rem;margin-top:1.25rem;">
        <button id="_pl-save" style="flex:1;padding:0.5rem;background:#238636;border:none;border-radius:6px;color:#fff;cursor:pointer;font-size:0.9rem;">Save Settings</button>
        <button id="_pl-cancel" style="flex:1;padding:0.5rem;background:#21262d;border:1px solid #30363d;border-radius:6px;color:#c9d1d9;cursor:pointer;font-size:0.9rem;">Cancel</button>
      </div>
    </div>`;
  document.body.appendChild(overlay);

  const close = () => document.body.removeChild(overlay);
  document.getElementById('_pl-close').addEventListener('click', close);
  document.getElementById('_pl-cancel').addEventListener('click', close);
  overlay.addEventListener('click', e => { if (e.target === overlay) close(); });

  // Load existing cutoffs
  let existing = { league_cutoff: null, is_wildcard_mode: false, wildcard_div_cutoff: 3, wildcard_conf_cutoff: 2, cutoffs: [] };
  try {
    const r = await fetch(`${API}/seasons/${seasonId}/cutoffs`, { headers: adminHeaders() });
    if (r.ok) existing = await r.json();
  } catch { /* ignore */ }

  // Load team conf to know conferences and divisions
  let teamConfs = [];
  try {
    const r2 = await fetch(`${API}/seasons/${seasonId}/team-conf`, { headers: adminHeaders() });
    if (r2.ok) teamConfs = await r2.json();
  } catch { /* ignore */ }

  const conferences = [...new Set(teamConfs.map(t => t.conference).filter(Boolean))].sort();
  const divisions   = [...new Set(teamConfs.map(t => t.division).filter(Boolean))].sort();

  const isWc = existing.is_wildcard_mode || (conferences.length >= 2 && divisions.length >= 2);
  const divCutInit = existing.wildcard_div_cutoff ?? 3;
  const confWcInit = existing.wildcard_conf_cutoff ?? 2;

  const getCut = (scope, name) => {
    const row = (existing.cutoffs || []).find(c => c.scope === scope && c.scope_name === name);
    return row ? row.cutoff : '';
  };

  let confRows = conferences.map(c => `
    <tr>
      <td style="padding:0.35rem 0.5rem;white-space:nowrap;color:#c9d1d9;">${c}</td>
      <td style="padding:0.35rem 0.5rem;">
        <input type="number" min="1" value="${getCut('conference', c)}"
          data-scope="conference" data-name="${escAttr(c)}"
          placeholder="e.g. 4"
          style="width:80px;background:#0d1117;border:1px solid #30363d;color:#e6edf3;border-radius:4px;padding:0.25rem 0.4rem;font-size:0.83rem;" />
      </td>
    </tr>`).join('');

  let divRows = divisions.map(d => `
    <tr>
      <td style="padding:0.35rem 0.5rem;white-space:nowrap;color:#c9d1d9;">${d}</td>
      <td style="padding:0.35rem 0.5rem;">
        <input type="number" min="1" value="${getCut('division', d)}"
          data-scope="division" data-name="${escAttr(d)}"
          placeholder="e.g. 2"
          style="width:80px;background:#0d1117;border:1px solid #30363d;color:#e6edf3;border-radius:4px;padding:0.25rem 0.4rem;font-size:0.83rem;" />
      </td>
    </tr>`).join('');

  const bodyEl = document.getElementById('_pl-body');
  bodyEl.innerHTML = `
    <!-- Mode switch -->
    <div style="display:flex;gap:1.5rem;margin-bottom:1.25rem;padding:0.75rem;background:#0d1117;border:1px solid #30363d;border-radius:6px;">
      <label style="color:#e6edf3;font-size:0.88rem;cursor:pointer;display:flex;align-items:center;gap:0.4rem;">
        <input type="radio" name="_pl_mode" value="wildcard" ${isWc ? 'checked' : ''} />
        🏒 <strong>NHL Wild Card Format</strong>
      </label>
      <label style="color:#e6edf3;font-size:0.88rem;cursor:pointer;display:flex;align-items:center;gap:0.4rem;">
        <input type="radio" name="_pl_mode" value="standard" ${!isWc ? 'checked' : ''} />
        📊 <strong>Custom / Standard Cutoffs</strong>
      </label>
    </div>

    <!-- NHL Wildcard Section -->
    <div id="_pl-wc-panel" style="${isWc ? '' : 'display:none;'}">
      <div style="background:#161b22;border:1px solid #30363d;border-radius:6px;padding:1rem;margin-bottom:1rem;">
        <h4 style="margin:0 0 0.75rem 0;color:#58a6ff;font-size:0.95rem;">NHL Wild Card Rules</h4>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:1rem;margin-bottom:0.75rem;">
          <div>
            <label style="display:block;font-size:0.82rem;color:#8b949e;margin-bottom:0.3rem;">Top teams per division qualifying:</label>
            <input type="number" id="_pl-wc-div-cut" min="1" max="10" value="${divCutInit}"
              style="width:80px;background:#0d1117;border:1px solid #30363d;color:#e6edf3;border-radius:4px;padding:0.3rem 0.5rem;" />
            <span style="font-size:0.8rem;color:#8b949e;margin-left:0.4rem;">(default: 3)</span>
          </div>
          <div>
            <label style="display:block;font-size:0.82rem;color:#8b949e;margin-bottom:0.3rem;">Wildcard teams per conference:</label>
            <input type="number" id="_pl-wc-conf-cut" min="1" max="10" value="${confWcInit}"
              style="width:80px;background:#0d1117;border:1px solid #30363d;color:#e6edf3;border-radius:4px;padding:0.3rem 0.5rem;" />
            <span style="font-size:0.8rem;color:#8b949e;margin-left:0.4rem;">(default: 2)</span>
          </div>
        </div>
        <div id="_pl-wc-summary" style="background:#0d1117;padding:0.75rem;border-radius:6px;font-size:0.82rem;color:#c9d1d9;line-height:1.45;border-left:3px solid #a371f7;">
        </div>
      </div>
    </div>

    <!-- Standard Cutoffs Section -->
    <div id="_pl-std-panel" style="${!isWc ? '' : 'display:none;'}">
      <table style="width:100%;border-collapse:collapse;">
        <tbody>
          <tr>
            <td style="padding:0.5rem 0.5rem;font-weight:600;color:#e6edf3;">🏒 League (overall top N)</td>
            <td style="padding:0.5rem 0.5rem;">
              <input type="number" min="1" id="_pl-league-cutoff" value="${existing.league_cutoff ?? ''}"
                placeholder="e.g. 8"
                style="width:80px;background:#0d1117;border:1px solid #30363d;color:#e6edf3;border-radius:4px;padding:0.25rem 0.4rem;font-size:0.83rem;" />
              <span style="color:#8b949e;font-size:0.78rem;margin-left:0.5rem;">teams qualify</span>
            </td>
          </tr>
          ${conferences.length > 0 ? `
          <tr><td colspan="2" style="padding-top:1rem;font-weight:600;color:#58a6ff;font-size:0.85rem;">Per Conference</td></tr>
          ${confRows}` : ''}
          ${divisions.length > 0 ? `
          <tr><td colspan="2" style="padding-top:1rem;font-weight:600;color:#3fb950;font-size:0.85rem;">Per Division</td></tr>
          ${divRows}` : ''}
        </tbody>
      </table>
      <p style="color:#8b949e;font-size:0.78rem;margin-top:0.75rem;">
        Priority: Division cutoff &gt; Conference cutoff &gt; League cutoff. Leave blank to not draw a line for that scope.
      </p>
    </div>`;

  const updateSummary = () => {
    const dVal = Number(document.getElementById('_pl-wc-div-cut').value) || 3;
    const wVal = Number(document.getElementById('_pl-wc-conf-cut').value) || 2;
    const numConfs = conferences.length || 2;
    const numDivsPerConf = Math.max(1, Math.round((divisions.length || 4) / numConfs));
    const perConf = (numDivsPerConf * dVal) + wVal;
    const total = numConfs * perConf;
    const sumEl = document.getElementById('_pl-wc-summary');
    if (sumEl) {
      sumEl.innerHTML = `
        <strong>• Standings:</strong> Top <strong>${dVal}</strong> in each division qualify automatically. Top <strong>${wVal}</strong> remaining teams in each conference qualify as Wildcards (marked with <strong>– W</strong>).<br/>
        <strong>• Playoff Matchups:</strong> Top division winner in each conference plays the lowest wildcard (WC${wVal}), the other division winner plays WC1, and division seeds #2 vs #3 play each other.<br/>
        <strong>• Total qualifiers:</strong> ${numConfs} conferences × ${perConf} teams = <strong>${total} total playoff teams</strong>.
      `;
    }
  };

  overlay.querySelectorAll('input[name="_pl_mode"]').forEach(radio => {
    radio.addEventListener('change', () => {
      const isWcMode = radio.value === 'wildcard';
      document.getElementById('_pl-wc-panel').style.display = isWcMode ? '' : 'none';
      document.getElementById('_pl-std-panel').style.display = isWcMode ? 'none' : '';
    });
  });

  document.getElementById('_pl-wc-div-cut').addEventListener('input', updateSummary);
  document.getElementById('_pl-wc-conf-cut').addEventListener('input', updateSummary);
  updateSummary();

  document.getElementById('_pl-save').addEventListener('click', async () => {
    const isWcMode = overlay.querySelector('input[name="_pl_mode"]:checked').value === 'wildcard';
    if (isWcMode) {
      const dVal = Number(document.getElementById('_pl-wc-div-cut').value) || 3;
      const wVal = Number(document.getElementById('_pl-wc-conf-cut').value) || 2;
      const numConfs = conferences.length || 2;
      const numDivsPerConf = Math.max(1, Math.round((divisions.length || 4) / numConfs));
      const perConf = (numDivsPerConf * dVal) + wVal;
      const total = numConfs * perConf;

      const r = await fetch(`${API}/seasons/${seasonId}/cutoffs`, {
        method: 'POST', headers: adminJsonHeaders(),
        body: JSON.stringify({
          is_wildcard_mode: true,
          wildcard_div_cutoff: dVal,
          wildcard_conf_cutoff: wVal,
          league_cutoff: total,
        }),
      });
      if (!r.ok) { alert('Failed to save playoff lines'); return; }
    } else {
      const leagueVal = document.getElementById('_pl-league-cutoff').value.trim();
      const league_cutoff = leagueVal === '' ? null : Number(leagueVal);
      const cutoffInputs = overlay.querySelectorAll('#_pl-std-panel input[data-scope]');
      const cutoffs = [];
      cutoffInputs.forEach(inp => {
        const val = inp.value.trim();
        if (val !== '') cutoffs.push({ scope: inp.dataset.scope, scope_name: inp.dataset.name, cutoff: Number(val) });
      });
      const r = await fetch(`${API}/seasons/${seasonId}/cutoffs`, {
        method: 'POST', headers: adminJsonHeaders(),
        body: JSON.stringify({ is_wildcard_mode: false, league_cutoff, cutoffs }),
      });
      if (!r.ok) { alert('Failed to save playoff lines'); return; }
    }
    close();
  });
}

let seasonReorderBusy = false;

async function reorderSeason(id, move) {
  if (seasonReorderBusy) return;
  seasonReorderBusy = true;
  try {
    const res = await fetch(`${API}/seasons/${id}/reorder`, {
      method: 'POST', headers: adminJsonHeaders(),
      body: JSON.stringify({ ...move, league_type: adminLeagueFilter }),
    });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw new Error(data.error || 'Failed to reorder seasons');
    }
    await loadSeasons();
  } catch (err) {
    alert(`Could not reorder seasons: ${err.message}`);
  } finally { seasonReorderBusy = false; }
}

function moveSeasonUp(id) { return reorderSeason(id, { direction: 'up' }); }
function moveSeasonDown(id) { return reorderSeason(id, { direction: 'down' }); }

document.getElementById('seasons-list').addEventListener('pointerdown', event => {
  const handle = event.target.closest('.season-drag-handle');
  if (!handle || seasonReorderBusy || (event.pointerType === 'mouse' && event.button !== 0)) return;
  event.preventDefault();
  const source = handle.closest('.season-item');
  const id = Number(handle.dataset.seasonId);
  const startX = event.clientX, startY = event.clientY, pointerId = event.pointerId;
  let dragged = false, target = null, placement = null;

  function clearTarget() {
    if (target) target.classList.remove('season-drop-before', 'season-drop-after');
    target = null;
  }
  function move(e) {
    if (e.pointerId !== pointerId) return;
    if (!dragged && Math.hypot(e.clientX - startX, e.clientY - startY) < 5) return;
    dragged = true;
    source.classList.add('season-dragging');
    clearTarget();
    const element = document.elementFromPoint(e.clientX, e.clientY);
    const row = element && element.closest('#seasons-list .season-item[data-drop-season-id]');
    if (!row || Number(row.dataset.dropSeasonId) === id) return;
    target = row;
    const rect = row.getBoundingClientRect();
    placement = row.dataset.playoff ? 'before' : (e.clientY < rect.top + rect.height / 2 ? 'before' : 'after');
    row.classList.add(`season-drop-${placement}`);
  }
  function finish(e) {
    if (e.pointerId !== pointerId) return;
    document.removeEventListener('pointermove', move);
    document.removeEventListener('pointerup', finish);
    document.removeEventListener('pointercancel', finish);
    const targetId = target && Number(target.dataset.dropSeasonId);
    clearTarget();
    source.classList.remove('season-dragging');
    if (e.type === 'pointerup' && dragged && targetId) reorderSeason(id, { target_id: targetId, placement });
  }
  document.addEventListener('pointermove', move);
  document.addEventListener('pointerup', finish);
  document.addEventListener('pointercancel', finish);
});

async function manageSeasonConf(seasonId, seasonName) {
  const overlay = document.createElement('div');
  overlay.style.cssText = 'position:fixed;top:0;left:0;right:0;bottom:0;background:rgba(0,0,0,0.7);z-index:999;display:flex;align-items:flex-start;justify-content:center;overflow-y:auto;padding:2rem 1rem;';
  overlay.innerHTML = `
    <div style="background:#161b22;border:1px solid #30363d;border-radius:10px;padding:1.5rem 2rem;min-width:580px;max-width:780px;width:100%;margin:auto;">
      <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:1rem;">
        <h3 style="margin:0;color:#e6edf3;">Conf / Division — ${seasonName}</h3>
        <button id="_sconf-close" style="background:none;border:none;color:#8b949e;font-size:1.2rem;cursor:pointer;">✕</button>
      </div>
      <p style="color:#8b949e;font-size:0.82rem;margin-bottom:1rem;">Set per-season conference and division for each team. Leave blank to use the team's default.</p>
      <div id="_sconf-body"><p style="color:#8b949e;">Loading…</p></div>
      <div style="display:flex;gap:0.5rem;margin-top:1.25rem;">
        <button id="_sconf-save" style="flex:1;padding:0.5rem;background:#238636;border:none;border-radius:6px;color:#fff;cursor:pointer;font-size:0.9rem;">Save</button>
        <button id="_sconf-cancel" style="flex:1;padding:0.5rem;background:#21262d;border:1px solid #30363d;border-radius:6px;color:#c9d1d9;cursor:pointer;font-size:0.9rem;">Cancel</button>
      </div>
    </div>`;
  document.body.appendChild(overlay);

  const close = () => document.body.removeChild(overlay);
  document.getElementById('_sconf-close').addEventListener('click', close);
  document.getElementById('_sconf-cancel').addEventListener('click', close);
  overlay.addEventListener('click', e => { if (e.target === overlay) close(); });

  // Load team conf data
  const res = await fetch(`${API}/seasons/${seasonId}/team-conf`, { headers: adminHeaders() });
  if (!res.ok) { document.getElementById('_sconf-body').innerHTML = '<p style="color:#f85149;">Failed to load.</p>'; return; }
  const teamConfs = await res.json();

  if (teamConfs.length === 0) {
    document.getElementById('_sconf-body').innerHTML = '<p style="color:#8b949e;font-size:0.85rem;">No teams found for this league type.</p>';
    return;
  }

  const rows = teamConfs.map(t => `
    <tr>
      <td style="padding:0.35rem 0.5rem;white-space:nowrap;">
        ${t.logo_url ? `<img src="${t.logo_url}" style="width:20px;height:20px;object-fit:contain;vertical-align:middle;margin-right:0.4rem;border-radius:3px;" />` : ''}
        ${t.name}
      </td>
      <td style="padding:0.35rem 0.5rem;">
        <input type="text" value="${escAttr(t.conference)}" data-team="${t.team_id}" data-field="conference"
          placeholder="e.g. Eastern" style="width:100%;background:#0d1117;border:1px solid #30363d;color:#e6edf3;border-radius:4px;padding:0.25rem 0.4rem;font-size:0.83rem;" />
      </td>
      <td style="padding:0.35rem 0.5rem;">
        <input type="text" value="${escAttr(t.division)}" data-team="${t.team_id}" data-field="division"
          placeholder="e.g. Atlantic" style="width:100%;background:#0d1117;border:1px solid #30363d;color:#e6edf3;border-radius:4px;padding:0.25rem 0.4rem;font-size:0.83rem;" />
      </td>
    </tr>`).join('');

  document.getElementById('_sconf-body').innerHTML = `
    <table style="width:100%;border-collapse:collapse;">
      <thead><tr>
        <th style="text-align:left;padding:0.3rem 0.5rem;color:#8b949e;font-size:0.8rem;border-bottom:1px solid #30363d;">Team</th>
        <th style="text-align:left;padding:0.3rem 0.5rem;color:#8b949e;font-size:0.8rem;border-bottom:1px solid #30363d;">Conference</th>
        <th style="text-align:left;padding:0.3rem 0.5rem;color:#8b949e;font-size:0.8rem;border-bottom:1px solid #30363d;">Division</th>
      </tr></thead>
      <tbody>${rows}</tbody>
    </table>`;

  document.getElementById('_sconf-save').addEventListener('click', async () => {
    const confInputs  = overlay.querySelectorAll('input[data-field="conference"]');
    const divInputs   = overlay.querySelectorAll('input[data-field="division"]');
    const assignments = Array.from(confInputs).map((inp, i) => ({
      team_id:    Number(inp.dataset.team),
      conference: inp.value.trim(),
      division:   divInputs[i].value.trim(),
    }));
    const r = await fetch(`${API}/seasons/${seasonId}/team-conf`, {
      method: 'POST', headers: adminJsonHeaders(),
      body: JSON.stringify(assignments),
    });
    if (!r.ok) { alert('Failed to save'); return; }
    close();
  });
}

// ── Teams ─────────────────────────────────────────────────────────────────

function colorSwatch(hex) {
  if (!hex) return '—';
  return `<span style="display:inline-block;width:18px;height:18px;border-radius:3px;background:${hex};border:1px solid #30363d;vertical-align:middle;" title="${hex}"></span>`;
}

function teamRemovalButton(teamId, seasonId) {
  return seasonId
    ? `<button class="btn-danger" onclick="removeTeamFromSeason(${teamId},${seasonId})">Remove</button>`
    : `<button class="btn-danger" onclick="deleteTeam(${teamId})">Delete</button>`;
}

async function loadTeams() {
  const seasonId = adminSeasonFilter;
  const res = await fetch(`${API}/teams`);
  const allTeams = await res.json();
  let seasonTeamIds = null;
  if (seasonId) {
    // Fail closed: if this lookup fails, do not show all teams by mistake.
    seasonTeamIds = new Set();
    try {
      const seasonTeamsRes = await fetch(`${API}/seasons/${seasonId}/teams`, { headers: adminHeaders() });
      if (seasonTeamsRes.ok) {
        const seasonTeams = await seasonTeamsRes.json();
        seasonTeamIds = new Set(seasonTeams.map(t => Number(t.id)));
      }
      if (adminSeasonFilter !== seasonId) return;
    } catch { /* ignore */ }
  }
  // Filter teams table display by selected league; if a season is selected, show only that season's teams.
  const teams = seasonTeamIds
    ? allTeams.filter(t => seasonTeamIds.has(Number(t.id)))
    : allTeams.filter(t => !t.league_type || t.league_type === adminLeagueFilter);
  const tbody = document.querySelector('#teams-table tbody');
  const seasonAddControls = document.getElementById('season-team-add-controls');
  const seasonAddSelect = document.getElementById('season-team-add-select');
  const swapControls = document.getElementById('season-team-swap-controls');
  const ltLabel = lt => lt === 'threes' ? '3v3' : lt === 'sixes' ? '6v6' : '—';
  tbody.innerHTML = teams.length === 0
    ? '<tr><td colspan="9" style="color:#8b949e">No teams yet.</td></tr>'
    : teams.map(t => `
      <tr>
        <td>${t.logo_url ? `<img src="${t.logo_url}" class="team-logo-sm" alt="${t.name}" />` : '—'}</td>
        <td style="white-space:nowrap;">
          ${colorSwatch(t.color1)} ${colorSwatch(t.color2)}
          <button class="btn-secondary" style="margin-left:0.4rem;padding:0.2rem 0.5rem;font-size:0.8rem;" onclick="editColors(${t.id},'${t.color1||''}','${t.color2||''}')">Colors</button>
        </td>
        <td>
          ${escAttr(t.name)}
          ${t.abbreviation ? `<span style="color:#8b949e;font-size:0.78rem;margin-left:0.3rem;">(${escAttr(t.abbreviation)})</span>` : ''}
          <button class="btn-secondary" style="margin-left:0.4rem;padding:0.15rem 0.4rem;font-size:0.75rem;" onclick="editTeamName(${t.id},'${escAttr(t.name)}','${escAttr(t.abbreviation||'')}')">✏️</button>
        </td>
        <td>${ltLabel(t.league_type)}</td>
        <td>${t.conference || '—'}</td>
        <td>${t.division || '—'}</td>
        <td>
          <span id="ea-id-${t.id}" data-value="${t.ea_club_id ?? ''}">${t.ea_club_id ?? '—'}</span>
          <button class="btn-secondary" style="margin-left:0.4rem;padding:0.2rem 0.5rem;font-size:0.8rem;" onclick="setEaId(${t.id})">Edit</button>
          <button class="btn-secondary" style="margin-left:0.3rem;padding:0.2rem 0.5rem;font-size:0.8rem;" onclick="changeLogo(${t.id})">Logo</button>
        </td>
        <td id="owner-cell-${t.id}" style="font-size:0.82rem;color:#8b949e;">—</td>
        <td>${teamRemovalButton(t.id, seasonId)}</td>
      </tr>`).join('');

  if (seasonAddControls && seasonAddSelect) {
    const addableTeams = adminSeasonFilter
      ? allTeams.filter(t => !seasonTeamIds || !seasonTeamIds.has(Number(t.id)))
      : [];
    seasonAddControls.style.display = adminSeasonFilter ? 'flex' : 'none';
    seasonAddSelect.innerHTML = '<option value="">— Select team —</option>' +
      addableTeams.map(t => `<option value="${t.id}">${escAttr(t.name)}</option>`).join('');
  }
  if (swapControls) {
    swapControls.style.display = adminSeasonFilter ? '' : 'none';
    const source = document.getElementById('season-team-swap-source');
    const target = document.getElementById('season-team-swap-target');
    source.innerHTML = '<option value="">— Select team —</option>' +
      teams.map(t => `<option value="${t.id}">${escAttr(t.name)}</option>`).join('');
    target.innerHTML = '<option value="">— Select team —</option>' +
      allTeams.map(t => `<option value="${t.id}">${escAttr(t.name)} (${ltLabel(t.league_type)})</option>`).join('');
  }

  // Dropdowns always show ALL teams (for player team assignment)
  const tOpts = '<option value="">— No Team —</option>' + allTeams.map(t => `<option value="${t.id}">${t.name}</option>`).join('');
  const playerTeamSel = document.getElementById('player-team');
  if (playerTeamSel) playerTeamSel.innerHTML = tOpts;
  // Game home/away and roster dropdowns: filter by current league and selected season
  const leagueTeams = allTeams.filter(t => !t.league_type || t.league_type === adminLeagueFilter);
  const dropdownTeams = seasonTeamIds
    ? allTeams.filter(t => seasonTeamIds.has(Number(t.id)))
    : leagueTeams;
  const gOpts = '<option value="">Select team</option>' + dropdownTeams.map(t => `<option value="${t.id}">${t.name}</option>`).join('');
  const gameHomeSel = document.getElementById('game-home');
  const gameAwaySel = document.getElementById('game-away');
  if (gameHomeSel) gameHomeSel.innerHTML = gOpts;
  if (gameAwaySel) gameAwaySel.innerHTML = gOpts;
  // Roster tab team selector: only teams active in the selected season
  const rSel = document.getElementById('roster-team-select');
  const rPrev = rSel.value;
  rSel.innerHTML = '<option value="">— Select a team —</option>' + dropdownTeams.map(t => `<option value="${t.id}">${t.name}</option>`).join('');
  if (rPrev && dropdownTeams.find(t => String(t.id) === rPrev)) rSel.value = rPrev;
  else if (rPrev && typeof loadRoster === 'function') loadRoster();

  // Merge teams dropdowns: show ALL teams
  const mergeOpts = '<option value="">— Select team —</option>' + allTeams.map(t => `<option value="${t.id}">${t.name}${t.league_type ? ' (' + ltLabel(t.league_type) + ')' : ''}</option>`).join('');
  const mSrc = document.getElementById('merge-team-source');
  const mTgt = document.getElementById('merge-team-target');
  if (mSrc) mSrc.innerHTML = mergeOpts;
  if (mTgt) mTgt.innerHTML = mergeOpts;
  _refreshAdminGlobalSearchIfActive();
}

async function addTeamToSeason(teamId) {
  if (!adminSeasonFilter) { alert('Select a season first.'); return; }
  let res = await fetch(`${API}/seasons/${adminSeasonFilter}/teams`, {
    method: 'POST',
    headers: adminJsonHeaders(),
    body: JSON.stringify({ team_id: Number(teamId) }),
  });

  // Backward-compatible fallback for servers that don't yet have POST /seasons/:id/teams.
  if (!res.ok && (res.status === 404 || res.status === 405)) {
    try {
      const [confRes, teamsRes] = await Promise.all([
        fetch(`${API}/seasons/${adminSeasonFilter}/team-conf`, { headers: adminHeaders() }),
        fetch(`${API}/teams`, { headers: adminHeaders() }),
      ]);
      if (!confRes.ok || !teamsRes.ok) throw new Error('lookup_failed');
      const [currentAssignments, allTeams] = await Promise.all([confRes.json(), teamsRes.json()]);
      const targetTeam = (allTeams || []).find(t => Number(t.id) === Number(teamId));
      if (!targetTeam) throw new Error('team_not_found');

      const nextAssignments = (currentAssignments || []).map(t => ({
        team_id: Number(t.team_id),
        conference: t.conference || '',
        division: t.division || '',
      }));
      if (!nextAssignments.some(t => Number(t.team_id) === Number(teamId))) {
        nextAssignments.push({
          team_id: Number(teamId),
          conference: targetTeam.conference || '',
          division: targetTeam.division || '',
        });
      }

      res = await fetch(`${API}/seasons/${adminSeasonFilter}/team-conf`, {
        method: 'POST',
        headers: adminJsonHeaders(),
        body: JSON.stringify(nextAssignments),
      });
    } catch {
      res = { ok: false };
    }
  }

  if (!res.ok) {
    const err = res.json ? await res.json().catch(() => ({})) : {};
    alert(err.error || 'Failed to add team to season');
    return;
  }
  await loadTeams();
}

async function addSelectedTeamToSeason() {
  const sel = document.getElementById('season-team-add-select');
  if (!sel || !sel.value) { alert('Select a team to add.'); return; }
  await addTeamToSeason(Number(sel.value));
}

async function swapSelectedSeasonTeam() {
  const source = document.getElementById('season-team-swap-source');
  const target = document.getElementById('season-team-swap-target');
  const button = document.getElementById('season-team-swap-button');
  const seasonId = adminSeasonFilter;
  if (!seasonId || !source.value || !target.value) {
    alert('Select a season and both teams first.');
    return;
  }
  const seasonName = document.getElementById('admin-season-filter')?.selectedOptions[0]?.textContent || `Season ${seasonId}`;
  if (!confirm(`Replace ${source.selectedOptions[0].textContent} with ${target.selectedOptions[0].textContent} in ${seasonName} and its linked playoffs? Games, player stats and the season roster will transfer. Other seasons and global rosters will not change.`)) return;
  button.disabled = true;
  try {
    const res = await fetch(`${API}/seasons/${seasonId}/swap-team`, {
      method: 'POST',
      headers: adminJsonHeaders(),
      body: JSON.stringify({ source_id: Number(source.value), target_id: Number(target.value) }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Failed to replace team.');
    try {
      await Promise.all([loadTeams(), loadGames(), loadRoster()]);
      const awardsTab = document.getElementById('admin-tab-awards');
      if (awardsTab && awardsTab.classList.contains('active')) await loadAwardsTab();
      alert('Team replaced in the selected season.');
    } catch (refreshError) {
      console.error('[swap-team] Refresh failed:', refreshError);
      alert('Team replaced, but the page could not refresh. Reload the page.');
    }
  } catch (err) {
    alert(err.message || 'Failed to replace team.');
  } finally {
    button.disabled = false;
  }
}

// ── Roster Management ─────────────────────────────────────────────────────

let rosterLimitsLoadVersion = 0;

async function loadRosterLimits() {
  const version = ++rosterLimitsLoadVersion;
  const seasonId = adminSeasonFilter;
  const status = document.getElementById('roster-limits-status');
  const save = document.getElementById('roster-limits-save');
  const input = document.getElementById('roster-limit');
  save.disabled = true;
  input.value = '';
  if (!seasonId) {
    status.textContent = 'Select a season above to edit its roster limit.';
    return;
  }
  status.textContent = 'Loading roster limits…';
  try {
    const res = await fetch(`${API}/admin/roster-limits?season_id=${seasonId}&league_type=${encodeURIComponent(adminLeagueFilter)}`, { headers: adminHeaders() });
    const data = await res.json();
    if (version !== rosterLimitsLoadVersion) return;
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    input.value = data.limit;
    status.textContent = '';
    save.disabled = false;
  } catch (err) {
    if (version !== rosterLimitsLoadVersion) return;
    status.textContent = `Could not load roster limits: ${err.message}`;
  }
}

async function saveRosterLimits(event) {
  event.preventDefault();
  const seasonId = adminSeasonFilter;
  const version = rosterLimitsLoadVersion;
  const status = document.getElementById('roster-limits-status');
  const save = document.getElementById('roster-limits-save');
  const rawLimit = document.getElementById('roster-limit').value;
  const limit = Number(rawLimit);
  if (!seasonId || !rawLimit || !Number.isInteger(limit) || limit < 1 || limit > 999) {
    status.textContent = 'Select a season and enter a whole number from 1 to 999.';
    return;
  }
  save.disabled = true;
  status.textContent = 'Saving roster limits…';
  try {
    const res = await fetch(`${API}/admin/roster-limits`, {
      method: 'POST', headers: adminJsonHeaders(), body: JSON.stringify({ season_id: seasonId, limit }),
    });
    const data = await res.json();
    if (version !== rosterLimitsLoadVersion) return;
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    status.textContent = 'Roster limit saved.';
  } catch (err) {
    if (version !== rosterLimitsLoadVersion) return;
    status.textContent = `Could not save roster limits: ${err.message}`;
  } finally { if (version === rosterLimitsLoadVersion) save.disabled = false; }
}

async function loadRoster() {
  const teamId = document.getElementById('roster-team-select').value;
  const body = document.getElementById('roster-body');
  if (!teamId) { body.innerHTML = '<p style="color:#8b949e;">Select a team above to manage its roster.</p>'; return; }

  const res = await fetch(`${API}/players`);
  const allPlayers = await res.json();

  // If a season filter is active, show the season-specific roster for this team
  if (adminSeasonFilter) {
    await loadSeasonRoster(teamId, allPlayers, body);
    return;
  }

  const rostered  = allPlayers.filter(p => String(p.team_id) === String(teamId) && p.is_rostered);
  const available = allPlayers.filter(p => !p.is_rostered || String(p.team_id) !== String(teamId));

  const rosterRows = rostered.length === 0
    ? '<tr><td colspan="4" style="color:#8b949e;">No rostered players.</td></tr>'
    : rostered.map(p => `<tr>
        <td>${p.number ?? '–'}</td>
        <td>${p.name}</td>
        <td>${p.position ?? '–'}</td>
        <td><button class="btn-danger" onclick="rosterRemove(${p.id})">Remove</button></td>
      </tr>`).join('');

  const addOpts = available.length === 0
    ? '<option value="">No available players</option>'
    : '<option value="">— Pick a player —</option>' + available.map(p => {
        const teamInfo = p.team_name ? `, ${p.team_name}` : '';
        const rosterInfo = p.is_rostered ? ' (rostered)' : ' (FA)';
        return `<option value="${p.id}">${p.name}${teamInfo}${rosterInfo}</option>`;
      }).join('');

  body.innerHTML = `
    <h3 style="margin-top:0;">Current Roster <span style="font-size:0.8rem;color:#8b949e;font-weight:400;">(${rostered.length} players)</span></h3>
    <table style="margin-bottom:1.5rem;">
      <thead><tr><th>#</th><th>Name</th><th>Pos</th><th>Action</th></tr></thead>
      <tbody>${rosterRows}</tbody>
    </table>
    <h3>Add Player to Roster</h3>
    <div style="display:flex;gap:0.5rem;align-items:center;flex-wrap:wrap;">
      <select id="roster-add-select" style="background:#21262d;border:1px solid #30363d;color:#e6edf3;border-radius:6px;padding:0.35rem 0.6rem;min-width:220px;">${addOpts}</select>
      <button class="btn-primary" onclick="rosterAdd()">Add to Roster</button>
    </div>`;
}

// Season-aware roster management
let _rosterAddAvailable = [];

function _seasonRoleBadge(role) {
  if (role === 'owner') return ' <span style="background:#3d2f00;color:#e3b341;border:1px solid #6b5300;border-radius:10px;padding:0.05rem 0.5rem;font-size:0.72rem;font-weight:600;">👑 Owner</span>';
  if (role === 'gm')    return ' <span style="background:#0d2f3d;color:#58a6ff;border:1px solid #1f5570;border-radius:10px;padding:0.05rem 0.5rem;font-size:0.72rem;font-weight:600;">GM</span>';
  return '';
}

function _seasonRoleControls(p) {
  const btn = (label, role, danger) =>
    `<button class="${danger ? 'btn-danger' : 'btn-secondary'}" style="font-size:0.75rem;padding:0.15rem 0.5rem;margin-right:0.25rem;" onclick="setSeasonRosterRole(${p.player_id}, ${role === null ? 'null' : `'${role}'`})">${label}</button>`;
  if (p.role === 'owner') return btn('Remove Owner', null, true);
  if (p.role === 'gm')    return btn('Remove GM', null, true);
  return btn('Make Owner', 'owner', false) + btn('Make GM', 'gm', false);
}

async function loadSeasonRoster(teamId, allPlayers, body) {
  const seasonId = adminSeasonFilter;
  let seasonRoster = [];
  try {
    const r = await fetch(`${API}/seasons/${seasonId}/season-roster`, { headers: adminHeaders() });
    if (r.ok) seasonRoster = await r.json();
  } catch { /* ignore */ }

  const teamRoster = seasonRoster.filter(p => String(p.team_id) === String(teamId));
  // A player on ANY team's roster for this season cannot be added to another one.
  const allRosteredIds = new Set(seasonRoster.map(p => p.player_id));
  const available = allPlayers
    .filter(p => !allRosteredIds.has(p.id))
    .sort((a, b) => (a.name || '').localeCompare(b.name || ''));
  _rosterAddAvailable = available;
  const seasonName = (allSeasons.find(s => s.id === adminSeasonFilter) || {}).name || `Season #${seasonId}`;

  const rosterRows = teamRoster.length === 0
    ? '<tr><td colspan="4" style="color:#8b949e;">No players on season roster.</td></tr>'
    : teamRoster.map(p => `<tr>
        <td>${p.number ?? '–'}</td>
        <td>${p.player_name}${_seasonRoleBadge(p.role)}</td>
        <td>${p.position ?? '–'}</td>
        <td style="white-space:nowrap;">${_seasonRoleControls(p)}<button class="btn-danger" style="font-size:0.75rem;padding:0.15rem 0.5rem;" onclick="seasonRosterRemove(${p.player_id})">Remove</button></td>
      </tr>`).join('');

  const addList = available.length === 0
    ? '<p style="color:#8b949e;font-size:0.85rem;">No available players. (Players already on a roster this season are hidden.)</p>'
    : available.map(p => `<label class="roster-add-item" data-name="${escAttr((p.name || '').toLowerCase())}" style="display:flex;align-items:center;gap:0.5rem;padding:0.25rem 0.4rem;border-bottom:1px solid #21262d;cursor:pointer;">
        <input type="checkbox" class="roster-add-cb" value="${p.id}" />
        <span>${p.name}${p.team_name ? ` <span style="color:#8b949e;font-size:0.82rem;">(${p.team_name})</span>` : ''}</span>
      </label>`).join('');

  body.innerHTML = `
    <p style="color:#58a6ff;font-size:0.85rem;margin-bottom:0.75rem;">📅 Showing season roster for: <strong>${seasonName}</strong></p>
    <h3 style="margin-top:0;">Season Roster <span style="font-size:0.8rem;color:#8b949e;font-weight:400;">(${teamRoster.length} players)</span></h3>
    <table style="margin-bottom:1.5rem;">
      <thead><tr><th>#</th><th>Name</th><th>Pos</th><th>Actions</th></tr></thead>
      <tbody>${rosterRows}</tbody>
    </table>
    <h3>Add Players to Season Roster</h3>
    <input type="text" id="roster-search" placeholder="🔍 Search players…" oninput="filterRosterAddList()"
      style="width:100%;max-width:360px;background:#21262d;border:1px solid #30363d;color:#e6edf3;border-radius:6px;padding:0.4rem 0.7rem;margin-bottom:0.5rem;" />
    <div id="roster-add-list" style="max-height:260px;overflow-y:auto;border:1px solid #30363d;border-radius:6px;margin-bottom:0.75rem;">${addList}</div>
    <button class="btn-primary" onclick="seasonRosterAddSelected()">Add Selected to Season Roster</button>`;
}

function filterRosterAddList() {
  const input = document.getElementById('roster-search');
  const q = (input ? input.value : '').toLowerCase().trim();
  document.querySelectorAll('#roster-add-list .roster-add-item').forEach(el => {
    const name = el.dataset.name || '';
    el.style.display = (!q || name.includes(q)) ? '' : 'none';
  });
}

async function seasonRosterAddSelected() {
  const teamId = document.getElementById('roster-team-select').value;
  const ids = [...document.querySelectorAll('#roster-add-list .roster-add-cb:checked')].map(cb => Number(cb.value));
  if (!teamId) { alert('Select a team first.'); return; }
  if (ids.length === 0) { alert('Select at least one player to add.'); return; }
  for (const playerId of ids) {
    const res = await fetch(`${API}/seasons/${adminSeasonFilter}/season-roster`, {
      method: 'POST',
      headers: adminJsonHeaders(),
      body: JSON.stringify({ player_id: playerId, team_id: Number(teamId) }),
    });
    if (!res.ok) { const e = await res.json().catch(() => ({})); alert(e.error || 'Failed to add a player'); break; }
  }
  await loadRoster();
}

async function setSeasonRosterRole(playerId, role) {
  const res = await fetch(`${API}/seasons/${adminSeasonFilter}/season-roster/${playerId}/role`, {
    method: 'PATCH',
    headers: adminJsonHeaders(),
    body: JSON.stringify({ role }),
  });
  if (!res.ok) { const e = await res.json().catch(() => ({})); alert(e.error || 'Failed to update role'); return; }
  await loadRoster();
}

async function seasonRosterAdd() {
  const teamId   = document.getElementById('roster-team-select').value;
  const playerId = document.getElementById('roster-add-select').value;
  if (!teamId || !playerId) { alert('Select a player to add.'); return; }
  const res = await fetch(`${API}/seasons/${adminSeasonFilter}/season-roster`, {
    method: 'POST',
    headers: adminJsonHeaders(),
    body: JSON.stringify({ player_id: Number(playerId), team_id: Number(teamId) }),
  });
  if (!res.ok) { const e = await res.json().catch(() => ({})); alert(e.error || 'Failed to add player'); return; }
  await loadRoster();
}

async function seasonRosterRemove(playerId) {
  if (!confirm('Remove this player from the season roster?')) return;
  const res = await fetch(`${API}/seasons/${adminSeasonFilter}/season-roster/${playerId}`, {
    method: 'DELETE', headers: adminHeaders(),
  });
  if (!res.ok) { const e = await res.json().catch(() => ({})); alert(e.error || 'Failed to remove player'); return; }
  await loadRoster();
}

async function rosterAdd() {
  const teamId   = document.getElementById('roster-team-select').value;
  const playerId = document.getElementById('roster-add-select').value;
  if (!teamId || !playerId) { alert('Select a player to add.'); return; }
  const res = await fetch(`${API}/players/${playerId}`, {
    method: 'PATCH',
    headers: adminJsonHeaders(),
    body: JSON.stringify({ team_id: Number(teamId), is_rostered: 1 }),
  });
  if (!res.ok) { const e = await res.json().catch(() => ({})); alert(e.error || 'Failed to add player'); return; }
  await loadRoster();
}

async function rosterRemove(playerId) {
  if (!confirm('Remove this player from the roster?')) return;
  const res = await fetch(`${API}/players/${playerId}`, {
    method: 'PATCH',
    headers: adminJsonHeaders(),
    body: JSON.stringify({ is_rostered: 0 }),
  });
  if (!res.ok) { const e = await res.json().catch(() => ({})); alert(e.error || 'Failed to remove player'); return; }
  await loadRoster();
}

// ── Teams ─────────────────────────────────────────────────────────────────

document.getElementById('team-form').addEventListener('submit', async e => {
  e.preventDefault();
  const fd = new FormData();
  fd.append('name', document.getElementById('team-name').value.trim());
  const abbrevInput = document.getElementById('team-abbrev');
  if (abbrevInput && abbrevInput.value.trim()) fd.append('abbreviation', abbrevInput.value.trim().toUpperCase());
  fd.append('conference', document.getElementById('team-conference').value.trim());
  fd.append('division', document.getElementById('team-division').value.trim());
  const eaId = document.getElementById('team-ea-id').value;
  if (eaId) fd.append('ea_club_id', eaId);
  fd.append('league_type', document.getElementById('team-league-type').value);
  fd.append('color1', document.getElementById('team-color1').value);
  fd.append('color2', document.getElementById('team-color2').value);
  const logoFile = document.getElementById('team-logo').files[0];
  if (logoFile) fd.append('logo', logoFile);

  const res = await fetch(`${API}/teams`, {
    method: 'POST',
    headers: adminHeaders(),
    body: fd,
  });
  if (res.ok) { e.target.reset(); document.getElementById('logo-preview-new').style.display = 'none'; await loadTeams(); await loadGames(); }
  else { const err = await res.json(); alert(err.error || 'Failed to add team'); }
});

async function deleteTeam(id) {
  if (!confirm('Permanently delete this team from all seasons? Related players and games will also be deleted. This cannot be undone.')) return;
  try {
    const res = await fetch(`${API}/teams/${id}`, { method: 'DELETE', headers: adminHeaders() });
    if (!res.ok) { const err = await res.json().catch(() => ({})); throw new Error(err.error || 'Failed to delete team'); }
    await loadTeams(); await loadPlayers(); await loadGames(); await loadRegPlayers();
  } catch (err) { alert(err.message || 'Failed to delete team'); }
}

async function removeTeamFromSeason(teamId, seasonId) {
  const season = allSeasons.find(s => Number(s.id) === Number(seasonId));
  if (!confirm(`Remove this team from ${season ? season.name : `season #${seasonId}`}? Its season roster assignments will also be removed. Games and history are protected.`)) return;
  try {
    const res = await fetch(`${API}/seasons/${seasonId}/teams/${teamId}`, { method: 'DELETE', headers: adminHeaders() });
    if (!res.ok) { const err = await res.json().catch(() => ({})); throw new Error(err.error || 'Failed to remove team from season'); }
    await loadTeams(); await loadPlayers(); await loadGames(); await loadRegPlayers(); await loadRoster();
  } catch (err) { alert(err.message || 'Failed to remove team from season'); }
}

async function mergeTeams() {
  const sourceId = document.getElementById('merge-team-source').value;
  const targetId = document.getElementById('merge-team-target').value;
  if (!sourceId || !targetId) { alert('Select both a source and target team.'); return; }
  if (sourceId === targetId) { alert('Source and target must be different teams.'); return; }
  const srcName = document.getElementById('merge-team-source').selectedOptions[0]?.textContent || 'source';
  const tgtName = document.getElementById('merge-team-target').selectedOptions[0]?.textContent || 'target';
  if (!confirm(`Merge "${srcName}" → "${tgtName}"?\n\nAll games, stats, and roster from "${srcName}" will be moved to "${tgtName}". "${srcName}" will be deleted.\n\nThis cannot be undone.`)) return;
  try {
    const res = await fetch(`${API}/admin/merge-teams`, {
      method: 'POST',
      headers: adminJsonHeaders(),
      body: JSON.stringify({ source_id: Number(sourceId), target_id: Number(targetId) }),
    });
    if (!res.ok) { const e = await res.json().catch(() => ({})); alert(e.error || 'Failed to merge teams'); return; }
    alert(`Successfully merged "${srcName}" into "${tgtName}".`);
    await loadTeams(); await loadPlayers(); await loadGames();
  } catch (err) { alert('Error merging teams: ' + err.message); }
}

async function setEaId(id) {
  const current = document.getElementById(`ea-id-${id}`).dataset.value || '';
  const val = prompt('Enter EA Club ID for this team (leave blank to clear):', current);
  if (val === null) return;
  const fd = new FormData();
  fd.append('ea_club_id', val);
  await fetch(`${API}/teams/${id}`, { method: 'PATCH', headers: adminHeaders(), body: fd });
  await loadTeams();
}

async function changeLogo(id) {
  const input = document.createElement('input');
  input.type = 'file'; input.accept = 'image/*';
  input.onchange = async () => {
    if (!input.files[0]) return;
    const fd = new FormData();
    fd.append('logo', input.files[0]);
    await fetch(`${API}/teams/${id}`, { method: 'PATCH', headers: adminHeaders(), body: fd });
    await loadTeams();
  };
  input.click();
}

function editColors(id, currentColor1, currentColor2) {
  const c1Init = currentColor1 || '#1e3a5f';
  const c2Init = currentColor2 || '#0d1117';
  const overlay = document.createElement('div');
  overlay.style.cssText = 'position:fixed;top:0;left:0;right:0;bottom:0;background:transparent;z-index:999;display:flex;align-items:flex-start;justify-content:flex-end;padding:1rem;';
  overlay.innerHTML = `
    <div style="background:#161b22;border:1px solid #30363d;border-radius:10px;padding:1.5rem 2rem;min-width:300px;">
      <h3 style="margin-bottom:1rem;color:#e6edf3;">Team Colors</h3>
      <div id="_ec-preview" style="height:48px;border-radius:8px;margin-bottom:1.1rem;border:1px solid #30363d;background:linear-gradient(135deg,${c1Init},${c2Init});transition:background 0.15s;"></div>
      <div style="margin-bottom:1rem;">
        <label style="display:block;color:#8b949e;font-size:0.85rem;margin-bottom:0.4rem;">Primary Color (gradient start)</label>
        <input type="color" id="_ec1" value="${c1Init}" style="width:100%;height:36px;border:1px solid #30363d;border-radius:6px;cursor:pointer;" />
      </div>
      <div style="margin-bottom:1.2rem;">
        <label style="display:block;color:#8b949e;font-size:0.85rem;margin-bottom:0.4rem;">Secondary Color (gradient end)</label>
        <input type="color" id="_ec2" value="${c2Init}" style="width:100%;height:36px;border:1px solid #30363d;border-radius:6px;cursor:pointer;" />
      </div>
      <div style="display:flex;gap:0.5rem;">
        <button id="_ec-save" style="flex:1;padding:0.5rem;background:#238636;border:none;border-radius:6px;color:#fff;cursor:pointer;font-size:0.9rem;">Save</button>
        <button id="_ec-cancel" style="flex:1;padding:0.5rem;background:#21262d;border:1px solid #30363d;border-radius:6px;color:#c9d1d9;cursor:pointer;font-size:0.9rem;">Cancel</button>
      </div>
    </div>`;
  document.body.appendChild(overlay);
  const preview = document.getElementById('_ec-preview');
  function updatePreview() {
    const c1 = document.getElementById('_ec1').value;
    const c2 = document.getElementById('_ec2').value;
    preview.style.background = `linear-gradient(135deg,${c1},${c2})`;
  }
  document.getElementById('_ec1').addEventListener('input', updatePreview);
  document.getElementById('_ec2').addEventListener('input', updatePreview);
  document.getElementById('_ec-save').addEventListener('click', async () => {
    const c1 = document.getElementById('_ec1').value;
    const c2 = document.getElementById('_ec2').value;
    document.body.removeChild(overlay);
    const fd = new FormData();
    fd.append('color1', c1);
    fd.append('color2', c2);
    await fetch(`${API}/teams/${id}`, { method: 'PATCH', headers: adminHeaders(), body: fd });
    await loadTeams();
  });
  document.getElementById('_ec-cancel').addEventListener('click', () => document.body.removeChild(overlay));
  overlay.addEventListener('click', e => { if (e.target === overlay) document.body.removeChild(overlay); });
}

function editTeamName(id, currentName, currentAbbrev) {
  const overlay = document.createElement('div');
  overlay.style.cssText = 'position:fixed;top:0;left:0;right:0;bottom:0;background:rgba(0,0,0,0.6);z-index:999;display:flex;align-items:center;justify-content:center;';
  overlay.innerHTML = `
    <div style="background:#161b22;border:1px solid #30363d;border-radius:10px;padding:1.5rem 2rem;min-width:300px;">
      <h3 style="margin-bottom:1rem;color:#e6edf3;">Edit Team Name</h3>
      <div style="margin-bottom:1rem;">
        <label style="display:block;color:#8b949e;font-size:0.85rem;margin-bottom:0.4rem;">Team Name</label>
        <input type="text" id="_en-name" value="${escAttr(currentName)}"
          style="width:100%;box-sizing:border-box;background:#21262d;border:1px solid #30363d;color:#e6edf3;border-radius:6px;padding:0.4rem 0.6rem;" />
      </div>
      <div style="margin-bottom:1.2rem;">
        <label style="display:block;color:#8b949e;font-size:0.85rem;margin-bottom:0.4rem;">Abbreviation <span style="font-size:0.78rem;">(up to 5 chars)</span></label>
        <input type="text" id="_en-abbrev" value="${escAttr(currentAbbrev)}" maxlength="5"
          style="width:120px;text-transform:uppercase;background:#21262d;border:1px solid #30363d;color:#e6edf3;border-radius:6px;padding:0.4rem 0.6rem;" />
      </div>
      <div style="display:flex;gap:0.5rem;">
        <button id="_en-save" style="flex:1;padding:0.5rem;background:#238636;border:none;border-radius:6px;color:#fff;cursor:pointer;font-size:0.9rem;">Save</button>
        <button id="_en-cancel" style="flex:1;padding:0.5rem;background:#21262d;border:1px solid #30363d;border-radius:6px;color:#c9d1d9;cursor:pointer;font-size:0.9rem;">Cancel</button>
      </div>
    </div>`;
  document.body.appendChild(overlay);
  document.getElementById('_en-save').addEventListener('click', async () => {
    const name = document.getElementById('_en-name').value.trim();
    const abbreviation = document.getElementById('_en-abbrev').value.trim().toUpperCase();
    if (!name) { alert('Name cannot be empty'); return; }
    document.body.removeChild(overlay);
    const fd = new FormData();
    fd.append('name', name);
    fd.append('abbreviation', abbreviation);
    const res = await fetch(`${API}/teams/${id}`, { method: 'PATCH', headers: adminHeaders(), body: fd });
    if (!res.ok) { const e = await res.json().catch(() => ({})); alert(e.error || 'Failed to rename team'); return; }
    await loadTeams();
  });
  document.getElementById('_en-cancel').addEventListener('click', () => document.body.removeChild(overlay));
  overlay.addEventListener('click', e => { if (e.target === overlay) document.body.removeChild(overlay); });
}

let adminPlayers = [];
let adminPlayerPage = 0;
let adminPlayerGlobalQuery = '';
let adminPlayerNameCandidates = [];
let similarPlayerPairs = [];

function normalizedPlayerName(name) {
  return String(name || '').normalize('NFKD').replace(/\p{M}/gu, '')
    .toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
}

function similarPlayerNames(a, b) {
  if (!a || !b) return false;
  if (a === b) return true;
  const limit = Math.max(a.length, b.length) >= 8 ? 2 : 1;
  if (Math.min(a.length, b.length) < 5 || Math.abs(a.length - b.length) > limit) return false;
  let previousPrevious = null;
  let previous = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) {
      row[j] = Math.min(row[j - 1] + 1, previous[j] + 1, previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        row[j] = Math.min(row[j], previousPrevious[j - 2] + 1);
      }
    }
    previousPrevious = previous;
    previous = row;
  }
  return previous[b.length] <= limit;
}

function findSimilarPlayers(players) {
  const entries = players.map(player => {
    const name = normalizedPlayerName(player.name);
    const counts = new Map();
    for (let i = 0; i < name.length; i++) counts.set(name[i], (counts.get(name[i]) || 0) + 1);
    return { player, name, counts };
  });
  const pairs = [];
  for (let i = 0; i < entries.length; i++) {
    for (let j = i + 1; j < entries.length; j++) {
      const a = entries[i], b = entries[j];
      const max = Math.max(a.name.length, b.name.length);
      const limit = max >= 8 ? 2 : 1;
      if (a.name !== b.name && (Math.min(a.name.length, b.name.length) < 5 || Math.abs(a.name.length - b.name.length) > limit)) continue;
      let common = 0;
      for (const [char, count] of a.counts) common += Math.min(count, b.counts.get(char) || 0);
      if (max - common <= limit && similarPlayerNames(a.name, b.name)) {
        pairs.push([a.player, b.player]);
      }
    }
  }
  return pairs;
}

function renderSimilarPlayers() {
  const panel = document.getElementById('admin-player-duplicates');
  if (!panel || panel.hidden) return;
  const pairs = similarPlayerPairs = findSimilarPlayers(adminPlayerNameCandidates);
  const describe = player => `${escAttr(player.name)} <span style="color:#8b949e;">(${player.id ? `ID ${Number(player.id)}` : 'statistics name'})</span>`;
  panel.innerHTML = `<h3>Possible duplicate or similar names</h3>
    <p style="color:#8b949e;font-size:0.85rem;">Review each suggestion carefully; similar names may belong to different people. Choose which name or record to keep before merging.</p>
    ${pairs.length ? `<p>${pairs.length} possible ${pairs.length === 1 ? 'match' : 'matches'}</p><ul class="similar-player-list">${pairs.map((pair, i) => `<li><span>${describe(pair[0])} &mdash; ${describe(pair[1])}</span><label>Keep <select id="similar-player-keep-${i}" aria-label="Player to keep for match ${i + 1}"><option value="">Select player to keep</option><option value="0">${describeOption(pair[0])}</option><option value="1">${describeOption(pair[1])}</option></select></label><button type="button" class="btn-danger" onclick="mergeSimilarPlayers(${i}, this)">Merge</button></li>`).join('')}</ul>`
      : '<p>No similar names found.</p>'}`;
}

function describeOption(player) {
  return `${escAttr(player.name)} (${player.id ? `ID ${Number(player.id)}` : 'statistics name'})`;
}

async function mergeSimilarPlayers(index, button) {
  const pair = similarPlayerPairs[index];
  const selection = document.getElementById(`similar-player-keep-${index}`).value;
  if (!pair || !['0', '1'].includes(selection)) { alert('Select which player or name to keep.'); return; }
  const target = pair[Number(selection)];
  const source = pair[1 - Number(selection)];
  const label = player => `${player.name}${player.id ? ` (ID ${player.id})` : ' (statistics name)'}`;
  const rosterConflict = Boolean(source.is_rostered && target.is_rostered && source.team_id && target.team_id && source.team_id !== target.team_id);
  const rosterWarning = rosterConflict
    ? `\n\nBoth records are rostered on different teams. The kept player's current team (${target.team_name || `team ID ${target.team_id}`}) will be kept; the other current roster assignment will be removed.`
    : '';
  if (!confirm(`Merge "${label(source)}" into "${label(target)}"?\n\nThe selected target will be kept.${rosterWarning}\n\nThis cannot be undone.`)) return;
  button.disabled = true;
  button.textContent = 'Merging…';
  try {
    const res = await fetch(`${API}/admin/merge-similar-players`, {
      method: 'POST',
      headers: adminJsonHeaders(),
      body: JSON.stringify({ source_name: source.name, source_id: source.id || null, target_name: target.name, target_id: target.id || null, accept_roster_conflict: rosterConflict }),
    });
    const result = await res.json();
    if (!res.ok) throw new Error(result.error || 'Failed to merge players.');
    button.textContent = 'Merged. Refreshing…';
    const refreshed = await loadPlayers();
    if (!refreshed) { alert('Merge completed, but the player list could not be refreshed.'); return; }
    alert(`Merged "${label(source)}" into "${label(target)}".`);
  } catch (error) {
    alert(`Error merging players: ${error.message}`);
  } finally {
    button.disabled = false;
    button.textContent = 'Merge';
  }
}

function toggleSimilarPlayers() {
  const panel = document.getElementById('admin-player-duplicates');
  const button = document.getElementById('admin-player-duplicates-toggle');
  panel.hidden = !panel.hidden;
  button.setAttribute('aria-expanded', String(!panel.hidden));
  button.textContent = panel.hidden ? 'Find similar names' : 'Hide similar names';
  renderSimilarPlayers();
}

function adminPlayerMatches(player, query) {
  return [player.id, player.number, player.name, player.position, player.discord]
    .some(value => String(value ?? '').toLowerCase().includes(query));
}

async function loadPlayers() {
  const tbody = document.querySelector('#players-table tbody');
  try {
    const [res, namesRes] = await Promise.all([
      fetch(`${API}/players`),
      fetch(`${API}/admin/player-names`, { headers: adminHeaders() }),
    ]);
    if (!res.ok || !namesRes.ok) throw new Error('Could not load players and statistics names.');
    const players = await res.json();
    const names = await namesRes.json();
    adminPlayerNameCandidates = players.slice();
    const exactNames = new Set(players.map(p => p.name.trim()));
    for (const rawName of names) {
      const name = (rawName || '').trim();
      if (name && !exactNames.has(name)) {
        adminPlayerNameCandidates.push({ name });
        exactNames.add(name);
      }
    }
    const known = new Set(players.map(p => p.name.trim().toLowerCase()));
    for (const rawName of names) {
      const name = (rawName || '').trim();
      const key = name.toLowerCase();
      if (key && !known.has(key)) {
        players.push({ name });
        known.add(key);
      }
    }
    adminPlayers = players.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
    renderAdminPlayers();
    renderSimilarPlayers();
    _mergeNames = names.filter(Boolean).sort((a, b) => a.localeCompare(b));
    _renderMergeOptions('merge-player-source');
    _renderMergeOptions('merge-player-target');
    _refreshAdminGlobalSearchIfActive();
    return true;
  } catch (error) {
    tbody.innerHTML = `<tr><td colspan="6" class="error">${escAttr(error.message)}</td></tr>`;
    return false;
  }
}

function filterAdminPlayers() {
  adminPlayerPage = 0;
  renderAdminPlayers();
}

function changeAdminPlayerPage(delta) {
  adminPlayerPage += delta;
  renderAdminPlayers();
}

function renderAdminPlayers() {
  const search = document.getElementById('admin-player-search').value.trim().toLowerCase();
  const limit = Number(document.getElementById('admin-player-limit').value);
  const players = adminPlayers.filter(p => p.name.toLowerCase().includes(search) && adminPlayerMatches(p, adminPlayerGlobalQuery));
  const pages = limit ? Math.max(1, Math.ceil(players.length / limit)) : 1;
  adminPlayerPage = Math.max(0, Math.min(adminPlayerPage, pages - 1));
  const visible = limit ? players.slice(adminPlayerPage * limit, (adminPlayerPage + 1) * limit) : players;
  document.getElementById('admin-player-page').textContent = `Page ${adminPlayerPage + 1} of ${pages} · ${players.length} players`;
  document.getElementById('admin-player-prev').disabled = adminPlayerPage === 0;
  document.getElementById('admin-player-next').disabled = adminPlayerPage >= pages - 1;
  const tbody = document.querySelector('#players-table tbody');
  tbody.innerHTML = visible.length === 0
    ? '<tr><td colspan="6" style="color:#8b949e">No players found.</td></tr>'
    : visible.map(p => `<tr>
        <td>${p.id ?? '–'}</td><td>${p.number ?? '–'}</td><td>${escAttr(p.name)}</td>
        <td>${escAttr(p.position || '–')}</td>
        <td>${p.discord ? `<span style="color:#5865f2;">⊟ ${escAttr(p.discord)}</span>` : '–'}</td>
        <td style="white-space:nowrap;">${p.id ? `
          <button class="btn-secondary" style="font-size:0.78rem;padding:0.2rem 0.4rem;"
            data-action="edit-custom-player"
            data-pid="${p.id}"
            data-name="${escAttr(p.name)}"
            data-position="${escAttr(p.position)}"
            data-number="${escAttr(p.number)}"
            data-discord="${escAttr(p.discord)}"
            data-discordid="${escAttr(p.discord_id)}"
            data-userid="${escAttr(p.user_id)}"
          >Edit</button>
          <button class="btn-danger" style="font-size:0.78rem;padding:0.2rem 0.4rem;" onclick="deletePlayer(${p.id})">Delete</button>` :
          `<button class="btn-secondary" type="button" data-action="add-stat-player" data-name="${escAttr(p.name)}">Add record</button>`}
        </td>
      </tr>`).join('');
}

document.addEventListener('click', e => {
  const btn = e.target.closest('[data-action="add-stat-player"]');
  if (!btn) return;
  const input = document.getElementById('player-name');
  input.value = btn.dataset.name;
  input.focus();
});

document.getElementById('player-form').addEventListener('submit', async e => {
  e.preventDefault();
  const name = document.getElementById('player-name').value.trim();
  const position = document.getElementById('player-position').value.trim() || null;
  const number = document.getElementById('player-number').value || null;
  const discord = document.getElementById('player-discord').value.trim() || null;
  const discord_id = document.getElementById('player-discord-id').value.trim() || null;
  if (!name) return;

  const message = document.getElementById('player-form-message');
  message.textContent = '';

  try {
    const res = await fetch(`${API}/players`, {
      method: 'POST',
      headers: adminJsonHeaders(),
      body: JSON.stringify({ name, position, number, discord, discord_id, merge: false }),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      if (err.duplicate) {
        const doMerge = confirm(`A player with the name "${err.existing_name || name}" already exists.\n\nDo you want to merge with the existing player?\n\nClick OK to merge, or Cancel to abort.`);
        if (doMerge) {
          const mRes = await fetch(`${API}/players`, {
            method: 'POST',
            headers: adminJsonHeaders(),
            body: JSON.stringify({ name, position, number, discord, discord_id, merge: true }),
          });
          if (!mRes.ok) {
            const merr = await mRes.json().catch(() => ({}));
            alert(merr.error || 'Failed to merge player');
            return;
          }
        } else {
          return;
        }
      } else {
        alert(err.error || 'Failed to add player');
        return;
      }
    }
    e.target.reset();
    _addMergeOption(name);
    document.getElementById('admin-player-search').value = name;
    adminPlayerPage = 0;
    const refreshed = await loadPlayers();
    const related = await Promise.allSettled([loadTeams(), loadRegPlayers()]);
    const relatedFailed = related.some(result => result.status === 'rejected');
    message.style.color = '#3fb950';
    message.textContent = refreshed && !relatedFailed ? `Player "${name}" saved.`
      : `Player "${name}" saved, but some lists could not be refreshed.`;
  } catch (err) {
    alert('Error adding player: ' + err.message);
  }
});

async function deletePlayer(id) {
  if (!confirm('Delete this player?')) return;
  try {
    const res = await fetch(`${API}/players/${id}`, { method: 'DELETE', headers: adminHeaders() });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      alert(err.error || 'Failed to delete player');
      return;
    }
    await loadPlayers();
    await loadTeams();
    await loadRegPlayers();
    await refreshMergeDropdowns();
    if (typeof loadRoster === 'function') await loadRoster();
  } catch (err) {
    alert('Error deleting player: ' + err.message);
  }
}

async function refreshMergeDropdowns() {
  let names;
  try {
    const r = await fetch(`${API}/admin/player-names`, { headers: adminHeaders() });
    names = r.ok ? await r.json() : null;
  } catch (_) { names = null; }
  if (!Array.isArray(names)) return;
  _mergeNames = names.slice().sort((a, b) => a.localeCompare(b));
  _renderMergeOptions('merge-player-source');
  _renderMergeOptions('merge-player-target');
}

let _mergeNames = [];

function _renderMergeOptions(selectId) {
  const sel = document.getElementById(selectId);
  if (!sel) return;
  const search = document.getElementById(selectId + '-search');
  const q = (search ? search.value : '').trim().toLowerCase();
  const keep = sel.value;
  const list = _mergeNames.filter(n => !q || n.toLowerCase().includes(q) || n === keep);
  sel.innerHTML = '<option value="">— Select player —</option>' +
    list.map(n => `<option value="${escAttr(n)}"${n === keep ? ' selected' : ''}>${escAttr(n)}</option>`).join('');
  if (q) {
    const matches = list.filter(n => n.toLowerCase().includes(q));
    if (matches.length === 1) sel.value = matches[0];
  }
}

function _addMergeOption(name) {
  if (!_mergeNames.some(n => n.toLowerCase() === name.toLowerCase())) _mergeNames.push(name);
  _mergeNames.sort((a, b) => a.localeCompare(b));
  _renderMergeOptions('merge-player-source');
  _renderMergeOptions('merge-player-target');
}

['merge-player-source', 'merge-player-target'].forEach(id => {
  const s = document.getElementById(id + '-search');
  if (s) s.addEventListener('input', () => _renderMergeOptions(id));
});

async function mergePlayers() {
  const sourceName = document.getElementById('merge-player-source').value;
  const targetName = document.getElementById('merge-player-target').value;
  if (!sourceName || !targetName) { alert('Select both a source and target player.'); return; }
  if (sourceName === targetName) { alert('Source and target must be different players.'); return; }
  if (!confirm(`Merge "${sourceName}" → "${targetName}"?\n\nAll game stats and historical stats from "${sourceName}" will be combined with "${targetName}". The "${sourceName}" player record will be removed.\n\nThis cannot be undone.`)) return;
  try {
    const res = await fetch(`${API}/admin/merge-players`, {
      method: 'POST',
      headers: adminJsonHeaders(),
      body: JSON.stringify({ source_name: sourceName, target_name: targetName }),
    });
    if (!res.ok) { const e = await res.json().catch(() => ({})); alert(e.error || 'Failed to merge players'); return; }
    _mergeNames = _mergeNames.filter(n => n !== sourceName);
    ['merge-player-source', 'merge-player-target'].forEach(id => {
      const s = document.getElementById(id + '-search'); if (s) s.value = '';
      const sel = document.getElementById(id); if (sel) sel.value = '';
      _renderMergeOptions(id);
    });
    Promise.allSettled([loadTeams(), loadPlayers()]);
    alert(`Successfully merged "${sourceName}" into "${targetName}".`);
  } catch (err) { alert('Error merging players: ' + err.message); }
}

// ── Games ─────────────────────────────────────────────────────────────────

async function loadGames() {
  const tbody = document.querySelector('#games-table tbody');
  if (!tbody) return; // Games tab removed — managed from the Schedule page
  const res = await fetch(`${API}/games`);
  const allGames = await res.json();
  // Filter games by current league using the season's league_type, and by season if selected
  const seasonLeagueMap = Object.fromEntries(allSeasons.map(s => [s.id, s.league_type]));
  const games = allGames.filter(g => {
    if (adminSeasonFilter) {
      // When a season filter is set, only show games from that season
      return g.season_id === adminSeasonFilter;
    }
    if (!g.season_id) return true; // unassigned games: show in both
    const lt = seasonLeagueMap[g.season_id];
    return !lt || lt === adminLeagueFilter;
  });
  const seasonMap = Object.fromEntries(allSeasons.map(s => [s.id, s.name]));
  tbody.innerHTML = games.length === 0
    ? '<tr><td colspan="9" style="color:#8b949e">No games yet.</td></tr>'
    : games.map(g => `
      <tr>
        <td>${g.id}</td><td>${g.date}</td>
        <td>${g.home_team_name}</td>
        <td>${g.status === 'complete' ? `${g.home_score} – ${g.away_score}${g.is_overtime ? ' <span title="Overtime" style="color:#e3b341;font-size:0.8rem;">OT</span>' : ''}` : '–'}</td>
        <td>${g.away_team_name}</td>
        <td>${g.season_id ? (seasonMap[g.season_id] || `#${g.season_id}`) : '—'}</td>
        <td>${g.status === 'complete'
          ? '<span class="badge badge-win" style="background:#1f4b2f;color:#3fb950;">Final</span>'
          : '<span class="badge badge-tie">Scheduled</span>'}</td>
        <td>
          <button class="btn-secondary" style="font-size:0.8rem;padding:0.2rem 0.5rem;" onclick="editGameStats(${g.id})">✏️ Edit Stats</button>
          <button class="btn-danger" style="margin-left:0.25rem;" onclick="deleteGame(${g.id})">Delete</button>
        </td>
      </tr>`).join('');
}

async function deleteGame(id) {
  if (!confirm('Permanently delete this game and its statistics? This cannot be undone.')) return;
  try {
    const res = await fetch(`${API}/games/${id}`, { method: 'DELETE', headers: adminHeaders() });
    if (!res.ok) { const err = await res.json().catch(() => ({})); throw new Error(err.error || 'Failed to delete game'); }
    await loadGames();
  } catch (err) { alert(err.message || 'Failed to delete game'); }
}

// ── Game Stats Editor (shared via game-stats-editor.js) ──────────────────────
// Wire up the context-specific callback so that after saving, the admin game
// list is refreshed and a status message is shown.
window._gseAllSeasons = [];
function _wireGseAdmin() {
  window._gseAllSeasons = allSeasons;
  window._gseOnSave = async () => { await loadGames(); showStatus('Game stats saved!'); };
}


// ── Registered Players & Unrostered Warning ───────────────────────────────

async function loadRegPlayers() {
  const usersUrl = adminSeasonFilter
    ? `${API}/users?season_id=${adminSeasonFilter}`
    : `${API}/users`;
  const [usersRes, unrRes] = await Promise.all([
    fetch(usersUrl, { headers: adminHeaders() }),
    fetch(`${API}/admin/unrostered-stats`, { headers: adminHeaders() }),
  ]);
  if (!usersRes.ok) return;
  const users = await usersRes.json();
  const unrostered = unrRes.ok ? await unrRes.json() : [];

  // Unrostered warning
  const badge = document.getElementById('unrostered-badge');
  const warning = document.getElementById('unrostered-warning');
  if (unrostered.length > 0) {
    badge.textContent = `⚠ ${unrostered.length} unrostered`;
    badge.style.display = '';
    warning.style.display = '';
    warning.innerHTML = `<strong>⚠ Stats recorded for unrostered players:</strong><br>` +
      unrostered.map(r => `<span style="margin-right:0.75rem;">${r.player_name} (${r.team_name}, ${r.game_count} game${r.game_count !== 1 ? 's' : ''})</span>`).join('');
  } else {
    badge.style.display = 'none';
    warning.style.display = 'none';
  }

  // Load teams for the owner assignment selector
  const teamsRes = await fetch(`${API}/teams`);
  const teams = teamsRes.ok ? await teamsRes.json() : [];
  const teamOpts = '<option value="">— Select team —</option>' + teams.map(t => `<option value="${t.id}">${t.name}</option>`).join('');

  const tbody = document.querySelector('#reg-players-table tbody');
  tbody.innerHTML = users.length === 0
    ? '<tr><td colspan="8" style="color:#8b949e">No registered players yet.</td></tr>'
    : users.map(u => `<tr>
        <td><strong>${u.username}</strong></td>
        <td>${u.position || '—'}</td>
        <td>${u.platform === 'psn' ? 'PlayStation' : 'Xbox'}</td>
        <td>${u.discord ? `<span style="color:#5865f2;">⊟ ${u.discord}</span>` : '<span style="color:#8b949e;">—</span>'}</td>
        <td>${u.team_name || '—'}</td>
        <td>${u.is_rostered ? '<span style="color:#3fb950;">✓ Rostered</span>' : '<span style="color:#8b949e;">Free Agent</span>'}</td>
        <td style="white-space:nowrap;">
          <select id="owner-team-${u.id}" style="font-size:0.8rem;padding:0.2rem 0.4rem;background:#21262d;border:1px solid #30363d;color:#c9d1d9;border-radius:4px;">${teamOpts}</select>
          <button class="btn-secondary" style="margin-left:0.3rem;font-size:0.78rem;padding:0.2rem 0.4rem;" onclick="assignOwner(${u.id})">Set Owner</button>
        </td>
        <td>
          <button class="btn-secondary" style="font-size:0.78rem;padding:0.2rem 0.4rem;"
            data-action="edit-player"
            data-uid="${u.id}"
            data-username="${u.username.replace(/"/g,'&quot;')}"
            data-platform="${u.platform}"
            data-position="${u.position||''}"
            data-email="${(u.email||'').replace(/"/g,'&quot;')}"
            data-discord="${(u.discord||'').replace(/"/g,'&quot;')}">Edit</button>
        </td>
      </tr>`).join('');

  // Populate owner cells in teams table
  for (const t of teams) {
    const cell = document.getElementById(`owner-cell-${t.id}`);
    if (!cell) continue;
    const sr = await fetch(`${API}/teams/${t.id}/stats`).catch(() => null);
    if (!sr || !sr.ok) continue;
    const sd = await sr.json().catch(() => null);
    if (!sd) continue;
    const owner = sd.staff && sd.staff.find(s => s.role === 'owner');
    cell.textContent = owner ? `👑 ${owner.username}` : '—';
  }
  _refreshAdminGlobalSearchIfActive();
}

async function assignOwner(userId) {
  const sel = document.getElementById(`owner-team-${userId}`);
  const teamId = sel.value;
  if (!teamId) { alert('Please select a team first.'); return; }
  const res = await fetch(`${API}/teams/${teamId}/owner`, {
    method: 'POST', headers: adminJsonHeaders(), body: JSON.stringify({ user_id: userId }),
  });
  if (!res.ok) { const e = await res.json(); alert(e.error || 'Failed'); return; }
  await loadRegPlayers();
}

// Delegated handler for edit-player buttons in the registered players table
document.addEventListener('click', e => {
  const btn = e.target.closest('[data-action="edit-player"]');
  if (!btn) return;
  const { uid, username, platform, position, email, discord } = btn.dataset;
  openEditModal({ type: 'user', id: Number(uid), username, platform, position, email, discord: discord || '' });
});

// Delegated handler for edit buttons in the custom players table
document.addEventListener('click', e => {
  const btn = e.target.closest('[data-action="edit-custom-player"]');
  if (!btn) return;
  const { pid, name, position, number, discord, discordid, userid } = btn.dataset;
  openEditModal({ type: 'player', id: Number(pid), name, position, number, discord: discord || '', discordId: discordid || '', userId: userid ? Number(userid) : null });
});

// ── Edit player modal ─────────────────────────────────────────────────────

// Cache of registered users for the "Link User" dropdown
let _regUsersCache = null;
async function _loadRegUsersForDropdown() {
  if (_regUsersCache) return _regUsersCache;
  try {
    const res = await fetch(`${API}/admin/users`, { headers: adminHeaders() });
    _regUsersCache = res.ok ? await res.json() : [];
  } catch { _regUsersCache = []; }
  return _regUsersCache;
}

async function openEditModal({ type = 'user', id, username, name, platform, position, email, discord, discordId, number, userId }) {
  const isCustom = type === 'player';
  document.getElementById('ep-id').value = id;
  document.getElementById('ep-type').value = type;
  document.getElementById('ep-title').textContent = isCustom ? 'Edit Player' : 'Edit Player Profile';

  // Toggle rows
  document.getElementById('ep-row-name').style.display      = isCustom ? '' : 'none';
  document.getElementById('ep-row-username').style.display  = isCustom ? 'none' : '';
  document.getElementById('ep-row-platform').style.display  = isCustom ? 'none' : '';
  document.getElementById('ep-row-email').style.display     = isCustom ? 'none' : '';
  document.getElementById('ep-row-number').style.display    = isCustom ? '' : 'none';
  document.getElementById('ep-row-discordid').style.display = isCustom ? '' : 'none';
  document.getElementById('ep-row-linkuser').style.display  = isCustom ? '' : 'none';

  // Populate fields
  if (isCustom) {
    document.getElementById('ep-name').value       = name || '';
    document.getElementById('ep-number').value     = number || '';
    document.getElementById('ep-discord-id').value = discordId || '';
    // Populate the registered-user link dropdown
    const users = await _loadRegUsersForDropdown();
    const sel = document.getElementById('ep-linked-user');
    sel.innerHTML = '<option value="">— Not linked —</option>' +
      users.map(u => `<option value="${u.id}">${escAttr(u.username)}${u.discord ? ' (' + escAttr(u.discord) + ')' : ''}</option>`).join('');
    sel.value = userId ? String(userId) : '';
  } else {
    document.getElementById('ep-username').value = username || '';
    document.getElementById('ep-platform').value = platform || 'xbox';
    document.getElementById('ep-email').value    = email || '';
  }
  document.getElementById('ep-position').value = position || '';
  document.getElementById('ep-discord').value  = discord || '';
  document.getElementById('ep-error').style.display = 'none';
  document.getElementById('edit-player-overlay').style.display = 'flex';
}

function closeEditModal() {
  document.getElementById('edit-player-overlay').style.display = 'none';
}

async function savePlayerEdit() {
  const id      = document.getElementById('ep-id').value;
  const type    = document.getElementById('ep-type').value;
  const isCustom = type === 'player';
  const position = document.getElementById('ep-position').value;
  const discord  = document.getElementById('ep-discord').value.trim();
  const errEl    = document.getElementById('ep-error');
  errEl.style.display = 'none';

  if (isCustom) {
    const name      = document.getElementById('ep-name').value.trim();
    const number    = document.getElementById('ep-number').value || null;
    const discordId = document.getElementById('ep-discord-id').value.trim() || null;
    const linkedUser = document.getElementById('ep-linked-user').value;
    const user_id = linkedUser ? Number(linkedUser) : null;
    if (!name) { errEl.textContent = 'Name cannot be empty'; errEl.style.display = ''; return; }
    const res = await fetch(`${API}/players/${id}`, {
      method: 'PATCH', headers: adminJsonHeaders(),
      body: JSON.stringify({ name, position: position || null, number: number ? Number(number) : null, discord: discord || null, discord_id: discordId, user_id }),
    });
    if (!res.ok) {
      const e = await res.json().catch(() => ({}));
      if (e.duplicate) {
        const doMerge = confirm(`A player with the name "${e.existing_name || name}" already exists.\n\nDo you want to merge this player into "${e.existing_name || name}"?\n\nClick OK to merge, or Cancel to abort.`);
        if (doMerge) {
          const mRes = await fetch(`${API}/players/${id}`, {
            method: 'PATCH', headers: adminJsonHeaders(),
            body: JSON.stringify({ name, position: position || null, number: number ? Number(number) : null, discord: discord || null, discord_id: discordId, user_id, merge: true }),
          });
          if (!mRes.ok) {
            const me = await mRes.json().catch(() => ({}));
            errEl.textContent = me.error || 'Failed to merge player';
            errEl.style.display = '';
            return;
          }
        } else {
          return;
        }
      } else {
        errEl.textContent = e.error || 'Failed to save';
        errEl.style.display = '';
        return;
      }
    }
    closeEditModal();
    await loadPlayers();
    await loadTeams();
    await loadRegPlayers();
    await refreshMergeDropdowns();
  } else {
    const username = document.getElementById('ep-username').value.trim();
    const platform = document.getElementById('ep-platform').value;
    const email    = document.getElementById('ep-email').value.trim();
    if (!username) { errEl.textContent = 'Gamertag cannot be empty'; errEl.style.display = ''; return; }
    const res = await fetch(`${API}/users/${id}`, {
      method: 'PATCH', headers: adminJsonHeaders(),
      body: JSON.stringify({ username, platform, position: position || null, email: email || null, discord: discord || null }),
    });
    if (!res.ok) {
      const e = await res.json().catch(() => ({}));
      errEl.textContent = e.error || 'Failed to save';
      errEl.style.display = '';
      return;
    }
    closeEditModal();
    _regUsersCache = null; // Invalidate cache so dropdown refreshes on next open
    await loadRegPlayers();
    await loadPlayers();
    await refreshMergeDropdowns();
  }
}

// Close modal on overlay click
document.getElementById('edit-player-overlay').addEventListener('click', e => {
  if (e.target === document.getElementById('edit-player-overlay')) closeEditModal();
});

// ── Playoffs ──────────────────────────────────────────────────────────────

async function loadAdminPlayoffs() {
  // Populate season dropdown for create form – only regular (non-playoff) seasons
  const res = await fetch(`${API}/seasons`);
  const seasons = res.ok ? await res.json() : [];
  const regularSeasons = seasons.filter(s => !s.is_playoff && (!s.league_type || s.league_type === adminLeagueFilter));
  const sel = document.getElementById('po-season');
  if (sel) {
    sel.innerHTML = '<option value="">— Select Season —</option>' +
      regularSeasons.map(s => `<option value="${s.id}" data-league="${s.league_type || ''}">${s.name} (${typeLabel(s.league_type)})</option>`).join('');
  }

  // For each regular season, try to load its playoff
  const list = document.getElementById('playoffs-list');
  if (!list) return;
  if (regularSeasons.length === 0) {
    list.innerHTML = '<p style="color:#8b949e;font-size:0.85rem;">No seasons yet. Create a season first.</p>';
    return;
  }

  list.innerHTML = '<p style="color:#8b949e;font-size:0.85rem;">Loading…</p>';
  const rows = [];
  for (const s of regularSeasons) {
    try {
      const pr = await fetch(`${API}/playoffs/by-season/${s.id}`);
      if (pr.ok) {
        const data = await pr.json();
        rows.push(renderAdminPlayoffCard(s, data));
      }
    } catch { /* season has no playoff */ }
  }
  list.innerHTML = rows.length > 0
    ? rows.join('')
    : '<p style="color:#8b949e;font-size:0.85rem;">No playoff brackets created yet. Use the form above to generate one.</p>';
}

function abbrevAdmin(name, stored) {
  if (stored) return stored.toUpperCase();
  if (!name) return '???';
  const words = name.trim().split(/\s+/);
  if (words.length === 1) return name.slice(0, 3).toUpperCase();
  return words.map(w => w[0]).join('').toUpperCase().slice(0, 3);
}

function renderAdminPlayoffCard(season, data) {
  const pl = data.playoff;
  const playoffSeason = data.playoff_season;
  const numRounds = Object.keys(data.rounds).length;
  const lastRound = data.rounds[numRounds];
  const finalSeries = lastRound && lastRound.length === 1 ? lastRound[0] : null;
  const isComplete = finalSeries && finalSeries.winner_id;
  const champion   = isComplete ? data.teams.find(t => t.team_id === finalSeries.winner_id) : null;

  const teamPills = data.teams.map(t =>
    `<span style="display:inline-flex;align-items:center;gap:0.25rem;background:#21262d;border-radius:4px;padding:0.15rem 0.4rem;font-size:0.75rem;white-space:nowrap;">
      <input type="number" min="1" value="${t.seed}"
        title="Edit seed for ${escAttr(t.name)}"
        style="width:28px;text-align:center;background:#0d1117;border:1px solid #30363d;color:#8b949e;border-radius:3px;padding:1px 2px;font-size:0.73rem;"
        onblur="updateTeamSeed(${pl.id},${t.team_id},this)"
        onkeydown="if(event.key==='Enter')this.blur()" />
      ${escAttr(t.name)}
    </span>`
  ).join(' ');

  // Build series summary for each round
  let roundHtml = '';
  for (let r = 1; r <= numRounds; r++) {
    const series = (data.rounds[r] || []).sort((a,b) => a.series_number - b.series_number);
    const rName = r === numRounds ? 'Final' : r === numRounds - 1 ? 'Semis' : `R${r}`;
    roundHtml += `<div style="margin-bottom:0.75rem;">
      <div style="font-size:0.78rem;font-weight:600;color:#8b949e;text-transform:uppercase;letter-spacing:0.05em;margin-bottom:0.4rem;">${rName}</div>
      <div style="display:flex;flex-direction:column;gap:0.4rem;">
        ${series.map(s => renderAdminSeriesRow(s, pl)).join('')}
      </div>
    </div>`;
  }

  // Check if current round is complete to offer advance button
  const curRound = numRounds > 0 ? Math.max(...Object.keys(data.rounds).map(Number)) : 0;
  const curSeries = data.rounds[curRound] || [];
  const curRoundDone = curSeries.length > 0 && curSeries.every(s => s.winner_id);
  const canAdvance  = curRoundDone && curSeries.length > 1;

  const playoffSeasonBadge = playoffSeason
    ? `<span style="background:#2d1b00;color:#e3b341;border:1px solid #9e6a03;border-radius:10px;padding:0.1rem 0.5rem;font-size:0.75rem;">🏆 ${escAttr(playoffSeason.name)}</span>`
    : '';

  return `<div style="background:#161b22;border:1px solid #30363d;border-radius:10px;padding:1.25rem;margin-bottom:1.25rem;">
    <div style="display:flex;align-items:center;gap:1rem;flex-wrap:wrap;margin-bottom:0.75rem;">
      <strong style="font-size:1rem;">${season.name}</strong>
      ${playoffSeasonBadge}
      <span style="color:#8b949e;font-size:0.82rem;">${typeLabel(season.league_type)}</span>
      <span style="color:#8b949e;font-size:0.82rem;">Best of ${pl.series_length} · ${pl.teams_qualify} teams · Min ${pl.min_games_played} GP</span>
      ${champion ? `<span style="background:#1a3a2a;color:#3fb950;border-radius:10px;padding:0.1rem 0.6rem;font-size:0.78rem;font-weight:700;">🏆 ${champion.name}</span>` : ''}
      <div style="margin-left:auto;display:flex;gap:0.4rem;flex-wrap:wrap;">
        ${canAdvance ? `<button class="btn-secondary" style="font-size:0.8rem;padding:0.25rem 0.6rem;" onclick="advancePlayoffRound(${pl.id})">⏭ Advance to Round ${curRound + 1}</button>` : ''}
        <a href="playoffs.html" class="btn-secondary" style="font-size:0.8rem;padding:0.25rem 0.6rem;text-decoration:none;">👁 View Bracket</a>
        <button class="btn-danger" style="font-size:0.8rem;padding:0.25rem 0.6rem;" onclick="deletePlayoff(${pl.id})">Delete</button>
      </div>
    </div>
    <div style="display:flex;gap:0.3rem;flex-wrap:wrap;margin-bottom:0.75rem;">${teamPills}</div>
    ${roundHtml}
  </div>`;
}

function renderAdminSeriesRow(s, pl) {
  const winsToWin = Math.ceil((pl.series_length || 7) / 2);
  const done = s.winner_id != null;
  const hi   = s.high_seed_name || 'TBD';
  const lo   = s.low_seed_name  || 'TBD';

  return `<div><div style="display:flex;align-items:center;gap:0.5rem;background:#0d1117;border-radius:6px;padding:0.35rem 0.65rem;flex-wrap:wrap;">
    <input type="number" min="1" value="${s.high_seed_num || ''}" id="high-seed-num-${s.id}"
      title="Edit high-seed number"
      style="width:34px;text-align:center;background:#161b22;border:1px solid #30363d;color:#8b949e;border-radius:4px;padding:0.1rem;font-size:0.78rem;"
      onblur="updateSeriesSeeds(${s.id})" onkeydown="if(event.key==='Enter')this.blur()" />
    <span style="font-size:0.82rem;font-weight:600;flex:1;${s.winner_id === s.high_seed_id ? 'color:#3fb950;' : ''}">${abbrevAdmin(hi, s.high_seed_abbrev)}</span>
    <input type="number" min="0" max="${winsToWin}" value="${s.high_seed_wins}" id="high-wins-${s.id}"
      style="width:38px;text-align:center;background:#161b22;border:1px solid #30363d;color:#e6edf3;border-radius:4px;padding:0.1rem;"
      onchange="updateSeriesWins(${s.id}, this.value, document.getElementById('low-wins-${s.id}').value)" />
    <span style="color:#8b949e;">–</span>
    <input type="number" min="0" max="${winsToWin}" value="${s.low_seed_wins}" id="low-wins-${s.id}"
      style="width:38px;text-align:center;background:#161b22;border:1px solid #30363d;color:#e6edf3;border-radius:4px;padding:0.1rem;"
      onchange="updateSeriesWins(${s.id}, document.getElementById('high-wins-${s.id}').value, this.value)" />
    <span style="font-size:0.82rem;font-weight:600;flex:1;text-align:right;${s.winner_id === s.low_seed_id ? 'color:#3fb950;' : ''}">${abbrevAdmin(lo, s.low_seed_abbrev)}</span>
    <input type="number" min="1" value="${s.low_seed_num || ''}" id="low-seed-num-${s.id}"
      title="Edit low-seed number"
      style="width:34px;text-align:center;background:#161b22;border:1px solid #30363d;color:#8b949e;border-radius:4px;padding:0.1rem;font-size:0.78rem;"
      onblur="updateSeriesSeeds(${s.id})" onkeydown="if(event.key==='Enter')this.blur()" />
    ${done ? `<span style="font-size:0.75rem;color:#3fb950;margin-left:0.2rem;" title="Series complete">✓</span>` : ''}
    <button class="btn-secondary" type="button" onclick="toggleSeriesGames(${s.id})">Manage games</button>
  </div><div id="series-games-${s.id}" hidden></div></div>`;
}

async function toggleSeriesGames(seriesId) {
  const panel = document.getElementById(`series-games-${seriesId}`);
  if (!panel.hidden) { panel.hidden = true; return; }
  panel.hidden = false;
  await loadSeriesGames(seriesId);
}

async function loadSeriesGames(seriesId, notice = '') {
  const panel = document.getElementById(`series-games-${seriesId}`);
  if (!panel) return;
  panel.innerHTML = '<p>Loading series games…</p>';
  try {
    const response = await fetch(`${API}/playoff-series/${seriesId}/manage-games`, { headers: adminHeaders() });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || 'Could not load series games');
    const s = data.series;
    const row = g => {
      const score = ['complete', 'forfeit'].includes(g.status) ? `${g.home_score} – ${g.away_score}` : 'Scheduled';
      return `<div style="display:flex;gap:0.5rem;align-items:center;flex-wrap:wrap;padding:0.3rem 0;">
        <label>Game <input type="number" min="1" max="999" value="${g.game_number}" aria-label="Game number for ${escAttr(g.home_team_name)} vs ${escAttr(g.away_team_name)}" style="width:60px;" onchange="numberSeriesGame(${seriesId},${g.id},this.value)" /></label>
        <a href="game.html?id=${Number(g.id)}">${escAttr(g.date)} ${escAttr(g.game_time || '')}: ${escAttr(g.home_team_name)} vs ${escAttr(g.away_team_name)} (${escAttr(score)})</a>
        <button type="button" class="btn-secondary" onclick="unlinkSeriesGame(${seriesId},${g.id})">Remove from series</button>
      </div>`;
    };
    const options = data.candidates.map(g => `<option value="${Number(g.id)}" data-regular="${Number(g.season_id) === Number(s.regular_season_id) ? '1' : '0'}">${escAttr(g.date)} ${escAttr(g.game_time || '')} – ${escAttr(g.home_team_name)} vs ${escAttr(g.away_team_name)} (${escAttr(g.status)}${Number(g.season_id) === Number(s.regular_season_id) ? ', regular season' : ', playoffs'})</option>`).join('');
    panel.innerHTML = `<div style="padding:0.75rem;background:#161b22;border:1px solid #30363d;border-radius:6px;">
      <p style="font-size:0.85rem;color:#8b949e;">Change a game number to swap with an occupied number. Removing a game only unlinks it; its score and player stats remain in the playoff season.</p>
      ${notice ? `<p role="status" style="color:#e3b341;">${escAttr(notice)}</p>` : ''}
      ${data.games.length ? data.games.map(row).join('') : '<p>No games in this series.</p>'}
      ${data.candidates.length ? `<div style="margin-top:0.75rem;"><label for="series-candidate-${seriesId}">Existing unassigned game</label>
        <select id="series-candidate-${seriesId}">${options}</select>
        <button type="button" onclick="linkSeriesGame(${seriesId})">Add to series</button></div>` :
        '<p style="font-size:0.8rem;color:#8b949e;">No unassigned games between these teams in this season.</p>'}
      ${s.high_seed_id && s.low_seed_id && s.playoff_season_id ? `<form onsubmit="createSeriesGame(event,${seriesId})" style="display:flex;gap:0.5rem;align-items:end;flex-wrap:wrap;margin-top:0.75rem;">
        <label>Date <input id="series-date-${seriesId}" type="date" required /></label>
        <label>Time <input id="series-time-${seriesId}" type="time" /></label>
        <label>Home <select id="series-home-${seriesId}"><option value="${Number(s.high_seed_id)}">${escAttr(s.high_seed_name)}</option><option value="${Number(s.low_seed_id)}">${escAttr(s.low_seed_name)}</option></select></label>
        <label>Status <select id="series-status-${seriesId}"><option value="scheduled">Scheduled</option><option value="complete">Final</option></select></label>
        <label>Home score <input id="series-home-score-${seriesId}" type="number" min="0" max="99" value="0" style="width:60px;" /></label>
        <label>Away score <input id="series-away-score-${seriesId}" type="number" min="0" max="99" value="0" style="width:60px;" /></label>
        <button type="submit">Create game</button>
      </form>` : '<p>Set both teams and link a playoff season before adding games.</p>'}
    </div>`;
  } catch (err) {
    panel.textContent = `Could not load series games: ${err.message}`;
  }
}

async function saveSeriesGames(seriesId, body) {
  const response = await fetch(`${API}/playoff-series/${seriesId}/manage-games`, {
    method: 'POST', headers: adminJsonHeaders(), body: JSON.stringify(body),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || 'Could not save series games');
  await loadAdminPlayoffs();
  const panel = document.getElementById(`series-games-${seriesId}`);
  if (panel) {
    panel.hidden = false;
    await loadSeriesGames(seriesId, data.warning || 'Series games updated.');
  }
}

async function numberSeriesGame(seriesId, gameId, number) {
  try { await saveSeriesGames(seriesId, { action: 'number', game_id: gameId, number: Number(number) }); }
  catch (err) { alert(err.message); await loadSeriesGames(seriesId); }
}

async function unlinkSeriesGame(seriesId, gameId) {
  if (!confirm('Remove this game from the series? The game and its stats will be kept.')) return;
  try { await saveSeriesGames(seriesId, { action: 'unlink', game_id: gameId }); }
  catch (err) { alert(err.message); }
}

async function linkSeriesGame(seriesId) {
  const select = document.getElementById(`series-candidate-${seriesId}`);
  const gameId = Number(select.value);
  const moveFromRegular = select.selectedOptions[0].dataset.regular === '1';
  if (moveFromRegular && !confirm('Move this game from the regular season to the playoff season? Its stats will move with it and regular-season standings will change.')) return;
  try { await saveSeriesGames(seriesId, { action: 'link', game_id: gameId, move_from_regular: moveFromRegular }); }
  catch (err) { alert(err.message); }
}

async function createSeriesGame(event, seriesId) {
  event.preventDefault();
  const value = name => document.getElementById(`series-${name}-${seriesId}`).value;
  try {
    await saveSeriesGames(seriesId, { action: 'create', date: value('date'), game_time: value('time'),
      home_team_id: Number(value('home')), status: value('status'),
      home_score: Number(value('home-score')), away_score: Number(value('away-score')) });
  } catch (err) { alert(err.message); }
}

async function updateSeriesSeeds(seriesId) {
  const hnEl = document.getElementById(`high-seed-num-${seriesId}`);
  const lnEl = document.getElementById(`low-seed-num-${seriesId}`);
  if (!hnEl && !lnEl) return;
  const body = {};
  if (hnEl && hnEl.value !== '') body.high_seed_num = Number(hnEl.value);
  if (lnEl && lnEl.value !== '') body.low_seed_num  = Number(lnEl.value);
  if (Object.keys(body).length === 0) return;
  await fetch(`${API}/playoff-series/${seriesId}`, {
    method: 'PATCH',
    headers: adminJsonHeaders(),
    body: JSON.stringify(body),
  });
  // No full reload — seed numbers are display-only labels on the series rows
}

async function updateTeamSeed(playoffId, teamId, inputEl) {
  const val = Number(inputEl.value);
  if (isNaN(val) || val < 1) { inputEl.value = inputEl.dataset.orig || '1'; return; }
  inputEl.dataset.orig = val;
  await fetch(`${API}/playoffs/${playoffId}/teams/${teamId}`, {
    method: 'PATCH',
    headers: adminJsonHeaders(),
    body: JSON.stringify({ seed: val }),
  });
}

async function updateSeriesWins(seriesId, highWins, lowWins) {
  await fetch(`${API}/playoff-series/${seriesId}`, {
    method: 'PATCH',
    headers: adminJsonHeaders(),
    body: JSON.stringify({ high_seed_wins: Number(highWins), low_seed_wins: Number(lowWins) }),
  });
  await loadAdminPlayoffs();
}

// Day/time selects for the bracket schedule. 3's: Mon x3, Thu x4. 6's: Tue x3, Wed x4.
const PO_TIMES = ['21:00', '21:35', '22:10', '21:00', '21:35', '22:10', '22:45'];
const PO_DAYS = { threes: [1, 1, 1, 4, 4, 4, 4], sixes: [2, 2, 2, 3, 3, 3, 3] };
function fillPlayoffSlotDays(league) {
  const defaults = PO_DAYS[league] || PO_DAYS.threes;
  const names = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  document.querySelectorAll('#po-slots .po-slot').forEach((slot, i) => {
    const sel = slot.querySelector('.po-slot-day');
    sel.innerHTML = names.map((n, d) => `<option value="${d}">${n}</option>`).join('');
    sel.value = String(defaults[i] ?? 1);
    slot.querySelector('.po-slot-time').value = PO_TIMES[i] || '21:00';
  });
}
fillPlayoffSlotDays();

async function advancePlayoffRound(playoffId) {
  const start = prompt('Next round start date (YYYY-MM-DD). Leave blank to start the day after the last scheduled game:', '');
  if (start === null) return;
  const res = await fetch(`${API}/playoffs/${playoffId}/advance-round`, {
    method: 'POST',
    headers: adminJsonHeaders(),
    body: JSON.stringify(start.trim() ? { series_start_date: start.trim() } : {}),
  });
  if (!res.ok) {
    const err = await res.json();
    alert(err.error || 'Could not advance round');
    return;
  }
  showStatus('Next round matchups created!');
  await loadAdminPlayoffs();
}

async function deletePlayoff(playoffId) {
  if (!confirm('Delete this playoff bracket? This cannot be undone.')) return;
  const res = await fetch(`${API}/playoffs/${playoffId}`, { method: 'DELETE', headers: adminHeaders() });
  if (res.ok) { showStatus('Playoff deleted.'); await loadAdminPlayoffs(); }
  else { const e = await res.json(); alert(e.error || 'Failed to delete'); }
}

document.getElementById('po-season').addEventListener('change', async e => {
  const sId = e.target.value;
  if (!sId) return;
  fillPlayoffSlotDays(e.target.selectedOptions[0]?.dataset.league);
  try {
    const r = await fetch(`${API}/seasons/${sId}/cutoffs`, { headers: adminHeaders() });
    if (r.ok) {
      const d = await r.json();
      if (d.is_wildcard_mode) {
        const fmtSelect = document.getElementById('po-seeding-format');
        if (fmtSelect) fmtSelect.value = 'nhl_wildcard';
        if (d.league_cutoff) {
          const opt = document.querySelector(`#po-qualify option[value="${d.league_cutoff}"]`);
          if (opt) document.getElementById('po-qualify').value = d.league_cutoff;
        }
      }
    }
  } catch { /* ignore */ }
});

document.getElementById('playoff-form').addEventListener('submit', async e => {
  e.preventDefault();
  const series_schedule = [...document.querySelectorAll('#po-slots .po-slot')].map(el => ({
    weekday: Number(el.querySelector('.po-slot-day').value),
    time: el.querySelector('.po-slot-time').value,
  })).filter(s => s.time);
  const season_id    = document.getElementById('po-season').value;
  const teams_qualify = Number(document.getElementById('po-qualify').value);
  const min_games_played = Number(document.getElementById('po-min-gp').value);
  const series_length = Number(document.getElementById('po-series-length').value);
  const series_start_date = document.getElementById('po-start-date').value;
  const seeding_format = document.getElementById('po-seeding-format') ? document.getElementById('po-seeding-format').value : 'standard';

  if (!season_id) { alert('Please select a season.'); return; }
  if (!series_start_date) { alert('Please select a Round 1 start date.'); return; }

  const res = await fetch(`${API}/playoffs`, {
    method: 'POST',
    headers: adminJsonHeaders(),
    body: JSON.stringify({
      season_id: Number(season_id),
      teams_qualify,
      min_games_played,
      series_length,
      series_start_date,
      series_schedule,
      seeding_format
    }),
  });
  if (res.ok) {
    e.target.reset();
    fillPlayoffSlotDays();
    showStatus('Playoff bracket created!');
    await loadAdminPlayoffs();
  } else {
    const err = await res.json();
    alert(err.error || 'Failed to create playoff');
  }
});

// ── Init ──────────────────────────────────────────────────────────────────

checkAuth();

// ── Site Logo ─────────────────────────────────────────────────────────────

function previewSiteLogo(input) {
  const img = document.getElementById('site-logo-preview-new');
  if (img._objectUrl) { URL.revokeObjectURL(img._objectUrl); img._objectUrl = null; }
  if (input.files && input.files[0]) {
    img._objectUrl = URL.createObjectURL(input.files[0]);
    img.src = img._objectUrl;
    img.style.display = 'block';
  } else {
    img.style.display = 'none';
  }
}

// Preview helper for league-specific logo forms
function previewLeagueLogo(input, previewId) {
  const img = document.getElementById(previewId);
  if (!img) return;
  if (img._objectUrl) { URL.revokeObjectURL(img._objectUrl); img._objectUrl = null; }
  if (input.files && input.files[0]) {
    img._objectUrl = URL.createObjectURL(input.files[0]);
    img.src = img._objectUrl;
    img.style.display = 'block';
  } else {
    img.style.display = 'none';
  }
}

// Upload handler for league-specific logo forms (threes / sixes)
async function uploadLeagueLogo(leagueType, fileInputId, previewId, currentId, msgId) {
  const file = document.getElementById(fileInputId).files[0];
  const msg  = document.getElementById(msgId);
  if (!file) return;
  msg.style.color = '#8b949e';
  msg.textContent = 'Uploading…';
  const fd = new FormData();
  fd.append('logo', file);
  fd.append('league_type', leagueType);
  try {
    const res = await fetch(`${API}/admin/site-logo`, {
      method: 'POST',
      headers: { 'X-Admin-Token': getAdminToken() },
      body: fd,
    });
    if (res.ok) {
      msg.style.color = '#3fb950';
      msg.textContent = 'Logo updated!';
      const bust = `?v=${Date.now()}`;
      document.getElementById(currentId).src = `/api/site-logo?type=${leagueType}${bust}`;
      // Refresh league tab buttons that use this logo
      document.querySelectorAll(`.league-tab-btn[data-league="${leagueType}"] img`).forEach(i => {
        i.src = `/api/site-logo?type=${leagueType}${bust}`;
      });
      document.getElementById(fileInputId).value = '';
      const prev = document.getElementById(previewId);
      if (prev) { prev.style.display = 'none'; }
    } else {
      const data = await res.json().catch(() => ({}));
      msg.style.color = '#f85149';
      msg.textContent = data.error || `Upload failed (${res.status})`;
    }
  } catch {
    msg.style.color = '#f85149';
    msg.textContent = 'Network error – could not reach the server';
  }
}

// Wire up league logo forms
['threes', 'sixes'].forEach(lt => {
  const form = document.getElementById(`logo-form-${lt}`);
  if (form) {
    form.addEventListener('submit', async e => {
      e.preventDefault();
      await uploadLeagueLogo(lt, `logo-file-${lt}`, `logo-preview-${lt}`, `current-logo-${lt}`, `logo-msg-${lt}`);
    });
  }
});

document.getElementById('site-logo-form').addEventListener('submit', async e => {
  e.preventDefault();
  const file = document.getElementById('site-logo-file').files[0];
  const msg  = document.getElementById('site-logo-msg');
  if (!file) return;
  msg.style.color = '#8b949e';
  msg.textContent = 'Uploading…';
  const fd = new FormData();
  fd.append('logo', file);
  try {
    const res = await fetch(`${API}/admin/site-logo`, {
      method: 'POST',
      headers: { 'X-Admin-Token': getAdminToken() },
      body: fd,
    });
    if (res.ok) {
      msg.style.color = '#3fb950';
      msg.textContent = 'Logo updated!';
      // Refresh previews with cache-bust so the new image shows immediately
      const bust = `?v=${Date.now()}`;
      document.getElementById('current-site-logo-preview').src = `/api/site-logo${bust}`;
      // Refresh the nav logo on this page too
      const navLogo = document.querySelector('nav .brand-logo');
      if (navLogo) navLogo.src = `/api/site-logo${bust}`;
      document.getElementById('site-logo-file').value = '';
      document.getElementById('site-logo-preview-new').style.display = 'none';
    } else {
      const data = await res.json().catch(() => ({}));
      msg.style.color = '#f85149';
      msg.textContent = data.error || `Upload failed (${res.status})`;
    }
  } catch {
    msg.style.color = '#f85149';
    msg.textContent = 'Network error – could not reach the server';
  }
});

// ── Import tab ────────────────────────────────────────────────────────────

function showImportStatus(msg, ok) {
  const el = document.getElementById('import-status');
  if (!el) return;
  el.style.display = 'block';
  el.style.background = ok ? 'rgba(63,185,80,0.12)' : 'rgba(248,81,73,0.12)';
  el.style.border = ok ? '1px solid rgba(63,185,80,0.4)' : '1px solid rgba(248,81,73,0.4)';
  el.style.color = ok ? '#3fb950' : '#f85149';
  el.innerHTML = msg;
}

async function sendImport(data) {
  // Auto-detect MSO scraper format: a JSON array of game objects with MSO-specific fields.
  // The generic import format is always an object ({ seasons: [...] }), never an array.
  if (Array.isArray(data) && data.length > 0 && data[0] && (data[0].home_team || data[0].away_team || data[0].game_type)) {
    // Route to MSO import; show status in the generic import area too
    const msoSeasonSelect = document.getElementById('mso-season-select');
    const msoSeasonName = document.getElementById('mso-season-name');
    const hasSeasonInfo = (msoSeasonSelect && msoSeasonSelect.value) || (msoSeasonName && msoSeasonName.value && msoSeasonName.value.trim());
    if (!hasSeasonInfo) {
      showImportStatus(
        '🔄 This file is in MSO scraper format.<br>' +
        'Please scroll down to the <b>Import MSO Scraper JSON</b> section, ' +
        'select a season (or enter a new season name), and import the file there.',
        false
      );
      return;
    }
    showImportStatus('🔄 Detected MSO scraper format — importing…', true);
    await sendMsoImport(data);
    return;
  }
  try {
    const res = await fetch('/api/admin/import', {
      method: 'POST',
      headers: adminJsonHeaders(),
      body: JSON.stringify(data),
    });
    const json = await res.json().catch(() => ({}));
    if (res.ok && json.ok) {
      const s = json.summary || {};
      showImportStatus(
        `✅ Import complete!<br>` +
        `Seasons created: <b>${s.seasons_created}</b> &nbsp;|&nbsp; ` +
        `Existing: <b>${s.seasons_existing}</b><br>` +
        `Teams created: <b>${s.teams_created}</b><br>` +
        `Games created: <b>${s.games_created}</b> &nbsp;|&nbsp; ` +
        `Skipped (duplicate): <b>${s.games_skipped}</b><br>` +
        `Player stat rows: <b>${s.stats_rows}</b>`,
        true
      );
    } else {
      showImportStatus(`❌ Import failed: ${json.error || res.status}`, false);
    }
  } catch (e) {
    showImportStatus(`❌ Network error: ${e.message}`, false);
  }
}

async function runImport() {
  const fileInput = document.getElementById('import-file');
  if (!fileInput || !fileInput.files.length) {
    showImportStatus('❌ Please select a JSON file first.', false);
    return;
  }
  const file = fileInput.files[0];
  if (file.size > 10 * 1024 * 1024) {
    showImportStatus('❌ File too large (max 10 MB).', false);
    return;
  }
  let data;
  try {
    const text = await file.text();
    data = JSON.parse(text);
  } catch {
    showImportStatus('❌ Invalid JSON – could not parse the file.', false);
    return;
  }
  showImportStatus('⏳ Importing…', true);
  await sendImport(data);
}

async function runImportText() {
  const textarea = document.getElementById('import-json-text');
  if (!textarea || !textarea.value.trim()) {
    showImportStatus('❌ Please paste JSON data first.', false);
    return;
  }
  let data;
  try {
    data = JSON.parse(textarea.value.trim());
  } catch {
    showImportStatus('❌ Invalid JSON – check your pasted text.', false);
    return;
  }
  showImportStatus('⏳ Importing…', true);
  await sendImport(data);
}

// ── MSO Scraper JSON import ───────────────────────────────────────────────

function toggleMsoNewSeasonFields() {
  const sel = document.getElementById('mso-season-select');
  const fields = document.getElementById('mso-new-season-fields');
  if (sel && fields) {
    fields.style.display = sel.value ? 'none' : '';
  }
}

function toggleXlNewSeasonFields() {
  const sel = document.getElementById('xl-season-select');
  const fields = document.getElementById('xl-new-season-fields');
  if (sel && fields) {
    fields.style.display = sel.value ? 'none' : '';
  }
}

// Wire up the toggle when the select changes
document.addEventListener('DOMContentLoaded', () => {
  const sel = document.getElementById('mso-season-select');
  if (sel) sel.addEventListener('change', toggleMsoNewSeasonFields);
  const tlSel = document.getElementById('tl-dest-season');
  if (tlSel) tlSel.addEventListener('change', () => {
    document.getElementById('tl-new-season-fields').style.display = tlSel.value ? 'none' : '';
  });
  const xlSel = document.getElementById('xl-season-select');
  if (xlSel) xlSel.addEventListener('change', toggleXlNewSeasonFields);

  // Delegated click handler for the "Conf/Div" buttons in the seasons list
  const seasonsList = document.getElementById('seasons-list');
  if (seasonsList) {
    seasonsList.addEventListener('click', e => {
      const btn = e.target.closest('button[data-manage-conf]');
      if (!btn) return;
      const sid = Number(btn.dataset.manageConf);
      // Find the season name from allSeasons
      const s = allSeasons.find(x => x.id === sid);
      manageSeasonConf(sid, s ? s.name : `Season ${sid}`);
    });
  }
});

function showMsoImportStatus(msg, ok, id) {
  const el = document.getElementById(id || 'mso-import-status');
  if (!el) return;
  el.style.display = 'block';
  const color = ok === 'warning' ? '210,153,34' : ok ? '63,185,80' : '248,81,73';
  el.style.background = `rgba(${color},0.12)`;
  el.style.border = `1px solid rgba(${color},0.4)`;
  el.style.color = ok === 'warning' ? '#d29922' : ok ? '#3fb950' : '#f85149';
  el.textContent = msg;
}

async function sendMsoImport(gamesArray, ids, warnings = []) {
  ids = ids || { select: 'mso-season-select', name: 'mso-season-name', league: 'mso-league-type', status: 'mso-import-status' };
  const show = (m, ok) => showMsoImportStatus(m, ok, ids.status);
  const seasonSelect = document.getElementById(ids.select);
  const existingSeasonId = seasonSelect ? seasonSelect.value : '';
  const seasonName = (document.getElementById(ids.name) || {}).value || '';
  const leagueType = (document.getElementById(ids.league) || {}).value || '';

  if (!existingSeasonId && !seasonName.trim()) {
    show('❌ Please select an existing season or enter a new season name.', false);
    return;
  }

  const body = { games: gamesArray };
  if (existingSeasonId) {
    body.season_id = Number(existingSeasonId);
  } else {
    body.season_name = seasonName.trim();
    body.league_type = leagueType;
  }

  show('⏳ Importing… this may take a moment for large files.', true);
  try {
    const res = await fetch('/api/admin/import-mso-json', {
      method: 'POST',
      headers: adminJsonHeaders(),
      body: JSON.stringify(body),
    });
    const json = await res.json().catch(() => ({}));
    if (res.ok && json.ok) {
      const s = json.summary || {};
      const MAX_DISPLAYED_ERRORS = 10;
      const partial = (s.errors && s.errors.length) || warnings.length;
      let msg = `${partial ? '⚠️' : '✅'} ${ids.status === 'tl-import-status' ? 'TeamLinkt' : 'MSO'} import complete${partial ? ' with warnings' : ''}!\n` +
        `Season: ${s.season || seasonName}\n` +
        `Teams created: ${s.teams_created}\n` +
        `Games created: ${s.games_created}  |  Skipped: ${s.games_skipped}\n` +
        `Games with stats: ${s.stats_imported}\n` +
        `Playoff series created: ${s.playoff_series_created}`;
      if (s.errors && s.errors.length) {
        msg += `\n\nErrors (${s.errors.length}):\n` + s.errors.slice(0, MAX_DISPLAYED_ERRORS).join('\n');
        if (s.errors.length > MAX_DISPLAYED_ERRORS) msg += `\n…and ${s.errors.length - MAX_DISPLAYED_ERRORS} more`;
        msg += '\nSaved games are skipped on re-import, including games with failed stats.';
      }
      if (ids.status === 'tl-import-status' && s.games_skipped) {
        msg += '\n\nExisting games were skipped; their previously saved stats were not changed.';
      }
      if (warnings.length) {
        msg += `\n\nTeamLinkt source warnings (${warnings.length}; listed by event):\n${warnings.join('\n')}`;
      }
      show(msg, partial ? 'warning' : true);
      // Refresh seasons list to show any newly created seasons
      if (typeof loadSeasons === 'function') loadSeasons();
    } else {
      show(`❌ Import failed: ${json.error || res.status}`, false);
    }
  } catch (e) {
    show(`❌ Network error: ${e.message}`, false);
  }
}

async function runTeamLinktImport() {
  const ids = { select: 'tl-dest-season', name: 'tl-season-name', league: 'tl-league-type', status: 'tl-import-status' };
  const show = (m, ok) => showMsoImportStatus(m, ok, ids.status);
  const btn = document.getElementById('tl-import-btn');
  const season = document.getElementById('tl-season').value;
  if (!document.getElementById(ids.select).value && !document.getElementById(ids.name).value.trim()) {
    show('❌ Choose an existing season or enter a new season name.', false);
    return;
  }
  btn.disabled = true;
  show('⏳ Reading games and stats from TeamLinkt… this can take a minute.', true);
  try {
    const res = await fetch(`/api/admin/teamlinkt/games?season=${encodeURIComponent(season)}`, { headers: adminJsonHeaders() });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(json.error || res.status);
    if (!json.games.length) throw new Error('No games found for that season.');
    await sendMsoImport(json.games, ids, json.warnings || []);
  } catch (e) {
    show(`❌ ${e.message}`, false);
  } finally {
    btn.disabled = false;
  }
}

async function runMsoImport() {
  const fileInput = document.getElementById('mso-import-file');
  if (!fileInput || !fileInput.files.length) {
    showMsoImportStatus('❌ Please select a JSON file first.', false);
    return;
  }
  const file = fileInput.files[0];
  if (file.size > 50 * 1024 * 1024) {
    showMsoImportStatus('❌ File too large (max 50 MB).', false);
    return;
  }
  let data;
  try {
    const text = await file.text();
    data = JSON.parse(text);
  } catch {
    showMsoImportStatus('❌ Invalid JSON – could not parse the file.', false);
    return;
  }
  if (!Array.isArray(data)) {
    showMsoImportStatus('❌ Expected a JSON array of game objects.', false);
    return;
  }
  await sendMsoImport(data);
}

async function runMsoImportText() {
  const textarea = document.getElementById('mso-import-text');
  if (!textarea || !textarea.value.trim()) {
    showMsoImportStatus('❌ Please paste JSON data first.', false);
    return;
  }
  let data;
  try {
    data = JSON.parse(textarea.value.trim());
  } catch {
    showMsoImportStatus('❌ Invalid JSON – check your pasted text.', false);
    return;
  }
  if (!Array.isArray(data)) {
    showMsoImportStatus('❌ Expected a JSON array of game objects.', false);
    return;
  }
  await sendMsoImport(data);
}

// ── Excel schedule import ─────────────────────────────────────────────────

let msoRosterPreview = null;

function msoRosterInputs() {
  const raw = document.getElementById('mso-roster-url').value.trim();
  const sourceSeason = document.getElementById('mso-roster-source-season').value.trim();
  const season_id = document.getElementById('mso-roster-season').value;
  if (!raw || !season_id) throw new Error('Select a destination season and enter a standings URL.');
  let url;
  try { url = new URL(raw); } catch { throw new Error('Enter a valid standings URL.'); }
  if (sourceSeason) {
    if (!/^\d+$/.test(sourceSeason)) throw new Error('MyStatsOnline season ID must be numeric.');
    url.searchParams.set('IDSeason', sourceSeason);
  }
  if (!url.searchParams.get('IDSeason')) throw new Error('Enter the MyStatsOnline season ID or include IDSeason in the URL.');
  return { url: url.toString(), season_id };
}

async function previewMsoRosters() {
  const status = document.getElementById('mso-roster-status');
  const previewButton = document.getElementById('mso-roster-preview-btn');
  const importButton = document.getElementById('mso-roster-import-btn');
  msoRosterPreview = null;
  importButton.hidden = true;
  let input;
  try { input = msoRosterInputs(); } catch (err) { status.textContent = err.message; return; }
  previewButton.disabled = true;
  status.textContent = 'Loading standings and team rosters…';
  try {
    const response = await fetch(`${API}/admin/import-mso-rosters`, {
      method: 'POST', headers: { ...adminHeaders(), 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
    msoRosterPreview = { ...input, token: data.token };
    status.textContent = `Import into: ${data.season}\nMyStatsOnline season: ${data.source_season}\n${data.teams.length} teams; ${data.add} assignments to add, ${data.existing} already assigned.\n\n` +
      data.teams.map(t => `${t.name} (${t.players.length}): ${t.players.map(p => p.name).join(', ') || 'No players'}`).join('\n') +
      (data.warnings.length ? `\n\nSkipped / warnings:\n${data.warnings.join('\n')}` : '');
    importButton.hidden = !data.add;
  } catch (err) { status.textContent = err.message; }
  finally { previewButton.disabled = false; }
}

async function importMsoRosters() {
  const preview = msoRosterPreview;
  if (!preview) return;
  const status = document.getElementById('mso-roster-status');
  const previewButton = document.getElementById('mso-roster-preview-btn');
  const importButton = document.getElementById('mso-roster-import-btn');
  try {
    const input = msoRosterInputs();
    if (input.url !== preview.url || input.season_id !== preview.season_id) throw new Error('The URL or season changed; preview again.');
  } catch (err) { status.textContent = err.message; importButton.hidden = true; msoRosterPreview = null; return; }
  previewButton.disabled = true;
  importButton.disabled = true;
  status.textContent = 'Importing season rosters…';
  try {
    const response = await fetch(`${API}/admin/import-mso-rosters`, {
      method: 'POST', headers: { ...adminHeaders(), 'Content-Type': 'application/json' },
      body: JSON.stringify(preview),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
    status.textContent = `Imported ${data.added} season assignments (${data.created} new players); ${data.existing} already assigned.` +
      (data.warnings.length ? `\n\nSkipped / warnings:\n${data.warnings.join('\n')}` : '');
  } catch (err) { status.textContent = `Import failed: ${err.message}`; }
  finally {
    msoRosterPreview = null;
    importButton.hidden = true;
    importButton.disabled = false;
    previewButton.disabled = false;
  }
}

let msoSchedulePreview = null;

async function previewMsoSchedule() {
  const status = document.getElementById('mso-schedule-status');
  const previewButton = document.getElementById('mso-schedule-preview-btn');
  const importButton = document.getElementById('mso-schedule-import-btn');
  const url = document.getElementById('mso-schedule-url').value.trim();
  const season_id = document.getElementById('mso-schedule-season').value;
  msoSchedulePreview = null;
  importButton.hidden = true;
  document.getElementById('mso-bracket-options').hidden = true;
  if (!url || !season_id) { status.textContent = 'Select a season and enter a schedule URL.'; return; }
  previewButton.disabled = true;
  status.textContent = 'Loading schedule…';
  try {
    const response = await fetch(`${API}/admin/import-mso-schedule`, {
      method: 'POST', headers: { ...adminHeaders(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ url, season_id }),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
    if (!data.games.length) { status.textContent = 'No games found in this MyStatsOnline season.'; return; }
    msoSchedulePreview = { url, season_id, games: data.games, bracketToken: data.bracket_token };
    const skipped = data.games.filter(g => g.skipped).length;
    const updates = data.games.filter(g => g.winner_update).length;
    status.textContent = `Import into: ${data.season}${data.playoff_season_will_be_created ? ' (will be created when importing)' : ''}${data.source_season ? `\nMyStatsOnline season: ${data.source_season}` : ''}\n${data.games.length} games found: ${skipped} already exist and will be skipped; ${updates} existing forfeit winners to update; ${data.games.length - skipped - updates} to import.${data.bracket_note ? `\n${data.bracket_note}` : ''}\n\n` +
      data.games.map(g => `${g.date} ${g.time || ''} ${g.home} vs ${g.away} — ${g.status}${g.status === 'scheduled' ? '' : ` ${g.home_score}–${g.away_score}`}${g.is_forfeit ? ` (winner: ${g.forfeit_winner === 'home' ? g.home : g.forfeit_winner === 'away' ? g.away : 'not identified'})` : ''}${g.winner_update ? ' (update existing forfeit winner)' : g.skipped ? ' (already exists; skip)' : ''}${g.non_final_score ? ' (source not final; will be marked complete)' : ''}`).join('\n');
    document.getElementById('mso-bracket-options').hidden = !data.bracket_token;
    importButton.textContent = data.bracket_token ? 'Import games and build bracket' : 'Import previewed games';
    importButton.hidden = skipped === data.games.length && !data.bracket_token;
  } catch (err) {
    status.textContent = `Could not preview schedule: ${err.message}`;
  } finally { previewButton.disabled = false; }
}

async function importMsoSchedule() {
  const preview = msoSchedulePreview;
  if (!preview) return;
  const status = document.getElementById('mso-schedule-status');
  const previewButton = document.getElementById('mso-schedule-preview-btn');
  const importButton = document.getElementById('mso-schedule-import-btn');
  if (document.getElementById('mso-schedule-url').value.trim() !== preview.url ||
      document.getElementById('mso-schedule-season').value !== preview.season_id) {
    status.textContent = 'The URL or destination season changed. Preview the schedule again.';
    importButton.hidden = true;
    msoSchedulePreview = null;
    return;
  }
  previewButton.disabled = true;
  importButton.disabled = true;
  let success = 0, players = 0, updated = 0, skipped = preview.games.filter(game => game.skipped).length;
  const errors = [], warnings = [];
  const pending = preview.games.filter(game => !game.skipped);
  let stopped = '';
  let bracketMessage = '';
  const seriesLength = preview.bracketToken ? Number(document.getElementById('mso-bracket-length').value) : null;
  if (preview.bracketToken && (!Number.isInteger(seriesLength) || seriesLength < 1 || seriesLength > 15 || seriesLength % 2 !== 1)) {
    status.textContent = 'Playoff series length must be an odd number from 1 to 15.';
    importButton.disabled = false;
    previewButton.disabled = false;
    return;
  }
  for (const [index, game] of pending.entries()) {
    status.textContent = `Importing ${index + 1} of ${pending.length}: ${game.home} vs ${game.away}\nImported: ${success}, skipped: ${skipped}, failed: ${errors.length}` + (errors.length ? `\n\n${errors.join('\n')}` : '');
    try {
      const response = await fetch(`${API}/admin/import-mso-schedule`, {
        method: 'POST', headers: { ...adminHeaders(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: preview.url, season_id: preview.season_id, token: game.token, game_id: game.id }),
      });
      const data = await response.json();
      if (!response.ok) {
        if ([401, 403, 409].includes(response.status)) {
          stopped = data.error || `HTTP ${response.status}`;
          break;
        }
        throw new Error(data.error || `HTTP ${response.status}`);
      }
      if (data.skipped) { skipped++; continue; }
      if (data.winner_updated) { updated++; continue; }
      success++;
      players += data.players;
      if (game.status === 'complete' && data.players === 0) warnings.push(`${game.date} ${game.home} vs ${game.away}: no player stats found`);
    } catch (err) { errors.push(`${game.date} ${game.home} vs ${game.away} (ID ${game.id}): ${err.message}`); }
  }
  if (preview.bracketToken && !stopped && !errors.length) {
    status.textContent = 'Building the playoff bracket…';
    try {
      const response = await fetch(`${API}/admin/import-mso-schedule`, {
        method: 'POST', headers: { ...adminHeaders(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: preview.url, season_id: preview.season_id, token: preview.bracketToken, build_bracket: true, series_length: seriesLength }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
      bracketMessage = '\nPlayoff bracket created.';
    } catch (err) { bracketMessage = `\nBracket not created: ${err.message}`; }
  } else if (preview.bracketToken) bracketMessage = '\nBracket not created; resolve the import errors and preview again.';
  status.textContent = `${stopped ? 'Import stopped' : 'Import finished'}: ${success} imported, ${skipped} skipped, ${errors.length} failed; ${players} player rows imported; ${updated} forfeit winners updated.${bracketMessage}` +
    (stopped ? `\n${stopped}\nPreview again to resume.` : '') +
    (warnings.length ? `\n\nWarnings:\n${warnings.join('\n')}` : '') +
    (errors.length ? `\n\nErrors:\n${errors.join('\n')}\n\nPreview again and retry after resolving errors.` : '');
  msoSchedulePreview = null;
  importButton.hidden = true;
  document.getElementById('mso-bracket-options').hidden = true;
  importButton.disabled = false;
  previewButton.disabled = false;
  if (typeof loadSeasons === 'function') await loadSeasons();
}

function showXlImportStatus(msg, ok) {
  const el = document.getElementById('xl-import-status');
  if (!el) return;
  el.style.display = 'block';
  el.style.background = ok ? 'rgba(63,185,80,0.12)' : 'rgba(248,81,73,0.12)';
  el.style.border = ok ? '1px solid rgba(63,185,80,0.4)' : '1px solid rgba(248,81,73,0.4)';
  el.style.color = ok ? '#3fb950' : '#f85149';
  el.textContent = msg;
}

async function runExcelImport() {
  const fileInput    = document.getElementById('xl-import-file');
  const seasonSelect = document.getElementById('xl-season-select');
  const existingSeasonId = seasonSelect ? seasonSelect.value : '';
  const seasonName   = (document.getElementById('xl-season-name')  || {}).value || '';
  const leagueType   = (document.getElementById('xl-league-type')  || {}).value || '';
  const leagueId     = (document.getElementById('xl-league-id')    || {}).value || '';

  if (!fileInput || !fileInput.files.length) {
    showXlImportStatus('❌ Please select an Excel (.xlsx / .xls) or CSV file first.', false);
    return;
  }
  if (!existingSeasonId && !seasonName.trim()) {
    showXlImportStatus('❌ Please select an existing season or enter a new season name.', false);
    return;
  }
  const file = fileInput.files[0];
  if (file.size > 20 * 1024 * 1024) {
    showXlImportStatus('❌ File too large (max 20 MB).', false);
    return;
  }

  showXlImportStatus('⏳ Uploading and processing schedule…', true);

  const fd = new FormData();
  fd.append('file', file);
  if (existingSeasonId) {
    fd.append('season_id', existingSeasonId);
  } else {
    fd.append('season_name', seasonName.trim());
    fd.append('league_type', leagueType);
  }
  if (leagueId.trim()) {
    fd.append('league_id', leagueId.trim());
  }

  try {
    const token = getAdminToken();
    const res = await fetch('/api/admin/import-excel', {
      method: 'POST',
      headers: { 'X-Admin-Token': token },
      body: fd,
    });
    const json = await res.json().catch(() => ({}));
    if (res.ok && json.ok) {
      const s = json.summary || {};
      const MAX_DISPLAYED_ERRORS = 10;
      let msg = `✅ Schedule import complete!\n` +
        `Season: ${s.season || seasonName}\n` +
        `Total games in file: ${s.total_games_in_file ?? '–'}\n` +
        `Games created: ${s.games_created}  |  Updated: ${s.games_updated ?? 0}  |  Skipped: ${s.games_skipped}\n` +
        `Teams created: ${s.teams_created}${s.created_team_names && s.created_team_names.length ? ` (${s.created_team_names.join(', ')})` : ''}`;
      if (s.stats_fetched > 0) {
        msg += `\nGames with stats fetched: ${s.stats_fetched}  |  Stats skipped: ${s.stats_skipped}`;
      }
      if (s.errors && s.errors.length) {
        msg += `\n\nErrors (${s.errors.length}):\n` + s.errors.slice(0, MAX_DISPLAYED_ERRORS).join('\n');
        if (s.errors.length > MAX_DISPLAYED_ERRORS) msg += `\n…and ${s.errors.length - MAX_DISPLAYED_ERRORS} more`;
      }
      showXlImportStatus(msg, true);
      // Reload seasons in case a new season or teams were added
      if (!existingSeasonId && typeof loadSeasons === 'function') {
        await loadSeasons();
      }
    } else {
      showXlImportStatus(`❌ Import failed: ${json.error || res.status}`, false);
    }
  } catch (e) {
    showXlImportStatus(`❌ Network error: ${e.message}`, false);
  }
}


// ── Records Settings ──────────────────────────────────────────────────────

async function loadRecordsSettings() {
  try {
    const res = await fetch(`${API}/admin/records-settings`, { headers: adminHeaders() });
    if (!res.ok) return;
    const data = await res.json();
    const inp = document.getElementById('rec-goalie-min-gp');
    if (inp) inp.value = data.goalie_season_min_gp ?? 16;
    const inp2 = document.getElementById('goalie-stats-min-gp');
    if (inp2) inp2.value = data.goalie_stats_min_gp ?? 5;
  } catch (e) { /* silently ignore */ }
}

async function saveRecordsSettings() {
  const inp = document.getElementById('rec-goalie-min-gp');
  const inp2 = document.getElementById('goalie-stats-min-gp');
  const msg = document.getElementById('rec-settings-msg');
  if (!inp) return;
  const val = parseInt(inp.value, 10);
  const val2 = inp2 ? parseInt(inp2.value, 10) : null;
  if (isNaN(val) || val < 1) {
    msg.textContent = '⚠ Enter a valid number ≥ 1';
    msg.style.color = '#f85149';
    return;
  }
  if (val2 !== null && (isNaN(val2) || val2 < 1)) {
    msg.textContent = '⚠ Enter a valid number ≥ 1 for stats min GP';
    msg.style.color = '#f85149';
    return;
  }
  const body = { goalie_season_min_gp: val };
  if (val2 !== null) body.goalie_stats_min_gp = val2;
  try {
    const res = await fetch(`${API}/admin/records-settings`, {
      method: 'POST',
      headers: { ...adminHeaders(), 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (res.ok) {
      msg.textContent = '✅ Saved';
      msg.style.color = '#3fb950';
    } else {
      msg.textContent = '❌ Error saving';
      msg.style.color = '#f85149';
    }
  } catch (e) {
    msg.textContent = '❌ Network error';
    msg.style.color = '#f85149';
  }
  setTimeout(() => { if (msg) msg.textContent = ''; }, 3000);
}

async function loadNameChangeRequests() {
  const container = document.getElementById('name-change-list');
  if (!container) return;
  try {
    const res = await fetch(`${API}/admin/name-change-requests`, { headers: adminHeaders() });
    if (!res.ok) { container.innerHTML = '<p style="color:#f85149;">Failed to load requests.</p>'; return; }
    const requests = await res.json();
    if (!requests.length) {
      container.innerHTML = '<p style="color:#8b949e;font-size:0.88rem;">No pending name change requests.</p>';
      return;
    }
    container.innerHTML = `<div class="admin-table-wrap"><table style="width:100%;border-collapse:collapse;">
      <thead><tr style="color:#8b949e;font-size:0.82rem;">
        <th style="text-align:left;padding:0.35rem 0.5rem;">User</th>
        <th style="text-align:left;padding:0.35rem 0.5rem;">Old Name</th>
        <th style="text-align:left;padding:0.35rem 0.5rem;">New Name</th>
        <th style="text-align:left;padding:0.35rem 0.5rem;">Date</th>
        <th style="padding:0.35rem 0.5rem;"></th>
      </tr></thead>
      <tbody>${requests.map(r => `
        <tr style="border-top:1px solid #21262d;">
          <td style="padding:0.4rem 0.5rem;">${escAttr(r.current_username)}${r.discord ? ` <span style="color:#5865f2;font-size:0.8rem;">(${escAttr(r.discord)})</span>` : ''}</td>
          <td style="padding:0.4rem 0.5rem;color:#8b949e;">${escAttr(r.old_name)}</td>
          <td style="padding:0.4rem 0.5rem;font-weight:600;">${escAttr(r.new_name)}</td>
          <td style="padding:0.4rem 0.5rem;color:#8b949e;font-size:0.8rem;">${new Date(r.created_at).toLocaleDateString()}</td>
          <td style="padding:0.4rem 0.5rem;white-space:nowrap;">
            <button onclick="approveNameChange(${r.id})" style="background:#1f4b2f;color:#3fb950;border:1px solid #3fb950;border-radius:4px;padding:0.2rem 0.6rem;font-size:0.8rem;cursor:pointer;margin-right:0.3rem;">Approve</button>
            <button onclick="declineNameChange(${r.id})" style="background:#4b1f1f;color:#f85149;border:1px solid #f85149;border-radius:4px;padding:0.2rem 0.6rem;font-size:0.8rem;cursor:pointer;">Decline</button>
          </td>
        </tr>`).join('')}
      </tbody>
    </table></div>`;
    _refreshAdminGlobalSearchIfActive();
  } catch { container.innerHTML = '<p style="color:#f85149;font-size:0.88rem;">Failed to load name change requests.</p>'; }
}

async function approveNameChange(id) {
  if (!confirm('Approve this name change? This will update all stats records.')) return;
  const res = await fetch(`${API}/admin/name-change-requests/${id}/approve`, { method: 'POST', headers: adminHeaders() });
  if (res.ok) { showStatus('Name change approved!'); await loadNameChangeRequests(); }
  else { const e = await res.json().catch(() => ({})); alert(e.error || 'Failed to approve'); }
}

async function declineNameChange(id) {
  if (!confirm('Decline this name change request?')) return;
  const res = await fetch(`${API}/admin/name-change-requests/${id}/decline`, { method: 'POST', headers: adminHeaders() });
  if (res.ok) { showStatus('Name change declined.'); await loadNameChangeRequests(); }
  else { const e = await res.json().catch(() => ({})); alert(e.error || 'Failed to decline'); }
}

// --------------------------------------------------------------------------
// Awards Tab
// --------------------------------------------------------------------------

let awardsTabData = {
  awardDefs: [],       // all award_defs rows
  seasonWinners: [],   // season_awards rows for current season
  teamAwards: [],      // season_award_teams rows for current season
  allPlayers: [],      // all player names for search
  allTeams: [],        // all teams
  calderEligible: [],  // Calder-eligible players
  currentAwardKey: null,
  currentAwardName: '',
  currentSeasonId: null,
  settings: { champ_min_gp: 6, pres_min_gp: 6, calder_max_prior_gp: 6 },
  selectedPlayerName: null,
};

async function preloadAwardsPlayerData(seasonId) {
  if (!seasonId) return;
  try {
    const [pRes, ldRes, calderRes] = await Promise.all([
      fetch(`${API}/players?type=${adminLeagueFilter}`, { headers: adminHeaders() }).catch(() => ({ ok: false })),
      fetch(`${API}/stats/leaders?season_id=${seasonId}`, { headers: adminHeaders() }).catch(() => ({ ok: false })),
      fetch(`${API}/admin/awards/season/${seasonId}/calder-eligible`, { headers: adminHeaders() }).catch(() => ({ ok: false })),
    ]);
    const allPlayers = (pRes && pRes.ok) ? await pRes.json().catch(() => []) : [];
    const names = new Set((allPlayers || []).map(p => p.name).filter(Boolean));
    if (ldRes && ldRes.ok) {
      const ld = await ldRes.json().catch(() => ({}));
      (ld.skaters || []).forEach(s => names.add(s.name));
      (ld.goalies || []).forEach(s => names.add(s.name));
    }
    awardsTabData.allPlayers = [...names].filter(Boolean).sort((a, b) => a.localeCompare(b));

    if (calderRes && calderRes.ok) {
      const data = await calderRes.json().catch(() => ({ eligible: [] }));
      awardsTabData.calderEligible = (data.eligible || []).map(e => e.player_name);
    }
  } catch { /* ignore */ }
}

async function loadAwardsTab() {
  const seasonId = adminSeasonFilter;
  awardsTabData.currentSeasonId = seasonId;

  const noSeason = document.getElementById('awards-no-season');
  const seasonBar = document.getElementById('awards-season-bar');
  const autoBar = document.getElementById('awards-auto-bar');
  const grid = document.getElementById('awards-grid');
  const settingsSection = document.getElementById('awards-settings-section');

  if (!seasonId) {
    if (noSeason) noSeason.style.display = '';
    if (seasonBar) seasonBar.style.display = 'none';
    if (autoBar) autoBar.style.display = 'none';
    if (grid) { grid.style.display = 'none'; grid.innerHTML = ''; }
    if (settingsSection) settingsSection.style.display = 'none';
    return;
  }

  if (noSeason) noSeason.style.display = 'none';
  if (seasonBar) seasonBar.style.display = '';
  if (autoBar) autoBar.style.display = '';
  if (grid) grid.style.display = 'grid';
  if (settingsSection) settingsSection.style.display = '';

  // Find season name
  const seasonSel = document.getElementById('admin-season-filter');
  const seasonName = seasonSel ? (seasonSel.options[seasonSel.selectedIndex]?.text || `Season ${seasonId}`) : `Season ${seasonId}`;
  const seasonLabel = document.getElementById('awards-season-label');
  if (seasonLabel) seasonLabel.textContent = `Showing awards for: ${seasonName}`;

  // Start preloading players and calder eligible in background immediately
  preloadAwardsPlayerData(seasonId);

  try {
    const teamsUrl = seasonId
      ? `${API}/seasons/${seasonId}/teams`
      : `${API}/teams`;
    const [defsRes, winnersRes, settingsRes, teamAwardsRes, teamsRes] = await Promise.all([
      fetch(`${API}/awards`, { headers: adminHeaders() }),
      fetch(`${API}/awards/season/${seasonId}`, { headers: adminHeaders() }),
      fetch(`${API}/admin/awards/settings`, { headers: adminHeaders() }),
      fetch(`${API}/awards/season/${seasonId}/team-awards`, { headers: adminHeaders() }),
      fetch(teamsUrl, { headers: adminHeaders() }),
    ]);
    awardsTabData.awardDefs = defsRes.ok ? await defsRes.json() : [];
    awardsTabData.seasonWinners = winnersRes.ok ? await winnersRes.json() : [];
    awardsTabData.settings = settingsRes.ok ? await settingsRes.json() : { champ_min_gp: 6, pres_min_gp: 6, calder_max_prior_gp: 6 };
    awardsTabData.teamAwards = teamAwardsRes.ok ? await teamAwardsRes.json() : [];
    const fetchedTeams = teamsRes.ok ? await teamsRes.json() : [];
    awardsTabData.allTeams = seasonId
      ? fetchedTeams
      : fetchedTeams.filter(t => !t.league_type || t.league_type === adminLeagueFilter);

    // Populate settings form
    const champEl = document.getElementById('award-champ-min-gp');
    const presEl = document.getElementById('award-pres-min-gp');
    const calderEl = document.getElementById('award-calder-max-gp');
    if (champEl) champEl.value = awardsTabData.settings.champ_min_gp;
    if (presEl) presEl.value = awardsTabData.settings.pres_min_gp;
    if (calderEl) calderEl.value = awardsTabData.settings.calder_max_prior_gp;

    renderAwardsGrid();
    loadAwardVotes();
  } catch (e) {
    if (grid) grid.innerHTML = `<p style="color:#f85149;">Failed to load awards: ${e.message}</p>`;
  }
}

async function loadAwardVotes() {
  const body = document.getElementById('award-votes-body');
  const sid = awardsTabData.currentSeasonId;
  if (!body || !sid) return;
  try {
    const res = await fetch(`${API}/admin/award-votes/season/${sid}`, { headers: adminHeaders() });
    const d = await res.json();
    if (!res.ok) throw new Error(d.error || 'Failed to load votes');
    body.innerHTML = `<div class="award-vote-rules" style="display:flex;gap:0.6rem;flex-wrap:wrap;align-items:center;margin-bottom:0.75rem;">
      <strong>Default voting rules</strong>
      <label>Min games <input type="number" min="0" max="999" id="av-default-min" value="${d.defaults.min_gp}" style="width:4.5rem;"></label>
      <label>Auto-close <input type="datetime-local" id="av-default-close" value="${d.defaults.closes_at ? awardLocalInput(d.defaults.closes_at) : ''}"></label>
      <button onclick="saveAwardVoteDefaults()">Save defaults</button>
      <span style="color:#8b949e;font-size:0.82rem;">Blank individual fields use these defaults.</span>
    </div><p style="color:#8b949e;font-size:0.82rem;">${d.voter_count} owner/GM voter(s) with linked accounts.</p>` + d.awards.map(a => {
      const tally = a.tally.map(t => `<li><strong>${escAttr(t.player_name)}</strong> — ${t.votes} vote(s) (${a.vote_count ? Math.round(1000 * t.votes / a.vote_count) / 10 : 0}%) ${t.voters.map(v => `<span style="color:#8b949e;">${escAttr(v.name)}${v.candidate_type === 'goalie' ? ' (Goalie)' : v.candidate_type === 'skater' ? ' (Skater)' : ''} <button onclick="removeAwardVote('${escAttr(a.key)}', ${Number(v.id)})">Remove vote</button></span>`).join(' ')}</li>`).join('');
      const k = escAttr(a.key);
      return `<div style="background:#161b22;border:1px solid #30363d;border-radius:8px;padding:0.75rem 1rem;margin-bottom:0.6rem;">
        <div style="display:flex;justify-content:space-between;gap:0.5rem;flex-wrap:wrap;align-items:center;">
          <strong>${escAttr(a.name)}</strong>
          <span style="font-size:0.8rem;color:${a.has_ballot ? (a.is_open ? '#3fb950' : '#d29922') : '#8b949e'};">${a.has_ballot ? (a.is_open ? 'Open' : 'Closed') : 'Not set up'} · ${a.vote_count} vote(s)</span>
        </div>
        <div style="display:flex;gap:0.4rem;flex-wrap:wrap;margin:0.5rem 0;">
          ${a.has_ballot && a.is_open ? `<button onclick="setAwardBallot('${k}', false)">Close</button>` : `<button onclick="setAwardBallot('${k}', true)">${a.has_ballot ? 'Reopen' : 'Create &amp; open'}</button>`}
          ${a.has_ballot ? `<button onclick="removeAwardBallot('${k}')">Remove ballot</button>` : ''}
        </div>
        <div class="award-vote-rules" style="display:flex;gap:0.6rem;flex-wrap:wrap;align-items:center;margin-bottom:0.5rem;font-size:0.82rem;color:#8b949e;">
          <label>Min games override <input type="number" min="0" max="999" id="av-min-${k}" value="${a.min_gp_override == null ? '' : a.min_gp_override}" placeholder="Default" style="width:5rem;"></label>
          <label>Auto-close override <input type="datetime-local" id="av-close-${k}" value="${a.closes_at_override ? awardLocalInput(a.closes_at_override) : ''}"></label>
          <button onclick="saveAwardVoteRules('${k}')">Save overrides</button>
        </div>
        ${tally ? `<ol class="award-vote-tally" style="margin:0;padding-left:1.2rem;font-size:0.85rem;">${tally}</ol>` : ''}
      </div>`;
    }).join('');
  } catch (e) {
    body.innerHTML = `<p style="color:#f85149;">${escAttr(e.message)}</p>`;
  }
}

async function awardVoteRequest(url, method, payload, okMsg) {
  const res = await fetch(url, { method, headers: adminJsonHeaders(), body: payload ? JSON.stringify(payload) : undefined });
  const d = await res.json().catch(() => ({}));
  if (!res.ok) { showStatus(d.error || 'Request failed', true); return false; }
  showStatus(okMsg);
  return d;
}

function awardLocalInput(iso) {
  const d = new Date(iso);
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}

async function saveAwardVoteRules(key) {
  const sid = awardsTabData.currentSeasonId;
  const close = document.getElementById(`av-close-${key}`).value;
  const payload = {
    award_key: key,
    min_gp: document.getElementById(`av-min-${key}`).value === '' ? null : Number(document.getElementById(`av-min-${key}`).value),
    closes_at: close ? new Date(close).toISOString() : null,
  };
  if (await awardVoteRequest(`${API}/admin/award-votes/season/${sid}`, 'POST', payload, 'Voting rules saved')) loadAwardVotes();
}

async function saveAwardVoteDefaults() {
  const sid = awardsTabData.currentSeasonId;
  const min = document.getElementById('av-default-min').value;
  if (min === '') { showStatus('Enter a default minimum games value', true); return; }
  const close = document.getElementById('av-default-close').value;
  const payload = { min_gp: Number(min), closes_at: close ? new Date(close).toISOString() : null };
  if (await awardVoteRequest(`${API}/admin/award-votes/season/${sid}/defaults`, 'POST', payload, 'Default voting rules saved')) loadAwardVotes();
}

async function removeAwardVote(key, voteId) {
  if (!confirm('Remove this vote? The voter can vote again while the ballot is open.')) return;
  const sid = awardsTabData.currentSeasonId;
  if (await awardVoteRequest(`${API}/admin/award-votes/season/${sid}/${key}/vote/${voteId}`, 'DELETE', null, 'Vote removed')) loadAwardVotes();
}

async function setAwardBallot(key, open) {
  const sid = awardsTabData.currentSeasonId;
  if (await awardVoteRequest(`${API}/admin/award-votes/season/${sid}`, 'POST', { award_key: key, open }, open ? 'Voting opened' : 'Voting closed')) loadAwardVotes();
}

async function removeAwardBallot(key) {
  if (!confirm('Remove this vote and delete all votes cast for it?')) return;
  const sid = awardsTabData.currentSeasonId;
  if (await awardVoteRequest(`${API}/admin/award-votes/season/${sid}/${key}`, 'DELETE', null, 'Vote removed')) loadAwardVotes();
}

async function finalizeAwardVotes() {
  if (!confirm('End all voting for this season and replace each voted award’s winner with its top vote-getter(s)? Ties share the award; awards without votes keep their current winners.')) return;
  const sid = awardsTabData.currentSeasonId;
  if (!sid) { showStatus('Select a season first', true); return; }
  const d = await awardVoteRequest(`${API}/admin/award-votes/season/${sid}/finalize`, 'POST', null, 'Voting ended and winners applied');
  if (d) {
    showStatus(`Closed ${d.closed} ballot(s); applied ${d.winners.length} winner(s). ${d.no_votes.length} ballot(s) had no votes.`);
    if (awardsTabData.currentSeasonId === sid) await loadAwardsTab();
  }
}

function renderAwardsGrid() {
  const grid = document.getElementById('awards-grid');
  if (!grid) return;

  const defs = awardsTabData.awardDefs;
  const winners = awardsTabData.seasonWinners;
  const teamAwards = awardsTabData.teamAwards || [];

  // Group player winners by award key
  const winnersByKey = {};
  for (const w of winners) {
    if (!winnersByKey[w.award_key]) winnersByKey[w.award_key] = [];
    winnersByKey[w.award_key].push(w);
  }

  // Index team awards by key
  const teamByKey = {};
  for (const t of teamAwards) teamByKey[t.award_key] = t;

  const TEAM_AWARDS = ['champion', 'presidents_trophy'];

  grid.innerHTML = defs.map(def => {
    const keyWinners = winnersByKey[def.key] || [];
    const teamAward = teamByKey[def.key];
    const isTeamAward = TEAM_AWARDS.includes(def.key);

    let winnerHtml = '';
    if (isTeamAward) {
      if (teamAward) {
        const logoHtml = teamAward.team_logo_url
          ? `<img src="${escAttr(teamAward.team_logo_url)}" style="height:22px;width:22px;object-fit:contain;border-radius:3px;margin-right:0.3rem;vertical-align:middle;" alt="">`
          : '';
        winnerHtml = `<div style="font-weight:700;color:#f0a500;font-size:0.95rem;">${logoHtml}🏆 ${escAttr(teamAward.team_name)}</div>`;
        if (keyWinners.length > 0) {
          winnerHtml += `<div style="margin-top:0.3rem;font-size:0.8rem;color:#8b949e;">Players: ${keyWinners.map(w => escAttr(w.player_name)).join(', ')}</div>`;
        }
      } else {
        winnerHtml = '<span style="color:#484f58;font-style:italic;font-size:0.82rem;">No team selected yet</span>';
      }
    } else {
      winnerHtml = keyWinners.length > 0
        ? keyWinners.map(w => `
            <span class="award-card-winner-name">${escAttr(w.player_name)}</span>
            ${w.notes ? `<span style="color:#8b949e;font-size:0.78rem;"> (${escAttr(w.notes)})</span>` : ''}
          `).join('<br>')
        : '<span style="color:#484f58;font-style:italic;font-size:0.82rem;">Not yet awarded</span>';
    }

    const imgHtml = def.image_url
      ? `<img src="${escAttr(def.image_url)}" class="award-card-img" alt="" />`
      : `<div class="award-card-img-ph">🏆</div>`;

    const autoBadge = def.is_auto
      ? `<span class="award-card-auto">Auto</span>`
      : '';

    return `<div class="award-card" id="award-card-${escAttr(def.key)}">
      <div class="award-card-header">
        ${imgHtml}
        <div>
          <div class="award-card-name">${escAttr(def.name)} ${autoBadge}</div>
          <div class="award-card-desc">${escAttr(def.description)}</div>
        </div>
      </div>
      <div class="award-card-winners">${winnerHtml}</div>
      <button class="award-card-edit btn-secondary" onclick="openAwardModal('${escAttr(def.key)}')">Edit / Set Winner</button>
    </div>`;
  }).join('');
}

function openAwardModal(awardKey) {
  const def = (awardsTabData.awardDefs || []).find(d => d.key === awardKey);
  if (!def) return;
  awardsTabData.currentAwardKey = awardKey;
  awardsTabData.currentAwardName = def.name;
  awardsTabData.selectedPlayerName = null;

  const overlay = document.getElementById('award-winner-overlay');
  const titleEl = document.getElementById('award-modal-title');
  const descEl = document.getElementById('award-modal-desc');
  const editNameEl = document.getElementById('award-edit-name');
  const editDescEl = document.getElementById('award-edit-description');
  const calderNote = document.getElementById('award-calder-note');
  const calderThreshold = document.getElementById('award-calder-threshold');
  const setLabel = document.getElementById('award-set-label');
  const winnersLabel = document.getElementById('award-winners-label');
  const searchInput = document.getElementById('award-player-search');
  const teamSection = document.getElementById('award-team-section');
  const previewImg = document.getElementById('award-edit-preview');
  const msgEl = document.getElementById('award-winner-msg');
  const editMsg = document.getElementById('award-edit-msg');
  const listEl = document.getElementById('award-player-list');

  const TEAM_AWARDS = ['champion', 'presidents_trophy'];
  const isTeamAward = TEAM_AWARDS.includes(awardKey);

  if (titleEl) titleEl.textContent = def.name;
  if (descEl) descEl.textContent = def.description;
  if (editNameEl) editNameEl.value = def.name;
  if (editDescEl) editDescEl.value = def.description || '';
  if (previewImg) {
    previewImg.src = def.image_url || '';
    previewImg.style.display = def.image_url ? 'block' : 'none';
  }

  // Show/hide team section
  if (teamSection) teamSection.style.display = isTeamAward ? '' : 'none';

  if (isTeamAward) {
    if (setLabel) setLabel.textContent = 'Add Individual Players (Optional)';
    if (winnersLabel) winnersLabel.textContent = 'Players Awarded';

    // Populate team dropdown
    const teamSelect = document.getElementById('award-team-select');
    if (teamSelect) {
      teamSelect.innerHTML = '<option value="">— Select team —</option>' +
        (awardsTabData.allTeams || []).map(t =>
          `<option value="${escAttr(String(t.id))}">${escAttr(t.name)}</option>`
        ).join('');
      // Pre-select current team
      const currentTeam = (awardsTabData.teamAwards || []).find(ta => ta.award_key === awardKey);
      if (currentTeam) teamSelect.value = String(currentTeam.team_id);
    }
    // Render current team
    renderAwardTeamCurrent();
  } else {
    if (setLabel) setLabel.textContent = 'Add Player';
    if (winnersLabel) winnersLabel.textContent = 'Current Winner(s)';
  }

  // Hide/show Calder note
  const isCalder = awardKey === 'calder';
  if (calderNote) calderNote.style.display = isCalder ? '' : 'none';
  if (calderThreshold) calderThreshold.textContent = awardsTabData.settings?.calder_max_prior_gp || 6;

  // Render current player winners
  renderAwardModalWinners();

  // Reset search and messages
  if (searchInput) { searchInput.value = ''; }
  if (listEl) listEl.style.display = 'none';
  if (msgEl) { msgEl.style.display = 'none'; msgEl.textContent = ''; }
  if (editMsg) { editMsg.style.display = 'none'; editMsg.textContent = ''; }

  // POP UP MODAL IMMEDIATELY
  if (overlay) overlay.style.display = 'flex';

  // If players or calder list haven't finished loading yet, fetch in background
  if ((!awardsTabData.allPlayers || awardsTabData.allPlayers.length === 0) || (isCalder && !awardsTabData.calderEligible)) {
    preloadAwardsPlayerData(awardsTabData.currentSeasonId);
  }
}

function renderAwardTeamCurrent() {
  const container = document.getElementById('award-team-current');
  if (!container) return;
  const awardKey = awardsTabData.currentAwardKey;
  const teamAward = (awardsTabData.teamAwards || []).find(ta => ta.award_key === awardKey);
  if (!teamAward) {
    container.innerHTML = '<span style="color:#484f58;font-style:italic;font-size:0.85rem;">No team selected.</span>';
    return;
  }
  const logoHtml = teamAward.team_logo_url
    ? `<img src="${escAttr(teamAward.team_logo_url)}" style="height:24px;width:24px;object-fit:contain;border-radius:3px;margin-right:0.4rem;vertical-align:middle;" alt="">`
    : '';
  container.innerHTML = `
    <div style="display:flex;align-items:center;gap:0.5rem;padding:0.3rem 0;border-bottom:1px solid #21262d;">
      <span style="flex:1;font-weight:700;color:#f0a500;font-size:1rem;">${logoHtml}🏆 ${escAttr(teamAward.team_name)}</span>
      <button onclick="syncAwardTeamRoster()" class="btn-secondary" style="font-size:0.76rem;padding:0.2rem 0.5rem;" title="Re-sync roster and GP requirements">🔄 Sync Roster</button>
      <button onclick="removeAwardTeam()" style="background:#4b1f1f;color:#f85149;border:1px solid #f85149;border-radius:4px;padding:0.1rem 0.4rem;font-size:0.76rem;cursor:pointer;" title="Remove Team">✕</button>
    </div>`;
}

async function syncAwardTeamRoster() {
  const awardKey = awardsTabData.currentAwardKey;
  if (!awardKey || !awardsTabData.currentSeasonId) return;
  const res = await fetch(`${API}/admin/awards/season/${awardsTabData.currentSeasonId}/team/sync-roster`, {
    method: 'POST',
    headers: { ...adminJsonHeaders() },
    body: JSON.stringify({ award_key: awardKey }),
  });
  if (!res.ok) { const e = await res.json().catch(()=>({})); _awardWinnerMsg(e.error || 'Failed to sync roster', true); return; }
  const data = await res.json().catch(() => ({}));
  await _refreshSeasonWinners();
  renderAwardModalWinners();
  renderAwardsGrid();
  const count = data.awarded_players ? data.awarded_players.length : 0;
  _awardWinnerMsg(`Synced roster: ${count} eligible player${count === 1 ? '' : 's'} awarded.`, false);
}

async function saveAwardTeam() {
  const teamSelect = document.getElementById('award-team-select');
  const teamId = teamSelect ? teamSelect.value : '';
  if (!teamId) { _awardWinnerMsg('Select a team first', true); return; }
  const awardKey = awardsTabData.currentAwardKey;
  if (!awardKey || !awardsTabData.currentSeasonId) return;

  const res = await fetch(`${API}/admin/awards/season/${awardsTabData.currentSeasonId}/team`, {
    method: 'POST',
    headers: { ...adminJsonHeaders() },
    body: JSON.stringify({ award_key: awardKey, team_id: Number(teamId) }),
  });
  if (!res.ok) { const e = await res.json().catch(()=>({})); _awardWinnerMsg(e.error || 'Failed to set team', true); return; }
  const data = await res.json().catch(() => ({}));

  await _refreshSeasonWinners();
  renderAwardTeamCurrent();
  renderAwardModalWinners();
  renderAwardsGrid();
  const count = data.awarded_players ? data.awarded_players.length : 0;
  _awardWinnerMsg(`Team set! Auto-awarded ${count} eligible roster player${count === 1 ? '' : 's'}.`, false);
}

async function removeAwardTeam() {
  if (!confirm('Remove the team from this award?')) return;
  const awardKey = awardsTabData.currentAwardKey;
  const res = await fetch(`${API}/admin/awards/season/${awardsTabData.currentSeasonId}/team/${awardKey}`, {
    method: 'DELETE', headers: adminHeaders(),
  });
  if (!res.ok) { const e = await res.json().catch(()=>({})); _awardWinnerMsg(e.error || 'Failed to remove team', true); return; }
  await _refreshSeasonWinners();
  renderAwardTeamCurrent();
  renderAwardsGrid();
}

function renderAwardModalWinners() {
  const awardKey = awardsTabData.currentAwardKey;
  const winners = awardsTabData.seasonWinners.filter(w => w.award_key === awardKey);
  const container = document.getElementById('award-current-winners');
  if (!container) return;

  if (winners.length === 0) {
    container.innerHTML = '<span style="color:#484f58;font-style:italic;font-size:0.85rem;">None yet.</span>';
    return;
  }
  container.innerHTML = winners.map(w => `
    <div style="display:flex;align-items:center;gap:0.5rem;padding:0.25rem 0;border-bottom:1px solid #21262d;">
      <span style="flex:1;font-weight:600;color:#3fb950;">${escAttr(w.player_name)}</span>
      ${w.notes ? `<span style="color:#8b949e;font-size:0.78rem;">${escAttr(w.notes)}</span>` : ''}
      <button onclick="removeAwardWinner('${escAttr(w.player_name)}')"
        style="background:#4b1f1f;color:#f85149;border:1px solid #f85149;border-radius:4px;padding:0.1rem 0.4rem;font-size:0.76rem;cursor:pointer;">?</button>
    </div>
  `).join('');
}

function filterAwardPlayerSearch(query) {
  const listEl = document.getElementById('award-player-list');
  if (!listEl) return;
  const q = query.trim().toLowerCase();
  if (!q) { listEl.style.display = 'none'; return; }

  const pool = awardsTabData.allPlayers || [];
  const matches = pool.filter(n => n.toLowerCase().includes(q)).slice(0, 15);
  if (matches.length === 0) { listEl.style.display = 'none'; return; }

  const isCalder = awardsTabData.currentAwardKey === 'calder';
  const eligibleSet = new Set(awardsTabData.calderEligible || []);

  listEl.innerHTML = matches.map(n => {
    const isRookie = isCalder && eligibleSet.has(n);
    const badge = isRookie ? ' <span style="color:#e3b341;font-size:0.75rem;font-weight:600;">(Rookie)</span>' : '';
    return `<div onclick="selectAwardPlayer('${escAttr(n)}')"
      style="padding:0.35rem 0.75rem;cursor:pointer;font-size:0.88rem;color:#e6edf3;border-bottom:1px solid #30363d;"
      onmouseenter="this.style.background='#21262d'" onmouseleave="this.style.background=''">
      ${escAttr(n)}${badge}
    </div>`;
  }).join('');
  listEl.style.display = 'block';
}

function selectAwardPlayer(name) {
  awardsTabData.selectedPlayerName = name;
  const searchInput = document.getElementById('award-player-search');
  if (searchInput) searchInput.value = name;
  const listEl = document.getElementById('award-player-list');
  if (listEl) listEl.style.display = 'none';
}

async function addAwardWinner() {
  const playerName = awardsTabData.selectedPlayerName
    || document.getElementById('award-player-search')?.value?.trim();
  if (!playerName) { _awardWinnerMsg('Enter a player name', true); return; }
  if (!awardsTabData.currentAwardKey || !awardsTabData.currentSeasonId) return;

  const res = await fetch(`${API}/admin/awards/season/${awardsTabData.currentSeasonId}`, {
    method: 'POST',
    headers: { ...adminJsonHeaders() },
    body: JSON.stringify({ award_key: awardsTabData.currentAwardKey, player_name: playerName }),
  });
  if (!res.ok) { const e = await res.json().catch(()=>({})); _awardWinnerMsg(e.error || 'Failed to add winner', true); return; }

  // Refresh local winners
  await _refreshSeasonWinners();
  renderAwardModalWinners();
  renderAwardsGrid();
  awardsTabData.selectedPlayerName = null;
  const searchInput = document.getElementById('award-player-search');
  if (searchInput) searchInput.value = '';
  _awardWinnerMsg('Winner added!', false);
}

async function removeAwardWinner(playerName) {
  if (!confirm(`Remove ${playerName} from this award?`)) return;
  const encoded = encodeURIComponent(playerName);
  const res = await fetch(`${API}/admin/awards/season/${awardsTabData.currentSeasonId}/${awardsTabData.currentAwardKey}/${encoded}`, {
    method: 'DELETE', headers: adminHeaders(),
  });
  if (!res.ok) { const e = await res.json().catch(()=>({})); _awardWinnerMsg(e.error || 'Failed to remove', true); return; }
  await _refreshSeasonWinners();
  renderAwardModalWinners();
  renderAwardsGrid();
}

async function _refreshSeasonWinners() {
  const [r, tr] = await Promise.all([
    fetch(`${API}/awards/season/${awardsTabData.currentSeasonId}`, { headers: adminHeaders() }),
    fetch(`${API}/awards/season/${awardsTabData.currentSeasonId}/team-awards`, { headers: adminHeaders() }),
  ]);
  awardsTabData.seasonWinners = r.ok ? await r.json() : [];
  awardsTabData.teamAwards = tr.ok ? await tr.json() : [];
}

function _awardWinnerMsg(text, isError) {
  const el = document.getElementById('award-winner-msg');
  if (!el) return;
  el.textContent = text;
  el.style.color = isError ? '#f85149' : '#3fb950';
  el.style.display = text ? '' : 'none';
}

function closeAwardModal() {
  const overlay = document.getElementById('award-winner-overlay');
  if (overlay) overlay.style.display = 'none';
}

async function saveAwardDef() {
  const awardKey = awardsTabData.currentAwardKey;
  if (!awardKey) return;
  const name = document.getElementById('award-edit-name')?.value?.trim();
  const description = document.getElementById('award-edit-description')?.value ?? '';
  const imageFile = document.getElementById('award-edit-image')?.files?.[0];
  const msgEl = document.getElementById('award-edit-msg');

  const form = new FormData();
  if (name) form.append('name', name);
  form.append('description', description);
  if (imageFile) form.append('image', imageFile);

  const res = await fetch(`${API}/admin/awards/${awardKey}`, {
    method: 'PATCH',
    headers: adminHeaders(),
    body: form,
  });
  if (!res.ok) {
    const e = await res.json().catch(()=>({}));
    if (msgEl) { msgEl.textContent = e.error || 'Failed to save'; msgEl.style.color = '#f85149'; }
    return;
  }
  if (msgEl) { msgEl.textContent = 'Saved!'; msgEl.style.color = '#3fb950'; }

  // Refresh defs
  const defsRes = await fetch(`${API}/awards`, { headers: adminHeaders() });
  awardsTabData.awardDefs = defsRes.ok ? await defsRes.json() : awardsTabData.awardDefs;

  // Update modal title and desc
  const newDef = awardsTabData.awardDefs.find(d => d.key === awardKey);
  if (newDef) {
    const titleEl = document.getElementById('award-modal-title');
    const descEl = document.getElementById('award-modal-desc');
    if (titleEl) titleEl.textContent = newDef.name;
    if (descEl) descEl.textContent = newDef.description;
    awardsTabData.currentAwardName = newDef.name;
  }

  renderAwardsGrid();
}

function previewAwardImage(input) {
  const img = document.getElementById('award-edit-preview');
  if (!img) return;
  if (input.files && input.files[0]) {
    if (img._objectUrl) URL.revokeObjectURL(img._objectUrl);
    img._objectUrl = URL.createObjectURL(input.files[0]);
    img.src = img._objectUrl;
    img.style.display = 'block';
  }
}

async function computeAllAutoAwards() {
  if (!awardsTabData.currentSeasonId) { alert('Select a season first'); return; }
  const msgEl = document.getElementById('awards-compute-msg');
  if (msgEl) { msgEl.style.display = ''; msgEl.textContent = 'Computing�'; msgEl.style.color = '#8b949e'; }

  const res = await fetch(`${API}/admin/awards/season/${awardsTabData.currentSeasonId}/auto-compute`, {
    method: 'POST',
    headers: adminJsonHeaders(),
    body: JSON.stringify({}),
  });

  if (!res.ok) {
    if (msgEl) { msgEl.textContent = 'Failed to compute awards'; msgEl.style.color = '#f85149'; }
    return;
  }
  const data = await res.json();

  let summary = data.computed.map(c => `? ${c.award}: ${c.player}`).join(', ') || 'No auto awards computed (check game data)';
  if (data.errors && data.errors.length > 0) {
    summary += ' | Errors: ' + data.errors.map(e => `${e.award}: ${e.error}`).join(', ');
  }
  if (msgEl) { msgEl.textContent = summary; msgEl.style.color = data.errors?.length ? '#e3b341' : '#3fb950'; }

  await _refreshSeasonWinners();
  renderAwardsGrid();
}

async function saveAwardSettings() {
  const champMinGP = document.getElementById('award-champ-min-gp')?.value;
  const presMinGP = document.getElementById('award-pres-min-gp')?.value;
  const calderMaxGP = document.getElementById('award-calder-max-gp')?.value;
  const msgEl = document.getElementById('award-settings-msg');

  const res = await fetch(`${API}/admin/awards/settings`, {
    method: 'POST',
    headers: adminJsonHeaders(),
    body: JSON.stringify({ champ_min_gp: champMinGP, pres_min_gp: presMinGP, calder_max_prior_gp: calderMaxGP }),
  });

  if (!res.ok) {
    if (msgEl) { msgEl.textContent = 'Failed to save settings'; msgEl.style.color = '#f85149'; }
    return;
  }
  awardsTabData.settings = { champ_min_gp: Number(champMinGP), pres_min_gp: Number(presMinGP), calder_max_prior_gp: Number(calderMaxGP) };
  if (msgEl) { msgEl.textContent = 'Settings saved!'; msgEl.style.color = '#3fb950'; }
}
