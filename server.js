// Load .env in local development (no-op on Vercel where env vars are injected)
if (!process.env.VERCEL) { try { require('dotenv').config(); } catch (_) {} }

const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const https = require('https');
const http = require('http');
const rateLimit = require('express-rate-limit');
const crypto = require('crypto');
const compression = require('compression');
const { promisify } = require('util');
const db = require('./db');
const EA_STATS_MAP = require('./ea-stats-map');
const eaPenaltyShotStats = require('./public/ea-penalty-shot');
const GameRating = require('./public/game-rating');
const { swapSeasonTeam, TeamSwapError } = require('./season-team-swap');
const { removeSeasonTeam, SeasonTeamRemovalError } = require('./season-team-removal');
const { buildSeriesGameSlots, normalizeSlots } = require('./playoff-schedule');
const { numberSeriesGames, assignSeriesNumber } = require('./playoff-series-games');
const { pairWinners } = require('./public/playoff-seeding');
const { rookieEligibility } = require('./rookie-eligibility');
const { calculatePowerRankings } = require('./power-rankings');
const { calculatePlayerOfWeek } = require('./player-of-week');

const app = express();
const PORT = process.env.PORT || 3000;
const scrypt = promisify(crypto.scrypt);

// Optional CORS proxy for the EA Pro Clubs API (set to avoid Vercel IP blocks).
// Example: EA_PROXY_URL=https://your-worker.your-subdomain.workers.dev
// When set, all fetchEA calls replace 'https://proclubs.ea.com' with this base URL.
const EA_PROXY_URL = (process.env.EA_PROXY_URL || '').replace(/\/$/, '');

// ── Supabase Storage client (for logo / file uploads) ────────────────────
// Accept both the app's own names and the Vercel/Supabase integration names.
const SUPABASE_URL = process.env.SUPABASE_URL
  || process.env.NEXT_PUBLIC_SUPABASE_URL
  || '';
const SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_KEY
  || process.env.SUPABASE_SERVICE_ROLE_KEY
  || '';
// Guard: createClient throws if SUPABASE_URL is not a valid HTTP(S) URL
// (e.g. when it's a postgres:// connection string from Vercel integration).
function _isHttpUrl(s) {
  try { const u = new URL(s); return u.protocol === 'http:' || u.protocol === 'https:'; } catch { return false; }
}
let supabase = null;
let supabaseInitialised = false;
function getSupabaseClient() {
  if (supabaseInitialised) return supabase;
  supabaseInitialised = true;
  if (_isHttpUrl(SUPABASE_URL) && SUPABASE_SERVICE_KEY) {
    try {
      const { createClient } = require('@supabase/supabase-js');
      supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY);
    } catch (e) {
      console.warn('[supabase] createClient failed:', e.message);
    }
  }
  return supabase;
}
const STORAGE_BUCKET = 'uploads';

/**
 * Upload a file buffer to Supabase Storage and return its public URL.
 * Falls back to local disk if Supabase is not configured.
 */
async function uploadToStorage(buffer, filename, contentType) {
  if (!/^[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9]+)?$/.test(filename)) {
    throw new Error('Invalid upload filename');
  }
  const storageClient = getSupabaseClient();
  if (storageClient) {
    const { error } = await storageClient.storage
      .from(STORAGE_BUCKET)
      .upload(filename, buffer, { contentType, upsert: true });
    if (error) throw new Error(`Storage upload failed: ${error.message}`);
    const { data } = storageClient.storage.from(STORAGE_BUCKET).getPublicUrl(filename);
    return data.publicUrl;
  }
  // Fallback: save to local public/uploads
  const uploadsDir = path.join(__dirname, 'public', 'uploads');
  if (!fs.existsSync(uploadsDir)) fs.mkdirSync(uploadsDir, { recursive: true });
  fs.writeFileSync(path.join(uploadsDir, path.basename(filename)), buffer);
  return `/uploads/${filename}`;
}

/**
 * Delete a file from storage by its URL (or path).
 */
async function deleteFromStorage(urlOrPath) {
  if (!urlOrPath) return;
  const storageClient = getSupabaseClient();
  if (storageClient && urlOrPath.includes(SUPABASE_URL)) {
    // Extract the path after /object/public/uploads/
    const match = urlOrPath.match(/\/object\/public\/uploads\/(.+)$/);
    if (match) {
      await storageClient.storage.from(STORAGE_BUCKET).remove([match[1]]);
    }
  } else if (urlOrPath.startsWith('/uploads/')) {
    const filePath = path.join(__dirname, 'public', urlOrPath);
    try { fs.unlinkSync(filePath); } catch (err) { if (err.code !== 'ENOENT') console.warn('unlink:', err.message); }
  }
}

// ── Password helpers ───────────────────────────────────────────────────────

async function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const key = await scrypt(password, salt, 64);
  return `${salt}:${key.toString('hex')}`;
}

async function verifyPassword(password, stored) {
  const [salt, hash] = stored.split(':');
  const derived = await scrypt(password, salt, 64);
  return crypto.timingSafeEqual(Buffer.from(hash, 'hex'), derived);
}

// ── Uploads (memory storage — files go to Supabase Storage) ──────────────

function lazySingleUpload(createUploader, field) {
  let middleware = null;
  return (req, res, next) => {
    try {
      if (!middleware) middleware = createUploader().single(field);
      return middleware(req, res, next);
    } catch (err) {
      return next(err);
    }
  };
}

const logoUpload = {
  single(field) {
    return lazySingleUpload(() => {
      const multer = require('multer');
      return multer({
        storage: multer.memoryStorage(),
        limits: { fileSize: 10 * 1024 * 1024 },
        fileFilter: (_req, file, cb) => {
          const ok = /^image\/(jpeg|png|gif|webp|svg\+xml)$/.test(file.mimetype);
          cb(ok ? null : new Error('Only image files are allowed'), ok);
        },
      });
    }, field);
  },
};

// Memory-storage uploader for Excel schedule imports (no files saved to disk)
const excelUpload = {
  single(field) {
    return lazySingleUpload(() => {
      const multer = require('multer');
      return multer({
        storage: multer.memoryStorage(),
        limits: { fileSize: 20 * 1024 * 1024 },
        fileFilter: (_req, file, cb) => {
          const ok = /\.(xlsx|xls|csv)$/i.test(file.originalname) ||
                     file.mimetype === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' ||
                     file.mimetype === 'application/vnd.ms-excel' ||
                     file.mimetype === 'text/csv' ||
                     file.mimetype === 'text/plain' ||
                     file.mimetype === 'application/csv';
          cb(ok ? null : new Error('Only Excel (.xlsx / .xls) or CSV files are allowed'), ok);
        },
      });
    }, field);
  },
};

// ── Async error handling (Express 4 doesn't catch async errors by default) ──
// Replace Express Router's handle_request so rejected Promises from async route
// handlers are forwarded to the global error handler instead of hanging forever.
{
  const Layer = require('express/lib/router/layer');
  Layer.prototype.handle_request = function handleRequest(req, res, next) {
    const fn = this.handle;
    if (fn.length > 3) {
      // not a standard request handler
      return next();
    }
    try {
      const result = fn(req, res, next);
      if (result && typeof result.catch === 'function') {
        result.catch(next);
      }
    } catch (err) {
      next(err);
    }
  };
}

async function runWithConcurrency(tasks, limit = 3) {
  if (!tasks.length) return [];
  const results = new Array(tasks.length);
  let nextIndex = 0;

  async function worker() {
    while (nextIndex < tasks.length) {
      const index = nextIndex++;
      results[index] = await tasks[index]();
    }
  }

  const workers = Array.from({ length: Math.min(limit, tasks.length) }, () => worker());
  await Promise.all(workers);
  return results;
}

// ── Rate limiting ──────────────────────────────────────────────────────────

const apiLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 300, standardHeaders: true, legacyHeaders: false, validate: { ip: false } });

const PUBLIC_API_CACHE_RULES = [
  { match: /^\/api\/site-logo$/, browser: 60, edge: 300, stale: 3600 },
  { match: /^\/api\/teams$/, browser: 0, edge: 5, stale: 15 },
  { match: /^\/api\/teams\/[^/]+\/(?:stats|seasons|records)$/, browser: 0, edge: 5, stale: 15 },
  { match: /^\/api\/players$/, browser: 0, edge: 5, stale: 15 },
  { match: /^\/api\/players\/(?:profile|records)\/[^/]+$/, browser: 0, edge: 5, stale: 15 },
  { match: /^\/api\/games$/, browser: 0, edge: 5, stale: 15 },
  { match: /^\/api\/games\/[^/]+\/stats$/, browser: 0, edge: 5, stale: 15 },
  { match: /^\/api\/stats\/leaders$/, browser: 0, edge: 5, stale: 15 },
  { match: /^\/api\/standings$/, browser: 0, edge: 5, stale: 15 },
  { match: /^\/api\/records$/, browser: 0, edge: 5, stale: 15 },
  { match: /^\/api\/transactions$/, browser: 0, edge: 5, stale: 15 },
  { match: /^\/api\/playoffs\/by-(?:season|playoff-season)\/[^/]+$/, browser: 0, edge: 5, stale: 15 },
  { match: /^\/api\/playoff-series\/[^/]+\/games$/, browser: 0, edge: 5, stale: 15 },
];

function setPublicCacheHeaders(res, browserSeconds, edgeSeconds, staleSeconds) {
  res.set('Cache-Control', `public, max-age=${browserSeconds}, s-maxage=${edgeSeconds}, stale-while-revalidate=${staleSeconds}`);
  res.set('CDN-Cache-Control', `public, s-maxage=${edgeSeconds}, stale-while-revalidate=${staleSeconds}`);
  res.set('Vercel-CDN-Cache-Control', `public, s-maxage=${edgeSeconds}, stale-while-revalidate=${staleSeconds}`);
}

function preventErrorCaching(res) {
  const writeHead = res.writeHead;
  res.writeHead = function guardedWriteHead(statusCode, ...args) {
    if (Number(statusCode) >= 400) {
      this.setHeader('Cache-Control', 'private, no-store');
      this.removeHeader('CDN-Cache-Control');
      this.removeHeader('Vercel-CDN-Cache-Control');
    }
    return writeHead.call(this, statusCode, ...args);
  };
}

app.set('trust proxy', 1); // trust first proxy so req.ip reflects real client IP
app.use(cors());
app.use(compression({ threshold: 1024 }));
app.use(express.json({ limit: '50mb' }));
app.use('/api', apiLimiter);
app.use((req, res, next) => {
  if (req.method !== 'GET') return next();
  const rule = PUBLIC_API_CACHE_RULES.find(candidate => candidate.match.test(req.path));
  if (!rule) return next();
  if (req.headers.authorization || req.headers['x-admin-token'] || req.headers['x-player-token']) {
    res.set('Cache-Control', 'private, no-store');
    return next();
  }
  preventErrorCaching(res);
  setPublicCacheHeaders(res, rule.browser, rule.edge, rule.stale);
  return next();
});
if (!process.env.VERCEL) {
  app.use(express.static(path.join(__dirname, 'public'), {
    etag: true,
    maxAge: '1h',
    setHeaders(res, filePath) {
      const ext = path.extname(filePath).toLowerCase();
      if (ext === '.html') {
        res.setHeader('Cache-Control', 'public, max-age=0, must-revalidate');
      } else if (['.svg', '.png', '.jpg', '.jpeg', '.gif', '.webp', '.avif', '.ico'].includes(ext)) {
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      } else {
        res.setHeader('Cache-Control', 'public, max-age=300, must-revalidate');
      }
    },
  }));
}

// ── Run async initialisation (schema + seed teams) ───────────────────────
// Store the promise so we can gate incoming requests until it resolves.
// If init fails, every request gets 503 so the error is visible.
// Retry once on failure to handle transient Vercel cold-start connection issues.
let initError = null;
const dbReady = (async () => {
  try {
    const updated = await db.ensureSchema();
    console.log(`[db] init: schema ${updated ? 'updated' : 'ready'}`);
    await backfillPlayersFromStats();
  } catch (firstErr) {
    console.warn('[db] init attempt 1 failed, retrying in 500ms:', firstErr.message);
    await new Promise(r => setTimeout(r, 500));
    try {
      const updated = await db.ensureSchema();
      console.log(`[db] init: schema ${updated ? 'updated' : 'ready'} (retry)`);
      await backfillPlayersFromStats();
    } catch (retryErr) {
      console.error('[db] init permanently failed:', retryErr.message);
      throw retryErr;
    }
  }
})().catch(err => {
  initError = err;
});

/** Ensure a player record exists in players table for stats, linking to user and assigning position if available. */
async function ensurePlayerRecord(playerName, position) {
  if (!playerName) return null;
  const name = String(playerName).trim();
  if (!name) return null;

  try {
    const existing = await db.prepare('SELECT id, position, user_id FROM players WHERE LOWER(TRIM(name)) = LOWER(?) LIMIT 1').get(name);
    if (existing) {
      if (!existing.position && position) {
        await db.prepare('UPDATE players SET position = ? WHERE id = ?')
          .run(position, existing.id).catch(() => {});
      }
      return existing.id;
    }

    const user = await db.prepare('SELECT id, position FROM users WHERE LOWER(TRIM(username)) = LOWER(?) LIMIT 1').get(name);
    const pos = position || (user ? user.position : null) || null;
    const userId = user ? user.id : null;

    const result = await db.prepare('INSERT INTO players (name, team_id, position, user_id, is_rostered) VALUES (?, NULL, ?, ?, 0)')
      .run(name, pos, userId);
    return result.lastInsertRowid;
  } catch (err) {
    try {
      const checkAgain = await db.prepare('SELECT id FROM players WHERE LOWER(TRIM(name)) = LOWER(?) LIMIT 1').get(name);
      return checkAgain ? checkAgain.id : null;
    } catch (_) {
      return null;
    }
  }
}

/** One-time backfill on server startup: sync all distinct player names from stats tables into players table, and de-duplicate existing players. */
async function backfillPlayersFromStats() {
  try {
    // 1. De-duplicate existing rows in players table with case-insensitive identical names
    const allPlayers = await db.prepare('SELECT id, name, team_id, position, number, user_id, discord, discord_id FROM players ORDER BY id ASC').all();
    const seen = new Map();
    for (const p of allPlayers) {
      const key = (p.name || '').trim().toLowerCase();
      if (!key) continue;
      if (seen.has(key)) {
        const primary = seen.get(key);
        await db.prepare('UPDATE season_rosters SET player_id = ? WHERE player_id = ?').run(primary.id, p.id).catch(() => {});
        await db.prepare('DELETE FROM season_rosters WHERE player_id = ?').run(p.id).catch(() => {});
        await db.prepare(`
          UPDATE players SET
            team_id = COALESCE(team_id, ?),
            position = COALESCE(position, ?),
            number = COALESCE(number, ?),
            user_id = COALESCE(user_id, ?),
            discord = COALESCE(discord, ?),
            discord_id = COALESCE(discord_id, ?)
          WHERE id = ?
        `).run(p.team_id || null, p.position || null, p.number || null, p.user_id || null, p.discord || null, p.discord_id || null, primary.id).catch(() => {});
        await db.prepare('DELETE FROM players WHERE id = ?').run(p.id).catch(() => {});
      } else {
        seen.set(key, p);
      }
    }

    // 2. Query distinct player names from game_player_stats and season_player_stats
    const statNames = await db.prepare(`
      SELECT DISTINCT player_name, position
      FROM (
        SELECT player_name, position FROM game_player_stats WHERE player_name IS NOT NULL AND TRIM(player_name) != ''
        UNION
        SELECT player_name, position FROM season_player_stats WHERE player_name IS NOT NULL AND TRIM(player_name) != ''
      ) s
    `).all();

    let addedCount = 0;
    for (const s of statNames) {
      const name = (s.player_name || '').trim();
      if (!name) continue;
      const key = name.toLowerCase();
      if (!seen.has(key)) {
        const user = await db.prepare('SELECT id, position FROM users WHERE LOWER(TRIM(username)) = LOWER(?) LIMIT 1').get(name);
        const pos = s.position || (user ? user.position : null) || null;
        const res = await db.prepare('INSERT INTO players (name, team_id, position, user_id, is_rostered) VALUES (?, NULL, ?, ?, 0)')
          .run(name, pos, user ? user.id : null);
        seen.set(key, { id: res.lastInsertRowid, name });
        addedCount++;
      }
    }
    if (addedCount > 0) {
      console.log(`[db] Backfilled ${addedCount} player(s) from stats into players table.`);
    }
  } catch (err) {
    console.error('[db] Error in backfillPlayersFromStats:', err.message);
  }
}

// Block every request until schema + seed have finished (matters on Vercel
// cold starts where the first request can arrive before init completes).
// If init failed, respond with 503 so the problem is immediately visible.
app.use((_req, res, next) => {
  dbReady.then(() => {
    if (initError) {
      res.set('Cache-Control', 'private, no-store');
      res.removeHeader('CDN-Cache-Control');
      res.removeHeader('Vercel-CDN-Cache-Control');
      return res.status(503).json({
        error: 'Database initialisation failed',
        detail: initError.message,
      });
    }
    next();
  }, next);
});

// ── Health check ────────────────────────────────────────────────────────────
// Quick endpoint to verify the API is up and the DB is connected.
app.get('/api/health', async (_req, res) => {
  try {
    await db.prepare('SELECT 1 AS ok').get();
    res.json({ status: 'ok', db: 'connected' });
  } catch (err) {
    res.status(503).json({ status: 'error', db: err.message });
  }
});

// ── IP helpers ─────────────────────────────────────────────────────────────

// Hash the IP with a fixed HMAC secret so the raw address is never stored.
// The secret is derived from ADMIN_PASSWORD at startup (set below), so we
// define the helper after the constant is declared.
function hashIp(ip) {
  const secret = process.env.IP_HMAC_SECRET || 'ehl-ip-secret';
  return crypto.createHmac('sha256', secret).update(ip || '').digest('hex');
}

// ── Admin Auth ─────────────────────────────────────────────────────────────

// The league owner is identified by their Discord user ID.
// This can be overridden with the OWNER_DISCORD_ID environment variable.
const OWNER_DISCORD_ID = process.env.OWNER_DISCORD_ID || '363915181765427200';

/** Returns true if the given user record is the league owner. */
function isOwnerUser(user) {
  return user && user.discord_id === OWNER_DISCORD_ID;
}

// ── Discord OAuth2 ─────────────────────────────────────────────────────────
const DISCORD_CLIENT_ID     = process.env.DISCORD_CLIENT_ID     || '1379545091927965767';
const DISCORD_CLIENT_SECRET = process.env.DISCORD_CLIENT_SECRET || '';
// Leave blank to auto-detect from the incoming request (required for Vercel).
const DISCORD_REDIRECT_URI  = process.env.DISCORD_REDIRECT_URI  || '';

// ── Stateless signed-token helpers for Discord OAuth ──────────────────────
// On Vercel serverless each invocation may run in a different instance, so
// in-memory Maps are unreliable.  Instead we HMAC-sign the payload into the
// OAuth `state` parameter (and into the pending-link token) so no server-side
// storage is needed.
const DISCORD_STATE_SECRET = process.env.DISCORD_STATE_SECRET
  || process.env.ADMIN_PASSWORD
  || ((!process.env.VERCEL && process.env.NODE_ENV !== 'production' && !process.env.AWS_LAMBDA_FUNCTION_NAME)
    ? crypto.randomBytes(32).toString('hex') : null);
if (!DISCORD_STATE_SECRET) console.error('[auth] Set DISCORD_STATE_SECRET to enable authentication in production');

function _signPayload(payload) {
  if (!DISCORD_STATE_SECRET) throw new Error('DISCORD_STATE_SECRET must be configured for authentication');
  const json = JSON.stringify(payload);
  const b64 = Buffer.from(json).toString('base64url');
  const sig = crypto.createHmac('sha256', DISCORD_STATE_SECRET).update(b64).digest('base64url');
  return `${b64}.${sig}`;
}

function _verifyPayload(token) {
  if (!DISCORD_STATE_SECRET) return null;
  if (!token || typeof token !== 'string' || !token.includes('.')) return null;
  const [b64, sig] = token.split('.');
  const expected = crypto.createHmac('sha256', DISCORD_STATE_SECRET).update(b64).digest('base64url');
  if (sig !== expected) return null;
  try {
    const payload = JSON.parse(Buffer.from(b64, 'base64url').toString());
    if (payload.exp && Date.now() > payload.exp) return null;      // expired
    return payload;
  } catch { return null; }
}

// ── Stateless session tokens ──────────────────────────────────────────────
// On Vercel serverless each invocation may run in a different instance, so
// in-memory Maps are unreliable.  Instead we HMAC-sign session data into the
// token itself (similar to a JWT) so no server-side storage is needed.

function _signPlayerToken(userId) {
  return _signPayload({ sub: userId, purpose: 'player', exp: Date.now() + 30 * 24 * 60 * 60 * 1000 });
}

function _verifyPlayerToken(token) {
  const p = _verifyPayload(token);
  return (p && p.purpose === 'player') ? p.sub : null;
}

function _signAdminToken(userId, username, role) {
  return _signPayload({ sub: userId, u: username, r: role, purpose: 'admin', exp: Date.now() + 24 * 60 * 60 * 1000 });
}

function _verifyAdminToken(token) {
  const p = _verifyPayload(token);
  if (!p || p.purpose !== 'admin') return null;
  return { userId: p.sub, username: p.u, role: p.r };
}

function isLocalDevAutoAdminRequest(req) {
  if (process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME || process.env.NODE_ENV === 'production') return false;
  if (process.env.LOCAL_DEV_AUTO_ADMIN !== '1') return false;
  if (req.headers.forwarded || req.headers['x-forwarded-host'] || req.headers['x-forwarded-for'] || req.headers['x-forwarded-proto']) return false;
  const peer = String(req.socket && req.socket.remoteAddress || '').toLowerCase();
  if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(peer)) return false;
  const host = String(req.hostname || '').toLowerCase();
  if (!['localhost', '127.0.0.1', '::1', '[::1]'].includes(host)) return false;
  if (req.headers.origin) {
    try {
      const origin = new URL(req.headers.origin);
      if (!['http:', 'https:'].includes(origin.protocol) || origin.host.toLowerCase() !== String(req.headers.host || '').toLowerCase()) return false;
    } catch { return false; }
  }
  return true;
}

function getLocalDevAdminSession(req) {
  if (!isLocalDevAutoAdminRequest(req)) return null;
  return { userId: 0, username: 'Local Dev', role: 'owner' };
}

function isLocalDevAdminSession(session) {
  return !!session && Number(session.userId) === 0;
}

function adminSessionForRequest(req) {
  const token = req.headers['x-admin-token'];
  const session = token && _verifyAdminToken(token);
  return isLocalDevAdminSession(session) && !isLocalDevAutoAdminRequest(req) ? null : session;
}

async function currentAdminSession(req) {
  let session = adminSessionForRequest(req);
  if (!session) session = getLocalDevAdminSession(req);
  if (!session || isLocalDevAdminSession(session)) return session;
  const user = await db.prepare('SELECT role, discord_id FROM users WHERE id = ?').get(session.userId);
  if (!user) return null;
  const role = isOwnerUser(user) ? 'owner' : (user.role === 'game_admin' ? 'game_admin' : null);
  return role === session.role ? session : null;
}

async function requireAdmin(req, res, next) {
  try {
    const session = await currentAdminSession(req);
    if (!session) return res.status(401).json({ error: 'Admin access required' });
    req.adminSession = session;
    next();
  } catch (err) { next(err); }
}

async function requireOwner(req, res, next) {
  try {
    const session = await currentAdminSession(req);
    if (!session || session.role !== 'owner')
      return res.status(403).json({ error: 'Owner access required' });
    req.adminSession = session;
    next();
  } catch (err) { next(err); }
}

function requirePlayer(req, res, next) {
  const token = req.headers['x-player-token'];
  const userId = _verifyPlayerToken(token);
  if (!userId) return res.status(401).json({ error: 'Player login required' });
  req.userId = userId;
  next();
}

function requireTeamRole(roles) {
  return async (req, res, next) => {
    const token = req.headers['x-player-token'];
    const userId = _verifyPlayerToken(token);
    if (!userId) return res.status(401).json({ error: 'Player login required' });
    req.userId = userId;
    const teamId = req.params.id || req.params.teamId;
    const staff = await db.prepare('SELECT role FROM team_staff WHERE team_id = ? AND user_id = ?').get(teamId, req.userId);
    if (!staff || !roles.includes(staff.role)) return res.status(403).json({ error: 'Insufficient team permissions' });
    req.staffRole = staff.role;
    next();
  };
}

// ── Admin login / logout ───────────────────────────────────────────────────

// Admin access is derived from the player's existing session.
// The player must be logged in (X-Player-Token header) and either:
//   • have Discord ID matching OWNER_DISCORD_ID  → role 'owner'
//   • have role = 'game_admin' in the users table → role 'game_admin'
// No separate admin password is required.
app.post('/api/auth/login', async (req, res) => {
  const playerToken = req.headers['x-player-token'];
  const userId = _verifyPlayerToken(playerToken);
  if (!userId) return res.status(401).json({ error: 'Player login required' });
  const user = await db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
  if (!user) return res.status(401).json({ error: 'User not found' });
  const isOwner = isOwnerUser(user);
  const role = isOwner ? 'owner' : (user.role === 'game_admin' ? 'game_admin' : null);
  if (!role) return res.status(403).json({ error: 'Access denied' });
  const token = _signAdminToken(user.id, user.username, role);
  res.json({ token, role, username: user.username });
});

app.post('/api/auth/logout', async (req, res) => {
  // Stateless tokens: nothing to invalidate server-side; client clears localStorage.
  res.json({ ok: true });
});

app.get('/api/auth/status', async (req, res) => {
  let session = adminSessionForRequest(req);
  if (!session) {
    const localDevSession = getLocalDevAdminSession(req);
    if (!localDevSession) return res.json({ loggedIn: false });
    return res.json({
      loggedIn: true,
      role: localDevSession.role,
      username: localDevSession.username,
      token: _signAdminToken(localDevSession.userId, localDevSession.username, localDevSession.role),
    });
  }
  if (isLocalDevAdminSession(session) && isLocalDevAutoAdminRequest(req)) {
    return res.json({ loggedIn: true, role: session.role, username: session.username });
  }
  // Re-check database to handle demotion since last token issue
  const user = await db.prepare('SELECT * FROM users WHERE id = ?').get(session.userId);
  if (!user) return res.json({ loggedIn: false });
  const currentRole = isOwnerUser(user) ? 'owner' : (user.role === 'game_admin' ? 'game_admin' : null);
  if (!currentRole) return res.json({ loggedIn: false });
  res.json({ loggedIn: true, role: currentRole, username: user.username });
});

// ── Player registration & login ────────────────────────────────────────────

app.post('/api/players/register', async (req, res) => {
  const { username, platform, email, position, discord_token } = req.body;
  const discordLink = _verifyPayload(discord_token);
  if (!discordLink || discordLink.purpose !== 'discord_registration' || !discordLink.discord_id || !discordLink.discord) {
    return res.status(400).json({ error: 'Discord connection expired or invalid. Please connect with Discord again.' });
  }
  const { discord, discord_id } = discordLink;
  console.log('[auth] register attempt:', { username, discord, discord_id: discord_id.slice(0, 6) + '…' });
  if (!username || !username.trim()) return res.status(400).json({ error: 'Username (gamertag) is required' });
  if (!discord || !discord.trim()) return res.status(400).json({ error: 'Discord account is required. Please connect with Discord.' });
  if (!discord_id) return res.status(400).json({ error: 'Discord account must be verified via OAuth. Please connect with Discord.' });
  const plat = (platform === 'psn' ? 'psn' : 'xbox');
  const pos = position ? position.trim() : null;
  const existing = await db.prepare('SELECT id FROM users WHERE username = ?').get(username.trim());
  if (existing) return res.status(409).json({ error: 'That gamertag is already registered' });
  const existingDiscord = await db.prepare('SELECT id FROM users WHERE discord_id = ?').get(discord_id);
  if (existingDiscord) return res.status(409).json({ error: 'That Discord account is already linked to another user. Please sign in instead.' });
  let userId;
  let playerId;
  let merged = false;
  await db.transaction(async tx => {
    const r = await tx.prepare('INSERT INTO users (username, platform, email, position, discord, discord_id) VALUES (?, ?, ?, ?, ?, ?)')
      .run(username.trim(), plat, email ? email.trim() : null, pos, discord.trim(), discord_id);
    userId = r.lastInsertRowid;
    playerId = await require('./pending-staff-roles').linkVerifiedDiscordPlayer(tx, {
      userId, discordId: discord_id, discordName: discord.trim(), username: username.trim(), position: pos, isOwnerUser,
    });
    merged = !!playerId;
    if (!merged) {
      const pr = await tx.prepare('INSERT INTO players (name, user_id, is_rostered, position) VALUES (?, ?, 0, ?)')
        .run(username.trim(), userId, pos);
      playerId = pr.lastInsertRowid;
    }
  });

  const token = _signPlayerToken(userId);
  console.log('[auth] register success: user_id=', userId, 'merged=', merged);
  res.status(201).json({ token, id: userId, username: username.trim(), platform: plat, position: pos, player_id: playerId, merged });
});

// Discord-based login: exchange a signed discord login token for a session.
// The token is created by /api/discord/callback when mode=login.
app.post('/api/players/login', async (req, res) => {
  const { discord_login_token } = req.body;
  if (!discord_login_token) return res.status(400).json({ error: 'Discord login token is required' });
  const payload = _verifyPayload(discord_login_token);
  if (!payload || payload.purpose !== 'discord_login') {
    console.warn('[auth] login: invalid/expired discord_login_token');
    return res.status(401).json({ error: 'Invalid or expired login token. Please try signing in with Discord again.' });
  }
  const user = await db.prepare('SELECT * FROM users WHERE discord_id = ?').get(payload.discord_id);
  if (!user) {
    console.warn('[auth] login: no user for discord_id', payload.discord_id);
    return res.status(404).json({ error: 'No account found for this Discord account. Please register first.' });
  }
  const token = _signPlayerToken(user.id);
  console.log('[auth] login success: user_id=', user.id, 'username=', user.username);
  res.json({ token, id: user.id, username: user.username, platform: user.platform, position: user.position });
});

app.post('/api/players/logout', async (req, res) => {
  // Stateless tokens: nothing to invalidate server-side; client clears localStorage.
  res.json({ ok: true });
});

app.get('/api/players/me', requirePlayer, async (req, res) => {
  const user = await db.prepare('SELECT id, username, platform, email, position, secondary_position, discord, discord_id, created_at FROM users WHERE id = ?').get(req.userId);
  if (!user) return res.status(404).json({ error: 'User not found' });
  const player = await db.prepare('SELECT * FROM players WHERE user_id = ?').get(req.userId);
  const staff = await db.prepare(`
    SELECT ts.role, t.id AS team_id, t.name AS team_name, t.logo_url, t.color1, t.color2
    FROM team_staff ts JOIN teams t ON ts.team_id = t.id WHERE ts.user_id = ?
  `).all(req.userId);
  res.json({ user, player, staff });
});

app.patch('/api/players/me', requirePlayer, async (req, res) => {
  const { position, secondary_position } = req.body;
  const VALID_POS = ['G','C','LW','RW','LD','RD','D','F','W'];
  const pos = position && VALID_POS.includes(position) ? position : null;
  const sec = secondary_position && VALID_POS.includes(secondary_position) ? secondary_position : null;
  await db.prepare('UPDATE users SET position = ?, secondary_position = ? WHERE id = ?').run(pos, sec, req.userId);
  const player = await db.prepare('SELECT id FROM players WHERE user_id = ?').get(req.userId);
  if (player) await db.prepare('UPDATE players SET position = ?, secondary_position = ? WHERE id = ?').run(pos, sec, player.id);
  res.json({ ok: true });
});

app.post('/api/players/me/name-change', requirePlayer, async (req, res) => {
  const { new_name } = req.body;
  if (!new_name || !new_name.trim()) return res.status(400).json({ error: 'new_name is required' });
  const trimmed = new_name.trim();
  const user = await db.prepare('SELECT id, username FROM users WHERE id = ?').get(req.userId);
  if (!user) return res.status(404).json({ error: 'User not found' });
  if (user.username.toLowerCase() === trimmed.toLowerCase()) return res.status(400).json({ error: 'New name is the same as current name' });
  const clash = await db.prepare('SELECT id FROM users WHERE LOWER(username) = LOWER(?) AND id != ?').get(trimmed, req.userId);
  if (clash) return res.status(409).json({ error: 'That gamertag is already taken' });
  const pending = await db.prepare("SELECT id FROM name_change_requests WHERE user_id = ? AND status = 'pending'").get(req.userId);
  if (pending) return res.status(409).json({ error: 'You already have a pending name change request' });
  const result = await db.prepare("INSERT INTO name_change_requests (user_id, old_name, new_name) VALUES (?, ?, ?)").run(req.userId, user.username, trimmed);
  res.status(201).json({ id: result.lastInsertRowid, old_name: user.username, new_name: trimmed, status: 'pending' });
});

app.get('/api/admin/name-change-requests', requireOwner, async (req, res) => {
  const requests = await db.prepare(`
    SELECT ncr.*, u.username AS current_username, u.discord
    FROM name_change_requests ncr
    JOIN users u ON ncr.user_id = u.id
    WHERE ncr.status = 'pending'
    ORDER BY ncr.created_at ASC
  `).all();
  res.json(requests);
});

app.post('/api/admin/name-change-requests/:id/approve', requireOwner, async (req, res) => {
  const ncr = await db.prepare("SELECT * FROM name_change_requests WHERE id = ? AND status = 'pending'").get(req.params.id);
  if (!ncr) return res.status(404).json({ error: 'Request not found or already processed' });
  const clash = await db.prepare('SELECT id FROM users WHERE LOWER(username) = LOWER(?) AND id != ?').get(ncr.new_name, ncr.user_id);
  if (clash) {
    await db.prepare("UPDATE name_change_requests SET status = 'declined' WHERE id = ?").run(ncr.id);
    return res.status(409).json({ error: 'That gamertag is now taken; request declined' });
  }
  await db.transaction(async (tx) => {
    await tx.prepare('UPDATE users SET username = ? WHERE id = ?').run(ncr.new_name, ncr.user_id);
    await tx.prepare('UPDATE players SET name = ? WHERE name = ? AND user_id = ?').run(ncr.new_name, ncr.old_name, ncr.user_id);
    await tx.prepare('UPDATE game_player_stats SET player_name = ? WHERE player_name = ?').run(ncr.new_name, ncr.old_name);
    await tx.prepare('UPDATE season_player_stats SET player_name = ? WHERE player_name = ?').run(ncr.new_name, ncr.old_name);
    await tx.prepare("UPDATE name_change_requests SET status = 'approved' WHERE id = ?").run(ncr.id);
  });
  res.json({ ok: true });
});

app.post('/api/admin/name-change-requests/:id/decline', requireOwner, async (req, res) => {
  const ncr = await db.prepare("SELECT id FROM name_change_requests WHERE id = ? AND status = 'pending'").get(req.params.id);
  if (!ncr) return res.status(404).json({ error: 'Request not found or already processed' });
  await db.prepare("UPDATE name_change_requests SET status = 'declined' WHERE id = ?").run(ncr.id);
  res.json({ ok: true });
});

// Admin edits a registered user's profile
app.patch('/api/users/:id', requireOwner, async (req, res) => {
  const user = await db.prepare('SELECT * FROM users WHERE id = ?').get(req.params.id);
  if (!user) return res.status(404).json({ error: 'User not found' });
  const username = req.body.username !== undefined ? req.body.username.trim() : user.username;
  const platform = req.body.platform !== undefined ? (req.body.platform === 'psn' ? 'psn' : 'xbox') : user.platform;
  const email    = req.body.email    !== undefined ? (req.body.email ? req.body.email.trim() : null) : user.email;
  const position = req.body.position !== undefined ? (req.body.position ? req.body.position.trim() : null) : user.position;
  const discord  = req.body.discord  !== undefined ? (req.body.discord ? req.body.discord.trim() : null) : user.discord;
  if (username !== user.username) {
    const clash = await db.prepare('SELECT id FROM users WHERE username = ? AND id != ?').get(username, user.id);
    if (clash) return res.status(409).json({ error: 'That gamertag is already taken' });
  }
  await db.prepare('UPDATE users SET username = ?, platform = ?, email = ?, position = ?, discord = ? WHERE id = ?')
    .run(username, platform, email, position, discord, user.id);
  // Keep the active player record in sync (one record per user by design)
  const activePlayer = await db.prepare('SELECT id FROM players WHERE user_id = ? ORDER BY id LIMIT 1').get(user.id);
  if (activePlayer) {
    await db.prepare('UPDATE players SET name = ?, position = ? WHERE id = ?').run(username, position, activePlayer.id);
  }
  res.json({ ok: true });
});

// ── Seasons ────────────────────────────────────────────────────────────────

app.get('/api/seasons', async (req, res) => {
  const { type } = req.query;
  // Check if requester is an admin (can see disabled seasons)
  const isAdmin = !!adminSessionForRequest(req);
  res.vary('X-Admin-Token');
  if (isAdmin) {
    res.set('Cache-Control', 'private, no-store');
  } else {
    setPublicCacheHeaders(res, 30, 300, 900);
  }
  const disabledFilter = isAdmin ? '' : 'AND (s.is_disabled IS NULL OR s.is_disabled = 0)';
  const seasons = type
    ? await db.prepare(`SELECT s.*, COALESCE(s.parent_season_id, p.season_id) AS parent_season_id FROM seasons s LEFT JOIN playoffs p ON s.id = p.playoff_season_id WHERE s.league_type = ? ${disabledFilter} ORDER BY s.sort_order ASC, s.id ASC`).all(type)
    : await db.prepare(`SELECT s.*, COALESCE(s.parent_season_id, p.season_id) AS parent_season_id FROM seasons s LEFT JOIN playoffs p ON s.id = p.playoff_season_id WHERE 1=1 ${disabledFilter} ORDER BY s.sort_order ASC, s.id ASC`).all();
  res.json(seasons);
});

app.post('/api/seasons', requireOwner, async (req, res) => {
  const { name, make_active, league_type, copy_from_season_id, copy_teams, copy_rosters } = req.body;
  if (!name || !name.trim()) return res.status(400).json({ error: 'Season name is required' });
  const lt = league_type || '';
  if (make_active) await db.prepare("UPDATE seasons SET is_active = 0 WHERE COALESCE(league_type, '') = ?").run(lt);
  // Place new seasons at the end of the list
  const maxOrder = await db.prepare('SELECT COALESCE(MAX(sort_order), 0) AS m FROM seasons').get();
  const nextOrder = maxOrder.m + 1;
  const result = await db.prepare('INSERT INTO seasons (name, is_active, league_type, sort_order) VALUES (?, ?, ?, ?)').run(name.trim(), make_active ? 1 : 0, lt, nextOrder);
  const newSeasonId = result.lastInsertRowid;

  // Optionally copy teams (conference/division assignments) from another season
  if (copy_from_season_id && copy_teams) {
    const sourceConfs = await db.prepare('SELECT team_id, conference, division FROM season_team_conf WHERE season_id = ?').all(copy_from_season_id);
    for (const sc of sourceConfs) {
      await db.prepare('INSERT INTO season_team_conf (season_id, team_id, conference, division) VALUES (?, ?, ?, ?) ON CONFLICT (season_id, team_id) DO UPDATE SET conference = EXCLUDED.conference, division = EXCLUDED.division')
        .run(newSeasonId, sc.team_id, sc.conference, sc.division);
    }
    // Also copy playoff cutoffs
    const sourceCutoffs = await db.prepare('SELECT scope, scope_name, cutoff FROM season_cutoffs WHERE season_id = ?').all(copy_from_season_id);
    for (const cut of sourceCutoffs) {
      await db.prepare('INSERT INTO season_cutoffs (season_id, scope, scope_name, cutoff) VALUES (?, ?, ?, ?) ON CONFLICT (season_id, scope, scope_name) DO UPDATE SET cutoff = EXCLUDED.cutoff')
        .run(newSeasonId, cut.scope, cut.scope_name, cut.cutoff);
    }
    // Copy the league-level playoff_cutoff
    const srcSeason = await db.prepare('SELECT playoff_cutoff FROM seasons WHERE id = ?').get(copy_from_season_id);
    if (srcSeason && srcSeason.playoff_cutoff != null) {
      await db.prepare('UPDATE seasons SET playoff_cutoff = ? WHERE id = ?').run(srcSeason.playoff_cutoff, newSeasonId);
    }
  }

  // Optionally copy rosters (player-team assignments) from another season
  if (copy_from_season_id && copy_rosters) {
    const sourceRosters = await db.prepare('SELECT player_id, team_id FROM season_rosters WHERE season_id = ?').all(copy_from_season_id);
    for (const sr of sourceRosters) {
      await db.prepare('INSERT INTO season_rosters (season_id, player_id, team_id) VALUES (?, ?, ?) ON CONFLICT (season_id, player_id) DO UPDATE SET team_id = EXCLUDED.team_id')
        .run(newSeasonId, sr.player_id, sr.team_id);
    }
  }

  res.status(201).json({ id: newSeasonId, name: name.trim(), is_active: make_active ? 1 : 0, league_type: lt, sort_order: nextOrder });
});

app.patch('/api/seasons/:id', requireOwner, async (req, res) => {
  const season = await db.prepare('SELECT * FROM seasons WHERE id = ?').get(req.params.id);
  if (!season) return res.status(404).json({ error: 'Season not found' });
  const name = req.body.name !== undefined ? req.body.name.trim() : season.name;
  const league_type = req.body.league_type !== undefined ? req.body.league_type : (season.league_type || '');
  if (req.body.is_active) await db.prepare('UPDATE seasons SET is_active = 0 WHERE COALESCE(league_type, \'\') = ?').run(league_type || '');
  const is_active = req.body.is_active ? 1 : (req.body.is_active === false ? 0 : season.is_active);
  const is_disabled = req.body.is_disabled !== undefined
    ? (req.body.is_disabled ? 1 : 0)
    : (season.is_disabled || 0);
  const playoff_cutoff = req.body.playoff_cutoff !== undefined
    ? (req.body.playoff_cutoff === null || req.body.playoff_cutoff === '' ? null : Number(req.body.playoff_cutoff))
    : (season.playoff_cutoff ?? null);
  await db.prepare('UPDATE seasons SET name = ?, is_active = ?, league_type = ?, is_disabled = ?, playoff_cutoff = ? WHERE id = ?').run(name, is_active, league_type, is_disabled, playoff_cutoff, req.params.id);
  res.json({ updated: true });
});

app.delete('/api/seasons/:id', requireOwner, async (req, res) => {
  const season = await db.prepare('SELECT * FROM seasons WHERE id = ?').get(req.params.id);
  if (!season) return res.status(404).json({ error: 'Season not found' });

  await db.transaction(async (tx) => {
    // Helper: fully delete one playoff bracket (series games, series, teams, bracket row)
    async function deletePlayoffBracket(playoffId) {
      const series = await tx.prepare('SELECT id FROM playoff_series WHERE playoff_id = ?').all(playoffId);
      for (const s of series) {
        const seriesGames = await tx.prepare('SELECT id FROM games WHERE playoff_series_id = ?').all(s.id);
        for (const sg of seriesGames) {
          await tx.prepare('DELETE FROM game_player_stats WHERE game_id = ?').run(sg.id);
        }
        await tx.prepare('DELETE FROM games WHERE playoff_series_id = ?').run(s.id);
      }
      await tx.prepare('DELETE FROM playoff_series WHERE playoff_id = ?').run(playoffId);
      await tx.prepare('DELETE FROM playoff_teams WHERE playoff_id = ?').run(playoffId);
      await tx.prepare('DELETE FROM playoffs WHERE id = ?').run(playoffId);
    }

    // Helper: fully delete a season row and its associated games/stats
    async function deleteSeasonData(seasonId) {
      await tx.prepare('DELETE FROM game_player_stats WHERE game_id IN (SELECT id FROM games WHERE season_id = ?)').run(seasonId);
      await tx.prepare('DELETE FROM games WHERE season_id = ?').run(seasonId);
      await tx.prepare('DELETE FROM season_player_stats WHERE season_id = ?').run(seasonId);
      await tx.prepare('DELETE FROM season_team_conf WHERE season_id = ?').run(seasonId);
      await tx.prepare('DELETE FROM season_cutoffs WHERE season_id = ?').run(seasonId);
      await tx.prepare('DELETE FROM season_rosters WHERE season_id = ?').run(seasonId);
      await tx.prepare('DELETE FROM settings WHERE key = ?').run(`roster_limit_season_${seasonId}`);
      await tx.prepare('DELETE FROM seasons WHERE id = ?').run(seasonId);
    }

    // If it's a playoff season, clean up associated playoff bracket data first
    if (season.is_playoff) {
      const playoffs = await tx.prepare('SELECT id FROM playoffs WHERE playoff_season_id = ?').all(req.params.id);
      for (const p of playoffs) {
        await deletePlayoffBracket(p.id);
      }
    }

    // If it's a regular season, also delete the linked playoff bracket (and its season)
    if (!season.is_playoff) {
      const linkedPlayoff = await tx.prepare('SELECT * FROM playoffs WHERE season_id = ?').get(req.params.id);
      if (linkedPlayoff) {
        await deletePlayoffBracket(linkedPlayoff.id);
        if (linkedPlayoff.playoff_season_id) {
          await deleteSeasonData(linkedPlayoff.playoff_season_id);
        }
      }
    }

    // Delete all game stats and games from this season
    await tx.prepare('DELETE FROM game_player_stats WHERE game_id IN (SELECT id FROM games WHERE season_id = ?)').run(req.params.id);
    await tx.prepare('DELETE FROM games WHERE season_id = ?').run(req.params.id);
    await tx.prepare('DELETE FROM season_player_stats WHERE season_id = ?').run(req.params.id);
    await tx.prepare('DELETE FROM season_team_conf WHERE season_id = ?').run(req.params.id);
    await tx.prepare('DELETE FROM season_cutoffs WHERE season_id = ?').run(req.params.id);
    await tx.prepare('DELETE FROM season_rosters WHERE season_id = ?').run(req.params.id);
    await tx.prepare('DELETE FROM settings WHERE key = ?').run(`roster_limit_season_${req.params.id}`);
    await tx.prepare('DELETE FROM seasons WHERE id = ?').run(req.params.id);
  });

  res.json({ deleted: true });
});

// POST /api/seasons/:id/reorder – move a regular season within the displayed league
app.post('/api/seasons/:id/reorder', requireOwner, async (req, res) => {
  const { direction, target_id, placement, league_type } = req.body;
  const id = Number(req.params.id);
  const targetId = Number(target_id);
  const byDirection = direction === 'up' || direction === 'down';
  const byTarget = Number.isSafeInteger(targetId) && targetId > 0 && (placement === 'before' || placement === 'after');
  if (!Number.isSafeInteger(id) || id <= 0 || byDirection === byTarget ||
      (league_type !== undefined && !['threes', 'sixes'].includes(league_type))) {
    return res.status(400).json({ error: 'Invalid season reorder request' });
  }
  try {
    let error = null;
    await db.transaction(async tx => {
      const all = await tx.prepare('SELECT id, sort_order, league_type, is_playoff FROM seasons ORDER BY sort_order ASC, id ASC FOR UPDATE').all();
      const season = all.find(s => s.id === id);
      if (!season) { error = { status: 404, message: 'Season not found' }; return; }
      if (season.is_playoff) { error = { status: 400, message: 'Move the parent regular season instead of its playoffs.' }; return; }
      const league = league_type || season.league_type || '';
      const visible = all.filter(s => !s.is_playoff && (!league || !s.league_type || s.league_type === league));
      const index = visible.findIndex(s => s.id === id);
      if (index < 0) { error = { status: 400, message: 'Season is not in the selected league' }; return; }
      let destination;
      if (byDirection) {
        destination = index + (direction === 'up' ? -1 : 1);
        if (destination < 0 || destination >= visible.length) return;
      } else {
        const targetIndex = visible.findIndex(s => s.id === targetId);
        if (targetIndex < 0) { error = { status: 400, message: 'Target season is not in the selected league' }; return; }
        if (id === targetId) return;
        destination = targetIndex + (placement === 'after' ? 1 : 0);
        if (index < destination) destination--;
      }
      if (destination === index) return;
      const reordered = visible.slice();
      reordered.splice(destination, 0, reordered.splice(index, 1)[0]);
      const orders = visible.map(s => s.sort_order);
      const needsNormalization = orders.some(v => v == null) || new Set(orders).size !== orders.length;
      if (needsNormalization) {
        // Preserve the full existing order while assigning unique slots to legacy ties.
        for (let i = 0; i < all.length; i++) {
          await tx.prepare('UPDATE seasons SET sort_order = ? WHERE id = ?').run(i + 1, all[i].id);
        }
        for (let i = 0; i < visible.length; i++) orders[i] = all.indexOf(visible[i]) + 1;
      }
      for (let i = 0; i < reordered.length; i++) {
        if (needsNormalization || reordered[i].sort_order !== orders[i]) {
          await tx.prepare('UPDATE seasons SET sort_order = ? WHERE id = ?').run(orders[i], reordered[i].id);
        }
      }
    });
    if (error) return res.status(error.status).json({ error: error.message });
    res.json({ ok: true });
  } catch (err) {
    console.error('[season reorder]', err);
    res.status(500).json({ error: 'Could not reorder seasons' });
  }
});

// ── Site Logo ──────────────────────────────────────────────────────────────

// GET /api/site-logo  – redirect to the current site logo file
// Optional query param: ?type=threes|sixes to get the league-specific logo
// Falls back to the main site logo if no league-specific one is set.
const siteLogoCache = new Map();
app.get('/api/site-logo', async (req, res) => {
  const lt = req.query.type; // 'threes', 'sixes', or undefined
  const cacheKey = lt === 'threes' || lt === 'sixes' ? lt : 'default';
  const cached = siteLogoCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return res.redirect(302, cached.url);
  }

  let url = null;
  if (lt === 'threes' || lt === 'sixes') {
    const key = `site_logo_url_${lt}`;
    const row = await db.prepare(`
      SELECT value FROM settings
      WHERE key IN (?, 'site_logo_url') AND value != ''
      ORDER BY CASE WHEN key = ? THEN 0 ELSE 1 END
      LIMIT 1
    `).get(key, key);
    url = row && row.value;
  } else {
    const row = await db.prepare("SELECT value FROM settings WHERE key = 'site_logo_url'").get();
    url = row && row.value;
  }
  url = url || '/logo.svg';
  siteLogoCache.set(cacheKey, { url, expiresAt: Date.now() + 5 * 60 * 1000 });
  res.redirect(302, url);
});

// POST /api/admin/site-logo  – upload a new site logo (owner only)
// Optional body field `league_type` = 'threes' | 'sixes' for per-league logos.
app.post('/api/admin/site-logo', requireOwner, logoUpload.single('logo'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No image file provided' });
  const ext = path.extname(req.file.originalname).toLowerCase();
  const unique = crypto.randomBytes(8).toString('hex');
  const filename = `logo-${Date.now()}-${unique}${ext}`;
  const newUrl = await uploadToStorage(req.file.buffer, filename, req.file.mimetype);
  const lt = (req.body.league_type || '').trim();
  const key = (lt === 'threes' || lt === 'sixes') ? `site_logo_url_${lt}` : 'site_logo_url';
  // Delete old custom logo synchronously before updating DB, so we don't
  // leave orphaned files if the DB write fails (and vice-versa).
  const row = await db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  if (row && row.value) {
    await deleteFromStorage(row.value);
  }
  await db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(key, newUrl);
  siteLogoCache.clear();
  res.json({ url: newUrl });
});

// ── Teams ──────────────────────────────────────────────────────────────────

app.get('/api/teams', async (_req, res) => {
  res.json(await db.prepare('SELECT * FROM teams ORDER BY name').all());
});

app.post('/api/teams', requireOwner, logoUpload.single('logo'), async (req, res) => {
  const body = req.body;
  const name = (body.name || '').trim();
  if (!name) return res.status(400).json({ error: 'name is required' });
  const conference = (body.conference || '').trim();
  const division = (body.division || '').trim();
  const ea_club_id = body.ea_club_id ? Number(body.ea_club_id) : null;
  let logo_url = body.logo_url || null;
  if (req.file) {
    const ext = path.extname(req.file.originalname).toLowerCase();
    const unique = crypto.randomBytes(8).toString('hex');
    const fname = `logo-${Date.now()}-${unique}${ext}`;
    logo_url = await uploadToStorage(req.file.buffer, fname, req.file.mimetype);
  }
  const color1 = (body.color1 || '').trim();
  const color2 = (body.color2 || '').trim();
  const league_type = (body.league_type || '').trim();
  const abbreviation = (body.abbreviation || '').trim().slice(0, 5);
  const result = await db.prepare(
    'INSERT INTO teams (name, conference, division, ea_club_id, logo_url, color1, color2, league_type, abbreviation) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
  ).run(name, conference, division, ea_club_id, logo_url, color1, color2, league_type, abbreviation);
  res.status(201).json({ id: result.lastInsertRowid, name, conference, division, ea_club_id, logo_url, color1, color2, league_type, abbreviation });
});

app.patch('/api/teams/:id', requireOwner, logoUpload.single('logo'), async (req, res) => {
  const team = await db.prepare('SELECT * FROM teams WHERE id = ?').get(req.params.id);
  if (!team) return res.status(404).json({ error: 'Team not found' });
  const body = req.body;
  const name = body.name !== undefined ? (body.name || '').trim() : team.name;
  const conference = body.conference !== undefined ? (body.conference || '').trim() : team.conference;
  const division = body.division !== undefined ? (body.division || '').trim() : team.division;
  const ea_club_id = body.ea_club_id !== undefined ? (body.ea_club_id ? Number(body.ea_club_id) : null) : team.ea_club_id;
  const color1 = body.color1 !== undefined ? (body.color1 || '').trim() : (team.color1 || '');
  const color2 = body.color2 !== undefined ? (body.color2 || '').trim() : (team.color2 || '');
  const league_type = body.league_type !== undefined ? (body.league_type || '').trim() : (team.league_type || '');
  const abbreviation = body.abbreviation !== undefined ? (body.abbreviation || '').trim().slice(0, 5) : (team.abbreviation || '');
  let logo_url = team.logo_url;
  if (req.file) {
    const ext = path.extname(req.file.originalname).toLowerCase();
    const unique = crypto.randomBytes(8).toString('hex');
    const fname = `logo-${Date.now()}-${unique}${ext}`;
    logo_url = await uploadToStorage(req.file.buffer, fname, req.file.mimetype);
    if (team.logo_url) await deleteFromStorage(team.logo_url);
  } else if (body.logo_url !== undefined) {
    logo_url = body.logo_url || null;
  }
  await db.prepare('UPDATE teams SET name=?, conference=?, division=?, ea_club_id=?, logo_url=?, color1=?, color2=?, league_type=?, abbreviation=? WHERE id=?')
    .run(name, conference, division, ea_club_id, logo_url, color1, color2, league_type, abbreviation, req.params.id);
  res.json({ updated: true });
});

app.delete('/api/teams/:id', requireOwner, async (req, res) => {
  const team = await db.prepare('SELECT * FROM teams WHERE id = ?').get(req.params.id);
  if (!team) return res.status(404).json({ error: 'Team not found' });
  if (team.logo_url) await deleteFromStorage(team.logo_url);
  await db.prepare('DELETE FROM team_staff WHERE team_id = ?').run(req.params.id);
  await db.prepare('DELETE FROM game_player_stats WHERE team_id = ?').run(req.params.id);
  await db.prepare('DELETE FROM players WHERE team_id = ?').run(req.params.id);
  await db.prepare('DELETE FROM games WHERE home_team_id = ? OR away_team_id = ?').run(req.params.id, req.params.id);
  await db.prepare('DELETE FROM teams WHERE id = ?').run(req.params.id);
  res.json({ deleted: true });
});

// POST /api/admin/merge-teams – merge source team into target team
// All references to the source team are updated to point to the target team.
// The source team is then deleted.
app.post('/api/admin/merge-teams', requireOwner, async (req, res) => {
  const { source_id, target_id } = req.body;
  if (!source_id || !target_id) return res.status(400).json({ error: 'source_id and target_id are required' });
  if (Number(source_id) === Number(target_id)) return res.status(400).json({ error: 'Source and target must be different teams' });

  const source = await db.prepare('SELECT * FROM teams WHERE id = ?').get(source_id);
  const target = await db.prepare('SELECT * FROM teams WHERE id = ?').get(target_id);
  if (!source) return res.status(404).json({ error: 'Source team not found' });
  if (!target) return res.status(404).json({ error: 'Target team not found' });

  await db.transaction(async (tx) => {
    // Update all game_player_stats from source to target
    await tx.prepare('UPDATE game_player_stats SET team_id = ? WHERE team_id = ?').run(target_id, source_id);

    // Update all season_player_stats from source to target
    await tx.prepare('UPDATE season_player_stats SET team_id = ? WHERE team_id = ?').run(target_id, source_id);

    // Update games: home_team_id and away_team_id
    await tx.prepare('UPDATE games SET home_team_id = ? WHERE home_team_id = ?').run(target_id, source_id);
    await tx.prepare('UPDATE games SET away_team_id = ? WHERE away_team_id = ?').run(target_id, source_id);

    // Update players: move roster entries (avoid duplicates – if player already exists on target, remove the source one)
    const sourcePlayers = await tx.prepare('SELECT * FROM players WHERE team_id = ?').all(source_id);
    const targetPlayers = await tx.prepare('SELECT id, name FROM players WHERE team_id = ?').all(target_id);
    const targetPlayerNames = new Set(targetPlayers.map(p => p.name));
    for (const sp of sourcePlayers) {
      if (targetPlayerNames.has(sp.name)) {
        // Player already on target team – remove the source player record
        await tx.prepare('DELETE FROM players WHERE id = ?').run(sp.id);
      } else {
        await tx.prepare('UPDATE players SET team_id = ? WHERE id = ?').run(target_id, sp.id);
      }
    }

    // Update playoff_teams
    await tx.prepare('UPDATE playoff_teams SET team_id = ? WHERE team_id = ?').run(target_id, source_id);

    // Update playoff_series
    await tx.prepare('UPDATE playoff_series SET high_seed_id = ? WHERE high_seed_id = ?').run(target_id, source_id);
    await tx.prepare('UPDATE playoff_series SET low_seed_id = ? WHERE low_seed_id = ?').run(target_id, source_id);
    await tx.prepare('UPDATE playoff_series SET winner_id = ? WHERE winner_id = ?').run(target_id, source_id);

    // Update signing_offers
    await tx.prepare('UPDATE signing_offers SET team_id = ? WHERE team_id = ?').run(target_id, source_id);

    // Update transactions
    await tx.prepare('UPDATE transactions SET team_id = ?, team_name = ? WHERE team_id = ?').run(target_id, target.name, source_id);

    // Move team_staff (skip duplicates)
    await tx.prepare('DELETE FROM team_staff WHERE team_id = ? AND user_id IN (SELECT user_id FROM team_staff WHERE team_id = ?)').run(source_id, target_id);
    await tx.prepare('UPDATE team_staff SET team_id = ? WHERE team_id = ?').run(target_id, source_id);

    // Delete the source team
    await tx.prepare('DELETE FROM teams WHERE id = ?').run(source_id);
  });

  if (source.logo_url) await deleteFromStorage(source.logo_url);
  res.json({ ok: true, merged: { source: source.name, target: target.name } });
});

// POST /api/admin/merge-players – merge source player name into target player name
// All game stats and historical stats referencing the source name are updated to the target name.
// GET /api/admin/player-names – unique player names from both players table and stat tables
app.get('/api/admin/player-names', requireAdmin, async (_req, res) => {
  const fromPlayers = (await db.prepare('SELECT DISTINCT name FROM players ORDER BY name').all()).map(r => r.name);
  const fromStats   = (await db.prepare('SELECT DISTINCT player_name AS name FROM game_player_stats ORDER BY player_name').all()).map(r => r.name);
  const fromHist    = (await db.prepare('SELECT DISTINCT player_name AS name FROM season_player_stats ORDER BY player_name').all()).map(r => r.name);
  const all = [...new Set([...fromPlayers, ...fromStats, ...fromHist].filter(name => typeof name === 'string' && name.trim()))]
    .sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
  res.json(all);
});

app.post('/api/admin/merge-similar-players', requireAdmin, async (req, res) => {
  const { source_name: sourceName, target_name: targetName, source_id: sourceId, target_id: targetId } = req.body;
  const validId = id => id == null || (Number.isSafeInteger(id) && id > 0);
  if (typeof sourceName !== 'string' || typeof targetName !== 'string' || !sourceName.trim() || !targetName.trim() ||
      sourceName !== sourceName.trim() || targetName !== targetName.trim() || !validId(sourceId) || !validId(targetId) ||
      (sourceName === targetName && (!sourceId || !targetId || sourceId === targetId))) {
    return res.status(400).json({ error: 'Select two different player records or names.' });
  }
  const conflict = message => { const error = new Error(message); error.status = 409; throw error; };
  try {
    await db.transaction(async tx => {
      const sourceRecords = await tx.prepare('SELECT * FROM players WHERE name = ? ORDER BY id FOR UPDATE').all(sourceName);
      const targetRecords = sourceName === targetName ? sourceRecords : await tx.prepare('SELECT * FROM players WHERE name = ? ORDER BY id FOR UPDATE').all(targetName);
      const source = sourceId ? sourceRecords.find(p => Number(p.id) === sourceId) : null;
      const target = targetId ? targetRecords.find(p => Number(p.id) === targetId) : null;
      if ((sourceId && !source) || (targetId && !target) || (!sourceId && sourceRecords.length) || (!targetId && targetRecords.length)) {
        conflict('The player list changed. Refresh and select the pair again.');
      }
      if (sourceName !== targetName && (sourceRecords.length > 1 || targetRecords.length > 1)) {
        conflict('More than one player record shares a name in this pair. Resolve those records first.');
      }
      if (!sourceId || !targetId) {
        for (const name of [!sourceId && sourceName, !targetId && targetName].filter(Boolean)) {
          const exists = await tx.prepare('SELECT player_name FROM game_player_stats WHERE player_name = ? UNION ALL SELECT player_name FROM season_player_stats WHERE player_name = ? LIMIT 1').get(name, name);
          if (!exists) conflict('A statistics name is no longer available. Refresh and try again.');
        }
      }
      if (source && target) {
        if (source.user_id && target.user_id && source.user_id !== target.user_id) conflict('These players have different linked accounts. Resolve the account conflict before merging.');
        if (source.is_rostered && target.is_rostered && source.team_id && target.team_id && source.team_id !== target.team_id &&
            req.body.accept_roster_conflict !== true) conflict('These players are rostered on different teams. Confirm that the kept player’s current team should be retained.');
        const conflictingRoster = await tx.prepare(`SELECT s.season_id FROM season_rosters s
          JOIN season_rosters t ON t.season_id = s.season_id AND t.player_id = ?
          WHERE s.player_id = ? AND ((s.team_id IS NOT NULL AND t.team_id IS NOT NULL AND s.team_id <> t.team_id)
            OR (s.role IS NOT NULL AND t.role IS NOT NULL AND s.role <> t.role)) LIMIT 1`).get(target.id, source.id);
        if (conflictingRoster) conflict(`The players have conflicting roster assignments in season ${conflictingRoster.season_id}. Resolve them before merging.`);
        await tx.prepare(`INSERT INTO season_rosters (season_id, player_id, team_id, role)
          SELECT season_id, ?, team_id, role FROM season_rosters WHERE player_id = ?
          ON CONFLICT (season_id, player_id) DO UPDATE SET
            team_id = COALESCE(season_rosters.team_id, EXCLUDED.team_id),
            role = COALESCE(season_rosters.role, EXCLUDED.role)`).run(target.id, source.id);
        await tx.prepare('DELETE FROM season_rosters WHERE player_id = ?').run(source.id);
        await tx.prepare('UPDATE players SET user_id = COALESCE(user_id, ?), position = COALESCE(position, ?), number = COALESCE(number, ?), discord = COALESCE(discord, ?), discord_id = COALESCE(discord_id, ?), team_id = CASE WHEN is_rostered = 0 AND ? = 1 THEN COALESCE(?, team_id) ELSE COALESCE(team_id, ?) END, is_rostered = CASE WHEN is_rostered = 1 OR ? = 1 THEN 1 ELSE 0 END WHERE id = ?')
          .run(source.user_id, source.position, source.number, source.discord, source.discord_id, source.is_rostered, source.team_id, source.team_id, source.is_rostered, target.id);
        await tx.prepare('DELETE FROM players WHERE id = ?').run(source.id);
      } else if (source && !target) {
        await tx.prepare('UPDATE players SET name = ? WHERE id = ?').run(targetName, source.id);
      }
      if (sourceName !== targetName) {
        const sourceUser = await tx.prepare('SELECT id FROM users WHERE username = ?').get(sourceName);
        const targetUser = await tx.prepare('SELECT id FROM users WHERE username = ?').get(targetName);
        if (sourceUser && targetUser && sourceUser.id !== targetUser.id) conflict('Both names have user accounts. Resolve the account conflict before merging.');
        if (sourceUser && !targetUser) await tx.prepare('UPDATE users SET username = ? WHERE id = ?').run(targetName, sourceUser.id);
        const duplicateAward = await tx.prepare('SELECT s.season_id FROM season_awards s JOIN season_awards t ON t.season_id = s.season_id AND t.award_key = s.award_key WHERE s.player_name = ? AND t.player_name = ? LIMIT 1').get(sourceName, targetName);
        if (duplicateAward) conflict(`Both names have the same award in season ${duplicateAward.season_id}. Resolve the duplicate award before merging.`);
        await tx.prepare(`WITH game_stats AS (UPDATE game_player_stats SET player_name = ? WHERE player_name = ? RETURNING 1),
          season_stats AS (UPDATE season_player_stats SET player_name = ? WHERE player_name = ? RETURNING 1),
          awards AS (UPDATE season_awards SET player_name = ? WHERE player_name = ? RETURNING 1),
          player_transactions AS (UPDATE transactions SET player_name = ? WHERE player_name = ? RETURNING 1)
          SELECT 1`).run(targetName, sourceName, targetName, sourceName, targetName, sourceName, targetName, sourceName);
      }
    });
    res.json({ ok: true });
  } catch (error) {
    if (error.status === 409) return res.status(409).json({ error: error.message });
    console.error('[admin] Failed to merge similar players:', error);
    res.status(500).json({ error: 'Could not merge players; no changes were saved.' });
  }
});

app.post('/api/admin/merge-players', requireAdmin, async (req, res) => {
  const { source_name, target_name } = req.body;
  if (!source_name || !target_name) return res.status(400).json({ error: 'source_name and target_name are required' });
  // Exact same string = reject; differing only in case is intentionally allowed so admins can normalise capitalisation
  if (source_name.trim() === target_name.trim()) {
    return res.status(400).json({ error: 'Source and target must be different players' });
  }

  const srcName = source_name.trim();
  const tgtName = target_name.trim();

  // Update all game_player_stats from source name to target name
  await db.prepare('UPDATE game_player_stats SET player_name = ? WHERE player_name = ?').run(tgtName, srcName);

  // Update all season_player_stats from source name to target name
  await db.prepare('UPDATE season_player_stats SET player_name = ? WHERE player_name = ?').run(tgtName, srcName);

  // Update player records: if target player already exists on same team, just remove the source
  const sourcePlayers = await db.prepare('SELECT * FROM players WHERE name = ?').all(srcName);
  const targetPlayers = await db.prepare('SELECT id, team_id, user_id FROM players WHERE name = ?').all(tgtName);
  const targetByTeam = new Map(targetPlayers.map(p => [p.team_id, p]));
  for (const sp of sourcePlayers) {
    const existingTarget = targetByTeam.get(sp.team_id);
    if (existingTarget) {
      // If source had user_id but target doesn't, transfer it
      if (sp.user_id && !existingTarget.user_id) {
        await db.prepare('UPDATE players SET user_id = ? WHERE id = ?').run(sp.user_id, existingTarget.id);
      }
      await db.prepare('DELETE FROM players WHERE id = ?').run(sp.id);
    } else {
      await db.prepare('UPDATE players SET name = ? WHERE id = ?').run(tgtName, sp.id);
    }
  }

  // Update username in users table if the source has a matching user account
  const sourceUser = await db.prepare('SELECT id FROM users WHERE username = ?').get(srcName);
  if (sourceUser) {
    const targetUser = await db.prepare('SELECT id FROM users WHERE username = ?').get(tgtName);
    if (!targetUser) {
      // Rename the user account
      await db.prepare('UPDATE users SET username = ? WHERE id = ?').run(tgtName, sourceUser.id);
    }
    // If both exist, the source user account remains (admin can clean up separately)
  }

  res.json({ ok: true, merged: { source: srcName, target: tgtName } });
});

// ── Team owner / GM management ─────────────────────────────────────────────

// Admin assigns team owner
app.post('/api/teams/:id/owner', requireOwner, async (req, res) => {
  const { user_id } = req.body;
  if (!user_id) return res.status(400).json({ error: 'user_id is required' });
  const team = await db.prepare('SELECT * FROM teams WHERE id = ?').get(req.params.id);
  if (!team) return res.status(404).json({ error: 'Team not found' });
  const user = await db.prepare('SELECT * FROM users WHERE id = ?').get(user_id);
  if (!user) return res.status(404).json({ error: 'User not found' });
  // Remove any existing owner for this team
  await db.prepare("DELETE FROM team_staff WHERE team_id = ? AND role = 'owner'").run(req.params.id);
  await db.prepare("INSERT INTO team_staff (team_id, user_id, role) VALUES (?, ?, 'owner') ON CONFLICT (team_id, user_id) DO UPDATE SET role = 'owner'").run(req.params.id, user_id);
  const existingPlayer = await db.prepare('SELECT id, team_id FROM players WHERE user_id = ?').get(user_id);
  if (existingPlayer) {
    if (String(existingPlayer.team_id) !== String(req.params.id)) {
      await db.prepare('UPDATE players SET team_id = ?, is_rostered = 1 WHERE id = ?').run(req.params.id, existingPlayer.id);
    }
  } else {
    await db.prepare('INSERT INTO players (name, user_id, team_id, is_rostered, position) VALUES (?, ?, ?, 1, ?)').run(user.username, user_id, req.params.id, user.position || null);
  }
  res.json({ ok: true });
});

// Admin removes team owner
app.delete('/api/teams/:id/owner', requireOwner, async (req, res) => {
  await db.prepare("DELETE FROM team_staff WHERE team_id = ? AND role = 'owner'").run(req.params.id);
  res.json({ ok: true });
});

// Owner adds a GM (max 2)
app.post('/api/teams/:id/gms', requireTeamRole(['owner']), async (req, res) => {
  const { user_id } = req.body;
  if (!user_id) return res.status(400).json({ error: 'user_id is required' });
  const user = await db.prepare('SELECT * FROM users WHERE id = ?').get(user_id);
  if (!user) return res.status(404).json({ error: 'User not found' });
  const gmCount = await db.prepare("SELECT COUNT(*) AS cnt FROM team_staff WHERE team_id = ? AND role = 'gm'").get(req.params.id).cnt;
  if (gmCount >= 2) return res.status(400).json({ error: 'Maximum 2 GMs allowed per team' });
  const already = await db.prepare('SELECT * FROM team_staff WHERE team_id = ? AND user_id = ?').get(req.params.id, user_id);
  if (already) return res.status(409).json({ error: 'User already has a role on this team' });
  await db.prepare("INSERT INTO team_staff (team_id, user_id, role) VALUES (?, ?, 'gm')").run(req.params.id, user_id);
  res.json({ ok: true });
});

// Owner removes a GM
app.delete('/api/teams/:id/gms/:userId', requireTeamRole(['owner']), async (req, res) => {
  await db.prepare("DELETE FROM team_staff WHERE team_id = ? AND user_id = ? AND role = 'gm'").run(req.params.id, req.params.userId);
  res.json({ ok: true });
});

// ── Team roster management ─────────────────────────────────────────────────

async function getActiveRosterSeason(league) {
  if (!['threes', 'sixes'].includes(league)) return null;
  return db.prepare('SELECT id, league_type FROM seasons WHERE is_active = 1 AND league_type = ? ORDER BY id DESC LIMIT 1').get(league);
}

async function getRosterLimit(seasonId, league) {
  const knownLeague = ['threes', 'sixes'].includes(league);
  if (!seasonId && !knownLeague) return null;
  const seasonKey = seasonId ? `roster_limit_season_${seasonId}` : '';
  const leagueKey = knownLeague ? `roster_limit_${league}` : '';
  const rows = await db.prepare('SELECT key, value FROM settings WHERE key IN (?, ?)').all(seasonKey, leagueKey);
  const saved = rows.find(row => row.key === seasonKey) || rows.find(row => row.key === leagueKey);
  if (!saved) return knownLeague ? (league === 'threes' ? 12 : 20) : null;
  const value = Number(saved.value);
  if (!Number.isInteger(value) || value < 1 || value > 999) throw new Error(`Invalid roster limit for ${seasonKey || leagueKey}`);
  return value;
}

app.get('/api/admin/roster-limits', requireOwner, async (req, res) => {
  const seasonId = Number(req.query.season_id);
  if (!Number.isSafeInteger(seasonId) || seasonId < 1) return res.status(400).json({ error: 'Select a season' });
  try {
    const season = await db.prepare('SELECT id, league_type FROM seasons WHERE id = ?').get(seasonId);
    if (!season) return res.status(404).json({ error: 'Season not found' });
    const limit = await getRosterLimit(season.id, season.league_type || req.query.league_type);
    if (limit === null) return res.status(400).json({ error: 'Select a 3’s or 6’s league to use a default limit' });
    res.json({ season_id: season.id, limit });
  }
  catch (err) {
    console.error('[roster limits] Failed to load:', err);
    res.status(500).json({ error: 'Could not load roster limits' });
  }
});

app.post('/api/admin/roster-limits', requireOwner, async (req, res) => {
  const { season_id: seasonId, limit } = req.body;
  if (!Number.isSafeInteger(seasonId) || seasonId < 1 || !Number.isInteger(limit) || limit < 1 || limit > 999) {
    return res.status(400).json({ error: 'Select a season and enter a whole-number limit from 1 to 999' });
  }
  try {
    const season = await db.prepare('SELECT id, league_type FROM seasons WHERE id = ?').get(seasonId);
    if (!season) return res.status(404).json({ error: 'Season not found' });
    await db.prepare(`INSERT INTO settings (key, value) VALUES (?, ?)
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`)
      .run(`roster_limit_season_${seasonId}`, String(limit));
    res.json({ season_id: seasonId, limit });
  } catch (err) {
    console.error('[roster limits] Failed to save:', err);
    res.status(500).json({ error: 'Could not save roster limits' });
  }
});

async function rosterMaxForTeam(teamId) {
  const team = await db.prepare('SELECT league_type FROM teams WHERE id = ?').get(teamId);
  if (!team) return 20;
  if (team.league_type === 'threes' || team.league_type === 'sixes') {
    const season = await getActiveRosterSeason(team.league_type);
    return getRosterLimit(season?.id, team.league_type);
  }
  return 999; // no limit for untyped teams
}

// GM or owner sends a signing offer (player must accept)
app.post('/api/teams/:id/roster/offer', requireTeamRole(['owner', 'gm']), async (req, res) => {
  const { user_id } = req.body;
  if (!user_id) return res.status(400).json({ error: 'user_id is required' });
  const user = await db.prepare('SELECT * FROM users WHERE id = ?').get(user_id);
  if (!user) return res.status(404).json({ error: 'User not found' });
  // Already on a roster?
  const onRoster = await db.prepare('SELECT * FROM players WHERE user_id = ? AND team_id IS NOT NULL AND is_rostered = 1').get(user_id);
  if (onRoster) return res.status(409).json({ error: 'Player is already on a roster' });
  // Already a pending offer from this team?
  const dupOffer = await db.prepare("SELECT id FROM signing_offers WHERE team_id = ? AND user_id = ? AND status = 'pending'").get(req.params.id, user_id);
  if (dupOffer) return res.status(409).json({ error: 'A pending offer already exists for this player' });
  // Roster limit check against current roster.
  const count = (await db.prepare('SELECT COUNT(*) AS cnt FROM players WHERE team_id = ? AND is_rostered = 1').get(req.params.id)).cnt;
  let max;
  try { max = await rosterMaxForTeam(req.params.id); }
  catch (err) {
    console.error('[roster limits] Failed to check offer:', err);
    return res.status(500).json({ error: 'Could not check roster limit' });
  }
  if (count >= max) return res.status(400).json({ error: `Roster is full (max ${max})` });
  await db.prepare("INSERT INTO signing_offers (team_id, user_id, offered_by, status) VALUES (?, ?, ?, 'pending')")
    .run(req.params.id, user_id, req.userId);
  res.status(201).json({ ok: true });
});

// Player fetches their pending offers
app.get('/api/players/offers', requirePlayer, async (req, res) => {
  const offers = await db.prepare(`
    SELECT so.id, so.status, so.created_at,
      t.id AS team_id, t.name AS team_name, t.logo_url AS team_logo,
      t.league_type, u.username AS offered_by_name
    FROM signing_offers so
    JOIN teams t ON so.team_id = t.id
    JOIN users u ON so.offered_by = u.id
    WHERE so.user_id = ? AND so.status = 'pending'
    ORDER BY so.created_at DESC
  `).all(req.userId);
  res.json(offers);
});

// Player accepts a signing offer
app.post('/api/players/offers/:id/accept', requirePlayer, async (req, res) => {
  const offer = await db.prepare("SELECT * FROM signing_offers WHERE id = ? AND user_id = ? AND status = 'pending'").get(req.params.id, req.userId);
  if (!offer) return res.status(404).json({ error: 'Offer not found' });
  // Re-check roster limit
  const count = (await db.prepare('SELECT COUNT(*) AS cnt FROM players WHERE team_id = ? AND is_rostered = 1').get(offer.team_id)).cnt;
  let max;
  try { max = await rosterMaxForTeam(offer.team_id); }
  catch (err) {
    console.error('[roster limits] Failed to check offer:', err);
    return res.status(500).json({ error: 'Could not check roster limit' });
  }
  if (count >= max) {
    await db.prepare("UPDATE signing_offers SET status = 'declined' WHERE id = ?").run(offer.id);
    return res.status(400).json({ error: 'Roster is now full; offer cancelled' });
  }
  await db.prepare("UPDATE signing_offers SET status = 'accepted' WHERE id = ?").run(offer.id);
  // Decline all other pending offers for this player
  await db.prepare("UPDATE signing_offers SET status = 'declined' WHERE user_id = ? AND status = 'pending' AND id != ?").run(req.userId, offer.id);
  // Sign the player
  let player = await db.prepare('SELECT * FROM players WHERE user_id = ?').get(req.userId);
  if (player) {
    await db.prepare('UPDATE players SET team_id = ?, is_rostered = 1 WHERE id = ?').run(offer.team_id, player.id);
  } else {
    const user = await db.prepare('SELECT * FROM users WHERE id = ?').get(req.userId);
    await db.prepare('INSERT INTO players (name, user_id, team_id, is_rostered, position) VALUES (?, ?, ?, 1, ?)').run(user.username, req.userId, offer.team_id, user.position);
  }
  const signingTeam = await db.prepare('SELECT name FROM teams WHERE id = ?').get(offer.team_id);
  const signingUser = await db.prepare('SELECT username FROM users WHERE id = ?').get(req.userId);
  if (signingTeam && signingUser) {
    await db.prepare("INSERT INTO transactions (type, player_name, team_id, team_name) VALUES ('signing', ?, ?, ?)").run(signingUser.username, offer.team_id, signingTeam.name);
  }
  res.json({ ok: true });
});

// Player declines a signing offer
app.post('/api/players/offers/:id/decline', requirePlayer, async (req, res) => {
  const offer = await db.prepare("SELECT * FROM signing_offers WHERE id = ? AND user_id = ? AND status = 'pending'").get(req.params.id, req.userId);
  if (!offer) return res.status(404).json({ error: 'Offer not found' });
  await db.prepare("UPDATE signing_offers SET status = 'declined' WHERE id = ?").run(offer.id);
  res.json({ ok: true });
});

// GM or owner releases a player from the roster
app.delete('/api/teams/:id/roster/:playerId', requireTeamRole(['owner', 'gm']), async (req, res) => {
  const player = await db.prepare('SELECT * FROM players WHERE id = ? AND team_id = ?').get(req.params.playerId, req.params.id);
  if (!player) return res.status(404).json({ error: 'Player not found on this team' });
  await db.prepare('UPDATE players SET team_id = NULL, is_rostered = 0 WHERE id = ?').run(req.params.playerId);
  const releaseTeam = await db.prepare('SELECT name FROM teams WHERE id = ?').get(req.params.id);
  if (releaseTeam) {
    await db.prepare("INSERT INTO transactions (type, player_name, team_id, team_name) VALUES ('release', ?, ?, ?)").run(player.name, Number(req.params.id), releaseTeam.name);
  }
  res.json({ ok: true });
});

// ── EA Helpers ─────────────────────────────────────────────────────────────

// Maps EA string position names + numeric codes to EHL abbreviations.
// For "defenseMen", posSorted "1" = RD and "2" = LD.
const EA_POSITIONS = {
  // Numeric codes (legacy / fallback)
  '0': 'G', '1': 'C', '2': 'LW', '3': 'RW', '4': 'LD', '5': 'RD',
  // String names sent by current EA API
  'goalie':     'G',
  'center':     'C',
  'leftWing':   'LW',
  'rightWing':  'RW',
  // defenseMen is resolved using posSorted below — no entry here
};

function mapResult(r) {
  if (r === '1' || r === 1) return 'W';
  if (r === '2' || r === 2) return 'L';
  return '?';
}

// Build reverse lookup: ehlColumn → [eaField1, eaField2, ...] (priority = insertion order)
// This lets mapEAPlayer look up by EHL column name while ea-stats-map.js stays keyed by EA field name.
const EA_REVERSE_MAP = {};
for (const [eaKey, ehlCol] of Object.entries(EA_STATS_MAP)) {
  if (!EA_REVERSE_MAP[ehlCol]) EA_REVERSE_MAP[ehlCol] = [];
  EA_REVERSE_MAP[ehlCol].push(eaKey);
}

// Returns the value of the first EA field that is present on the player object
// for the given EHL column name. Returns undefined if none found.
function eaField(p, ehlCol) {
  const candidates = EA_REVERSE_MAP[ehlCol];
  if (!candidates) return undefined;
  for (const k of candidates) {
    if (p[k] !== undefined) return p[k];
  }
  return undefined;
}

function mapEAPlayer(p) {
  const penaltyShots = eaPenaltyShotStats(p);
  const nameRaw   = eaField(p, 'playerName');
  const goals     = Number(eaField(p, 'goals'))        || 0;
  const assists   = Number(eaField(p, 'assists'))       || 0;
  const shots     = Number(eaField(p, 'shots'))         || 0;
  const passAtt   = Number(eaField(p, 'passAttempts'))  || 0;
  const passPctRaw = eaField(p, 'passPct');
  const passPct   = passPctRaw != null ? parseFloat(passPctRaw) : null;
  const passComp  = passPct !== null ? Math.round(passAtt * passPct / 100) : 0;

  // Resolve position: defenseMen needs posSorted to distinguish LD (2) from RD (1)
  const posRaw    = eaField(p, 'position');
  const posSorted = p.posSorted !== undefined ? String(p.posSorted) : null;
  let position;
  if (String(posRaw) === 'defenseMen') {
    if (posSorted === '2')      position = 'LD';
    else if (posSorted === '1') position = 'RD';
    else                        position = 'D';   // posSorted absent — generic defenseman
  } else {
    position = EA_POSITIONS[String(posRaw)] || String(posRaw || '');
  }

  return {
    name:             typeof nameRaw === 'string' ? nameRaw : (nameRaw ?? 'Unknown'),
    position,
    overallRating:    Number(eaField(p, 'overallRating'))    || 0,
    offensiveRating:  Number(eaField(p, 'offensiveRating'))  || 0,
    defensiveRating:  Number(eaField(p, 'defensiveRating'))  || 0,
    teamPlayRating:   Number(eaField(p, 'teamPlayRating'))   || 0,
    goals, assists,   points: goals + assists,
    shots,
    shotAttempts:     Number(eaField(p, 'shotAttempts'))     || 0,
    hits:             Number(eaField(p, 'hits'))           || 0,
    plusMinus:        Number(eaField(p, 'plusMinus'))      || 0,
    pim:              Number(eaField(p, 'pim'))            || 0,
    blockedShots:     Number(eaField(p, 'blockedShots'))   || 0,
    takeaways:        Number(eaField(p, 'takeaways'))      || 0,
    giveaways:        Number(eaField(p, 'giveaways'))      || 0,
    possessionSecs:   Number(eaField(p, 'possessionSecs')) || 0,
    passAttempts:     passAtt,
    passCompletions:  passComp,
    passPct,
    faceoffWins:      Number(eaField(p, 'faceoffWins'))    || 0,
    faceoffLosses:    Number(eaField(p, 'faceoffLosses'))  || 0,
    ppGoals:          Number(eaField(p, 'ppGoals'))        || 0,
    shGoals:          Number(eaField(p, 'shGoals'))        || 0,
    gwg:              Number(eaField(p, 'gwg'))            || 0,
    penaltiesDrawn:   Number(eaField(p, 'penaltiesDrawn')) || 0,
    deflections:      Number(eaField(p, 'deflections'))    || 0,
    interceptions:    Number(eaField(p, 'interceptions'))  || 0,
    hatTricks:        Number(eaField(p, 'hatTricks'))      || 0,
    saucerPasses:     Number(eaField(p, 'saucerPasses'))   || 0,
    pkClears:         Number(eaField(p, 'pkClears'))        || 0,
    toi:              Number(eaField(p, 'toi'))            || 0,
    // Goalie — W/L/OTW/OTL/SO are calculated from game outcome in saveList, not from EA
    saves:               Number(eaField(p, 'saves'))               || 0,
    savesPct:            eaField(p, 'savesPct') != null ? parseFloat(eaField(p, 'savesPct')) : null,
    goalsAgainst:        Number(eaField(p, 'goalsAgainst'))        || 0,
    shotsAgainst:        Number(eaField(p, 'shotsAgainst'))        || 0,
    penaltyShotAttempts: penaltyShots.attempts,
    penaltyShotGa:       penaltyShots.goalsAgainst,
    breakawayShots:      Number(eaField(p, 'breakawayShots'))      || 0,
    breakawaySaves:      Number(eaField(p, 'breakawaySaves'))      || 0,
    desperationSaves:    Number(eaField(p, 'desperationSaves'))    || 0,
    pokeCheckSaves:      Number(eaField(p, 'pokeCheckSaves'))      || 0,
  };
}

// ── Shared stat SQL fragments ──────────────────────────────────────────────

const ratingAggregate = isGoalie => {
  const rating = GameRating.sqlExpression('gps', isGoalie);
  return `ROUND(AVG(${rating}), 0) AS overall_rating, SUM(${rating}) AS overall_rating_sum, COUNT(${rating}) AS overall_rating_count`;
};

const SKATER_SELECT = `
  MAX(gps.player_name) AS name, MAX(gps.team_id) AS team_id, MAX(t.name) AS team_name, MAX(t.logo_url) AS team_logo,
  MAX(t.color1) AS team_color1, MAX(t.color2) AS team_color2, MAX(gps.position) AS position,
  COUNT(DISTINCT gps.game_id) AS gp,
  ${ratingAggregate(false)},
  ROUND(AVG(NULLIF(gps.offensive_rating,0)),0)  AS offensive_rating,
  ROUND(AVG(NULLIF(gps.defensive_rating,0)),0)  AS defensive_rating,
  ROUND(AVG(NULLIF(gps.team_play_rating,0)),0)  AS team_play_rating,
  SUM(gps.goals) AS goals, SUM(gps.assists) AS assists,
  SUM(gps.goals + gps.assists) AS points,
  SUM(gps.plus_minus) AS plus_minus,
  SUM(gps.shots) AS shots, SUM(gps.shot_attempts) AS shot_attempts, SUM(gps.hits) AS hits,
  SUM(gps.pim) AS pim, SUM(gps.pp_goals) AS pp_goals,
  SUM(gps.sh_goals) AS sh_goals, SUM(gps.gwg) AS gwg,
  SUM(gps.toi) AS toi,
  CASE WHEN COUNT(DISTINCT gps.game_id) > 0
    THEN ROUND(CAST(SUM(gps.possession_secs) AS NUMERIC)/COUNT(DISTINCT gps.game_id),0)
    ELSE 0 END AS apt,
  SUM(gps.penalties_drawn) AS penalties_drawn,
  SUM(gps.faceoff_wins) AS faceoff_wins,
  SUM(gps.faceoff_wins + gps.faceoff_losses) AS faceoff_total,
  SUM(gps.blocked_shots) AS blocked_shots,
  CASE WHEN SUM(gps.faceoff_wins + gps.faceoff_losses) > 0
    THEN ROUND(SUM(gps.faceoff_wins)*100.0/SUM(gps.faceoff_wins+gps.faceoff_losses),1)
    ELSE NULL END AS fow_pct,
  CASE WHEN SUM(gps.shots) > 0
    THEN ROUND(SUM(gps.goals)*100.0/SUM(gps.shots),1)
    ELSE NULL END AS shot_pct,
  SUM(gps.deflections) AS deflections,
  SUM(gps.interceptions) AS interceptions,
  SUM(gps.giveaways) AS giveaways,
  SUM(gps.takeaways) AS takeaways,
  SUM(gps.pass_attempts) AS pass_attempts,
  SUM(gps.pass_completions) AS pass_completions,
  CASE WHEN SUM(gps.pass_attempts) > 0
    THEN ROUND(SUM(gps.pass_completions)*100.0/SUM(gps.pass_attempts),1)
    ELSE NULL END AS pass_pct_calc,
  SUM(gps.hat_tricks) AS hat_tricks,
  SUM(gps.saucer_passes) AS saucer_passes,
  SUM(gps.pk_clears) AS pk_clears,
  SUM(CASE WHEN gps.team_id = ${gameWinnerSql('g')} THEN 1 ELSE 0 END) AS player_wins,
  SUM(CASE WHEN gps.team_id IN (g.home_team_id, g.away_team_id) AND gps.team_id <> ${gameWinnerSql('g')}
           AND (g.is_overtime IS NULL OR g.is_overtime = 0) THEN 1 ELSE 0 END) AS player_losses,
  SUM(CASE WHEN gps.team_id IN (g.home_team_id, g.away_team_id) AND gps.team_id <> ${gameWinnerSql('g')}
           AND g.is_overtime = 1 THEN 1 ELSE 0 END) AS player_otl,
  ROUND(CAST(SUM(CASE WHEN gps.team_id = g.home_team_id THEN g.home_score ELSE g.away_score END) AS NUMERIC) / NULLIF(COUNT(DISTINCT gps.game_id), 0), 2) AS goal_support`;

const GOALIE_SELECT = `
  MAX(gps.player_name) AS name, MAX(gps.team_id) AS team_id, MAX(t.name) AS team_name, MAX(t.logo_url) AS team_logo,
  MAX(t.color1) AS team_color1, MAX(t.color2) AS team_color2,
  COUNT(DISTINCT gps.game_id) AS gp,
  SUM(gps.goals) AS goals, SUM(gps.assists) AS assists,
  SUM(gps.shots_against) AS shots_against,
  SUM(gps.goals_against) AS goals_against,
  SUM(gps.saves) AS saves,
  CASE WHEN SUM(gps.shots_against) > 0
    THEN ROUND(CAST(SUM(gps.saves) AS NUMERIC)/SUM(gps.shots_against),3)
    ELSE NULL END AS save_pct,
  CASE WHEN SUM(gps.toi) > 0
    THEN ROUND(SUM(gps.goals_against)*3600.0/SUM(gps.toi),2)
    ELSE NULL END AS gaa,
  SUM(gps.toi) AS toi,
  SUM(gps.shutouts) AS shutouts,
  SUM(gps.penalty_shot_attempts) AS penalty_shot_attempts,
  SUM(gps.penalty_shot_ga) AS penalty_shot_ga,
  SUM(gps.breakaway_shots) AS breakaway_shots,
  SUM(gps.breakaway_saves) AS breakaway_saves,
  SUM(gps.desperation_saves) AS desperation_saves,
  SUM(gps.poke_check_saves) AS poke_check_saves,
  SUM(CASE WHEN gps.team_id = ${gameWinnerSql('g')} THEN 1 ELSE 0 END) AS goalie_wins,
  SUM(CASE WHEN gps.team_id IN (g.home_team_id, g.away_team_id) AND gps.team_id <> ${gameWinnerSql('g')}
               AND (g.is_overtime IS NULL OR g.is_overtime = 0) THEN 1 ELSE 0 END) AS goalie_losses,
  0 AS goalie_otw,
  SUM(CASE WHEN gps.team_id IN (g.home_team_id, g.away_team_id) AND gps.team_id <> ${gameWinnerSql('g')}
               AND g.is_overtime = 1 THEN 1 ELSE 0 END) AS goalie_otl,
  CASE WHEN COUNT(DISTINCT gps.game_id) > 0
    THEN ROUND(CAST(SUM(gps.shots_against) AS NUMERIC)/COUNT(DISTINCT gps.game_id),1)
    ELSE NULL END AS shots_per_game,
  ${ratingAggregate(true)},
  ROUND(AVG(NULLIF(gps.offensive_rating,0)),0)  AS offensive_rating,
  ROUND(AVG(NULLIF(gps.defensive_rating,0)),0)  AS defensive_rating,
  ROUND(AVG(NULLIF(gps.team_play_rating,0)),0)  AS team_play_rating,
  ROUND(CAST(SUM(CASE WHEN gps.team_id = g.home_team_id THEN g.home_score ELSE g.away_score END) AS NUMERIC) / NULLIF(COUNT(DISTINCT gps.game_id), 0), 2) AS goal_support`;

app.get('/api/teams/:id/stats', async (req, res) => {
  const team = await db.prepare('SELECT * FROM teams WHERE id = ?').get(req.params.id);
  if (!team) return res.status(404).json({ error: 'Team not found' });

  const seasonId = req.query.season_id ? Number(req.query.season_id) : null;
  const filterType = !seasonId && req.query.filter_type ? req.query.filter_type : null; // 'regular' | 'playoff'
  const leagueType = ['threes', 'sixes'].includes(req.query.league_type) ? req.query.league_type : null;
  const rosterSeasonPromise = seasonId
    ? db.prepare('SELECT id, league_type FROM seasons WHERE id = ?').get(seasonId)
    : getActiveRosterSeason(leagueType || team.league_type);

  let sf, params, rp;
  if (seasonId) {
    sf = 'AND g.season_id = ?';
    params = [req.params.id, seasonId];
    rp = [req.params.id, req.params.id, seasonId];
  } else if (filterType === 'regular') {
    sf = "AND g.season_id IN (SELECT id FROM seasons WHERE is_playoff = 0)";
    params = [req.params.id];
    rp = [req.params.id, req.params.id];
  } else if (filterType === 'playoff') {
    sf = "AND g.season_id IN (SELECT id FROM seasons WHERE is_playoff = 1)";
    params = [req.params.id];
    rp = [req.params.id, req.params.id];
  } else {
    sf = '';
    params = [req.params.id];
    rp = [req.params.id, req.params.id];
  }
  if (leagueType && !seasonId) {
    sf += ' AND g.season_id IN (SELECT id FROM seasons WHERE league_type = ?)';
    params.push(leagueType);
    rp.push(leagueType);
  }

  // Fetch rostered players – only players officially assigned to the team's roster
  let rosterPromise;
  if (seasonId) {
    rosterPromise = db.prepare(`
      SELECT p.id, p.name, p.position, p.number, p.user_id, sr.role, u.platform
      FROM season_rosters sr
      JOIN players p ON p.id = sr.player_id
      LEFT JOIN users u ON p.user_id = u.id
      WHERE sr.team_id = ? AND sr.season_id = ?
      ORDER BY p.name
    `).all(req.params.id, seasonId);
  } else {
    // If no season specified, try the active season first, or fallback to current team_id on players.
    rosterPromise = (async () => {
      const activeSeason = await rosterSeasonPromise;
      if (activeSeason) {
        const activeRoster = await db.prepare(`
          SELECT p.id, p.name, p.position, p.number, p.user_id, sr.role, u.platform
          FROM season_rosters sr
          JOIN players p ON p.id = sr.player_id
          LEFT JOIN users u ON p.user_id = u.id
          WHERE sr.team_id = ? AND sr.season_id = ?
          ORDER BY p.name
        `).all(req.params.id, activeSeason.id);
        if (activeRoster.length > 0) return activeRoster;
      }
      if (leagueType && team.league_type && team.league_type !== leagueType) return [];
      return db.prepare(`
        SELECT p.id, p.name, p.position, p.number, p.user_id, u.platform
        FROM players p
        LEFT JOIN users u ON p.user_id = u.id
        WHERE p.team_id = ? AND p.is_rostered = 1
        ORDER BY p.name
      `).all(req.params.id);
    })();
  }

  let staffPromise;
  if (seasonId) {
    staffPromise = (async () => {
      const seasonStaff = await db.prepare(`
        SELECT
          sr.role,
          p.user_id,
          p.name AS username,
          COALESCE(u.platform, 'xbox') AS platform
        FROM season_rosters sr
        JOIN players p ON p.id = sr.player_id
        LEFT JOIN users u ON p.user_id = u.id
        WHERE sr.team_id = ? AND sr.season_id = ? AND sr.role IN ('owner', 'gm', 'captain')
        ORDER BY
          CASE sr.role WHEN 'owner' THEN 0 WHEN 'gm' THEN 1 ELSE 2 END,
          p.name
      `).all(req.params.id, seasonId);
      if (seasonStaff.length > 0) return seasonStaff;
      if (leagueType && team.league_type && team.league_type !== leagueType) return [];
      return db.prepare(`
        SELECT
          ts.role,
          ts.user_id,
          COALESCE(u.username, p.name, ts.user_id::text) AS username,
          COALESCE(u.platform, 'xbox') AS platform
        FROM team_staff ts
        LEFT JOIN users u ON ts.user_id = u.id
        LEFT JOIN players p ON p.user_id = ts.user_id AND p.team_id = ts.team_id
        WHERE ts.team_id = ?
        ORDER BY
          CASE ts.role WHEN 'owner' THEN 0 WHEN 'gm' THEN 1 ELSE 2 END,
          COALESCE(u.username, p.name, ts.user_id::text)
      `).all(req.params.id);
    })();
  } else {
    staffPromise = (async () => {
      const activeSeason = await rosterSeasonPromise;
      if (activeSeason) {
        const activeStaff = await db.prepare(`
          SELECT
            sr.role,
            p.user_id,
            p.name AS username,
            COALESCE(u.platform, 'xbox') AS platform
          FROM season_rosters sr
          JOIN players p ON p.id = sr.player_id
          LEFT JOIN users u ON p.user_id = u.id
          WHERE sr.team_id = ? AND sr.season_id = ? AND sr.role IN ('owner', 'gm', 'captain')
          ORDER BY
            CASE sr.role WHEN 'owner' THEN 0 WHEN 'gm' THEN 1 ELSE 2 END,
            p.name
        `).all(req.params.id, activeSeason.id);
        if (activeStaff.length > 0) return activeStaff;
      }
      const latestStaff = await db.prepare(`
        SELECT
          sr.role,
          p.user_id,
          p.name AS username,
          COALESCE(u.platform, 'xbox') AS platform
        FROM season_rosters sr
        JOIN players p ON p.id = sr.player_id
        LEFT JOIN users u ON p.user_id = u.id
        WHERE sr.team_id = ? AND sr.role IN ('owner', 'gm', 'captain')
          ${leagueType ? 'AND sr.season_id IN (SELECT id FROM seasons WHERE league_type = ?)' : ''}
        ORDER BY sr.season_id DESC,
          CASE sr.role WHEN 'owner' THEN 0 WHEN 'gm' THEN 1 ELSE 2 END,
          p.name
      `).all(...(leagueType ? [req.params.id, leagueType] : [req.params.id]));
      if (latestStaff.length > 0) return latestStaff;

      if (leagueType && team.league_type && team.league_type !== leagueType) return [];
      return db.prepare(`
        SELECT
          ts.role,
          ts.user_id,
          COALESCE(u.username, p.name, ts.user_id::text) AS username,
          COALESCE(u.platform, 'xbox') AS platform
        FROM team_staff ts
        LEFT JOIN users u ON ts.user_id = u.id
        LEFT JOIN players p ON p.user_id = ts.user_id AND p.team_id = ts.team_id
        WHERE ts.team_id = ?
        ORDER BY
          CASE ts.role WHEN 'owner' THEN 0 WHEN 'gm' THEN 1 ELSE 2 END,
          COALESCE(u.username, p.name, ts.user_id::text)
      `).all(req.params.id);
    })();
  }

  const [roster, skaterStats, goalieStats, recentGames, staff, record, transactions, upcoming, rosterLimitResult] = await Promise.all([
    rosterPromise,
    db.prepare(`
      SELECT ${SKATER_SELECT}
      FROM game_player_stats gps JOIN teams t ON gps.team_id = t.id JOIN games g ON gps.game_id = g.id
      WHERE gps.team_id = ? AND gps.position != 'G' AND g.status IN ('complete','forfeit') ${sf}
      GROUP BY gps.player_name ORDER BY points DESC, goals DESC
    `).all(...params),
    db.prepare(`
      SELECT ${GOALIE_SELECT}
      FROM game_player_stats gps JOIN teams t ON gps.team_id = t.id JOIN games g ON gps.game_id = g.id
      WHERE gps.team_id = ? AND gps.position = 'G' AND g.status IN ('complete','forfeit') ${sf}
      GROUP BY gps.player_name ORDER BY save_pct DESC
    `).all(...params),
    db.prepare(`
      SELECT g.id, g.date, g.home_score, g.away_score, g.status, g.is_overtime, g.is_forfeit, g.forfeit_winner, g.season_id,
        ht.id AS home_team_id, ht.name AS home_team_name, ht.logo_url AS home_logo,
        at.id AS away_team_id, at.name AS away_team_name, at.logo_url AS away_logo
      FROM games g JOIN teams ht ON g.home_team_id = ht.id JOIN teams at ON g.away_team_id = at.id
      WHERE (g.home_team_id = ? OR g.away_team_id = ?) AND g.status IN ('complete','forfeit') ${sf}
      ORDER BY g.date DESC LIMIT 10
    `).all(...rp),
    staffPromise,
    db.prepare(`
      SELECT
        SUM(CASE WHEN ${gameWinnerSql()} = @id THEN 1 ELSE 0 END) AS wins,
        SUM(CASE WHEN ${gameWinnerSql()} <> @id AND is_overtime=0 THEN 1 ELSE 0 END) AS losses,
        SUM(CASE WHEN ${gameWinnerSql()} <> @id AND is_overtime=1 THEN 1 ELSE 0 END) AS otl
      FROM games
      WHERE (home_team_id=@id OR away_team_id=@id) AND status IN ('complete','forfeit')
      ${seasonId ? 'AND season_id=@sid' : filterType === 'regular' ? "AND season_id IN (SELECT id FROM seasons WHERE is_playoff = 0)" : filterType === 'playoff' ? "AND season_id IN (SELECT id FROM seasons WHERE is_playoff = 1)" : ''}
      ${leagueType && !seasonId ? 'AND season_id IN (SELECT id FROM seasons WHERE league_type = @lt)' : ''}
    `).get({ id: req.params.id, ...(seasonId ? { sid: seasonId } : {}), ...(leagueType && !seasonId ? { lt: leagueType } : {}) }),
    db.prepare(`
      SELECT so.id, so.created_at, u.username AS player_name,
        ft.id AS from_team_id, ft.name AS from_team_name, ft.logo_url AS from_team_logo,
        t.id AS to_team_id, t.name AS to_team_name, t.logo_url AS to_team_logo
      FROM signing_offers so
      JOIN users u ON so.user_id = u.id
      JOIN teams t ON so.team_id = t.id
      LEFT JOIN players p ON p.user_id = so.user_id AND p.is_rostered = 1 AND p.team_id != so.team_id
      LEFT JOIN teams ft ON ft.id = p.team_id
      WHERE so.team_id = ? AND so.status = 'accepted'
      ORDER BY so.created_at DESC LIMIT 10
    `).all(req.params.id),
    db.prepare(`
      SELECT g.id, g.date,
        ht.id AS home_team_id, ht.name AS home_team_name, ht.logo_url AS home_logo,
        at.id AS away_team_id, at.name AS away_team_name, at.logo_url AS away_logo
      FROM games g
      JOIN teams ht ON g.home_team_id = ht.id
      JOIN teams at ON g.away_team_id = at.id
      WHERE (g.home_team_id = ? OR g.away_team_id = ?) AND g.status = 'scheduled'
      ${seasonId ? 'AND g.season_id = ?' : leagueType ? 'AND g.season_id IN (SELECT id FROM seasons WHERE league_type = ?)' : ''}
      ORDER BY g.date ASC LIMIT 5
    `).all(...[req.params.id, req.params.id, ...(seasonId ? [seasonId] : leagueType ? [leagueType] : [])]),
    rosterSeasonPromise.then(season => getRosterLimit(season?.id, season ? (season.league_type || leagueType || team.league_type) : (!seasonId ? (leagueType || team.league_type) : null)))
    .then(limit => ({ limit })).catch(err => {
      console.error('[roster limits] Failed to load team limits:', err);
      return null;
    }),
  ]);

  if (!rosterLimitResult) return res.status(500).json({ error: 'Could not load roster limits' });
  res.json({ team, roster, skaterStats, goalieStats, recentGames, staff, record, transactions, upcoming, rosterLimit: rosterLimitResult.limit });
});

// GET /api/teams/:id/seasons – all seasons a team has played at least one game in
app.get('/api/teams/:id/seasons', async (req, res) => {
  const team = await db.prepare('SELECT id FROM teams WHERE id = ?').get(req.params.id);
  if (!team) return res.status(404).json({ error: 'Team not found' });
  const seasons = await db.prepare(`
    SELECT DISTINCT s.id, s.name, s.is_active, s.is_playoff, s.sort_order, s.league_type
    FROM seasons s
    WHERE s.id IN (
      SELECT season_id FROM games WHERE home_team_id = ? OR away_team_id = ?
      UNION SELECT season_id FROM season_team_conf WHERE team_id = ?
      UNION SELECT season_id FROM season_rosters WHERE team_id = ?
      UNION SELECT season_id FROM season_player_stats WHERE team_id = ?
      UNION SELECT season_id FROM season_award_teams WHERE team_id = ?
    )
    ORDER BY s.sort_order ASC, s.id ASC
  `).all(req.params.id, req.params.id, req.params.id, req.params.id, req.params.id, req.params.id);
  res.json(seasons);
});

// ── Team records ────────────────────────────────────────────────────────────

app.get('/api/teams/:id/records', async (req, res) => {
  const id = req.params.id;
  const leagueType = ['threes', 'sixes'].includes(req.query.league_type) ? req.query.league_type : null;
  const team = await db.prepare('SELECT id FROM teams WHERE id = ?').get(id);
  if (!team) return res.status(404).json({ error: 'Team not found' });

  const minGPRow = await db.prepare("SELECT value FROM settings WHERE key = 'goalie_season_min_gp'").get();
  const goalieSeasonMinGP = minGPRow ? (parseInt(minGPRow.value, 10) || 16) : 16;

  async function careerRecord(col, agg, pos, orderDir) {
    const where = pos === 'G' ? "gps.position = 'G'" : "gps.position != 'G'";
    return await db.prepare(`
      SELECT gps.player_name AS name,
        ${agg} AS value,
        COUNT(DISTINCT gps.game_id) AS gp
      FROM game_player_stats gps
      JOIN games g ON gps.game_id = g.id
      WHERE gps.team_id = ? AND ${where} AND g.status IN ('complete','forfeit')
        ${leagueType ? 'AND g.season_id IN (SELECT id FROM seasons WHERE league_type = ?)' : ''}
      GROUP BY gps.player_name
      ORDER BY value ${orderDir}, gp DESC LIMIT 1
    `).get(...(leagueType ? [id, leagueType] : [id]));
  }

  async function singleSeasonRecord(col, agg, pos, orderDir, minGP) {
    const where = pos === 'G' ? "gps.position = 'G'" : "gps.position != 'G'";
    const having = minGP ? 'HAVING COUNT(DISTINCT gps.game_id) >= ?' : '';
    const params = [id, ...(leagueType ? [leagueType] : []), ...(minGP ? [parseInt(minGP, 10)] : [])];
    return await db.prepare(`
      SELECT gps.player_name AS name,
        g.season_id, MAX(COALESCE(s.name, 'No Season')) AS season_name,
        ${agg} AS value,
        COUNT(DISTINCT gps.game_id) AS gp
      FROM game_player_stats gps
      JOIN games g ON gps.game_id = g.id
      LEFT JOIN seasons s ON g.season_id = s.id
      WHERE gps.team_id = ? AND ${where} AND g.status IN ('complete','forfeit')
        ${leagueType ? 'AND s.league_type = ?' : ''}
      GROUP BY gps.player_name, g.season_id ${having}
      ORDER BY value ${orderDir}, gp DESC LIMIT 1
    `).get(...params);
  }

  const [
    careerPts, careerGoals, careerPlusMinus, careerSavePct, careerGaa, careerGoalieWins,
    singlePts, singleGoals, singlePlusMinus, singleSavePct, singleGaa, singleGoalieWins,
  ] = await Promise.all([
    careerRecord('points',      "SUM(gps.goals + gps.assists)", 'S', 'DESC'),
    careerRecord('goals',       "SUM(gps.goals)",               'S', 'DESC'),
    careerRecord('plus_minus',  "SUM(gps.plus_minus)",          'S', 'DESC'),
    careerRecord('save_pct',    "CASE WHEN SUM(gps.shots_against)>0 THEN ROUND(CAST(SUM(gps.saves) AS NUMERIC)/SUM(gps.shots_against),3) ELSE NULL END", 'G', 'DESC'),
    careerRecord('gaa',         "CASE WHEN SUM(gps.toi)>0 THEN ROUND(SUM(gps.goals_against)*3600.0/SUM(gps.toi),2) ELSE NULL END",                    'G', 'ASC'),
    careerRecord('goalie_wins', "SUM(gps.goalie_wins)",          'G', 'DESC'),
    singleSeasonRecord('points',      "SUM(gps.goals + gps.assists)", 'S', 'DESC'),
    singleSeasonRecord('goals',       "SUM(gps.goals)",               'S', 'DESC'),
    singleSeasonRecord('plus_minus',  "SUM(gps.plus_minus)",          'S', 'DESC'),
    singleSeasonRecord('save_pct',    "CASE WHEN SUM(gps.shots_against)>0 THEN ROUND(CAST(SUM(gps.saves) AS NUMERIC)/SUM(gps.shots_against),3) ELSE NULL END", 'G', 'DESC', goalieSeasonMinGP),
    singleSeasonRecord('gaa',         "CASE WHEN SUM(gps.toi)>0 THEN ROUND(SUM(gps.goals_against)*3600.0/SUM(gps.toi),2) ELSE NULL END",                    'G', 'ASC',  goalieSeasonMinGP),
    singleSeasonRecord('goalie_wins', "SUM(gps.goalie_wins)",          'G', 'DESC'),
  ]);

  const career = {
    pts: careerPts,
    goals: careerGoals,
    plus_minus: careerPlusMinus,
    save_pct: careerSavePct,
    gaa: careerGaa,
    goalie_wins: careerGoalieWins,
  };
  const single = {
    pts: singlePts,
    goals: singleGoals,
    plus_minus: singlePlusMinus,
    save_pct: singleSavePct,
    gaa: singleGaa,
    goalie_wins: singleGoalieWins,
  };

  res.json({ career, single });
});

// ── Team awards ────────────────────────────────────────────────────────────
// GET /api/teams/:id/awards – all player awards + team awards for this team
app.get('/api/teams/:id/awards', async (req, res) => {
  const team = await db.prepare('SELECT id, name FROM teams WHERE id = ?').get(req.params.id);
  if (!team) return res.status(404).json({ error: 'Team not found' });

  // Player awards: season_awards rows where the player's name appears on this
  // team's roster in that season (via season_rosters).
  const playerAwards = await db.prepare(
    `SELECT sa.season_id, sa.award_key, sa.player_name, ${teamAwardNotesSql()},` +
    ' ad.name AS award_name, ad.image_url AS award_image_url, ad.is_auto,' +
    ' s.name AS season_name, s.league_type, s.sort_order' +
    ' FROM season_awards sa' +
    ' JOIN award_defs ad ON sa.award_key = ad.key' +
    ' JOIN seasons s ON sa.season_id = s.id' +
    ' LEFT JOIN season_award_teams sat ON sat.season_id = sa.season_id AND sat.award_key = sa.award_key' +
    ' WHERE sa.player_name IN (' +
    '   SELECT p.name FROM players p' +
    '   JOIN season_rosters sr ON sr.player_id = p.id' +
    '   WHERE sr.team_id = ? AND sr.season_id = sa.season_id' +
    ' )' +
    ' ORDER BY s.sort_order, ad.sort_order, sa.player_name'
  ).all(team.id);

  // Team awards: season_award_teams rows for this team (champion / presidents).
  const teamAwards = await db.prepare(
    'SELECT sat.season_id, sat.award_key, sat.notes,' +
    ' ad.name AS award_name, ad.image_url AS award_image_url,' +
    ' s.name AS season_name, s.league_type, s.sort_order' +
    ' FROM season_award_teams sat' +
    ' JOIN award_defs ad ON sat.award_key = ad.key' +
    ' JOIN seasons s ON sat.season_id = s.id' +
    ' WHERE sat.team_id = ?' +
    ' ORDER BY s.sort_order, ad.sort_order'
  ).all(team.id);

  res.json({ playerAwards, teamAwards });
});

// ── League-wide records ────────────────────────────────────────────────────

app.get('/api/records', async (req, res) => {
  const lt = req.query.league_type || null; // 'threes' | 'sixes' | null for both
  const st = req.query.season_type || null; // 'regular' | 'playoffs' | null for both
  const ltFilter = lt ? 'AND COALESCE(s.league_type,\'\') = ?' : '';
  const stFilter = st === 'playoffs' ? 'AND g.playoff_series_id IS NOT NULL'
                 : st === 'regular'  ? 'AND g.playoff_series_id IS NULL'
                 : '';
  const p1 = lt ? [lt] : [];

  const minGPRow = await db.prepare("SELECT value FROM settings WHERE key = 'goalie_season_min_gp'").get();
  const goalieSeasonMinGP = minGPRow ? (parseInt(minGPRow.value, 10) || 16) : 16;

  // Returns array of all players tied for the top value (handles ties)
  async function leagueCareerRecord(agg, pos, orderDir) {
    const where = pos === 'G' ? "gps.position = 'G'" : "gps.position != 'G'";
    return await db.prepare(`
      WITH agg_vals AS (
        SELECT gps.player_name AS name, MAX(t.name) AS team_name,
          ${agg} AS value,
          COUNT(DISTINCT gps.game_id) AS gp
        FROM game_player_stats gps
        JOIN games g ON gps.game_id = g.id
        JOIN teams t ON gps.team_id = t.id
        LEFT JOIN seasons s ON g.season_id = s.id
        WHERE ${where} AND g.status IN ('complete','forfeit') ${ltFilter} ${stFilter}
        GROUP BY gps.player_name
      ),
      top_val AS (SELECT value FROM agg_vals ORDER BY value ${orderDir} LIMIT 1)
      SELECT av.* FROM agg_vals av WHERE av.value = (SELECT value FROM top_val)
      ORDER BY av.gp DESC
    `).all(...p1);
  }

  async function leagueSeasonRecord(agg, pos, orderDir, minGP) {
    const where = pos === 'G' ? "gps.position = 'G'" : "gps.position != 'G'";
    const having = minGP ? 'HAVING COUNT(DISTINCT gps.game_id) >= ?' : '';
    const params = minGP ? [...p1, minGP] : p1;
    return await db.prepare(`
      WITH agg_vals AS (
        SELECT gps.player_name AS name, MAX(t.name) AS team_name,
          g.season_id, MAX(COALESCE(s.name,'No Season')) AS season_name,
          ${agg} AS value,
          COUNT(DISTINCT gps.game_id) AS gp
        FROM game_player_stats gps
        JOIN games g ON gps.game_id = g.id
        JOIN teams t ON gps.team_id = t.id
        LEFT JOIN seasons s ON g.season_id = s.id
        WHERE ${where} AND g.status IN ('complete','forfeit') ${ltFilter} ${stFilter}
        GROUP BY gps.player_name, g.season_id
        ${having}
      ),
      top_val AS (SELECT value FROM agg_vals ORDER BY value ${orderDir} LIMIT 1)
      SELECT av.* FROM agg_vals av WHERE av.value = (SELECT value FROM top_val)
      ORDER BY av.gp DESC
    `).all(...params);
  }

  async function leagueSingleGameRecord(col, pos, orderDir) {
    const where = pos === 'G' ? "gps.position = 'G'" : "gps.position != 'G'";
    return await db.prepare(`
      WITH game_vals AS (
        SELECT gps.player_name AS name, t.name AS team_name,
          g.id AS game_id, g.date,
          ht.name AS home_team, at2.name AS away_team,
          gps.${col} AS value
        FROM game_player_stats gps
        JOIN games g ON gps.game_id = g.id
        JOIN teams t ON gps.team_id = t.id
        JOIN teams ht ON g.home_team_id = ht.id
        JOIN teams at2 ON g.away_team_id = at2.id
        LEFT JOIN seasons s ON g.season_id = s.id
        WHERE ${where} AND g.status IN ('complete','forfeit') ${ltFilter} ${stFilter}
      ),
      top_val AS (SELECT value FROM game_vals ORDER BY value ${orderDir} LIMIT 1)
      SELECT gv.* FROM game_vals gv WHERE gv.value = (SELECT value FROM top_val)
      ORDER BY gv.date DESC
    `).all(...p1);
  }

  const careerDefinitions = [
    ['gp', "COUNT(DISTINCT gps.game_id)", 'S', 'DESC'],
    ['pts', "SUM(gps.goals+gps.assists)", 'S', 'DESC'],
    ['goals', "SUM(gps.goals)", 'S', 'DESC'],
    ['assists', "SUM(gps.assists)", 'S', 'DESC'],
    ['plus_minus', "SUM(gps.plus_minus)", 'S', 'DESC'],
    ['hits', "SUM(gps.hits)", 'S', 'DESC'],
    ['shots', "SUM(gps.shots)", 'S', 'DESC'],
    ['shot_attempts', "SUM(gps.shot_attempts)", 'S', 'DESC'],
    ['blocked_shots', "SUM(gps.blocked_shots)", 'S', 'DESC'],
    ['pim', "SUM(gps.pim)", 'S', 'DESC'],
    ['pp_goals', "SUM(gps.pp_goals)", 'S', 'DESC'],
    ['sh_goals', "SUM(gps.sh_goals)", 'S', 'DESC'],
    ['gwg', "SUM(gps.gwg)", 'S', 'DESC'],
    ['hat_tricks', "SUM(gps.hat_tricks)", 'S', 'DESC'],
    ['faceoff_wins', "SUM(gps.faceoff_wins)", 'S', 'DESC'],
    ['deflections', "SUM(gps.deflections)", 'S', 'DESC'],
    ['interceptions', "SUM(gps.interceptions)", 'S', 'DESC'],
    ['takeaways', "SUM(gps.takeaways)", 'S', 'DESC'],
    ['giveaways', "SUM(gps.giveaways)", 'S', 'DESC'],
    ['pass_completions', "SUM(gps.pass_completions)", 'S', 'DESC'],
    ['penalties_drawn', "SUM(gps.penalties_drawn)", 'S', 'DESC'],
    ['pk_clears', "SUM(gps.pk_clears)", 'S', 'DESC'],
    ['goalie_gp', "COUNT(DISTINCT gps.game_id)", 'G', 'DESC'],
    ['goalie_wins', "SUM(gps.goalie_wins)", 'G', 'DESC'],
    ['saves', "SUM(gps.saves)", 'G', 'DESC'],
    ['shutouts', "SUM(gps.shutouts)", 'G', 'DESC'],
    ['psa', "SUM(gps.penalty_shot_attempts) - SUM(gps.penalty_shot_ga)", 'G', 'DESC'],
    ['bksv', "SUM(gps.breakaway_saves)", 'G', 'DESC'],
    ['desperation_saves', "SUM(gps.desperation_saves)", 'G', 'DESC'],
    ['poke_check_saves', "SUM(gps.poke_check_saves)", 'G', 'DESC'],
    ['goals_against', "SUM(gps.goals_against)", 'G', 'DESC'],
  ];
  const seasonalDefinitions = [
    ['pts', "SUM(gps.goals+gps.assists)", 'S', 'DESC'],
    ['goals', "SUM(gps.goals)", 'S', 'DESC'],
    ['assists', "SUM(gps.assists)", 'S', 'DESC'],
    ['plus_minus', "SUM(gps.plus_minus)", 'S', 'DESC'],
    ['hits', "SUM(gps.hits)", 'S', 'DESC'],
    ['shots', "SUM(gps.shots)", 'S', 'DESC'],
    ['shot_attempts', "SUM(gps.shot_attempts)", 'S', 'DESC'],
    ['blocked_shots', "SUM(gps.blocked_shots)", 'S', 'DESC'],
    ['pim', "SUM(gps.pim)", 'S', 'DESC'],
    ['pp_goals', "SUM(gps.pp_goals)", 'S', 'DESC'],
    ['sh_goals', "SUM(gps.sh_goals)", 'S', 'DESC'],
    ['gwg', "SUM(gps.gwg)", 'S', 'DESC'],
    ['hat_tricks', "SUM(gps.hat_tricks)", 'S', 'DESC'],
    ['faceoff_wins', "SUM(gps.faceoff_wins)", 'S', 'DESC'],
    ['deflections', "SUM(gps.deflections)", 'S', 'DESC'],
    ['interceptions', "SUM(gps.interceptions)", 'S', 'DESC'],
    ['takeaways', "SUM(gps.takeaways)", 'S', 'DESC'],
    ['giveaways', "SUM(gps.giveaways)", 'S', 'DESC'],
    ['pass_completions', "SUM(gps.pass_completions)", 'S', 'DESC'],
    ['penalties_drawn', "SUM(gps.penalties_drawn)", 'S', 'DESC'],
    ['pk_clears', "SUM(gps.pk_clears)", 'S', 'DESC'],
    ['goalie_wins', "SUM(gps.goalie_wins)", 'G', 'DESC'],
    ['saves', "SUM(gps.saves)", 'G', 'DESC'],
    ['shutouts', "SUM(gps.shutouts)", 'G', 'DESC'],
    ['psa', "SUM(gps.penalty_shot_attempts) - SUM(gps.penalty_shot_ga)", 'G', 'DESC'],
    ['bksv', "SUM(gps.breakaway_saves)", 'G', 'DESC'],
    ['desperation_saves', "SUM(gps.desperation_saves)", 'G', 'DESC'],
    ['poke_check_saves', "SUM(gps.poke_check_saves)", 'G', 'DESC'],
    ['goals_against', "SUM(gps.goals_against)", 'G', 'DESC'],
    ['save_pct', "CASE WHEN SUM(gps.shots_against)>0 THEN ROUND(CAST(SUM(gps.saves) AS NUMERIC)/SUM(gps.shots_against),3) ELSE NULL END", 'G', 'DESC', goalieSeasonMinGP],
  ];
  const singleGameDefinitions = [
    ['goals', 'goals', 'S', 'DESC'],
    ['assists', 'assists', 'S', 'DESC'],
    ['plus_minus', 'plus_minus', 'S', 'DESC'],
    ['hits', 'hits', 'S', 'DESC'],
    ['shots', 'shots', 'S', 'DESC'],
    ['shot_attempts', 'shot_attempts', 'S', 'DESC'],
    ['blocked_shots', 'blocked_shots', 'S', 'DESC'],
    ['pim', 'pim', 'S', 'DESC'],
    ['pp_goals', 'pp_goals', 'S', 'DESC'],
    ['sh_goals', 'sh_goals', 'S', 'DESC'],
    ['faceoff_wins', 'faceoff_wins', 'S', 'DESC'],
    ['deflections', 'deflections', 'S', 'DESC'],
    ['interceptions', 'interceptions', 'S', 'DESC'],
    ['takeaways', 'takeaways', 'S', 'DESC'],
    ['giveaways', 'giveaways', 'S', 'DESC'],
    ['pass_completions', 'pass_completions', 'S', 'DESC'],
    ['penalties_drawn', 'penalties_drawn', 'S', 'DESC'],
    ['pk_clears', 'pk_clears', 'S', 'DESC'],
    ['saves', 'saves', 'G', 'DESC'],
    ['psa', 'penalty_shot_attempts - gps.penalty_shot_ga', 'G', 'DESC'],
    ['bksv', 'breakaway_saves', 'G', 'DESC'],
    ['desperation_saves', 'desperation_saves', 'G', 'DESC'],
    ['poke_check_saves', 'poke_check_saves', 'G', 'DESC'],
    ['goals_against', 'goals_against', 'G', 'DESC'],
  ];

  const ltFilterSg = lt ? 'AND COALESCE(s.league_type,\'\') = ?' : '';
  const tasks = [
    ...careerDefinitions.map(([key, ...args]) => async () => ({
      group: 'career',
      key,
      value: await leagueCareerRecord(...args),
    })),
    ...seasonalDefinitions.map(([key, ...args]) => async () => ({
      group: 'seasonal',
      key,
      value: await leagueSeasonRecord(...args),
    })),
    ...singleGameDefinitions.map(([key, ...args]) => async () => ({
      group: 'singleGame',
      key,
      value: await leagueSingleGameRecord(...args),
    })),
    async () => ({
      group: 'singleGame',
      key: 'pts',
      value: await db.prepare(`
        WITH game_vals AS (
          SELECT gps.player_name AS name, t.name AS team_name,
            g.id AS game_id, g.date,
            ht.name AS home_team, at2.name AS away_team,
            (gps.goals + gps.assists) AS value
          FROM game_player_stats gps
          JOIN games g ON gps.game_id = g.id
          JOIN teams t ON gps.team_id = t.id
          JOIN teams ht ON g.home_team_id = ht.id
          JOIN teams at2 ON g.away_team_id = at2.id
          LEFT JOIN seasons s ON g.season_id = s.id
          WHERE gps.position != 'G' AND g.status IN ('complete','forfeit') ${ltFilterSg} ${stFilter}
        ),
        top_val AS (SELECT value FROM game_vals ORDER BY value DESC LIMIT 1)
        SELECT gv.* FROM game_vals gv WHERE gv.value = (SELECT value FROM top_val)
        ORDER BY gv.date DESC
      `).all(...p1),
    }),
  ];

  const career = {};
  const seasonal = {};
  const singleGame = { pts: null };
  for (const result of await runWithConcurrency(tasks, 3)) {
    if (result.group === 'career') career[result.key] = result.value;
    else if (result.group === 'seasonal') seasonal[result.key] = result.value;
    else singleGame[result.key] = result.value;
  }

  // Remove PP Goals / SH Goals from 3's league (not tracked in that format)
  if (lt === 'threes') {
    career.pp_goals = null;
    career.sh_goals = null;
    seasonal.pp_goals = null;
    seasonal.sh_goals = null;
    singleGame.pp_goals = null;
    singleGame.sh_goals = null;
  }

  res.json({ career, seasonal, singleGame, goalieSeasonMinGP });
});

// ── Records settings (admin) ────────────────────────────────────────────────

app.get('/api/admin/records-settings', requireOwner, async (_req, res) => {
  const row = await db.prepare("SELECT value FROM settings WHERE key = 'goalie_season_min_gp'").get();
  const row2 = await db.prepare("SELECT value FROM settings WHERE key = 'goalie_stats_min_gp'").get();
  res.json({
    goalie_season_min_gp: row ? (parseInt(row.value, 10) || 16) : 16,
    goalie_stats_min_gp: row2 ? (parseInt(row2.value, 10) || 5) : 5,
  });
});

app.post('/api/admin/records-settings', requireOwner, async (req, res) => {
  const val = parseInt(req.body.goalie_season_min_gp, 10);
  if (isNaN(val) || val < 1) return res.status(400).json({ error: 'Invalid value' });
  await db.prepare("INSERT INTO settings (key, value) VALUES ('goalie_season_min_gp', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(String(val));

  // Save goalie stats min GP if provided
  if (req.body.goalie_stats_min_gp !== undefined) {
    const val2 = parseInt(req.body.goalie_stats_min_gp, 10);
    if (isNaN(val2) || val2 < 1) return res.status(400).json({ error: 'Invalid goalie_stats_min_gp value' });
    await db.prepare("INSERT INTO settings (key, value) VALUES ('goalie_stats_min_gp', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(String(val2));
  }

  const row2 = await db.prepare("SELECT value FROM settings WHERE key = 'goalie_stats_min_gp'").get();
  res.json({
    goalie_season_min_gp: val,
    goalie_stats_min_gp: row2 ? (parseInt(row2.value, 10) || 5) : 5,
  });
});

// ── Player record holdings (which records does this player hold) ────────────

const recordsCache = new Map();
const RECORDS_CACHE_MS = 5 * 60 * 1000;

app.get('/api/players/records/:name', async (req, res) => {
  const name = req.params.name;
  const cached = recordsCache.get(name);
  if (cached && Date.now() - cached.at < RECORDS_CACHE_MS) {
    return res.json(await cached.promise);
  }
  const promise = computePlayerRecords(name);
  recordsCache.set(name, { at: Date.now(), promise });
  promise.catch(() => recordsCache.delete(name));
  if (recordsCache.size > 500) recordsCache.delete(recordsCache.keys().next().value);
  res.json(await promise);
});

// The record queries scan league-wide stats and don't depend on the player, so share them across players.
const recordQueryCache = new Map();
function sharedRecordsDb() {
  const run = (method, sql, params) => {
    const key = `${method}|${sql}|${JSON.stringify(params)}`;
    const hit = recordQueryCache.get(key);
    if (hit && Date.now() - hit.at < RECORDS_CACHE_MS) return hit.promise;
    const promise = db.prepare(sql)[method](...params);
    recordQueryCache.set(key, { at: Date.now(), promise });
    promise.catch(() => recordQueryCache.delete(key));
    return promise;
  };
  return { prepare: sql => ({ all: (...p) => run('all', sql, p), get: (...p) => run('get', sql, p) }) };
}

async function computePlayerRecords(name) {
  const db = sharedRecordsDb();
  const holdings = [];
  const recordChecks = [];

  const minGPRow = await db.prepare("SELECT value FROM settings WHERE key = 'goalie_season_min_gp'").get();
  const goalieSeasonMinGP = minGPRow ? (parseInt(minGPRow.value, 10) || 16) : 16;

  // Helper: check if player holds a career (all-time) league record (handles ties)
  function checkLeagueRecord(label, agg, pos, orderDir, leagueType, category, stFilter, seasonType) {
    recordChecks.push(async () => {
      const where = pos === 'G' ? "gps.position = 'G'" : "gps.position != 'G'";
      const ltFilter = leagueType ? "AND COALESCE(s.league_type,'') = ?" : '';
      const p = leagueType ? [leagueType] : [];
      const rows = await db.prepare(`
        WITH agg_vals AS (
          SELECT gps.player_name AS name, ${agg} AS value, COUNT(DISTINCT gps.game_id) AS gp
          FROM game_player_stats gps
          JOIN games g ON gps.game_id = g.id
          LEFT JOIN seasons s ON g.season_id = s.id
          WHERE ${where} AND g.status IN ('complete','forfeit') ${ltFilter} ${stFilter}
          GROUP BY gps.player_name
        ),
        top_val AS (SELECT value FROM agg_vals ORDER BY value ${orderDir} LIMIT 1)
        SELECT * FROM agg_vals WHERE value = (SELECT value FROM top_val)
        ORDER BY gp DESC
      `).all(...p);
      const myRow = rows.find(r => r.name === name);
      if (!myRow || myRow.value === 0 || myRow.value === null) return null;
      const co_holders = rows.filter(r => r.name !== name).map(r => r.name);
      return { category, label, value: myRow.value, league_type: leagueType || 'all', season_type: seasonType, scope: 'league', co_holders };
    });
  }

  function checkSeasonRecord(label, agg, pos, orderDir, leagueType, category, minGP, stFilter, seasonType) {
    recordChecks.push(async () => {
      const where = pos === 'G' ? "gps.position = 'G'" : "gps.position != 'G'";
      const ltFilter = leagueType ? "AND COALESCE(s.league_type,'') = ?" : '';
      const p = leagueType ? [leagueType] : [];
      const having = minGP ? 'HAVING COUNT(DISTINCT gps.game_id) >= ?' : '';
      const params = minGP ? [...p, minGP] : p;
      const rows = await db.prepare(`
        WITH agg_vals AS (
          SELECT gps.player_name AS name, g.season_id, MAX(COALESCE(s.name,'No Season')) AS season_name,
            ${agg} AS value, COUNT(DISTINCT gps.game_id) AS gp
          FROM game_player_stats gps
          JOIN games g ON gps.game_id = g.id
          LEFT JOIN seasons s ON g.season_id = s.id
          WHERE ${where} AND g.status IN ('complete','forfeit') ${ltFilter} ${stFilter}
          GROUP BY gps.player_name, g.season_id ${having}
        ),
        top_val AS (SELECT value FROM agg_vals ORDER BY value ${orderDir} LIMIT 1)
        SELECT * FROM agg_vals WHERE value = (SELECT value FROM top_val)
        ORDER BY gp DESC
      `).all(...params);
      const myRow = rows.find(r => r.name === name);
      if (!myRow || myRow.value === 0 || myRow.value === null) return null;
      const co_holders = rows.filter(r => r.name !== name).map(r => r.name);
      return { category, label, value: myRow.value, season_name: myRow.season_name, league_type: leagueType || 'all', season_type: seasonType, scope: 'league', co_holders };
    });
  }

  function checkSingleGameRecord(label, col, pos, orderDir, leagueType, category, stFilter, seasonType) {
    recordChecks.push(async () => {
      const where = pos === 'G' ? "gps.position = 'G'" : "gps.position != 'G'";
      const ltFilter = leagueType ? "AND COALESCE(s.league_type,'') = ?" : '';
      const p = leagueType ? [leagueType] : [];
      const rows = await db.prepare(`
        WITH game_vals AS (
          SELECT gps.player_name AS name, gps.${col} AS value,
            g.id AS game_id, g.date,
            ht.name AS home_team, at2.name AS away_team
          FROM game_player_stats gps
          JOIN games g ON gps.game_id = g.id
          JOIN teams ht ON g.home_team_id = ht.id
          JOIN teams at2 ON g.away_team_id = at2.id
          LEFT JOIN seasons s ON g.season_id = s.id
          WHERE ${where} AND g.status IN ('complete','forfeit') ${ltFilter} ${stFilter}
        ),
        top_val AS (SELECT value FROM game_vals ORDER BY value ${orderDir} LIMIT 1)
        SELECT * FROM game_vals WHERE value = (SELECT value FROM top_val)
        ORDER BY date DESC
      `).all(...p);
      const myRow = rows.find(r => r.name === name);
      if (!myRow || myRow.value === 0 || myRow.value === null) return null;
      const co_holders = rows.filter(r => r.name !== name).map(r => r.name);
      return { category, label, value: myRow.value, game_id: myRow.game_id, home_team: myRow.home_team, away_team: myRow.away_team, date: myRow.date, league_type: leagueType || 'all', season_type: seasonType, scope: 'league', co_holders };
    });
  }

  // League records per league_type × season_type
  const SEASON_TYPES = [
    { st: 'regular',  stFilter: 'AND g.playoff_series_id IS NULL' },
    { st: 'playoffs', stFilter: 'AND g.playoff_series_id IS NOT NULL' },
  ];
  for (const lt of ['threes', 'sixes']) {
    for (const { st, stFilter } of SEASON_TYPES) {
      // All-time skater records
      await checkLeagueRecord('Career GP',              "COUNT(DISTINCT gps.game_id)",     'S', 'DESC', lt, 'alltime', stFilter, st);
      await checkLeagueRecord('Career Pts',             "SUM(gps.goals+gps.assists)",      'S', 'DESC', lt, 'alltime', stFilter, st);
      await checkLeagueRecord('Career Goals',           "SUM(gps.goals)",                  'S', 'DESC', lt, 'alltime', stFilter, st);
      await checkLeagueRecord('Career Assists',         "SUM(gps.assists)",                'S', 'DESC', lt, 'alltime', stFilter, st);
      await checkLeagueRecord('Career +/-',             "SUM(gps.plus_minus)",             'S', 'DESC', lt, 'alltime', stFilter, st);
      await checkLeagueRecord('Career Hits',            "SUM(gps.hits)",                   'S', 'DESC', lt, 'alltime', stFilter, st);
      await checkLeagueRecord('Career Shots',           "SUM(gps.shots)",                  'S', 'DESC', lt, 'alltime', stFilter, st);
      await checkLeagueRecord('Career Shot Attempts',   "SUM(gps.shot_attempts)",          'S', 'DESC', lt, 'alltime', stFilter, st);
      await checkLeagueRecord('Career Blocked Shots',   "SUM(gps.blocked_shots)",          'S', 'DESC', lt, 'alltime', stFilter, st);
      await checkLeagueRecord('Career PIM',             "SUM(gps.pim)",                    'S', 'DESC', lt, 'alltime', stFilter, st);
      if (lt !== 'threes') {
        await checkLeagueRecord('Career PP Goals',      "SUM(gps.pp_goals)",               'S', 'DESC', lt, 'alltime', stFilter, st);
        await checkLeagueRecord('Career SH Goals',      "SUM(gps.sh_goals)",               'S', 'DESC', lt, 'alltime', stFilter, st);
      }
      await checkLeagueRecord('Career GWG',             "SUM(gps.gwg)",                    'S', 'DESC', lt, 'alltime', stFilter, st);
      await checkLeagueRecord('Career Hat Tricks',      "SUM(gps.hat_tricks)",             'S', 'DESC', lt, 'alltime', stFilter, st);
      await checkLeagueRecord('Career Faceoff Wins',    "SUM(gps.faceoff_wins)",           'S', 'DESC', lt, 'alltime', stFilter, st);
      await checkLeagueRecord('Career Deflections',     "SUM(gps.deflections)",            'S', 'DESC', lt, 'alltime', stFilter, st);
      await checkLeagueRecord('Career Interceptions',   "SUM(gps.interceptions)",          'S', 'DESC', lt, 'alltime', stFilter, st);
      await checkLeagueRecord('Career Takeaways',       "SUM(gps.takeaways)",              'S', 'DESC', lt, 'alltime', stFilter, st);
      await checkLeagueRecord('Career Giveaways',       "SUM(gps.giveaways)",              'S', 'DESC', lt, 'alltime', stFilter, st);
      await checkLeagueRecord('Career Pass Completions',"SUM(gps.pass_completions)",       'S', 'DESC', lt, 'alltime', stFilter, st);
      await checkLeagueRecord('Career Penalties Drawn', "SUM(gps.penalties_drawn)",        'S', 'DESC', lt, 'alltime', stFilter, st);
      if (lt !== 'threes') {
        await checkLeagueRecord('Career PK Clears',     "SUM(gps.pk_clears)",              'S', 'DESC', lt, 'alltime', stFilter, st);
      }
      // All-time goalie records
      await checkLeagueRecord('Career GP',              "COUNT(DISTINCT gps.game_id)",     'G', 'DESC', lt, 'alltime', stFilter, st);
      await checkLeagueRecord('Career Wins',            "SUM(gps.goalie_wins)",            'G', 'DESC', lt, 'alltime', stFilter, st);
      await checkLeagueRecord('Career Saves',           "SUM(gps.saves)",                  'G', 'DESC', lt, 'alltime', stFilter, st);
      await checkLeagueRecord('Career Shutouts',        "SUM(gps.shutouts)",               'G', 'DESC', lt, 'alltime', stFilter, st);
      await checkLeagueRecord('Career PSS',             "SUM(gps.penalty_shot_attempts) - SUM(gps.penalty_shot_ga)",  'G', 'DESC', lt, 'alltime', stFilter, st);
      await checkLeagueRecord('Career BKSV',            "SUM(gps.breakaway_saves)",        'G', 'DESC', lt, 'alltime', stFilter, st);
      await checkLeagueRecord('Career Goals Against',   "SUM(gps.goals_against)",          'G', 'DESC', lt, 'alltime', stFilter, st);
      // Seasonal skater records
      await checkSeasonRecord('Season Pts',             "SUM(gps.goals+gps.assists)",      'S', 'DESC', lt, 'seasonal', null, stFilter, st);
      await checkSeasonRecord('Season Goals',           "SUM(gps.goals)",                  'S', 'DESC', lt, 'seasonal', null, stFilter, st);
      await checkSeasonRecord('Season Assists',         "SUM(gps.assists)",                'S', 'DESC', lt, 'seasonal', null, stFilter, st);
      await checkSeasonRecord('Season +/-',             "SUM(gps.plus_minus)",             'S', 'DESC', lt, 'seasonal', null, stFilter, st);
      await checkSeasonRecord('Season Hits',            "SUM(gps.hits)",                   'S', 'DESC', lt, 'seasonal', null, stFilter, st);
      await checkSeasonRecord('Season Shots',           "SUM(gps.shots)",                  'S', 'DESC', lt, 'seasonal', null, stFilter, st);
      await checkSeasonRecord('Season Shot Attempts',   "SUM(gps.shot_attempts)",          'S', 'DESC', lt, 'seasonal', null, stFilter, st);
      await checkSeasonRecord('Season Blocked Shots',   "SUM(gps.blocked_shots)",          'S', 'DESC', lt, 'seasonal', null, stFilter, st);
      await checkSeasonRecord('Season PIM',             "SUM(gps.pim)",                    'S', 'DESC', lt, 'seasonal', null, stFilter, st);
      if (lt !== 'threes') {
        await checkSeasonRecord('Season PP Goals',      "SUM(gps.pp_goals)",               'S', 'DESC', lt, 'seasonal', null, stFilter, st);
        await checkSeasonRecord('Season SH Goals',      "SUM(gps.sh_goals)",               'S', 'DESC', lt, 'seasonal', null, stFilter, st);
      }
      await checkSeasonRecord('Season GWG',             "SUM(gps.gwg)",                    'S', 'DESC', lt, 'seasonal', null, stFilter, st);
      await checkSeasonRecord('Season Hat Tricks',      "SUM(gps.hat_tricks)",             'S', 'DESC', lt, 'seasonal', null, stFilter, st);
      await checkSeasonRecord('Season Faceoff Wins',    "SUM(gps.faceoff_wins)",           'S', 'DESC', lt, 'seasonal', null, stFilter, st);
      await checkSeasonRecord('Season Deflections',     "SUM(gps.deflections)",            'S', 'DESC', lt, 'seasonal', null, stFilter, st);
      await checkSeasonRecord('Season Interceptions',   "SUM(gps.interceptions)",          'S', 'DESC', lt, 'seasonal', null, stFilter, st);
      await checkSeasonRecord('Season Takeaways',       "SUM(gps.takeaways)",              'S', 'DESC', lt, 'seasonal', null, stFilter, st);
      await checkSeasonRecord('Season Giveaways',       "SUM(gps.giveaways)",              'S', 'DESC', lt, 'seasonal', null, stFilter, st);
      await checkSeasonRecord('Season Pass Completions',"SUM(gps.pass_completions)",       'S', 'DESC', lt, 'seasonal', null, stFilter, st);
      await checkSeasonRecord('Season Penalties Drawn', "SUM(gps.penalties_drawn)",        'S', 'DESC', lt, 'seasonal', null, stFilter, st);
      if (lt !== 'threes') {
        await checkSeasonRecord('Season PK Clears',     "SUM(gps.pk_clears)",              'S', 'DESC', lt, 'seasonal', null, stFilter, st);
      }
      // Seasonal goalie records
      await checkSeasonRecord('Season Wins',            "SUM(gps.goalie_wins)",            'G', 'DESC', lt, 'seasonal', null, stFilter, st);
      await checkSeasonRecord('Season Saves',           "SUM(gps.saves)",                  'G', 'DESC', lt, 'seasonal', null, stFilter, st);
      await checkSeasonRecord('Season Shutouts',        "SUM(gps.shutouts)",               'G', 'DESC', lt, 'seasonal', null, stFilter, st);
      await checkSeasonRecord('Season PSS',             "SUM(gps.penalty_shot_attempts) - SUM(gps.penalty_shot_ga)",  'G', 'DESC', lt, 'seasonal', null, stFilter, st);
      await checkSeasonRecord('Season BKSV',            "SUM(gps.breakaway_saves)",        'G', 'DESC', lt, 'seasonal', null, stFilter, st);
      await checkSeasonRecord('Season Goals Against',   "SUM(gps.goals_against)",          'G', 'DESC', lt, 'seasonal', null, stFilter, st);
      await checkSeasonRecord('Season Save%',           "CASE WHEN SUM(gps.shots_against)>0 THEN ROUND(CAST(SUM(gps.saves) AS NUMERIC)/SUM(gps.shots_against),3) ELSE NULL END", 'G', 'DESC', lt, 'seasonal', goalieSeasonMinGP, stFilter, st);
      // Single-game skater records
      await checkSingleGameRecord('Single Game Goals',            'goals',              'S', 'DESC', lt, 'singlegame', stFilter, st);
      await checkSingleGameRecord('Single Game Assists',          'assists',            'S', 'DESC', lt, 'singlegame', stFilter, st);
      await checkSingleGameRecord('Single Game +/-',              'plus_minus',         'S', 'DESC', lt, 'singlegame', stFilter, st);
      await checkSingleGameRecord('Single Game Hits',             'hits',               'S', 'DESC', lt, 'singlegame', stFilter, st);
      await checkSingleGameRecord('Single Game Shots',            'shots',              'S', 'DESC', lt, 'singlegame', stFilter, st);
      await checkSingleGameRecord('Single Game Shot Attempts',    'shot_attempts',      'S', 'DESC', lt, 'singlegame', stFilter, st);
      await checkSingleGameRecord('Single Game Blocked Shots',    'blocked_shots',      'S', 'DESC', lt, 'singlegame', stFilter, st);
      await checkSingleGameRecord('Single Game PIM',              'pim',                'S', 'DESC', lt, 'singlegame', stFilter, st);
      if (lt !== 'threes') {
        await checkSingleGameRecord('Single Game PP Goals',       'pp_goals',           'S', 'DESC', lt, 'singlegame', stFilter, st);
        await checkSingleGameRecord('Single Game SH Goals',       'sh_goals',           'S', 'DESC', lt, 'singlegame', stFilter, st);
      }
      await checkSingleGameRecord('Single Game Faceoff Wins',     'faceoff_wins',       'S', 'DESC', lt, 'singlegame', stFilter, st);
      await checkSingleGameRecord('Single Game Deflections',      'deflections',        'S', 'DESC', lt, 'singlegame', stFilter, st);
      await checkSingleGameRecord('Single Game Interceptions',    'interceptions',      'S', 'DESC', lt, 'singlegame', stFilter, st);
      await checkSingleGameRecord('Single Game Takeaways',        'takeaways',          'S', 'DESC', lt, 'singlegame', stFilter, st);
      await checkSingleGameRecord('Single Game Giveaways',        'giveaways',          'S', 'DESC', lt, 'singlegame', stFilter, st);
      await checkSingleGameRecord('Single Game Pass Completions', 'pass_completions',   'S', 'DESC', lt, 'singlegame', stFilter, st);
      await checkSingleGameRecord('Single Game Penalties Drawn',  'penalties_drawn',    'S', 'DESC', lt, 'singlegame', stFilter, st);
      if (lt !== 'threes') {
        await checkSingleGameRecord('Single Game PK Clears',      'pk_clears',          'S', 'DESC', lt, 'singlegame', stFilter, st);
      }
      // Single-game goalie records
      await checkSingleGameRecord('Single Game Saves',        'saves',                                    'G', 'DESC', lt, 'singlegame', stFilter, st);
      await checkSingleGameRecord('Single Game PSS',          'penalty_shot_attempts - gps.penalty_shot_ga', 'G', 'DESC', lt, 'singlegame', stFilter, st);
      await checkSingleGameRecord('Single Game BKSV',         'breakaway_saves',                          'G', 'DESC', lt, 'singlegame', stFilter, st);
      await checkSingleGameRecord('Single Game Goals Against','goals_against',                             'G', 'DESC', lt, 'singlegame', stFilter, st);

      // Single-game pts (goals+assists) – computed expression
      const ltFilterPts = 'AND COALESCE(s.league_type,\'\') = ?';
      const ptsRows = await db.prepare(`
        WITH game_vals AS (
          SELECT gps.player_name AS name, (gps.goals+gps.assists) AS value,
            g.id AS game_id, g.date,
            ht.name AS home_team, at2.name AS away_team
          FROM game_player_stats gps
          JOIN games g ON gps.game_id = g.id
          JOIN teams ht ON g.home_team_id = ht.id
          JOIN teams at2 ON g.away_team_id = at2.id
          LEFT JOIN seasons s ON g.season_id = s.id
          WHERE gps.position != 'G' AND g.status IN ('complete','forfeit') ${ltFilterPts} ${stFilter}
        ),
        top_val AS (SELECT value FROM game_vals ORDER BY value DESC LIMIT 1)
        SELECT * FROM game_vals WHERE value = (SELECT value FROM top_val)
        ORDER BY date DESC
      `).all(lt);
      if (ptsRows.some(r => r.name === name)) {
        const myRow = ptsRows.find(r => r.name === name);
        if (myRow.value !== 0) {
          const co_holders = ptsRows.filter(r => r.name !== name).map(r => r.name);
          holdings.push({ category: 'singlegame', label: 'Single Game Pts', value: myRow.value, game_id: myRow.game_id, home_team: myRow.home_team, away_team: myRow.away_team, date: myRow.date, league_type: lt, season_type: st, scope: 'league', co_holders });
        }
      }
    }
  }

  holdings.push(...(await runWithConcurrency(recordChecks, 6)).filter(Boolean));
  return { holdings };
}

// ── Players ────────────────────────────────────────────────────────────────

app.get('/api/players', async (_req, res) => {
  const players = await db.prepare(`
    SELECT p.*, t.name AS team_name, u.username, u.platform
    FROM players p LEFT JOIN teams t ON p.team_id = t.id LEFT JOIN users u ON p.user_id = u.id
    ORDER BY t.name, p.name
  `).all();
  res.json(players);
});

// ── Player public profile (career stats by name) ───────────────────────────

app.get('/api/players/profile/:name', async (req, res) => {
  const name = req.params.name;
  const seasonId = req.query.season_id ? Number(req.query.season_id) : null;
  const leagueType = req.query.league_type ? String(req.query.league_type) : null;

  // Current roster info + user account if linked
  const playerPromise = db.prepare(`
    SELECT p.id, p.name, p.position AS player_position, p.is_rostered, p.number,
      t.id AS team_id, t.name AS team_name, t.logo_url AS team_logo, t.color1, t.color2, t.league_type AS team_league_type,
      u.platform, u.position AS user_position, u.discord
    FROM players p
    LEFT JOIN teams t ON p.team_id = t.id
    LEFT JOIN users u ON p.user_id = u.id
    WHERE LOWER(BTRIM(p.name)) = LOWER(BTRIM(?)) ORDER BY p.is_rostered DESC LIMIT 1
  `).get(name);

  // Detect position from stats (majority position recorded in game logs)
  const positionPromise = db.prepare(`
    SELECT position, COUNT(*) AS cnt
    FROM game_player_stats WHERE LOWER(BTRIM(player_name)) = LOWER(BTRIM(?))
    GROUP BY position ORDER BY cnt DESC LIMIT 1
  `).get(name);

  // Per-season per-team splits – always fetch both modes
  const goalieStatsPromise = db.prepare(`
      SELECT
        COALESCE(s.parent_season_id, g.season_id) AS season_id,
        MAX(COALESCE(ps.name, TRIM(REPLACE(s.name, 'Playoffs', '')), s.name, 'No Season')) AS season_name,
        MAX(COALESCE(ps.league_type, s.league_type, '')) AS league_type,
        MAX(COALESCE(ps.sort_order, s.sort_order, g.season_id)) AS _sort_order,
        CASE WHEN g.playoff_series_id IS NOT NULL OR s.is_playoff = 1 OR s.parent_season_id IS NOT NULL THEN 1 ELSE 0 END AS is_playoff,
        ${GOALIE_SELECT}
      FROM game_player_stats gps
      JOIN teams t ON gps.team_id = t.id
      JOIN games g ON gps.game_id = g.id
      LEFT JOIN seasons s ON g.season_id = s.id
      LEFT JOIN seasons ps ON s.parent_season_id = ps.id
      WHERE LOWER(BTRIM(gps.player_name)) = LOWER(BTRIM(?)) AND gps.position = 'G' AND g.status IN ('complete','forfeit')
      GROUP BY COALESCE(s.parent_season_id, g.season_id), gps.team_id, CASE WHEN g.playoff_series_id IS NOT NULL OR s.is_playoff = 1 OR s.parent_season_id IS NOT NULL THEN 1 ELSE 0 END
      ORDER BY MAX(COALESCE(ps.sort_order, s.sort_order, g.season_id)) DESC, CASE WHEN g.playoff_series_id IS NOT NULL OR s.is_playoff = 1 OR s.parent_season_id IS NOT NULL THEN 1 ELSE 0 END
    `).all(name);

  const skaterStatsPromise = db.prepare(`
      SELECT
        COALESCE(s.parent_season_id, g.season_id) AS season_id,
        MAX(COALESCE(ps.name, TRIM(REPLACE(s.name, 'Playoffs', '')), s.name, 'No Season')) AS season_name,
        MAX(COALESCE(ps.league_type, s.league_type, '')) AS league_type,
        MAX(COALESCE(ps.sort_order, s.sort_order, g.season_id)) AS _sort_order,
        CASE WHEN g.playoff_series_id IS NOT NULL OR s.is_playoff = 1 OR s.parent_season_id IS NOT NULL THEN 1 ELSE 0 END AS is_playoff,
        ${SKATER_SELECT}
      FROM game_player_stats gps
      JOIN teams t ON gps.team_id = t.id
      JOIN games g ON gps.game_id = g.id
      LEFT JOIN seasons s ON g.season_id = s.id
      LEFT JOIN seasons ps ON s.parent_season_id = ps.id
      WHERE LOWER(BTRIM(gps.player_name)) = LOWER(BTRIM(?)) AND gps.position != 'G' AND g.status IN ('complete','forfeit')
      GROUP BY COALESCE(s.parent_season_id, g.season_id), gps.team_id, CASE WHEN g.playoff_series_id IS NOT NULL OR s.is_playoff = 1 OR s.parent_season_id IS NOT NULL THEN 1 ELSE 0 END
      ORDER BY MAX(COALESCE(ps.sort_order, s.sort_order, g.season_id)) DESC, CASE WHEN g.playoff_series_id IS NOT NULL OR s.is_playoff = 1 OR s.parent_season_id IS NOT NULL THEN 1 ELSE 0 END
    `).all(name);

  // Game log
  const lastGamesPromise = db.prepare(`
    SELECT g.id AS game_id, g.date, g.home_score, g.away_score, g.is_overtime,
      ht.id AS home_team_id, ht.name AS home_team_name, ht.logo_url AS home_logo,
      at.id AS away_team_id, at.name AS away_team_name, at.logo_url AS away_logo,
      gps.team_id AS player_team_id, gps.position,
      gps.offensive_rating, gps.defensive_rating, gps.team_play_rating,
      gps.goals, gps.assists, gps.shots, gps.shot_attempts, gps.hits, gps.plus_minus,
      gps.pim, gps.blocked_shots, gps.takeaways, gps.giveaways,
      gps.pp_goals, gps.sh_goals, gps.gwg, gps.penalties_drawn,
      gps.faceoff_wins, gps.faceoff_losses,
      gps.deflections, gps.interceptions, gps.pass_attempts, gps.pass_completions,
      gps.hat_tricks, gps.possession_secs, gps.toi,
      gps.saucer_passes, gps.pk_clears,
      gps.saves, gps.goals_against, gps.shots_against,
      gps.desperation_saves, gps.poke_check_saves,
      gps.goalie_wins, gps.goalie_losses, gps.goalie_otw, gps.goalie_otl,
      gps.shutouts, gps.penalty_shot_attempts, gps.penalty_shot_ga,
      gps.breakaway_shots, gps.breakaway_saves,
      gps.overall_rating,
      CASE WHEN gps.team_id = g.home_team_id THEN g.home_score ELSE g.away_score END AS goal_support,
      COALESCE(ps.league_type, s.league_type, '') AS league_type,
      COALESCE(ps.id, g.season_id) AS season_id,
      COALESCE(ps.name, s.name, 'No Season') AS season_name,
      COALESCE(ps.is_active, s.is_active, 0) AS season_is_active,
      CASE WHEN g.playoff_series_id IS NOT NULL OR s.is_playoff = 1 OR s.parent_season_id IS NOT NULL THEN 1 ELSE 0 END AS is_playoff
    FROM game_player_stats gps
    JOIN games g ON gps.game_id = g.id
    JOIN teams ht ON g.home_team_id = ht.id
    JOIN teams at ON g.away_team_id = at.id
    LEFT JOIN seasons s ON g.season_id = s.id
    LEFT JOIN LATERAL (SELECT season_id FROM playoffs WHERE playoff_season_id = s.id ORDER BY id DESC LIMIT 1) linked_playoff ON TRUE
    LEFT JOIN seasons ps ON ps.id = COALESCE(s.parent_season_id, linked_playoff.season_id)
    WHERE LOWER(BTRIM(gps.player_name)) = LOWER(BTRIM(?)) AND g.status IN ('complete','forfeit')
    ORDER BY g.date DESC, g.id DESC
  `).all(name);

  // Historical season stats (from season_player_stats, for imported seasons)
  const historicalStatsPromise = db.prepare(`
    SELECT
      COALESCE(s.parent_season_id, sps.season_id) AS season_id,
      COALESCE(ps.name, TRIM(REPLACE(s.name, 'Playoffs', '')), s.name, 'No Season') AS season_name,
      COALESCE(ps.league_type, s.league_type, '') AS league_type,
      COALESCE(ps.sort_order, s.sort_order, sps.season_id) AS _sort_order,
      t.id AS team_id, COALESCE(t.name,'FA') AS team_name,
      t.logo_url AS team_logo, t.color1 AS team_color1, t.color2 AS team_color2,
      sps.position, sps.games_played AS gp,
      sps.goals, sps.assists, (sps.goals + sps.assists) AS points,
      sps.plus_minus, sps.pim, sps.shots, sps.pp_goals, sps.sh_goals, sps.gwg,
      sps.saves, sps.save_pct, sps.goals_against,
      sps.goalie_wins, sps.goalie_losses, sps.shutouts, sps.gaa,
      CASE WHEN s.is_playoff = 1 OR s.parent_season_id IS NOT NULL THEN 1 ELSE 0 END AS is_playoff,
      1 AS is_historical
    FROM season_player_stats sps
    LEFT JOIN seasons s ON s.id = sps.season_id
    LEFT JOIN seasons ps ON s.parent_season_id = ps.id
    LEFT JOIN teams t ON t.id = sps.team_id
    WHERE LOWER(BTRIM(sps.player_name)) = LOWER(BTRIM(?))
    ORDER BY COALESCE(ps.sort_order, s.sort_order, sps.season_id) DESC
  `).all(name);

  const [player, posRow, rawGoalieStats, rawSkaterStats, lastGames, historicalStats] = await Promise.all([
    playerPromise,
    positionPromise,
    goalieStatsPromise,
    skaterStatsPromise,
    lastGamesPromise,
    historicalStatsPromise,
  ]);
  const isGoalie = posRow && posRow.position === 'G';

  // Merge historical rows for seasons not already covered by game stats
  async function mergeWithHistorical(gameStats, histFilter) {
    const covered = new Set(gameStats.map(r => `${r.season_id}_${r.is_playoff}`));
    const merged = [
      ...gameStats.map(r => ({ ...r, is_historical: 0 })),
      ...historicalStats.filter(r => histFilter(r) && !covered.has(`${r.season_id}_${r.is_playoff}`)),
    ];
    merged.sort((a, b) => (b._sort_order || b.season_id || 0) - (a._sort_order || a.season_id || 0));
    return merged;
  }

  const goalieStats  = await mergeWithHistorical(rawGoalieStats,  r => r.position === 'G');
  const skaterStats  = await mergeWithHistorical(rawSkaterStats,  r => r.position !== 'G');
  // Keep seasonTeamStats for backward compat (used for 404 check + hero stats)
  const seasonTeamStats = isGoalie ? goalieStats : skaterStats;

  if (!player && skaterStats.length === 0 && goalieStats.length === 0) {
    return res.status(404).json({ error: 'Player not found' });
  }

  const seasonWhere = ['LOWER(BTRIM(p.name)) = LOWER(BTRIM(?))', 'sr.team_id IS NOT NULL'];
  const seasonParams = [name];
  if (seasonId) {
    seasonWhere.push('sr.season_id = ?');
    seasonParams.push(seasonId);
  }
  if (leagueType) {
    seasonWhere.push("COALESCE(s.league_type, '') = ?");
    seasonParams.push(leagueType);
  }

  const seasonProfileTeamPromise = db.prepare(`
    SELECT
      sr.season_id,
      s.name AS season_name,
      sr.team_id,
      t.name AS team_name,
      t.logo_url AS team_logo,
      t.color1,
      t.color2
    FROM season_rosters sr
    JOIN players p ON p.id = sr.player_id
    JOIN seasons s ON s.id = sr.season_id
    LEFT JOIN teams t ON t.id = sr.team_id
    WHERE ${seasonWhere.join(' AND ')}
    ORDER BY
      CASE WHEN s.is_active = 1 THEN 0 ELSE 1 END,
      COALESCE(s.sort_order, sr.season_id) ASC,
      sr.season_id DESC,
      p.id DESC
    LIMIT 1
  `).get(...seasonParams);

  const activeProfileTeamPromise = leagueType ? db.prepare(`
    SELECT sr.season_id, s.name AS season_name, t.id AS team_id, t.name AS team_name,
      t.logo_url AS team_logo, t.color1, t.color2
    FROM season_rosters sr
    JOIN players p ON p.id = sr.player_id
    JOIN seasons s ON s.id = sr.season_id
    JOIN teams t ON t.id = sr.team_id
    WHERE LOWER(BTRIM(p.name)) = LOWER(BTRIM(?))
      AND s.league_type = ? AND s.is_active = 1 AND COALESCE(s.is_playoff, 0) = 0
    ORDER BY p.id DESC
    LIMIT 1
  `).get(name, leagueType) : Promise.resolve(null);
  const [seasonProfileTeam, activeProfileTeam] = await Promise.all([seasonProfileTeamPromise, activeProfileTeamPromise]);
  res.json({ player: player || null, seasonProfileTeam: seasonProfileTeam || null, activeProfileTeam: activeProfileTeam || null, isGoalie, skaterStats, goalieStats, seasonTeamStats, lastGames });
});

// List all registered users (for admin to pick an owner / for GMs to sign players)
app.get('/api/users', requireOwner, async (_req, res) => {
  const seasonId = _req.query.season_id ? Number(_req.query.season_id) : null;
  if (seasonId) {
    const users = await db.prepare(`
      SELECT u.id, u.username, u.platform, u.email, u.position, u.discord, u.created_at,
        (
          SELECT sr.team_id
          FROM players p2
          JOIN season_rosters sr ON sr.player_id = p2.id
          WHERE p2.user_id = u.id AND sr.season_id = ?
          ORDER BY p2.id DESC
          LIMIT 1
        ) AS team_id,
        (
          SELECT t.name
          FROM players p2
          JOIN season_rosters sr ON sr.player_id = p2.id
          JOIN teams t ON t.id = sr.team_id
          WHERE p2.user_id = u.id AND sr.season_id = ?
          ORDER BY p2.id DESC
          LIMIT 1
        ) AS team_name,
        CASE WHEN EXISTS (
          SELECT 1
          FROM players p2
          JOIN season_rosters sr ON sr.player_id = p2.id
          WHERE p2.user_id = u.id AND sr.season_id = ? AND sr.team_id IS NOT NULL
        ) THEN 1 ELSE 0 END AS is_rostered
      FROM users u
      ORDER BY u.username
    `).all(seasonId, seasonId, seasonId);
    return res.json(users);
  }

  const users = await db.prepare(`
    SELECT DISTINCT ON (u.id)
      u.id, u.username, u.platform, u.email, u.position, u.discord, u.created_at,
      p.team_id, t.name AS team_name, COALESCE(p.is_rostered, 0) AS is_rostered
    FROM users u
    LEFT JOIN players p ON p.user_id = u.id
    LEFT JOIN teams t ON p.team_id = t.id
    ORDER BY u.id, p.is_rostered DESC, p.id DESC
  `).all();
  res.json(users);
});

// Players endpoint for GM use (free agents = no current roster)
app.get('/api/users/free-agents', requirePlayer, async (_req, res) => {
  const fa = await db.prepare(`
    SELECT u.id, u.username, u.platform, u.position
    FROM users u
    LEFT JOIN players p ON p.user_id = u.id AND p.is_rostered = 1
    WHERE p.id IS NULL
    ORDER BY u.username
  `).all();
  res.json(fa);
});

app.post('/api/players', requireOwner, async (req, res) => {
  const { name, team_id, position, number, discord, discord_id, merge } = req.body;
  if (!name || !name.trim()) return res.status(400).json({ error: 'name is required' });
  const cleanName = name.trim();

  // Check for duplicate player name (case-insensitive)
  const existing = await db.prepare('SELECT * FROM players WHERE LOWER(TRIM(name)) = LOWER(?) LIMIT 1').get(cleanName);
  if (existing) {
    if (!merge) {
      return res.status(409).json({
        error: `A player with the name "${existing.name}" already exists.`,
        duplicate: true,
        existing_id: existing.id,
        existing_name: existing.name,
      });
    }
    // Merge into existing player: update fields if provided
    await db.prepare(`
      UPDATE players SET
        team_id = COALESCE(?, team_id),
        position = COALESCE(?, position),
        number = COALESCE(?, number),
        discord = COALESCE(?, discord),
        discord_id = COALESCE(?, discord_id),
        is_rostered = CASE WHEN CAST(? AS INTEGER) IS NOT NULL THEN 1 ELSE is_rostered END
      WHERE id = ?
    `).run(team_id || null, position || null, number || null, discord || null, discord_id || null, team_id || null, existing.id);
    return res.json({ id: existing.id, name: existing.name, team_id: team_id || existing.team_id, position: position || existing.position, number: number || existing.number, discord: discord || existing.discord, discord_id: discord_id || existing.discord_id, merged: true });
  }

  const user = await db.prepare('SELECT id, position FROM users WHERE LOWER(TRIM(username)) = LOWER(?) LIMIT 1').get(cleanName);
  const pos = position || (user ? user.position : null) || null;
  const result = await db.prepare('INSERT INTO players (name, team_id, position, number, is_rostered, discord, discord_id, user_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(cleanName, team_id || null, pos, number || null, team_id ? 1 : 0, discord || null, discord_id || null, user ? user.id : null);
  res.status(201).json({ id: result.lastInsertRowid, name: cleanName, team_id, position: pos, number, discord, discord_id });
});

app.delete('/api/players/:id', requireOwner, async (req, res) => {
  const pid = Number(req.params.id);
  await db.prepare('DELETE FROM season_rosters WHERE player_id = ?').run(pid).catch(() => {});
  const result = await db.prepare('DELETE FROM players WHERE id = ?').run(pid);
  if (result.changes === 0) return res.status(404).json({ error: 'Player not found' });
  res.json({ deleted: true });
});

app.patch('/api/players/:id', requireOwner, async (req, res) => {
  const player = await db.prepare('SELECT * FROM players WHERE id = ?').get(req.params.id);
  if (!player) return res.status(404).json({ error: 'Player not found' });
  const rawName = req.body.name !== undefined ? (req.body.name || player.name) : player.name;
  const name = typeof rawName === 'string' ? rawName.trim() : player.name;

  // Check if renaming causes a duplicate with another player
  if (name.toLowerCase() !== player.name.toLowerCase()) {
    const existing = await db.prepare('SELECT * FROM players WHERE LOWER(TRIM(name)) = LOWER(?) AND id != ? LIMIT 1').get(name, req.params.id);
    if (existing) {
      if (!req.body.merge) {
        return res.status(409).json({
          error: `A player with the name "${existing.name}" already exists.`,
          duplicate: true,
          existing_id: existing.id,
          existing_name: existing.name,
        });
      }
      // Execute merge of player into existing
      await db.prepare('UPDATE game_player_stats SET player_name = ? WHERE LOWER(TRIM(player_name)) = LOWER(?)').run(existing.name, player.name);
      await db.prepare('UPDATE season_player_stats SET player_name = ? WHERE LOWER(TRIM(player_name)) = LOWER(?)').run(existing.name, player.name);
      await db.prepare('UPDATE season_awards SET player_name = ? WHERE LOWER(TRIM(player_name)) = LOWER(?)').run(existing.name, player.name);
      await db.prepare('UPDATE transactions SET player_name = ? WHERE LOWER(TRIM(player_name)) = LOWER(?)').run(existing.name, player.name);

      const rosters = await db.prepare('SELECT season_id, team_id, role FROM season_rosters WHERE player_id = ?').all(player.id);
      for (const r of rosters) {
        const targetInSeason = await db.prepare('SELECT id FROM season_rosters WHERE season_id = ? AND player_id = ?').get(r.season_id, existing.id);
        if (!targetInSeason) {
          await db.prepare('INSERT INTO season_rosters (season_id, player_id, team_id, role) VALUES (?, ?, ?, ?)').run(r.season_id, existing.id, r.team_id, r.role);
        }
      }
      await db.prepare('DELETE FROM season_rosters WHERE player_id = ?').run(player.id);

      const newPos = req.body.position || player.position || existing.position;
      const newNum = req.body.number || player.number || existing.number;
      const newDisc = req.body.discord || player.discord || existing.discord;
      const newDiscId = req.body.discord_id || player.discord_id || existing.discord_id;
      const newUserId = req.body.user_id || player.user_id || existing.user_id;
      const newTeamId = req.body.team_id || existing.team_id || player.team_id;

      await db.prepare('UPDATE players SET position=?, number=?, discord=?, discord_id=?, user_id=?, team_id=? WHERE id=?')
        .run(newPos || null, newNum || null, newDisc || null, newDiscId || null, newUserId || null, newTeamId || null, existing.id);

      await db.prepare('DELETE FROM players WHERE id = ?').run(player.id);
      return res.json({ ok: true, merged: true, id: existing.id, name: existing.name });
    }
  }

  const team_id    = req.body.team_id    !== undefined ? (req.body.team_id || null)             : player.team_id;
  const is_rostered = req.body.is_rostered !== undefined ? Number(req.body.is_rostered)         : player.is_rostered;
  const position   = req.body.position   !== undefined ? (req.body.position || null)            : player.position;
  const number     = req.body.number     !== undefined ? (req.body.number || null)              : player.number;
  const discord    = req.body.discord    !== undefined ? (req.body.discord || null)             : player.discord;
  const discord_id = req.body.discord_id !== undefined ? (req.body.discord_id || null)          : player.discord_id;
  // user_id: allow explicit null to unlink, or a valid user id to link
  let user_id = player.user_id;
  if (req.body.user_id !== undefined) {
    if (req.body.user_id === null || req.body.user_id === '' || req.body.user_id === 0) {
      user_id = null;
    } else {
      const uid = Number(req.body.user_id);
      if (!isNaN(uid) && uid > 0) {
        const userExists = await db.prepare('SELECT id FROM users WHERE id = ?').get(uid);
        if (!userExists) return res.status(400).json({ error: 'User not found' });
        user_id = uid;
      }
    }
  }
  await db.prepare('UPDATE players SET name=?, team_id=?, is_rostered=?, position=?, number=?, discord=?, discord_id=?, user_id=? WHERE id=?')
    .run(name, team_id, is_rostered, position, number, discord, discord_id, user_id, req.params.id);
  res.json({ ok: true });
});

// ── Games ──────────────────────────────────────────────────────────────────

function gameWinnerSide(game) {
  if ((game.status === 'forfeit' || game.is_forfeit) && ['home', 'away'].includes(game.forfeit_winner)) return game.forfeit_winner;
  return game.home_score > game.away_score ? 'home' : game.away_score > game.home_score ? 'away' : null;
}

function gameWinnerSql(alias = '') {
  const p = alias ? `${alias}.` : '';
  return `(CASE WHEN (${p}status = 'forfeit' OR COALESCE(${p}is_forfeit, 0) = 1) AND ${p}forfeit_winner = 'home' THEN ${p}home_team_id
    WHEN (${p}status = 'forfeit' OR COALESCE(${p}is_forfeit, 0) = 1) AND ${p}forfeit_winner = 'away' THEN ${p}away_team_id
    WHEN ${p}home_score > ${p}away_score THEN ${p}home_team_id
    WHEN ${p}away_score > ${p}home_score THEN ${p}away_team_id ELSE NULL END)`;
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

/** Validate and normalise a game_time string (HH:MM local wall time) or return null. */
function parseGameTime(t) {
  return t && /^\d{2}:\d{2}$/.test(t) ? t : null;
}

app.get('/api/games', async (req, res) => {
  const seasonId = req.query.season_id ? Number(req.query.season_id) : null;
  const status   = req.query.status   || null;
  const limit    = req.query.limit    ? Math.min(Number(req.query.limit), 100) : null;
  const order    = String(req.query.order || '').toLowerCase() === 'desc' ? 'DESC' : 'ASC';
  const conditions = [];
  const params = [];
  if (seasonId) { conditions.push('g.season_id = ?'); params.push(seasonId); }
  if (status === 'final') { conditions.push("g.status IN ('complete','forfeit')"); }
  else if (status) { conditions.push('g.status = ?'); params.push(status); }
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const limitClause = limit ? `LIMIT ${limit}` : '';
  const games = await db.prepare(`
    SELECT g.*, ht.name AS home_team_name, ht.logo_url AS home_logo,
      ht.ea_club_id AS home_ea_club_id,
      at.name AS away_team_name, at.logo_url AS away_logo,
      at.ea_club_id AS away_ea_club_id,
      ps.round_number AS playoff_round_number
    FROM games g
    JOIN teams ht ON g.home_team_id = ht.id
    JOIN teams at ON g.away_team_id = at.id
    LEFT JOIN playoff_series ps ON g.playoff_series_id = ps.id
    ${where} ORDER BY g.date ${order}, g.id ${order} ${limitClause}
  `).all(...params);
  for (const g of games) {
    if (g.home_score != null && g.away_score != null && g.status === 'complete' && !g.is_forfeit) {
      const capped = capScoreDifferential(g.home_score, g.away_score);
      g.home_score = capped.home_score;
      g.away_score = capped.away_score;
    }
  }
  res.json(games);
});

app.post('/api/games', requireAdmin, async (req, res) => {
  const { home_team_id, away_team_id, home_score, away_score, date, season_id, status, is_overtime, is_forfeit, playoff_series_id, game_time, forfeit_winner } = req.body;
  if (!home_team_id || !away_team_id || !date) return res.status(400).json({ error: 'home_team_id, away_team_id, and date are required' });
  const gameStatus = (status === 'complete' || status === 'forfeit') ? status : 'scheduled';
  const ot = is_overtime ? 1 : 0;
  const forfeit = is_forfeit !== undefined ? (is_forfeit ? 1 : 0) : (gameStatus === 'forfeit' ? 1 : 0);
  if (forfeit_winner != null && (!['home', 'away'].includes(forfeit_winner) || !(gameStatus === 'forfeit' || forfeit))) {
    return res.status(400).json({ error: 'forfeit_winner must be home or away for a forfeit game' });
  }
  let psi = playoff_series_id ? Number(playoff_series_id) : null;
  const gt = parseGameTime(game_time);
  let hScore = parseInt(home_score, 10) || 0;
  let aScore = parseInt(away_score, 10) || 0;
  if (gameStatus === 'complete' && !forfeit) {
    const capped = capScoreDifferential(hScore, aScore);
    hScore = capped.home_score;
    aScore = capped.away_score;
  }

  // Playoff season: attach to the open series between these two teams
  if (!psi && season_id) {
    const seasonRow = await db.prepare('SELECT is_playoff FROM seasons WHERE id = ?').get(season_id);
    if (seasonRow && seasonRow.is_playoff) {
      const ser = await db.prepare(`
        SELECT ps.id FROM playoff_series ps JOIN playoffs pl ON ps.playoff_id = pl.id
        WHERE pl.playoff_season_id = ? AND ps.winner_id IS NULL
          AND ((ps.high_seed_id = ? AND ps.low_seed_id = ?) OR (ps.high_seed_id = ? AND ps.low_seed_id = ?))
        ORDER BY ps.round_number DESC LIMIT 1
      `).get(season_id, home_team_id, away_team_id, away_team_id, home_team_id);
      if (ser) psi = ser.id;
    }
  }

  // A result for a series fills the next unplayed slot so games stay in the order entered
  if (psi && gameStatus !== 'scheduled') {
    const slot = await db.prepare(
      "SELECT id FROM games WHERE playoff_series_id = ? AND status = 'scheduled' ORDER BY series_game_number NULLS LAST, date, game_time, id LIMIT 1"
    ).get(psi);
    if (slot) {
      await db.prepare(
        'UPDATE games SET home_team_id = ?, away_team_id = ?, home_score = ?, away_score = ?, date = ?, status = ?, is_overtime = ?, is_forfeit = ?, game_time = COALESCE(?, game_time), forfeit_winner = ? WHERE id = ?'
      ).run(home_team_id, away_team_id, hScore, aScore, date, gameStatus, ot, forfeit, gt, forfeit_winner || null, slot.id);
      await recomputeSeriesWins(psi);
      return res.status(201).json({ id: slot.id, home_team_id, away_team_id, home_score: hScore, away_score: aScore, date, status: gameStatus, season_id: season_id || null, is_overtime: ot, is_forfeit: forfeit, playoff_series_id: psi, game_time: gt, forfeit_winner: forfeit_winner || null });
    }
  }
  const result = await db.prepare(
    'INSERT INTO games (home_team_id, away_team_id, home_score, away_score, date, status, season_id, is_overtime, is_forfeit, playoff_series_id, game_time, forfeit_winner) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
  ).run(home_team_id, away_team_id, hScore, aScore, date, gameStatus, season_id || null, ot, forfeit, psi, gt, forfeit_winner || null);
  if (psi && gameStatus !== 'scheduled') await recomputeSeriesWins(psi);
  res.status(201).json({ id: result.lastInsertRowid, home_team_id, away_team_id, home_score: hScore, away_score: aScore, date, status: gameStatus, season_id: season_id || null, is_overtime: ot, is_forfeit: forfeit, playoff_series_id: psi, game_time: gt, forfeit_winner: forfeit_winner || null });
});

app.delete('/api/games/:id', requireAdmin, async (req, res) => {
  await db.prepare('DELETE FROM game_player_stats WHERE game_id = ?').run(req.params.id);
  const result = await db.prepare('DELETE FROM games WHERE id = ?').run(req.params.id);
  if (result.changes === 0) return res.status(404).json({ error: 'Game not found' });
  res.json({ deleted: true });
});

app.patch('/api/games/:id', requireAdmin, async (req, res) => {
  if (req.body.player_stats) {
    for (const players of [req.body.player_stats.home_players, req.body.player_stats.away_players]) {
      if (players !== undefined && !Array.isArray(players)) return res.status(400).json({ error: 'Player stats must be a list' });
      const seen = new Set();
      for (const p of players || []) {
        const name = typeof p?.name === 'string' ? p.name.trim().toLowerCase() : '';
        if (!name) return res.status(400).json({ error: 'Player name is required' });
        const key = `${name}:${String(p.position || '').toUpperCase() === 'G' ? 'goalie' : 'skater'}`;
        if (seen.has(key)) return res.status(400).json({ error: `Duplicate game stats for ${p.name}` });
        seen.add(key);
      }
    }
  }
  let effectiveSeries = null, status;
  try {
    await db.transaction(async tx => {
      const game = await tx.prepare('SELECT * FROM games WHERE id = ? FOR UPDATE').get(req.params.id);
      if (!game) { const err = new Error('Game not found'); err.status = 404; throw err; }
      let home_score = game.home_score, away_score = game.away_score;
      const ea_match_id = req.body.ea_match_id !== undefined ? req.body.ea_match_id : game.ea_match_id;
      status = req.body.status !== undefined ? req.body.status : game.status;
      const season_id = req.body.season_id !== undefined ? req.body.season_id : game.season_id;
      const is_overtime = req.body.is_overtime !== undefined ? (req.body.is_overtime ? 1 : 0) : (game.is_overtime || 0);
      const is_forfeit  = req.body.is_forfeit !== undefined ? (req.body.is_forfeit ? 1 : 0) : (status === 'forfeit' ? 1 : (req.body.status !== undefined ? 0 : (game.is_forfeit || 0)));
      const isForfeitGame = status === 'forfeit' || is_forfeit === 1;
      let forfeit_winner = isForfeitGame ? (req.body.forfeit_winner !== undefined ? req.body.forfeit_winner : ((game.status === 'forfeit' || game.is_forfeit) ? game.forfeit_winner : null)) : null;
      if (forfeit_winner != null && !['home', 'away'].includes(forfeit_winner)) {
        const err = new Error('forfeit_winner must be home or away'); err.status = 400; throw err;
      }
      const date = req.body.date !== undefined ? req.body.date : game.date;
      const game_time = req.body.game_time !== undefined ? parseGameTime(req.body.game_time) : game.game_time;
      const home_shots = req.body.home_shots !== undefined ? (req.body.home_shots != null ? parseInt(req.body.home_shots, 10) : null) : (game.home_shots ?? null);
      const away_shots = req.body.away_shots !== undefined ? (req.body.away_shots != null ? parseInt(req.body.away_shots, 10) : null) : (game.away_shots ?? null);
      if (req.body.home_score !== undefined) {
        home_score = parseInt(req.body.home_score, 10);
        if (isNaN(home_score) || home_score < 0 || home_score > 99) { const err = new Error('home_score must be 0–99'); err.status = 400; throw err; }
      }
      if (req.body.away_score !== undefined) {
        away_score = parseInt(req.body.away_score, 10);
        if (isNaN(away_score) || away_score < 0 || away_score > 99) { const err = new Error('away_score must be 0–99'); err.status = 400; throw err; }
      }
      if (status === 'complete' && !isForfeitGame) {
        // Final score can never be lower than the goals credited to that team's players
        let homeGoals = 0, awayGoals = 0;
        if (req.body.player_stats) {
          const sum = (l) => (l || []).reduce((n, p) => n + (Number(p.goals) || 0), 0);
          homeGoals = sum(req.body.player_stats.home_players);
          awayGoals = sum(req.body.player_stats.away_players);
        } else {
          const rows = await tx.prepare('SELECT team_id, COALESCE(SUM(goals),0) AS g FROM game_player_stats WHERE game_id = ? GROUP BY team_id').all(req.params.id);
          for (const r of rows) {
            if (r.team_id === game.home_team_id) homeGoals = Number(r.g) || 0;
            else if (r.team_id === game.away_team_id) awayGoals = Number(r.g) || 0;
          }
        }
        if (ea_match_id && req.body.player_stats && homeGoals + awayGoals > 0) {
          // EA team scores are sometimes wrong (e.g. 3-0 defaults); player goals are authoritative
          home_score = homeGoals;
          away_score = awayGoals;
        } else {
          home_score = Math.max(home_score, homeGoals);
          away_score = Math.max(away_score, awayGoals);
        }
      }
      if (status === 'complete' && !isForfeitGame) {
        const capped = capScoreDifferential(home_score, away_score);
        home_score = capped.home_score;
        away_score = capped.away_score;
      }
      await tx.prepare('UPDATE games SET home_score=?, away_score=?, ea_match_id=?, status=?, season_id=?, is_overtime=?, is_forfeit=?, date=?, game_time=?, home_shots=?, away_shots=?, forfeit_winner=? WHERE id=?')
        .run(home_score, away_score, ea_match_id, status, season_id, is_overtime, is_forfeit, date, game_time, home_shots, away_shots, forfeit_winner, req.params.id);

      // Auto-update the playoff series bracket whenever a playoff game is completed or updated
      if ((['complete', 'forfeit'].includes(status) || ['complete', 'forfeit'].includes(game.status)) &&
          (status !== game.status || home_score !== game.home_score || away_score !== game.away_score ||
           is_forfeit !== (game.is_forfeit || 0) || forfeit_winner !== (game.forfeit_winner || null))) {
        effectiveSeries = game.playoff_series_id;
      }
      if (req.body.player_stats) {
        const { home_players, away_players } = req.body.player_stats;
        await tx.prepare('DELETE FROM game_player_stats WHERE game_id = ?').run(req.params.id);
        const ins = tx.prepare(`INSERT INTO game_player_stats
          (game_id,team_id,player_name,position,
           overall_rating,offensive_rating,defensive_rating,team_play_rating,
           goals,assists,shots,shot_attempts,hits,plus_minus,pim,blocked_shots,takeaways,giveaways,
           possession_secs,pass_attempts,pass_completions,pass_pct,
           faceoff_wins,faceoff_losses,pp_goals,sh_goals,gwg,penalties_drawn,
           deflections,interceptions,hat_tricks,toi,
           saves,save_pct,goals_against,shots_against,
           goalie_wins,goalie_losses,goalie_otw,goalie_otl,
           shutouts,penalty_shot_attempts,penalty_shot_ga,breakaway_shots,breakaway_saves,
           saucer_passes,pk_clears,desperation_saves,poke_check_saves)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        `);
        // Goalie W/L/OTW/OTL/SO are derived from the game outcome, not the EA API
        const homeWon = isForfeitGame && forfeit_winner ? forfeit_winner === 'home' : home_score > away_score;
        const awayWon = isForfeitGame && forfeit_winner ? forfeit_winner === 'away' : away_score > home_score;
        const saveList = async (players, teamId, teamWon, teamLost) => {
          for (const p of (players || [])) {
            await ensurePlayerRecord(p.name, p.position);
            const isGoalie = (p.position || '').toUpperCase() === 'G';
            let goalieWins = 0, goalieLosses = 0, goalieOtw = 0, goalieOtl = 0, shutouts = 0;
            if (isGoalie) {
              shutouts = (p.goalsAgainst || 0) === 0 ? 1 : 0;
              if (teamWon) {
                if (is_overtime) { goalieOtw = 1; } else { goalieWins = 1; }
              } else if (teamLost) {
                if (is_overtime) { goalieOtl = 1; } else { goalieLosses = 1; }
              }
            }
            const off = Number(p.offensiveRating) || 0;
            const def = Number(p.defensiveRating) || 0;
            const tpl = Number(p.teamPlayRating) || 0;
            let ovr = Number(p.overallRating) || 0;
            if (!ovr && (off > 0 || def > 0 || tpl > 0)) {
              ovr = Math.round((off + def + tpl) / 3);
            }
            await ins.run(
              req.params.id, teamId, p.name, p.position,
              ovr, off, def, tpl,
              p.goals||0, p.assists||0, p.shots||0, p.shotAttempts||0, p.hits||0, p.plusMinus||0, p.pim||0,
              p.blockedShots||0, p.takeaways||0, p.giveaways||0,
              p.possessionSecs||0, p.passAttempts||0, p.passCompletions||0, p.passPct||null,
              p.faceoffWins||0, p.faceoffLosses||0,
              p.ppGoals||0, p.shGoals||0, p.gwg||0, p.penaltiesDrawn||0,
              p.deflections||0, p.interceptions||0, p.hatTricks||0, p.toi||0,
              p.saves||0, p.savesPct||null, p.goalsAgainst||0, p.shotsAgainst||0,
              goalieWins, goalieLosses, goalieOtw, goalieOtl,
              shutouts, p.penaltyShotAttempts||0, p.penaltyShotGa||0,
              p.breakawayShots||0, p.breakawaySaves||0,
              p.saucerPasses||0, p.pkClears||0, p.desperationSaves||0, p.pokeCheckSaves||0
            );
          }
        };
        await saveList(home_players, game.home_team_id, homeWon, awayWon);
        await saveList(away_players, game.away_team_id, awayWon, homeWon);
      }
      if (req.body.ea_match_id === null && !req.body.player_stats) {
        await tx.prepare('DELETE FROM game_player_stats WHERE game_id = ?').run(req.params.id);
      } else if (!req.body.player_stats && (isForfeitGame || game.status === 'forfeit' || game.is_forfeit)) {
        const winner = isForfeitGame && forfeit_winner ? forfeit_winner : (home_score > away_score ? 'home' : away_score > home_score ? 'away' : null);
        const winnerId = winner === 'home' ? game.home_team_id : winner === 'away' ? game.away_team_id : null;
        const loserId = winner === 'home' ? game.away_team_id : winner === 'away' ? game.home_team_id : null;
        await tx.prepare(`UPDATE game_player_stats SET
            goalie_wins = CASE WHEN team_id = ? AND ? = 0 THEN 1 ELSE 0 END,
            goalie_losses = CASE WHEN team_id = ? AND ? = 0 THEN 1 ELSE 0 END,
            goalie_otw = CASE WHEN team_id = ? AND ? = 1 THEN 1 ELSE 0 END,
            goalie_otl = CASE WHEN team_id = ? AND ? = 1 THEN 1 ELSE 0 END
            WHERE game_id = ? AND UPPER(position) = 'G'`)
          .run(winnerId, is_overtime, loserId, is_overtime, winnerId, is_overtime, loserId, is_overtime, req.params.id);
      }
    });
  } catch (err) {
    if (!err.status) console.error('[game update]', err);
    return res.status(err.status || 500).json({ error: err.status ? err.message : `Failed to save game: ${err.message}` });
  }
  if (effectiveSeries) {
    await recomputeSeriesWins(effectiveSeries);
  }
  res.json({ updated: true });
});

// ── Saved game stats ───────────────────────────────────────────────────────

app.get('/api/games/:id/stats', async (req, res) => {
  const [game, stats] = await Promise.all([
    db.prepare(`
      SELECT g.*, ht.name AS home_team_name, ht.logo_url AS home_logo,
        ht.color1 AS home_color1, ht.color2 AS home_color2,
        at.name AS away_team_name, at.logo_url AS away_logo,
        at.color1 AS away_color1, at.color2 AS away_color2
      FROM games g JOIN teams ht ON g.home_team_id = ht.id JOIN teams at ON g.away_team_id = at.id
      WHERE g.id = ?
    `).get(req.params.id),
    db.prepare('SELECT * FROM game_player_stats WHERE game_id = ? ORDER BY position, goals DESC').all(req.params.id),
  ]);
  if (!game) return res.status(404).json({ error: 'Game not found' });
  const capped = (game.home_score != null && game.away_score != null && game.status === 'complete' && !game.is_forfeit)
    ? capScoreDifferential(game.home_score, game.away_score)
    : { home_score: game.home_score, away_score: game.away_score };
  let series = null;
  if (game.playoff_series_id) {
    const sGames = numberSeriesGames(await db.prepare(
      'SELECT g.id, g.date, g.game_time, g.series_game_number, g.home_team_id, g.away_team_id, g.home_score, g.away_score, g.status, g.is_forfeit, g.forfeit_winner, pl.series_length FROM games g JOIN playoff_series ps ON g.playoff_series_id = ps.id JOIN playoffs pl ON ps.playoff_id = pl.id WHERE g.playoff_series_id = ?'
    ).all(game.playoff_series_id));
    const idx = sGames.findIndex(g => g.id === game.id);
    if (idx >= 0) {
      const abbr = async id => (await db.prepare('SELECT abbreviation, name FROM teams WHERE id = ?').get(id)) || {};
      const wins = { [game.home_team_id]: 0, [game.away_team_id]: 0 };
      sGames.slice(0, idx + 1).forEach(g => {
        if (!['complete', 'forfeit'].includes(g.status)) return;
        const w = gameWinnerSide(g);
        if (w) wins[w === 'home' ? g.home_team_id : g.away_team_id]++;
      });
      const [ha, aa] = [await abbr(game.home_team_id), await abbr(game.away_team_id)];
      const hw = wins[game.home_team_id], aw = wins[game.away_team_id];
      const need = Math.ceil((sGames[0].series_length || 7) / 2);
      const label = t => t.abbreviation || t.name;
      let text;
      if (hw === aw) text = `Series Tied ${hw}-${aw}`;
      else {
        const lead = hw > aw ? ha : aa, hi = Math.max(hw, aw), lo = Math.min(hw, aw);
        text = `${label(lead)} ${hi >= need ? 'Wins' : 'Leads'} Series ${hi}-${lo}`;
      }
      series = { game_number: sGames[idx].game_number, text };
    }
  }
  res.json({
    game: {
      series,
      id: game.id, date: game.date, game_time: game.game_time || null, status: game.status, season_id: game.season_id, is_overtime: game.is_overtime,
      is_forfeit: game.is_forfeit || 0,
      forfeit_winner: game.forfeit_winner || null,
      home_team: { id: game.home_team_id, name: game.home_team_name, logo_url: game.home_logo, color1: game.home_color1 || null, color2: game.home_color2 || null },
      away_team: { id: game.away_team_id, name: game.away_team_name, logo_url: game.away_logo, color1: game.away_color1 || null, color2: game.away_color2 || null },
      home_score: capped.home_score, away_score: capped.away_score,
      raw_home_score: game.home_score, raw_away_score: game.away_score, ea_match_id: game.ea_match_id,
      home_shots: game.home_shots ?? null, away_shots: game.away_shots ?? null,
    },
    home_players: stats.filter(s => s.team_id === game.home_team_id),
    away_players: stats.filter(s => s.team_id === game.away_team_id),
    has_stats: stats.length > 0,
  });
});

// Rookie watch: players with at most 5 games in this league type before the season
app.get('/api/stats/rookies', async (req, res) => {
  const seasonId = Number(req.query.season_id);
  if (!seasonId) return res.json({ names: [] });
  const rows = await rookieEligibility(db, seasonId);
  res.json({ names: rows.map(r => r.name) });
});

// ── League stats leaders ───────────────────────────────────────────────────

app.get('/api/stats/leaders', async (req, res) => {
  const seasonId = req.query.season_id ? Number(req.query.season_id) : null;
  const leagueType = req.query.league_type || null;
  const isPlayoff = req.query.is_playoff; // '0' = regular only, '1' = playoff only

  let sf = '';
  let extraJoin = '';
  const p = [];
  let rosterSub = '';
  const rosterParams = [];

  if (seasonId) {
    sf = 'AND g.season_id = ?';
    p.push(seasonId);
    // Season-scoped roster mapping: use season_rosters so profile/admin season
    // assignments drive team badges even when current roster is FA.
    rosterSub = `(
      SELECT DISTINCT ON (LOWER(BTRIM(p.name))) p.name, sr.team_id, p.position
      FROM season_rosters sr
      JOIN players p ON p.id = sr.player_id
      WHERE sr.season_id = ? AND sr.team_id IS NOT NULL
      ORDER BY LOWER(BTRIM(p.name)), (p.user_id IS NOT NULL) DESC, p.id DESC
    ) rp`;
    rosterParams.push(seasonId);
  } else if (leagueType) {
    // All-time query filtered by league type and optionally regular/playoff
    extraJoin = 'LEFT JOIN seasons s ON g.season_id = s.id';
    sf = 'AND s.league_type = ?';
    p.push(leagueType);
    if (isPlayoff === '1') {
      sf += ' AND g.playoff_series_id IS NOT NULL';
    } else if (isPlayoff === '0') {
      sf += ' AND g.playoff_series_id IS NULL';
    }
  }

  // Goalie stats min GP setting
  const minGPRow = await db.prepare("SELECT value FROM settings WHERE key = 'goalie_stats_min_gp'").get();
  const goalieStatsMinGP = minGPRow ? (parseInt(minGPRow.value, 10) || 5) : 5;

  // Current-team subquery: pick the rostered player record per name (prefer user-linked row, then highest id)
  if (!rosterSub) {
    rosterSub = `(
      SELECT DISTINCT ON (LOWER(BTRIM(name))) name, team_id, position FROM players
      WHERE is_rostered = 1
      ORDER BY LOWER(BTRIM(name)), (user_id IS NOT NULL) DESC, id DESC
    ) rp`;
  }

  const skatersPromise = db.prepare(`
    SELECT
      COALESCE(MAX(rp.name), MAX(BTRIM(gps.player_name))) AS name,
      MAX(rp.team_id) AS team_id,
      MAX(COALESCE(t.name, 'FA')) AS team_name,
      MAX(t.logo_url) AS team_logo,
      MAX(t.color1) AS team_color1,
      MAX(t.color2) AS team_color2,
      COALESCE(MAX(rp.position), MAX(u.position), MODE() WITHIN GROUP (ORDER BY gps.position)) AS position,
      COUNT(DISTINCT gps.game_id) AS gp,
      ${ratingAggregate(false)},
      ROUND(AVG(NULLIF(gps.offensive_rating,0)),0)  AS offensive_rating,
      ROUND(AVG(NULLIF(gps.defensive_rating,0)),0)  AS defensive_rating,
      ROUND(AVG(NULLIF(gps.team_play_rating,0)),0)  AS team_play_rating,
      SUM(gps.goals) AS goals, SUM(gps.assists) AS assists,
      SUM(gps.goals + gps.assists) AS points,
      SUM(gps.plus_minus) AS plus_minus,
      SUM(gps.shots) AS shots, SUM(gps.shot_attempts) AS shot_attempts, SUM(gps.hits) AS hits,
      SUM(gps.pim) AS pim, SUM(gps.pp_goals) AS pp_goals,
      SUM(gps.sh_goals) AS sh_goals, SUM(gps.gwg) AS gwg,
      SUM(gps.toi) AS toi,
      CASE WHEN COUNT(DISTINCT gps.game_id) > 0
        THEN ROUND(CAST(SUM(gps.possession_secs) AS NUMERIC)/COUNT(DISTINCT gps.game_id),0)
        ELSE 0 END AS apt,
      SUM(gps.penalties_drawn) AS penalties_drawn,
      SUM(gps.faceoff_wins) AS faceoff_wins,
      SUM(gps.faceoff_wins + gps.faceoff_losses) AS faceoff_total,
      SUM(gps.blocked_shots) AS blocked_shots,
      CASE WHEN SUM(gps.faceoff_wins + gps.faceoff_losses) > 0
        THEN ROUND(SUM(gps.faceoff_wins)*100.0/SUM(gps.faceoff_wins+gps.faceoff_losses),1)
        ELSE NULL END AS fow_pct,
      CASE WHEN SUM(gps.shots) > 0
        THEN ROUND(SUM(gps.goals)*100.0/SUM(gps.shots),1)
        ELSE NULL END AS shot_pct,
      SUM(gps.deflections) AS deflections,
      SUM(gps.interceptions) AS interceptions,
      SUM(gps.giveaways) AS giveaways,
      SUM(gps.takeaways) AS takeaways,
      SUM(gps.pass_attempts) AS pass_attempts,
      SUM(gps.pass_completions) AS pass_completions,
      CASE WHEN SUM(gps.pass_attempts) > 0
        THEN ROUND(SUM(gps.pass_completions)*100.0/SUM(gps.pass_attempts),1)
        ELSE NULL END AS pass_pct_calc,
      SUM(gps.hat_tricks) AS hat_tricks,
      SUM(gps.saucer_passes) AS saucer_passes,
      SUM(gps.pk_clears) AS pk_clears,
      SUM(CASE WHEN gps.team_id = ${gameWinnerSql('g')} THEN 1 ELSE 0 END) AS player_wins,
      SUM(CASE WHEN gps.team_id IN (g.home_team_id, g.away_team_id) AND gps.team_id <> ${gameWinnerSql('g')}
               AND (g.is_overtime IS NULL OR g.is_overtime = 0) THEN 1 ELSE 0 END) AS player_losses,
      SUM(CASE WHEN gps.team_id IN (g.home_team_id, g.away_team_id) AND gps.team_id <> ${gameWinnerSql('g')}
               AND g.is_overtime = 1 THEN 1 ELSE 0 END) AS player_otl,
      ROUND(CAST(SUM(CASE WHEN gps.team_id = g.home_team_id THEN g.home_score ELSE g.away_score END) AS NUMERIC) / NULLIF(COUNT(DISTINCT gps.game_id), 0), 2) AS goal_support
    FROM game_player_stats gps
    JOIN games g ON gps.game_id = g.id
    ${extraJoin}
    LEFT JOIN ${rosterSub} ON LOWER(BTRIM(rp.name)) = LOWER(BTRIM(gps.player_name))
    LEFT JOIN teams t ON t.id = rp.team_id
    LEFT JOIN LATERAL (
      SELECT position FROM users WHERE LOWER(BTRIM(username)) = LOWER(BTRIM(gps.player_name)) ORDER BY id DESC LIMIT 1
    ) u ON true
    WHERE gps.position != 'G' AND g.status IN ('complete','forfeit') ${sf}
    GROUP BY LOWER(BTRIM(gps.player_name)) ORDER BY points DESC, goals DESC
  `).all(...rosterParams, ...p);

  const goaliesPromise = db.prepare(`
    SELECT
      COALESCE(MAX(rp.name), MAX(BTRIM(gps.player_name))) AS name,
      MAX(rp.team_id) AS team_id,
      MAX(COALESCE(t.name, 'FA')) AS team_name,
      MAX(t.logo_url) AS team_logo,
      MAX(t.color1) AS team_color1,
      MAX(t.color2) AS team_color2,
      COUNT(DISTINCT gps.game_id) AS gp,
      SUM(gps.goals) AS goals, SUM(gps.assists) AS assists,
      SUM(gps.shots_against) AS shots_against,
      SUM(gps.goals_against) AS goals_against,
      SUM(gps.saves) AS saves,
      CASE WHEN SUM(gps.shots_against) > 0
        THEN ROUND(CAST(SUM(gps.saves) AS NUMERIC)/SUM(gps.shots_against),3)
        ELSE NULL END AS save_pct,
      CASE WHEN SUM(gps.toi) > 0
        THEN ROUND(SUM(gps.goals_against)*3600.0/SUM(gps.toi),2)
        ELSE NULL END AS gaa,
      SUM(gps.toi) AS toi,
      SUM(gps.shutouts) AS shutouts,
      SUM(gps.penalty_shot_attempts) AS penalty_shot_attempts,
      SUM(gps.penalty_shot_ga) AS penalty_shot_ga,
      SUM(gps.breakaway_shots) AS breakaway_shots,
      SUM(gps.breakaway_saves) AS breakaway_saves,
      SUM(gps.desperation_saves) AS desperation_saves,
      SUM(gps.poke_check_saves) AS poke_check_saves,
      SUM(CASE WHEN gps.team_id = ${gameWinnerSql('g')} THEN 1 ELSE 0 END) AS goalie_wins,
      SUM(CASE WHEN gps.team_id IN (g.home_team_id, g.away_team_id) AND gps.team_id <> ${gameWinnerSql('g')}
                   AND (g.is_overtime IS NULL OR g.is_overtime = 0) THEN 1 ELSE 0 END) AS goalie_losses,
      0 AS goalie_otw,
      SUM(CASE WHEN gps.team_id IN (g.home_team_id, g.away_team_id) AND gps.team_id <> ${gameWinnerSql('g')}
                   AND g.is_overtime = 1 THEN 1 ELSE 0 END) AS goalie_otl,
      ${ratingAggregate(true)},
      ROUND(AVG(NULLIF(gps.offensive_rating,0)),0)  AS offensive_rating,
      ROUND(AVG(NULLIF(gps.defensive_rating,0)),0)  AS defensive_rating,
      ROUND(AVG(NULLIF(gps.team_play_rating,0)),0)  AS team_play_rating,
      ROUND(CAST(SUM(CASE WHEN gps.team_id = g.home_team_id THEN g.home_score ELSE g.away_score END) AS NUMERIC) / NULLIF(COUNT(DISTINCT gps.game_id), 0), 2) AS goal_support
    FROM game_player_stats gps
    JOIN games g ON gps.game_id = g.id
    ${extraJoin}
    LEFT JOIN ${rosterSub} ON LOWER(BTRIM(rp.name)) = LOWER(BTRIM(gps.player_name))
    LEFT JOIN teams t ON t.id = rp.team_id
    WHERE gps.position = 'G' AND g.status IN ('complete','forfeit') ${sf}
    GROUP BY LOWER(BTRIM(gps.player_name)) ORDER BY save_pct DESC
  `).all(...rosterParams, ...p);

  const [skaters, goalies] = await Promise.all([skatersPromise, goaliesPromise]);

  // Compute S/G (shots against per game) for goalies
  for (const g of goalies) {
    g.shots_per_game = g.gp > 0 ? Math.round((g.shots_against / g.gp) * 10) / 10 : null;
  }

  // If a specific season was requested and it has no game_player_stats,
  // fall back to season_player_stats (imported historical data).
  if (seasonId && skaters.length === 0 && goalies.length === 0) {
    const histSkatersPromise = db.prepare(`
      SELECT sps.player_name AS name,
        sps.team_id, COALESCE(t.name,'FA') AS team_name,
        t.logo_url AS team_logo, t.color1 AS team_color1, t.color2 AS team_color2,
        sps.position, sps.games_played AS gp,
        sps.goals, sps.assists, (sps.goals+sps.assists) AS points,
        sps.plus_minus, sps.shots, 0 AS hits, sps.pim,
        sps.pp_goals, sps.sh_goals, sps.gwg, 0 AS toi, 0 AS apt,
        0 AS penalties_drawn, 0 AS faceoff_wins, 0 AS faceoff_total,
        0 AS blocked_shots, NULL AS fow_pct, NULL AS shot_pct, NULL AS pass_pct_calc,
        0 AS deflections, 0 AS interceptions, 0 AS giveaways, 0 AS takeaways,
        0 AS pass_attempts, 0 AS pass_completions, 0 AS hat_tricks,
        0 AS overall_rating, 0 AS offensive_rating, 0 AS defensive_rating, 0 AS team_play_rating,
        0 AS shot_attempts, 0 AS saucer_passes, 0 AS pk_clears,
        0 AS player_wins, 0 AS player_losses, 0 AS player_otl,
        0 AS goal_support
      FROM season_player_stats sps
      LEFT JOIN teams t ON t.id = sps.team_id
      WHERE sps.season_id = ? AND (sps.position IS NULL OR sps.position != 'G')
      ORDER BY points DESC, goals DESC
    `).all(seasonId);
    const histGoaliesPromise = db.prepare(`
      SELECT sps.player_name AS name,
        sps.team_id, COALESCE(t.name,'FA') AS team_name,
        t.logo_url AS team_logo, t.color1 AS team_color1, t.color2 AS team_color2,
        sps.games_played AS gp, sps.goals, sps.assists,
        sps.saves, sps.save_pct, sps.goals_against,
        0 AS shots_against, sps.gaa, 0 AS toi, sps.shutouts,
        sps.goalie_wins, sps.goalie_losses, 0 AS goalie_otw, 0 AS goalie_otl,
        0 AS penalty_shot_attempts, 0 AS penalty_shot_ga,
        0 AS breakaway_shots, 0 AS breakaway_saves,
        0 AS desperation_saves, 0 AS poke_check_saves,
        0 AS overall_rating, 0 AS offensive_rating, 0 AS defensive_rating, 0 AS team_play_rating,
        NULL AS shots_per_game, 0 AS goal_support
      FROM season_player_stats sps
      LEFT JOIN teams t ON t.id = sps.team_id
      WHERE sps.season_id = ? AND sps.position = 'G'
      ORDER BY sps.save_pct DESC
    `).all(seasonId);
    const [histSkaters, histGoalies] = await Promise.all([histSkatersPromise, histGoaliesPromise]);
    return res.json({ skaters: histSkaters, goalies: histGoalies });
  }

  res.json({ skaters, goalies });
});

app.get('/api/admin/unrostered-stats', requireOwner, async (req, res) => {
  const rows = await db.prepare(`
    SELECT gps.player_name, MAX(t.name) AS team_name, MAX(t.id) AS team_id,
      COUNT(DISTINCT gps.game_id) AS game_count
    FROM game_player_stats gps
    JOIN teams t ON gps.team_id = t.id
    JOIN games g ON gps.game_id = g.id
    LEFT JOIN players p ON p.name = gps.player_name AND p.team_id = gps.team_id AND p.is_rostered = 1
    WHERE g.status IN ('complete','forfeit') AND p.id IS NULL
    GROUP BY gps.player_name, gps.team_id
    ORDER BY MAX(t.name), gps.player_name
  `).all();
  res.json(rows);
});

async function loadPlayerOfWeekRows(seasonIds) {
  if (!seasonIds.length) return [];
  return db.prepare(`SELECT g.id AS game_id, g.date AS game_date, g.game_time, g.status AS game_status,
    g.season_id, g.playoff_series_id, gps.*, t.name AS team_name,
    t.logo_url AS team_logo_url, t.color1 AS team_color1, t.color2 AS team_color2
    FROM games g
    LEFT JOIN game_player_stats gps ON gps.game_id = g.id
    LEFT JOIN teams t ON t.id = gps.team_id
    WHERE g.season_id = ANY(?) AND g.status IN ('complete','forfeit') AND g.playoff_series_id IS NULL
    ORDER BY g.date, g.game_time, g.id, gps.id`).all(seasonIds);
}

app.get('/api/player-of-week', async (req, res) => {
  const id = req.query.season_id;
  if (typeof id !== 'string' || !/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(Number(id))) {
    return res.status(400).json({ error: 'A valid season_id is required' });
  }
  try {
    const season = await db.prepare(`SELECT s.id, s.is_playoff, s.parent_season_id, s.is_disabled, s.is_active,
      p.season_id AS playoff_parent_id FROM seasons s LEFT JOIN playoffs p ON p.playoff_season_id = s.id
      WHERE s.id = ?`).get(Number(id));
    if (!season || season.is_disabled) return res.status(404).json({ error: 'Season not found' });
    if (season.is_playoff || season.parent_season_id || season.playoff_parent_id) {
      return res.status(400).json({ error: 'Player of the week is available for regular seasons only' });
    }
    const [rows, schedule] = await Promise.all([
      loadPlayerOfWeekRows([season.id]),
      season.is_active ? db.prepare(`SELECT MAX(date) AS last_date FROM games
        WHERE season_id = ? AND status = 'scheduled' AND playoff_series_id IS NULL`).get(season.id) : null,
    ]);
    res.json({ season_id: season.id, weeks: calculatePlayerOfWeek(rows, new Date(), schedule && schedule.last_date) });
  } catch (error) {
    console.error('[player-of-week] Failed to calculate winners:', error);
    res.status(500).json({ error: 'Unable to calculate player of the week' });
  }
});

app.get('/api/power-rankings', async (req, res) => {
  const rawId = req.query.season_id;
  if (typeof rawId !== 'string' || !/^[1-9]\d*$/.test(rawId) || !Number.isSafeInteger(Number(rawId))) {
    return res.status(400).json({ error: 'A valid season_id is required' });
  }
  try {
    const season = await db.prepare(`SELECT s.id, s.name, s.is_playoff, s.parent_season_id, s.is_disabled, s.is_active,
      p.season_id AS playoff_parent_id FROM seasons s LEFT JOIN playoffs p ON p.playoff_season_id = s.id
      WHERE s.id = ?`).get(Number(rawId));
    if (!season || season.is_disabled) return res.status(404).json({ error: 'Season not found' });
    if (season.is_playoff || season.parent_season_id || season.playoff_parent_id) {
      return res.status(400).json({ error: 'Power rankings are available for regular seasons only' });
    }
    const [games, teams, schedule] = await Promise.all([
      db.prepare(`SELECT id, date, game_time, status, home_team_id, away_team_id, home_score, away_score,
        is_overtime, is_forfeit, forfeit_winner, playoff_series_id FROM games
        WHERE season_id = ? AND status IN ('complete','forfeit') AND playoff_series_id IS NULL`).all(season.id),
      db.prepare('SELECT id, name, logo_url, color1 FROM teams').all(),
      season.is_active ? db.prepare(`SELECT MAX(date) AS last_date FROM games
        WHERE season_id = ? AND status = 'scheduled' AND playoff_series_id IS NULL`).get(season.id) : null,
    ]);
    res.json({ season_id: season.id, weeks: calculatePowerRankings(games, teams, new Date(), schedule && schedule.last_date) });
  } catch (error) {
    console.error('[power-rankings] Failed to calculate rankings:', error);
    res.status(500).json({ error: 'Unable to calculate power rankings' });
  }
});

// ── Standings helper ───────────────────────────────────────────────────────

async function calcStandings(seasonId, { includeSeasonTeams = false } = {}) {
  const filter = seasonId
    ? "SELECT * FROM games WHERE status IN ('complete','forfeit') AND season_id = ? ORDER BY date ASC, id ASC"
    : "SELECT * FROM games WHERE status IN ('complete','forfeit') ORDER BY date ASC, id ASC";
  const [games, scheduledGames, confOverrides, allTeams, pimRows, seasonTeams] = await Promise.all([
    seasonId ? db.prepare(filter).all(seasonId) : db.prepare(filter).all(),
    seasonId
      ? db.prepare("SELECT home_team_id, away_team_id FROM games WHERE season_id = ? AND status = 'scheduled'").all(seasonId)
      : Promise.resolve([]),
    seasonId
      ? db.prepare('SELECT team_id, conference, division FROM season_team_conf WHERE season_id = ?').all(seasonId)
      : Promise.resolve([]),
    db.prepare('SELECT * FROM teams').all(),
    seasonId
      ? db.prepare(
          `SELECT gps.team_id, SUM(gps.pim) AS pim_total
           FROM game_player_stats gps
           JOIN games g ON gps.game_id = g.id
           WHERE g.season_id = ? AND g.status IN ('complete','forfeit')
           GROUP BY gps.team_id`
        ).all(seasonId)
      : Promise.resolve([]),
    seasonId && includeSeasonTeams
      ? db.prepare(`
          SELECT home_team_id AS team_id FROM games WHERE season_id = ?
          UNION SELECT away_team_id AS team_id FROM games WHERE season_id = ?
          UNION SELECT team_id FROM season_team_conf WHERE season_id = ?
          UNION SELECT team_id FROM season_rosters WHERE season_id = ?
          UNION SELECT team_id FROM season_player_stats WHERE season_id = ?
        `).all(seasonId, seasonId, seasonId, seasonId, seasonId)
      : Promise.resolve([]),
  ]);

  // Count remaining (scheduled) games per team — needed for clinch math
  const remainingMap = {};
  for (const g of scheduledGames) {
    remainingMap[g.home_team_id] = (remainingMap[g.home_team_id] || 0) + 1;
    remainingMap[g.away_team_id] = (remainingMap[g.away_team_id] || 0) + 1;
  }

  // Per-season conference/division overrides
  const confMap = {};
  for (const r of confOverrides) confMap[r.team_id] = r;

  const teamIds = new Set();
  for (const g of games) { teamIds.add(g.home_team_id); teamIds.add(g.away_team_id); }
  for (const t of seasonTeams) if (t.team_id != null) teamIds.add(t.team_id);
  const teams = seasonId ? allTeams.filter(t => teamIds.has(t.id)) : allTeams;
  const stats = {};
  for (const t of teams) {
    const co = confMap[t.id];
    stats[t.id] = {
      id: t.id, name: t.name, logo_url: t.logo_url || null,
      conference: co ? co.conference : (t.conference || ''),
      division:   co ? co.division   : (t.division   || ''),
      color1: t.color1 || null, color2: t.color2 || null,
      gp: 0, w: 0, otw: 0, l: 0, otl: 0, pts: 0, gf: 0, ga: 0,
      home_w: 0, home_l: 0, home_otl: 0,
      away_w: 0, away_l: 0, away_otl: 0,
      _results: [],
      remaining: remainingMap[t.id] || 0,
      pim_for: 0,
    };
  }

  // Head-to-head win map: h2h[teamA][teamB] = regulation/OT wins by A against B
  const h2h = {};
  const ensureH2h = id => { if (!h2h[id]) h2h[id] = {}; };

  for (const g of games) {
    const home = stats[g.home_team_id], away = stats[g.away_team_id];
    if (!home || !away) continue;
    const capped = g.status === 'forfeit' || g.is_forfeit ? { home_score: g.home_score, away_score: g.away_score } : capScoreDifferential(g.home_score, g.away_score);
    const hScore = capped.home_score;
    const aScore = capped.away_score;
    home.gp++; away.gp++;
    home.gf += hScore; home.ga += aScore;
    away.gf += aScore; away.ga += hScore;
    const ot = !!g.is_overtime;
    ensureH2h(g.home_team_id); ensureH2h(g.away_team_id);
    const winner = gameWinnerSide(g);
    if (winner === 'home') {
      if (ot) { home.w++; home.otw++; home.pts += 2; home.home_w++; away.otl++; away.pts++; away.away_otl++; home._results.push('W'); away._results.push('OTL'); }
      else    { home.w++; home.pts += 2; home.home_w++; away.l++; away.away_l++; home._results.push('W'); away._results.push('L'); }
      h2h[g.home_team_id][g.away_team_id] = (h2h[g.home_team_id][g.away_team_id] || 0) + 1;
    } else if (winner === 'away') {
      if (ot) { away.w++; away.otw++; away.pts += 2; away.away_w++; home.otl++; home.pts++; home.home_otl++; away._results.push('W'); home._results.push('OTL'); }
      else    { away.w++; away.pts += 2; away.away_w++; home.l++; home.home_l++; away._results.push('W'); home._results.push('L'); }
      h2h[g.away_team_id][g.home_team_id] = (h2h[g.away_team_id][g.home_team_id] || 0) + 1;
    } else { home.pts++; away.pts++; home._results.push('T'); away._results.push('T'); }
  }

  // Load penalty minutes per team for the season (tiebreaker #7)
  if (seasonId && teamIds.size > 0) {
    for (const row of pimRows) {
      if (stats[row.team_id]) stats[row.team_id].pim_for = row.pim_total || 0;
    }
  }

  for (const t of Object.values(stats)) {
    if (t._results.length === 0) { t.streak = '—'; }
    else {
      const last = t._results[t._results.length - 1];
      const isWin = last === 'W';
      let count = 0;
      for (let i = t._results.length - 1; i >= 0; i--) {
        const r = t._results[i];
        if (isWin ? r === 'W' : (r === 'L' || r === 'OTL')) count++;
        else break;
      }
      t.streak = isWin ? `W${count}` : `L${count}`;
    }
    t.home_record = `${t.home_w}-${t.home_l}-${t.home_otl}`;
    t.away_record = `${t.away_w}-${t.away_l}-${t.away_otl}`;
    const last10 = t._results.slice(-10);
    const l10_w = last10.filter(r => r === 'W').length;
    const l10_l = last10.filter(r => r === 'L').length;
    const l10_otl = last10.filter(r => r === 'OTL').length;
    t.l10 = `${l10_w}-${l10_l}-${l10_otl}`;
    delete t._results;
  }

  // ── Full tiebreaker comparator ─────────────────────────────────────────
  // 1. Points  2. Regulation Wins  3. H2H Wins  4. Goal Diff
  // 5. Total Wins  6. Goals For  7. Least Goals Against  8. Least PIM Against
  function cmpTeams(a, b) {
    if (b.pts !== a.pts) return b.pts - a.pts;
    // 1. Regulation wins (wins not in OT)
    const rw_a = a.w - a.otw, rw_b = b.w - b.otw;
    if (rw_b !== rw_a) return rw_b - rw_a;
    // 2. Head-to-head wins (a's wins vs b vs b's wins vs a)
    const h2h_a = (h2h[a.id] && h2h[a.id][b.id]) || 0;
    const h2h_b = (h2h[b.id] && h2h[b.id][a.id]) || 0;
    if (h2h_a !== h2h_b) return h2h_b - h2h_a;
    // 3. Goal differential
    const diff_a = a.gf - a.ga, diff_b = b.gf - b.ga;
    if (diff_b !== diff_a) return diff_b - diff_a;
    // 4. Total wins
    if (b.w !== a.w) return b.w - a.w;
    // 5. Greater goals for
    if (b.gf !== a.gf) return b.gf - a.gf;
    // 6. Least goals against (lower is better)
    if (a.ga !== b.ga) return a.ga - b.ga;
    // 7. Least penalty minutes (lower is better)
    return (a.pim_for || 0) - (b.pim_for || 0);
  }

  const sorted = Object.values(stats).sort(cmpTeams);

  // ── NHL-style clinch indicators ────────────────────────────────────────
  // Compute if a playoff bracket or season playoff_cutoff is configured
  if (seasonId && sorted.length > 0 && games.length > 0) {
    const pc = await db.prepare('SELECT teams_qualify FROM playoffs WHERE season_id = ?').get(seasonId);
    const seasonRow = await db.prepare('SELECT playoff_cutoff FROM seasons WHERE id = ?').get(seasonId);
    const cutoffRows = await db.prepare('SELECT scope, scope_name, cutoff FROM season_cutoffs WHERE season_id = ?').all(seasonId);
    const formatRow = cutoffRows.find(r => r.scope === 'format');
    const isWildcardMode = formatRow ? formatRow.scope_name === 'wildcard' : cutoffRows.some(r => r.scope === 'wildcard_div');
    const wildcardDivCut = (cutoffRows.find(r => r.scope === 'wildcard_div')?.cutoff) || 3;
    const wildcardConfCut = (cutoffRows.find(r => r.scope === 'wildcard_conf')?.cutoff) || 2;

    // Helper: can opponent 'o' surpass team 't' given remaining games?
    function canSurpass(o, t) {
      const maxPts = o.pts + 2 * o.remaining;
      if (maxPts < t.pts) return false;
      if (maxPts > t.pts) return true;
      const rw_t = t.w - t.otw;
      const maxRegW_o = (o.w - o.otw) + o.remaining;
      if (maxRegW_o < rw_t) return false;
      if (maxRegW_o > rw_t) return true;
      if (o.remaining > 0) return true;
      return cmpTeams(o, t) < 0;
    }

    // Helper: is team t currently ranked first among the given peer list using tiebreakers?
    function isLeader(t, peers) {
      return peers.length > 0 && peers.every(o => cmpTeams(t, o) < 0);
    }

    if (isWildcardMode) {
      // Group by conference
      const confMap = {};
      for (const t of sorted) {
        const conf = t.conference || 'Unassigned';
        if (!confMap[conf]) confMap[conf] = [];
        confMap[conf].push(t);
      }

      for (const conf of Object.keys(confMap)) {
        const confTeams = confMap[conf];
        const divMap = {};
        for (const t of confTeams) {
          const div = t.division || 'Unassigned';
          if (!divMap[div]) divMap[div] = [];
          divMap[div].push(t);
        }

        const divQualifiers = new Set();
        for (const div of Object.keys(divMap)) {
          const divSorted = divMap[div].sort(cmpTeams);
          divSorted.forEach((t, i) => {
            t.division_rank = i + 1;
            if (i < wildcardDivCut) {
              divQualifiers.add(t.id);
              t.is_wildcard = false;
              t.is_wildcard_spot = false;
              t.is_playoff_qualified = true;
            }
          });
        }

        const remainingConfTeams = confTeams.filter(t => !divQualifiers.has(t.id)).sort(cmpTeams);
        remainingConfTeams.forEach((t, i) => {
          t.wildcard_rank = i + 1;
          if (i < wildcardConfCut) {
            t.is_wildcard = true;
            t.is_wildcard_spot = true;
            t.is_playoff_qualified = true;
          } else {
            t.is_wildcard = false;
            t.is_wildcard_spot = false;
            t.is_playoff_qualified = false;
          }
        });

        // Find last playoff qualifier in this conference
        const qualTeams = confTeams.filter(t => t.is_playoff_qualified);
        const lastQual = qualTeams.length > 0 ? qualTeams[qualTeams.length - 1] : null;

        for (const t of confTeams) {
          t.clinch = null;

          // P – Presidents' Trophy (best overall record)
          if (sorted[0].id === t.id && !sorted.slice(1).some(o => canSurpass(o, t))) {
            t.clinch = 'P';
            continue;
          }

          // Z – Clinched conference
          if (conf !== 'Unassigned') {
            const confPeers = confTeams.filter(o => o.id !== t.id);
            if (isLeader(t, confPeers) && !confPeers.some(o => canSurpass(o, t))) {
              t.clinch = 'Z';
              continue;
            }
          }

          // Y – Clinched division
          if (t.division && conf !== 'Unassigned') {
            const divPeers = (divMap[t.division] || []).filter(o => o.id !== t.id);
            if (isLeader(t, divPeers) && !divPeers.some(o => canSurpass(o, t))) {
              t.clinch = 'Y';
              continue;
            }
          }

          if (t.is_wildcard_spot) {
            // Display - W for teams currently occupying a wildcard spot
            t.clinch = 'W';
          } else if (t.is_playoff_qualified) {
            // X – Clinched playoff spot
            const nonQual = confTeams.filter(o => !o.is_playoff_qualified);
            if (nonQual.length === 0 || !nonQual.some(o => o.pts + 2 * o.remaining >= t.pts)) {
              t.clinch = 'X';
            }
          } else {
            // E – Mathematically eliminated
            if (lastQual && t.pts + 2 * t.remaining < lastQual.pts) {
              t.clinch = 'E';
            }
          }
        }
      }
    } else if (cutoffRows.some(r => r.scope === 'conference')) {
      // Per-conference cutoffs configured
      const confCutMap = {};
      for (const r of cutoffRows) {
        if (r.scope === 'conference') confCutMap[r.scope_name] = r.cutoff;
      }

      // Group sorted teams by conference
      const confMap = {};
      for (const t of sorted) {
        const conf = t.conference || 'Unassigned';
        if (!confMap[conf]) confMap[conf] = [];
        confMap[conf].push(t);
      }

      for (const conf of Object.keys(confMap)) {
        const confTeams = confMap[conf];
        const rawConfCut = confCutMap[conf];
        const confN = rawConfCut != null ? Math.min(rawConfCut, confTeams.length) : null;

        for (let i = 0; i < confTeams.length; i++) {
          const t = confTeams[i];
          const rank = i + 1;
          t.clinch = null;

          // P – clinched Presidents' Trophy (best overall record)
          if (sorted[0].id === t.id && !sorted.slice(1).some(o => canSurpass(o, t))) {
            t.clinch = 'P';
            continue;
          }

          // Z – clinched conference title
          if (conf !== 'Unassigned') {
            const confPeers = confTeams.filter(o => o.id !== t.id);
            if (isLeader(t, confPeers) && !confPeers.some(o => canSurpass(o, t))) {
              t.clinch = 'Z';
              continue;
            }
          }

          // Y – clinched division title
          if (t.division && conf !== 'Unassigned') {
            const divPeers = confTeams.filter(o => o.id !== t.id && o.division === t.division);
            if (isLeader(t, divPeers) && !divPeers.some(o => canSurpass(o, t))) {
              t.clinch = 'Y';
              continue;
            }
          }

          if (confN != null) {
            if (rank <= confN) {
              // X – clinched playoff spot in conference
              const outside = confTeams.slice(confN);
              if (!outside.some(o => o.pts + 2 * o.remaining >= t.pts)) {
                t.clinch = 'X';
              }
            } else {
              // E – eliminated from conference playoff spot
              const lastQual = confTeams[confN - 1];
              if (lastQual && t.pts + 2 * t.remaining < lastQual.pts) {
                t.clinch = 'E';
              }
            }
          }
        }
      }
    } else {
      const rawN = pc ? pc.teams_qualify : (seasonRow && seasonRow.playoff_cutoff != null ? seasonRow.playoff_cutoff : null);
      if (rawN != null) {
        const N = Math.min(rawN, sorted.length);

        for (let i = 0; i < sorted.length; i++) {
          const t = sorted[i];
          const rank = i + 1;
          t.clinch = null;

          if (rank <= N) {
            // P – clinched Presidents' Trophy (best overall record, tiebreaker-aware)
            if (rank === 1) {
              const anyCanPass = sorted.slice(1).some(o => canSurpass(o, t));
              if (!anyCanPass) { t.clinch = 'P'; continue; }
            }

            // Z – clinched conference title (first in conf, no conf peer can catch)
            if (t.conference) {
              const confPeers = sorted.filter(o => o.id !== t.id && o.conference === t.conference);
              if (isLeader(t, confPeers) && !confPeers.some(o => canSurpass(o, t))) {
                t.clinch = 'Z'; continue;
              }
            }

            // Y – clinched division title (first in div, no div peer can catch)
            if (t.division && t.conference) {
              const divPeers = sorted.filter(o => o.id !== t.id && o.division === t.division && o.conference === t.conference);
              if (isLeader(t, divPeers) && !divPeers.some(o => canSurpass(o, t))) {
                t.clinch = 'Y'; continue;
              }
            }

            // X – clinched a playoff spot (no team outside top N can reach this team)
            const outside = sorted.slice(N);
            if (!outside.some(o => o.pts + 2 * o.remaining >= t.pts)) {
              t.clinch = 'X';
            }
          } else {
            // E – mathematically eliminated (max possible pts < pts of last playoff team)
            if (t.pts + 2 * t.remaining < sorted[N - 1].pts) {
              t.clinch = 'E';
            }
          }
        }
      }
    }
  }

  return sorted;
}

// ── Standings ──────────────────────────────────────────────────────────────

app.get('/api/standings', async (req, res) => {
  const seasonId = req.query.season_id ? Number(req.query.season_id) : null;
  let playoff_cutoff = null;
  let conf_cutoffs = {};
  let div_cutoffs = {};
  let is_wildcard_mode = false;
  let wildcard_div_cutoff = 3;
  let wildcard_conf_cutoff = 2;
  let teams;
  if (seasonId) {
    const [standings, pc, seasonRow, cutoffRows] = await Promise.all([
      calcStandings(seasonId, { includeSeasonTeams: true }),
      db.prepare('SELECT teams_qualify FROM playoffs WHERE season_id = ?').get(seasonId),
      db.prepare('SELECT playoff_cutoff FROM seasons WHERE id = ?').get(seasonId),
      db.prepare('SELECT scope, scope_name, cutoff FROM season_cutoffs WHERE season_id = ?').all(seasonId),
    ]);
    teams = standings;
    // Bracket-based cutoff takes precedence over manual cutoff
    if (pc) {
      playoff_cutoff = Math.min(pc.teams_qualify, teams.length);
    } else if (seasonRow && seasonRow.playoff_cutoff != null) {
      playoff_cutoff = Math.min(seasonRow.playoff_cutoff, teams.length);
    }
    const formatRow = cutoffRows.find(r => r.scope === 'format');
    is_wildcard_mode = formatRow ? formatRow.scope_name === 'wildcard' : cutoffRows.some(r => r.scope === 'wildcard_div');
    const divCutRow = cutoffRows.find(r => r.scope === 'wildcard_div');
    if (divCutRow) wildcard_div_cutoff = divCutRow.cutoff;
    const confWcRow = cutoffRows.find(r => r.scope === 'wildcard_conf');
    if (confWcRow) wildcard_conf_cutoff = confWcRow.cutoff;

    // Load per-scope cutoffs from season_cutoffs table
    for (const row of cutoffRows) {
      if (row.scope === 'conference') conf_cutoffs[row.scope_name] = row.cutoff;
      else if (row.scope === 'division') div_cutoffs[row.scope_name] = row.cutoff;
    }
  } else {
    teams = await calcStandings(null);
  }
  res.json({
    teams,
    playoff_cutoff,
    conf_cutoffs,
    div_cutoffs,
    is_wildcard_mode,
    wildcard_div_cutoff,
    wildcard_conf_cutoff
  });
});

// GET /api/seasons/:id/teams – return teams active in this season (games or manual assignment)
app.get('/api/seasons/:id/teams', requireAdmin, async (req, res) => {
  const season = await db.prepare('SELECT id FROM seasons WHERE id = ?').get(req.params.id);
  if (!season) return res.status(404).json({ error: 'Season not found' });
  const teams = await db.prepare(`
    SELECT DISTINCT t.id, t.name, t.logo_url, t.league_type, t.abbreviation
    FROM teams t
    WHERE t.id IN (
      SELECT home_team_id FROM games WHERE season_id = ?
      UNION
      SELECT away_team_id FROM games WHERE season_id = ?
      UNION
      SELECT team_id FROM season_team_conf WHERE season_id = ?
      UNION
      SELECT team_id FROM season_rosters WHERE season_id = ?
      UNION
      SELECT team_id FROM season_player_stats WHERE season_id = ?
    )
    ORDER BY t.name
  `).all(req.params.id, req.params.id, req.params.id, req.params.id, req.params.id);
  res.json(teams);
});

// POST /api/seasons/:id/teams – add a team to a season without needing games
app.post('/api/seasons/:id/swap-team', requireOwner, async (req, res) => {
  const seasonId = Number(req.params.id);
  const sourceId = Number(req.body?.source_id);
  const targetId = Number(req.body?.target_id);
  if (![seasonId, sourceId, targetId].every(n => Number.isSafeInteger(n) && n > 0) || sourceId === targetId) {
    return res.status(400).json({ error: 'Select a season and two different teams.' });
  }
  try {
    await db.transaction(tx => swapSeasonTeam(tx, seasonId, sourceId, targetId));
    _eaMatchCache.clear();
    res.json({ ok: true });
  } catch (err) {
    if (err instanceof TeamSwapError) return res.status(err.status).json({ error: err.message });
    console.error('[swap-team]', err);
    res.status(500).json({ error: 'Team replacement failed; no changes were saved.' });
  }
});

app.post('/api/seasons/:id/teams', requireOwner, async (req, res) => {
  const season = await db.prepare('SELECT id FROM seasons WHERE id = ?').get(req.params.id);
  if (!season) return res.status(404).json({ error: 'Season not found' });
  const teamId = Number(req.body && req.body.team_id);
  if (!teamId) return res.status(400).json({ error: 'team_id is required' });
  const team = await db.prepare('SELECT id, conference, division FROM teams WHERE id = ?').get(teamId);
  if (!team) return res.status(404).json({ error: 'Team not found' });
  await db.prepare(`
    INSERT INTO season_team_conf (season_id, team_id, conference, division)
    VALUES (?, ?, ?, ?)
    ON CONFLICT (season_id, team_id) DO NOTHING
  `).run(req.params.id, teamId, team.conference || '', team.division || '');
  res.json({ ok: true });
});

app.delete('/api/seasons/:id/teams/:teamId', requireOwner, async (req, res) => {
  const seasonId = Number(req.params.id);
  const teamId = Number(req.params.teamId);
  if (![seasonId, teamId].every(n => Number.isSafeInteger(n) && n > 0)) {
    return res.status(400).json({ error: 'Invalid season or team' });
  }
  try {
    await db.transaction(tx => removeSeasonTeam(tx, seasonId, teamId));
    res.json({ ok: true });
  } catch (err) {
    if (err instanceof SeasonTeamRemovalError) return res.status(err.status).json({ error: err.message });
    console.error('[remove-season-team]', err);
    res.status(500).json({ error: 'Could not remove team from season; no changes were saved.' });
  }
});

// GET /api/seasons/:id/team-conf – return teams active in this season (games or manual assignment)
// with their current season-specific conference/division (falls back to team default)
app.get('/api/seasons/:id/team-conf', requireAdmin, async (req, res) => {
  const season = await db.prepare('SELECT * FROM seasons WHERE id = ?').get(req.params.id);
  if (!season) return res.status(404).json({ error: 'Season not found' });
  const teamRows = await db.prepare(`
    SELECT DISTINCT t.id, t.name, t.conference, t.division, t.logo_url
    FROM teams t
    WHERE t.id IN (
      SELECT home_team_id FROM games WHERE season_id = ?
      UNION
      SELECT away_team_id FROM games WHERE season_id = ?
      UNION
      SELECT team_id FROM season_team_conf WHERE season_id = ?
    )
    ORDER BY t.name
  `).all(req.params.id, req.params.id, req.params.id);
  const overrides = await db.prepare('SELECT team_id, conference, division FROM season_team_conf WHERE season_id = ?').all(req.params.id);
  const overMap = {};
  for (const o of overrides) overMap[o.team_id] = o;
  res.json(teamRows.map(t => ({
    team_id: t.id,
    name: t.name,
    logo_url: t.logo_url,
    conference: overMap[t.id] ? overMap[t.id].conference : (t.conference || ''),
    division:   overMap[t.id] ? overMap[t.id].division   : (t.division   || ''),
    has_override: !!overMap[t.id],
  })));
});

// POST /api/seasons/:id/team-conf – bulk upsert season-specific conf/div assignments
app.post('/api/seasons/:id/team-conf', requireOwner, async (req, res) => {
  const assignments = req.body;
  if (!Array.isArray(assignments)) return res.status(400).json({ error: 'Expected array of assignments' });
  const season = await db.prepare('SELECT id FROM seasons WHERE id = ?').get(req.params.id);
  if (!season) return res.status(404).json({ error: 'Season not found' });
  await db.prepare('DELETE FROM season_team_conf WHERE season_id = ?').run(req.params.id);
  for (const a of assignments) {
    if (!a.team_id) continue;
    await db.prepare('INSERT INTO season_team_conf (season_id, team_id, conference, division) VALUES (?, ?, ?, ?)')
      .run(req.params.id, Number(a.team_id), a.conference || '', a.division || '');
  }
  res.json({ ok: true });
});

// GET /api/seasons/:id/cutoffs – return playoff line cutoffs for this season
app.get('/api/seasons/:id/cutoffs', requireAdmin, async (req, res) => {
  const season = await db.prepare('SELECT id, playoff_cutoff FROM seasons WHERE id = ?').get(req.params.id);
  if (!season) return res.status(404).json({ error: 'Season not found' });
  const rows = await db.prepare('SELECT scope, scope_name, cutoff FROM season_cutoffs WHERE season_id = ?').all(req.params.id);
  const formatRow = rows.find(r => r.scope === 'format');
  const isWildcardMode = formatRow ? formatRow.scope_name === 'wildcard' : rows.some(r => r.scope === 'wildcard_div');
  const divCut = rows.find(r => r.scope === 'wildcard_div')?.cutoff ?? 3;
  const confWc = rows.find(r => r.scope === 'wildcard_conf')?.cutoff ?? 2;
  res.json({
    league_cutoff: season.playoff_cutoff ?? null,
    is_wildcard_mode: isWildcardMode,
    wildcard_div_cutoff: divCut,
    wildcard_conf_cutoff: confWc,
    cutoffs: rows
  });
});

// POST /api/seasons/:id/cutoffs – bulk upsert playoff line cutoffs
app.post('/api/seasons/:id/cutoffs', requireOwner, async (req, res) => {
  const { league_cutoff, is_wildcard_mode, wildcard_div_cutoff, wildcard_conf_cutoff, cutoffs } = req.body;
  const season = await db.prepare('SELECT id FROM seasons WHERE id = ?').get(req.params.id);
  if (!season) return res.status(404).json({ error: 'Season not found' });

  // Update league-wide cutoff on the season row
  const lcVal = league_cutoff === null || league_cutoff === '' ? null : Number(league_cutoff) || null;
  await db.prepare('UPDATE seasons SET playoff_cutoff = ? WHERE id = ?').run(lcVal, req.params.id);

  // Replace per-scope cutoffs
  await db.prepare('DELETE FROM season_cutoffs WHERE season_id = ?').run(req.params.id);

  if (is_wildcard_mode) {
    const divCut = Number(wildcard_div_cutoff) || 3;
    const confWc = Number(wildcard_conf_cutoff) || 2;
    await db.prepare('INSERT INTO season_cutoffs (season_id, scope, scope_name, cutoff) VALUES (?, ?, ?, ?)')
      .run(req.params.id, 'format', 'wildcard', 1);
    await db.prepare('INSERT INTO season_cutoffs (season_id, scope, scope_name, cutoff) VALUES (?, ?, ?, ?)')
      .run(req.params.id, 'wildcard_div', '', divCut);
    await db.prepare('INSERT INTO season_cutoffs (season_id, scope, scope_name, cutoff) VALUES (?, ?, ?, ?)')
      .run(req.params.id, 'wildcard_conf', '', confWc);
  }

  if (Array.isArray(cutoffs)) {
    for (const c of cutoffs) {
      if (!c.scope || c.cutoff == null) continue;
      await db.prepare('INSERT INTO season_cutoffs (season_id, scope, scope_name, cutoff) VALUES (?, ?, ?, ?) ON CONFLICT (season_id, scope, scope_name) DO UPDATE SET cutoff = EXCLUDED.cutoff')
        .run(req.params.id, c.scope, c.scope_name || '', Number(c.cutoff));
    }
  }
  res.json({ ok: true });
});

// GET /api/seasons/:id/season-roster – return season-specific player-team assignments
app.get('/api/seasons/:id/season-roster', requireAdmin, async (req, res) => {
  const season = await db.prepare('SELECT id FROM seasons WHERE id = ?').get(req.params.id);
  if (!season) return res.status(404).json({ error: 'Season not found' });
  const rows = await db.prepare(`
    SELECT sr.player_id, sr.team_id, sr.role, p.name AS player_name, p.position, p.number, t.name AS team_name
    FROM season_rosters sr
    JOIN players p ON sr.player_id = p.id
    LEFT JOIN teams t ON sr.team_id = t.id
    WHERE sr.season_id = ?
    ORDER BY t.name, p.name
  `).all(req.params.id);
  res.json(rows);
});

// POST /api/seasons/:id/season-roster – upsert a player's team assignment for this season
app.post('/api/seasons/:id/season-roster', requireOwner, async (req, res) => {
  const { player_id, team_id } = req.body;
  if (!player_id) return res.status(400).json({ error: 'player_id required' });
  const season = await db.prepare('SELECT id FROM seasons WHERE id = ?').get(req.params.id);
  if (!season) return res.status(404).json({ error: 'Season not found' });
  const tid = team_id ? Number(team_id) : null;
  // A player may only be on one roster per season. Reject moving them to a
  // different team while they are still rostered elsewhere this season.
  const existing = await db.prepare('SELECT team_id FROM season_rosters WHERE season_id = ? AND player_id = ?').get(req.params.id, Number(player_id));
  if (existing && existing.team_id !== tid) {
    return res.status(409).json({ error: 'Player is already on a roster for this season' });
  }
  await db.prepare('INSERT INTO season_rosters (season_id, player_id, team_id) VALUES (?, ?, ?) ON CONFLICT (season_id, player_id) DO UPDATE SET team_id = EXCLUDED.team_id')
    .run(req.params.id, Number(player_id), tid);
  res.json({ ok: true });
});

// PATCH /api/seasons/:id/season-roster/:playerId/role – set/clear a player's Owner/GM role
app.patch('/api/seasons/:id/season-roster/:playerId/role', requireOwner, async (req, res) => {
  const raw = req.body ? req.body.role : null;
  const role = (raw === 'owner' || raw === 'gm') ? raw : null;
  const entry = await db.prepare('SELECT team_id FROM season_rosters WHERE season_id = ? AND player_id = ?').get(req.params.id, req.params.playerId);
  if (!entry) return res.status(404).json({ error: 'Player is not on this season roster' });
  // Only one Owner per team per season: demote any existing owner on the same team first.
  if (role === 'owner' && entry.team_id != null) {
    await db.prepare("UPDATE season_rosters SET role = NULL WHERE season_id = ? AND team_id = ? AND role = 'owner'").run(req.params.id, entry.team_id);
  }
  await db.prepare('UPDATE season_rosters SET role = ? WHERE season_id = ? AND player_id = ?').run(role, req.params.id, req.params.playerId);
  res.json({ ok: true });
});

// DELETE /api/seasons/:id/season-roster/:playerId – remove a player from season roster
app.delete('/api/seasons/:id/season-roster/:playerId', requireOwner, async (req, res) => {
  await db.prepare('DELETE FROM season_rosters WHERE season_id = ? AND player_id = ?').run(req.params.id, req.params.playerId);
  res.json({ ok: true });
});

app.get('/api/transactions', async (req, res) => {
  const limit = Math.min(Number(req.query.limit) || 25, 100);
  const rows = await db.prepare(`
    SELECT tx.id, tx.type, tx.player_name, tx.team_id, tx.team_name, tx.created_at,
           t.logo_url AS team_logo
      FROM transactions tx
      LEFT JOIN teams t ON tx.team_id = t.id
     ORDER BY tx.created_at DESC
     LIMIT ?
  `).all(limit);
  res.json(rows);
});

// ── Playoffs ────────────────────────────────────────────────────────────────

async function getPlayoffBracket(playoffId) {
  const playoff = await db.prepare('SELECT * FROM playoffs WHERE id = ?').get(playoffId);
  if (!playoff) return null;
  const teams = await db.prepare(`
    SELECT pt.seed, t.id AS team_id, t.name, t.abbreviation, t.logo_url, t.color1, t.color2,
           COALESCE(sc.conference, t.conference) AS conference, COALESCE(sc.division, t.division) AS division
    FROM playoff_teams pt JOIN teams t ON pt.team_id = t.id
    LEFT JOIN season_team_conf sc ON sc.season_id = ? AND sc.team_id = t.id
    WHERE pt.playoff_id = ? ORDER BY pt.seed
  `).all(playoff.season_id, playoffId);

  const allSeries = await db.prepare(`
    SELECT ps.*,
      ht.name AS high_seed_name, ht.abbreviation AS high_seed_abbrev, ht.logo_url AS high_seed_logo,
      ht.color1 AS high_seed_color1, ht.color2 AS high_seed_color2, ht.conference AS high_seed_conf,
      lt.name AS low_seed_name, lt.abbreviation AS low_seed_abbrev, lt.logo_url AS low_seed_logo,
      lt.color1 AS low_seed_color1, lt.color2 AS low_seed_color2, lt.conference AS low_seed_conf,
      wt.name AS winner_name
    FROM playoff_series ps
    LEFT JOIN teams ht ON ps.high_seed_id = ht.id
    LEFT JOIN teams lt ON ps.low_seed_id = lt.id
    LEFT JOIN teams wt ON ps.winner_id = wt.id
    WHERE ps.playoff_id = ?
    ORDER BY ps.round_number, ps.series_number
  `).all(playoffId);

  // Auto-fill series high/low seed numbers from regular season seeds
  for (const s of allSeries) {
    if (s.high_seed_id) {
      const ht = teams.find(t => t.team_id === s.high_seed_id);
      if (ht && ht.seed != null) s.high_seed_num = ht.seed;
    }
    if (s.low_seed_id) {
      const lt = teams.find(t => t.team_id === s.low_seed_id);
      if (lt && lt.seed != null) s.low_seed_num = lt.seed;
    }
  }

  const rounds = {};
  for (const s of allSeries) {
    if (!rounds[s.round_number]) rounds[s.round_number] = [];
    rounds[s.round_number].push(s);
  }
  // Include the playoff season name if one was auto-created
  const playoffSeason = playoff.playoff_season_id
    ? await db.prepare('SELECT id, name FROM seasons WHERE id = ?').get(playoff.playoff_season_id)
    : null;
  return { playoff, teams, rounds, playoff_season: playoffSeason };
}

// GET /api/playoffs/by-season/:seasonId
app.get('/api/playoffs/by-season/:seasonId', async (req, res) => {
  const playoff = await db.prepare('SELECT * FROM playoffs WHERE season_id = ?').get(req.params.seasonId);
  if (!playoff) return res.status(404).json({ error: 'No playoff found for this season' });
  const bracket = await getPlayoffBracket(playoff.id);
  if (!bracket) return res.status(404).json({ error: 'Playoff data not found' });
  res.json(bracket);
});

// GET /api/playoffs/by-playoff-season/:playoffSeasonId
// Used when the user selects a "Season X Playoffs" entry in the season dropdown.
app.get('/api/playoffs/by-playoff-season/:playoffSeasonId', async (req, res) => {
  const playoff = await db.prepare('SELECT * FROM playoffs WHERE playoff_season_id = ?').get(req.params.playoffSeasonId);
  if (!playoff) return res.status(404).json({ error: 'No playoff found for this playoff season' });
  const bracket = await getPlayoffBracket(playoff.id);
  if (!bracket) return res.status(404).json({ error: 'Playoff data not found' });
  res.json(bracket);
});

// ── Playoff schedule helpers ──────────────────────────────────────────────

/**
 * Home-ice pattern for a best-of-N series (2-2-1-1-1):
 *   games 1,2  → high seed hosts (true)
 *   games 3,4  → low  seed hosts (false)
 *   game  5    → high seed hosts (true)
 *   game  6    → low  seed hosts (false)
 *   game  7    → high seed hosts (true)
 */
const SERIES_HOME_PATTERN = [true, true, false, false, true, false, true];

/**
 * Insert `seriesLength` scheduled game stubs for a newly created playoff_series.
 * Games are created with status='scheduled', score 0-0, linked to the series.
 * startDate (YYYY-MM-DD) is the date of Game 1; subsequent games are spaced 2 days apart.
 * When startDate is omitted (e.g. advance-round), games are dated from today's date
 * and can be updated later via the stats editor.
 */
async function createSeriesSchedule(seriesId, highSeedTeamId, lowSeedTeamId, seasonId, seriesLength, startDate, slots) {
  const start = startDate || new Date().toISOString().slice(0, 10);
  const gameSlots = buildSeriesGameSlots(start, seriesLength, slots);
  const insertGame = await db.prepare(
    'INSERT INTO games (home_team_id, away_team_id, home_score, away_score, date, status, season_id, is_overtime, playoff_series_id, game_time) VALUES (?, ?, 0, 0, ?, ?, ?, 0, ?, ?)'
  );
  for (let i = 0; i < seriesLength; i++) {
    const highSeedHosts = SERIES_HOME_PATTERN[i];
    const home = highSeedHosts ? highSeedTeamId : lowSeedTeamId;
    const away = highSeedHosts ? lowSeedTeamId  : highSeedTeamId;
    await insertGame.run(home, away, gameSlots[i].date, 'scheduled', seasonId, seriesId, gameSlots[i].time);
  }
}

// POST /api/playoffs – create bracket from season standings
app.post('/api/playoffs', requireOwner, async (req, res) => {
  const { season_id, teams_qualify, min_games_played, series_length, series_start_date, seeding_format } = req.body;
  if (!season_id || !teams_qualify || teams_qualify < 2) {
    return res.status(400).json({ error: 'season_id and teams_qualify (min 2) are required' });
  }
  if (!series_start_date) {
    return res.status(400).json({ error: 'series_start_date (YYYY-MM-DD) is required' });
  }
  const season = await db.prepare('SELECT * FROM seasons WHERE id = ?').get(season_id);
  if (!season) return res.status(404).json({ error: 'Season not found' });
  const seriesSlots = normalizeSlots(req.body.series_schedule, season.league_type);
  if (season.is_playoff) return res.status(400).json({ error: 'Cannot create a playoff bracket from a playoff season' });
  const n = Number(teams_qualify);
  if (n < 2 || n > 64) {
    return res.status(400).json({ error: 'teams_qualify must be between 2 and 64' });
  }
  const existing = await db.prepare('SELECT id FROM playoffs WHERE season_id = ?').get(season_id);
  if (existing) return res.status(409).json({ error: 'A playoff already exists for this season. Delete it first.' });

  // Check cutoffs configuration
  const cutoffRows = await db.prepare('SELECT scope, scope_name, cutoff FROM season_cutoffs WHERE season_id = ?').all(season_id);
  const isWildcardConfig = cutoffRows.some(r => (r.scope === 'format' && r.scope_name === 'wildcard') || r.scope === 'wildcard_div');
  const format = seeding_format || (isWildcardConfig ? 'nhl_wildcard' : 'standard');

  // Build standings and filter by min games played
  const standings = await calcStandings(Number(season_id));
  const minGP = Number(min_games_played) || 0;
  const eligible = standings.filter(t => t.gp >= minGP);

  if (eligible.length < 2) {
    return res.status(400).json({ error: `Only ${eligible.length} team(s) qualify. Need at least 2.` });
  }

  let playoffSeasonId;
  await db.transaction(async tx => { playoffSeasonId = (await _ensureLinkedPlayoffSeason(tx, season.id)).id; });

  const pl = await db.prepare(
    'INSERT INTO playoffs (season_id, teams_qualify, min_games_played, series_length, playoff_season_id, seeding_format, series_schedule) VALUES (?, ?, ?, ?, ?, ?, ?)'
  ).run(Number(season_id), n, minGP, Number(series_length) || 7, playoffSeasonId, format, JSON.stringify(seriesSlots));
  const playoffId = pl.lastInsertRowid;
  const seriesLen = Number(series_length) || 7;

  if (format === 'nhl_wildcard') {
    const divQualifyCount = (cutoffRows.find(r => r.scope === 'wildcard_div')?.cutoff) || 3;
    const confWcCount = (cutoffRows.find(r => r.scope === 'wildcard_conf')?.cutoff) || 2;

    // Group eligible teams by conference
    const confMap = {};
    for (const t of eligible) {
      const conf = t.conference || 'Conference';
      if (!confMap[conf]) confMap[conf] = [];
      confMap[conf].push(t);
    }
    const confNames = Object.keys(confMap).sort();

    let allQualified = [];
    let r1SeriesList = [];

    for (const conf of confNames) {
      const confTeams = confMap[conf];
      // Assign regular season conference finish rank to each team
      confTeams.forEach((t, i) => {
        t.confRank = i + 1;
        t.seed = i + 1;
      });

      // Group by division in this conference
      const divMap = {};
      for (const t of confTeams) {
        const div = t.division || 'Division';
        if (!divMap[div]) divMap[div] = [];
        divMap[div].push(t);
      }
      const divNames = Object.keys(divMap).sort();

      const divQualifiers = {};
      const nonDivQualifiers = [];

      for (const div of divNames) {
        const sortedDiv = divMap[div].sort(cmpTeams);
        divQualifiers[div] = sortedDiv.slice(0, divQualifyCount);
        nonDivQualifiers.push(...sortedDiv.slice(divQualifyCount));
      }

      // Sort remaining teams in conference for wildcards
      const wcQualifiers = nonDivQualifiers.sort(cmpTeams).slice(0, confWcCount);

      // Collect all qualifiers in conference for playoff_teams insertion
      for (const div of divNames) {
        allQualified.push(...divQualifiers[div]);
      }
      allQualified.push(...wcQualifiers);

      // Create NHL-style matchups for this conference if 2 divisions exist
      if (divNames.length >= 2) {
        const divA = divNames[0];
        const divB = divNames[1];
        const winA = (divQualifiers[divA] || [])[0];
        const winB = (divQualifiers[divB] || [])[0];

        // Determine top division winner vs other division winner
        let topDiv = divA, otherDiv = divB;
        if (winA && winB && cmpTeams(winA, winB) > 0) {
          topDiv = divB;
          otherDiv = divA;
        }

        const topDivTeams = divQualifiers[topDiv] || [];
        const otherDivTeams = divQualifiers[otherDiv] || [];
        const wc1 = wcQualifiers[0];
        const wc2 = wcQualifiers[1] || wcQualifiers[0];

        // Matchup 1: Top Division Winner vs Lowest Wildcard (WC2)
        if (topDivTeams[0] && wc2) {
          r1SeriesList.push({ high: topDivTeams[0], low: wc2, highSeedNum: topDivTeams[0].seed, lowSeedNum: wc2.seed });
        }
        // Matchup 2: Top Division #2 vs Top Division #3
        if (topDivTeams[1] && topDivTeams[2]) {
          r1SeriesList.push({ high: topDivTeams[1], low: topDivTeams[2], highSeedNum: topDivTeams[1].seed, lowSeedNum: topDivTeams[2].seed });
        } else if (topDivTeams[1]) {
          const lo = topDivTeams[topDivTeams.length - 1];
          r1SeriesList.push({ high: topDivTeams[1], low: lo, highSeedNum: topDivTeams[1].seed, lowSeedNum: lo.seed });
        }
        // Matchup 3: Other Division Winner vs 1st Wildcard (WC1)
        if (otherDivTeams[0] && wc1) {
          r1SeriesList.push({ high: otherDivTeams[0], low: wc1, highSeedNum: otherDivTeams[0].seed, lowSeedNum: wc1.seed });
        }
        // Matchup 4: Other Division #2 vs Other Division #3
        if (otherDivTeams[1] && otherDivTeams[2]) {
          r1SeriesList.push({ high: otherDivTeams[1], low: otherDivTeams[2], highSeedNum: otherDivTeams[1].seed, lowSeedNum: otherDivTeams[2].seed });
        } else if (otherDivTeams[1]) {
          const lo = otherDivTeams[otherDivTeams.length - 1];
          r1SeriesList.push({ high: otherDivTeams[1], low: lo, highSeedNum: otherDivTeams[1].seed, lowSeedNum: lo.seed });
        }
      } else {
        // Fallback for conference with 1 division or no divisions
        const allConfQual = [...(divQualifiers[divNames[0]] || []), ...wcQualifiers];
        const m = Math.floor(allConfQual.length / 2);
        for (let i = 0; i < m; i++) {
          const hi = allConfQual[i];
          const lo = allConfQual[allConfQual.length - 1 - i];
          r1SeriesList.push({
            high: hi,
            low: lo,
            highSeedNum: hi.seed,
            lowSeedNum: lo.seed
          });
        }
      }
    }

    // Insert seeded teams with their true regular season conference seeds
    for (let i = 0; i < allQualified.length; i++) {
      const t = allQualified[i];
      await db.prepare('INSERT INTO playoff_teams (playoff_id, team_id, seed) VALUES (?, ?, ?)').run(playoffId, t.id, t.seed || (i + 1));
    }

    // Insert Round 1 series & schedules
    for (let i = 0; i < r1SeriesList.length; i++) {
      const pair = r1SeriesList[i];
      const sr = await db.prepare(
        'INSERT INTO playoff_series (playoff_id, round_number, series_number, high_seed_id, low_seed_id, high_seed_num, low_seed_num) VALUES (?, 1, ?, ?, ?, ?, ?)'
      ).run(playoffId, i + 1, pair.high.id, pair.low.id, pair.highSeedNum, pair.lowSeedNum);
      await createSeriesSchedule(sr.lastInsertRowid, pair.high.id, pair.low.id,       playoffSeasonId, seriesLen, series_start_date, seriesSlots);
    }

    return res.status(201).json(await getPlayoffBracket(playoffId));
  }

  // Standard format (1 vs N, 2 vs N-1, with byes if non-power of 2)
  const qualified = eligible.slice(0, n);
  const effectiveN = qualified.length;

  // Insert seeded teams with their true regular season league rank
  for (let i = 0; i < qualified.length; i++) {
    const t = qualified[i];
    t.seed = i + 1;
    await db.prepare('INSERT INTO playoff_teams (playoff_id, team_id, seed) VALUES (?, ?, ?)').run(playoffId, t.id, t.seed);
  }

  // Compute byes for non-power-of-2 field sizes.
  // nextPow2 = smallest power of 2 >= effectiveN.
  // numByes teams (seeds 1..numByes) get pre-won "bye" series in round 1.
  // Remaining teams (seeds numByes+1..effectiveN) play real round-1 series.
  const nextPow2 = Math.pow(2, Math.ceil(Math.log2(effectiveN)));
  const numByes  = nextPow2 - effectiveN;

  let seriesNum = 1;

  // Insert bye series (pre-completed, no games needed)
  for (let i = 0; i < numByes; i++) {
    const byeTeam = qualified[i];
    await db.prepare(
      'INSERT INTO playoff_series (playoff_id, round_number, series_number, high_seed_id, low_seed_id, high_seed_num, low_seed_num, winner_id) VALUES (?, 1, ?, ?, NULL, ?, NULL, ?)'
    ).run(playoffId, seriesNum++, byeTeam.id, byeTeam.seed, byeTeam.id);
  }

  // Insert real round-1 series (the remaining teams, paired 1st vs last, 2nd vs 2nd-last, etc.)
  const roundTeams = qualified.slice(numByes); // seeds numByes+1 .. effectiveN
  const m = Math.floor(roundTeams.length / 2);
  for (let i = 0; i < m; i++) {
    const hi = roundTeams[i];
    const lo = roundTeams[roundTeams.length - 1 - i];
    const sr = await db.prepare(
      'INSERT INTO playoff_series (playoff_id, round_number, series_number, high_seed_id, low_seed_id, high_seed_num, low_seed_num) VALUES (?, 1, ?, ?, ?, ?, ?)'
    ).run(playoffId, seriesNum++, hi.id, lo.id, hi.seed, lo.seed);
    await createSeriesSchedule(sr.lastInsertRowid, hi.id, lo.id,     playoffSeasonId, seriesLen, series_start_date, seriesSlots);
  }

  res.status(201).json(await getPlayoffBracket(playoffId));
});

// POST /api/playoffs/:id/advance-round – create next-round matchups from current-round winners
app.post('/api/playoffs/:id/advance-round', requireOwner, async (req, res) => {
  const playoff = await db.prepare('SELECT * FROM playoffs WHERE id = ?').get(req.params.id);
  if (!playoff) return res.status(404).json({ error: 'Playoff not found' });

  const currentRoundRow = await db.prepare(
    'SELECT MAX(round_number) AS round FROM playoff_series WHERE playoff_id = ?'
  ).get(req.params.id);
  const curRound = currentRoundRow && currentRoundRow.round;
  if (!curRound) return res.status(400).json({ error: 'No playoff round exists to advance' });

  const series = await db.prepare(
    'SELECT * FROM playoff_series WHERE playoff_id = ? AND round_number = ? ORDER BY series_number'
  ).all(req.params.id, curRound);

  if (series.some(s => !s.winner_id)) {
    return res.status(400).json({ error: 'Not all series in the current round are complete' });
  }
  if (series.length === 1) {
    return res.json({ message: 'Playoff complete', champion_id: series[0].winner_id });
  }

  const nextRound = curRound + 1;
  const seededTeams = await db.prepare('SELECT team_id, seed FROM playoff_teams WHERE playoff_id = ?').all(req.params.id);
  let matchups;
  try {
    matchups = pairWinners(series.map(s => seededTeams.find(t => t.team_id === s.winner_id)));
  } catch (err) {
    return res.status(409).json({ error: `Cannot reseed playoff round: ${err.message}` });
  }
  let nextStart = /^\d{4}-\d{2}-\d{2}$/.test(req.body && req.body.series_start_date || '') ? req.body.series_start_date : null;
  if (!nextStart) {
    // Default: the day after the last game of the playoff so far
    const last = await db.prepare(
      'SELECT MAX(g.date) AS d FROM games g JOIN playoff_series ps ON g.playoff_series_id = ps.id WHERE ps.playoff_id = ?'
    ).get(req.params.id);
    if (last && last.d) {
      const d = new Date(String(last.d).slice(0, 10) + 'T00:00:00Z');
      d.setUTCDate(d.getUTCDate() + 1);
      nextStart = d.toISOString().slice(0, 10);
    }
  }
  let nextSlots = null;
  try { nextSlots = playoff.series_schedule ? JSON.parse(playoff.series_schedule) : null; } catch { /* default slots */ }

  for (let i = 0; i < matchups.length; i++) {
    const [high, low] = matchups[i];
    const sr = await db.prepare(
      'INSERT INTO playoff_series (playoff_id, round_number, series_number, high_seed_id, low_seed_id, high_seed_num, low_seed_num) VALUES (?, ?, ?, ?, ?, ?, ?)'
    ).run(req.params.id, nextRound, i + 1, high.team_id, low.team_id, high.seed, low.seed);
    await createSeriesSchedule(sr.lastInsertRowid, high.team_id, low.team_id, playoff.playoff_season_id || playoff.season_id, playoff.series_length || 7, nextStart, nextSlots);
  }

  res.json(await getPlayoffBracket(req.params.id));
});

// PATCH /api/playoff-series/:id – update series wins and/or seed numbers (auto-sets winner)
app.patch('/api/playoff-series/:id', requireAdmin, async (req, res) => {
  const s = await db.prepare('SELECT * FROM playoff_series WHERE id = ?').get(req.params.id);
  if (!s) return res.status(404).json({ error: 'Series not found' });
  const pl = await db.prepare('SELECT series_length FROM playoffs WHERE id = ?').get(s.playoff_id);
  const winsToWin = Math.ceil((pl ? pl.series_length : 7) / 2);

  const hw  = req.body.high_seed_wins !== undefined ? Number(req.body.high_seed_wins) : s.high_seed_wins;
  const lw  = req.body.low_seed_wins  !== undefined ? Number(req.body.low_seed_wins)  : s.low_seed_wins;
  const hsn = req.body.high_seed_num  !== undefined ? Number(req.body.high_seed_num)  : s.high_seed_num;
  const lsn = req.body.low_seed_num   !== undefined ? Number(req.body.low_seed_num)   : s.low_seed_num;
  let winner_id = null;
  if (hw >= winsToWin) winner_id = s.high_seed_id;
  else if (lw >= winsToWin) winner_id = s.low_seed_id;

  await db.prepare('UPDATE playoff_series SET high_seed_wins = ?, low_seed_wins = ?, winner_id = ?, high_seed_num = ?, low_seed_num = ? WHERE id = ?')
    .run(hw, lw, winner_id, hsn, lsn, req.params.id);
  res.json({ ok: true, winner_id });
});

/**
 * Recount series wins by tallying all completed games in the series.
 * Called automatically whenever a playoff game's status changes to 'complete'
 * so the bracket stays in sync without any manual input.
 */
async function recomputeSeriesWins(seriesId) {
  const s = await db.prepare('SELECT * FROM playoff_series WHERE id = ?').get(seriesId);
  if (!s) return;
  const pl = await db.prepare('SELECT series_length FROM playoffs WHERE id = ?').get(s.playoff_id);
  const winsToWin = Math.ceil((pl ? pl.series_length : 7) / 2);

  // Count how many complete games each team has won in this series
  const games = await db.prepare(
    "SELECT home_team_id, away_team_id, home_score, away_score, status, is_forfeit, forfeit_winner FROM games WHERE playoff_series_id = ? AND status IN ('complete','forfeit')"
  ).all(seriesId);

  let hw = 0, lw = 0;
  for (const g of games) {
    const winner = gameWinnerSide(g);
    if (!winner) continue;
    const homeWon = winner === 'home';
    const homeIsHigh = g.home_team_id === s.high_seed_id;
    if (homeWon) {
      if (homeIsHigh) hw++; else lw++;
    } else {
      if (homeIsHigh) lw++; else hw++;
    }
  }

  let winner_id = null;
  if (hw >= winsToWin) winner_id = s.high_seed_id;
  else if (lw >= winsToWin) winner_id = s.low_seed_id;

  await db.prepare('UPDATE playoff_series SET high_seed_wins = ?, low_seed_wins = ?, winner_id = ? WHERE id = ?')
    .run(hw, lw, winner_id, seriesId);

  // When a winner is determined, delete any remaining scheduled games in this series
  if (winner_id !== null) {
    await db.prepare("DELETE FROM games WHERE playoff_series_id = ? AND status = 'scheduled' AND series_game_number IS NULL").run(seriesId);
  }
}

// GET /api/playoff-series/:id/games – games linked to a series
app.get('/api/playoff-series/:id/games', async (req, res) => {
  const games = numberSeriesGames(await db.prepare(`
    SELECT g.*,
      ht.name AS home_team_name, ht.logo_url AS home_logo,
      at.name AS away_team_name, at.logo_url AS away_logo
    FROM games g
    JOIN teams ht ON g.home_team_id = ht.id
    JOIN teams at ON g.away_team_id = at.id
    WHERE g.playoff_series_id = ?
  `).all(req.params.id));
  for (const g of games) {
    if (g.home_score != null && g.away_score != null && g.status === 'complete' && !g.is_forfeit) {
      const capped = capScoreDifferential(g.home_score, g.away_score);
      g.home_score = capped.home_score;
      g.away_score = capped.away_score;
    }
  }
  res.json(games);
});

app.get('/api/playoff-series/:id/manage-games', requireOwner, async (req, res) => {
  try {
    const series = await db.prepare(`SELECT ps.*, pl.season_id AS regular_season_id, pl.playoff_season_id, pl.series_length,
      h.name AS high_seed_name, l.name AS low_seed_name
      FROM playoff_series ps JOIN playoffs pl ON pl.id = ps.playoff_id
      LEFT JOIN teams h ON h.id = ps.high_seed_id LEFT JOIN teams l ON l.id = ps.low_seed_id
      WHERE ps.id = ?`).get(req.params.id);
    if (!series) return res.status(404).json({ error: 'Series not found' });
    const games = numberSeriesGames(await db.prepare(`SELECT g.*, h.name AS home_team_name, a.name AS away_team_name
      FROM games g JOIN teams h ON h.id = g.home_team_id JOIN teams a ON a.id = g.away_team_id
      WHERE g.playoff_series_id = ?`).all(series.id));
    const candidates = series.playoff_season_id && series.high_seed_id && series.low_seed_id
      ? await db.prepare(`SELECT g.*, h.name AS home_team_name, a.name AS away_team_name
          FROM games g JOIN teams h ON h.id = g.home_team_id JOIN teams a ON a.id = g.away_team_id
          WHERE g.season_id IN (?, ?) AND g.playoff_series_id IS NULL
            AND ((g.home_team_id = ? AND g.away_team_id = ?) OR (g.home_team_id = ? AND g.away_team_id = ?))
          ORDER BY g.date, g.game_time, g.id`).all(series.playoff_season_id, series.regular_season_id, series.high_seed_id, series.low_seed_id, series.low_seed_id, series.high_seed_id)
      : [];
    res.json({ series, games, candidates });
  } catch (err) {
    console.error('[series games] load:', err);
    res.status(500).json({ error: 'Could not load series games' });
  }
});

app.post('/api/playoff-series/:id/manage-games', requireOwner, async (req, res) => {
  const { action, game_id, number, date, game_time, home_team_id, status, home_score, away_score, move_from_regular } = req.body || {};
  const fail = (message, code = 400) => { const err = new Error(message); err.status = code; throw err; };
  if (!['number', 'link', 'unlink', 'create'].includes(action)) return res.status(400).json({ error: 'Invalid action' });
  try {
    let warning = '';
    await db.transaction(async tx => {
      const series = await tx.prepare(`SELECT ps.*, pl.season_id AS regular_season_id, pl.playoff_season_id, pl.series_length
        FROM playoff_series ps JOIN playoffs pl ON pl.id = ps.playoff_id
        WHERE ps.id = ? FOR UPDATE OF ps`).get(req.params.id);
      if (!series) fail('Series not found', 404);
      if (!series.high_seed_id || !series.low_seed_id || !series.playoff_season_id) fail('Series needs two teams and a linked playoff season');
      let games = numberSeriesGames(await tx.prepare('SELECT * FROM games WHERE playoff_series_id = ? FOR UPDATE').all(series.id));
      let resultsChanged = false;
      if (action === 'number') {
        try { games = assignSeriesNumber(games, Number(game_id), Number(number)); }
        catch (err) { fail(err.message); }
      } else if (action === 'unlink') {
        const game = games.find(g => Number(g.id) === Number(game_id));
        if (!game) fail('Game is not in this series', 404);
        await tx.prepare('UPDATE games SET playoff_series_id = NULL, series_game_number = NULL WHERE id = ?').run(game.id);
        games = games.filter(g => g.id !== game.id);
        resultsChanged = ['complete', 'forfeit'].includes(game.status);
      } else if (action === 'link') {
        const game = await tx.prepare('SELECT * FROM games WHERE id = ? FOR UPDATE').get(game_id);
        if (!game || game.playoff_series_id ||
            ![Number(series.playoff_season_id), Number(series.regular_season_id)].includes(Number(game.season_id)) ||
            !((game.home_team_id === series.high_seed_id && game.away_team_id === series.low_seed_id) ||
              (game.home_team_id === series.low_seed_id && game.away_team_id === series.high_seed_id))) {
          fail('Game must be unassigned, in this season, and between these two teams', 409);
        }
        if (Number(game.season_id) === Number(series.regular_season_id) && move_from_regular !== true) {
          fail('Confirm moving this game from the regular season to the playoff season', 409);
        }
        const gameNumber = games.reduce((max, g) => Math.max(max, g.game_number), 0) + 1;
        await tx.prepare('UPDATE games SET playoff_series_id = ?, series_game_number = ?, season_id = ? WHERE id = ?')
          .run(series.id, gameNumber, series.playoff_season_id, game.id);
        games.push({ ...game, game_number: gameNumber });
        resultsChanged = ['complete', 'forfeit'].includes(game.status);
      } else {
        const validDate = typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date) &&
          !Number.isNaN(Date.parse(`${date}T00:00:00Z`)) && new Date(`${date}T00:00:00Z`).toISOString().slice(0, 10) === date;
        const time = game_time ? parseGameTime(game_time) : null;
        if (!validDate || (game_time && (!time || Number(time.slice(0, 2)) > 23 || Number(time.slice(3)) > 59))) fail('Enter a valid date and time');
        if (!['scheduled', 'complete'].includes(status)) fail('Select scheduled or final');
        const home = Number(home_team_id);
        if (home !== series.high_seed_id && home !== series.low_seed_id) fail('Select a home team in this series');
        const away = home === series.high_seed_id ? series.low_seed_id : series.high_seed_id;
        const hs = Number(home_score), as = Number(away_score);
        if (status === 'complete' && (!Number.isInteger(hs) || !Number.isInteger(as) || hs < 0 || as < 0 || hs > 99 || as > 99 || hs === as)) fail('Enter valid, non-tied final scores from 0 to 99');
        const score = status === 'complete' ? capScoreDifferential(hs, as) : { home_score: 0, away_score: 0 };
        const gameNumber = games.reduce((max, g) => Math.max(max, g.game_number), 0) + 1;
        const inserted = await tx.prepare(`INSERT INTO games
          (home_team_id, away_team_id, home_score, away_score, date, game_time, status, season_id, playoff_series_id, series_game_number)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(home, away, score.home_score, score.away_score, date, time, status, series.playoff_season_id, series.id, gameNumber);
        games.push({ id: inserted.lastInsertRowid, game_number: gameNumber });
        resultsChanged = status === 'complete';
      }
      for (const game of games) {
        await tx.prepare('UPDATE games SET series_game_number = ? WHERE id = ? AND playoff_series_id = ?').run(game.game_number, game.id, series.id);
      }
      if (resultsChanged) {
        const completed = await tx.prepare("SELECT * FROM games WHERE playoff_series_id = ? AND status IN ('complete','forfeit')").all(series.id);
        let high = 0, low = 0;
        for (const game of completed) {
          const side = gameWinnerSide(game);
          const winner = side === 'home' ? game.home_team_id : side === 'away' ? game.away_team_id : null;
          if (winner === series.high_seed_id) high++;
          else if (winner === series.low_seed_id) low++;
        }
        const needed = Math.ceil((series.series_length || 7) / 2);
        const winner = high >= needed && high > low ? series.high_seed_id : low >= needed && low > high ? series.low_seed_id : null;
        await tx.prepare('UPDATE playoff_series SET high_seed_wins = ?, low_seed_wins = ?, winner_id = ? WHERE id = ?').run(high, low, winner, series.id);
        if (winner !== series.winner_id) {
          const later = await tx.prepare('SELECT id FROM playoff_series WHERE playoff_id = ? AND round_number > ? LIMIT 1').get(series.playoff_id, series.round_number);
          if (later) warning = 'The series winner changed. Review later rounds; their matchups were not changed.';
        }
      }
    });
    res.json({ ok: true, warning });
  } catch (err) {
    if (!err.status) console.error('[series games] save:', err);
    res.status(err.status || 500).json({ error: err.status ? err.message : 'Could not save series games' });
  }
});

// PATCH /api/playoffs/:playoffId/teams/:teamId – update a playoff team's seed
app.patch('/api/playoffs/:playoffId/teams/:teamId', requireOwner, async (req, res) => {
  const { seed } = req.body;
  if (seed === undefined || seed === null || isNaN(Number(seed))) {
    return res.status(400).json({ error: 'seed must be a number' });
  }
  const row = await db.prepare(
    'SELECT id FROM playoff_teams WHERE playoff_id = ? AND team_id = ?'
  ).get(req.params.playoffId, req.params.teamId);
  if (!row) return res.status(404).json({ error: 'Team not in this playoff' });
  await db.prepare('UPDATE playoff_teams SET seed = ? WHERE playoff_id = ? AND team_id = ?')
    .run(Number(seed), req.params.playoffId, req.params.teamId);
  res.json({ ok: true });
});

// DELETE /api/playoffs/:id
app.delete('/api/playoffs/:id', requireOwner, async (req, res) => {
  const playoff = await db.prepare('SELECT * FROM playoffs WHERE id = ?').get(req.params.id);
  if (!playoff) return res.status(404).json({ error: 'Playoff not found' });
  // Delete auto-generated scheduled games for this playoff; unlink any manually-completed ones
  await db.prepare('DELETE FROM games WHERE status = ? AND playoff_series_id IN (SELECT id FROM playoff_series WHERE playoff_id = ?)').run('scheduled', req.params.id);
  await db.prepare('UPDATE games SET playoff_series_id = NULL, series_game_number = NULL WHERE playoff_series_id IN (SELECT id FROM playoff_series WHERE playoff_id = ?)').run(req.params.id);
  await db.prepare('DELETE FROM playoff_series WHERE playoff_id = ?').run(req.params.id);
  await db.prepare('DELETE FROM playoff_teams WHERE playoff_id = ?').run(req.params.id);
  await db.prepare('DELETE FROM playoffs WHERE id = ?').run(req.params.id);
  // Delete the auto-created playoff season (and any remaining games assigned to it)
  if (playoff.playoff_season_id) {
    await db.prepare('UPDATE games SET season_id = NULL WHERE season_id = ?').run(playoff.playoff_season_id);
    await db.prepare('DELETE FROM seasons WHERE id = ? AND is_playoff = 1').run(playoff.playoff_season_id);
  }
  res.json({ ok: true });
});

// ── EA Matches ─────────────────────────────────────────────────────────────

function mapResult(val) {
  const str = String(val ?? '');
  if (str === '1') return 'W';
  if (str === '2') return 'L';
  if (str === '5') return 'OTL';
  if (str === '6') return 'OTW';
  return str;
}

function readEAField(obj, candidates) {
  if (!obj || typeof obj !== 'object') return undefined;
  for (const c of candidates) {
    if (obj[c] !== undefined && obj[c] !== null && obj[c] !== '') return obj[c];
    const lc = c.toLowerCase();
    for (const k of Object.keys(obj)) {
      if (k.toLowerCase() === lc && obj[k] !== undefined && obj[k] !== null && obj[k] !== '') {
        return obj[k];
      }
    }
  }
  return undefined;
}

function normalizeEAPosition(pos) {
  if (!pos) return '';
  const p = String(pos).toLowerCase();
  if (p === 'goalie' || p === 'g' || p === '0') return 'G';
  if (p === 'defensemen' || p === 'defense' || p === 'd') return 'D';
  if (p === 'leftwing' || p === 'lw') return 'LW';
  if (p === 'rightwing' || p === 'rw') return 'RW';
  if (p === 'center' || p === 'c') return 'C';
  return String(pos);
}

function mapEAPlayer(player) {
  const penaltyShots = eaPenaltyShotStats(player);
  let position = normalizeEAPosition(readEAField(player, ['position']));
  if (position === 'D') {
    const ps = String(player.posSorted ?? '');
    if (ps === '2') position = 'LD';
    else if (ps === '1') position = 'RD';
  }
  const goals = Number(readEAField(player, ['goals', 'skgoals'])) || 0;
  const assists = Number(readEAField(player, ['assists', 'skassists'])) || 0;
  const passAttempts = Number(readEAField(player, ['passAttempts', 'skpassattempts'])) || 0;
  const rawPassPct = readEAField(player, ['passPct', 'skpasspct']);
  const passPct = rawPassPct != null ? parseFloat(rawPassPct) : null;
  const passCompletions = (passAttempts > 0 && passPct != null)
    ? Math.round((passPct / 100) * passAttempts)
    : 0;

  const offensiveRating = Number(readEAField(player, ['offensiveRating', 'skoffense', 'ratingOffense'])) || 0;
  const defensiveRating = Number(readEAField(player, ['defensiveRating', 'skdefense', 'ratingDefense'])) || 0;
  const teamPlayRating = Number(readEAField(player, ['teamPlayRating', 'skteamplay', 'ratingTeamplay'])) || 0;
  let overallRating = Number(readEAField(player, ['overallRating', 'rating', 'skoverall', 'skrating'])) || 0;
  if (!overallRating && (offensiveRating > 0 || defensiveRating > 0 || teamPlayRating > 0)) {
    overallRating = Math.round((offensiveRating + defensiveRating + teamPlayRating) / 3);
  }

  return {
    name: readEAField(player, ['playerName', 'name', 'playername']) || 'Unknown',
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
    blockedShots: Number(readEAField(player, ['blockedShots', 'skbs'])) || 0,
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
    toi: Number(readEAField(player, ['toiseconds', 'skToi', 'toi'])) || 0,
    saves: Number(readEAField(player, ['saves', 'glsaves'])) || 0,
    savesPct: readEAField(player, ['savesPct', 'glsavePct']) != null ? parseFloat(readEAField(player, ['savesPct', 'glsavePct'])) : null,
    goalsAgainst: Number(readEAField(player, ['goalsAgainst', 'glga'])) || 0,
    shotsAgainst: Number(readEAField(player, ['shotsAgainst', 'glshots'])) || 0,
  };
}

// Helper: build the structured game object used by both EA match endpoints
function _eaGameInfo(game) {
  return {
    id: game.id, date: game.date, status: game.status, is_overtime: game.is_overtime,
    home_team: { id: game.home_team_id, name: game.home_team_name, ea_club_id: game.home_ea_club_id },
    away_team: { id: game.away_team_id, name: game.away_team_name, ea_club_id: game.away_ea_club_id },
    home_score: game.home_score, away_score: game.away_score, ea_match_id: game.ea_match_id || null,
  };
}

// Helper: process raw EA match array into the picker-friendly format
function _processEAMatches(raw, game, side) {
  if (side === 'away') {
    const swapped = { ...game, home_ea_club_id: game.away_ea_club_id, away_ea_club_id: game.home_ea_club_id };
    return _processEAMatches(raw, swapped).map(m => ({
      ...m,
      homeScore: m.awayScore, awayScore: m.homeScore,
      homeShots: m.awayShots, awayShots: m.homeShots,
      players: m.awayPlayers, awayPlayers: m.players,
      result: ({ W: 'L', L: 'W', OTW: 'OTL', OTL: 'OTW' })[m.result] || m.result,
    }));
  }
  const matchArray = Array.isArray(raw) ? raw : (raw.raw || []);
  return matchArray.map(m => {
    const myClub = m.clubs && m.clubs[String(game.home_ea_club_id)];
    if (!myClub) return null;
    const oppId = String(myClub.opponentClubId);
    const oppClub = m.clubs && m.clubs[oppId];
    const oppName = (oppClub && oppClub.details && oppClub.details.name) || `Club ${oppId}`;
    const isScheduledOpponent = !!game.away_ea_club_id && String(game.away_ea_club_id) === oppId;
    const players = Object.values((m.players && m.players[String(game.home_ea_club_id)]) || {}).map(mapEAPlayer);
    const awayPlayers = Object.values((m.players && m.players[oppId]) || {}).map(mapEAPlayer);
    const isOvertime = String(myClub.result) === '5' || String(myClub.result) === '6'
      || (oppClub && (String(oppClub.result) === '5' || String(oppClub.result) === '6'));
    return {
      matchId: m.matchId, timestamp: m.timestamp || 0,
      date: m.timestamp ? new Date(m.timestamp * 1000).toISOString().split('T')[0] : null,
      result: mapResult(myClub.result),
      isOvertime,
      homeScore: Number(myClub.score) || 0, awayScore: Number(myClub.opponentScore) || 0,
      homeShots: myClub.shots != null ? Number(myClub.shots) : null,
      awayShots: oppClub && oppClub.shots != null ? Number(oppClub.shots) : null,
      opponentClubId: oppId, opponentClubName: oppName, isScheduledOpponent, players, awayPlayers,
    };
  }).filter(Boolean);
}

const _eaMatchCache = new Map();
const EA_CACHE_TTL_MS = 60 * 1000;

async function fetchEA(url) {
  const targetUrl = EA_PROXY_URL ? url.replace('https://proclubs.ea.com', EA_PROXY_URL) : url;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const res = await fetch(targetUrl, {
      signal: controller.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36',
        Accept: 'application/json, text/plain, */*',
        'Accept-Language': 'en-US,en;q=0.9',
        Referer: 'https://www.ea.com/',
        Origin: 'https://www.ea.com',
      },
    });
    const body = await res.text();
    if (!res.ok) {
      const err = new Error(`EA API returned HTTP ${res.status}`);
      err.eaStatus = res.status;
      err.eaBody = body.slice(0, 500);
      throw err;
    }
    try { return JSON.parse(body); } catch (e) {
      const err = new Error(`Failed to parse EA JSON: ${e.message}`);
      err.eaStatus = res.status;
      err.eaBody = body.slice(0, 500);
      throw err;
    }
  } catch (e) {
    if (e.name === 'AbortError') throw new Error('EA API request timed out');
    throw e;
  } finally {
    clearTimeout(timer);
  }
}
// GET: fetches EA Pro Clubs API server-side and returns processed match data.
app.get('/api/games/:id/ea-matches', async (req, res) => {
  const game = await db.prepare(`
    SELECT g.*, ht.name AS home_team_name, ht.ea_club_id AS home_ea_club_id,
      at.name AS away_team_name, at.ea_club_id AS away_ea_club_id
    FROM games g JOIN teams ht ON g.home_team_id = ht.id JOIN teams at ON g.away_team_id = at.id
    WHERE g.id = ?
  `).get(req.params.id);
  if (!game) return res.status(404).json({ error: 'Game not found' });
  const side = req.query.side === 'away' ? 'away' : 'home';
  const clubId = side === 'away' ? game.away_ea_club_id : game.home_ea_club_id;
  if (!clubId) return res.status(400).json({ error: (side === 'away' ? 'Away' : 'Home') + ' team has no EA club ID configured' });

  const cacheKey = req.params.id + ':' + side;
  const _cached = _eaMatchCache.get(cacheKey);
  if (_cached && Date.now() - _cached.ts < EA_CACHE_TTL_MS) {
    return res.json({ ..._cached.data, game: _eaGameInfo(game) });
  }

  const eaUrl = `https://proclubs.ea.com/api/nhl/clubs/matches?matchType=club_private&platform=common-gen5&clubIds=${clubId}`;
  let raw;
  try {
    raw = await fetchEA(eaUrl);
  } catch (err) {
    return res.status(502).json({ error: 'EA Pro Clubs API is currently unreachable', details: err.message, ea_status: err.eaStatus || null, ea_body: err.eaBody || null, ea_url: eaUrl, game: _eaGameInfo(game) });
  }
  let matches;
  try {
    matches = _processEAMatches(raw, game, side);
  } catch (err) {
    console.error('[ea-matches] Invalid EA match data:', err.message);
    return res.status(502).json({ error: `Invalid EA match data: ${err.message}` });
  }
  const result = { game: _eaGameInfo(game), matches };
  _eaMatchCache.set(cacheKey, { data: result, ts: Date.now() });
  res.json(result);
});

// POST: client fetches the EA URL above from the browser and sends the raw
// response body here for server-side processing into the picker format.
app.post('/api/games/:id/ea-matches', async (req, res) => {
  const game = await db.prepare(`
    SELECT g.*, ht.name AS home_team_name, ht.ea_club_id AS home_ea_club_id,
      at.name AS away_team_name, at.ea_club_id AS away_ea_club_id
    FROM games g JOIN teams ht ON g.home_team_id = ht.id JOIN teams at ON g.away_team_id = at.id
    WHERE g.id = ?
  `).get(req.params.id);
  if (!game) return res.status(404).json({ error: 'Game not found' });
  if (!game.home_ea_club_id) return res.status(400).json({ error: 'Home team has no EA club ID configured' });
  const raw = req.body;
  if (!raw || (typeof raw !== 'object' && !Array.isArray(raw))) {
    return res.status(400).json({ error: 'Request body must be the raw EA JSON response' });
  }
  let matches;
  try {
    matches = _processEAMatches(raw, game);
  } catch (err) {
    console.error('[ea-matches] Invalid EA match data:', err.message);
    return res.status(400).json({ error: `Invalid EA match data: ${err.message}` });
  }
  const result = { game: _eaGameInfo(game), matches };
  _eaMatchCache.set(req.params.id, { data: result, ts: Date.now() });
  res.json(result);
});

// ── EA Club Matches proxy ──────────────────────────────────────────────────
// Standalone proxy endpoint for fetching EA Pro Clubs match data.
// Usage: GET /api/clubmatches?clubId=6021
// This allows direct testing of the EA API proxy without needing a game record.
app.get('/api/clubmatches', async (req, res) => {
  const clubId = req.query.clubId || req.query.clubIds || '6021';
  const matchType = req.query.matchType || 'club_private';
  const platform = req.query.platform || 'common-gen5';
  const eaUrl = `https://proclubs.ea.com/api/nhl/clubs/matches?matchType=${encodeURIComponent(matchType)}&platform=${encodeURIComponent(platform)}&clubIds=${encodeURIComponent(clubId)}`;
  try {
    const data = await fetchEA(eaUrl);
    res.json(data);
  } catch (err) {
    res.status(err.eaStatus || 502).json({
      error: err.message,
      ea_status: err.eaStatus || null,
      ea_body: err.eaBody || null,
      ea_url: eaUrl,
    });
  }
});

// ── Discord OAuth2 routes ──────────────────────────────────────────────────

// Step 1 – redirect the browser to Discord's authorization page.
// ?token=<player_token>  → link an existing account (from dashboard)
// (no token)             → called during registration
app.get('/api/discord/connect', async (req, res) => {
  if (!DISCORD_CLIENT_ID || !DISCORD_CLIENT_SECRET) return res.status(501).json({ error: 'Discord OAuth is not configured on this server. Set DISCORD_CLIENT_ID and DISCORD_CLIENT_SECRET environment variables.' });
  const redirectUri = DISCORD_REDIRECT_URI || `${req.protocol}://${req.get('host')}/api/discord/callback`;
  const playerToken = req.query.token || '';
  const explicitMode = req.query.mode || '';
  let mode;
  if (explicitMode === 'login') {
    mode = 'login';
  } else if (playerToken && _verifyPlayerToken(playerToken)) {
    mode = 'player';
  } else {
    mode = 'register';
  }
  const userId = mode === 'player' ? _verifyPlayerToken(playerToken) : null;
  // Encode state as an HMAC-signed token so it survives serverless cold starts
  const state  = _signPayload({ mode, userId, redirectUri, exp: Date.now() + 10 * 60 * 1000 });
  const params = new URLSearchParams({
    client_id: DISCORD_CLIENT_ID, redirect_uri: redirectUri,
    response_type: 'code', scope: 'identify', state,
  });
  res.redirect(`https://discord.com/api/oauth2/authorize?${params}`);
});

// Step 2 – Discord sends the browser back here with ?code=&state=
app.get('/api/discord/callback', async (req, res) => {
  const { code, state, error } = req.query;
  if (error) return res.redirect(`/register.html?discord_error=${encodeURIComponent(error)}`);
  const stateData = _verifyPayload(state);
  if (!stateData) return res.redirect('/register.html?discord_error=expired');
  try {
    // Exchange code for access token
    const tokenRes = await fetch('https://discord.com/api/oauth2/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: DISCORD_CLIENT_ID, client_secret: DISCORD_CLIENT_SECRET,
        grant_type: 'authorization_code', code, redirect_uri: stateData.redirectUri || `${req.protocol}://${req.get('host')}/api/discord/callback`,
      }),
    });
    if (!tokenRes.ok) throw new Error('token_exchange_failed');
    const tokenData = await tokenRes.json();
    // Fetch the Discord user's profile
    const userRes = await fetch('https://discord.com/api/users/@me', {
      headers: { Authorization: `Bearer ${tokenData.access_token}` },
    });
    if (!userRes.ok) throw new Error('user_fetch_failed');
    const du = await userRes.json();
    const discord_id = du.id;
    const discord    = du.username;
    console.log('[auth] discord callback: mode=', stateData.mode, 'discord_id=', discord_id, 'discord=', discord);

    // Auto-link an unlinked players record whose discord_id matches the authenticated Discord account.
    async function autoLinkPlayerByDiscord(userId, discordId, discordName) {
      await db.transaction(async tx => {
        await require('./pending-staff-roles').linkVerifiedDiscordPlayer(tx, { userId, discordId, discordName, isOwnerUser });
      });
    }

    if (stateData.mode === 'player') {
      // Update existing logged-in player
      await db.prepare('UPDATE users SET discord_id = ?, discord = ? WHERE id = ?').run(discord_id, discord, stateData.userId);
      await autoLinkPlayerByDiscord(stateData.userId, discord_id, discord);
      return res.redirect('/dashboard.html?discord_linked=1');
    } else if (stateData.mode === 'login') {
      // Discord login: check if a user with this discord_id exists
      const existingUser = await db.prepare('SELECT id, username, platform FROM users WHERE discord_id = ?').get(discord_id);
      if (existingUser) {
        await autoLinkPlayerByDiscord(existingUser.id, discord_id, discord);
        // Create a player session token and redirect straight to dashboard.
        // This avoids the fragile register.js → POST /api/players/login chain.
        const authToken = _signPlayerToken(existingUser.id);
        const userJson = encodeURIComponent(JSON.stringify({ id: existingUser.id, username: existingUser.username, platform: existingUser.platform }));
        console.log('[auth] discord login: existing user found, redirecting to dashboard. user_id=', existingUser.id);
        return res.redirect(`/dashboard.html?auth_token=${encodeURIComponent(authToken)}&auth_user=${userJson}`);
      } else {
        // No account found — redirect to registration with Discord info pre-filled
        const linkToken = _signPayload({ discord_id, discord, purpose: 'discord_registration', exp: Date.now() + 10 * 60 * 1000 });
        return res.redirect(`/register.html?discord_token=${encodeURIComponent(linkToken)}&discord_username=${encodeURIComponent(discord)}&discord_new=1`);
      }
    } else {
      // Create a signed token for the registration page to pick up
      const linkToken = _signPayload({ discord_id, discord, purpose: 'discord_registration', exp: Date.now() + 10 * 60 * 1000 });
      return res.redirect(`/register.html?discord_token=${encodeURIComponent(linkToken)}&discord_username=${encodeURIComponent(discord)}`);
    }
  } catch (err) {
    const dest = stateData.mode === 'player' ? '/dashboard.html' : '/register.html';
    return res.redirect(`${dest}?discord_error=${encodeURIComponent(err.message)}`);
  }
});

// Step 3 – Registration page verifies the pending discord link token before submitting.
app.get('/api/discord/pending', async (req, res) => {
  const { token } = req.query;
  const pending = _verifyPayload(token);
  if (!pending || pending.purpose !== 'discord_registration' || !pending.discord_id || !pending.discord) return res.status(404).json({ error: 'Invalid or expired Discord link token' });
  res.json({ discord_id: pending.discord_id, discord: pending.discord });
});

// ── Game admin management (owner only) ────────────────────────────────────

require('./pending-staff-roles').register(app, { db, requireOwner, isOwnerUser });

// List users who are game admins
app.get('/api/admin/game-admins', requireOwner, async (_req, res) => {
  const admins = await db.prepare(
    "SELECT id, username, discord FROM users WHERE role = 'game_admin' ORDER BY username "
  ).all();
  res.json(admins);
});

// Search registered users by username prefix (owner only, used when adding game admins)
app.get('/api/admin/users/search', requireOwner, async (req, res) => {
  const q = (req.query.q || '').trim();
  if (!q) return res.json([]);
  const users = await db.prepare(
    "SELECT id, username, discord, role FROM users WHERE username ILIKE ? ORDER BY username LIMIT 20"
  ).all(`${q}%`);
  res.json(users);
});

// List all registered users (for admin link-player dropdown)
app.get('/api/admin/users', requireOwner, async (_req, res) => {
  const users = await db.prepare(
    'SELECT id, username, discord FROM users ORDER BY username'
  ).all();
  res.json(users);
});

// Promote a user to game admin
app.post('/api/admin/game-admins/:userId', requireOwner, async (req, res) => {
  const user = await db.prepare('SELECT * FROM users WHERE id = ?').get(req.params.userId);
  if (!user) return res.status(404).json({ error: 'User not found' });
  if (isOwnerUser(user))
    return res.status(400).json({ error: "Cannot change the owner's role" });
  await db.prepare("UPDATE users SET role = 'game_admin' WHERE id = ?").run(user.id);
  res.json({ ok: true });
});

// Demote a game admin back to regular user
app.delete('/api/admin/game-admins/:userId', requireOwner, async (req, res) => {
  const user = await db.prepare('SELECT * FROM users WHERE id = ?').get(req.params.userId);
  if (!user) return res.status(404).json({ error: 'User not found' });
  if (user.role !== 'game_admin' || isOwnerUser(user)) return res.status(400).json({ error: 'User is not a game admin' });
  const updated = await db.prepare("UPDATE users SET role = NULL WHERE id = ? AND role = 'game_admin' RETURNING id").get(user.id);
  if (!updated) return res.status(409).json({ error: 'User role changed; refresh and try again' });
  // With stateless tokens the old admin token will fail on next /api/auth/status
  // check because the DB role is re-verified.
  res.json({ ok: true });
});

app.get('/api/admin/moderators', requireOwner, async (_req, res) => {
  const moderators = await db.prepare("SELECT id, username, discord FROM users WHERE role = 'moderator' ORDER BY username").all();
  res.json(moderators);
});

app.post('/api/admin/moderators/:userId', requireOwner, async (req, res) => {
  const user = await db.prepare('SELECT * FROM users WHERE id = ?').get(req.params.userId);
  if (!user) return res.status(404).json({ error: 'User not found' });
  if (isOwnerUser(user) || (user.role && user.role !== 'moderator')) return res.status(400).json({ error: 'User already has another role or voting access' });
  const updated = await db.prepare("UPDATE users SET role = 'moderator' WHERE id = ? AND (role IS NULL OR role = 'moderator') RETURNING id").get(user.id);
  if (!updated) return res.status(409).json({ error: 'User role changed; refresh and try again' });
  res.json({ ok: true });
});

app.delete('/api/admin/moderators/:userId', requireOwner, async (req, res) => {
  const user = await db.prepare('SELECT * FROM users WHERE id = ?').get(req.params.userId);
  if (!user) return res.status(404).json({ error: 'User not found' });
  if (user.role !== 'moderator' || isOwnerUser(user)) return res.status(400).json({ error: 'User is not a moderator' });
  const updated = await db.prepare("UPDATE users SET role = NULL WHERE id = ? AND role = 'moderator' RETURNING id").get(user.id);
  if (!updated) return res.status(409).json({ error: 'User role changed; refresh and try again' });
  res.json({ ok: true });
});

// ── Easy admin setup (no login required) ──────────────────────────────────
// POST /api/admin/setup/promote  — promote a user to game_admin or owner.
// Protected by ADMIN_SECRET env var.  This lets the site owner promote admins
// with a simple curl command instead of navigating the full admin panel:
//   curl -X POST https://yoursite.com/api/admin/setup/promote \
//     -H 'Content-Type: application/json' \
//     -d '{"username":"SomeUser","secret":"your-admin-secret"}'
// To set a new site owner by Discord ID, also pass "role":"owner".
app.post('/api/admin/setup/promote', async (req, res) => {
  const setupKey = process.env.ADMIN_SECRET || process.env.ADMIN_PASSWORD;
  if (!setupKey) return res.status(501).json({ error: 'ADMIN_SECRET environment variable is not configured. Set it on your server to use this endpoint.' });
  const { username, discord_id, secret, role } = req.body;
  if (!secret || secret !== setupKey) return res.status(403).json({ error: 'Invalid secret' });
  if (!username && !discord_id) return res.status(400).json({ error: 'Provide "username" or "discord_id" to identify the user' });
  const user = username
    ? await db.prepare('SELECT * FROM users WHERE username = ?').get(username.trim())
    : await db.prepare('SELECT * FROM users WHERE discord_id = ?').get(discord_id);
  if (!user) return res.status(404).json({ error: 'User not found. They must register first.' });
  if (role === 'owner') {
    // Set this user as the site owner by updating their discord_id to match OWNER_DISCORD_ID
    // (or inform them to set OWNER_DISCORD_ID env var to this user's discord_id)
    if (!user.discord_id) return res.status(400).json({ error: 'User must have a linked Discord account to be set as owner. Set OWNER_DISCORD_ID env var to their Discord ID.' });
    return res.json({ ok: true, message: `To make "${user.username}" the site owner, set the OWNER_DISCORD_ID environment variable to "${user.discord_id}" and redeploy.`, discord_id: user.discord_id });
  }
  await db.prepare("UPDATE users SET role = 'game_admin' WHERE id = ?").run(user.id);
  res.json({ ok: true, message: `"${user.username}" has been promoted to game admin.` });
});

// ── Historical data import ─────────────────────────────────────────────────
// POST /api/admin/import  — owner-only bulk import endpoint.
// Accepts JSON produced by scripts/scrape-mystatsonline.js (or hand-crafted):
// {
//   "seasons": [
//     {
//       "name": "Season 1",
//       "league_type": "threes",          // optional: "threes" | "sixes" | ""
//       "games": [                         // optional array of game results
//         {
//           "date": "2022-01-15",
//           "home_team": "Team A",
//           "away_team": "Team B",
//           "home_score": 5,
//           "away_score": 3,
//           "is_overtime": false           // optional
//         }
//       ],
//       "player_stats": [                  // optional season-level aggregate stats
//         {
//           "team": "Team A",
//           "player_name": "PlayerX",
//           "position": "C",               // "G" for goalies
//           "games_played": 10,
//           "goals": 5, "assists": 8,
//           "plus_minus": 3, "pim": 4,
//           "shots": 30, "pp_goals": 1, "sh_goals": 0, "gwg": 1,
//           // Goalie-only fields:
//           "saves": 0, "save_pct": null, "goals_against": 0,
//           "goalie_wins": 0, "goalie_losses": 0, "shutouts": 0, "gaa": null
//         }
//       ]
//     }
//   ]
// }
app.post('/api/admin/import', requireAdmin, async (req, res) => {
  const { seasons } = req.body || {};
  if (!Array.isArray(seasons) || seasons.length === 0) {
    return res.status(400).json({ error: 'Request body must contain a non-empty "seasons" array.' });
  }

  const summary = { seasons_created: 0, seasons_existing: 0, teams_created: 0, games_created: 0, games_skipped: 0, stats_rows: 0 };
  const teamCache = new Map();

  try {
    await db.transaction(async (tx) => {
      const findTeam    = tx.prepare('SELECT id FROM teams WHERE name = ?');
      const insertTeam  = tx.prepare('INSERT INTO teams (name, conference, division, league_type, color1, color2) VALUES (?, \'\', \'\', ?, \'\', \'\')');
      const findSeason  = tx.prepare('SELECT id FROM seasons WHERE name = ?');
      const insertSeason = tx.prepare('INSERT INTO seasons (name, is_active, league_type) VALUES (?, 0, ?)');
      const findGame    = tx.prepare('SELECT id FROM games WHERE home_team_id=? AND away_team_id=? AND date=?');
      const insertGame  = tx.prepare(`
        INSERT INTO games (home_team_id, away_team_id, home_score, away_score, date, status, season_id, is_overtime)
        VALUES (?, ?, ?, ?, ?, 'complete', ?, ?)
      `);
      const deleteSPS   = tx.prepare('DELETE FROM season_player_stats WHERE season_id = ? AND player_name = ?');
      const insertSPS   = tx.prepare(`
        INSERT INTO season_player_stats
          (season_id, team_id, player_name, position, games_played,
           goals, assists, plus_minus, pim, shots, pp_goals, sh_goals, gwg,
           saves, save_pct, goals_against, goalie_wins, goalie_losses, shutouts, gaa, source)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'mystatsonline')
      `);

      async function getOrCreateTeam(name, leagueType) {
        if (!name) return null;
        if (teamCache.has(name)) return teamCache.get(name);
        let row = await findTeam.get(name);
        if (!row) {
          const result = await insertTeam.run(name, leagueType || '');
          teamCache.set(name, result.lastInsertRowid);
          summary.teams_created++;
          return result.lastInsertRowid;
        }
        teamCache.set(name, row.id);
        return row.id;
      }

      for (const s of seasons) {
        const sName       = String(s.name || '').trim();
        const leagueType  = String(s.league_type || '').trim();
        if (!sName) continue;

        let seasonId;
        const existingSeason = await findSeason.get(sName);
        if (existingSeason) {
          seasonId = existingSeason.id;
          summary.seasons_existing++;
        } else {
          const r = await insertSeason.run(sName, leagueType);
          seasonId = r.lastInsertRowid;
          summary.seasons_created++;
        }

        for (const g of (s.games || [])) {
          const homeId = await getOrCreateTeam(g.home_team, leagueType);
          const awayId = await getOrCreateTeam(g.away_team, leagueType);
          if (!homeId || !awayId) continue;
          const date = String(g.date || '').trim();
          if (!date) continue;
          const existing = await findGame.get(homeId, awayId, date);
          if (existing) { summary.games_skipped++; continue; }
          await insertGame.run(homeId, awayId, g.home_score || 0, g.away_score || 0, date, seasonId, g.is_overtime ? 1 : 0);
          summary.games_created++;
        }

        for (const ps of (s.player_stats || [])) {
          const pName = String(ps.player_name || '').trim();
          if (!pName) continue;
          const teamId = ps.team ? await getOrCreateTeam(ps.team, leagueType) : null;
          await deleteSPS.run(seasonId, pName);
          await insertSPS.run(
            seasonId, teamId, pName,
            ps.position || '',
            ps.games_played || 0,
            ps.goals || 0, ps.assists || 0,
            ps.plus_minus || 0, ps.pim || 0,
            ps.shots || 0, ps.pp_goals || 0, ps.sh_goals || 0, ps.gwg || 0,
            ps.saves || 0,
            ps.save_pct != null ? ps.save_pct : null,
            ps.goals_against || 0,
            ps.goalie_wins || 0, ps.goalie_losses || 0, ps.shutouts || 0,
            ps.gaa != null ? ps.gaa : null
          );
          summary.stats_rows++;
        }
      }
    });
    res.json({ ok: true, summary });
  } catch (err) {
    console.error('[import] error:', err);
    res.status(500).json({ error: err.message });
  }
});

// ── Historical stats: season_player_stats reader ──────────────────────────
// GET /api/stats/historical?season_id=X
// Returns season_player_stats rows for seasons that have no game_player_stats.
app.get('/api/stats/historical', async (req, res) => {
  const seasonId = req.query.season_id ? Number(req.query.season_id) : null;
  const sf = seasonId ? 'AND sps.season_id = ?' : '';
  const params = seasonId ? [seasonId] : [];

  const skaters = await db.prepare(`
    SELECT sps.player_name AS name, sps.season_id,
      COALESCE(s.name,'') AS season_name, COALESCE(s.league_type,'') AS league_type,
      t.id AS team_id, COALESCE(t.name,'FA') AS team_name,
      t.logo_url AS team_logo, t.color1 AS team_color1, t.color2 AS team_color2,
      sps.position, sps.games_played AS gp,
      sps.goals, sps.assists, (sps.goals + sps.assists) AS points,
      sps.plus_minus, sps.pim, sps.shots,
      sps.pp_goals, sps.sh_goals, sps.gwg,
      0 AS overall_rating, 0 AS offensive_rating, 0 AS defensive_rating, 0 AS team_play_rating,
      CASE WHEN sps.shots > 0 THEN ROUND(sps.goals*100.0/sps.shots,1) ELSE NULL END AS shot_pct,
      NULL AS fow_pct, NULL AS pass_pct_calc,
      0 AS hits, 0 AS toi, 0 AS apt, 0 AS blocked_shots,
      0 AS faceoff_wins, 0 AS faceoff_total,
      0 AS deflections, 0 AS interceptions, 0 AS giveaways, 0 AS takeaways,
      0 AS pass_attempts, 0 AS pass_completions, 0 AS hat_tricks, 0 AS penalties_drawn,
      0 AS shot_attempts, 0 AS saucer_passes, 0 AS pk_clears,
      0 AS player_wins, 0 AS player_losses, 0 AS player_otl,
      0 AS goal_support
    FROM season_player_stats sps
    LEFT JOIN teams t ON t.id = sps.team_id
    LEFT JOIN seasons s ON s.id = sps.season_id
    WHERE (sps.position IS NULL OR sps.position = '' OR sps.position != 'G') ${sf}
    ORDER BY points DESC, goals DESC
  `).all(...params);

  const goalies = await db.prepare(`
    SELECT sps.player_name AS name, sps.season_id,
      COALESCE(s.name,'') AS season_name, COALESCE(s.league_type,'') AS league_type,
      t.id AS team_id, COALESCE(t.name,'FA') AS team_name,
      t.logo_url AS team_logo, t.color1 AS team_color1, t.color2 AS team_color2,
      sps.games_played AS gp, sps.goals, sps.assists,
      sps.saves, sps.save_pct, sps.goals_against,
      sps.goalie_wins, sps.goalie_losses, sps.shutouts, sps.gaa,
      0 AS overall_rating, 0 AS shots_against, 0 AS toi,
      0 AS penalty_shot_attempts, 0 AS penalty_shot_ga,
      0 AS breakaway_shots, 0 AS breakaway_saves,
      0 AS desperation_saves, 0 AS poke_check_saves,
      0 AS goalie_otw, 0 AS goalie_otl, NULL AS shots_per_game, 0 AS goal_support
    FROM season_player_stats sps
    LEFT JOIN teams t ON t.id = sps.team_id
    LEFT JOIN seasons s ON s.id = sps.season_id
    WHERE sps.position = 'G' ${sf}
    ORDER BY sps.save_pct DESC
  `).all(...params);

  res.json({ skaters, goalies });
});

// ── MSO Scraper JSON import ────────────────────────────────────────────────
// POST /api/admin/import-mso-json
// Accepts the JSON output from scripts/mso_scraper directly.
// Body: { season_name, league_type, games: [ ... ] }
// Each game object has: id, date, time, home_team, away_team, home_score,
// away_score, game_type ("regular"|"playoff"), playoff_round,
// mso_source_url, stats { skaters, goalies } or forfeit.
// Playoff games are placed into a "<season_name> Playoffs" season with full
// bracket structures (playoffs, playoff_series, playoff_teams tables).

app.post('/api/admin/import-mso-json', requireOwner, async (req, res) => {
  const { season_name, season_id, league_type, games } = req.body || {};
  if (!season_name && !season_id) {
    return res.status(400).json({ error: '"season_name" or "season_id" is required.' });
  }
  if (!Array.isArray(games) || games.length === 0) {
    return res.status(400).json({ error: '"games" must be a non-empty array.' });
  }
  const sName = (season_name || '').trim();
  const lt = String(league_type || '').trim();

  // ── Helpers ──────────────────────────────────────────────────────────────

  function decodeEntities(s) {
    if (!s) return '';
    // Decode &amp; last to avoid double-unescaping (e.g. &amp;lt; → &lt; → <)
    return s.replace(/&lt;/g, '<').replace(/&gt;/g, '>')
            .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&nbsp;/g, ' ')
            .replace(/\u00a0/g, ' ').replace(/&amp;/g, '&').trim();
  }

  function parseDate(dateStr) {
    if (!dateStr) return '';
    const stripped = dateStr.replace(/^[A-Za-z]+\s+/, '');
    const d = new Date(stripped);
    if (!isNaN(d.getTime()) && d.getFullYear() > 2000) {
      return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
    }
    const d2 = new Date(dateStr);
    if (!isNaN(d2.getTime()) && d2.getFullYear() > 2000) {
      return `${d2.getFullYear()}-${String(d2.getMonth()+1).padStart(2,'0')}-${String(d2.getDate()).padStart(2,'0')}`;
    }
    return dateStr;
  }

  function parseRoundNumber(roundStr) {
    if (!roundStr) return 1;
    const m = roundStr.match(/ROUND\s+(\d+)/i);
    return m ? parseInt(m[1], 10) : 1;
  }

  function num(v) {
    if (v === undefined || v === null || v === '' || v === '-') return 0;
    const n = parseFloat(String(v).replace(/[^0-9.\-]/g, ''));
    return isNaN(n) ? 0 : n;
  }

  /** "X" → 1, "" → 0, numeric string → number */
  function flag(v) {
    if (v === 'X' || v === 'x') return 1;
    if (!v || v === '' || v === '-') return 0;
    const n = parseInt(v, 10);
    return isNaN(n) ? 0 : n;
  }

  // ── Parse scraper stats into game_player_stats-compatible objects ───────

  /** Round to integer (defence-in-depth for INTEGER columns). */
  const iNum = v => Math.round(num(v));

  function parseSkaterStats(skatersObj, side) {
    const players = [];
    if (!skatersObj || !skatersObj[side]) return players;
    const fields = skatersObj._fields || [];
    const fi = {};
    fields.forEach((f, i) => { fi[f.toUpperCase()] = i; });
    const posIdx = fi['POS'];
    const VALID_POS = new Set(['C','D','LW','RW','F','G','LD','RD','W']);
    for (const [key, vals] of Object.entries(skatersObj[side])) {
      if (key === '_fields' || !Array.isArray(vals)) continue;
      // Fix misalignment: if POS is in the header but missing from the values
      // array (vals is shorter by 1), the values are shifted left. Detect this
      // by checking whether the value at the POS index looks like a valid
      // position string.  If not, insert a placeholder so the remaining
      // indices line up with the _fields header again.
      let v = vals;
      if (posIdx !== undefined && v.length === fields.length - 1) {
        const candidate = String(v[posIdx] || '').trim().toUpperCase();
        if (!VALID_POS.has(candidate)) {
          v = [...vals.slice(0, posIdx), '', ...vals.slice(posIdx)];
        }
      }
      // Read actual position from POS field (e.g. C, LW, LD)
      let pos = 'F';
      if (posIdx !== undefined) {
        const raw = String(v[posIdx] || '').replace(/\u00a0/g, '').trim().toUpperCase();
        if (raw && VALID_POS.has(raw) && raw !== 'G') pos = raw;
      }
      const foW = iNum(v[fi['FOW']]);
      const foTotal = iNum(v[fi['FO']]);
      players.push({
        player_name: decodeEntities(v[0] || key),
        position:    pos,
        goals:       iNum(v[fi['G']]),
        assists:     iNum(v[fi['A']]),
        shots:       iNum(v[fi['S']]),
        pim:         iNum(v[fi['PIM']]),
        plus_minus:  iNum(v[fi['+/-']]),
        pp_goals:    iNum(v[fi['PPG']]),
        sh_goals:    iNum(v[fi['SHG']]),
        gwg:         iNum(v[fi['WG']]),
        hits:        iNum(v[fi['HITS']]),
        toi:         Math.round(num(v[fi['TOI']]) * 60), // MSO stores TOI in minutes; convert to seconds
        blocked_shots: iNum(v[fi['BS']]),
        faceoff_wins:  foW,
        faceoff_losses: foTotal > foW ? foTotal - foW : 0,
        interceptions:  iNum(v[fi['INT']]),
        giveaways:      iNum(v[fi['GVA']]),
        takeaways:      iNum(v[fi['TKA']]),
        pass_attempts:     iNum(v[fi['PA']]),
        pass_completions:  iNum(v[fi['PC']]),
        hat_tricks:        iNum(v[fi['HT']]),
        penalties_drawn:   iNum(v[fi['PS']]),
      });
    }
    return players;
  }

  function parseGoalieStats(goaliesObj, side) {
    const players = [];
    if (!goaliesObj || !goaliesObj[side]) return players;
    const fields = goaliesObj._fields || [];
    const fi = {};
    fields.forEach((f, i) => { fi[f.toUpperCase()] = i; });
    for (const [key, vals] of Object.entries(goaliesObj[side])) {
      if (key === '_fields' || !Array.isArray(vals)) continue;
      const svpRaw = fi['SV%'] !== undefined ? vals[fi['SV%']] : '';
      let svp = null;
      if (svpRaw && svpRaw !== '-') {
        svp = parseFloat(svpRaw);
        if (!isNaN(svp)) svp = Math.round(svp * 1000) / 1000;
        else svp = null;
      }
      players.push({
        player_name:   decodeEntities(vals[0] || key),
        position:      'G',
        goals:         iNum(vals[fi['G']]),
        assists:       iNum(vals[fi['A']]),
        shots_against: iNum(vals[fi['SA']]),
        goals_against: iNum(vals[fi['GA']]),
        saves:         iNum(vals[fi['SV']]),
        save_pct:      svp,
        gaa:           fi['GAA'] !== undefined && vals[fi['GAA']] ? parseFloat(vals[fi['GAA']]) || null : null,
        toi:           Math.round(num(vals[fi['TOI']]) * 60), // MSO stores TOI in minutes; convert to seconds
        shutouts:      flag(vals[fi['SO']]),
        goalie_wins:   flag(vals[fi['W']]),
        goalie_losses: flag(vals[fi['L']]),
        goalie_otw:    flag(vals[fi['OTW']]),
        goalie_otl:    flag(vals[fi['OTL']]),
        penalty_shot_attempts: iNum(vals[fi['PSA']]),
        penalty_shot_ga:       iNum(vals[fi['PSGA']]),
      });
    }
    return players;
  }

  // ── Main import logic ──────────────────────────────────────────────────

  const summary = {
    season: sName || `Season #${season_id}`,
    teams_created: 0,
    games_created: 0,
    games_skipped: 0,
    stats_imported: 0,
    playoff_series_created: 0,
    errors: [],
  };

  const teamCache = new Map();
  async function getOrCreateTeam(name) {
    const decoded = decodeEntities(name);
    if (!decoded) return null;
    if (teamCache.has(decoded)) return teamCache.get(decoded);
    let row = await db.prepare('SELECT id FROM teams WHERE name = ?').get(decoded);
    if (!row) {
      const r = await db.prepare("INSERT INTO teams (name, conference, division, league_type, color1, color2) VALUES (?, '', '', ?, '', '')").run(decoded, lt);
      teamCache.set(decoded, r.lastInsertRowid);
      summary.teams_created++;
      return r.lastInsertRowid;
    }
    teamCache.set(decoded, row.id);
    return row.id;
  }

  async function insertGameWithStats(g, gameSeasonId, playoffSeriesId) {
    const homeId = await getOrCreateTeam(g.home_team);
    const awayId = await getOrCreateTeam(g.away_team);
    if (!homeId || !awayId) { summary.games_skipped++; summary.errors.push(`Game ${g.id}: missing team name`); return; }
    const date = parseDate(g.date);
    if (!date) { summary.games_skipped++; summary.errors.push(`Game ${g.id}: missing date`); return; }
    const msoGameId = g.id ? `mso:${g.id}` : null;

    // Dedup by MSO game ID
    if (msoGameId) {
      const existing = await db.prepare('SELECT id FROM games WHERE ea_match_id = ?').get(msoGameId);
      if (existing) { summary.games_skipped++; return; }
    }

    const scheduled = g.status === 'scheduled';
    const homeScore = scheduled ? 0 : (parseInt(g.home_score, 10) || 0);
    const awayScore = scheduled ? 0 : (parseInt(g.away_score, 10) || 0);
    const isOT = g.ot ? 1 : 0;
    const isForfeit = g.forfeit ? 1 : 0;
    // The scraper sets g.draw=true for cancelled/in-progress MSO games (not actual ties)
    const status = scheduled ? 'scheduled' : (g.forfeit ? 'forfeit' : (g.draw ? 'cancelled' : 'complete'));

    const r = await db.prepare(`
      INSERT INTO games (home_team_id, away_team_id, home_score, away_score, date, status, season_id, is_overtime, playoff_series_id, ea_match_id, is_forfeit)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(homeId, awayId, homeScore, awayScore, date, status, gameSeasonId, isOT, playoffSeriesId, msoGameId, isForfeit);
    const gameId = r.lastInsertRowid;
    summary.games_created++;

    // Parse and insert embedded stats
    if (!scheduled && g.stats && g.stats.skaters && g.stats.goalies) {
      try {
        // NOTE: In MSO JSON the stats 'home'/'away' labels are inverted relative
        // to the game's home_team/away_team.  The MSO scraper puts the first
        // (visitor) section under 'home' and the second (home) under 'away'.
        const homeSkaters = parseSkaterStats(g.stats.skaters, 'away');
        const awaySkaters = parseSkaterStats(g.stats.skaters, 'home');
        const homeGoalies = parseGoalieStats(g.stats.goalies, 'away');
        const awayGoalies = parseGoalieStats(g.stats.goalies, 'home');
        const allPlayers = [...homeSkaters, ...homeGoalies, ...awaySkaters, ...awayGoalies];
        for (const p of allPlayers) await ensurePlayerRecord(p.player_name, p.position);
        const insertPlayers = async (tx, players, teamId) => {
          for (const p of players) {
            const isGoalie = p.position === 'G';
            let gw = 0, gl = 0, otw = 0, otl = 0, so = 0;
            if (isGoalie) {
              so = p.shutouts || 0;
              if (isOT) {
                otw = p.goalie_wins || 0;
                otl = p.goalie_losses || 0;
              } else {
                gw = p.goalie_wins || 0;
                gl = p.goalie_losses || 0;
              }
            }
            await tx.prepare(`
              INSERT INTO game_player_stats
                (game_id, team_id, player_name, position,
                 goals, assists, shots, pim, plus_minus, blocked_shots,
                 faceoff_wins, faceoff_losses, giveaways, takeaways, pp_goals, sh_goals, gwg, hits, toi,
                 saves, save_pct, goals_against, shots_against,
                 goalie_wins, goalie_losses, goalie_otw, goalie_otl, shutouts,
                 penalty_shot_attempts, penalty_shot_ga,
                 pass_attempts, pass_completions, interceptions, hat_tricks, penalties_drawn)
              VALUES (?,?,?,?, ?,?,?,?,?,?, ?,?,?,?,?,?,?,?,?, ?,?,?,?, ?,?,?,?,?, ?,?, ?,?,?,?,?)
            `).run(
              gameId, teamId, p.player_name, p.position,
              Math.round(p.goals || 0), Math.round(p.assists || 0), Math.round(p.shots || 0), Math.round(p.pim || 0),
              Math.round(p.plus_minus || 0), Math.round(p.blocked_shots || 0),
              Math.round(p.faceoff_wins || 0), Math.round(p.faceoff_losses || 0),
              Math.round(p.giveaways || 0), Math.round(p.takeaways || 0),
              Math.round(p.pp_goals || 0), Math.round(p.sh_goals || 0), Math.round(p.gwg || 0), Math.round(p.hits || 0), Math.round(p.toi || 0),
              isGoalie ? Math.round(p.saves || 0) : 0,
              isGoalie ? p.save_pct : null,
              isGoalie ? Math.round(p.goals_against || 0) : 0,
              isGoalie ? Math.round(p.shots_against || 0) : 0,
              gw, gl, otw, otl, so,
              isGoalie ? Math.round(p.penalty_shot_attempts || 0) : 0,
              isGoalie ? Math.round(p.penalty_shot_ga || 0) : 0,
              Math.round(p.pass_attempts || 0), Math.round(p.pass_completions || 0),
              Math.round(p.interceptions || 0), Math.round(p.hat_tricks || 0),
              Math.round(p.penalties_drawn || 0)
            );
          }
        };
        if (allPlayers.length) await db.transaction(async tx => {
          await insertPlayers(tx, [...homeSkaters, ...homeGoalies], homeId);
          await insertPlayers(tx, [...awaySkaters, ...awayGoalies], awayId);
        });
        if (homeSkaters.length + awaySkaters.length + homeGoalies.length + awayGoalies.length) summary.stats_imported++;
      } catch (e) {
        summary.errors.push(`Game ${g.id}: stats not imported: ${e.message}`);
      }
    }
  }

  try {
    // Separate games by type
    const regularGames = [];
    const playoffGames = [];
    for (const g of games) {
      if (g.game_type === 'playoff') playoffGames.push(g);
      else regularGames.push(g);
    }

    // Create / find the regular season
    let seasonId;
    let resolvedSeasonName = sName;
    let resolvedLt = lt;
    if (season_id) {
      // Use the provided existing season
      const existing = await db.prepare('SELECT id, name, league_type FROM seasons WHERE id = ?').get(season_id);
      if (!existing) {
        return res.status(400).json({ error: `Season with id ${season_id} not found.` });
      }
      seasonId = existing.id;
      resolvedSeasonName = existing.name;
      resolvedLt = existing.league_type || lt;
    } else {
      const existingSeason = lt
        ? await db.prepare('SELECT id FROM seasons WHERE name = ? AND is_playoff = 0 AND league_type = ?').get(sName, lt)
        : await db.prepare('SELECT id FROM seasons WHERE name = ? AND is_playoff = 0').get(sName);
      if (existingSeason) {
        seasonId = existingSeason.id;
      } else {
        const ord = await db.prepare('SELECT COALESCE(MAX(sort_order), 0) AS m FROM seasons').get();
        const r = await db.prepare('INSERT INTO seasons (name, is_active, league_type, sort_order) VALUES (?, 0, ?, ?)').run(sName, lt, Number(ord.m) + 1);
        seasonId = r.lastInsertRowid;
      }
    }
    summary.season = resolvedSeasonName;

    // Import regular-season games
    for (const g of regularGames) {
      await insertGameWithStats(g, seasonId, null);
    }

    // Import playoff games
    if (playoffGames.length > 0) {
      // Create / find the playoff season
      const playoffSeasonName = `${resolvedSeasonName} Playoffs`;
      let playoffSeasonId;
      const existingPS = await db.prepare('SELECT id FROM seasons WHERE name = ? AND is_playoff = 1 AND COALESCE(league_type, \'\') = ?').get(playoffSeasonName, resolvedLt || '');
      if (existingPS) {
        playoffSeasonId = existingPS.id;
      } else {
        const ord = await db.prepare('SELECT COALESCE(MAX(sort_order), 0) AS m FROM seasons').get();
        const r = await db.prepare('INSERT INTO seasons (name, is_active, league_type, is_playoff, parent_season_id, sort_order) VALUES (?, 0, ?, 1, ?, ?)').run(playoffSeasonName, resolvedLt, seasonId, Number(ord.m) + 1);
        playoffSeasonId = r.lastInsertRowid;
      }

      // Create / find the playoff bracket
      let playoffId;
      const existingPlayoff = await db.prepare('SELECT id FROM playoffs WHERE season_id = ?').get(seasonId);
      if (existingPlayoff) {
        playoffId = existingPlayoff.id;
      } else {
        const playoffTeamNames = new Set();
        for (const g of playoffGames) {
          playoffTeamNames.add(decodeEntities(g.home_team));
          playoffTeamNames.add(decodeEntities(g.away_team));
        }
        const r = await db.prepare(
          'INSERT INTO playoffs (season_id, teams_qualify, min_games_played, series_length, playoff_season_id) VALUES (?, ?, 0, 7, ?)'
        ).run(seasonId, playoffTeamNames.size, playoffSeasonId);
        playoffId = r.lastInsertRowid;
        let seed = 1;
        for (const teamName of playoffTeamNames) {
          const teamId = await getOrCreateTeam(teamName);
          if (teamId) {
            await db.prepare('INSERT INTO playoff_teams (playoff_id, team_id, seed) VALUES (?, ?, ?)').run(playoffId, teamId, seed++);
          }
        }
      }

      // Group games by round then by matchup
      const roundMap = new Map();
      for (const g of playoffGames) {
        const rn = parseRoundNumber(g.playoff_round);
        if (!roundMap.has(rn)) roundMap.set(rn, new Map());
        const matchups = roundMap.get(rn);
        const t1 = decodeEntities(g.home_team);
        const t2 = decodeEntities(g.away_team);
        const matchupKey = [t1, t2].sort().join('\0');
        if (!matchups.has(matchupKey)) matchups.set(matchupKey, []);
        matchups.get(matchupKey).push(g);
      }

      // Create series and insert games
      for (const [roundNumber, matchups] of roundMap) {
        let seriesNum = 1;
        for (const [, seriesGames] of matchups) {
          const t1Name = decodeEntities(seriesGames[0].home_team);
          const t2Name = decodeEntities(seriesGames[0].away_team);
          const t1Id = await getOrCreateTeam(t1Name);
          const t2Id = await getOrCreateTeam(t2Name);

          // Check if series already exists
          let seriesId;
          const existingSeries = await db.prepare(
            'SELECT id FROM playoff_series WHERE playoff_id = ? AND round_number = ? AND ((high_seed_id = ? AND low_seed_id = ?) OR (high_seed_id = ? AND low_seed_id = ?))'
          ).get(playoffId, roundNumber, t1Id, t2Id, t2Id, t1Id);

          if (existingSeries) {
            seriesId = existingSeries.id;
          } else {
            // Determine seeds
            const s1 = await db.prepare('SELECT seed FROM playoff_teams WHERE playoff_id = ? AND team_id = ?').get(playoffId, t1Id);
            const s2 = await db.prepare('SELECT seed FROM playoff_teams WHERE playoff_id = ? AND team_id = ?').get(playoffId, t2Id);
            const seed1 = s1 ? s1.seed : 99;
            const seed2 = s2 ? s2.seed : 99;
            const highSeedId = seed1 <= seed2 ? t1Id : t2Id;
            const lowSeedId  = seed1 <= seed2 ? t2Id : t1Id;
            const highSeedNum = Math.min(seed1, seed2);
            const lowSeedNum  = Math.max(seed1, seed2);

            // Tally wins
            let highWins = 0, lowWins = 0;
            for (const sg of seriesGames) {
              if (sg.status === 'scheduled' || sg.draw) continue;
              const hScore = parseInt(sg.home_score, 10) || 0;
              const aScore = parseInt(sg.away_score, 10) || 0;
              if (hScore === aScore) continue;
              const sgHomeId = await getOrCreateTeam(decodeEntities(sg.home_team));
              const winnerId = hScore > aScore ? sgHomeId : await getOrCreateTeam(decodeEntities(sg.away_team));
              if (winnerId === highSeedId) highWins++;
              else lowWins++;
            }
            const winnerId = highWins > lowWins ? highSeedId : (lowWins > highWins ? lowSeedId : null);

            const sr = await db.prepare(
              'INSERT INTO playoff_series (playoff_id, round_number, series_number, high_seed_id, low_seed_id, high_seed_num, low_seed_num, high_seed_wins, low_seed_wins, winner_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
            ).run(playoffId, roundNumber, seriesNum, highSeedId, lowSeedId, highSeedNum, lowSeedNum, highWins, lowWins, winnerId);
            seriesId = sr.lastInsertRowid;
            summary.playoff_series_created++;
          }

          for (const g of seriesGames) {
            await insertGameWithStats(g, playoffSeasonId, seriesId);
          }
          seriesNum++;
        }
      }
    }

    res.json({ ok: true, summary });
  } catch (err) {
    console.error('[import-mso-json] error:', err);
    res.status(500).json({ error: err.message });
  }
});

// Fetches a TeamLinkt season (games + per-player stats) in the MSO JSON shape;
// the admin UI then posts it to /api/admin/import-mso-json.
app.get('/api/admin/teamlinkt/games', requireOwner, async (req, res) => {
  const tl = require('./teamlinkt');
  const season = tl.SEASONS.find(s => String(s.number) === String(req.query.season));
  if (!season) return res.status(400).json({ error: 'Unknown TeamLinkt season' });
  try {
    const result = await tl.fetchGames(season.id);
    res.json({ season: season.name, ...result });
  } catch (err) {
    console.error('[teamlinkt] fetch error:', err);
    res.status(502).json({ error: `Could not read TeamLinkt: ${err.message}` });
  }
});

// ── Excel schedule import ──────────────────────────────────────────────────
// POST /api/admin/import-excel
// Accepts a multipart/form-data request with:
//   file        — .xlsx / .xls Excel file (schedule exported from mystatsonline)
//   season_name — string, name for this season
//   league_type — "threes" | "sixes" | ""
//   league_id   — numeric mystatsonline league ID (e.g. 73879)
//                 used to build the game-detail URL for fetching player stats.
//
// Excel column layout (flexible — detected from header row):
//   Date / Time  |  Home team  |  Home score  |  OT  |  Away score  |  Away team  |  Location  |  Status  |  IDGame
//
// For each game row that has an IDGame value the server fetches:
//   https://www.mystatsonline.com/hockey/visitor/league/schedule_scores/game_score_hockey.aspx?IDLeague=<id>&IDGame=<id>
// and parses the skater / goalie stats tables, storing them in game_player_stats.

// ── shared HTML / HTTP helpers (used by the Excel import only) ────────────

function _mso_fetchUrl(url, redirectCount = 0, request = {}) {
  return new Promise((resolve, reject) => {
    if (redirectCount > 10) return reject(new Error('Too many redirects'));
    let parsed;
    try { parsed = new URL(url); } catch (e) { return reject(e); }
    if (parsed.protocol !== 'https:' || parsed.hostname !== 'www.mystatsonline.com' || parsed.port || parsed.username || parsed.password) {
      return reject(new Error('Invalid MyStatsOnline redirect'));
    }
    const lib = parsed.protocol === 'https:' ? https : http;
    const options = {
      hostname: parsed.hostname,
      path: parsed.pathname + parsed.search,
      port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
      method: request.body === undefined ? 'GET' : 'POST',
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; EHL-Importer/1.0)',
        'Accept': 'text/html,application/xhtml+xml',
        ...(request.body === undefined ? {} : {
          'Content-Type': 'application/x-www-form-urlencoded',
          'Content-Length': Buffer.byteLength(request.body),
        }),
        ...(request.cookie ? { Cookie: request.cookie } : {}),
      },
    };
    const req = lib.request(options, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        if (request.body !== undefined) {
          res.resume();
          return reject(new Error('Unexpected redirect while submitting schedule filters'));
        }
        const next = new URL(res.headers.location, url).toString();
        res.resume();
        return resolve(_mso_fetchUrl(next, redirectCount + 1));
      }
      let body = '';
      res.setEncoding('utf8');
      res.on('data', chunk => {
        body += chunk;
        if (body.length > 5 * 1024 * 1024) req.destroy(new Error('MyStatsOnline response is too large'));
      });
      res.on('end', () => resolve({ status: res.statusCode, body, cookies: res.headers['set-cookie'] || [] }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.setTimeout(30000, () => { req.destroy(new Error('Request timed out')); });
    if (request.body !== undefined) req.write(request.body);
    req.end();
  });
}

function _mso_stripTags(str) {
  let t = str.replace(/<[^>]*>/g, ' ');
  t = t.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
       .replace(/&apos;/g, "'").replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&');
  t = t.replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
       .replace(/&#x([\da-fA-F]+);/g, (_, n) => String.fromCodePoint(parseInt(n, 16)));
  return t.replace(/\s+/g, ' ').trim();
}

function _mso_parseTableHtml(tableHtml) {
  const rows = [];
  const rowRe = /<tr[\s\S]*?<\/tr>/gi;
  let rowM;
  while ((rowM = rowRe.exec(tableHtml)) !== null) {
    const cells = [];
    const cellRe = /<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi;
    let cellM;
    while ((cellM = cellRe.exec(rowM[0])) !== null) cells.push(_mso_stripTags(cellM[1]));
    if (cells.length > 0) rows.push(cells);
  }
  return rows;
}

function _mso_colIdx(headers, ...names) {
  for (const name of names) {
    const idx = headers.findIndex(h => h.toLowerCase() === name.toLowerCase());
    if (idx >= 0) return idx;
  }
  for (const name of names) {
    if (name.length <= 2) continue;
    const idx = headers.findIndex(h => h.toLowerCase().includes(name.toLowerCase()));
    if (idx >= 0) return idx;
  }
  return -1;
}

function _mso_num(val) {
  if (val === undefined || val === null || val === '' || val === '-') return 0;
  const n = parseFloat(String(val).replace(/[^0-9.\-]/g, ''));
  return isNaN(n) ? 0 : n;
}

function _mso_flag(val) {
  return /^(x|yes|true)$/i.test(String(val || '').trim()) ? 1 : _mso_num(val);
}

function _mso_toiSeconds(value) {
  const text = String(value || '').trim();
  const clock = text.match(/^(\d+):([0-5]\d)$/);
  return clock ? Number(clock[1]) * 60 + Number(clock[2]) : Math.round(_mso_num(text) * 60);
}

function _m_parseRowsWithoutFooter(tableHtml) {
  return _mso_parseTableHtml(tableHtml.replace(/<tfoot\b[\s\S]*?<\/tfoot>/gi, ''));
}

function _mso_gameUrl(value) {
  let url;
  try { url = new URL(value); } catch { throw new Error('Enter a valid MyStatsOnline game link'); }
  if (url.protocol !== 'https:' || url.hostname !== 'www.mystatsonline.com' || url.port || url.username || url.password ||
      url.pathname.toLowerCase() !== '/hockey/visitor/league/schedule_scores/game_score_hockey.aspx') {
    throw new Error('Enter a valid MyStatsOnline game link');
  }
  const league = url.searchParams.getAll('IDLeague');
  const game = url.searchParams.getAll('IDGame');
  if (league.length !== 1 || game.length !== 1 || !/^\d+$/.test(league[0]) || !/^\d+$/.test(game[0])) {
    throw new Error('The game link must include numeric IDLeague and IDGame values');
  }
  return `https://www.mystatsonline.com/hockey/visitor/league/schedule_scores/game_score_hockey.aspx?IDLeague=${league[0]}&IDGame=${game[0]}`;
}

function _mso_parseGameHeader(html) {
  const content = html.split('<!-- LOGO / TEAM / TOTAL GOALS -->')[1];
  if (!content) throw new Error('MyStatsOnline game header was not found');
  const header = content.split('<!-- STATS HEADER -->')[0];
  const side = sideName => {
    const match = header.match(new RegExp(`id=["']maincontent_labTeamSide${sideName}["'][^>]*>([^<]+)<[\\s\\S]*?<span class=["']mso-big mso-bold["']>([\\s\\S]*?)<\\/span>`, 'i'));
    if (!match) throw new Error('Could not identify MyStatsOnline teams');
    return { side: _mso_stripTags(match[1]).toLowerCase(), name: _mso_stripTags(match[2]) };
  };
  const left = side('Left'), right = side('Right');
  if (!['home', 'away'].includes(left.side) || !['home', 'away'].includes(right.side) || left.side === right.side) {
    throw new Error('Could not identify home and away teams');
  }
  const score = sideName => {
    const match = header.match(new RegExp(`id=["']maincontent_pnl${sideName}Total["'][^>]*>\\s*<strong>\\s*(\\d+)\\s*<\\/strong>`, 'i'));
    if (!match) throw new Error('Game has no recorded score');
    return Number(match[1]);
  };
  const status = header.match(/<span class=["']mso-xbig["'][^>]*>\s*([^<]+)<\/span>/i);
  const statusText = status ? _mso_stripTags(status[1]) : '';
  left.score = score('Left');
  right.score = score('Right');
  const shotsSection = content.match(/id=["']maincontent_divShots["'][\s\S]*?(?=<div id=["']maincontent_divPP["'])/i);
  if (shotsSection) {
    const shots = [...shotsSection[0].matchAll(/<strong>\s*(\d+)\s*<\/strong>/gi)].map(m => Number(m[1]));
    if (shots.length === 2) { left.shots = shots[0]; right.shots = shots[1]; }
  }
  const date = html.match(/<i class=["']fa fa-calendar["']><\/i>\s*([^<]+)/i);
  return { home: left.side === 'home' ? left : right, away: left.side === 'away' ? left : right,
    status: statusText, isFinal: /^final(?:\s*\(ot\))?$/i.test(statusText),
    isOvertime: /\(ot\)/i.test(statusText), date: date ? _mso_stripTags(date[1]) : '' };
}

function _mso_parseGameDetailHtml(html) {
  const homePlayers = [];
  const awayPlayers = [];
  // Extract only leaf tables (innermost tables that contain no nested <table>).
  // The MSO game-score page wraps stats tables inside layout tables; the old
  // lazy regex stopped at the FIRST </table> and handed us a mangled outer-table
  // chunk instead of the actual data table.  A stack-based scan fixes this.
  const rawTables = [];
  {
    const lc = html.toLowerCase();
    let pos = 0;
    while (pos < lc.length) {
      const tStart = lc.indexOf('<table', pos);
      if (tStart === -1) break;
      const tOpenEnd = lc.indexOf('>', tStart);
      if (tOpenEnd === -1) break;
      let depth = 1, scanPos = tOpenEnd + 1, tEnd = -1;
      while (scanPos < lc.length) {
        const nextOpen  = lc.indexOf('<table', scanPos);
        const nextClose = lc.indexOf('</table', scanPos);
        if (nextClose === -1) break;
        if (nextOpen !== -1 && nextOpen < nextClose) { depth++; scanPos = nextOpen + 1; }
        else { depth--; if (depth === 0) { tEnd = nextClose + 8; break; } scanPos = nextClose + 1; }
      }
      if (tEnd === -1) { pos++; continue; }
      const tableHtml = html.slice(tStart, tEnd);
      // Only keep leaf tables (no nested <table> inside the opening tag's content)
      if (!/<table/i.test(tableHtml.slice(tableHtml.indexOf('>') + 1))) {
        rawTables.push({ tableHtml, start: tStart });
      }
      pos = tStart + 1; // advance by 1 so we also descend into any nested tables
    }
    rawTables.sort((a, b) => a.start - b.start);
  }

  // Walk leaf tables in document order.  The HTML between consecutive leaf
  // tables contains the section headings ("Visitor"/"Home") that tell us which
  // team each table belongs to.  MSO lists the visiting team first, so we
  // default sectionIsAway = true.
  let sectionIsAway = true;
  let hasDetectedSection = false;
  let prevEnd = 0;
  const skaterTables = []; // { rows, isAway }
  const goalieTables = [];

  for (const { tableHtml, start } of rawTables) {
    const interText = html.slice(prevEnd, start).toLowerCase();
    if (/\b(visitor|visitors|visiting|away)\b/.test(interText)) {
      sectionIsAway = true;
      hasDetectedSection = true;
    } else if (/\bhome\b/.test(interText) && !/\b(away|visitor)\b/.test(interText)) {
      sectionIsAway = false;
      hasDetectedSection = true;
    }
    prevEnd = start + tableHtml.length;

    const tableId = (tableHtml.match(/\bid=["']([^"']+)["']/i) || [])[1] || '';
    const sideMatch = tableId.match(/gv(?:Skaters|Goalies)(Visitor|Home)_gvPlayers/i);
    const tableIsAway = sideMatch ? sideMatch[1].toLowerCase() === 'visitor' : sectionIsAway;
    const rows = _m_parseRowsWithoutFooter(tableHtml);
    if (rows.length < 2) continue;
    const headers = rows[0].map(h => h.toLowerCase());

    const hasGoalieNameCol = headers.some(h => h === 'goalies' || h === 'goalie');
    const hasShotsAgainst  = headers.some(h => h === 'sa' || h.includes('shots against') || h.includes('shots a'));
    const hasSaves         = headers.some(h => h === 'sv' || h === 'saves' || h === 'svs');
    const isGoalie = (hasGoalieNameCol || hasShotsAgainst) && hasSaves;

    const hasPlayerCol  = headers.some(h => h === 'players' || h === 'player' || h === 'name' || h === 'skater');
    const hasGoalsCol   = headers.some(h => h === 'g' || h === 'goals');
    const hasAssistsCol = headers.some(h => h === 'a' || h === 'assists');
    // Position column is not always present (e.g. 3-on-3 formats) — don't require it
    const isSkater = hasPlayerCol && hasGoalsCol && hasAssistsCol;

    if (isGoalie)      goalieTables.push({ rows, isAway: tableIsAway, explicitSide: !!sideMatch });
    else if (isSkater) skaterTables.push({ rows, isAway: tableIsAway, explicitSide: !!sideMatch });
  }

  // No section headings found → fall back to positional assumption:
  // first stats block = away/visitor (index 0), second = home (index 1)
  if (!hasDetectedSection) {
    skaterTables.forEach((t, i) => { if (!t.explicitSide) t.isAway = (i === 0); });
    goalieTables.forEach((t, i) => { if (!t.explicitSide) t.isAway = (i === 0); });
  }

  const _parseSkaters = (rows, target) => {
    const h = rows[0].map(v => v.toLowerCase());
    const playerIdx= _mso_colIdx(h, 'players','player','name');
    const posIdx   = _mso_colIdx(h, 'pos','position');
    const gIdx     = _mso_colIdx(h, 'g','goals');
    const aIdx     = _mso_colIdx(h, 'a','assists');
    const sIdx     = _mso_colIdx(h, 's','shots');
    const pimIdx   = _mso_colIdx(h, 'pim');
    const pmIdx    = _mso_colIdx(h, '+/-','plus/minus','plusminus');
    const ppgIdx   = _mso_colIdx(h, 'ppg','pp');
    const shgIdx   = _mso_colIdx(h, 'shg','sh');
    const gwgIdx   = _mso_colIdx(h, 'wg','gwg','game winning');
    const hitsIdx  = _mso_colIdx(h, 'hits');
    const bsIdx    = _mso_colIdx(h, 'bs','blocked');
    const fowIdx   = _mso_colIdx(h, 'fow','fo wins','faceoff wins');
    const foIdx    = _mso_colIdx(h, 'fo','faceoffs');
    const gvaIdx   = _mso_colIdx(h, 'gva','giveaways');
    const tkaIdx   = _mso_colIdx(h, 'tka','takeaways');
    const toiIdx   = _mso_colIdx(h, 'toi','time on ice');
    const intIdx   = _mso_colIdx(h, 'int', 'interceptions');
    const paIdx    = _mso_colIdx(h, 'pa', 'pass attempts');
    const pcIdx    = _mso_colIdx(h, 'pc', 'pass completions');
    const pcPctIdx = _mso_colIdx(h, 'pc%', 'pass percentage');
    const htIdx    = _mso_colIdx(h, 'ht', 'hat tricks');

    for (let i = 1; i < rows.length; i++) {
      const row = rows[i];
      const name = playerIdx >= 0 ? row[playerIdx] : '';
      if (!name || /^totals?$/i.test(name)) continue;
      const pos = posIdx >= 0 ? row[posIdx].toUpperCase() : 'F';
      if (pos === 'G') continue;
      const foW   = fowIdx >= 0 ? _mso_num(row[fowIdx]) : 0;
      const foTot = foIdx >= 0 && foIdx !== fowIdx ? _mso_num(row[foIdx]) : 0;
      target.push({
        player_name:    name.trim(),
        position:       pos || 'F',
        goals:          gIdx   >= 0 ? _mso_num(row[gIdx])   : 0,
        assists:        aIdx   >= 0 ? _mso_num(row[aIdx])   : 0,
        shots:          sIdx   >= 0 ? _mso_num(row[sIdx])   : 0,
        pim:            pimIdx >= 0 ? _mso_num(row[pimIdx]) : 0,
        plus_minus:     pmIdx  >= 0 ? _mso_num(row[pmIdx])  : 0,
        pp_goals:       ppgIdx >= 0 ? _mso_num(row[ppgIdx]) : 0,
        sh_goals:       shgIdx >= 0 ? _mso_num(row[shgIdx]) : 0,
        gwg:            gwgIdx >= 0 ? _mso_num(row[gwgIdx]) : 0,
        hits:           hitsIdx>= 0 ? _mso_num(row[hitsIdx]): 0,
        blocked_shots:  bsIdx  >= 0 ? _mso_num(row[bsIdx])  : 0,
        faceoff_wins:   foW,
        faceoff_losses: foTot > foW ? foTot - foW : 0,
        giveaways:      gvaIdx >= 0 ? _mso_num(row[gvaIdx]) : 0,
        takeaways:      tkaIdx >= 0 ? _mso_num(row[tkaIdx]) : 0,
        toi:            toiIdx >= 0 ? _mso_toiSeconds(row[toiIdx]) : 0,
        interceptions:  intIdx >= 0 ? _mso_num(row[intIdx]) : 0,
        pass_attempts:  paIdx >= 0 ? _mso_num(row[paIdx]) : 0,
        pass_completions: pcIdx >= 0 ? _mso_num(row[pcIdx]) : 0,
        pass_pct: pcPctIdx >= 0 && row[pcPctIdx] && row[pcPctIdx] !== '-' ? _mso_num(row[pcPctIdx]) : null,
        hat_tricks:     htIdx >= 0 ? _mso_num(row[htIdx]) : 0,
      });
      const p = target[target.length - 1];
      for (const [field, idx] of Object.entries({
        goals: gIdx, assists: aIdx, shots: sIdx, pim: pimIdx, plus_minus: pmIdx,
        pp_goals: ppgIdx, sh_goals: shgIdx, gwg: gwgIdx, hits: hitsIdx,
        blocked_shots: bsIdx, faceoff_wins: fowIdx, giveaways: gvaIdx, takeaways: tkaIdx,
        toi: toiIdx, interceptions: intIdx, pass_attempts: paIdx, pass_completions: pcIdx, pass_pct: pcPctIdx, hat_tricks: htIdx,
      })) if (idx < 0) delete p[field];
      if (fowIdx < 0 || foIdx < 0 || fowIdx === foIdx) delete p.faceoff_losses;
    }
  };

  const _parseGoalies = (rows, target) => {
    const h = rows[0].map(v => v.toLowerCase());
    const playerIdx= _mso_colIdx(h, 'goalies','goalie','players','player','name');
    const saIdx    = _mso_colIdx(h, 'sa','shots against','shots a');
    const gaIdx    = _mso_colIdx(h, 'ga','goals against');
    const svIdx    = _mso_colIdx(h, 'sv','saves');
    const gaaIdx   = _mso_colIdx(h, 'gaa');
    const svpIdx   = _mso_colIdx(h, 'sv%','save%','save pct');
    const soIdx    = _mso_colIdx(h, 'so','shutouts');
    const wIdx     = _mso_colIdx(h, 'w','wins');
    const lIdx     = _mso_colIdx(h, 'l','losses');
    const toiIdx   = _mso_colIdx(h, 'toi','time on ice');
    const psaIdx   = _mso_colIdx(h, 'psa','penalty shot attempts');
    const psgaIdx  = _mso_colIdx(h, 'psga','penalty shot goals');
    const otwIdx   = _mso_colIdx(h, 'otw','ot win');
    const otlIdx   = _mso_colIdx(h, 'otl','ot loss');
    const gIdx     = _mso_colIdx(h, 'g', 'goals');
    const aIdx     = _mso_colIdx(h, 'a', 'assists');

    for (let i = 1; i < rows.length; i++) {
      const row = rows[i];
      const name = playerIdx >= 0 ? row[playerIdx] : '';
      if (!name || /^totals?$/i.test(name)) continue;
      const svpRaw = svpIdx >= 0 ? row[svpIdx] : '';
      const svp = svpRaw
        ? parseFloat(svpRaw.replace('%','').trim()) / (svpRaw.includes('%') ? 100 : 1)
        : null;
      target.push({
        player_name:   name.trim(),
        position:      'G',
        goals:         gIdx >= 0 ? _mso_num(row[gIdx]) : 0,
        assists:       aIdx >= 0 ? _mso_num(row[aIdx]) : 0,
        shots_against: saIdx  >= 0 ? _mso_num(row[saIdx])  : 0,
        goals_against: gaIdx  >= 0 ? _mso_num(row[gaIdx])  : 0,
        saves:         svIdx  >= 0 ? _mso_num(row[svIdx])  : 0,
        save_pct:      (svp != null && !isNaN(svp)) ? Math.round(svp * 1000) / 1000 : null,
        gaa:           gaaIdx >= 0 && row[gaaIdx] ? parseFloat(row[gaaIdx]) || null : null,
        shutouts:      soIdx  >= 0 ? _mso_flag(row[soIdx])  : 0,
        goalie_wins:   wIdx   >= 0 ? _mso_flag(row[wIdx])   : 0,
        goalie_losses: lIdx   >= 0 ? _mso_flag(row[lIdx])   : 0,
        goalie_otw:    otwIdx >= 0 ? _mso_flag(row[otwIdx]) : 0,
        goalie_otl:    otlIdx >= 0 ? _mso_flag(row[otlIdx]) : 0,
        toi:           toiIdx >= 0 ? _mso_toiSeconds(row[toiIdx]) : 0,
        penalty_shot_attempts: psaIdx  >= 0 ? _mso_num(row[psaIdx])  : 0,
        penalty_shot_ga:       psgaIdx >= 0 ? _mso_num(row[psgaIdx]) : 0,
      });
      const p = target[target.length - 1];
      for (const [field, idx] of Object.entries({
        goals: gIdx, assists: aIdx, shots_against: saIdx, goals_against: gaIdx,
        saves: svIdx, save_pct: svpIdx, shutouts: soIdx, goalie_wins: wIdx,
        goalie_losses: lIdx, goalie_otw: otwIdx, goalie_otl: otlIdx, toi: toiIdx,
        penalty_shot_attempts: psaIdx, penalty_shot_ga: psgaIdx,
      })) if (idx < 0) delete p[field];
    }
  };

  for (const t of skaterTables) _parseSkaters(t.rows, t.isAway ? awayPlayers : homePlayers);
  for (const t of goalieTables) _parseGoalies(t.rows, t.isAway ? awayPlayers : homePlayers);

  return { homePlayers, awayPlayers };
}

const MSO_SKATER_FIELDS = ['goals', 'assists', 'shots', 'pim', 'plus_minus', 'pp_goals', 'sh_goals', 'gwg', 'hits', 'blocked_shots', 'faceoff_wins', 'faceoff_losses', 'giveaways', 'takeaways', 'toi', 'interceptions', 'pass_attempts', 'pass_completions', 'pass_pct', 'hat_tricks'];
const MSO_GOALIE_FIELDS = ['goals', 'assists', 'shots_against', 'goals_against', 'saves', 'save_pct', 'shutouts', 'goalie_wins', 'goalie_losses', 'goalie_otw', 'goalie_otl', 'toi', 'penalty_shot_attempts', 'penalty_shot_ga'];

async function _mso_savePlayers(tx, gameId, teamId, players) {
  for (const p of players) {
    const matches = await tx.prepare("SELECT id FROM game_player_stats WHERE game_id = ? AND team_id = ? AND LOWER(TRIM(player_name)) = LOWER(?) AND (UPPER(position) = 'G') = ?")
      .all(gameId, teamId, p.player_name, p.position === 'G');
    if (matches.length > 1) throw new Error(`Duplicate game stats for ${p.player_name}; resolve them before importing`);
    const fields = (p.position === 'G' ? MSO_GOALIE_FIELDS : MSO_SKATER_FIELDS).filter(f => Object.hasOwn(p, f));
    if (matches.length) {
      if (fields.length) {
        await tx.prepare(`UPDATE game_player_stats SET position = ?, ${fields.map(f => `${f} = ?`).join(', ')} WHERE id = ?`)
          .run(p.position, ...fields.map(f => p[f]), matches[0].id);
      }
    } else {
      await tx.prepare(`INSERT INTO game_player_stats (game_id, team_id, player_name, position${fields.length ? ', ' + fields.join(', ') : ''}) VALUES (${Array(fields.length + 4).fill('?').join(', ')})`)
        .run(gameId, teamId, p.player_name, p.position, ...fields.map(f => p[f]));
    }
    const player = await tx.prepare('SELECT id FROM players WHERE LOWER(TRIM(name)) = LOWER(?) LIMIT 1').get(p.player_name);
    if (!player) {
      const user = await tx.prepare('SELECT id FROM users WHERE LOWER(TRIM(username)) = LOWER(?) LIMIT 1').get(p.player_name);
      await tx.prepare('INSERT INTO players (name, team_id, position, user_id, is_rostered) VALUES (?, NULL, ?, ?, 0)')
        .run(p.player_name, p.position, user ? user.id : null);
    }
  }
}

// Preview and import one MyStatsOnline game without removing unrelated player rows.
app.post('/api/games/:id/import-mso', requireAdmin, async (req, res) => {
  let url;
  try { url = _mso_gameUrl(req.body.url); }
  catch (err) { return res.status(400).json({ error: err.message }); }
  const game = await db.prepare(`SELECT g.*, h.name AS home_name, a.name AS away_name
    FROM games g JOIN teams h ON h.id = g.home_team_id JOIN teams a ON a.id = g.away_team_id WHERE g.id = ?`).get(req.params.id);
  if (!game) return res.status(404).json({ error: 'Game not found' });
  let source, parsed;
  try {
    const response = await _mso_fetchUrl(url);
    if (response.status !== 200) throw new Error(`MyStatsOnline returned HTTP ${response.status}`);
    source = _mso_parseGameHeader(response.body);
    parsed = _mso_parseGameDetailHtml(response.body);
  } catch (err) {
    return res.status(422).json({ error: `Could not read the game: ${err.message}` });
  }
  const norm = name => name.trim().replace(/\s+/g, ' ').toLowerCase();
  const same = norm(source.home.name) === norm(game.home_name) && norm(source.away.name) === norm(game.away_name);
  const reversed = norm(source.home.name) === norm(game.away_name) && norm(source.away.name) === norm(game.home_name);
  if (!same && !reversed) return res.status(400).json({ error: `Teams do not match this game: ${source.home.name} vs ${source.away.name}` });
  const home = same ? source.home : source.away, away = same ? source.away : source.home;
  const homePlayers = same ? parsed.homePlayers : parsed.awayPlayers;
  const awayPlayers = same ? parsed.awayPlayers : parsed.homePlayers;
  const isForfeit = /forfeit/i.test(source.status);
  let forfeitWinner = null;
  if (isForfeit) {
    try {
      if (!req.body.schedule_url) throw new Error('Paste the MyStatsOnline season schedule URL to identify the forfeit winner');
      const scheduleUrl = _mso_scheduleUrl(req.body.schedule_url);
      if (new URL(scheduleUrl).searchParams.get('IDLeague') !== new URL(url).searchParams.get('IDLeague')) throw new Error('The schedule belongs to a different league');
      const schedule = await _mso_schedule(scheduleUrl);
      const entry = schedule.games.find(g => g.id === new URL(url).searchParams.get('IDGame'));
      if (!entry || !entry.is_forfeit || !entry.forfeit_winner ||
          norm(entry.home) !== norm(source.home.name) || norm(entry.away) !== norm(source.away.name) ||
          entry.home_score !== source.home.score || entry.away_score !== source.away.score) {
        throw new Error('The schedule does not identify a matching forfeit winner; check the season URL and try again');
      }
      forfeitWinner = same ? entry.forfeit_winner : (entry.forfeit_winner === 'home' ? 'away' : 'home');
    } catch (err) { return res.status(422).json({ error: err.message }); }
  }
  if (!isForfeit && !homePlayers.length && !awayPlayers.length) return res.status(422).json({ error: 'No player statistics were found in this game' });
  for (const players of [homePlayers, awayPlayers]) {
    const seen = new Set();
    for (const p of players) {
      if (/[<>\x00-\x1f]/.test(p.player_name) || /[<>\x00-\x1f]/.test(p.position)) {
        return res.status(422).json({ error: 'The source contains an invalid player name or position' });
      }
      const key = `${norm(p.player_name)}:${p.position === 'G' ? 'goalie' : 'skater'}`;
      if (seen.has(key)) return res.status(422).json({ error: `The source contains duplicate stats for ${p.player_name}` });
      seen.add(key);
    }
  }
  const capped = isForfeit ? { home_score: home.score, away_score: away.score } : capScoreDifferential(home.score, away.score);
  const preview = { source, homePlayers, awayPlayers, home_name: home.name, away_name: away.name, home_score: capped.home_score, away_score: capped.away_score, forfeit_winner: forfeitWinner };
  const digest = crypto.createHash('sha256').update(JSON.stringify({ url, gameId: game.id, homeId: game.home_team_id, awayId: game.away_team_id, preview })).digest('hex');
  if (!req.body.confirm) return res.json({ preview, digest });
  if (req.body.digest !== digest) return res.status(409).json({ error: 'The source game or teams changed. Preview the import again.' });

  try {
    await db.transaction(async tx => {
      const current = await tx.prepare('SELECT home_team_id, away_team_id FROM games WHERE id = ? FOR UPDATE').get(game.id);
      if (!current || current.home_team_id !== game.home_team_id || current.away_team_id !== game.away_team_id) throw new Error('Game teams changed; preview the import again');
      await tx.prepare('UPDATE games SET home_score = ?, away_score = ?, home_shots = COALESCE(?, home_shots), away_shots = COALESCE(?, away_shots), status = ?, is_forfeit = ?, forfeit_winner = ?, is_overtime = ? WHERE id = ?')
        .run(capped.home_score, capped.away_score, home.shots ?? null, away.shots ?? null, isForfeit ? 'forfeit' : 'complete', isForfeit ? 1 : 0, forfeitWinner, source.isOvertime ? 1 : 0, game.id);
      for (const [teamId, players] of [[game.home_team_id, homePlayers], [game.away_team_id, awayPlayers]]) {
        await _mso_savePlayers(tx, game.id, teamId, players);
      }
      if (isForfeit) await _mso_updateGoalieResults(tx, game.id, game.home_team_id, game.away_team_id, forfeitWinner, source.isOvertime);
    });
    if (game.playoff_series_id) await recomputeSeriesWins(game.playoff_series_id);
    res.json({ imported: true, home_count: homePlayers.length, away_count: awayPlayers.length });
  } catch (err) {
    console.error('[mso game import]', err);
    res.status(500).json({ error: `Failed to import game: ${err.message}` });
  }
});

// ── Schedule date & time helpers ──────────────────────────────────────────

function _parseScheduleDate(val) {
  if (!val) return null;
  if (val instanceof Date) {
    const y = val.getFullYear();
    const m = String(val.getMonth() + 1).padStart(2, '0');
    const d = String(val.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }
  let s = String(val).trim();
  const isoMatch = s.match(/^\d{4}-\d{2}-\d{2}$/);
  if (isoMatch) return s;

  // Strip day of week e.g. "Tuesday September 29, 2026" or "Tuesday, September 29, 2026"
  const stripped = s.replace(/^[A-Za-z]+,?\s+/, '');
  const parsed = new Date(stripped);
  if (!isNaN(parsed.getTime()) && parsed.getFullYear() > 1990) {
    const y = parsed.getFullYear();
    const m = String(parsed.getMonth() + 1).padStart(2, '0');
    const d = String(parsed.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }
  const parsedOrig = new Date(s);
  if (!isNaN(parsedOrig.getTime()) && parsedOrig.getFullYear() > 1990) {
    const y = parsedOrig.getFullYear();
    const m = String(parsedOrig.getMonth() + 1).padStart(2, '0');
    const d = String(parsedOrig.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }
  return null;
}

function _parseScheduleTime(val) {
  if (!val) return null;
  if (val instanceof Date) {
    const hh = String(val.getHours()).padStart(2, '0');
    const mm = String(val.getMinutes()).padStart(2, '0');
    return `${hh}:${mm}`;
  }
  let s = String(val).trim();
  // 12-hour format e.g. "9:00 PM", "09:35 AM", "9:35pm"
  const match12 = s.match(/^(\d{1,2}):(\d{2})(?::\d{2})?\s*(am|pm)$/i);
  if (match12) {
    let h = parseInt(match12[1], 10);
    const m = match12[2];
    const ampm = match12[3].toLowerCase();
    if (ampm === 'pm' && h < 12) h += 12;
    if (ampm === 'am' && h === 12) h = 0;
    return `${String(h).padStart(2, '0')}:${m}`;
  }
  // 24-hour format e.g. "21:00", "09:35"
  const match24 = s.match(/^(\d{1,2}):(\d{2})(?::\d{2})?$/);
  if (match24) {
    const h = parseInt(match24[1], 10);
    const m = match24[2];
    if (h >= 0 && h <= 23) {
      return `${String(h).padStart(2, '0')}:${m}`;
    }
  }
  return null;
}

function _mso_scheduleUrl(value) {
  let url;
  try { url = new URL(value); } catch { throw new Error('Enter a valid MyStatsOnline schedule link'); }
  if (url.protocol !== 'https:' || url.hostname !== 'www.mystatsonline.com' || url.port || url.username || url.password ||
      url.pathname.toLowerCase() !== '/hockey/visitor/league/schedule_scores/schedule.aspx') {
    throw new Error('Enter a valid MyStatsOnline schedule link');
  }
  const league = url.searchParams.getAll('IDLeague'), season = url.searchParams.getAll('IDSeason');
  if (league.length !== 1 || season.length !== 1 || !/^\d+$/.test(league[0]) || !/^\d+$/.test(season[0])) {
    throw new Error('The schedule link must include numeric IDLeague and IDSeason values');
  }
  return `https://www.mystatsonline.com/hockey/visitor/league/schedule_scores/schedule.aspx?IDLeague=${league[0]}&IDSeason=${season[0]}`;
}

function _mso_parseSchedule(html, url) {
  const table = html.match(/<table\b[^>]*\bid=["']maincontent_gvGameList["'][^>]*>[\s\S]*?<\/table>/i);
  if (!table) {
    if (/id=["']maincontent_pnlNoGameFound["']/i.test(html)) return [];
    throw new Error('MyStatsOnline schedule table was not found');
  }
  const league = new URL(url).searchParams.get('IDLeague');
  const games = [], seen = new Set();
  let date = null, round = null;
  for (const match of table[0].matchAll(/<tr\b([^>]*)>([\s\S]*?)<\/tr>/gi)) {
    const cls = (match[1].match(/\bclass=["']([^"']*)["']/i) || [])[1] || '';
    if (/\bround-row\b/i.test(cls)) {
      const number = _mso_stripTags(match[2]).match(/\bROUND\s+(\d+)\b/i);
      round = number ? Number(number[1]) : null;
      continue;
    }
    if (/\bday-row\b/i.test(cls)) { date = _parseScheduleDate(_mso_stripTags(match[2])); continue; }
    if (!/\bdetail\b/i.test(cls) || /\bevent-row\b/i.test(cls)) continue;
    const cells = [...match[2].matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/gi)].map(m => m[1]);
    if (cells.length !== 8 || !date) throw new Error('Could not read a schedule game row');
    const link = cells[0].match(/href=["']([^"']*game_score_hockey\.aspx[^"']*)["']/i);
    if (!link) throw new Error('A schedule game is missing its game link');
    const gameUrl = _mso_gameUrl(new URL(link[1].replace(/&amp;/g, '&'), url).toString());
    const gameParams = new URL(gameUrl).searchParams;
    if (gameParams.get('IDLeague') !== league) throw new Error('A schedule game belongs to a different league');
    const id = gameParams.get('IDGame');
    if (seen.has(id)) throw new Error(`Duplicate game ${id} in schedule`);
    seen.add(id);
    const values = cells.map(_mso_stripTags);
    const isForfeit = /\bgame-forfeit\b/i.test(cls);
    const homeMarked = /<strong\b/i.test(cells[1]) || /<strong\b/i.test(cells[2]);
    const awayMarked = /<strong\b/i.test(cells[4]) || /<strong\b/i.test(cells[5]);
    const forfeitWinner = isForfeit && homeMarked !== awayMarked ? (homeMarked ? 'home' : 'away') : null;
    const markedComplete = isForfeit || /\bgame-completed\b/i.test(cls);
    const hasScore = /^\d+$/.test(values[2]) && /^\d+$/.test(values[4]);
    const complete = markedComplete || hasScore;
    if (!values[1] || !values[5] || /[<>\x00-\x1f]/.test(values[1] + values[5]) ||
        (markedComplete && !hasScore) || (/^\d+$/.test(values[2]) !== /^\d+$/.test(values[4]))) {
      throw new Error(`Game ${id} has invalid teams or scores`);
    }
    games.push({
      id, url: gameUrl, date, round, time: _parseScheduleTime(values[0].replace(/^\d+\s*-\s*/, '')), home: values[1], away: values[5],
      home_score: complete ? Number(values[2]) : 0, away_score: complete ? Number(values[4]) : 0,
      status: isForfeit ? 'forfeit' : complete ? 'complete' : 'scheduled',
      non_final_score: hasScore && !markedComplete,
      is_overtime: /\bOT\b/i.test(values[3]), is_forfeit: isForfeit, forfeit_winner: forfeitWinner,
    });
  }
  return games;
}

function _mso_selectedOption(html, id) {
  const select = html.match(new RegExp(`<select\\b[^>]*\\bid=["']${id}["'][^>]*>([\\s\\S]*?)<\\/select>`, 'i'));
  if (!select) throw new Error(`MyStatsOnline schedule filter ${id} was not found`);
  const options = [...select[1].matchAll(/<option\b([^>]*)>/gi)];
  const selected = options.find(m => /\bselected(?:\s*=|\s|$)/i.test(m[1])) || options[0];
  const value = selected && selected[1].match(/\bvalue=["']([^"']*)["']/i);
  if (!value) throw new Error(`Could not read MyStatsOnline schedule filter ${id}`);
  return _mso_stripTags(value[1]);
}

function _mso_selectedOptionText(html, id) {
  const select = html.match(new RegExp(`<select\\b[^>]*\\bid=["']${id}["'][^>]*>([\\s\\S]*?)<\\/select>`, 'i'));
  if (!select) throw new Error(`MyStatsOnline schedule filter ${id} was not found`);
  const options = [...select[1].matchAll(/<option\b([^>]*)>([\s\S]*?)<\/option>/gi)];
  const selected = options.find(m => /\bselected(?:\s*=|\s|$)/i.test(m[1])) || options[0];
  if (!selected) throw new Error(`Could not read MyStatsOnline schedule filter ${id}`);
  return _mso_stripTags(selected[2]);
}

async function _mso_schedule(url) {
  const initial = await _mso_fetchUrl(url);
  if (initial.status !== 200) throw new Error(`MyStatsOnline schedule returned HTTP ${initial.status}`);
  const season = new URL(url).searchParams.get('IDSeason');
  if (_mso_selectedOption(initial.body, 'breadendcontent_ddlSeason') !== season) throw new Error('MyStatsOnline did not select the requested season');
  const initialSeason = _mso_selectedOptionText(initial.body, 'breadendcontent_ddlSeason');
  if (/\bplay[\s-]*offs?\b/i.test(initialSeason) && !/id=["']maincontent_ddlMonth["']/i.test(initial.body)) {
    if (_mso_selectedOption(initial.body, 'maincontent_ddlStatus') !== '-1' ||
        _mso_selectedOption(initial.body, 'maincontent_ddlLocation') !== '0' ||
        _mso_selectedOption(initial.body, 'maincontent_ddlTeam') !== '') {
      throw new Error('MyStatsOnline did not select all playoff games');
    }
    const games = _mso_parseSchedule(initial.body, url);
    return { games, source_season: initialSeason, is_playoff: true, digest: crypto.createHash('sha256').update(JSON.stringify(games)).digest('hex') };
  }
  const form = new URLSearchParams();
  for (const match of initial.body.matchAll(/<input\b([^>]*)>/gi)) {
    const attrs = match[1];
    if (!/\btype=["']hidden["']/i.test(attrs)) continue;
    const name = attrs.match(/\bname=["']([^"']+)["']/i);
    const value = attrs.match(/\bvalue=["']([^"']*)["']/i);
    if (name && value) form.set(_mso_stripTags(name[1]), _mso_stripTags(value[1]));
  }
  if (!form.has('__VIEWSTATE') || !form.has('__EVENTVALIDATION')) throw new Error('MyStatsOnline schedule form is missing required fields');
  form.set('ctl00$breadendcontent$ddlSeason', season);
  form.set('ctl00$maincontent$ddlMonth', '0');
  form.set('ctl00$maincontent$ddlStatus', '-1');
  form.set('ctl00$maincontent$ddlLocation', '0');
  form.set('ctl00$maincontent$ddlTeam', '');
  const sessionCookie = (initial.cookies || []).map(c => c.split(';')[0]).find(c => /^ASP\.NET_SessionId=[a-z0-9]+$/i.test(c));
  const response = await _mso_fetchUrl(url, 0, { body: form.toString(), cookie: sessionCookie });
  if (response.status !== 200) throw new Error(`MyStatsOnline schedule filter returned HTTP ${response.status}`);
  if (_mso_selectedOption(response.body, 'breadendcontent_ddlSeason') !== season ||
      _mso_selectedOption(response.body, 'maincontent_ddlMonth') !== '0' ||
      _mso_selectedOption(response.body, 'maincontent_ddlStatus') !== '-1' ||
      _mso_selectedOption(response.body, 'maincontent_ddlLocation') !== '0' ||
      _mso_selectedOption(response.body, 'maincontent_ddlTeam') !== '') {
    throw new Error('MyStatsOnline did not apply the all-games schedule filters');
  }
  const games = _mso_parseSchedule(response.body, url);
  const source_season = _mso_selectedOptionText(response.body, 'breadendcontent_ddlSeason');
  return { games, source_season, is_playoff: /\bplay[\s-]*offs?\b/i.test(source_season), digest: crypto.createHash('sha256').update(JSON.stringify(games)).digest('hex') };
}

async function _findLinkedPlayoffSeason(tx, parent) {
  const linked = await tx.prepare(`SELECT s.* FROM seasons s
    LEFT JOIN playoffs p ON p.playoff_season_id = s.id
    WHERE s.is_playoff = 1 AND (s.parent_season_id = ? OR p.season_id = ?)`).all(parent.id, parent.id);
  if (linked.length > 1) throw new Error('Multiple playoff seasons are linked to this season; resolve them before importing');
  if (linked.length) {
    if (linked[0].parent_season_id && Number(linked[0].parent_season_id) !== Number(parent.id)) throw new Error('Playoff season has a conflicting parent');
    return linked[0];
  }
  const candidates = await tx.prepare(`SELECT s.* FROM seasons s
    WHERE s.is_playoff = 1 AND s.parent_season_id IS NULL AND s.name = ?
      AND COALESCE(s.league_type, '') = COALESCE(?, '')
      AND NOT EXISTS (SELECT 1 FROM playoffs p WHERE p.playoff_season_id = s.id)`).all(`${parent.name} Playoffs`, parent.league_type);
  if (!candidates.length) return null;
  const parents = await tx.prepare("SELECT id FROM seasons WHERE is_playoff = 0 AND name = ? AND COALESCE(league_type, '') = COALESCE(?, '')").all(parent.name, parent.league_type);
  if (candidates.length !== 1 || parents.length !== 1) throw new Error('Cannot uniquely match the existing playoff season; resolve duplicate seasons first');
  return candidates[0];
}

async function _ensureLinkedPlayoffSeason(tx, parentId) {
  const parent = await tx.prepare('SELECT * FROM seasons WHERE id = ? FOR UPDATE').get(parentId);
  if (!parent || parent.is_playoff) throw new Error('The selected regular season no longer exists');
  let playoff = await _findLinkedPlayoffSeason(tx, parent);
  if (playoff) {
    if (!playoff.parent_season_id) await tx.prepare('UPDATE seasons SET parent_season_id = ? WHERE id = ?').run(parent.id, playoff.id);
    return playoff;
  }
  const order = await tx.prepare('SELECT COALESCE(MAX(sort_order), 0) AS m FROM seasons').get();
  const result = await tx.prepare('INSERT INTO seasons (name, is_active, league_type, is_playoff, parent_season_id, sort_order) VALUES (?, 0, ?, 1, ?, ?)').run(`${parent.name} Playoffs`, parent.league_type || '', parent.id, Number(order.m) + 1);
  return { id: result.lastInsertRowid, name: `${parent.name} Playoffs`, league_type: parent.league_type, is_playoff: 1, parent_season_id: parent.id };
}

function _mso_matchingExistingGame(g, peers, existingGames) {
  const linked = existingGames.filter(row => row.ea_match_id === `mso:${g.id}`);
  if (linked.length === 1) return linked[0];
  if (linked.length > 1) return null;
  const norm = s => String(s || '').trim().toLowerCase();
  const sameMatchup = peers.filter(p => p.date === g.date && norm(p.home) === norm(g.home) && norm(p.away) === norm(g.away));
  const candidates = existingGames.filter(row =>
    (!row.ea_match_id || !String(row.ea_match_id).startsWith('mso:')) &&
    String(row.date).slice(0, 10) === g.date &&
    norm(row.home_name) === norm(g.home) && norm(row.away_name) === norm(g.away));
  if (sameMatchup.length === 1 && candidates.length === 1 && (!g.time || !candidates[0].game_time)) return candidates[0];
  if (!g.time || sameMatchup.filter(p => p.time === g.time).length !== 1 || sameMatchup.some(p => !p.time)) return null;
  if ((sameMatchup.length > 1 || candidates.length > 1) && candidates.some(row => !row.game_time)) return null;
  const matches = candidates.filter(row => String(row.game_time || '').slice(0, 5) === g.time);
  return matches.length === 1 ? matches[0] : null;
}

async function _mso_existingSeasonGames(seasonId, connection = db) {
  return connection.prepare(`SELECT g.id, g.home_team_id, g.away_team_id, g.home_score, g.away_score, g.status, g.is_forfeit, g.forfeit_winner, g.playoff_series_id, g.ea_match_id, g.date, g.game_time, h.name AS home_name, a.name AS away_name
    FROM games g JOIN teams h ON h.id = g.home_team_id JOIN teams a ON a.id = g.away_team_id
    WHERE g.season_id = ?`).all(seasonId);
}

function _mso_bracketSeries(sourceGames, existingGames, standings, seriesLength) {
  const norm = s => String(s || '').trim().toLowerCase();
  const needed = (seriesLength + 1) / 2;
  const standingsById = new Map(standings.map((team, index) => [Number(team.id), { team, rank: index + 1 }]));
  const rounds = new Map(), usedGames = new Set(), participants = new Set();
  for (const source of sourceGames) {
    if (!Number.isInteger(source.round) || source.round < 1 || source.status === 'scheduled') {
      throw new Error('Bracket creation requires a round and a final result for every game');
    }
    const game = _mso_matchingExistingGame(source, sourceGames, existingGames);
    if (!game || usedGames.has(game.id)) throw new Error(`Game ${source.id} cannot be uniquely matched; preview and import all games first`);
    usedGames.add(game.id);
    if (game.playoff_series_id || norm(game.home_name) !== norm(source.home) || norm(game.away_name) !== norm(source.away)) {
      throw new Error(`Game ${source.id} is linked to another series or its teams have changed`);
    }
    if (source.is_forfeit && !source.forfeit_winner) throw new Error(`Game ${source.id} has an unidentified forfeit winner`);
    const sourceScore = source.is_forfeit ? { home_score: source.home_score, away_score: source.away_score }
      : capScoreDifferential(source.home_score, source.away_score);
    const sourceWinner = gameWinnerSide({ ...source, is_forfeit: source.is_forfeit ? 1 : 0 });
    const savedWinner = gameWinnerSide(game);
    if (!['complete', 'forfeit'].includes(game.status) || !sourceWinner || savedWinner !== sourceWinner ||
        Number(game.home_score) !== sourceScore.home_score || Number(game.away_score) !== sourceScore.away_score ||
        !!(game.status === 'forfeit' || game.is_forfeit) !== !!source.is_forfeit) {
      throw new Error(`Game ${source.id} has a different result or an unidentified winner; resolve it before building the bracket`);
    }
    const home = Number(game.home_team_id), away = Number(game.away_team_id);
    if (home === away || !standingsById.has(home) || !standingsById.has(away)) {
      throw new Error(`Game ${source.id} has teams missing from the regular-season standings`);
    }
    participants.add(home); participants.add(away);
    if (!rounds.has(source.round)) rounds.set(source.round, new Map());
    const key = [home, away].sort((a, b) => a - b).join(':');
    const groups = rounds.get(source.round);
    if (!groups.has(key)) {
      const [high, low] = [home, away].sort((a, b) => standingsById.get(a).rank - standingsById.get(b).rank);
      groups.set(key, { high, low, highWins: 0, lowWins: 0, games: [] });
    }
    const series = groups.get(key);
    series.games.push(game.id);
    const winner = sourceWinner === 'home' ? home : away;
    if (winner === series.high) series.highWins++; else series.lowWins++;
  }
  const count = rounds.size;
  if (!count || !rounds.has(count) || rounds.get(count).size !== 1) throw new Error('The schedule does not contain a complete elimination bracket');
  for (let r = 1; r <= count; r++) {
    const groups = rounds.get(r);
    const expected = 2 ** (count - r);
    if (!groups || (r === 1 ? groups.size > expected : groups.size !== expected)) {
      throw new Error('The schedule has missing rounds or ambiguous matchups');
    }
    const teamsInRound = new Set();
    for (const series of groups.values()) {
      if (teamsInRound.has(series.high) || teamsInRound.has(series.low)) throw new Error('A team has multiple matchups in one round');
      teamsInRound.add(series.high); teamsInRound.add(series.low);
      if (series.games.length > seriesLength || Math.max(series.highWins, series.lowWins) !== needed ||
          Math.min(series.highWins, series.lowWins) >= needed) {
        throw new Error(`A round ${r} series is incomplete or inconsistent with a best-of-${seriesLength} format`);
      }
      series.winner = series.highWins === needed ? series.high : series.low;
    }
  }
  const ordered = new Map([[count, [...rounds.get(count).values()]]]);
  for (let r = count - 1; r >= 1; r--) {
    const previous = [...rounds.get(r).values()], list = [];
    for (const next of ordered.get(r + 1)) {
      for (const teamId of [next.high, next.low]) {
        const matches = previous.filter(series => series.winner === teamId);
        if (matches.length === 1) {
          list.push(matches[0]);
        } else if (r === 1 && matches.length === 0 && !previous.some(series => series.high === teamId || series.low === teamId)) {
          list.push({ high: teamId, low: null, highWins: 0, lowWins: 0, winner: teamId, games: [], inferredBye: true });
        } else {
          throw new Error('Series winners do not match the following round');
        }
      }
    }
    if (new Set(list).size !== list.length || previous.some(series => !list.includes(series)) ||
        list.length !== 2 ** (count - r)) throw new Error('Series advancement is ambiguous');
    ordered.set(r, list);
  }
  return { rounds: ordered, participants: [...participants], standingsById };
}

function _mso_needsForfeitWinnerUpdate(game, existing) {
  const norm = name => String(name || '').trim().toLowerCase();
  return !!(existing && game.is_forfeit && game.forfeit_winner &&
    (existing.status === 'forfeit' || existing.is_forfeit) &&
    norm(existing.home_name) === norm(game.home) && norm(existing.away_name) === norm(game.away) &&
    existing.forfeit_winner !== game.forfeit_winner);
}

async function _mso_updateGoalieResults(tx, gameId, homeId, awayId, winner, overtime) {
  const winnerId = winner === 'home' ? homeId : awayId;
  const loserId = winner === 'home' ? awayId : homeId;
  const ot = overtime ? 1 : 0;
  await tx.prepare(`UPDATE game_player_stats SET
    goalie_wins = CASE WHEN team_id = ? AND ? = 0 THEN 1 ELSE 0 END,
    goalie_losses = CASE WHEN team_id = ? AND ? = 0 THEN 1 ELSE 0 END,
    goalie_otw = CASE WHEN team_id = ? AND ? = 1 THEN 1 ELSE 0 END,
    goalie_otl = CASE WHEN team_id = ? AND ? = 1 THEN 1 ELSE 0 END
    WHERE game_id = ? AND UPPER(position) = 'G'`)
    .run(winnerId, ot, loserId, ot, winnerId, ot, loserId, ot, gameId);
}

function _mso_standingsUrl(value) {
  let url;
  try { url = new URL(value); } catch { throw new Error('Enter a valid MyStatsOnline standings link'); }
  if (url.protocol !== 'https:' || url.hostname !== 'www.mystatsonline.com' || url.port || url.username || url.password ||
      url.pathname.toLowerCase() !== '/hockey/visitor/league/standings/standings_hockey.aspx') {
    throw new Error('Enter a valid MyStatsOnline standings link');
  }
  const league = url.searchParams.getAll('IDLeague'), season = url.searchParams.getAll('IDSeason');
  if (league.length !== 1 || season.length !== 1 || !/^\d+$/.test(league[0]) || !/^\d+$/.test(season[0])) {
    throw new Error('The standings link must include numeric IDLeague and IDSeason values');
  }
  return `https://www.mystatsonline.com/hockey/visitor/league/standings/standings_hockey.aspx?IDLeague=${league[0]}&IDSeason=${season[0]}`;
}

function _mso_standingsTeams(html, url) {
  const params = new URL(url).searchParams;
  if (_mso_selectedOption(html, 'breadendcontent_ddlSeason') !== params.get('IDSeason')) {
    throw new Error('MyStatsOnline did not select the requested season');
  }
  const teams = new Map();
  const tables = [...html.matchAll(/<table\b[^>]*\bid=["']maincontent_standings_rptStandings_gvStandings_\d+["'][^>]*>[\s\S]*?<\/table>/gi)];
  for (const table of tables) {
    for (const a of table[0].matchAll(/<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
      const name = a[2].match(/<span\b[^>]*class=["'][^"']*\bstanding_team_name\b[^"']*["'][^>]*>([\s\S]*?)<\/span>/i);
      if (!name) continue;
      const link = new URL(a[1].replace(/&amp;/gi, '&'), url);
      if (link.protocol !== 'https:' || link.hostname !== 'www.mystatsonline.com' || link.port ||
          link.pathname.toLowerCase() !== '/hockey/visitor/league/stats/team_hockey.aspx' ||
          link.searchParams.get('IDLeague') !== params.get('IDLeague') || link.searchParams.get('IDSeason') !== params.get('IDSeason') ||
          !/^\d+$/.test(link.searchParams.get('IDTeam') || '')) throw new Error('Invalid team link in standings');
      const id = link.searchParams.get('IDTeam'), teamName = _mso_stripTags(name[1]);
      if (!teamName || (teams.has(id) && teams.get(id).name !== teamName)) throw new Error('Ambiguous team in standings');
      teams.set(id, { id, name: teamName });
    }
  }
  if (!teams.size) throw new Error('No teams found in the requested standings');
  return [...teams.values()];
}

function _mso_rosterPlayers(html, seasonId) {
  if (_mso_selectedOption(html, 'breadendcontent_ddlSeason') !== seasonId) {
    throw new Error('Team page did not select the requested season');
  }
  const table = html.match(/<table\b[^>]*\bid=["']maincontent_gvPlayerInfo["'][^>]*>[\s\S]*?<\/table>/i);
  if (!table) {
    if (/<div\b[^>]*\bid=["']maincontent_divNoPlayerFound["'][^>]*>/i.test(html)) return [];
    throw new Error('Roster table was not found');
  }
  const rows = _mso_parseTableHtml(table[0]);
  const header = rows.findIndex(row => row.some(cell => /^players$/i.test(cell)));
  if (header < 0) throw new Error('Roster table headers were not found');
  const nameCol = _mso_colIdx(rows[header], 'Players');
  const posCol = _mso_colIdx(rows[header], 'Positions');
  const players = [], seen = new Set();
  for (const row of rows.slice(header + 1)) {
    const name = (row[nameCol] || '').trim();
    if (!name || /[<>\x00-\x1f]/.test(name)) throw new Error('Invalid player in roster');
    const key = name.toLowerCase();
    if (seen.has(key)) throw new Error(`Duplicate player ${name} in roster`);
    seen.add(key);
    players.push({ name, position: posCol < 0 ? '' : (row[posCol] || '').trim() });
  }
  return players;
}

async function _mso_rosterSnapshot(url) {
  const response = await _mso_fetchUrl(url);
  if (response.status !== 200) throw new Error(`MyStatsOnline standings returned HTTP ${response.status}`);
  const teams = _mso_standingsTeams(response.body, url);
  const params = new URL(url).searchParams;
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(5, teams.length) }, async () => {
    while (next < teams.length) {
      const team = teams[next++];
      const teamUrl = `https://www.mystatsonline.com/hockey/visitor/league/stats/team_hockey.aspx?IDLeague=${params.get('IDLeague')}&IDSeason=${params.get('IDSeason')}&IDTeam=${team.id}`;
      const result = await _mso_fetchUrl(teamUrl);
      if (result.status !== 200) throw new Error(`${team.name}: team page returned HTTP ${result.status}`);
      try { team.players = _mso_rosterPlayers(result.body, params.get('IDSeason')); }
      catch (err) { throw new Error(`${team.name}: ${err.message}`); }
    }
  }));
  return { teams, source_season: _mso_selectedOptionText(response.body, 'breadendcontent_ddlSeason') };
}

async function _mso_rosterPlan(connection, seasonId, teams) {
  const localTeams = await connection.prepare('SELECT id, name FROM teams').all();
  const localPlayers = await connection.prepare('SELECT id, name FROM players').all();
  const rosters = await connection.prepare('SELECT player_id, team_id FROM season_rosters WHERE season_id = ?').all(seasonId);
  const key = name => name.trim().toLowerCase();
  const matching = (list, name) => list.filter(item => key(item.name) === key(name));
  const sourceNames = new Map();
  for (const team of teams) for (const player of team.players) {
    const k = key(player.name);
    sourceNames.set(k, (sourceNames.get(k) || 0) + 1);
  }
  const actions = [], warnings = [];
  for (const team of teams) {
    if (!team.players.length) { warnings.push(`${team.name}: roster is empty; skipped`); continue; }
    const matches = matching(localTeams, team.name);
    if (matches.length !== 1) {
      warnings.push(`${team.name}: ${matches.length ? 'multiple matching teams' : 'no matching team'}; skipped ${team.players.length} players`);
      continue;
    }
    for (const player of team.players) {
      const label = `${team.name} / ${player.name}`;
      if (sourceNames.get(key(player.name)) > 1) { warnings.push(`${label}: appears on multiple source rosters; skipped`); continue; }
      const found = matching(localPlayers, player.name);
      if (found.length > 1) { warnings.push(`${label}: multiple matching players; skipped`); continue; }
      const existing = found.length ? rosters.find(r => Number(r.player_id) === Number(found[0].id)) : null;
      if (existing && Number(existing.team_id) !== Number(matches[0].id)) {
        warnings.push(`${label}: already assigned to another team in this season; skipped`);
        continue;
      }
      actions.push({ team_id: matches[0].id, player_id: found.length ? found[0].id : null,
        name: player.name, position: player.position, existing: !!existing });
    }
  }
  return { actions, warnings };
}

app.post('/api/admin/import-mso-rosters', requireOwner, async (req, res) => {
  let url;
  try { url = _mso_standingsUrl(req.body.url); }
  catch (err) { return res.status(400).json({ error: err.message }); }
  if (!/^\d+$/.test(String(req.body.season_id || ''))) return res.status(400).json({ error: 'Select an existing season' });
  const seasonId = Number(req.body.season_id);
  const season = await db.prepare('SELECT id, name FROM seasons WHERE id = ?').get(seasonId);
  if (!season) return res.status(400).json({ error: 'Select an existing season' });
  if (!req.body.token) {
    try {
      const snapshot = await _mso_rosterSnapshot(url);
      const plan = await _mso_rosterPlan(db, seasonId, snapshot.teams);
      const token = _signPayload({ purpose: 'mso-rosters', url, season_id: seasonId, teams: snapshot.teams, exp: Date.now() + 60 * 60 * 1000 });
      return res.json({ season: season.name, source_season: snapshot.source_season, teams: snapshot.teams,
        add: plan.actions.filter(a => !a.existing).length, existing: plan.actions.filter(a => a.existing).length,
        warnings: plan.warnings, token });
    } catch (err) { return res.status(422).json({ error: `Could not preview rosters: ${err.message}` }); }
  }
  const manifest = _verifyPayload(req.body.token);
  if (!manifest || manifest.purpose !== 'mso-rosters' || manifest.url !== url ||
      manifest.season_id !== seasonId || !Array.isArray(manifest.teams)) {
    return res.status(409).json({ error: 'Roster preview is invalid or expired; preview again' });
  }
  try {
    let result;
    await db.transaction(async tx => {
      const locked = await tx.prepare('SELECT id FROM seasons WHERE id = ? FOR UPDATE').get(seasonId);
      if (!locked) throw new Error('The selected season no longer exists');
      const plan = await _mso_rosterPlan(tx, seasonId, manifest.teams);
      const pending = plan.actions.filter(a => !a.existing);
      const newPlayers = pending.filter(a => !a.player_id);
      const created = newPlayers.length ? await tx.prepare(`INSERT INTO players (name, position, is_rostered)
        SELECT p.name, NULLIF(p.position, ''), 0 FROM jsonb_to_recordset(?::jsonb) AS p(name text, position text)
        RETURNING id, name`).all(JSON.stringify(newPlayers)) : [];
      const createdIds = new Map(created.map(p => [p.name.toLowerCase(), p.id]));
      const assignments = pending.map(a => ({ player_id: a.player_id || createdIds.get(a.name.toLowerCase()), team_id: a.team_id }));
      const inserted = assignments.length ? await tx.prepare(`INSERT INTO season_rosters (season_id, player_id, team_id)
        SELECT ?, r.player_id, r.team_id FROM jsonb_to_recordset(?::jsonb) AS r(player_id integer, team_id integer)
        ON CONFLICT (season_id, player_id) DO NOTHING RETURNING player_id`).all(seasonId, JSON.stringify(assignments)) : [];
      if (inserted.length !== assignments.length) throw new Error('A roster changed during import; preview again');
      result = { added: inserted.length, created: created.length, existing: plan.actions.length - pending.length, warnings: plan.warnings };
    });
    return res.json(result);
  } catch (err) { return res.status(409).json({ error: `Could not import rosters: ${err.message}` }); }
});

app.post('/api/admin/import-mso-schedule', requireOwner, async (req, res) => {
  let url, season;
  try {
    url = _mso_scheduleUrl(req.body.url);
    if (!/^\d+$/.test(String(req.body.season_id || ''))) return res.status(400).json({ error: 'Select an existing season' });
    season = await db.prepare('SELECT id, name, league_type, is_playoff, parent_season_id FROM seasons WHERE id = ?').get(req.body.season_id);
    if (!season) return res.status(404).json({ error: 'Season not found' });
  } catch (err) { return res.status(400).json({ error: err.message }); }

  let g, schedule;
  if (req.body.build_bracket) {
    const manifest = _verifyPayload(req.body.token);
    const seriesLength = Number(req.body.series_length);
    if (!manifest || manifest.purpose !== 'mso-schedule-bracket' || manifest.url !== url ||
        manifest.season_id !== Number(season.id) || !Array.isArray(manifest.games) || season.is_playoff) {
      return res.status(409).json({ error: 'Bracket preview is invalid or expired. Select the regular season and preview again.' });
    }
    if (!Number.isInteger(seriesLength) || seriesLength < 1 || seriesLength > 15 || seriesLength % 2 !== 1) {
      return res.status(400).json({ error: 'Series length must be an odd number from 1 to 15' });
    }
    try {
      const standings = await calcStandings(Number(season.id));
      let bracketId;
      await db.transaction(async tx => {
        const parent = await tx.prepare('SELECT * FROM seasons WHERE id = ? FOR UPDATE').get(season.id);
        if (!parent || parent.is_playoff) throw new Error('The selected regular season no longer exists');
        const target = await _findLinkedPlayoffSeason(tx, parent);
        if (!target) throw new Error('Import the playoff games before building the bracket');
        const bracket = await tx.prepare('SELECT id FROM playoffs WHERE season_id = ? OR playoff_season_id = ?').get(parent.id, target.id);
        if (bracket) throw new Error('A bracket already exists for this season; it was not changed');
        await tx.prepare('SELECT id FROM games WHERE season_id = ? FOR UPDATE').all(target.id);
        const existing = await _mso_existingSeasonGames(target.id, tx);
        const plan = _mso_bracketSeries(manifest.games, existing, standings, seriesLength);
        const created = await tx.prepare('INSERT INTO playoffs (season_id, teams_qualify, min_games_played, series_length, playoff_season_id, seeding_format) VALUES (?, ?, 0, ?, ?, ?)').run(parent.id, plan.participants.length, seriesLength, target.id, 'standard');
        bracketId = created.lastInsertRowid;
        for (const id of plan.participants) {
          const entry = plan.standingsById.get(id);
          const conference = entry.team.conference;
          const rank = conference ? standings.filter(t => t.conference === conference).findIndex(t => Number(t.id) === id) + 1 : entry.rank;
          await tx.prepare('INSERT INTO playoff_teams (playoff_id, team_id, seed) VALUES (?, ?, ?)').run(bracketId, id, rank);
        }
        for (let round = 1; round <= plan.rounds.size; round++) {
          const series = plan.rounds.get(round);
          for (let i = 0; i < series.length; i++) {
            const s = series[i];
            const inserted = await tx.prepare('INSERT INTO playoff_series (playoff_id, round_number, series_number, high_seed_id, low_seed_id, high_seed_wins, low_seed_wins, winner_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(bracketId, round, i + 1, s.high, s.low, s.highWins, s.lowWins, s.winner);
            for (const gameId of s.games) await tx.prepare('UPDATE games SET playoff_series_id = ? WHERE id = ?').run(inserted.lastInsertRowid, gameId);
          }
        }
      });
      return res.json({ bracket_id: bracketId });
    } catch (err) {
      return res.status(422).json({ error: `Could not build bracket: ${err.message}` });
    }
  }
  if (!req.body.game_id) {
    try {
      schedule = await _mso_schedule(url);
      const playoffParent = schedule.is_playoff && !season.is_playoff ? season : null;
      const target = playoffParent ? await _findLinkedPlayoffSeason(db, playoffParent) : season;
      const existing = target ? await _mso_existingSeasonGames(target.id) : [];
      const games = schedule.games.map(game => {
        const peers = schedule.games.filter(p => p.date === game.date && p.home.toLowerCase() === game.home.toLowerCase() && p.away.toLowerCase() === game.away.toLowerCase());
        const match = _mso_matchingExistingGame(game, peers, existing);
        const winner_update = _mso_needsForfeitWinnerUpdate(game, match);
        const skipped = !!match && !winner_update && !(game.is_forfeit && !game.forfeit_winner);
        const token = skipped ? null : _signPayload({ purpose: 'mso-schedule-game', url, season_id: Number(season.id), playoff_parent_id: playoffParent ? Number(playoffParent.id) : null, game, peers, exp: Date.now() + 24 * 60 * 60 * 1000 });
        return { ...game, skipped, winner_update, token };
      });
      let bracket_token = null, bracket_note = '';
      if (schedule.is_playoff && !season.is_playoff && schedule.games.length) {
        const bracket = await db.prepare('SELECT id FROM playoffs WHERE season_id = ?').get(season.id);
        if (bracket) bracket_note = 'A bracket already exists and will not be changed.';
        else if (schedule.games.every(game => game.round)) {
          bracket_token = _signPayload({ purpose: 'mso-schedule-bracket', url, season_id: Number(season.id), games: schedule.games, exp: Date.now() + 24 * 60 * 60 * 1000 });
          bracket_note = 'A completed elimination bracket can be built from these rounds after all games are imported.';
        } else bracket_note = 'The schedule does not identify every round; no bracket can be built automatically.';
      }
      return res.json({ season: target ? target.name : `${season.name} Playoffs`, source_season: schedule.source_season, playoff_season_will_be_created: !!playoffParent && !target, bracket_token, bracket_note, games });
    } catch (err) { return res.status(422).json({ error: `Could not read schedule: ${err.message}` }); }
  }
  const manifest = _verifyPayload(req.body.token);
  if (!manifest || manifest.purpose !== 'mso-schedule-game' || manifest.url !== url ||
      manifest.season_id !== Number(season.id) || !manifest.game || manifest.game.id !== String(req.body.game_id) ||
      !Array.isArray(manifest.peers)) {
    return res.status(409).json({ error: 'Import preview is invalid or expired. Preview the schedule again.' });
  }
  g = manifest.game;
  schedule = { games: manifest.peers };
  if (manifest.playoff_parent_id != null && (Number(manifest.playoff_parent_id) !== Number(season.id) || season.is_playoff)) {
    return res.status(409).json({ error: 'Import destination changed. Preview the schedule again.' });
  }

  let detail = { homePlayers: [], awayPlayers: [] }, source = null;
  try {
    const target = manifest.playoff_parent_id ? await _findLinkedPlayoffSeason(db, season) : season;
    const already = target ? _mso_matchingExistingGame(g, schedule.games, await _mso_existingSeasonGames(target.id)) : null;
    if (g.is_forfeit && !g.forfeit_winner) throw new Error('MyStatsOnline did not clearly identify the forfeit winner');
    if (already && !_mso_needsForfeitWinnerUpdate(g, already)) return res.json({ skipped: true, game_id: already.id });
    if (already) {
      let updated = false, seriesId = null;
      await db.transaction(async tx => {
        const current = await tx.prepare('SELECT * FROM games WHERE id = ? FOR UPDATE').get(already.id);
        if (!current || Number(current.season_id) !== Number(target.id) ||
            current.home_team_id !== already.home_team_id || current.away_team_id !== already.away_team_id ||
            !(current.status === 'forfeit' || current.is_forfeit)) {
          throw new Error('Existing game changed; preview the schedule again');
        }
        if (current.forfeit_winner === g.forfeit_winner) return;
        if ((current.forfeit_winner || null) !== (already.forfeit_winner || null)) throw new Error('Forfeit winner changed; preview the schedule again');
        await tx.prepare('UPDATE games SET forfeit_winner = ? WHERE id = ?').run(g.forfeit_winner, current.id);
        await _mso_updateGoalieResults(tx, current.id, current.home_team_id, current.away_team_id, g.forfeit_winner, current.is_overtime);
        updated = true;
        seriesId = current.playoff_series_id;
      });
      if (seriesId) await recomputeSeriesWins(seriesId);
      return res.json(updated ? { game_id: already.id, winner_updated: true, players: 0 } : { game_id: already.id, skipped: true });
    }
    if (g.status !== 'scheduled') {
      const response = await _mso_fetchUrl(g.url);
      if (response.status !== 200) throw new Error(`Game returned HTTP ${response.status}`);
      detail = _mso_parseGameDetailHtml(response.body);
      source = _mso_parseGameHeader(response.body);
      const norm = s => s.trim().toLowerCase();
      if (norm(source.home.name) !== norm(g.home) || norm(source.away.name) !== norm(g.away)) {
        throw new Error('Game teams do not match the schedule');
      }
      if (source.home.score !== g.home_score || source.away.score !== g.away_score) {
        throw new Error('Game score does not match the schedule; preview again later');
      }
      if (g.is_forfeit && !/forfeit/i.test(source.status)) {
        throw new Error('Game forfeit status does not match the schedule; preview again later');
      }
      for (const players of [detail.homePlayers, detail.awayPlayers]) {
        const seen = new Set();
        for (const p of players) {
          const key = `${String(p.player_name || '').trim().toLowerCase()}:${p.position === 'G' ? 'goalie' : 'skater'}`;
          if (!String(p.player_name || '').trim() || !p.position || /[<>\x00-\x1f]/.test(p.player_name) ||
              /[<>\x00-\x1f]/.test(p.position) || seen.has(key)) throw new Error(`Invalid or duplicate player: ${p.player_name || '(empty)'}`);
          seen.add(key);
        }
      }
    }
    let result;
    await db.transaction(async tx => {
      const destination = manifest.playoff_parent_id ? await _ensureLinkedPlayoffSeason(tx, season.id) : season;
      const lockedSeason = await tx.prepare('SELECT id FROM seasons WHERE id = ? FOR UPDATE').get(destination.id);
      if (!lockedSeason) throw new Error('Season no longer exists');
      const resolveTeam = async name => {
        const teams = await tx.prepare('SELECT id, league_type FROM teams WHERE LOWER(TRIM(name)) = LOWER(?)').all(name.trim());
        if (teams.length === 1) return teams[0].id;
        const matching = teams.filter(t => !t.league_type || !season.league_type || t.league_type === season.league_type || t.league_type === 'both');
        if (matching.length !== 1 && teams.length) throw new Error(`Cannot uniquely match team "${name}" to this league`);
        if (matching.length) return matching[0].id;
        const inserted = await tx.prepare("INSERT INTO teams (name, conference, division, league_type, color1, color2) VALUES (?, '', '', ?, '', '')").run(name, season.league_type || '');
        return inserted.lastInsertRowid;
      };
      const homeId = await resolveTeam(g.home), awayId = await resolveTeam(g.away);
      if (homeId === awayId) throw new Error('Home and away teams resolve to the same team');
      const sourceId = `mso:${g.id}`;
      const linked = await tx.prepare('SELECT * FROM games WHERE ea_match_id = ? FOR UPDATE').all(sourceId);
      if (linked.length > 1) throw new Error('This source game is linked to multiple games');
      let existing = linked[0];
      if (existing && (Number(existing.season_id) !== Number(destination.id) || Number(existing.home_team_id) !== Number(homeId) || Number(existing.away_team_id) !== Number(awayId))) {
        throw new Error('This source game is already linked to a different season or teams');
      }
      if (!existing) {
        const candidates = await tx.prepare('SELECT * FROM games WHERE season_id = ? AND home_team_id = ? AND away_team_id = ? AND date = ? FOR UPDATE').all(destination.id, homeId, awayId, g.date);
        const schedulePeers = schedule.games.filter(x => x.date === g.date && x.home.toLowerCase() === g.home.toLowerCase() && x.away.toLowerCase() === g.away.toLowerCase());
        const unlinked = candidates.filter(c => (!c.ea_match_id || !String(c.ea_match_id).startsWith('mso:')) &&
          !schedulePeers.some(x => x.id !== g.id && x.time && x.time === String(c.game_time || '').slice(0, 5)));
        if (schedulePeers.length > 1 && (!g.time || schedulePeers.some(x => !x.time || (x.id !== g.id && x.time === g.time)))) {
          throw new Error('Multiple source games have the same teams and date without distinct times');
        }
        const exact = unlinked.filter(c => g.time && String(c.game_time || '').slice(0, 5) === g.time);
        if (exact.length > 1 || ((schedulePeers.length > 1 || unlinked.length > 1) && unlinked.some(c => !c.game_time))) throw new Error('Multiple games could match; resolve them before importing');
        if (exact.length === 1) existing = exact[0];
        else if (schedulePeers.length === 1 && unlinked.length === 1 && (!g.time || !unlinked[0].game_time)) existing = unlinked[0];
        else if (unlinked.length) throw new Error('Existing games have conflicting times; resolve them before importing');
        if (!existing) {
          const reversed = await tx.prepare('SELECT * FROM games WHERE season_id = ? AND home_team_id = ? AND away_team_id = ? AND date = ? FOR UPDATE').all(destination.id, awayId, homeId, g.date);
          if (reversed.some(c => !g.time || !c.game_time || String(c.game_time).slice(0, 5) === g.time)) {
            throw new Error('A game with reversed home and away teams may match; resolve it before importing');
          }
        }
      }
      if (existing) {
        result = { game_id: existing.id, skipped: true };
        return;
      }
      const score = g.is_forfeit ? { home_score: g.home_score, away_score: g.away_score } : capScoreDifferential(g.home_score, g.away_score);
      const inserted = await tx.prepare('INSERT INTO games (home_team_id, away_team_id, home_score, away_score, date, status, season_id, is_overtime, is_forfeit, game_time, ea_match_id, home_shots, away_shots, forfeit_winner) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(homeId, awayId, score.home_score, score.away_score, g.date, g.status, destination.id, g.is_overtime ? 1 : 0, g.is_forfeit ? 1 : 0, g.time, sourceId, source?.home.shots ?? null, source?.away.shots ?? null, g.forfeit_winner);
      const gameId = inserted.lastInsertRowid;
      await _mso_savePlayers(tx, gameId, homeId, detail.homePlayers);
      await _mso_savePlayers(tx, gameId, awayId, detail.awayPlayers);
      if (g.is_forfeit) await _mso_updateGoalieResults(tx, gameId, homeId, awayId, g.forfeit_winner, g.is_overtime);
      result = { game_id: gameId, created: true, players: detail.homePlayers.length + detail.awayPlayers.length };
    });
    res.json(result);
  } catch (err) {
    console.error('[mso schedule import]', err);
    res.status(422).json({ error: err.message });
  }
});

// ── Excel / CSV schedule import endpoint ──────────────────────────────────

app.post('/api/admin/import-excel', requireOwner, excelUpload.single('file'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No Excel or CSV file uploaded.' });

  let seasonId      = req.body.season_id ? parseInt(req.body.season_id, 10) : null;
  let seasonName    = String(req.body.season_name  || '').trim();
  let leagueType    = String(req.body.league_type  || '').trim();
  const leagueId    = String(req.body.league_id    || '').trim();

  // ── Resolve or create season ───────────────────────────────────────────
  if (seasonId) {
    const existing = await db.prepare('SELECT id, name, league_type FROM seasons WHERE id = ?').get(seasonId);
    if (!existing) return res.status(404).json({ error: `Season with ID ${seasonId} not found.` });
    seasonName = existing.name;
    if (!leagueType) leagueType = existing.league_type || '';
  } else {
    if (!seasonName) return res.status(400).json({ error: 'Please choose an existing season or enter a new season name.' });
    const existing = await db.prepare('SELECT id, name, league_type FROM seasons WHERE LOWER(name) = LOWER(?)').get(seasonName);
    if (existing) {
      seasonId = existing.id;
      seasonName = existing.name;
      if (!leagueType) leagueType = existing.league_type || '';
    } else {
      const r = await db.prepare('INSERT INTO seasons (name, is_active, league_type) VALUES (?, 0, ?)').run(seasonName, leagueType || '');
      seasonId = r.lastInsertRowid;
    }
  }

  // ── Parse the workbook / CSV ───────────────────────────────────────────
  let workbook;
  try {
    const ExcelJS = require('exceljs');
    workbook = new ExcelJS.Workbook();
    const isCsv = /\.csv$/i.test(req.file.originalname) || req.file.mimetype === 'text/csv';
    if (isCsv) {
      const stream = require('stream');
      await workbook.csv.read(stream.Readable.from(req.file.buffer));
    } else {
      await workbook.xlsx.load(req.file.buffer);
    }
  } catch (e) {
    return res.status(400).json({ error: `Could not parse file: ${e.message}` });
  }

  const sheet = workbook.worksheets[0];
  if (!sheet) return res.status(400).json({ error: 'The uploaded file contains no sheets/data.' });

  // ── Find the header row ────────────────────────────────────────────────
  let headerRowNum = -1;
  let colDateTime = -1, colDate = -1, colTime = -1;
  let colHomeTeam = -1, colHomeScore = -1, colOT = -1;
  let colAwayScore = -1, colAwayTeam = -1, colStatus = -1, colIdGame = -1, colLocation = -1;

  sheet.eachRow((row, rowNum) => {
    if (headerRowNum >= 0) return; // already found
    const vals = [];
    row.eachCell({ includeEmpty: true }, (cell, colNum) => {
      vals[colNum - 1] = String(cell.value ?? '').trim().toLowerCase();
    });
    if (vals.some(v => v.includes('home team') || v === 'home')) {
      headerRowNum = rowNum;
      vals.forEach((v, i) => {
        if (v === 'date / time' || v === 'date/time' || v.includes('date / time')) colDateTime = i;
        else if (v === 'date' || (v.includes('date') && !v.includes('time'))) colDate = i;
        else if (v === 'time' || (v.includes('time') && !v.includes('date'))) colTime = i;
        if (v.includes('home team') || v === 'home') colHomeTeam = i;
        if (v.includes('away team') || v === 'away' || v.includes('visitor') || v === 'vis') colAwayTeam = i;
        if (v.includes('status')) colStatus = i;
        if (v.includes('idgame') || v.includes('id game') || v === 'id') colIdGame = i;
        if (v.includes('location') || v.includes('arena') || v.includes('rink')) colLocation = i;
        if (v.includes('ot') || v.includes('overtime')) colOT = i;
      });
      if (colDateTime < 0 && colDate < 0 && colTime < 0) {
        vals.forEach((v, i) => {
          if (v.includes('date') || v.includes('time')) colDateTime = i;
        });
      }
      // Infer score columns if between home and away team
      if (colHomeTeam >= 0 && colAwayTeam > colHomeTeam) {
        for (let c = colHomeTeam + 1; c < colAwayTeam; c++) {
          if (vals[c] === '' || vals[c].includes('score') || vals[c] === 'hs' || vals[c] === 'as') {
            if (colHomeScore < 0) { colHomeScore = c; continue; }
            if (colOT < 0 && (c === colHomeScore + 1 && colAwayTeam > c + 1)) { colOT = c; continue; }
            if (colAwayScore < 0) { colAwayScore = c; break; }
          }
        }
        if (colHomeScore < 0) colHomeScore = colHomeTeam + 1;
        if (colOT < 0 && colAwayTeam >= colHomeTeam + 3) colOT = colHomeScore + 1;
        if (colAwayScore < 0 && colOT >= 0) colAwayScore = colOT + 1;
        else if (colAwayScore < 0) colAwayScore = colHomeScore + 1;
      }
      if (colHomeTeam >= 0 && colAwayTeam < 0) {
        if (colHomeScore < 0) colHomeScore = colHomeTeam + 1;
        if (colOT < 0) colOT = colHomeScore + 1;
        if (colAwayScore < 0) colAwayScore = colOT + 1;
        if (colAwayTeam < 0) colAwayTeam = colAwayScore + 1;
      }
    }
  });

  // If no header row with "home team" was found, try a positional fallback
  if (headerRowNum < 0) {
    headerRowNum = 1;
    colDateTime  = 0; colHomeTeam  = 1; colHomeScore = 2;
    colOT        = 3; colAwayScore = 4; colAwayTeam  = 5;
    colStatus    = 7; colIdGame    = 8;
  }

  // ── Collect game rows ──────────────────────────────────────────────────
  const games = [];
  let currentDate = '';

  sheet.eachRow((row, rowNum) => {
    if (rowNum <= headerRowNum) return; // skip header and anything above

    const cells = [];
    const maxCol = Math.max(colDateTime, colDate, colTime, colHomeTeam, colHomeScore, colOT, colAwayScore, colAwayTeam, colStatus, colIdGame, colLocation) + 5;
    for (let c = 1; c <= maxCol; c++) {
      const cell = row.getCell(c);
      let val = cell.value;
      if (val instanceof Date) val = val.toISOString();
      else if (val && typeof val === 'object' && val.result !== undefined) val = val.result;
      cells[c - 1] = val != null ? String(val).trim() : '';
    }

    const dtVal   = colDateTime >= 0 ? cells[colDateTime] : '';
    const dateVal = colDate >= 0 ? cells[colDate] : '';
    const timeVal = colTime >= 0 ? cells[colTime] : '';
    const homeVal = colHomeTeam >= 0 ? cells[colHomeTeam] : '';
    const awayVal = colAwayTeam >= 0 ? cells[colAwayTeam] : '';

    // Date header row (e.g. "Tuesday September 29, 2026"): homeVal is blank, but date found in dtVal or dateVal
    if (!homeVal) {
      const candidateDate = _parseScheduleDate(dtVal || dateVal);
      if (candidateDate) {
        currentDate = candidateDate;
      }
      return;
    }

    if (!awayVal) return;

    const gameDate = _parseScheduleDate(dateVal) || _parseScheduleDate(dtVal) || currentDate;
    const gameTime = _parseScheduleTime(timeVal) || _parseScheduleTime(dtVal) || null;

    const rawHomeScore = colHomeScore >= 0 ? cells[colHomeScore] : '';
    const rawAwayScore = colAwayScore >= 0 ? cells[colAwayScore] : '';
    const rawOT        = colOT >= 0 ? cells[colOT] : '';
    const rawStatus    = colStatus >= 0 ? cells[colStatus] : '';
    const idGameVal    = colIdGame >= 0 ? cells[colIdGame] : '';

    const hasHomeScore = rawHomeScore !== '' && !isNaN(Number(rawHomeScore));
    const hasAwayScore = rawAwayScore !== '' && !isNaN(Number(rawAwayScore));
    const isForfeit    = /forfeit/i.test(rawStatus);
    const isOT         = /^ot$/i.test(rawOT.trim()) || /\bot\b/i.test(rawStatus);

    let status = 'scheduled';
    if (isForfeit) {
      status = 'forfeit';
    } else if (/incomplete|scheduled|postponed|pending|tbd/i.test(rawStatus)) {
      status = 'scheduled';
    } else if (/\bcomplete\b|completed/i.test(rawStatus) || (hasHomeScore && hasAwayScore)) {
      status = 'complete';
    } else {
      status = 'scheduled';
    }

    const homeScore = (status === 'complete' || status === 'forfeit') && hasHomeScore
      ? parseInt(rawHomeScore, 10)
      : (isForfeit ? 1 : 0);
    const awayScore = (status === 'complete' || status === 'forfeit') && hasAwayScore
      ? parseInt(rawAwayScore, 10)
      : 0;

    games.push({
      date:        gameDate,
      game_time:   gameTime,
      home_team:   homeVal,
      away_team:   awayVal,
      home_score:  homeScore,
      away_score:  awayScore,
      status,
      is_overtime: isOT ? 1 : 0,
      is_forfeit:  isForfeit ? 1 : 0,
      idGame:      idGameVal.trim(),
    });
  });

  if (games.length === 0) {
    return res.status(400).json({ error: 'No game rows found in the uploaded file. Check that the file has Home team and Away team columns.' });
  }

  // ── DB helpers ────────────────────────────────────────────────────────
  const teamCache = new Map();
  const summary = {
    season: seasonName,
    season_id: seasonId,
    total_games_in_file: games.length,
    teams_created: 0,
    created_team_names: [],
    games_created: 0,
    games_updated: 0,
    games_skipped: 0,
    stats_fetched: 0,
    stats_skipped: 0,
    errors: [],
  };

  async function getOrCreateTeam(name) {
    if (!name) return null;
    const trimmed = name.trim();
    const key = trimmed.toLowerCase();
    if (teamCache.has(key)) return teamCache.get(key);
    let row = await db.prepare('SELECT id FROM teams WHERE LOWER(TRIM(name)) = LOWER(?)').get(trimmed);
    if (!row) {
      const r = await db.prepare(
        'INSERT INTO teams (name, conference, division, league_type, color1, color2) VALUES (?, \'\', \'\', ?, \'\', \'\')'
      ).run(trimmed, leagueType || '');
      teamCache.set(key, r.lastInsertRowid);
      summary.teams_created++;
      summary.created_team_names.push(trimmed);
      return r.lastInsertRowid;
    }
    teamCache.set(key, row.id);
    return row.id;
  }

  // ── Insert or update games ────────────────────────────────────────────
  const gameIds = []; // { dbId, homeId, awayId, game }
  for (const g of games) {
    if (!g.date) { summary.games_skipped++; continue; }
    const homeId = await getOrCreateTeam(g.home_team);
    const awayId = await getOrCreateTeam(g.away_team);
    if (!homeId || !awayId) { summary.games_skipped++; continue; }

    let existing = await db.prepare(
      'SELECT id, status, home_score, away_score, game_time, is_overtime, is_forfeit FROM games WHERE home_team_id = ? AND away_team_id = ? AND date = ? AND season_id = ?'
    ).get(homeId, awayId, g.date, seasonId);

    let dbId;
    if (g.status === 'complete' || g.status === 'forfeit') {
      const capped = capScoreDifferential(g.home_score, g.away_score);
      g.home_score = capped.home_score;
      g.away_score = capped.away_score;
    }
    if (existing) {
      dbId = existing.id;
      const shouldUpdateScore = (existing.status === 'scheduled') && (g.status === 'complete' || g.status === 'forfeit');
      const shouldUpdateTime = !existing.game_time && g.game_time;

      if (shouldUpdateScore) {
        await db.prepare(`
          UPDATE games
          SET home_score = ?, away_score = ?, status = ?, is_overtime = ?, is_forfeit = ?, game_time = COALESCE(?, game_time)
          WHERE id = ?
        `).run(g.home_score, g.away_score, g.status, g.is_overtime, g.is_forfeit, g.game_time, existing.id);
        summary.games_updated++;
      } else if (shouldUpdateTime) {
        await db.prepare('UPDATE games SET game_time = ? WHERE id = ?').run(g.game_time, existing.id);
        summary.games_updated++;
      } else {
        summary.games_skipped++;
      }
    } else {
      const r = await db.prepare(`
        INSERT INTO games (home_team_id, away_team_id, home_score, away_score, date, status, season_id, is_overtime, is_forfeit, game_time)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(homeId, awayId, g.home_score, g.away_score, g.date, g.status, seasonId, g.is_overtime, g.is_forfeit, g.game_time);
      dbId = r.lastInsertRowid;
      summary.games_created++;
    }
    gameIds.push({ dbId, homeId, awayId, game: g });
  }

  // ── Fetch player stats from mystatsonline (optional, if leagueId is provided) ─
  if (leagueId) {
    for (const { dbId, homeId, awayId, game } of gameIds) {
      if (!game.idGame || /forfeit/i.test(game.status || '')) continue;
      const url = `https://www.mystatsonline.com/hockey/visitor/league/schedule_scores/game_score_hockey.aspx?IDLeague=${leagueId}&IDGame=${game.idGame}`;
      try {
        const { status, body } = await _mso_fetchUrl(url);
        if (status !== 200) {
          summary.errors.push(`IDGame ${game.idGame}: HTTP ${status}`);
          summary.stats_skipped++;
          continue;
        }
        const { homePlayers, awayPlayers } = _mso_parseGameDetailHtml(body);
        if (homePlayers.length === 0 && awayPlayers.length === 0) {
          summary.stats_skipped++;
          continue;
        }

        const homeWon = game.home_score > game.away_score;
        const awayWon = game.away_score > game.home_score;
        const isOT    = game.is_overtime === 1;

        // Delete any existing stats for this game, then insert all players
        await db.prepare('DELETE FROM game_player_stats WHERE game_id = ?').run(dbId);
        const insertPlayers = async (players, teamId, teamWon) => {
          for (const p of players) {
            await ensurePlayerRecord(p.player_name, p.position);
            const isGoalie = p.position === 'G';
            let gw = 0, gl = 0, otw = 0, otl = 0, so = 0;
            if (isGoalie) {
              so = (p.goals_against || 0) === 0 ? 1 : 0;
              if (teamWon) { if (isOT) otw = 1; else gw = 1; }
              else         { if (isOT) otl = 1; else gl = 1; }
            }
            await db.prepare(`
              INSERT INTO game_player_stats
                (game_id, team_id, player_name, position,
                 goals, assists, shots, pim, plus_minus, blocked_shots,
                 faceoff_wins, faceoff_losses, giveaways, takeaways, pp_goals, sh_goals, gwg, hits, toi,
                 saves, save_pct, goals_against, shots_against,
                 goalie_wins, goalie_losses, goalie_otw, goalie_otl, shutouts,
                 penalty_shot_attempts, penalty_shot_ga)
              VALUES (?,?,?,?, ?,?,?,?,?,?, ?,?,?,?,?,?,?,?,?, ?,?,?,?, ?,?,?,?,?, ?,?)
            `).run(
              dbId, teamId, p.player_name, p.position,
              p.goals || 0, p.assists || 0, p.shots || 0, p.pim || 0,
              p.plus_minus || 0, p.blocked_shots || 0,
              p.faceoff_wins || 0, p.faceoff_losses || 0,
              p.giveaways || 0, p.takeaways || 0,
              p.pp_goals || 0, p.sh_goals || 0, p.gwg || 0, p.hits || 0, p.toi || 0,
              p.saves || 0, p.save_pct != null ? p.save_pct : null,
              p.goals_against || 0, p.shots_against || 0,
              gw, gl, otw, otl, so,
              p.penalty_shot_attempts || 0, p.penalty_shot_ga || 0
            );
          }
        };
        await insertPlayers(homePlayers, homeId, homeWon);
        await insertPlayers(awayPlayers, awayId, awayWon);
        summary.stats_fetched++;
      } catch (e) {
        summary.errors.push(`IDGame ${game.idGame}: ${e.message}`);
        summary.stats_skipped++;
      }
      // Polite delay between requests
      await new Promise(r => setTimeout(r, 250));
    }
  }

  res.json({ ok: true, summary });
});

// ── Awards ─────────────────────────────────────────────────────────────────
require('./award-voting').register(app, { db, requireOwner, requirePlayer, isOwnerUser });

// GET /api/awards – list all award definitions
app.get('/api/awards', async (_req, res) => {
  const awards = await db.prepare('SELECT * FROM award_defs ORDER BY sort_order, key').all();
  res.json(awards);
});

// GET /api/awards/season/:seasonId/team-awards – get team-based award entries for a season
app.get('/api/awards/season/:seasonId/team-awards', async (req, res) => {
  const rows = await db.prepare(`
    SELECT sat.season_id, sat.award_key, sat.team_id, sat.notes,
           t.name AS team_name, t.logo_url AS team_logo_url,
           ad.name AS award_name
    FROM season_award_teams sat
    JOIN teams t ON sat.team_id = t.id
    JOIN award_defs ad ON sat.award_key = ad.key
    WHERE sat.season_id = ?
  `).all(req.params.seasonId);
  res.json(rows);
});

// ── Team Award Auto-Sync Helper ───────────────────────────────────────────
// Automatically assigns Champion / President's Trophy player awards to rostered players
// who played at least the minimum required games for the winning team in that season.
function teamAwardGameScope(season, award) {
  return `(
    (g.season_id = ${season} AND (${award} = 'champion' OR
      (g.playoff_series_id IS NULL AND COALESCE(gs.is_playoff, 0) = 0)))
    OR (${award} = 'champion' AND (
      gs.parent_season_id = ${season}
      OR EXISTS (
        SELECT 1 FROM playoffs award_playoff
        WHERE award_playoff.season_id = ${season}
          AND (g.season_id = award_playoff.playoff_season_id OR EXISTS (
            SELECT 1 FROM playoff_series award_series
            WHERE award_series.id = g.playoff_series_id AND award_series.playoff_id = award_playoff.id
          ))
      )
    ))
  )`;
}

function teamAwardNotesSql() {
  return `CASE WHEN sa.award_key IN ('champion', 'presidents_trophy') AND sat.team_id IS NOT NULL
    THEN (SELECT COUNT(DISTINCT g.id)::text || ' GP'
      FROM game_player_stats gps
      JOIN games g ON g.id = gps.game_id
      LEFT JOIN seasons gs ON gs.id = g.season_id
      WHERE gps.team_id = sat.team_id
        AND LOWER(BTRIM(gps.player_name)) = LOWER(BTRIM(sa.player_name))
        AND g.status IN ('complete', 'forfeit')
        AND ${teamAwardGameScope('sa.season_id', 'sa.award_key')})
    ELSE sa.notes END AS notes`;
}

async function syncTeamAwardPlayers(seasonId, awardKey, teamId) {
  if (!seasonId || !teamId || (awardKey !== 'champion' && awardKey !== 'presidents_trophy')) return [];

  const isChamp = awardKey === 'champion';
  const minGpKey = isChamp ? 'award_champ_min_gp' : 'award_pres_min_gp';
  const minGPRow = await db.prepare('SELECT value FROM settings WHERE key = ?').get(minGpKey);
  const minGP = parseInt(minGPRow ? minGPRow.value : '6', 10);

  // 1. Get rostered players for this team in this season (season_rosters first, fallback to players table)
  let rosterPlayers = await db.prepare(`
    SELECT DISTINCT p.name AS player_name
    FROM season_rosters sr
    JOIN players p ON sr.player_id = p.id
    WHERE sr.season_id = ? AND sr.team_id = ?
  `).all(seasonId, teamId);

  if (!rosterPlayers || rosterPlayers.length === 0) {
    rosterPlayers = await db.prepare(`
      SELECT DISTINCT name AS player_name
      FROM players
      WHERE team_id = ? AND is_rostered = 1
    `).all(teamId);
  }

  if (!rosterPlayers || rosterPlayers.length === 0) {
    await db.prepare('DELETE FROM season_awards WHERE season_id = ? AND award_key = ?').run(seasonId, awardKey);
    return [];
  }

  // 2. Count games played for that team in that season
  const gpRows = await db.prepare(`
    SELECT LOWER(BTRIM(gps.player_name)) AS player_name, COUNT(DISTINCT gps.game_id) AS gp
    FROM game_player_stats gps
    JOIN games g ON gps.game_id = g.id
    LEFT JOIN seasons gs ON gs.id = g.season_id
    CROSS JOIN (SELECT ?::integer AS season_id, ?::text AS award_key) award
    WHERE gps.team_id = ?
      AND g.status IN ('complete', 'forfeit')
      AND ${teamAwardGameScope('award.season_id', 'award.award_key')}
    GROUP BY LOWER(BTRIM(gps.player_name))
  `).all(seasonId, awardKey, teamId);

  const gpMap = new Map();
  for (const r of gpRows) {
    gpMap.set((r.player_name || '').trim().toLowerCase(), Number(r.gp));
  }

  const eligible = rosterPlayers.filter(p => {
    const gp = gpMap.get((p.player_name || '').trim().toLowerCase()) || 0;
    return gp >= minGP;
  });

  // Clear existing season_awards for this award in this season
  await db.prepare('DELETE FROM season_awards WHERE season_id = ? AND award_key = ?').run(seasonId, awardKey);

  // Insert all eligible players
  for (const p of eligible) {
    const gp = gpMap.get((p.player_name || '').trim().toLowerCase()) || 0;
    await db.prepare(`
      INSERT INTO season_awards (season_id, award_key, player_name, notes)
      VALUES (?, ?, ?, ?)
      ON CONFLICT (season_id, award_key, player_name) DO UPDATE SET notes = EXCLUDED.notes
    `).run(seasonId, awardKey, p.player_name.trim(), `${gp} GP`);
  }

  return eligible.map(p => p.player_name);
}

// POST /api/admin/awards/season/:seasonId/team – set team winner for champion/presidents
app.post('/api/admin/awards/season/:seasonId/team', requireOwner, async (req, res) => {
  const { award_key, team_id, notes } = req.body;
  if (!award_key || !team_id) return res.status(400).json({ error: 'award_key and team_id are required' });
  const season = await db.prepare('SELECT id FROM seasons WHERE id = ?').get(req.params.seasonId);
  if (!season) return res.status(404).json({ error: 'Season not found' });
  const award = await db.prepare('SELECT key FROM award_defs WHERE key = ?').get(award_key);
  if (!award) return res.status(404).json({ error: 'Award not found' });
  const team = await db.prepare('SELECT id FROM teams WHERE id = ?').get(team_id);
  if (!team) return res.status(404).json({ error: 'Team not found' });
  await db.prepare(`
    INSERT INTO season_award_teams (season_id, award_key, team_id, notes)
    VALUES (?, ?, ?, ?)
    ON CONFLICT (season_id, award_key) DO UPDATE SET team_id = EXCLUDED.team_id, notes = EXCLUDED.notes
  `).run(req.params.seasonId, award_key, team_id, notes || null);

  const awardedPlayers = await syncTeamAwardPlayers(Number(req.params.seasonId), award_key, Number(team_id));
  res.json({ ok: true, awarded_players: awardedPlayers });
});

// POST /api/admin/awards/season/:seasonId/team/sync-roster – re-sync roster winners for a team award
app.post('/api/admin/awards/season/:seasonId/team/sync-roster', requireOwner, async (req, res) => {
  const { award_key } = req.body;
  if (!award_key) return res.status(400).json({ error: 'award_key is required' });
  const teamRow = await db.prepare('SELECT team_id FROM season_award_teams WHERE season_id = ? AND award_key = ?')
    .get(req.params.seasonId, award_key);
  if (!teamRow) return res.status(404).json({ error: 'No team set for this award in this season' });
  const awardedPlayers = await syncTeamAwardPlayers(Number(req.params.seasonId), award_key, Number(teamRow.team_id));
  res.json({ ok: true, awarded_players: awardedPlayers });
});

// DELETE /api/admin/awards/season/:seasonId/team/:awardKey – remove team selection
app.delete('/api/admin/awards/season/:seasonId/team/:awardKey', requireOwner, async (req, res) => {
  await db.prepare('DELETE FROM season_award_teams WHERE season_id = ? AND award_key = ?')
    .run(req.params.seasonId, req.params.awardKey);
  await db.prepare('DELETE FROM season_awards WHERE season_id = ? AND award_key = ?')
    .run(req.params.seasonId, req.params.awardKey);
  res.json({ ok: true });
});

// PATCH /api/admin/awards/:key – update award name / description / image (owner only)
app.patch('/api/admin/awards/:key', requireOwner, logoUpload.single('image'), async (req, res) => {
  const award = await db.prepare('SELECT * FROM award_defs WHERE key = ?').get(req.params.key);
  if (!award) return res.status(404).json({ error: 'Award not found' });
  const name = req.body.name !== undefined ? req.body.name.trim() : award.name;
  const description = req.body.description !== undefined ? req.body.description : award.description;
  let image_url = award.image_url;
  if (req.file) {
    const ext = path.extname(req.file.originalname).toLowerCase();
    const unique = crypto.randomBytes(8).toString('hex');
    const filename = `award-${req.params.key}-${Date.now()}-${unique}${ext}`;
    image_url = await uploadToStorage(req.file.buffer, filename, req.file.mimetype);
  } else if (req.body.image_url !== undefined) {
    image_url = req.body.image_url || null;
  }
  await db.prepare('UPDATE award_defs SET name = ?, description = ?, image_url = ? WHERE key = ?')
    .run(name, description, image_url, req.params.key);
  res.json({ ok: true });
});

// GET /api/awards/season/:seasonId – get all award winners for a season
app.get('/api/awards/season/:seasonId', async (req, res) => {
  const winners = await db.prepare(`
    SELECT sa.id, sa.season_id, sa.award_key, sa.player_name, ${teamAwardNotesSql()}, sa.created_at,
      ad.name AS award_name, ad.description AS award_description, ad.image_url AS award_image_url, ad.is_auto, ad.sort_order
    FROM season_awards sa JOIN award_defs ad ON sa.award_key = ad.key
    LEFT JOIN season_award_teams sat ON sat.season_id = sa.season_id AND sat.award_key = sa.award_key
    WHERE sa.season_id = ? ORDER BY ad.sort_order, sa.award_key, sa.player_name
  `).all(req.params.seasonId);
  res.json(winners);
});

// GET /api/players/awards/:name – get all awards for a player
app.get('/api/players/awards/:name', async (req, res, next) => {
  try {
  const awards = await db.prepare(`
    SELECT sa.season_id, sa.award_key, ${teamAwardNotesSql()}, sa.created_at,
      ad.name AS award_name, ad.description AS award_description,
      ad.image_url AS award_image_url, ad.is_auto,
      s.name AS season_name, s.league_type, s.sort_order AS season_sort_order
    FROM season_awards sa
    JOIN award_defs ad ON sa.award_key = ad.key
    JOIN seasons s ON sa.season_id = s.id
    LEFT JOIN season_award_teams sat ON sat.season_id = sa.season_id AND sat.award_key = sa.award_key
    WHERE sa.player_name = ?
    ORDER BY s.sort_order DESC, ad.sort_order
  `).all(req.params.name);
  const seasons = await db.prepare(`SELECT DISTINCT s.id, s.name, s.league_type, s.sort_order
    FROM seasons s JOIN games g ON g.season_id = s.id
    JOIN game_player_stats gps ON gps.game_id = g.id
    LEFT JOIN playoffs p ON p.playoff_season_id = s.id
    WHERE LOWER(BTRIM(gps.player_name)) = LOWER(BTRIM(?))
      AND COALESCE(s.is_disabled, 0) = 0 AND COALESCE(s.is_playoff, 0) = 0
      AND s.parent_season_id IS NULL AND p.season_id IS NULL
      AND g.playoff_series_id IS NULL AND g.status IN ('complete','forfeit')`).all(req.params.name);
  if (seasons.length) {
    const rows = await loadPlayerOfWeekRows(seasons.map(s => s.id));
    const name = req.params.name.trim().toLowerCase();
    for (const season of seasons) {
      const weeks = calculatePlayerOfWeek(rows.filter(row => row.season_id === season.id));
      for (const week of weeks) {
        if (week.provisional) continue;
        for (const [position, winner] of Object.entries(week.winners)) {
          if (winner && winner.player_name.trim().toLowerCase() === name) {
            awards.push({ season_id: season.id, season_name: season.name, league_type: season.league_type,
              season_sort_order: season.sort_order, award_key: `potw_${position}_${week.number}`,
              award_name: `POTW Week ${week.number}`,
              notes: position === 'forward' ? 'Forward' : position === 'defense' ? 'Defense' : 'Goalie',
              award_image_url: null });
          }
        }
      }
    }
  }
    res.json(awards);
  } catch (error) {
    next(error);
  }
});

// POST /api/admin/awards/season/:seasonId – set (upsert) award winner(s)
// Body: { award_key, player_name, notes }
app.post('/api/admin/awards/season/:seasonId', requireOwner, async (req, res) => {
  const { award_key, player_name, notes } = req.body;
  if (!award_key || !player_name) return res.status(400).json({ error: 'award_key and player_name are required' });
  const season = await db.prepare('SELECT id FROM seasons WHERE id = ?').get(req.params.seasonId);
  if (!season) return res.status(404).json({ error: 'Season not found' });
  const award = await db.prepare('SELECT key FROM award_defs WHERE key = ?').get(award_key);
  if (!award) return res.status(404).json({ error: 'Award not found' });
  await db.prepare(`
    INSERT INTO season_awards (season_id, award_key, player_name, notes)
    VALUES (?, ?, ?, ?)
    ON CONFLICT (season_id, award_key, player_name) DO UPDATE SET notes = EXCLUDED.notes
  `).run(req.params.seasonId, award_key, player_name.trim(), notes || null);
  res.json({ ok: true });
});

// DELETE /api/admin/awards/season/:seasonId/:awardKey/:playerName – remove a winner
app.delete('/api/admin/awards/season/:seasonId/:awardKey/:playerName', requireOwner, async (req, res) => {
  const result = await db.prepare('DELETE FROM season_awards WHERE season_id = ? AND award_key = ? AND player_name = ?')
    .run(req.params.seasonId, req.params.awardKey, decodeURIComponent(req.params.playerName));
  if (result.changes === 0) return res.status(404).json({ error: 'Award winner not found' });
  res.json({ ok: true });
});

// DELETE /api/admin/awards/season/:seasonId/:awardKey – clear ALL winners for one award in a season
app.delete('/api/admin/awards/season/:seasonId/:awardKey', requireOwner, async (req, res) => {
  await db.prepare('DELETE FROM season_awards WHERE season_id = ? AND award_key = ?')
    .run(req.params.seasonId, req.params.awardKey);
  res.json({ ok: true });
});

// GET /api/admin/awards/settings – get configurable award thresholds
app.get('/api/admin/awards/settings', requireOwner, async (_req, res) => {
  const keys = ['award_champ_min_gp', 'award_pres_min_gp', 'award_calder_max_prior_gp'];
  const rows = await db.prepare(`SELECT key, value FROM settings WHERE key IN ('award_champ_min_gp','award_pres_min_gp','award_calder_max_prior_gp')`).all();
  const map = Object.fromEntries(rows.map(r => [r.key, r.value]));
  res.json({
    champ_min_gp: parseInt(map['award_champ_min_gp'] || '6', 10),
    pres_min_gp:  parseInt(map['award_pres_min_gp']  || '6', 10),
    calder_max_prior_gp: parseInt(map['award_calder_max_prior_gp'] || '6', 10),
  });
});

// POST /api/admin/awards/settings – update award thresholds
app.post('/api/admin/awards/settings', requireOwner, async (req, res) => {
  const { champ_min_gp, pres_min_gp, calder_max_prior_gp } = req.body;
  const entries = [
    ['award_champ_min_gp', champ_min_gp],
    ['award_pres_min_gp', pres_min_gp],
    ['award_calder_max_prior_gp', calder_max_prior_gp],
  ].filter(([, v]) => v !== undefined);
  for (const [key, val] of entries) {
    const n = parseInt(val, 10);
    if (isNaN(n) || n < 0) continue;
    await db.prepare(`INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = EXCLUDED.value`)
      .run(key, String(n));
  }

  // Automatically re-sync all existing team awards across seasons with updated thresholds
  try {
    const allTeamAwards = await db.prepare("SELECT season_id, award_key, team_id FROM season_award_teams WHERE award_key IN ('champion', 'presidents_trophy')").all();
    for (const ta of allTeamAwards) {
      await syncTeamAwardPlayers(ta.season_id, ta.award_key, ta.team_id);
    }
  } catch (err) {
    console.error('[awards] Failed to re-sync team awards after settings update:', err);
  }

  res.json({ ok: true });
});

// GET /api/admin/awards/season/:seasonId/calder-eligible – players eligible for Calder
// (played fewer than threshold games in this league BEFORE this season)
app.get('/api/admin/awards/season/:seasonId/calder-eligible', requireOwner, async (req, res) => {
  const season = await db.prepare('SELECT * FROM seasons WHERE id = ?').get(req.params.seasonId);
  if (!season) return res.status(404).json({ error: 'Season not found' });
  const minGPRow = await db.prepare("SELECT value FROM settings WHERE key = 'award_calder_max_prior_gp'").get();
  const maxPriorGP = parseInt(minGPRow ? minGPRow.value : '6', 10);
  const rows = await rookieEligibility(db, season.id, maxPriorGP);

  res.json({ eligible: rows, max_prior_gp: maxPriorGP });
});

// POST /api/admin/awards/season/:seasonId/auto-compute – auto-compute statistical awards
// Computes: art_ross, rocket_richard, jennings, champion, presidents_trophy
app.post('/api/admin/awards/season/:seasonId/auto-compute', requireOwner, async (req, res) => {
  const seasonId = Number(req.params.seasonId);
  const season = await db.prepare('SELECT * FROM seasons WHERE id = ?').get(seasonId);
  if (!season) return res.status(404).json({ error: 'Season not found' });

  const { awards: requestedAwards } = req.body; // array of keys to compute, or empty/undefined = all auto
  const toCompute = requestedAwards && requestedAwards.length > 0
    ? requestedAwards
    : ['art_ross', 'rocket_richard', 'jennings', 'champion', 'presidents_trophy'];

  const result = { computed: [], errors: [] };

  // ── Art Ross: most points in regular season ──────────────────────────────
  if (toCompute.includes('art_ross')) {
    try {
      const leaders = await db.prepare(`
        WITH totals AS (
        SELECT (ARRAY_AGG(BTRIM(gps.player_name) ORDER BY g.id))[1] AS player_name, SUM(COALESCE(gps.goals, 0) + COALESCE(gps.assists, 0)) AS points
        FROM game_player_stats gps
        JOIN games g ON gps.game_id = g.id
        WHERE g.season_id = ? AND g.playoff_series_id IS NULL AND g.status IN ('complete','forfeit')
          AND gps.position != 'G'
        GROUP BY LOWER(BTRIM(gps.player_name))
        )
        SELECT * FROM totals WHERE points = (SELECT MAX(points) FROM totals) ORDER BY player_name
      `).all(seasonId);
      for (const leader of leaders) {
        const existing = await db.prepare("SELECT player_name FROM season_awards WHERE season_id = ? AND award_key = 'art_ross' AND LOWER(BTRIM(player_name)) = LOWER(BTRIM(?)) LIMIT 1").get(seasonId, leader.player_name);
        const winnerName = existing ? existing.player_name : leader.player_name;
        await db.prepare(`INSERT INTO season_awards (season_id, award_key, player_name, notes) VALUES (?, 'art_ross', ?, ?) ON CONFLICT (season_id, award_key, player_name) DO UPDATE SET notes = EXCLUDED.notes`)
          .run(seasonId, winnerName, `${leader.points} points`);
        result.computed.push({ award: 'art_ross', player: winnerName, value: leader.points });
      }
    } catch (e) { result.errors.push({ award: 'art_ross', error: e.message }); }
  }

  // ── Rocket Richard: most goals in regular season ─────────────────────────
  if (toCompute.includes('rocket_richard')) {
    try {
      const leaders = await db.prepare(`
        WITH totals AS (
        SELECT (ARRAY_AGG(BTRIM(gps.player_name) ORDER BY g.id))[1] AS player_name, SUM(COALESCE(gps.goals, 0)) AS goals
        FROM game_player_stats gps
        JOIN games g ON gps.game_id = g.id
        WHERE g.season_id = ? AND g.playoff_series_id IS NULL AND g.status IN ('complete','forfeit')
          AND gps.position != 'G'
        GROUP BY LOWER(BTRIM(gps.player_name))
        )
        SELECT * FROM totals WHERE goals = (SELECT MAX(goals) FROM totals) ORDER BY player_name
      `).all(seasonId);
      for (const leader of leaders) {
        const existing = await db.prepare("SELECT player_name FROM season_awards WHERE season_id = ? AND award_key = 'rocket_richard' AND LOWER(BTRIM(player_name)) = LOWER(BTRIM(?)) LIMIT 1").get(seasonId, leader.player_name);
        const winnerName = existing ? existing.player_name : leader.player_name;
        await db.prepare(`INSERT INTO season_awards (season_id, award_key, player_name, notes) VALUES (?, 'rocket_richard', ?, ?) ON CONFLICT (season_id, award_key, player_name) DO UPDATE SET notes = EXCLUDED.notes`)
          .run(seasonId, winnerName, `${leader.goals} goals`);
        result.computed.push({ award: 'rocket_richard', player: winnerName, value: leader.goals });
      }
    } catch (e) { result.errors.push({ award: 'rocket_richard', error: e.message }); }
  }

  // ── William Jennings: goalie(s) on team with fewest total GA (regular season) ─
  if (toCompute.includes('jennings')) {
    try {
      // Find team with fewest goals against in regular season
      const teamGA = await db.prepare(`
        SELECT
          CASE WHEN g.home_team_id = t.id THEN g.away_score ELSE g.home_score END AS ga,
          t.id AS team_id
        FROM games g
        JOIN teams t ON t.id IN (g.home_team_id, g.away_team_id)
        WHERE g.season_id = ? AND g.playoff_series_id IS NULL AND g.status IN ('complete','forfeit')
      `).all(seasonId);

      // Aggregate GA by team
      const gaByTeam = {};
      for (const r of teamGA) {
        gaByTeam[r.team_id] = (gaByTeam[r.team_id] || 0) + Number(r.ga);
      }
      if (Object.keys(gaByTeam).length > 0) {
        const minGA = Math.min(...Object.values(gaByTeam));
        const winningTeamIds = Object.keys(gaByTeam).filter(tid => gaByTeam[tid] === minGA).map(Number);

        // Clear existing Jennings winners for this season
        await db.prepare("DELETE FROM season_awards WHERE season_id = ? AND award_key = 'jennings'").run(seasonId);

        for (const teamId of winningTeamIds) {
          // Find goalies on that team who played in regular season games for that season
          const goalies = await db.prepare(`
            SELECT DISTINCT gps.player_name, COUNT(DISTINCT gps.game_id) AS gp
            FROM game_player_stats gps
            JOIN games g ON gps.game_id = g.id
            WHERE g.season_id = ? AND g.playoff_series_id IS NULL AND g.status IN ('complete','forfeit')
              AND gps.team_id = ? AND gps.position = 'G'
            GROUP BY gps.player_name
            ORDER BY gp DESC
          `).all(seasonId, teamId);

          for (const goalie of goalies) {
            await db.prepare(`INSERT INTO season_awards (season_id, award_key, player_name, notes) VALUES (?, 'jennings', ?, ?) ON CONFLICT (season_id, award_key, player_name) DO NOTHING`)
              .run(seasonId, goalie.player_name, `${gaByTeam[teamId]} GA`);
            result.computed.push({ award: 'jennings', player: goalie.player_name, team_id: teamId, ga: gaByTeam[teamId] });
          }
        }
      }
    } catch (e) { result.errors.push({ award: 'jennings', error: e.message }); }
  }

  // ── Champion: store winning playoff team in season_award_teams ──────────
  if (toCompute.includes('champion')) {
    try {
      // Find the playoff bracket linked to this season
      const playoff = await db.prepare('SELECT * FROM playoffs WHERE season_id = ?').get(seasonId);
      if (!playoff) { result.errors.push({ award: 'champion', error: 'No playoff bracket for this season' }); }
      else {
        // Find the final round winner
        const finalSeries = await db.prepare(`
          SELECT * FROM playoff_series
          WHERE playoff_id = ? AND winner_id IS NOT NULL
          ORDER BY round_number DESC
          LIMIT 1
        `).get(playoff.id);

        if (!finalSeries || !finalSeries.winner_id) {
          result.errors.push({ award: 'champion', error: 'Playoff bracket has no winner yet' });
        } else {
          const winnerTeamId = finalSeries.winner_id;
          const teamRow = await db.prepare('SELECT name FROM teams WHERE id = ?').get(winnerTeamId);

          await db.prepare(`
            INSERT INTO season_award_teams (season_id, award_key, team_id, notes)
            VALUES (?, 'champion', ?, ?)
            ON CONFLICT (season_id, award_key) DO UPDATE SET team_id = EXCLUDED.team_id, notes = EXCLUDED.notes
          `).run(seasonId, winnerTeamId, 'Playoff Champion');

          const awardedPlayers = await syncTeamAwardPlayers(seasonId, 'champion', winnerTeamId);
          result.computed.push({ award: 'champion', team: teamRow?.name || winnerTeamId, players: awardedPlayers });
        }
      }
    } catch (e) { result.errors.push({ award: 'champion', error: e.message }); }
  }

  // ── Presidents Trophy: store team with best regular-season record ────────
  if (toCompute.includes('presidents_trophy')) {
    try {
      // Calculate regular season points (2pts win, 1pt OT loss, 0pt loss) per team
      const games = await db.prepare(`
        SELECT home_team_id, away_team_id, home_score, away_score, status, is_overtime, is_forfeit, forfeit_winner
        FROM games
        WHERE season_id = ? AND playoff_series_id IS NULL AND status IN ('complete','forfeit')
      `).all(seasonId);

      const teamPts = {};
      for (const g of games) {
        if (!teamPts[g.home_team_id]) teamPts[g.home_team_id] = 0;
        if (!teamPts[g.away_team_id]) teamPts[g.away_team_id] = 0;
        const winner = gameWinnerSide(g);
        if (winner === 'home') {
          teamPts[g.home_team_id] += 2;
          if (g.is_overtime) teamPts[g.away_team_id] += 1;
        } else if (winner === 'away') {
          teamPts[g.away_team_id] += 2;
          if (g.is_overtime) teamPts[g.home_team_id] += 1;
        }
      }

      if (Object.keys(teamPts).length > 0) {
        const maxPts = Math.max(...Object.values(teamPts));
        const winningTeamIds = Object.keys(teamPts).filter(tid => teamPts[tid] === maxPts).map(Number);
        const topTeamId = winningTeamIds[0];
        const teamRow = await db.prepare('SELECT name FROM teams WHERE id = ?').get(topTeamId);

        await db.prepare(`
          INSERT INTO season_award_teams (season_id, award_key, team_id, notes)
          VALUES (?, 'presidents_trophy', ?, ?)
          ON CONFLICT (season_id, award_key) DO UPDATE SET team_id = EXCLUDED.team_id, notes = EXCLUDED.notes
        `).run(seasonId, topTeamId, `${maxPts} pts`);

        const awardedPlayers = await syncTeamAwardPlayers(seasonId, 'presidents_trophy', topTeamId);
        result.computed.push({ award: 'presidents_trophy', team: teamRow?.name || topTeamId, pts: maxPts, players: awardedPlayers });
      }
    } catch (e) { result.errors.push({ award: 'presidents_trophy', error: e.message }); }
  }

  res.json(result);
});

// ── Global error handler ───────────────────────────────────────────────────
// Catches multer errors (file too large, wrong type) and returns JSON so the
// browser never sees a connection-reset "network error".
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  res.set('Cache-Control', 'private, no-store');
  res.removeHeader('CDN-Cache-Control');
  res.removeHeader('Vercel-CDN-Cache-Control');
  if (err && err.code === 'LIMIT_FILE_SIZE') {
    return res.status(413).json({ error: 'File too large. Maximum allowed size is 20 MB.' });
  }
  if (err && (err.message === 'Only image files are allowed' ||
              err.message === 'Only Excel files (.xlsx / .xls) are allowed')) {
    return res.status(400).json({ error: err.message });
  }
  console.error('Unhandled error:', err);
  res.status(500).json({ error: 'Internal server error' });
});

// ── Start ──────────────────────────────────────────────────────────────────

if (!process.env.VERCEL) {
app.listen(PORT, () => {
  console.log(`EHL server running at http://localhost:${PORT}`);
  console.log(`Owner Discord ID: ${OWNER_DISCORD_ID}`);
  const warmRecords = () => { recordQueryCache.clear(); computePlayerRecords('\u0000warm').catch(() => {}); };
  warmRecords();
  setInterval(warmRecords, RECORDS_CACHE_MS - 60000).unref();
});
}

module.exports = app;
