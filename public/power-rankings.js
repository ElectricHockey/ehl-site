(() => {
  const root = document.getElementById('rankings-root');
  const weekSelect = document.getElementById('rank-week-select');
  let weeks = [];
  let requestId = 0;

  function message(text) {
    root.replaceChildren();
    const p = document.createElement('p');
    p.className = 'loading';
    p.textContent = text;
    root.appendChild(p);
  }

  function render() {
    const week = weeks[Number(weekSelect.value)];
    if (!week) return message('No completed regular-season games for this season yet.');
    root.replaceChildren();
    const wrapper = document.createElement('div');
    wrapper.className = 'rank-table-wrap';
    const table = document.createElement('table');
    table.className = 'rank-table';
    const head = document.createElement('thead');
    const header = document.createElement('tr');
    ['Rank', 'Team', 'Movement', 'GP', 'Points', 'Score'].forEach(label => {
      const th = document.createElement('th');
      th.scope = 'col';
      th.textContent = label;
      header.appendChild(th);
    });
    head.appendChild(header);
    table.appendChild(head);
    const body = document.createElement('tbody');
    for (const team of week.rankings) {
      const tr = document.createElement('tr');
      const color = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(team.color1 || '');
      let hex = color ? color[1] : '586474';
      if (hex.length === 3) hex = hex.split('').map(c => c + c).join('');
      tr.style.setProperty('--c1', [0, 2, 4].map(i => parseInt(hex.slice(i, i + 2), 16)).join(','));
      const cell = text => {
        const td = document.createElement('td');
        td.textContent = text;
        tr.appendChild(td);
        return td;
      };
      cell(team.rank);
      const teamCell = cell('');
      const teamLink = document.createElement('a');
      teamLink.className = 'rank-team team-link';
      teamLink.href = `team.html?id=${encodeURIComponent(team.id)}&league=${encodeURIComponent(SeasonSelector.getSelectedLeagueType())}`;
      if (team.logo_url) {
        const logo = document.createElement('img');
        logo.src = team.logo_url;
        logo.alt = '';
        teamLink.appendChild(logo);
      }
      const name = document.createElement('span');
      name.textContent = team.name;
      teamLink.appendChild(name);
      teamCell.appendChild(teamLink);
      const movement = team.movement;
      const label = movement === null ? 'New' : movement > 0 ? `▲ ${movement}` : movement < 0 ? `▼ ${Math.abs(movement)}` : '—';
      const movementCell = cell(label);
      movementCell.className = movement > 0 ? 'rank-up' : movement < 0 ? 'rank-down' : 'rank-neutral';
      movementCell.setAttribute('aria-label', movement === null ? 'New this week' : movement > 0
        ? `Up ${movement} places` : movement < 0 ? `Down ${Math.abs(movement)} places` : 'No change');
      cell(team.gp);
      cell(team.points);
      cell(team.score.toFixed(1));
      body.appendChild(tr);
    }
    table.appendChild(body);
    wrapper.appendChild(table);
    root.appendChild(wrapper);
  }

  async function load() {
    const currentRequest = ++requestId;
    const season = SeasonSelector.getSelectedSeasonId();
    weeks = [];
    weekSelect.replaceChildren(new Option('No weeks available', ''));
    weekSelect.disabled = true;
    if (!season) return message('No regular seasons are available for this league.');
    message('Loading power rankings…');
    try {
      const response = await fetch(`/api/power-rankings?season_id=${encodeURIComponent(season)}`);
      if (!response.ok) throw new Error(`Request failed (${response.status})`);
      const data = await response.json();
      if (currentRequest !== requestId) return;
      weeks = data.weeks;
      if (!weeks.length) return message('No completed regular-season games for this season yet.');
      weekSelect.replaceChildren(...weeks.map((week, i) =>
        new Option(`Week ${week.number} · ${week.start} – ${week.end}`, String(i))));
      weekSelect.value = String(weeks.length - 1);
      weekSelect.disabled = false;
      render();
    } catch (error) {
      if (currentRequest !== requestId) return;
      console.error('[power-rankings]', error);
      message('Could not load power rankings. Please try again.');
    }
  }

  weekSelect.addEventListener('change', render);
  SeasonSelector.onSeasonChange(load);
  SeasonSelector.init('season-selector-container', { noAllTime: true, seasonFilter: 'regular' }).then(load);
})();
