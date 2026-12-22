# ⚡ EHL Site — Electric Hockey League

A full-stack hockey league management website built with Node.js/Express and PostgreSQL (Supabase), deployed on Vercel.

## Prerequisites

- [Node.js](https://nodejs.org/) v18 or later
- A [Supabase](https://supabase.com/) project (free tier works)
- A [Vercel](https://vercel.com/) account (free tier works)

## Connecting Supabase (database)

1. Go to [supabase.com](https://supabase.com/) and create a new project (or open your existing one).
2. Once the project is ready, go to **Project Settings → Database**.
3. Under **Connection string → URI**, copy the connection string. It looks like:
   ```
   postgresql://postgres.[ref]:[YOUR-PASSWORD]@aws-0-[region].pooler.supabase.com:6543/postgres
   ```
   Replace `[YOUR-PASSWORD]` with the database password you set when creating the project.
4. Go to **Project Settings → API** and copy the **Project URL** and **service_role key** (secret).

You now have the three values needed:

| Value | Env var | Where to find it |
|-------|---------|-----------------|
| Connection string (URI) | `DATABASE_URL` | Project Settings → Database → Connection string → URI |
| Project URL | `SUPABASE_URL` | Project Settings → API → Project URL |
| Service-role key | `SUPABASE_SERVICE_KEY` | Project Settings → API → service_role (secret) |

## Deploying to Vercel

1. Go to [vercel.com](https://vercel.com/) and import this GitHub repository.
2. In the Vercel project settings, go to **Settings → Environment Variables** and add:

   | Name | Value |
   |------|-------|
   | `DATABASE_URL` | Your Supabase connection string from above |
   | `SUPABASE_URL` | Your Supabase project URL (e.g. `https://abc123.supabase.co`) |
   | `SUPABASE_SERVICE_KEY` | Your Supabase service_role key |
   | `OWNER_DISCORD_ID` | Your Discord user ID (for admin access) |
   | `DISCORD_CLIENT_ID` | Your Discord application client ID |
   | `DISCORD_CLIENT_SECRET` | Your Discord application client secret |
   | `DISCORD_STATE_SECRET` | A long, random secret for signing authentication tokens |
   | `IP_HMAC_SECRET` | Any random string (used to hash IPs) |
   | `EA_PROXY_URL` | *(Optional)* Base URL of a CORS/relay proxy for the EA Pro Clubs API (e.g. a Cloudflare Worker). Omit if the server can reach EA directly. |

3. Redeploy. The app will automatically create all tables on first request and seed your teams.

Authentication requires a shared `DISCORD_STATE_SECRET` (or an existing `ADMIN_PASSWORD`) across server instances. Configure it before deploying; changing it invalidates existing sessions. Never use a value from the repository as a secret.

> **Tip — Supabase Integration:** Vercel has a built-in Supabase integration that auto-fills `DATABASE_URL`, `SUPABASE_URL`, and `SUPABASE_SERVICE_KEY`. In your Vercel project go to **Settings → Integrations → Browse Marketplace → Supabase** and connect your project. This is the easiest way.

## Local development

```bash
# 1. Copy the example env and fill in your Supabase values
cp .env.example .env
# edit .env with your DATABASE_URL, SUPABASE_URL, SUPABASE_SERVICE_KEY

# 2. Install dependencies
npm install

# 3. Start the server
npm start
```

Then open **http://localhost:3000**. Tables are created automatically on startup.

Admin access normally requires a signed-in owner or game admin. For a trusted local machine only, set `LOCAL_DEV_AUTO_ADMIN=1` in the ignored `.env` file and restart the server to enable local owner access. This bypass is disabled by default, rejected in production and for forwarded or non-loopback requests, and must never be enabled on a shared machine. Without a configured signing secret, local development uses a temporary one and sessions expire on restart.

## Forfeits

Admins can add a forfeit in the schedule or mark an existing game as a forfeit from its schedule details or game editor, choosing either team as the winner. The existing score and player statistics are preserved; standings and playoff results use the selected winner. Older forfeits without a selected winner continue to use their score.

Schedule and game-editor dates and times are entered and shown in the viewer's local time zone. Game times are stored as Eastern wall-clock time; imports retain their source times. Previously entered times are not automatically corrected.

## Power rankings

The Standings menu includes automatic regular-season power rankings for each league and season. This is an EHL formula, not an official NHL formula: 60% season points percentage, 30% points percentage over the last five games (or all games if fewer), and 10% goal differential per game, scaled from -3 to +3. Each game's goal differential is capped at seven. Points are two for a win and one for an overtime loss or tie; explicit forfeit winners are respected. Equal scores are broken by season points percentage, goal differential per game, team name, then team ID.

Weeks run Monday through Sunday using the stored Eastern game date, starting with the week of the first completed game and continuing through the latest completed game's week, including empty weeks between. An active season with games still scheduled today or later also shows empty weeks through the current week. Each week uses results through that week only; the latest week may be in progress. Movement compares with the immediately preceding week, and a team is marked new when it first plays. Teams with no completed game are not ranked because their historical join dates are unavailable. Playoff games and seasons are excluded. Past rankings are reconstructed from current game records rather than saved snapshots, so corrections can change history; seasons with only cumulative imported stats and no game results cannot be reconstructed.

## Player of the week

The POTW navigation tab selects a forward, defenseman and goalie for each regular-season week, using the same Eastern Monday–Sunday week boundaries as power rankings. Players need at least three games at the relevant position during that week; unrecognized positions do not count, and goalies need at least one shot against across those games. Scores sum weighted game stats over the week, with forward scoring weighted toward goals and assists, defense toward blocks, takeaways and interceptions, and goalie performance toward saves and goals against. Negative plays such as giveaways, penalties and goals against reduce the score. The complete weights are in `player-of-week.js`; derived percentages, overlapping totals and time on ice are not scored separately. Ties are broken by games played, then player name.

Cards show the relevant weekly totals, and goalies' save percentage, goals against per 60 minutes and W-L-OTL record (overtime wins count as wins). GAA is unavailable if any qualifying game lacks time on ice. For players who change teams during a week, totals cover all their qualifying games and the card uses their latest game's team and current branding.

The current week is provisional. Winners appear automatically as POTW awards on their profiles after the week ends; they are reconstructed from game records, so corrections can change historical winners. Players are matched by trimmed, case-insensitive game-stat name, consistent with the site's historical player stats. Seasons with only cumulative stats cannot produce weekly awards.

## Award voting

Managers see seasons with open ballots, even if a different season is active. Owners and GMs can vote for their roster's season; game admins and moderators can vote across leagues, subject to the existing own-team restriction. In the selected season's Awards admin panel, **End voting & apply all winners** closes its configured ballots and applies the top vote-getters with their vote percentages. Tied leaders share the award. Ballots with no votes are closed without changing existing winners.

## Custom game overalls

Overalls are calculated from each game's statistics, independently of EA ratings. Skaters are rated on scoring, plus/minus, shots, hits, blocks and takeaways, with deductions for giveaways and penalties. Goalies are rated on saves, save percentage, goals against and shutouts; a goalie with no recorded shots against has no rating. Scores are capped at 99, reserved for exceptional performances.

Season, team and career overalls average the available individual game ratings. Historical season totals without individual game records do not have an overall. Editing a game's stats recalculates its rating automatically.

## Adding your teams to the code (seed data)

Instead of re-entering your teams through the Admin panel every time you reset the database, you can define them once in **`db.js`**.

Open `db.js` and find the `SEED_TEAMS` array near the bottom:

```js
const SEED_TEAMS = [
  // Add your teams here:
  { name: 'Chicago Wolves',   conference: 'West', division: 'Central',  league_type: 'sixes', color1: '#cc0000', color2: '#000000' },
  { name: 'New York Rangers', conference: 'East', division: 'Atlantic', league_type: 'sixes', color1: '#0038a8', color2: '#ce1126' },
  // ...more teams
];
```

| Field | Required | Values / Notes |
|-------|----------|---------------|
| `name` | ✅ | Team display name |
| `conference` | — | e.g. `'East'`, `'West'` — leave `''` if unused |
| `division` | — | e.g. `'Atlantic'`, `'Pacific'` — leave `''` if unused |
| `league_type` | — | `'sixes'` (6v6), `'threes'` (3v3), or `''` |
| `color1` | — | Primary colour as a CSS hex string, e.g. `'#cc0000'` |
| `color2` | — | Secondary colour, e.g. `'#ffffff'` |

Teams are upserted on every startup using `INSERT … ON CONFLICT`, so adding entries here won't create duplicates.

> **Logos and EA Club IDs** — These can't be set in the seed (logos are file uploads, EA IDs are looked up per club). Set them in the **Admin panel** after the server starts.

## Importing TeamLinkt seasons

Owners can import a TeamLinkt season from **Admin → Import** after setting `TEAMLINKT_API_KEY` in the server environment. Completed games are imported with available player stats; cumulative or duplicate player records and team skater totals exceeding the score are omitted and listed by event for review. Goalies and the opposing team's stats are checked separately. Missing scores leave a game scheduled. Existing games are skipped without changing their scores or stats, so re-importing does not repair earlier imports.

## Importing historical stats from mystatsonline.com

Use the included scraper to pull past seasons (schedule, scores, and player stats) out of mystatsonline.com and import them via the Admin → Import tab.

For an individual game with a recorded score and player stats, an admin can paste its MyStatsOnline game-score URL at the top of the game page, preview the teams, date, score and player counts, then confirm the import. If the source is not marked final, the preview warns that confirming will mark the local game complete. The teams must match. Matching players and the score are updated; players or stat fields absent from the source, including missing goalies, remain unchanged. Scores follow the league's seven-goal differential cap.

An owner can also choose an existing season in **Admin → Import**, paste a MyStatsOnline schedule URL containing `IDLeague` and `IDSeason`, and preview the games before importing. The importer selects all months rather than MyStatsOnline's default 30-day window, and excludes non-game schedule events. It reads forfeit winners from the source schedule, not the score; existing matching forfeits with a different winner are identified in the preview and their winner is updated on import, without changing scores or player stats (except goalie win/loss results). Other existing games are skipped; matching uses the source game ID or an unambiguous teams/date/time match (including a unique matchup when a time is missing). Preview again to resume an interrupted import. Other completed games, forfeits, and scheduled games are processed individually; scored games not yet marked final on the source are identified in the preview and imported as complete. Missing teams are created, and ambiguous team or game matches are reported rather than overwritten. Failures and games without player stats are listed. An empty source schedule imports nothing. For an individual forfeit, also provide its season schedule URL because the game detail page does not identify the winner.

Owners can also preview and import season rosters in **Admin → Import** using a MyStatsOnline standings URL and season ID. The import follows each standings team to the roster currently shown on its team page; MyStatsOnline may not retain a historical roster snapshot. It matches existing teams and players by name, and adds missing season assignments without removing existing players or changing current rosters. Empty rosters, missing or ambiguous teams, duplicate player names, and conflicting assignments are reported and skipped. Unmatched players are created as unrostered profiles; re-preview to retry after resolving warnings.

Owners can select a season (including playoffs) and set its roster limit in **Admin → Rosters**. Team pages show the selected season's limit; signing offers use the team's active league season. Seasons without a saved limit use the previous league-wide setting, or 12 for 3's and 20 for 6's if none was saved. If no season is active, signing offers use that same league default. Changing a limit does not remove existing players or restrict administrative roster edits and imports.

In **Admin → Teams**, selecting a season changes Delete to Remove. Removal clears only that season's team and roster assignments; it is blocked if the team has games, statistics, awards, votes, or linked playoff history, so those records are not deleted accidentally.

When the MyStatsOnline season is labeled as playoffs, select its regular season as the destination. The import preview identifies the linked playoff season; if needed, it is created when the first game is imported. An existing linked playoff season is reused. For schedules containing round labels, the preview offers to build a bracket using the selected best-of series length. All games and series must be complete, match their saved results, and form an unambiguous elimination bracket. Teams entering in round 2 without a round 1 game are treated as first-round byes; later-round byes are not supported. Existing brackets are never replaced. Re-previewing an already imported playoff schedule can build its missing bracket without changing the existing games or player stats. Find the schedule under the playoff season on Schedule and the bracket under Standings → Playoffs.

### Basic usage

```bash
node scripts/scrape-mystatsonline.js <IDLeague>
# e.g.
node scripts/scrape-mystatsonline.js 73879
```

This writes `import-data.json` in the current directory.  Specify a different output file as a second argument:

```bash
node scripts/scrape-mystatsonline.js 73879 my-data.json
```

### If the scraper says "No seasons found"

The scraper tries several strategies to auto-detect the available seasons from the league home page.  If every strategy fails you can bypass auto-detection by supplying the season ID directly with `--season` (or `-s`):

```bash
node scripts/scrape-mystatsonline.js 73879 --season <IDSeason>
# e.g.
node scripts/scrape-mystatsonline.js 73879 --season 12345
```

To find the `IDSeason` value: open the league home page in your browser (`https://www.mystatsonline.com/hockey/visitor/league/home/home_hockey.aspx?IDLeague=73879`), navigate to a season, and copy the number after `IDSeason=` in the URL.

You can scrape one season at a time and re-run with different `--season` values to build up the full `import-data.json`.

### After scraping

1. Open the generated JSON and set `"league_type"` on each season to `"threes"` or `"sixes"`.
2. Log in to **Admin → Import** and upload the file.

---

## Setting up live EA match history

Each EHL team can be linked to an EA Sports NHL Pro Clubs club by assigning its **EA Club ID**:

1. Find the club's ID in the EA Pro Clubs URL. For example, club `1055` is visible in:  
   `https://proclubs.ea.com/api/nhl/clubs/matches?matchType=club_private&platform=common-gen5&clubIds=1055`
2. In the **Admin Panel** (`/admin.html`), click **Edit** next to the team's EA Club ID column and enter the number.
3. Once two or more league teams have EA Club IDs set, click any team name on the **Standings** page to see recent matches between them — including per-player stats (goals, assists, shots, hits, +/−, TOI, etc.).
4. Open the **Schedule** page (`/schedule.html`) to see all league games. Click **Pick EA Match** on any game to load recent EA matches, and switch teams if needed. Select the matching one to link it to the game and auto-fill the score.

If EA blocks the server, the picker tries the selected club directly from the browser. EA must permit cross-origin requests for this to work; being able to open the EA link alone is not enough. If both automatic attempts fail, open the link, copy the JSON response, and paste it into the picker, or enter stats manually. For reliable automatic imports when EA blocks the hosting provider or browser, configure `EA_PROXY_URL` to a trusted, access-controlled relay hosted somewhere EA allows. A relay does not guarantee access if EA blocks it too.

## Pages

| Page | URL | Description |
|------|-----|-------------|
| Home | `/` | Navigation hub |
| Schedule | `/schedule.html` | All league games; click **Pick EA Match** to fetch EA matches for that game and assign one |
| Standings | `/standings.html` | League standings; click a team name to view its EA match history |
| Team detail | `/team.html?id=X` | Recent EA NHL Pro Clubs matches for a team, filtered to league opponents |
| EA Matches | `/ea.html` | Look up EA match results for a club by name |
| Admin | `/admin.html` | Add/delete teams (with optional EA Club ID), players, and games |

## API endpoints

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/teams` | List all teams (includes `ea_club_id`) |
| POST | `/api/teams` | Create a team (`name`, `conference`, `division`, optionally `ea_club_id`) |
| PATCH | `/api/teams/:id` | Update a team's EA club ID (`ea_club_id`) |
| DELETE | `/api/teams/:id` | Delete a team (cascades to players and games) |
| GET | `/api/teams/:id/ea-matches` | Fetch live matches from EA NHL Pro Clubs API, filtered to league opponents |
| GET | `/api/players` | List all players |
| POST | `/api/players` | Create a player (`name`, optionally `team_id`, `position`, `number`) |
| DELETE | `/api/players/:id` | Delete a player |
| GET | `/api/games` | List all games (includes `ea_match_id`) |
| POST | `/api/games` | Record a game (`home_team_id`, `away_team_id`, `home_score`, `away_score`, `date`) |
| PATCH | `/api/games/:id` | Update scores (`home_score`, `away_score`, validated 0–99) and/or `ea_match_id` |
| DELETE | `/api/games/:id` | Delete a game |
| GET | `/api/games/:id/ea-matches` | Fetch recent EA matches for the home team; annotates whether each opponent is the scheduled away team |
| GET | `/api/standings` | Standings calculated from recorded games |
| GET | `/api/ea-matches` | List mocked EA match data (filter by `?club=` query param) |
| POST | `/api/ea-matches/assign` | Assign an EA match to a league game (`ea_match_id`, `game_id`) |
## Playoff scheduling

When generating a bracket in the admin Playoffs tab, set the weekday and time (Eastern) for each game. Defaults: 3's Mon games 1-3 and Thu games 4-7; 6's Tue games 1-3 and Wed games 4-7. Times are 9:00 / 9:35 / 10:10 PM, then 9:00 / 9:35 / 10:10 / 10:45 PM. Unmodified scheduled games are removed once a series is won; manually managed games are kept. The schedule page defaults to the active season's playoff bracket when one exists.

Owners can use **Admin → Playoffs → Manage games** on a series to change game numbers, add an unassigned game or create a game, and remove a game from the series without deleting it or its stats. Moving a regular-season game into a playoff series requires confirmation and changes its season. Series wins are recalculated when completed games are added or removed; if the winner changes, review any later-round matchups.

When an admin advances a completed round, remaining teams are reseeded using their saved playoff seeds: the highest faces the lowest, the second highest faces the second lowest, and so on. Tied seeds are ordered by team ID. The bracket shows a team in its next-round slot as soon as every possible remaining result guarantees that slot; uncertain slots remain TBD.

Brackets with season-specific East and West assignments appear on opposite sides when their saved and guaranteed matchups establish those sides. If assignments are missing or a matchup crosses conferences before the final, the standard layout preserves the actual matchups instead. Configure historical assignments in the season's conference/division settings.

## Manager panel and award voting

Rookie Watch and Calder eligibility count games from earlier seasons in the same league, including their playoffs, but exclude the selected season's own playoffs and later seasons. Season ordering in the admin panel determines which seasons are earlier. Historical season totals are used when available; overlapping game and historical totals for a season are not added together.

Voting rules are set per season: default minimum games and auto-close time apply unless an individual award has an override. Leave an override blank to use the default. The five highest-ranked eligible candidates are shown, including a voter's own team, but voting for one's own team is prohibited. Each voter can vote once per award; an admin can remove an individual vote so the voter can vote again while the ballot remains open. Use "Refresh voting status" in the Manager panel after a vote is removed.

Game admins and moderators can vote in both active leagues from the Manager panel. The site owner can add or remove moderators in the Game Admins tab; moderators have no administrative permissions. All voters are barred from voting for players on their own season roster.

The Game Admins tab can save a pending game admin or moderator assignment for an unregistered player. Set their Discord ID in the Players tab; the assignment activates when they register or sign in with that Discord account. Pending assignments can be changed or removed before activation. Previously linked accounts can also be activated manually in Pending assignments.

Conn Smythe candidates are limited to the two playoff finalists. The list is available once both finalists are known, and uses their playoff games with those teams. Existing votes are not automatically removed if the bracket changes; admins can review and remove them.

The Manager panel shows the voter's available league by default and offers a 3's/6's switch when both are available. Admins can view both active leagues.

Goalie and skater appearances are separate candidates, with minimum games and statistics calculated independently. Votes retain the selected role; award totals and winners remain per player. Older votes remain valid without an inferred role.

Owners and GMs (season roster role) of an **active** season get a **Manager** nav link (manager.html). In Admin > Awards > Owner & GM Voting, open a vote per award for the selected season; managers vote for eligible players (Hart, Norris, Selke, Calder, Vezina, Lady Byng, Jim Gregory, Ted Lindsay, Conn Smythe). Admins can then apply the top vote-getter(s) as the winner. Logic lives in `award-voting.js`.
