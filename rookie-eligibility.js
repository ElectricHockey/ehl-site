'use strict';

async function rookieEligibility(db, seasonId, maxPriorGP = 6) {
  const rows = await db.prepare(`
    WITH season_map AS (
      SELECT s.id, s.league_type, COALESCE(s.is_playoff, 0) AS is_playoff,
        COALESCE(s.parent_season_id,
          (SELECT p.season_id FROM playoffs p WHERE p.playoff_season_id = s.id ORDER BY p.id LIMIT 1),
          s.id) AS regular_id
      FROM seasons s
    ),
    target AS (
      SELECT sm.id, sm.regular_id, regular.league_type, COALESCE(regular.sort_order, 0) AS sort_order
      FROM season_map sm JOIN seasons regular ON regular.id = sm.regular_id
      WHERE sm.id = ?
    ),
    season_players AS (
      SELECT LOWER(BTRIM(gps.player_name)) AS name, BTRIM(gps.player_name) AS display_name
      FROM game_player_stats gps JOIN games g ON g.id = gps.game_id
      WHERE g.season_id = ? AND g.status IN ('complete', 'forfeit')
      UNION
      SELECT LOWER(BTRIM(sps.player_name)), BTRIM(sps.player_name)
      FROM season_player_stats sps WHERE sps.season_id = ? AND sps.games_played > 0
    ),
    game_counts AS (
      SELECT LOWER(BTRIM(gps.player_name)) AS name,
        COALESCE(series_playoff.season_id, sm.regular_id) AS regular_id,
        CASE WHEN series_playoff.id IS NOT NULL OR sm.is_playoff = 1 THEN 1 ELSE 0 END AS phase,
        COUNT(DISTINCT g.id) AS gp
      FROM game_player_stats gps
      JOIN games g ON g.id = gps.game_id
      JOIN season_map sm ON sm.id = g.season_id
      LEFT JOIN playoff_series ps ON ps.id = g.playoff_series_id
      LEFT JOIN playoffs series_playoff ON series_playoff.id = ps.playoff_id
      WHERE g.status IN ('complete', 'forfeit')
      GROUP BY LOWER(BTRIM(gps.player_name)), COALESCE(series_playoff.season_id, sm.regular_id),
        CASE WHEN series_playoff.id IS NOT NULL OR sm.is_playoff = 1 THEN 1 ELSE 0 END
    ),
    historical_counts AS (
      SELECT LOWER(BTRIM(sps.player_name)) AS name, sm.regular_id, sm.is_playoff AS phase,
        SUM(GREATEST(COALESCE(sps.games_played, 0), 0)) AS gp
      FROM season_player_stats sps JOIN season_map sm ON sm.id = sps.season_id
      GROUP BY LOWER(BTRIM(sps.player_name)), sm.regular_id, sm.is_playoff
    ),
    prior_counts AS (
      SELECT COALESCE(gc.name, hc.name) AS name,
        SUM(GREATEST(COALESCE(gc.gp, 0), COALESCE(hc.gp, 0))) AS prior_gp
      FROM game_counts gc FULL JOIN historical_counts hc
        ON gc.name = hc.name AND gc.regular_id = hc.regular_id AND gc.phase = hc.phase
      JOIN seasons prior ON prior.id = COALESCE(gc.regular_id, hc.regular_id)
      CROSS JOIN target t
      WHERE COALESCE(prior.league_type, '') = COALESCE(t.league_type, '')
        AND (COALESCE(prior.sort_order, 0), prior.id) > (t.sort_order, t.regular_id)
      GROUP BY COALESCE(gc.name, hc.name)
    )
    SELECT sp.name, MIN(sp.display_name) AS player_name, COALESCE(pc.prior_gp, 0) AS prior_gp
    FROM season_players sp LEFT JOIN prior_counts pc ON pc.name = sp.name
    WHERE sp.name <> '' AND COALESCE(pc.prior_gp, 0) < ?
    GROUP BY sp.name, pc.prior_gp ORDER BY sp.name
  `).all(seasonId, seasonId, seasonId, maxPriorGP);
  return rows;
}

module.exports = { rookieEligibility };
