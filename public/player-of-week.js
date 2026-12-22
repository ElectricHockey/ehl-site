(() => {
  const root = document.getElementById('potw-root');
  const select = document.getElementById('potw-week');
  let weeks = [];
  let requestId = 0;
  function colorComponents(value, fallback) {
    const match = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(value || '');
    let hex = match ? match[1] : fallback;
    if (hex.length === 3) hex = hex.split('').map(c => c + c).join('');
    return [0, 2, 4].map(i => parseInt(hex.slice(i, i + 2), 16)).join(',');
  }
  function message(text) {
    root.replaceChildren();
    const p = document.createElement('p');
    p.textContent = text;
    root.appendChild(p);
  }
  function render() {
    const week = weeks[Number(select.value)];
    if (!week) return message('No completed regular-season games for this season yet.');
    root.replaceChildren();
    if (week.provisional) {
      const notice = document.createElement('p');
      notice.className = 'potw-note';
      notice.textContent = 'This week is still in progress; winners are provisional.';
      root.appendChild(notice);
    }
    const cards = document.createElement('div');
    cards.className = 'potw-cards';
    for (const [type, label] of [['forward', 'Top Forward'], ['defense', 'Top Defense'], ['goalie', 'Top Goalie']]) {
      const card = document.createElement('section');
      card.className = 'potw-card';
      const title = document.createElement('h2');
      title.textContent = label;
      card.appendChild(title);
      const winner = week.winners[type];
      if (winner) {
        card.className = 'potw-card potw-winner';
        const team = winner.team;
        const color1 = colorComponents(team && team.color1, '586474');
        const color2 = team && team.color2 ? colorComponents(team.color2, '586474') : color1;
        card.style.setProperty('--team-color1', color1);
        card.style.setProperty('--team-color2', color2);
        const person = document.createElement('div');
        person.className = 'potw-person';
        const link = document.createElement('a');
        const query = new URLSearchParams({ name: winner.player_name, league: SeasonSelector.getSelectedLeagueType() });
        link.href = `player.html?${query}`;
        link.textContent = winner.player_name;
        person.appendChild(link);
        if (team && team.logo_url) {
          const logo = document.createElement('img');
          logo.className = 'potw-logo';
          logo.src = team.logo_url;
          logo.alt = team.name ? `${team.name} logo` : 'Team logo';
          logo.loading = 'lazy';
          person.appendChild(logo);
        }
        card.appendChild(person);
        const detail = document.createElement('p');
        detail.className = 'potw-detail';
        detail.textContent = `${team && team.name ? `${winner.team_names.length > 1 ? 'Latest team: ' : ''}${team.name} · ` : ''}${winner.games} GP`;
        card.appendChild(detail);
        const stats = winner.stats;
        const summary = document.createElement('p');
        summary.className = 'potw-stats';
        if (type === 'forward') {
          summary.textContent = `${stats.goals} Goals · ${stats.assists} Assists · ${stats.points} Points`;
        } else if (type === 'defense') {
          summary.textContent = `${stats.blocked_shots} Blocks · ${stats.takeaways} Takeaways · ${stats.interceptions} Interceptions`;
        } else {
          const savePct = stats.save_pct == null ? '—' : stats.save_pct.toFixed(3).replace(/^0(?=\.)/, '');
          const gaa = stats.gaa == null ? '—' : stats.gaa.toFixed(2);
          summary.textContent = `${savePct} SV% · ${gaa} GAA · ${stats.wins}-${stats.losses}-${stats.otl} W-L-OTL`;
        }
        card.appendChild(summary);
      } else {
        const empty = document.createElement('p');
        empty.className = 'potw-detail';
        empty.textContent = 'No eligible player with at least 3 games this week.';
        card.appendChild(empty);
      }
      cards.appendChild(card);
    }
    root.appendChild(cards);
  }
  async function load() {
    const current = ++requestId;
    const season = SeasonSelector.getSelectedSeasonId();
    weeks = [];
    select.replaceChildren(new Option('No weeks available', ''));
    select.disabled = true;
    if (!season) return message('No regular seasons are available for this league.');
    message('Loading players of the week…');
    try {
      const response = await fetch(`/api/player-of-week?season_id=${encodeURIComponent(season)}`);
      if (!response.ok) throw new Error(`Request failed (${response.status})`);
      const data = await response.json();
      if (current !== requestId) return;
      weeks = data.weeks;
      if (!weeks.length) return message('No completed regular-season games for this season yet.');
      select.replaceChildren(...weeks.map((week, i) => new Option(`Week ${week.number} · ${week.start} – ${week.end}`, String(i))));
      select.value = String(weeks.length - 1);
      select.disabled = false;
      render();
    } catch (error) {
      if (current !== requestId) return;
      console.error('[player-of-week]', error);
      message('Could not load players of the week. Please try again.');
    }
  }
  select.addEventListener('change', render);
  SeasonSelector.onSeasonChange(load);
  SeasonSelector.init('season-selector-container', { noAllTime: true, seasonFilter: 'regular' }).then(load);
})();
