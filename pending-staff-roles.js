'use strict';

async function linkVerifiedDiscordPlayer(tx, { userId, discordId, discordName, username, position, isOwnerUser }) {
  const players = await tx.prepare(`SELECT id, user_id FROM players
    WHERE discord_id = ? AND (user_id IS NULL OR user_id = ?)
    ORDER BY id LIMIT 2 FOR UPDATE`).all(discordId, userId);
  if (players.length !== 1) {
    if (players.length > 1) console.warn('[auth] Discord player link is ambiguous; owner action required');
    return null;
  }
  const player = players[0];
  if (!player.user_id) {
    await tx.prepare(`UPDATE players SET user_id = ?, name = COALESCE(?, name),
      position = COALESCE(?, position), discord = ? WHERE id = ?`)
      .run(userId, username || null, position || null, discordName, player.id);
  }
  const pending = await tx.prepare('SELECT role FROM pending_staff_roles WHERE player_id = ? FOR UPDATE').get(player.id);
  if (pending) {
    const user = await tx.prepare('SELECT * FROM users WHERE id = ? FOR UPDATE').get(userId);
    if (user && user.discord_id === discordId && !isOwnerUser(user) && (!user.role || user.role === pending.role)) {
      await tx.prepare('UPDATE users SET role = ? WHERE id = ?').run(pending.role, userId);
      await tx.prepare('DELETE FROM pending_staff_roles WHERE player_id = ?').run(player.id);
    }
  }
  return player.id;
}

function register(app, { db, requireOwner, isOwnerUser }) {
  app.get('/api/admin/staff-players/search', requireOwner, async (req, res) => {
    const q = String(req.query.q || '').trim();
    if (!q) return res.json([]);
    const players = await db.prepare(`SELECT p.id, p.name, p.discord, t.name AS team_name, ps.role
      FROM players p LEFT JOIN pending_staff_roles ps ON ps.player_id = p.id
      LEFT JOIN teams t ON t.id = p.team_id
      WHERE p.user_id IS NULL AND p.name ILIKE ? ORDER BY p.name, p.id LIMIT 20`).all(`${q}%`);
    res.json(players);
  });

  app.get('/api/admin/pending-staff-roles', requireOwner, async (_req, res) => {
    const pending = await db.prepare(`SELECT p.id, p.name, p.discord_id, ps.role, p.user_id, u.username
      FROM pending_staff_roles ps JOIN players p ON p.id = ps.player_id
      LEFT JOIN users u ON u.id = p.user_id ORDER BY p.name, p.id`).all();
    res.json(pending);
  });

  app.post('/api/admin/pending-staff-roles/:playerId', requireOwner, async (req, res) => {
    if (!/^[1-9]\d*$/.test(req.params.playerId)) return res.status(400).json({ error: 'Invalid player ID' });
    const role = req.body.role;
    if (!['game_admin', 'moderator'].includes(role)) return res.status(400).json({ error: 'Invalid role' });
    let result;
    await db.transaction(async tx => {
      const player = await tx.prepare('SELECT id, user_id FROM players WHERE id = ? FOR UPDATE').get(req.params.playerId);
      if (!player) { result = { status: 404, error: 'Player not found' }; return; }
      if (player.user_id) { result = { status: 409, error: 'Player already has an account; assign the role to that user instead' }; return; }
      await tx.prepare(`INSERT INTO pending_staff_roles (player_id, role) VALUES (?, ?)
        ON CONFLICT (player_id) DO UPDATE SET role = EXCLUDED.role`).run(player.id, role);
      result = { ok: true };
    });
    if (result.error) return res.status(result.status).json({ error: result.error });
    res.json(result);
  });

  app.delete('/api/admin/pending-staff-roles/:playerId', requireOwner, async (req, res) => {
    if (!/^[1-9]\d*$/.test(req.params.playerId)) return res.status(400).json({ error: 'Invalid player ID' });
    const removed = await db.prepare('DELETE FROM pending_staff_roles WHERE player_id = ? RETURNING player_id').get(req.params.playerId);
    if (!removed) return res.status(404).json({ error: 'Pending assignment not found' });
    res.json({ ok: true });
  });

  app.post('/api/admin/pending-staff-roles/:playerId/activate', requireOwner, async (req, res) => {
    if (!/^[1-9]\d*$/.test(req.params.playerId)) return res.status(400).json({ error: 'Invalid player ID' });
    let result;
    await db.transaction(async tx => {
      const player = await tx.prepare('SELECT id, user_id FROM players WHERE id = ? FOR UPDATE').get(req.params.playerId);
      if (!player) { result = { status: 404, error: 'Player not found' }; return; }
      const pending = await tx.prepare('SELECT role FROM pending_staff_roles WHERE player_id = ? FOR UPDATE').get(player.id);
      if (!pending) { result = { status: 404, error: 'Pending assignment not found' }; return; }
      if (!player.user_id) { result = { status: 409, error: 'Link this player to their registered account first' }; return; }
      const user = await tx.prepare('SELECT * FROM users WHERE id = ? FOR UPDATE').get(player.user_id);
      if (!user) { result = { status: 409, error: 'Linked account not found' }; return; }
      if (isOwnerUser(user) || (user.role && user.role !== pending.role)) {
        result = { status: 409, error: 'Linked account already has another role' };
        return;
      }
      await tx.prepare('UPDATE users SET role = ? WHERE id = ?').run(pending.role, user.id);
      await tx.prepare('DELETE FROM pending_staff_roles WHERE player_id = ?').run(player.id);
      result = { ok: true };
    });
    if (result.error) return res.status(result.status).json({ error: result.error });
    res.json(result);
  });
}

module.exports = { register, linkVerifiedDiscordPlayer };
