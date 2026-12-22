'use strict';

class SeasonTeamRemovalError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

async function removeSeasonTeam(tx, seasonId, teamId) {
  const season = await tx.prepare('SELECT id FROM seasons WHERE id = ? FOR UPDATE').get(seasonId);
  if (!season) throw new SeasonTeamRemovalError(404, 'Season not found');
  const team = await tx.prepare('SELECT id FROM teams WHERE id = ? FOR UPDATE').get(teamId);
  if (!team) throw new SeasonTeamRemovalError(404, 'Team not found');

  const brackets = await tx.prepare('SELECT id, season_id, playoff_season_id FROM playoffs WHERE season_id = ? OR playoff_season_id = ?').all(seasonId, seasonId);
  const playoffIds = brackets.map(p => p.id);
  const seasonIds = [...new Set([seasonId, ...brackets.filter(p => Number(p.season_id) === seasonId).map(p => p.playoff_season_id).filter(Boolean)])];
  const history = await tx.prepare(`
    SELECT EXISTS (
      SELECT 1 FROM games WHERE (season_id = ANY(?) OR playoff_series_id IN
        (SELECT id FROM playoff_series WHERE playoff_id = ANY(?))) AND (home_team_id = ? OR away_team_id = ?)
      UNION ALL SELECT 1 FROM game_player_stats gps JOIN games g ON g.id = gps.game_id
        WHERE gps.team_id = ? AND (g.season_id = ANY(?) OR g.playoff_series_id IN
          (SELECT id FROM playoff_series WHERE playoff_id = ANY(?)))
      UNION ALL SELECT 1 FROM season_player_stats WHERE season_id = ANY(?) AND team_id = ?
      UNION ALL SELECT 1 FROM season_award_teams WHERE season_id = ANY(?) AND team_id = ?
      UNION ALL SELECT 1 FROM award_votes WHERE season_id = ANY(?) AND voter_team_id = ?
      UNION ALL SELECT 1 FROM playoff_teams WHERE playoff_id = ANY(?) AND team_id = ?
      UNION ALL SELECT 1 FROM playoff_series WHERE playoff_id = ANY(?)
        AND (high_seed_id = ? OR low_seed_id = ? OR winner_id = ?)
    ) AS present
  `).get(seasonIds, playoffIds, teamId, teamId, teamId, seasonIds, playoffIds,
    seasonIds, teamId, seasonIds, teamId, seasonIds, teamId,
    playoffIds, teamId, playoffIds, teamId, teamId, teamId);
  if (history.present) {
    throw new SeasonTeamRemovalError(409, 'This team has games, statistics, awards, votes, or playoff history in this season or its linked playoffs. Remove or replace those records first; no data was changed.');
  }

  const assignment = await tx.prepare('SELECT id FROM season_team_conf WHERE season_id = ? AND team_id = ?').get(seasonId, teamId);
  const roster = await tx.prepare('SELECT 1 FROM season_rosters WHERE season_id = ? AND team_id = ? LIMIT 1').get(seasonId, teamId);
  if (!assignment && !roster) throw new SeasonTeamRemovalError(404, 'Team is not assigned to this season');
  await tx.prepare('DELETE FROM season_rosters WHERE season_id = ? AND team_id = ?').run(seasonId, teamId);
  await tx.prepare('DELETE FROM season_team_conf WHERE season_id = ? AND team_id = ?').run(seasonId, teamId);
}

module.exports = { removeSeasonTeam, SeasonTeamRemovalError };
